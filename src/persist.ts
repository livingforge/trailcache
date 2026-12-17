import fs from "node:fs";
import path from "node:path";
import { emitMapUpdate, type BrowserSession } from "./browser-tools.ts";
import { removeDraft } from "./draft-trail.ts";
import { recordSubstitutions } from "./heal.ts";
import { loadReplayCache, saveReplayCache, type ReplayCache } from "./replay-cache.ts";
import { recordSteps } from "./screen-map.ts";
import type { ExplorationReport } from "./schema.ts";
import { scrubDeep } from "./secrets.ts";

/**
 * 探索 1 シナリオの終了処理（API 直結・サブエージェント・リプレイで共通）:
 *   中間表現の保存 / 画面マップへの反映 / リプレイ用キャッシュの更新
 */
export function persistExploration(runDir: string, report: ExplorationReport, session: BrowserSession): void {
  const dir = path.join(runDir, "exploration");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${report.scenario.id}.json`), JSON.stringify(scrubDeep(report), null, 2));
  // 知識の蓄積に失敗しても探索結果は残す
  try {
    const diff = recordSteps(report.steps, session.titles, `${report.scenario.id}@${path.basename(runDir)}`, runDir);
    emitMapUpdate(session.events, diff, { actor: report.scenario.id, scenarioId: report.scenario.id, by: "explore" });
  } catch (err) {
    console.error(`screen-map の更新に失敗: ${(err as Error).message}`);
  }
  try {
    keepPrevious(runDir, report);
    learnSubstitutions(runDir, report);
    // 実現可能で終わったら、途中の記録は要らない（次からはキャッシュを再生する）。それ以外の判定では残し、次の begin が続きから始める
    if (saveReplayCache(report, `${path.basename(runDir)}/${report.scenario.id}`)) removeDraft(report.scenario);
  } catch (err) {
    console.error(`replay キャッシュの保存に失敗: ${(err as Error).message}`);
  }
}

/** 探索し直して対象だけが変わった操作を、置き換え表に残す（ほかのシナリオのリプレイが LLM なしで使う） */
function learnSubstitutions(runDir: string, report: ExplorationReport): void {
  if (report.feasibility !== "feasible" && report.feasibility !== "feasible_with_assumptions") return;
  const old = loadReplayCache(report.scenario);
  if (!old || report.steps.some((s) => !s.call)) return;
  recordSubstitutions(old.calls, report.steps.map((s) => s.call!), `${path.basename(runDir)}/${report.scenario.id}`);
}

const previousFile = (runDir: string, sid: string) => path.join(runDir, "previous", `${sid}.json`);

/**
 * 探索し直して操作が変わったとき、上書きする前のキャッシュを runs/<RUN>/previous/<SID>.json に残す。
 * 既存のテストはこの「変更前」の操作から作られているので、新しい操作との差分だけをテストに当てられる（trailcache patch）。
 * 同じ run で何度探索し直しても、最初の 1 回だけ残す（テストが対応しているのは run の開始前の操作）。
 */
function keepPrevious(runDir: string, report: ExplorationReport): void {
  const file = previousFile(runDir, report.scenario.id);
  if (fs.existsSync(file)) return;
  const old = loadReplayCache(report.scenario);
  if (!old?.steps) return;
  const same = old.seed === report.seed && old.steps.length === report.steps.length && old.steps.every((s, i) => s.code === report.steps[i].code);
  if (same) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(scrubDeep(old), null, 2));
}

/** この run で探索し直す前の操作（無ければ、操作は変わっていないか、以前の形式のキャッシュで比べられない） */
export function loadPrevious(runDir: string, sid: string): ReplayCache | undefined {
  const file = previousFile(runDir, sid);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as ReplayCache) : undefined;
}
