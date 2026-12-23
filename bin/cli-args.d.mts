// cli-args.mjs の型（src/agent-runner.ts から使う）

export interface CliIO {
  /** "-" か未指定なら標準入力、それ以外はファイルの JSON */
  readJson(src?: string): any;
  /** 同じく文字列 */
  readText(src?: string): string;
  /** ファイルのパスをプロジェクト直下からの相対パスにする */
  relToRoot(p: string): string;
}

export type CliRequest =
  | { cmd: string; args: Record<string, unknown>; waitSec?: number; batch?: undefined }
  | { batch: { ids: { scenario_id: string; run_id: string }; lines: string[] }; waitSec?: number; cmd?: undefined; args?: undefined };

export function defaultIO(relToRoot?: (p: string) => string): CliIO;
export function buildRequest(cmd: string, argv: string[], io?: CliIO, cli?: string): CliRequest;
export function batchLine(ids: { scenario_id: string; run_id: string }, line: string): { cmd: string; args: Record<string, unknown> };
export function runBatch(
  ids: { scenario_id: string; run_id: string },
  lines: string[],
  send: (cmd: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean; rules?: string }>,
): Promise<{ text: string; isError: boolean }>;
export function tokenize(line: string): string[];
export function undoMsysPathConversion(args: string[], env?: NodeJS.ProcessEnv, driveExists?: (d: string) => boolean): string[];
export function decodeInput(buf: Buffer, what: string): string;
export const BROWSER_CMDS: Set<string>;
export const ACTIONS: Set<string>;
export const POWERSHELL_HINT: string;
