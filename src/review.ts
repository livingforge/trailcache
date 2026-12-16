import { scrubDeep } from "./secrets.ts";
import fs from "node:fs";
import path from "node:path";

/**
 * レビューゲートの結果（runs/<run>/review.json）。ダッシュボードの承認ボタン、または CLI の `trailcache review` で書く。
 *   approve   … テスト生成に進めてよい
 *   reexplore … コメント・回答を反映して探索し直す（begin に載る）
 *   exclude   … 生成しない
 */
export type Decision = "approve" | "reexplore" | "exclude";
export const DECISIONS: Decision[] = ["approve", "reexplore", "exclude"];
export const DECISION_LABEL: Record<Decision, string> = { approve: "承認", reexplore: "再探索", exclude: "除外" };

export interface ReviewEntry {
  decision: Decision;
  /** 探索担当の確認事項（openQuestions）への回答。同じ順番 */
  answers: string[];
  comment: string;
  at: string;
  by: "dashboard" | "cli";
}

const file = (runDir: string) => path.join(runDir, "review.json");

export function readReview(runDir: string): Record<string, ReviewEntry> {
  try {
    return JSON.parse(fs.readFileSync(file(runDir), "utf8"));
  } catch {
    return {};
  }
}

export function writeReview(runDir: string, sid: string, entry: ReviewEntry | undefined): void {
  const all = readReview(runDir);
  if (entry) all[sid] = entry;
  else delete all[sid];
  const tmp = `${file(runDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(scrubDeep(all), null, 2));
  fs.renameSync(tmp, file(runDir));
}

/** 生成してよいか。review.json が無い run（チャットで承認した場合など）は止めない */
export function generationBlockedReason(runDir: string, sid: string): string | undefined {
  if (!fs.existsSync(file(runDir))) return undefined;
  const r = readReview(runDir)[sid];
  if (!r) return undefined;
  if (r.decision === "exclude") return `${sid} はレビューで「除外」されています`;
  if (r.decision === "reexplore") return `${sid} はレビューで「再探索」になっています（探索し直してから生成してください）`;
  return undefined;
}

/**
 * 利用者からの補足（runs/<run>/notes.json）。探索の前に親が利用者に確かめたこと（行き先の候補が複数ある手順でどれを指すか、など）を
 * `trailcache note <SID>@<RUN> "…"` で書き、begin で探索担当に渡す。レビュー（review.json）と違い、生成してよいかの判断には関わらない
 */
const notesFile = (runDir: string) => path.join(runDir, "notes.json");

export function readNotes(runDir: string): Record<string, string[]> {
  try {
    return JSON.parse(fs.readFileSync(notesFile(runDir), "utf8"));
  } catch {
    return {};
  }
}

export function addNote(runDir: string, sid: string, text: string): string[] {
  const all = readNotes(runDir);
  all[sid] = [...(all[sid] ?? []).filter((t) => t !== text), text];
  const tmp = `${notesFile(runDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(scrubDeep(all), null, 2));
  fs.renameSync(tmp, notesFile(runDir));
  return all[sid];
}
