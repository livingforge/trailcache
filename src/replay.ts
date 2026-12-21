import type { Browser } from "@playwright/test";
import { BrowserSession, executeLogged, type ToolOutcome } from "./browser-tools.ts";
import { buildReport } from "./build-report.ts";
import { config } from "./config.ts";
import type { EventLog } from "./events.ts";
import { healing, renderHealed } from "./heal.ts";
import { toCode, type LocatorSpec } from "./locator.ts";
import { persistExploration } from "./persist.ts";
import type { PrefixTrail } from "./plan.ts";
import type { ReplayCache } from "./replay-cache.ts";
import type { ExplorationReport, FinishInput, Scenario, ToolCall } from "./schema.ts";

/**
 * リプレイ（LLM なしの探索）の実行。キャッシュ（src/replay-cache.ts）にある検証済みのツール呼び出しを順に再実行する。
 * 途中で失敗した場合は、そこまでの操作とブラウザの状態を残したまま LLM / サブエージェントに引き継げる（handoff）。
 * 引き継いだ側は失敗した操作から先だけを探索すればよい。
 */
export type ReplayResult =
  | { ok: true; finish: FinishInput }
  /** failedAt: 失敗した cache.calls の位置（seed の適用で失敗したら -1）。output: 失敗したツールの出力全文 */
  | { ok: false; reason: string; failedAt: number; output: string };

export type Exec = (name: string, input: Record<string, unknown>) => Promise<ToolOutcome>;

/**
 * 記録した操作を再生するときの入力。手順の途中の goto は、探索担当が使うと「画面のリンクで移る」よう断られるが、
 * 記録済みの goto（以前の探索で記録したもの・仕様が URL を開くと書く手順）は記録どおりに再生する
 */
export const replayInput = (name: string, input: Record<string, unknown>) => (name === "goto" ? { ...input, direct: true } : input);

/** 記録済みの操作を 1 つ再生する（再生中の失敗は、同じ手順での失敗の回数に数えない） */
export async function replayCall(session: BrowserSession, events: EventLog, sid: string, name: string, input: Record<string, unknown>): Promise<ToolOutcome> {
  session.replaying = true;
  try {
    return await executeLogged(session, events, sid, name, replayInput(name, input));
  } finally {
    session.replaying = false;
  }
}

/** キャッシュのツール呼び出しを順に実行する。exec はイベント記録付きの実行関数（呼び出し側が用意） */
export async function replayScenario(cache: ReplayCache, exec: Exec): Promise<ReplayResult> {
  if (cache.seed) {
    const r = await exec("use-seed", { name: cache.seed, intent: `seed '${cache.seed}' を適用（リプレイ）` });
    if (!r.ok) return { ok: false, reason: `seed '${cache.seed}' を適用できません: ${r.text.split("\n")[0]}`, failedAt: -1, output: r.text };
  }
  for (const [i, call] of cache.calls.entries()) {
    const r = await exec(call.name, call.input);
    if (!r.ok) {
      const step = Number(call.input.step ?? 0);
      return {
        ok: false,
        reason: `${i + 1}/${cache.calls.length} 件目（手順${step}「${String(call.input.intent ?? "")}」）で失敗: ${r.text.split("\n").slice(0, 2).join(" ")}`,
        failedAt: i,
        output: r.text,
      };
    }
  }
  return {
    ok: true,
    finish: {
      feasibility: cache.feasibility,
      summary: `[リプレイ] ${cache.summary}`,
      step_results: cache.stepResults.map((r) => ({ step: r.specStep, status: r.status, note: r.note })),
      expected_results: cache.expectedResults,
      assumptions: cache.assumptions,
      open_questions: [],
    },
  };
}

/** リプレイが途中で失敗したときに LLM / サブエージェントへ渡す引き継ぎ */
export interface Handoff {
  /** リプレイで再現でき、記録済みの操作数 */
  replayed: number;
  reason: string;
  /** 探索担当に渡す説明（Markdown） */
  text: string;
}

export type ReplayOutcome = { ok: true; report: ExplorationReport } | { ok: false; reason: string; handoff?: Handoff };

/**
 * 開始済みのセッションでリプレイする。
 * - 全部通れば中間表現（mode: replay）を保存して scenario_end まで出す（呼び出し側はセッションを閉じるだけ）
 * - 失敗し、handoff が有効で再現できた操作（または seed）があれば、セッションをそのまま残して引き継ぎ情報を返す
 * - それ以外の失敗は何も保存しない（呼び出し側がセッションを作り直して最初から探索する）
 */
export async function replayInSession(o: {
  session: BrowserSession;
  scenario: Scenario;
  cache: ReplayCache;
  runDir: string;
  events: EventLog;
  started: number;
  handoff: boolean;
}): Promise<ReplayOutcome> {
  const { session, events } = o;
  const sid = o.scenario.id;
  // 対象が見つからない操作は、探索担当に引き継ぐ前に機械で代わりを試す（置き換え表・推定）
  const exec: Exec = healing((name, input) => replayCall(session, events, sid, name, input), session, { runDir: o.runDir, calls: o.cache.calls });
  const result = await replayScenario(o.cache, exec);
  if (result.ok) {
    const report = buildReport({
      scenario: o.scenario,
      finish: result.finish,
      session,
      runDir: o.runDir,
      mode: "replay",
      stats: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationMs: Date.now() - o.started },
    });
    persistExploration(o.runDir, report, session);
    events.emit("scenario_end", { feasibility: report.feasibility, summary: report.summary, report }, sid);
    return { ok: true, report };
  }
  if (!o.handoff || (session.steps.length === 0 && !session.seed)) {
    events.emit("replay_failed", { reason: result.reason }, sid);
    return { ok: false, reason: result.reason };
  }
  // 引き継ぎ: ここまでの記録とブラウザの状態を残し、今の画面を添えて続きを任せる
  session.handedOff = true;
  for (const s of session.steps) session.replayedSeqs.add(s.seq);
  const replayed = session.steps.length;
  if (result.failedAt >= 0) session.resume = resumer(session, { open: [o.cache.calls[result.failedAt]], rest: o.cache.calls.slice(result.failedAt + 1) }, o.cache, exec, events, sid);
  const snap = await exec("snapshot", { intent: "リプレイが失敗した時点の画面を確認（引き継ぎ用）" });
  events.emit("replay_handoff", { reason: result.reason, replayed }, sid);
  return { ok: false, reason: result.reason, handoff: { replayed, reason: result.reason, text: renderHandoff(o.cache, result, session, snap.text) } };
}

/**
 * 部分修復: 探索担当が失敗した操作の代わりを済ませた後、前回の残りの操作を LLM なしで再生する（resume-replay ツール）。
 * また失敗したらそこで止まり、その操作を新しい「失敗した操作」として返す（代わりを済ませたら、もう一度呼べる）。
 * 記録の途中の編集（src/trail-edit.ts）でも、変えた後の残りの再生に使う。
 * @param todo open: 探索担当が代わりを行う操作（失敗した操作・差し替える操作）、rest: その後に再生する操作
 * @param cache 前回の結果（途中の記録からの再開・編集では無い）
 */
export function resumer(
  session: BrowserSession,
  todo: { open: ToolCall[]; rest: ToolCall[] },
  cache: ReplayCache | undefined,
  exec: Exec,
  events: EventLog,
  sid: string,
): NonNullable<BrowserSession["resume"]> {
  let { open, rest: left } = todo;
  let mark = session.steps.length;
  const previous = cache ? `\n\n### 前回の結果（参考）\n${previousResult(cache)}` : "";
  const next = cache ? "結果を確かめて finish を呼んでください" : "まだ確かめていない手順・期待結果があれば続け、済んだら finish を呼んでください";
  return {
    remaining: () => left.length,
    // 代わりの操作をまだ記録していなければ、元の操作も残りに数える（ここで中断しても記録から消えないように）
    pending: () => [...(session.steps.length <= mark ? open : []), ...left],
    run: async (skip) => {
      const rest = left.slice(skip);
      if (!rest.length) {
        session.resume = undefined;
        return { ok: true, text: `再生する前回の操作は残っていません。${next}。${previous}` };
      }
      for (const [j, call] of rest.entries()) {
        const before = session.steps.length;
        const r = await exec(call.name, call.input);
        if (r.ok) {
          for (const s of session.steps.slice(before)) session.replayedSeqs.add(s.seq);
          continue;
        }
        open = [call];
        left = rest.slice(j + 1);
        mark = session.steps.length;
        const snap = await exec("snapshot", { intent: "再生が失敗した時点の画面を確認（引き継ぎ用）" });
        events.emit("replay_resume", { replayed: j, failed: describeCall(call) }, sid);
        const after = left;
        return {
          ok: false,
          text: [
            `前回の操作を ${j} 件再生しました（記録済み）が、次の操作で失敗しました。`,
            ...healedNote(session),
            `### 失敗した操作`,
            describeCall(call),
            `→ ${clip(r.text.trim(), 1200)}`,
            ...(after.length ? [``, `### このあとの前回の操作（resume-replay で再生される）`, ...after.map((c, k) => `${k + 1}. ${describeCall(c)}`)] : []),
            ``,
            `### 今の画面`,
            clip(snap.text, SNAPSHOT_MAX),
            ``,
            `この操作の代わりを済ませたら、もう一度 resume-replay を呼ぶ（上の「このあとの前回の操作」の先頭も済ませた場合は、skip にその件数。失敗した操作の代わりは数えない）。`,
          ].join("\n"),
        };
      }
      session.resume = undefined;
      events.emit("replay_resume", { replayed: rest.length }, sid);
      return {
        ok: true,
        text:
          `前回の残りの操作 ${rest.length} 件をすべて再生しました（LLM 不使用・記録済み）。${cache ? "シナリオの最後の操作まで終わっています。" : ""}\n` +
          `${next}（手順ごと・期待結果ごとの結果は記録から埋まる）。${previous}`,
      };
    },
  };
}

/**
 * 同じ手順で始まるシナリオ（src/plan.ts の findPrefixTrail）の操作を、探索の前に LLM なしで再生する。
 * 再生できた分は記録済みになり、探索担当は続きの手順から始める。途中で止まっても、そこまでの記録と画面は残す。
 * seed の適用から失敗したときは undefined（呼び出し側がセッションを作り直して、最初から探索させる）。
 */
export async function replayPrefix(o: { session: BrowserSession; scenario: Scenario; trail: PrefixTrail; runDir: string; events: EventLog }): Promise<{ replayed: number; text: string } | undefined> {
  const { session, trail, events } = o;
  const sid = o.scenario.id;
  const exec: Exec = healing((name, input) => replayCall(session, events, sid, name, input), session, { runDir: o.runDir, calls: trail.calls });
  const result = await replayScenario({ seed: trail.seed, calls: trail.calls, feasibility: "feasible", summary: "", stepResults: [], expectedResults: [], assumptions: [] } as unknown as ReplayCache, exec);
  if (!result.ok && result.failedAt < 0) return undefined;
  session.handedOff = true;
  for (const s of session.steps) session.replayedSeqs.add(s.seq);
  const replayed = session.steps.length;
  const snap = await exec("snapshot", { intent: "再生した後の画面を確認（引き継ぎ用）" });
  events.emit("prefix_replay", { source: trail.source, steps: trail.steps, replayed, ok: result.ok }, sid);
  const done = session.steps.map((s) => `手順${s.specStep} ${clip(s.intent, 40)}`);
  const failed = result.ok ? undefined : trail.calls[result.failedAt];
  return {
    replayed,
    text: [
      `## 共通の手順を再生済み（LLM なし。最初からやり直さないこと）`,
      `手順1〜${trail.steps} は ${trail.donor.id}「${clip(trail.donor.title, 40)}」と同じ文言なので、その検証済みの操作を再生して記録した。`,
      `再生済み・記録済み ${done.length} 件${session.seed ? `（seed '${session.seed}' 適用済み）` : ""}: ${done.length ? done.join(" → ") : "なし"}`,
      ...healedNote(session),
      ...(failed
        ? [``, `### 再生が止まった操作（ここから自分で操作する）`, describeCall(failed), `→ ${clip(result.ok ? "" : result.output.trim(), 600)}`]
        : [``, `続きは手順${trail.steps + 1} から（use-seed・goto で最初からやり直さない）。`]),
      `手順1〜${trail.steps} に対応する期待結果があれば、その検証（check --expected K）は含まれていないので自分で行う。`,
      ``,
      `### 今の画面`,
      clip(snap.text, SNAPSHOT_MAX),
    ].join("\n"),
  };
}

function previousResult(cache: ReplayCache): string {
  return `${cache.feasibility} — ${clip(cache.summary, 160)}`;
}

/**
 * 1 シナリオをリプレイだけで確認する（CLI の replay・API 直結の --no-llm）。
 * 失敗した場合は何も保存しない（そのシナリオは LLM / サブエージェントで探索する。begin が失敗箇所まで再生して引き継ぐ）。
 */
export async function runReplay(o: { browser: Browser; scenario: Scenario; cache: ReplayCache; runDir: string; events: EventLog }): Promise<
  { ok: true; report: ExplorationReport } | { ok: false; reason: string }
> {
  const started = Date.now();
  const session = new BrowserSession(o.browser, { runDir: o.runDir, scenarioId: o.scenario.id, events: o.events, baseURL: config.baseURL, loginWaitMs: 10 * 60_000 });
  await session.start();
  o.events.emit("scenario_start", { title: o.scenario.title, mode: "replay" }, o.scenario.id);
  try {
    return await replayInSession({ ...o, session, started, handoff: false });
  } finally {
    await session.stop();
  }
}

/**
 * 引き継ぎの本文（進め方は prompts.ts の HANDOFF_GUIDE。呼び出し側が添える）。
 * トークンを減らすため、再生済みの操作は意図だけ、前回の結果は要約だけ、画面は上限付きにする。
 */
function renderHandoff(cache: ReplayCache, r: Extract<ReplayResult, { ok: false }>, session: BrowserSession, snapshot: string): string {
  const failed = cache.calls[r.failedAt];
  const rest = cache.calls.slice(r.failedAt + 1);
  const done = session.steps.map((s) => `手順${s.specStep} ${clip(s.intent, 40)}`);
  return [
    `## リプレイからの引き継ぎ（最初からやり直さないこと）`,
    `再生済み・記録済み ${done.length} 件${session.seed ? `（seed '${session.seed}' 適用済み）` : ""}: ${done.length ? done.join(" → ") : "なし"}`,
    ...healedNote(session),
    ``,
    `### 失敗した操作（前回の探索で記録した操作。仕様ではない）`,
    `${failed ? describeCall(failed) : "（不明）"}`,
    `→ ${clip(r.output.trim(), 600)}`,
    ...(rest.length ? [``, `### 前回の残り（前回の探索で記録した操作。resume-replay で再生される）`, ...rest.map((c, k) => `${k + 1}. ${describeCall(c)}`)] : []),
    ``,
    `### 前回の結果: ${cache.feasibility} — ${clip(cache.summary, 160)}`,
    ``,
    `### 今の画面`,
    clip(snapshot, SNAPSHOT_MAX),
  ].join("\n");
}

/** 再生中に機械が対象を置き換えた操作（探索担当が、失敗の原因が置き換えの誤りでないか判断できるように） */
export function healedNote(session: BrowserSession): string[] {
  if (!session.healed.length) return [];
  return [``, `### 再生中に LLM なしで対象を置き換えた操作（成功して記録済み。誤りなら undo してやり直す）`, ...renderHealed(session.healed)];
}

export const SNAPSHOT_MAX = 2500;

/** キャッシュのツール呼び出しを 1 行で（例: [手順3] カート画面を開く — act click page.getByRole('link', { name: 'カート' })） */
export function describeCall(c: ToolCall): string {
  const i = c.input as {
    step?: number;
    intent?: string;
    path?: string;
    action?: string;
    kind?: string;
    value?: string;
    target?: LocatorSpec;
    to?: LocatorSpec | string;
    expected?: number;
    dialog?: string;
    prompt_text?: string;
    name?: string;
    close?: boolean;
    new?: boolean;
    seconds?: number;
    not?: boolean;
    user?: string;
  };
  const tgt = i.target ? ` ${toCode(i.target)}` : "";
  const val = i.value !== undefined ? ` value=${JSON.stringify(i.value)}` : "";
  const dlg = i.prompt_text !== undefined ? ` dialog=accept prompt=${JSON.stringify(i.prompt_text)}` : i.dialog ? ` dialog=${i.dialog}` : "";
  const body =
    c.name === "goto"
      ? `goto ${i.path}${dlg}`
      : c.name === "nav"
        ? `nav ${String(i.to)}${dlg}`
      : c.name === "act"
        ? `act ${i.action}${tgt}${i.to && typeof i.to !== "string" ? ` to=${toCode(i.to)}` : ""}${val}${dlg}`
        : c.name === "check"
          ? `check ${i.kind}${i.not ? " --not" : ""}${tgt}${val}${i.expected ? ` (期待結果${i.expected})` : ""}`
          : c.name === "tab"
            ? `tab ${i.name ?? ""}${i.close ? " close" : ""}${i.new ? " --new" : ""}${i.user ? ` --user ${String(i.user)}` : ""}`
            : c.name === "wait"
              ? `wait ${String(i.seconds)} 秒`
              : c.name === "bridge"
                ? `bridge ${String(i.kind)} ${JSON.stringify(String((c.input as { note?: string }).note ?? ""))}（補いの宣言。この後の同じ手順の操作が補った操作）`
                : c.name;
  return `[手順${i.step ?? 0}] ${clip(i.intent ?? "", 40)} — ${clip(body, 200)}`;
}

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
