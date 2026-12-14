import { client, common, zodHelpers } from "./llm.ts";
import { ScenarioListSchema, type Scenario } from "./schema.ts";

/** 自由形式のテスト仕様（Markdown等）→ シナリオ一覧（構造化出力） */
export async function parseSpecWithLLM(specText: string): Promise<Scenario[]> {
  const { betaZodOutputFormat } = await zodHelpers();
  const res = await (await client()).beta.messages.parse({
    ...common(),
    max_tokens: 16000,
    output_config: { effort: "low", format: betaZodOutputFormat(ScenarioListSchema) },
    system:
      "テスト仕様書からテストシナリオを抽出してください。仕様に書かれている内容だけを忠実に構造化し、" +
      "手順や期待結果を追加・推測しないでください。仕様にIDがあればそのまま使ってください。",
    messages: [{ role: "user", content: specText }],
  });
  if (res.stop_reason === "refusal") throw new Error("仕様の解析がモデルに拒否されました");
  if (!res.parsed_output) throw new Error("仕様の解析結果を取得できませんでした");
  return res.parsed_output.scenarios;
}

/**
 * 仕様ファイルをテキストとして読む。UTF-8 のテキストとして読めないもの（Excel・Word・PDF などのバイナリ、
 * Shift_JIS などの別の文字コード）は undefined。文字化けした内容を共通情報として探索担当に渡さないため。
 */
export function readSpecText(buf: Buffer): string | undefined {
  if (buf.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^﻿/, "");
  } catch {
    return undefined;
  }
}

/**
 * 仕様の共通情報（最初のシナリオ見出しより前: 対象URL・テストユーザー・テストデータなど）。
 * シナリオに分割すると落ちてしまうので、run ごとに保存して探索担当に渡す。
 */
export function specPreamble(specText: string, max = 3000): string {
  const lines = specText.split(/\r?\n/);
  const firstScenario = lines.findIndex((l) => /^##\s/.test(l));
  const head = (firstScenario >= 0 ? lines.slice(0, firstScenario) : lines.slice(0, 40)).join("\n").trim();
  return head.length > max ? head.slice(0, max) + "\n…(省略)" : head;
}

/**
 * API を使わない簡易パーサ（specs/sample-spec.md の書式）。LLM に抽出させなくても読める仕様は、これで読む。
 *   ## S1: タイトル
 *   - 前提: ...
 *   - 手順:
 *     1. ...
 *   - 期待結果:
 *     - ...
 * issues は読み取れなかった箇所。1 つでもあれば、呼び出し側は LLM に抽出を任せる（黙って取りこぼさない）。
 */
export function parseSpecDetailed(specText: string): { scenarios: Scenario[]; issues: string[] } {
  const scenarios: Scenario[] = [];
  const issues: string[] = [];
  let cur: Scenario | undefined;
  let section: "steps" | "expected" | "pre" | undefined;
  const listOf = (c: Scenario, sec: "steps" | "expected" | "pre") => (sec === "pre" ? c.preconditions : sec === "steps" ? c.steps : c.expected);
  for (const raw of specText.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const h = line.match(/^##\s+([A-Za-z0-9_-]+)\s*[:：]\s*(.+)$/);
    if (h) {
      if (scenarios.some((x) => x.id === h[1])) issues.push(`ID が重複: ${h[1]}`);
      cur = { id: h[1], title: h[2].trim(), preconditions: [], steps: [], expected: [] };
      scenarios.push(cur);
      section = undefined;
      continue;
    }
    if (!line.trim()) continue;
    // 最初のシナリオより前は仕様の共通情報（specPreamble）
    if (!cur) continue;
    if (/^#{1,6}\s/.test(line)) {
      issues.push(`シナリオの見出し（## ID: タイトル）として読めない見出し: ${line.trim()}`);
      continue;
    }
    const top = line.match(/^-\s*(前提|前提条件|事前条件|手順|操作手順|期待結果|期待)\s*[:：]?\s*(.*)$/);
    if (top) {
      section = top[1].includes("前") ? "pre" : top[1].includes("手順") ? "steps" : "expected";
      if (top[2]) listOf(cur, section).push(...(section === "pre" ? top[2].split(/、(?=.)/) : [top[2]]).map((x) => x.trim()));
      continue;
    }
    const item = line.match(/^\s+(?:\d+[.)]|-|\*)\s+(.+)$/);
    if (item && section) listOf(cur, section).push(item[1].trim());
    else issues.push(`${cur.id}: 読み取れない行「${line.trim().slice(0, 60)}」`);
  }
  for (const c of scenarios) {
    if (!c.steps.length) issues.push(`${c.id}: 手順が無い`);
    if (!c.expected.length) issues.push(`${c.id}: 期待結果が無い`);
  }
  return { scenarios, issues };
}

/** 読み取れた分だけを返す（smoke テストや API 直結モードのオフライン確認用） */
export function parseSpecHeuristic(specText: string): Scenario[] {
  return parseSpecDetailed(specText).scenarios;
}
