import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import { scrubDeep } from "./secrets.ts";
import type { ExplorationReport, RecordedStep, Scenario, ToolCall } from "./schema.ts";

/**
 * リプレイ（LLM なしの探索）: 同じ内容のシナリオを以前に探索して成功していれば、そのときの検証済みツール呼び出しを
 * そのまま再実行する。全部通れば探索済みとして扱い、どこかで失敗したら（画面が変わった）LLM 探索に回す。
 *   キャッシュ: knowledge/replays/<シナリオ内容のハッシュ>.json
 */
export interface ReplayCache {
  key: string;
  scenario: Scenario;
  seed?: string;
  feasibility: ExplorationReport["feasibility"];
  summary: string;
  stepResults: ExplorationReport["stepResults"];
  expectedResults: ExplorationReport["expectedResults"];
  assumptions: string[];
  calls: ToolCall[];
  /**
   * そのときの検証済み操作（コード付き。calls と同じ順）。次に画面が変わって探索し直したとき、
   * 既存のテストに当てる差分（src/patch.ts）の「変更前」になる。以前の形式のキャッシュには無い
   */
  steps?: CachedStep[];
  savedAt: string;
  source: string;
}

/** キャッシュに残す操作（スクショなど、再生にも差分にも要らないものは落とす） */
export type CachedStep = Pick<RecordedStep, "specStep" | "expectedIndex" | "kind" | "intent" | "code" | "page" | "url" | "from" | "call">;

const dir = () => path.join(config.knowledgeDir, "replays");

/** ID は含めない（仕様の番号が振り直されても、内容が同じなら再利用する） */
export function scenarioKey(s: Scenario): string {
  const body = JSON.stringify([s.title, s.preconditions, s.steps, s.expected]);
  return crypto.createHash("sha256").update(body).digest("hex").slice(0, 16);
}

export function loadReplayCache(s: Scenario): ReplayCache | undefined {
  const f = path.join(dir(), `${scenarioKey(s)}.json`);
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as ReplayCache) : undefined;
}

/** すべてのキャッシュ（同じ手順で始まるシナリオの操作を探すのに使う。src/plan.ts） */
export function listReplayCaches(): ReplayCache[] {
  if (!fs.existsSync(dir())) return [];
  return fs
    .readdirSync(dir())
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap((f) => {
      try {
        return [JSON.parse(fs.readFileSync(path.join(dir(), f), "utf8")) as ReplayCache];
      } catch {
        return [];
      }
    });
}

/** 実現可能と判定され、全ステップのツール呼び出しが残っているものだけ保存する */
export function saveReplayCache(report: ExplorationReport, source: string): boolean {
  if (report.feasibility !== "feasible" && report.feasibility !== "feasible_with_assumptions") return false;
  if (!report.steps.length || report.steps.some((s) => !s.call)) return false;
  const cache: ReplayCache = {
    key: scenarioKey(report.scenario),
    scenario: report.scenario,
    ...(report.seed ? { seed: report.seed } : {}),
    feasibility: report.feasibility,
    summary: report.summary.replace(/^\[リプレイ\] /, ""),
    stepResults: report.stepResults,
    expectedResults: report.expectedResults,
    assumptions: report.assumptions,
    calls: report.steps.map((s) => s.call!),
    steps: report.steps.map(({ specStep, expectedIndex, kind, intent, code, page, url, from, call }) => ({
      specStep,
      ...(expectedIndex ? { expectedIndex } : {}),
      kind,
      intent,
      code,
      ...(page ? { page } : {}),
      url,
      ...(from ? { from } : {}),
      call,
    })),
    savedAt: new Date().toISOString(),
    source,
  };
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(path.join(dir(), `${cache.key}.json`), JSON.stringify(scrubDeep(cache), null, 2));
  return true;
}
