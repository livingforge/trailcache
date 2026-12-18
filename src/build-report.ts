import { undeclaredUses, type BrowserSession } from "./browser-tools.ts";
import type { ExplorationReport, ExploreMode, FinishInput, RecordedStep, Scenario } from "./schema.ts";

/**
 * finish の手順ごと・期待結果ごとの結果を、記録から埋める（LLM に全手順分を書かせない）。
 *   手順 N    … 書かれていればそのまま。無ければ、手順 N の操作・検証が 1 つでも記録されていれば ok、無ければ not_checked
 *   期待結果 K … 書かれていればそのまま。無ければ、check（expected K）が記録されていれば ok、無ければ not_checked
 * unverified は、埋めた結果が not_checked になったもの（「実現可能」と言うには検証が足りない所）。
 */
export function completeFinish(scenario: Scenario, steps: RecordedStep[], f: FinishInput): { finish: FinishInput; unverified: string[] } {
  const unverified: string[] = [];
  const step_results = scenario.steps.map((_, i) => {
    const given = f.step_results.find((r) => r.step === i + 1);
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
  return {
    scenario,
    feasibility: f.feasibility,
    summary: f.summary,
    stepResults: f.step_results.map((r) => ({ specStep: r.step, status: r.status, note: r.note })),
    expectedResults: f.expected_results,
    assumptions: f.assumptions,
    openQuestions: f.open_questions,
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
