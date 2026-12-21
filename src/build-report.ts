import { undeclaredUses, type BrowserSession } from "./browser-tools.ts";
import { BRIDGE_LABEL, bridgesOf } from "./bridge.ts";
import type { ExplorationReport, ExploreMode, FinishInput, Mismatch, RecordedStep, Scenario } from "./schema.ts";

/**
 * finish の手順ごと・期待結果ごとの結果を、記録から埋める（LLM に全手順分を書かせない）。
 *   手順 N    … 書かれていればそのまま。無ければ、手順 N の操作・検証が 1 つでも記録されていれば ok、無ければ not_checked
 *   期待結果 K … 書かれていればそのまま。無ければ、check（expected K）が記録されていれば ok、無ければ not_checked
 *   補った手順（bridge の宣言がある手順）は、ok と書かれていても mismatch（補いの説明を付ける）。blocked・ambiguous と書かれていればそのまま
 * unverified は、埋めた結果が not_checked になったもの（「実現可能」と言うには検証が足りない所）。
 */
export function completeFinish(scenario: Scenario, steps: RecordedStep[], f: FinishInput): { finish: FinishInput; unverified: string[] } {
  const unverified: string[] = [];
  const bridges = bridgesOf(steps);
  const step_results = scenario.steps.map((_, i) => {
    const given = f.step_results.find((r) => r.step === i + 1);
    const bridge = bridges.find((d) => d.specStep === i + 1);
    if (bridge && (!given || given.status === "ok" || given.status === "not_checked"))
      return { step: i + 1, status: "mismatch" as const, note: `${given?.status === "ok" && given.note.trim() ? given.note : bridge.note}（${BRIDGE_LABEL[bridge.kind]}で補って続けた）` };
    if (given) return given;
    const done = steps.some((s) => s.specStep === i + 1);
    if (!done) unverified.push(`手順${i + 1}（記録された操作がない）`);
    return { step: i + 1, status: done ? ("ok" as const) : ("not_checked" as const), note: "" };
  });
  const expected_results = scenario.expected.map((_, i) => {
    const given = f.expected_results.find((r) => r.index === i + 1);
    if (given) return given;
    const done = steps.some((s) => s.kind === "assert" && s.expectedIndex === i + 1);
    if (!done) unverified.push(`期待結果${i + 1}（check --expected ${i + 1} の記録がない）`);
    return { index: i + 1, status: done ? ("ok" as const) : ("not_checked" as const), note: "" };
  });
  // 仕様に無い番号で書かれたもの（手順 0 の前提など）も落とさない
  const extraSteps = f.step_results.filter((r) => r.step < 1 || r.step > scenario.steps.length);
  const extraExpected = f.expected_results.filter((r) => r.index < 1 || r.index > scenario.expected.length);
  return { finish: { ...f, step_results: [...step_results, ...extraSteps], expected_results: [...expected_results, ...extraExpected] }, unverified };
}

const FEASIBLE = (f: FinishInput) => f.feasibility === "feasible" || f.feasibility === "feasible_with_assumptions";

/**
 * 食い違い（mismatch）の報告が、判定・証拠とそろっているか。そろっていなければ、直し方を返す（finish を受け付けない）。
 *   - mismatch とした手順・期待結果には、仕様と画面の違いの説明が要る
 *   - 期待結果の mismatch には、仕様どおりの check が失敗した記録が要る（探索担当の申告だけにしない。その検証がテストに残る）
 *   - mismatch の手順・期待結果があるのに「実現可能」とは言えない。逆に、判定が mismatch なら 1 つは要る
 *   - 補った手順（bridge）があれば、それも食い違い。実現可能とは言えない（説明は宣言のものを使う）
 */
export function mismatchFinishError(session: Pick<BrowserSession, "failedChecks" | "steps">, f: FinishInput): string | undefined {
  const steps = f.step_results.filter((r) => r.status === "mismatch");
  const expected = f.expected_results.filter((r) => r.status === "mismatch");
  const bridges = bridgesOf(session.steps);
  if (bridges.length && FEASIBLE(f))
    return (
      `手順${bridges.map((b) => b.specStep).join("、")}を補って続けたので、仕様どおりには実行できていません。feasibility は mismatch にしてください` +
      `（補った手順は自動で mismatch になります。補いが誤りなら undo / edit で宣言を外してください）`
    );
  if (f.feasibility === "mismatch" && !steps.length && !expected.length && !bridges.length)
    return (
      `mismatch ですが、どこが食い違うかが書かれていません。食い違う手順・期待結果を明示してください: ` +
      `--expected-result "K:mismatch:仕様は「…」、画面は「…」" / --step-result "N:mismatch:仕様は「…」、画面は「…」"`
    );
  if ((steps.length || expected.length) && FEASIBLE(f))
    return `mismatch とした手順・期待結果があります。feasibility は mismatch にしてください（アプリに合わせた検証で feasible にしない）`;
  const blank = [...steps.map((r) => `手順${r.step}`), ...expected.map((r) => `期待結果${r.index}`)].filter((_, i) => ![...steps, ...expected][i].note.trim());
  if (blank.length) return `${blank.join("、")} の mismatch に説明がありません。「仕様は「…」、画面は「…」」の形で書いてください`;
  const noProof = expected.filter((r) => !session.failedChecks.has(r.index)).map((r) => r.index);
  if (noProof.length)
    return (
      `期待結果${noProof.join("、")} を mismatch とするには、仕様の文言どおりの検証が失敗した記録が要ります。` +
      `check … --expected ${noProof[0]} を仕様どおりの値で 1 回実行してください（失敗したその検証が、テストにそのまま残ります）`
    );
  return undefined;
}

/**
 * finish で mismatch とした手順・期待結果 → 食い違いの一覧（期待結果には、失敗した仕様どおりの検証を添える）。
 * 補った手順には、補い方と、仕様の対象があるかの検証（あれば。テストでは補いの宣言の位置に置く）を添える
 */
function mismatchesOf(session: Pick<BrowserSession, "failedChecks" | "steps">, f: FinishInput): Mismatch[] {
  const bridges = bridgesOf(session.steps);
  return [
    ...f.step_results
      .filter((r) => r.status === "mismatch")
      .map((r): Mismatch => {
        const b = bridges.find((d) => d.specStep === r.step);
        return {
          target: "step",
          index: r.step,
          note: r.note,
          ...(b ? { bridge: b.kind, afterSeq: b.seq, ...(b.literal ? { code: b.literal } : {}), ...(b.actual ? { actual: b.actual } : {}) } : {}),
        };
      }),
    ...f.expected_results.filter((r) => r.status === "mismatch").map((r): Mismatch => ({ target: "expected", index: r.index, note: r.note, ...session.failedChecks.get(r.index) })),
  ];
}

/** finish の入力 + 記録済みステップ → 中間表現。API 直結・CLI（サブエージェント）・リプレイで共用 */
export function buildReport(o: {
  scenario: Scenario;
  finish?: FinishInput;
  abortNote?: string;
  session: BrowserSession;
  runDir: string;
  mode: ExploreMode;
  stats: Omit<ExplorationReport["stats"], "failedAttempts">;
}): ExplorationReport {
  const { scenario, session } = o;
  const f: FinishInput = o.finish ?? {
    feasibility: "ambiguous",
    summary: o.abortNote ?? "探索が完了しませんでした",
    step_results: scenario.steps.map((_, i) => ({ step: i + 1, status: "not_checked", note: "" })),
    expected_results: scenario.expected.map((_, i) => ({ index: i + 1, status: "not_checked", note: "" })),
    assumptions: [],
    open_questions: [],
  };
  if (o.finish) Object.assign(f, completeFinish(scenario, session.steps, f).finish);
  // 引き継ぎ後に undo でリプレイ分を外した場合も正しく数える
  const replayed = session.steps.filter((s) => session.replayedSeqs.has(s.seq)).length;
  // 宣言の無い変数を使った記録が残ったまま保存するとき（差し戻しても直らなかった・リプレイ）は、確認事項として残す
  const undeclared = undeclaredUses(session.steps);
  if (undeclared.length)
    f.open_questions = [
      ...f.open_questions,
      `記録したコードが宣言の無い変数（${undeclared.map((u) => u.name).join(", ")}）を使っている。そのページを開く操作が記録に無いので、テストはそのままでは動かない（探索し直すか、開く操作をテストに足す）`,
    ];
  const mismatches = mismatchesOf(session, f);
  // 食い違いは、仕様の誤りかアプリの不具合かを人が決める。レビューの確認事項として出す
  for (const m of mismatches) {
    const what = m.target === "step" ? `手順${m.index}「${scenario.steps[m.index - 1] ?? ""}」` : `期待結果${m.index}「${scenario.expected[m.index - 1] ?? ""}」`;
    // 補った手順の note には「（置き換えで補って続けた）」が付いている（completeFinish）
    f.open_questions = [...f.open_questions, `仕様との食い違い: ${what} — ${m.note}。仕様の誤りか、アプリの不具合か`];
  }
  return {
    scenario,
    feasibility: f.feasibility,
    summary: f.summary,
    stepResults: f.step_results.map((r) => ({ specStep: r.step, status: r.status, note: r.note })),
    expectedResults: f.expected_results,
    assumptions: f.assumptions,
    openQuestions: f.open_questions,
    ...(mismatches.length ? { mismatches } : {}),
    ...(session.seed ? { seed: session.seed } : {}),
    mode: o.mode,
    ...(session.handedOff && o.mode !== "replay" ? { replayed } : {}),
    ...(session.healed.length ? { healed: session.healed } : {}),
    steps: session.steps,
    stats: { ...o.stats, failedAttempts: session.failedAttempts },
    evidence: {
      ...(session.keepsTrace ? { trace: relative(o.runDir, session.tracePath) } : {}),
      screenshotsDir: relative(o.runDir, session.shotsDir),
    },
  };
}

function relative(root: string, p: string): string {
  return p.slice(root.length + 1).replace(/\\/g, "/");
}
