import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import { readReview } from "./review.ts";
import { renderScreenMap } from "./screen-map.ts";
import { renderSeeds } from "./seeds.ts";
import { extractSourceHints } from "./source-hints.ts";
import type { Scenario } from "./schema.ts";

/**
 * 探索担当に最初に渡す「事前知識」。CLI の begin と API 直結モードの初期メッセージで共用する。
 *   仕様の共通情報 / 利用できる seed / ソースから抽出したヒント / 画面マップ / 前回探索へのレビュー
 * どれも LLM なしで作れる情報で、探索のやり直し（＝トークン）を減らすためのもの。
 */
export function explorerBriefing(o: { runDir: string; scenario: Scenario; context: string; handoff?: boolean; /** このシナリオの共通操作（src/plan.ts） */ commons?: string }): string {
  const { scenario } = o;
  const parts: string[] = [];
  parts.push(`## 仕様の共通情報（テストユーザー・テストデータなど）\n${o.context || "(なし)"}`);
  if (config.allowedOrigins.length)
    parts.push(`## 通信を許可している対象アプリ以外のオリジン（iframe・ポップアップなど。これ以外の外部への通信はブロック）\n${config.allowedOrigins.map((x) => `- ${x}`).join("\n")}`);

  if (o.commons && !o.handoff)
    parts.push(
      `## このシナリオの共通操作（run の開始時に全シナリオを見比べて決めたもの。このとおりに seed を使う）\n` +
        `ほかのシナリオと共通する操作は seed（検証済みの操作の再生）で行う。自分で1つずつ操作しない。\n${o.commons}`,
    );

  // リプレイからの引き継ぎでは、seed は適用済みで今の画面も渡すので、seed・ソースのヒント・画面マップは省く（トークン削減）
  const seeds = o.handoff ? "" : renderSeeds(scenario.preconditions);
  if (seeds)
    parts.push(
      `## 利用できる seed（前提条件を満たした保存済みの状態）\n` +
        `前提条件に合うものがあれば、最初に use-seed で適用すると前提の操作を省略できる（テストも同じ seed を使う）。\n${seeds}`,
    );

  const review = readReview(o.runDir)[scenario.id];
  if (review && (review.comment || review.answers.some(Boolean))) {
    const qa = review.answers
      .map((a, i) => (a ? `- 確認事項${i + 1}への回答: ${a}` : ""))
      .filter(Boolean)
      .join("\n");
    parts.push(`## 前回の探索へのレビュー（反映すること）\n${[review.comment && `- コメント: ${review.comment}`, qa].filter(Boolean).join("\n")}`);
  }

  if (o.handoff) return parts.join("\n\n");

  const source = readRunFile(o.runDir, "source.md");
  if (source) parts.push(`## 対象アプリのソースから抽出したヒント（静的解析。存在の手掛かりであり、実際に確かめること）\n${source}`);

  const scenarioText = [scenario.title, ...scenario.preconditions, ...scenario.steps, ...scenario.expected].join(" ");
  const map = renderScreenMap(scenarioText);
  if (map)
    parts.push(
      `## 画面マップ（過去の探索で分かっている画面・要素・遷移。✓=操作・検証に成功したロケーター / ・=画面上で見えただけ）\n` +
        `✓ のロケーターは優先して使ってよい。ただし画面が変わっている可能性があるので、結果は必ず確認する。\n${map}`,
    );
  return parts.join("\n\n");
}

/** run 作成時にソースのヒントを抽出して runs/<run>/source.md に保存する（run の間は固定） */
export function writeSourceHints(runDir: string, dirs: string[] = config.sourceDirs): string {
  const md = dirs.length ? extractSourceHints(dirs) : "";
  if (md) fs.writeFileSync(path.join(runDir, "source.md"), md);
  return md;
}

function readRunFile(runDir: string, name: string): string {
  const f = path.join(runDir, name);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
}
