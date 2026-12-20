import type { ExplorationReport } from "./schema.ts";
import { CLI } from "./config.ts";

const label: Record<string, string> = {
  feasible: "✅ 実現可能",
  feasible_with_assumptions: "⚠️ 前提付きで実現可能",
  blocked: "❌ 実現不可",
  ambiguous: "❓ 判断不能",
  mismatch: "🔀 仕様と食い違い",
};

/** 人間レビュー用の Markdown（探索 → 生成の間のレビューゲートで読む） */
const modeLabel: Record<string, string> = { llm: "LLM", agent: "エージェント", replay: "リプレイ（LLMなし）" };
const modeOf = (r: ExplorationReport) =>
  r.replayed !== undefined ? `リプレイ ${r.replayed} 件 + ${modeLabel[r.mode ?? ""] ?? "-"} ${r.steps.length - r.replayed} 件` : (modeLabel[r.mode ?? ""] ?? "-");

export function renderMarkdown(runId: string, reports: ExplorationReport[], unexplored: string[] = [], kept: string[] = []): string {
  const out: string[] = [`# 実現可能性レポート (${runId})`, ""];
  out.push("| ID | シナリオ | 判定 | 方式 | ターン | トークン(入/出) | 失敗試行 |", "|---|---|---|---|---|---|---|");
  for (const r of reports) {
    out.push(
      `| ${r.scenario.id} | ${r.scenario.title} | ${label[r.feasibility]} | ${modeOf(r)} | ${r.stats.turns} | ${r.stats.inputTokens.toLocaleString()} / ${r.stats.outputTokens.toLocaleString()} | ${r.stats.failedAttempts} |`,
    );
  }
  if (kept.length) out.push("", `既存のテストをそのまま使う（仕分けで通過・fixme・mismatch。探索なし）: ${kept.join(", ")}`);
  if (unexplored.length) out.push("", `未探索（LLM / サブエージェントでの探索が必要）: ${unexplored.join(", ")}`);
  out.push("", `レビュー: ダッシュボードの各シナリオで「承認 / 再探索 / 除外」と確認事項への回答を記録できます（\`${CLI} review <RUN>\` で一覧）。`);
  for (const r of reports) {
    const s = r.scenario;
    out.push("", `## ${s.id}: ${s.title} — ${label[r.feasibility]}`, "", r.summary, "");
    if (r.replayed !== undefined)
      out.push(
        `前回の操作のリプレイが途中で失敗したため、失敗した操作を${modeLabel[r.mode ?? ""] ?? ""}が直しました` +
          `（リプレイ ${r.replayed} 件・${modeLabel[r.mode ?? ""] ?? ""} ${r.steps.length - r.replayed} 件。画面の変更点に注意）。`,
        "",
      );
    if (r.healed?.length)
      out.push(
        "リプレイ中に、前回の対象が見つからなかった操作を LLM なしで置き換えました（置き換えた後、残りの操作と検証が通っています）。",
        "",
        ...r.healed.map((h) => `- ${h.intent ? `${h.intent}: ` : ""}\`${h.from}\` → \`${h.to}\`（${h.by === "table" ? "置き換え表" : "推定"}）`),
        "",
      );
    if (r.seed) out.push(`前提は seed \`${r.seed}\`（tests/seeds/index.ts。テストごとに再生してログインし直す）で満たしています。`, "");
    out.push("| 手順 | 状態 | メモ |", "|---|---|---|");
    for (const sr of r.stepResults) out.push(`| ${sr.specStep}. ${s.steps[sr.specStep - 1] ?? ""} | ${sr.status} | ${sr.note} |`);
    for (const er of r.expectedResults) out.push(`| 期待${er.index}. ${s.expected[er.index - 1] ?? ""} | ${er.status} | ${er.note} |`);
    if (r.assumptions.length) out.push("", "**置いた前提**", ...r.assumptions.map((a) => `- ${a}`));
    if (r.openQuestions.length) out.push("", "**確認したいこと**", ...r.openQuestions.map((a) => `- [ ] ${a}`));
    out.push("", "<details><summary>検証済みの操作</summary>", "", "```ts", ...r.steps.map((st) => st.code), "```", "</details>");
    out.push("", r.evidence.trace ? `trace: \`npx playwright show-trace .trailcache/runs/${runId}/${r.evidence.trace}\`` : "trace: なし（ログインのパスワードなど、秘密の値を入力した探索では残さない）");
  }
  return out.join("\n") + "\n";
}
