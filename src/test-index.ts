import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import { scenarioKey } from "./replay-cache.ts";
import type { Scenario } from "./schema.ts";

/**
 * 生成したテストの台帳（knowledge/tests.json）。テストがどの内容のシナリオから作られたかを残す。
 * 次の run の仕分け（trailcache triage）で「仕様は前回と同じか」を判定し、同じでテストが通るなら探索も生成もしない。
 * テストと一緒にリポジトリに含める。
 */
export interface TestEntry {
  /** シナリオ内容のハッシュ（src/replay-cache.ts の scenarioKey） */
  key: string;
  /** passed: 通ったテスト / fixme: 実現不可（blocked）で test.fixme にしたもの / mismatch: 仕様との食い違いを test.fail として残したもの */
  status: "passed" | "fixme" | "mismatch";
  at: string;
}

const file = () => path.join(config.knowledgeDir, "tests.json");

export function readTestIndex(): Record<string, TestEntry> {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf8"));
  } catch {
    return {};
  }
}

/** テストが通った（または fixme として保存した）ときに記録する。知識の保存に失敗してもテストの結果は変えない */
export function recordTest(scenario: Scenario, status: TestEntry["status"]): void {
  try {
    const all = readTestIndex();
    const key = scenarioKey(scenario);
    if (all[scenario.id]?.key === key && all[scenario.id]?.status === status) return;
    all[scenario.id] = { key, status, at: new Date().toISOString() };
    fs.mkdirSync(config.knowledgeDir, { recursive: true });
    const sorted = Object.fromEntries(Object.entries(all).sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })));
    const tmp = `${file()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(sorted, null, 2));
    fs.renameSync(tmp, file());
  } catch (err) {
    console.error(`tests.json の更新に失敗: ${(err as Error).message}`);
  }
}
