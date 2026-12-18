import path from "node:path";
import { config } from "./config.ts";
import type { EventLog } from "./events.ts";
import type { Plan } from "./plan.ts";

/**
 * 探索・再生の前に、アプリのデータを初期状態に戻す。
 * 再生は操作を先頭からやり直すので、前回の操作で変わったデータが残っていると、二重に登録される・途中で止まる・
 * 前回のデータを見て検証が通ってしまう。仕様の共通情報に初期化の方法（src/plan.ts の parseReset）があるときだけ行う。
 *
 * 初期化は全データに効くので、ほかの探索・クロール・テストがアプリを使っている間は行わない（進行中のデータを消してしまう）。
 * 使用中かどうかは、このプロセスの中で開いているブラウザのセッションと、実行中のテストで数える。
 *
 * ただし、前の初期化の後にそのシナリオ自身がアプリを使っていたとき（再探索・編集・途中からの再開）は、見送らない。
 * 自分が前回変えたデータ（変更済みのパスワード・登録済みの申請など）が必ず残っていて、先頭からのやり直しが通らないので、
 * ほかの処理が終わるのを待ってから初期化する（config.resetWaitMs まで。待つ間、ほかの処理は新しく使い始めない）。
 */
interface Use {
  /** 同じ key の使用（同じシナリオ自身）は、初期化の妨げに数えない */
  key: string;
  label: string;
}
const using = new Map<object, Use>();
/** 前の初期化の後にアプリを使ったシナリオ（ID）。run をまたいでも、同じシナリオは同じデータを変える */
const dirty = new Set<string>();
const sidOf = (key: string): string => key.slice(key.lastIndexOf("/") + 1);
function use(owner: object, u: Use): void {
  using.set(owner, u);
  dirty.add(sidOf(u.key));
}
const othersOf = (key: string): string[] => [...new Set([...using.values()].filter((u) => u.key !== key).map((u) => u.label))];

/** 進行中の初期化。終わるまで、ほかの処理はアプリを使い始めない */
let gate: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T> | T): Promise<T> {
  const next = gate.then(fn);
  gate = next.catch(() => {});
  return next;
}

export const appUseKey = (runDir: string, sid: string): string => `${path.resolve(runDir)}/${sid}`;

/**
 * アプリを使い始める（初期化の途中なら、終わるのを待つ）。同じ owner で何度呼んでもよい。
 * すでに使用中のシナリオが開くブラウザは待たせない（初期化の側が、そのシナリオの終わりを待っていることがある）
 */
export async function enterApp(owner: object, u: Use): Promise<void> {
  if ([...using.values()].some((x) => x.key === u.key)) return use(owner, u);
  await exclusive(() => use(owner, u));
}
export function leaveApp(owner: object): void {
  using.delete(owner);
}

/** fn の間、アプリを使っている扱いにする（別プロセスのテストの実行など） */
export async function whileUsingApp<T>(use: Use, fn: () => Promise<T>): Promise<T> {
  const owner = {};
  await enterApp(owner, use);
  try {
    return await fn();
  } finally {
    leaveApp(owner);
  }
}

export interface ResetResult {
  state: "done" | "skipped" | "failed" | "none";
  /** 探索担当・利用者に見せる説明（none なら空） */
  text: string;
}

const STALE = "前回の操作で変わったデータが残っていることがある。二重の登録や、前回のデータで検証が通っていないかに注意する";

/**
 * 必要ならアプリのデータを初期化してから fn を行う。fn が終わるまで、このシナリオがアプリを使っている扱いにする
 * （初期化してからブラウザを開くまでの間に、並列の別のシナリオが初期化しないように）。
 */
export async function withCleanApp<T>(
  o: { reset?: Plan["reset"]; runDir: string; sid: string; events: EventLog },
  fn: (r: ResetResult) => Promise<T>,
): Promise<T> {
  const owner = {};
  const key = appUseKey(o.runDir, o.sid);
  const result = await exclusive(async () => {
    const r = await tryReset(o.reset, key);
    use(owner, { key, label: `${o.sid}@${path.basename(o.runDir)}` });
    return r;
  });
  try {
    if (result.state !== "none") o.events.emit("app_reset", { state: result.state, text: result.text }, o.sid);
    return await fn(result);
  } finally {
    leaveApp(owner);
  }
}

async function tryReset(reset: Plan["reset"], key: string): Promise<ResetResult> {
  if (!reset || !config.resetBeforeReplay) return { state: "none", text: "" };
  let others = othersOf(key);
  let waited = "";
  if (others.length) {
    if (!dirty.has(sidOf(key))) return { state: "skipped", text: `データの初期化はしていません（${others.join("、")} がアプリを使用中）。${STALE}` };
    const first = others;
    const since = Date.now();
    while (others.length && Date.now() - since < config.resetWaitMs) {
      await new Promise((r) => setTimeout(r, 100));
      others = othersOf(key);
    }
    const sec = Math.round((Date.now() - since) / 1000);
    if (others.length)
      return { state: "skipped", text: `データの初期化はしていません（${others.join("、")} がアプリを使用中。${sec} 秒待っても終わらなかった）。このシナリオが前回変えたデータが残っている。${STALE}` };
    waited = `${first.join("、")} が終わるのを ${sec} 秒待って、`;
  }
  const failed = (why: string): ResetResult => ({ state: "failed", text: `データを初期化できませんでした（${reset.method} ${reset.url}: ${why}）。${STALE}` });
  let url: URL;
  try {
    url = new URL(reset.url, config.baseURL);
  } catch {
    return failed("URL が不正");
  }
  // 仕様に書かれた URL が、いまの対象とは別の環境を指していることがある。対象アプリと許可したオリジン以外のデータは消さない
  if (![new URL(config.baseURL).origin, ...config.allowedOrigins].includes(url.origin))
    return failed(`対象アプリ ${new URL(config.baseURL).origin} と別のオリジン。使うなら TRAILCACHE_ALLOWED_ORIGINS に足す`);
  try {
    const res = await fetch(url, { method: reset.method, signal: AbortSignal.timeout(30_000) });
    await res.arrayBuffer();
    if (!res.ok) return failed(`HTTP ${res.status}`);
    dirty.clear();
    return { state: "done", text: `${waited}データを初期状態に戻してから始めました（${reset.method} ${reset.url}${res.redirected ? ` → ${new URL(res.url).pathname} に転送された` : ""}）` };
  } catch (err) {
    return failed((err as Error).name === "TimeoutError" ? "30 秒待っても応答なし" : String((err as Error).message));
  }
}
