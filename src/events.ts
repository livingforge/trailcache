import fs from "node:fs";
import path from "node:path";
import { scrubJson } from "./secrets.ts";

/**
 * 実行イベントを runs/<runId>/events.jsonl に追記する。
 * ダッシュボードはこのファイルを tail して可視化する（エージェント本人に報告させず、ハーネス側で記録する）。
 */
export interface RunEvent {
  ts: number;
  type: string;
  scenarioId?: string;
  [key: string]: unknown;
}

export function makeRunId(specPath: string): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${path.basename(specPath, path.extname(specPath))}`;
}

export class EventLog {
  readonly file: string;

  constructor(readonly runDir: string, private readonly quiet = false) {
    fs.mkdirSync(runDir, { recursive: true });
    this.file = path.join(runDir, "events.jsonl");
  }

  emit(type: string, data: Record<string, unknown> = {}, scenarioId?: string): void {
    // 秘密の値（入力欄の中身・テストの出力に出たもの）は env:NAME に置き換えて残す
    const ev: RunEvent = { ts: Date.now(), type, ...(scenarioId ? { scenarioId } : {}), ...data };
    const raw = JSON.stringify(ev);
    const line = scrubJson(raw);
    fs.appendFileSync(this.file, line + "\n");
    if (!this.quiet) console.log(formatForConsole(line === raw ? ev : (JSON.parse(line) as RunEvent)));
  }
}

function formatForConsole(ev: RunEvent): string {
  const sid = ev.scenarioId ? `[${ev.scenarioId}] ` : "";
  switch (ev.type) {
    case "tool_call":
      return `${sid}→ ${ev.name}: ${ev.intent ?? ""}`;
    case "tool_result":
      return `${sid}  ${ev.ok ? "✓" : "✗"} ${String(ev.summary ?? "").split("\n")[0]}`;
    case "thinking":
    case "agent_text":
      return `${sid}  💭 ${String(ev.text).replace(/\s+/g, " ").slice(0, 120)}`;
    case "screenshot":
    case "usage":
      return `${sid}  · ${ev.type}`;
    case "scenarios":
      return `scenarios: ${(ev.scenarios as { id: string }[]).map((s) => s.id).join(", ")}`;
    // 画面マップ（ダッシュボードの「画面遷移」用）は件数・移動だけ
    case "map_snapshot":
    case "map_update":
      return `${sid}  · ${ev.type}: 画面 ${(ev.screens as unknown[]).length}・遷移 ${(ev.transitions as unknown[]).length}`;
    case "position":
      return `${sid}  · ${ev.actor}: ${ev.from ?? "（開始）"} → ${ev.to}`;
    default: {
      // 大きなペイロード（中間表現・コード・実行出力）はファイルにだけ残し、コンソールには出さない
      const { ts, type, scenarioId, report, code, output, ...rest } = ev;
      return `${sid}${type} ${JSON.stringify(rest)}`;
    }
  }
}
