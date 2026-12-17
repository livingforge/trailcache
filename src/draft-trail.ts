import fs from "node:fs";
import path from "node:path";
import type { BrowserSession } from "./browser-tools.ts";
import { config } from "./config.ts";
import { scenarioKey } from "./replay-cache.ts";
import type { Scenario, ToolCall } from "./schema.ts";
import { scrubDeep } from "./secrets.ts";

/**
 * 途中の記録: まだ「実現可能」で終わっていない探索の、成功した操作の並び。
 * 操作のたびに保存し、探索が失敗・中断しても（探索担当の打ち切り・サーバーの停止・blocked での finish）、
 * 次の begin がそこまでを LLM なしで再生して続きから始められるようにする。実現可能で終われば消す（リプレイのキャッシュが引き継ぐ）。
 *   knowledge/drafts/<シナリオ内容のハッシュ>.json（コミットしない。run を作り直しても、内容が同じシナリオなら使う）
 */
export interface DraftTrail {
  scenario: Scenario;
  seed?: string;
  /** 記録済みの操作と、まだ再生していない残りの操作（実行順） */
  calls: ToolCall[];
  savedAt: string;
  /** 記録した探索（<RUN>/<SID>） */
  source: string;
}

const file = (s: Scenario) => path.join(config.knowledgeDir, "drafts", `${scenarioKey(s)}.json`);

/** セッションの操作の並び（記録済み + 再生していない残り）。再生できない記録（ツール呼び出しが残っていない）があれば undefined */
export function trailOf(session: BrowserSession): { seed?: string; calls: ToolCall[]; done: number } | undefined {
  if (session.steps.some((s) => !s.call)) return undefined;
  return {
    ...(session.seed ? { seed: session.seed } : {}),
    calls: [...session.steps.map((s) => s.call!), ...(session.resume?.pending() ?? [])],
    done: session.steps.length,
  };
}

/** 今の記録を保存する。操作がまだ無ければ何もしない（前に保存した記録を、始めたばかりの探索で消さない） */
export function saveDraft(session: BrowserSession, scenario: Scenario, source: string): void {
  try {
    const t = trailOf(session);
    if (!t?.calls.length) return;
    const draft: DraftTrail = { scenario, ...(t.seed ? { seed: t.seed } : {}), calls: t.calls, savedAt: new Date().toISOString(), source };
    fs.mkdirSync(path.dirname(file(scenario)), { recursive: true });
    fs.writeFileSync(file(scenario), JSON.stringify(scrubDeep(draft), null, 2));
  } catch (err) {
    console.error(`途中の記録の保存に失敗: ${(err as Error).message}`); // 探索は続ける
  }
}

/** 途中の記録。newerThan（リプレイのキャッシュの保存・再探索の指示の時刻）より前のものは使わない */
export function loadDraft(s: Scenario, ...newerThan: (string | undefined)[]): DraftTrail | undefined {
  try {
    const d = JSON.parse(fs.readFileSync(file(s), "utf8")) as DraftTrail;
    return d.calls.length && newerThan.every((t) => !t || d.savedAt > t) ? d : undefined;
  } catch {
    return undefined;
  }
}

export function removeDraft(s: Scenario): void {
  fs.rmSync(file(s), { force: true });
}
