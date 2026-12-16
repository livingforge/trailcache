/**
 * 常駐サーバー: ブラウザセッションの保持（CLI の呼び出しをまたいで状態を持つ）+ 可視化ダッシュボード。
 *   - CLI（bin/trailcache.mjs）は必要に応じてこのサーバーを自動起動し、POST /api/cmd でコマンドを送る
 *   - ダッシュボードは runs/<runId>/events.jsonl を tail して SSE で配信する（API 直結モードの実行も表示できる）
 *
 * 安全のため 127.0.0.1 のみで待ち受け、コマンド API には起動ごとに生成するトークン（.trailcache/server.json）を要求する。
 * （ファイル書き込みやテスト実行ができる API を、ブラウザ上の任意のサイトから叩かれないようにする）
 * ダッシュボードからのレビュー記録（POST /api/review）は、レビュー専用のトークン（ダッシュボードの HTML に埋め込む）+
 * Origin の一致を要求する。全リクエストで Host ヘッダーも確認する（DNS rebinding で他サイトから読まれないように）。
 */
import http from "node:http";
import { applySecretEnv } from "./secrets.ts";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { config, envKey } from "./config.ts";
import { thumbsDir } from "./screen-map.ts";
import { TrailcacheService } from "./service.ts";

// 作業ディレクトリは利用者のプロジェクトの直下（CLI がそこで起動する）。コードはこのファイルの隣にある
const here = path.dirname(fileURLToPath(import.meta.url));

const HOST = "127.0.0.1";
const port = config.dashboardPort;
const runsDir = config.runsDir;
const stateFile = path.resolve(".trailcache", "server.json");
const token = crypto.randomBytes(24).toString("hex");
/** ダッシュボード（ブラウザ）用。レビューの記録だけに使える */
const reviewToken = crypto.randomBytes(24).toString("hex");
const idleMs = Number(process.env.TRAILCACHE_IDLE_MIN ?? 30) * 60_000;
const dashboardUrl = `http://${HOST}:${port}`;
const service = new TrailcacheService(dashboardUrl);
const RUN_ID = /^[\w.-]+$/;
const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));

/** コードの版（src 配下の最新更新時刻）。CLI が自分の見ている版と比べ、古いサーバーを再起動する（bin/trailcache.mjs と同じ計算） */
function codeStamp(dir = here): number {
  let max = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    max = Math.max(max, e.isDirectory() ? codeStamp(p) : fs.statSync(p).mtimeMs);
  }
  return Math.floor(max);
}
const stamp = codeStamp();

let lastActivity = Date.now();
let inFlight = 0;
let sseClients = 0;

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".jpg": "image/jpeg",
  ".zip": "application/zip",
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const p = decodeURIComponent(url.pathname);
  if (!allowedHosts.has(String(req.headers.host ?? ""))) return json(res, 421, { text: "misdirected request", isError: true });

  // ---- コマンド API（CLI 用） ----
  if (p === "/api/health") return json(res, 200, { ok: true, pid: process.pid, stamp, envKey: envKey(), activeSessions: service.activeSessions, inFlight });
  if (req.method === "POST" && (p === "/api/cmd" || p === "/api/shutdown")) {
    if (req.headers["x-trailcache-token"] !== token) return json(res, 403, { text: "forbidden", isError: true });
    if (p === "/api/shutdown") {
      json(res, 200, { text: "stopping", isError: false });
      return void shutdown();
    }
    lastActivity = Date.now();
    inFlight++;
    try {
      const body = JSON.parse((await readBody(req)) || "{}") as { cmd?: string; args?: unknown; wait_sec?: number; env?: unknown };
      // CLI が渡す、秘密の値の環境変数（env:NAME の参照先）。サーバーの起動後に設定・変更した値も使えるようにする
      applySecretEnv(body.env);
      const result = await service.dispatch(String(body.cmd ?? ""), body.args ?? {}, typeof body.wait_sec === "number" ? { waitSec: body.wait_sec } : {});
      return json(res, 200, result);
    } catch (err) {
      return json(res, 400, { text: `bad request: ${(err as Error).message}`, isError: true });
    } finally {
      inFlight--;
      lastActivity = Date.now();
    }
  }

  // ---- ダッシュボードからのレビュー（承認・再探索・除外、確認事項への回答） ----
  if (req.method === "POST" && p === "/api/review") {
    const origin = req.headers.origin;
    if (req.headers["x-trailcache-review-token"] !== reviewToken || (origin !== undefined && !allowedOrigins.has(origin)))
      return json(res, 403, { text: "forbidden", isError: true });
    lastActivity = Date.now();
    try {
      const b = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
      const result = await service.dispatch("review", {
        run_id: b.run_id,
        scenario_id: b.scenario_id,
        decision: b.decision,
        notes: b.notes,
        answers: b.answers,
        by: "dashboard",
      });
      return json(res, result.isError ? 400 : 200, result);
    } catch (err) {
      return json(res, 400, { text: `bad request: ${(err as Error).message}`, isError: true });
    }
  }

  // ---- ダッシュボード ----
  if (p === "/") {
    const html = fs.readFileSync(path.join(here, "dashboard", "index.html"), "utf8").replace("__REVIEW_TOKEN__", reviewToken);
    res.writeHead(200, { "content-type": mime[".html"], "cache-control": "no-store" });
    return void res.end(html);
  }
  // ダッシュボードの見た目の基準（docs/dashboard-mockup の見本・モックアップも同じファイルを読む）
  if (p === "/style.css") return sendFile(res, path.join(here, "dashboard", "style.css"));
  if (p === "/api/runs") {
    const runs = fs.existsSync(runsDir)
      ? fs
          .readdirSync(runsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && fs.existsSync(path.join(runsDir, d.name, "events.jsonl")))
          .map((d) => ({ id: d.name, mtime: fs.statSync(path.join(runsDir, d.name, "events.jsonl")).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime)
      : [];
    return json(res, 200, runs);
  }
  const sse = p.match(/^\/api\/runs\/([^/]+)\/stream$/);
  if (sse && RUN_ID.test(sse[1])) return streamEvents(req, res, path.join(runsDir, sse[1], "events.jsonl"));
  if (p.startsWith("/runs/")) {
    const file = path.resolve(runsDir, p.slice("/runs/".length));
    if (file.startsWith(runsDir + path.sep)) return sendFile(res, file);
  }
  // クローラーが撮った画面のサムネイル（画面マップの thumb）
  const thumb = p.match(/^\/screens\/([\w-]+\.jpg)$/);
  if (thumb) return sendFile(res, path.join(thumbsDir(), thumb[1]));
  res.writeHead(404).end("not found");
});

// 再起動直後は前のサーバーがまだ終了処理中でポートを持っていることがあるので、少し待って取り直す
let listenRetries = 25;
server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE" && listenRetries-- > 0) return void setTimeout(() => server.listen(port, HOST), 200);
  console.error(err.code === "EADDRINUSE" ? `port ${port} は使用中です（別のサーバーが起動済み？）` : err);
  process.exit(1);
});

server.listen(port, HOST, () => {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ pid: process.pid, port, token, stamp, url: dashboardUrl, startedAt: new Date().toISOString() }));
  console.log(`trailcache server: ${dashboardUrl}  (pid ${process.pid}, idle timeout ${idleMs / 60_000} min)`);
});

// 使われていなければ自動終了（探索中のセッション・実行中のコマンド・ダッシュボード閲覧中は終了しない）
setInterval(() => {
  if (inFlight === 0 && service.activeSessions === 0 && sseClients === 0 && Date.now() - lastActivity > idleMs) {
    console.log("idle timeout");
    void shutdown();
  }
}, 30_000).unref();

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const t0 = Date.now();
  const sessions = service.activeSessions;
  await service.shutdown();
  console.log(`stopped (pid ${process.pid}, セッション ${sessions} 件を閉じて ${((Date.now() - t0) / 1000).toFixed(1)} 秒)`);
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (s.pid === process.pid) fs.rmSync(stateFile);
  } catch {}
  server.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// ---- helpers ----

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": mime[".json"] });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 5_000_000) reject(new Error("body too large"));
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendFile(res: http.ServerResponse, file: string) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end("not found");
  res.writeHead(200, { "content-type": mime[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

/** events.jsonl を先頭から送り、その後は追記分を送り続ける */
function streamEvents(req: http.IncomingMessage, res: http.ServerResponse, file: string) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  res.flushHeaders(); // 送るイベントが無くても、つながったことをすぐ伝える（続きからの再接続では最初の送信まで間が空く）
  sseClients++;
  // 各イベントの id は「その行の終わりのバイト位置」。切れた接続を EventSource が張り直すと Last-Event-ID で届くので、
  // 続きから送る（先頭から送り直すと、ダッシュボードの表示が二重になる）
  const last = Number(req.headers["last-event-id"]);
  let offset = Number.isSafeInteger(last) && last > 0 && fs.existsSync(file) ? Math.min(last, fs.statSync(file).size) : 0;
  // 行の途中まで（書き込み中）の分。文字の途中で切れても壊れないよう、バイト列のまま持つ
  let partial: Buffer = Buffer.alloc(0);
  const tick = () => {
    if (!fs.existsSync(file)) return;
    const size = fs.statSync(file).size;
    if (size <= offset) return;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    const data = Buffer.concat([partial, buf]);
    const base = offset - partial.length;
    offset = size;
    let start = 0;
    for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10, start)) {
      const line = data.toString("utf8", start, nl).trim();
      start = nl + 1;
      if (line) res.write(`id: ${base + start}\ndata: ${line}\n\n`);
    }
    partial = data.subarray(start);
  };
  tick();
  const timer = setInterval(tick, 400);
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  req.on("close", () => {
    sseClients--;
    clearInterval(timer);
    clearInterval(ping);
  });
}
