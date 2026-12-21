import { z } from "zod";
import { BrowserSession, executeLogged, type ToolOutcome } from "./browser-tools.ts";
import type { ResetResult } from "./app-reset.ts";
import type { EventLog } from "./events.ts";
import { healing } from "./heal.ts";
import { clip, describeCall, healedNote, replayCall, replayScenario, resumer, SNAPSHOT_MAX, type Exec } from "./replay.ts";
import type { ReplayCache } from "./replay-cache.ts";
import type { Scenario, ToolCall } from "./schema.ts";

/**
 * 記録の途中の差し替え・挿入・削除（edit）と、途中の記録からの再開（begin）。
 * ブラウザの状態は巻き戻せないので、新しいブラウザで対象の手前までを LLM なしで再生し、そこで探索担当に渡す。
 * 直した後の残りは、リプレイの引き継ぎと同じ resume-replay で再生する。探索担当が行うのは、変える操作だけで済む。
 */
export const EditInput = z.object({
  op: z.enum(["replace", "insert", "delete"]).describe("replace: from〜to 件目を差し替える / insert: from 件目の前に足す / delete: from〜to 件目を外す"),
  from: z.number().int().min(1).describe("操作の番号（steps の一覧の番号。1 始まり）"),
  to: z.number().int().min(1).optional().describe("範囲の終わり（replace / delete。省略すると from の 1 件だけ）"),
});
export type EditInput = z.infer<typeof EditInput>;

export const EDIT_DESCRIPTION =
  "記録の途中の操作だけを差し替える・挿入する・削除する（最初からやり直さない）。新しいブラウザで対象の手前までを LLM なしで再生して止まるので、" +
  "replace / insert では変える操作を act / check などで行い、resume-replay で残りを再生する。delete は残りの再生まで行う。番号は steps で見る。直近の操作だけなら undo でよい。";

interface Trail {
  seed?: string;
  calls: ToolCall[];
}

/** 操作の一覧（番号は edit で使う）。done 件目までが記録済みで、その後は再生していない残り */
export function renderTrail(t: Trail & { done?: number }): string {
  const done = t.done ?? t.calls.length;
  return [
    ...(t.seed ? [`（seed '${t.seed}' の後から）`] : []),
    ...t.calls.map((c, i) => `${i + 1}. ${describeCall(c)}${i >= done ? "（まだ再生していない）" : ""}`),
  ].join("\n");
}

interface Opened {
  session: BrowserSession;
  /** 止まった理由（最後まで再生できたら undefined） */
  stopped?: { output: string; call?: ToolCall };
  snapshot: string;
}

/**
 * 新しいセッションで trail の先頭 upTo 件を再生する。全部通れば pending を「残り」にする。
 * 途中で止まったら、止まった操作から後の元の操作を全部「残り」にする（編集は行わなかったことになり、記録は失われない）。
 * seed を適用できなければ、操作していないセッションに元の操作を全部残して返す。
 */
async function open(o: {
  newSession: () => Promise<BrowserSession>;
  trail: Trail;
  upTo: number;
  pending: { open: ToolCall[]; rest: ToolCall[] };
  runDir: string;
  events: EventLog;
  sid: string;
  reason: string;
}): Promise<Opened> {
  const { trail, events, sid } = o;
  const calls = trail.calls.slice(0, o.upTo);
  const execOn = (s: BrowserSession): Exec =>
    healing((name, input) => replayCall(s, events, sid, name, input), s, { runDir: o.runDir, calls: trail.calls });
  let session = await o.newSession();
  try {
    let exec = execOn(session);
    const r = await replayScenario({ seed: trail.seed, calls, stepResults: [], expectedResults: [], assumptions: [] } as unknown as ReplayCache, exec);
    if (!r.ok && r.failedAt < 0) {
      await session.stop(); // seed の途中で止まった画面は状態が分からないので作り直す
      session = await o.newSession();
      exec = execOn(session);
    }
    const pending = r.ok ? o.pending : r.failedAt < 0 ? { open: [], rest: trail.calls } : { open: [calls[r.failedAt]], rest: trail.calls.slice(r.failedAt + 1) };
    session.handedOff = true;
    for (const s of session.steps) session.replayedSeqs.add(s.seq);
    if (pending.open.length || pending.rest.length) session.resume = { ...resumer(session, pending, undefined, exec, events, sid), mustFinish: true };
    const snap = await exec("snapshot", { intent: "再生した後の画面を確認" });
    events.emit("replay_handoff", { reason: r.ok ? o.reason : r.reason, replayed: session.steps.length }, sid);
    return { session, snapshot: snap.text, ...(r.ok ? {} : { stopped: { output: r.output, call: calls[r.failedAt] } }) };
  } catch (err) {
    await session.stop();
    throw err;
  }
}

/** 再生が途中で止まったときの説明 */
function stoppedText(s: NonNullable<Opened["stopped"]>, session: BrowserSession): string[] {
  const rest = session.resume?.remaining() ?? 0;
  return s.call
    ? [`### 再生が止まった操作`, describeCall(s.call), `→ ${clip(s.output.trim(), 800)}`, `この操作の代わりを act / check で済ませ、resume-replay で残り ${rest} 件を再生する。`]
    : [`### seed を適用できませんでした`, clip(s.output.trim(), 800), `前提を自分で満たしたら（step 0）、resume-replay で記録済みだった ${rest} 件を再生する。`];
}

/** 途中の記録から探索を再開する（begin）。残りが無くなった所から先は、探索担当が続ける */
export async function reopenTrail(o: {
  newSession: () => Promise<BrowserSession>;
  trail: Trail & { source: string };
  scenario: Scenario;
  runDir: string;
  events: EventLog;
  /** 操作する対象（<SID>@<RUN>）。API 直結では空 */
  ref?: string;
}): Promise<{ session: BrowserSession; text: string; stopped: boolean }> {
  const r = await open({ ...o, sid: o.scenario.id, upTo: o.trail.calls.length, pending: { open: [], rest: [] }, reason: "前の探索の途中の記録から再開" });
  const { session } = r;
  const done = session.steps.map((s, i) => `${i + 1}. 手順${s.specStep} ${clip(s.intent, 40)}`);
  const ref = o.ref ? ` ${o.ref}` : "";
  return {
    session,
    stopped: !!r.stopped,
    text: [
      `## 前回の探索の続き（LLM なしで再生済み。最初からやり直さないこと）`,
      `このシナリオは途中まで探索してある（${o.trail.source}）。その操作を新しいブラウザで再生した。use-seed・goto でやり直さず、続きの手順・検証から始める。`,
      `再生済み・記録済み ${done.length} 件${session.seed ? `（seed '${session.seed}' 適用済み）` : ""}:`,
      ...done,
      ...healedNote(session),
      ...(r.stopped ? [``, ...stoppedText(r.stopped, session)] : []),
      ``,
      `記録の途中に誤り・抜けがあれば、edit${ref} replace N | insert N | delete N でその操作だけ直す（番号は上の一覧。詳細は steps${ref}）。`,
      ``,
      `### 今の画面`,
      clip(r.snapshot, SNAPSHOT_MAX),
    ].join("\n"),
  };
}

/** 編集の指定が記録に合わなければ、その理由 */
export function editError(calls: ToolCall[], e: EditInput): string | undefined {
  const to = e.to ?? e.from;
  if (!calls.length) return "編集できる記録がありません（先に begin して操作を記録してください）";
  if (e.op === "insert" && e.to !== undefined) return "insert は番号を 1 つだけ指定してください（その操作の前に足します）";
  if (to < e.from) return `範囲が不正です: ${e.from}-${to}`;
  if (to > calls.length)
    return `${to} 件目の操作はありません（記録は ${calls.length} 件。steps で確認）${e.op === "insert" ? "。最後に足すなら、edit を使わずそのまま操作してください" : ""}`;
  // 補いの宣言（bridge）だけを外すと、補った操作が仕様どおりの操作として残る。宣言と、その後の同じ手順の操作をまとめて外させる
  if (e.op !== "insert")
    for (let i = e.from - 1; i < to; i++) {
      if (calls[i].name !== "bridge") continue;
      const step = Number(calls[i].input.step);
      let last = i;
      while (last + 1 < calls.length && (calls[last + 1].input.step === undefined || Number(calls[last + 1].input.step) === step)) last++;
      if (last + 1 > to)
        return (
          `${i + 1} 件目は手順${step}の補いの宣言です。宣言だけを外すと、補った操作（${last === i + 1 ? `${i + 2} 件目` : `${i + 2}〜${last + 1} 件目`}）が仕様どおりの操作として残ります。` +
          `宣言と補った操作をまとめて外してください（edit delete ${i + 1}-${last + 1}）`
        );
    }
  return undefined;
}

/** 記録の途中を編集する。呼ぶ前に editError で確かめ、前のセッションを閉じておく（同じ利用者で二重にログインしないため） */
export async function editTrail(o: {
  newSession: () => Promise<BrowserSession>;
  /** 前のセッション（閉じたもの）。画面マップ・統計に使う情報を引き継ぐ */
  prev?: BrowserSession;
  trail: Trail;
  edit: EditInput;
  /** 再生の前のデータの初期化の結果 */
  reset: ResetResult;
  runDir: string;
  events: EventLog;
  sid: string;
}): Promise<{ session: BrowserSession; out: ToolOutcome }> {
  const { calls } = o.trail;
  const { op, from } = o.edit;
  const to = o.edit.to ?? from;
  const range = from === to ? `${from} 件目` : `${from}〜${to} 件目`;
  const target = calls.slice(from - 1, to);
  const rest = op === "insert" ? calls.slice(from - 1) : calls.slice(to);
  const label = { replace: `${range}を差し替え`, insert: `${from} 件目の前に挿入`, delete: `${range}を削除` }[op];
  const r = await open({ ...o, upTo: from - 1, pending: { open: op === "replace" ? target : [], rest }, reason: `記録の編集: ${label}` });
  const { session } = r;
  if (o.prev) {
    session.failedAttempts += o.prev.failedAttempts;
    // 仕様どおりの検証が失敗した記録（食い違いの証拠）は、記録を直した後も使う
    for (const [k, v] of o.prev.failedChecks) if (!session.failedChecks.has(k)) session.failedChecks.set(k, v);
    // 手順の操作が失敗した記録（補いの証拠）も同じ
    for (const [k, v] of o.prev.failedSteps) if (!session.failedSteps.has(k)) session.failedSteps.set(k, v);
    for (const [url, title] of o.prev.titles) if (!session.titles.has(url)) session.titles.set(url, title);
    session.healed.unshift(...o.prev.healed);
  }
  const screen = [``, `### 今の画面`, clip(r.snapshot, SNAPSHOT_MAX)];
  if (r.stopped)
    return {
      session,
      out: {
        ok: false,
        text: [
          `編集はまだ行っていません（${label}）。対象の手前を再生している途中で止まりました。元の記録は残っています。`,
          ...stoppedText(r.stopped, session),
          `最後まで再生できたら、steps で番号を確かめて edit をもう一度実行する。`,
          ...(o.reset.text ? [o.reset.text] : []),
          ...screen,
        ].join("\n"),
      },
    };
  const note = `（新しいブラウザでの再生。${o.reset.text || "再生した操作が作ったデータは、アプリに重ねて登録されることがある"}）`;
  if (op === "delete") {
    const removed = [`記録から外した操作（${range}）:`, ...target.map((c) => `- ${describeCall(c)}`)];
    if (!rest.length) return { session, out: { ok: true, text: [...removed, `残り ${session.steps.length} 件を再生しました${note}。続きをそのまま操作できます。`, ...screen].join("\n") } };
    const resumed = await session.resume!.run(0);
    return { session, out: { ok: resumed.ok, text: [...removed, `手前の ${from - 1} 件を再生しました${note}。`, resumed.text].join("\n") } };
  }
  return {
    session,
    out: {
      ok: true,
      text: [
        `${from - 1} 件目までを再生して止めました${note}。`,
        ...(op === "replace" ? [`差し替える操作（${range}。記録から外した）:`, ...target.map((c) => `- ${describeCall(c)}`)] : []),
        op === "replace" ? `代わりの操作を act / check などで行ってください。` : `足す操作を act / check などで行ってください。`,
        rest.length ? `済んだら resume-replay で残り ${rest.length} 件を再生する（次は ${describeCall(rest[0])}）。` : `この後に残っている操作はありません。そのまま続きを操作してください。`,
        ...screen,
      ].join("\n"),
    },
  };
}
