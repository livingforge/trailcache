#!/usr/bin/env node
// trailcache CLI（薄いクライアント）。探索・生成コマンドは常駐サーバー（src/server.ts）に送る。
// サーバーが動いていなければ自動起動する。起動を速くするため、このファイルは TypeScript を使わない。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { batchLine, buildRequest, defaultIO, undoMsysPathConversion } from "./cli-args.mjs";

/** パッケージ（このツールのコード）の場所。利用者のプロジェクトでは node_modules/trailcache */
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_FILE = "trailcache.config.json";
/** 利用者のプロジェクトの直下。設定・知識・実行結果・生成テストはここを基準に置く */
const root = findProjectRoot();
const fileConfig = loadConfig();
/**
 * 案内文に出す自分の呼び出し方（src/config.ts の CLI と同じ値になるよう環境変数で渡す）。
 * プロジェクト直下からの node 直接起動にする。npx 経由は 1 回ごとに数秒かかり（Windows で約 6 秒）、探索の何十回もの呼び出しに向かない
 */
const CLI = (process.env.TRAILCACHE_CMD ??= `node ${path.relative(root, path.join(pkgRoot, "bin", "trailcache.mjs")).replace(/\\/g, "/")}`);
const stateFile = path.join(root, ".trailcache", "server.json");
const PORT = Number(process.env.DASHBOARD_PORT ?? 4300);
/**
 * サーバーなどのコードの場所。配布物（npm pack）はビルドした JS（dist/）だけを持つ。
 * 開発用のチェックアウト（src/ がある）では、ビルドせずに TypeScript を tsx（開発用の依存）で直接動かす
 */
const DEV = fs.existsSync(path.join(pkgRoot, "src", "server.ts"));
const codeDir = path.join(pkgRoot, DEV ? "src" : "dist");
const ext = DEV ? ".ts" : ".js";
/** コードを動かす node の引数（開発時だけ tsx を読み込む） */
const nodeArgs = (name, ...rest) => [...(DEV ? ["--import", import.meta.resolve("tsx")] : []), path.join(codeDir, name + ext), ...rest];

/** 今のフォルダーから上へ設定ファイルを探す。無ければ、パッケージの中ならパッケージ直下、そうでなければ今のフォルダー */
function findProjectRoot() {
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, CONFIG_FILE))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const rel = path.relative(pkgRoot, process.cwd());
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)) ? pkgRoot : process.cwd();
}

/** 設定ファイルを読み、環境変数が未設定の項目だけ環境変数に写す（src/config.ts と Playwright は環境変数を読む） */
function loadConfig() {
  const file = path.join(root, CONFIG_FILE);
  if (!fs.existsSync(file)) return undefined;
  let c;
  try {
    c = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    console.error(`error: ${CONFIG_FILE} を読めません: ${e.message}`);
    process.exit(1);
  }
  const map = {
    baseURL: "BASE_URL",
    loginPath: "TRAILCACHE_LOGIN_PATH",
    // 二段階認証の確認コードの取得元（url:<受信箱の URL>）。totp:<秘密鍵> は設定ファイルに書かず環境変数で渡す
    otp: "TRAILCACHE_OTP",
    otpPattern: "TRAILCACHE_OTP_PATTERN",
    allowedOrigins: "TRAILCACHE_ALLOWED_ORIGINS",
    source: "TRAILCACHE_SOURCE",
    knowledgeDir: "TRAILCACHE_KNOWLEDGE_DIR",
    outDir: "TRAILCACHE_OUT_DIR",
    model: "TRAILCACHE_MODEL",
    workers: "TRAILCACHE_WORKERS",
    dashboardPort: "DASHBOARD_PORT",
    logoutOnEnd: "TRAILCACHE_LOGOUT",
    exclusiveLogin: "TRAILCACHE_EXCLUSIVE_LOGIN",
    resetBeforeReplay: "TRAILCACHE_RESET",
    // 仕様の不備を補って続きを探索する（true で有効）と、1 シナリオで補える手順の数
    bridge: "TRAILCACHE_BRIDGE",
    bridgeLimit: "TRAILCACHE_BRIDGE_LIMIT",
  };
  for (const [key, env] of Object.entries(map)) {
    const v = c[key];
    if (v === undefined || v === null || v === "" || process.env[env] !== undefined) continue;
    // true / false の設定は、環境変数では 1 / 0
    process.env[env] = Array.isArray(v) ? v.join(",") : typeof v === "boolean" ? (v ? "1" : "0") : String(v);
  }
  return c;
}

// 引数の解釈（CLI と API で共通）は cli-args.mjs
const relToRoot = (p) => path.relative(root, path.resolve(p)).replace(/\\/g, "/");

// ---- サーバーとの通信 -----------------------------------------------------------

function request(method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: "127.0.0.1",
        port: PORT,
        path: urlPath,
        method,
        headers: { "content-type": "application/json", ...(token ? { "x-trailcache-token": token } : {}), ...(data ? { "content-length": data.length } : {}) },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return undefined;
  }
}

async function healthy(state) {
  try {
    const r = await request("GET", "/api/health");
    return r.status === 200 && (!state || JSON.parse(r.text).pid === state.pid);
  } catch {
    return false;
  }
}

async function healthInfo(state) {
  try {
    const r = await request("GET", "/api/health");
    const h = JSON.parse(r.text);
    return r.status === 200 && h.pid === state.pid ? h : undefined;
  } catch {
    return undefined;
  }
}

/** src/config.ts の envKey() と同じ（サーバーはプロジェクト直下を作業ディレクトリにして起動する） */
const envKey = () => {
  const out = process.env.TRAILCACHE_OUT_DIR ?? "trailcache";
  return JSON.stringify([
    path.resolve(root, process.env.TRAILCACHE_KNOWLEDGE_DIR ?? path.join(out, "knowledge")),
    path.resolve(root, out),
    process.env.TRAILCACHE_ALLOWED_ORIGINS ?? "",
    // 終わりにログアウトするか・同じ利用者を同時に 1 つに絞るか（サーバーが起動時に読むので、変えたら再起動する）
    process.env.TRAILCACHE_LOGOUT === "1",
    process.env.TRAILCACHE_EXCLUSIVE_LOGIN === "1",
    process.env.TRAILCACHE_RESET !== "0",
    process.env.TRAILCACHE_LOGIN_PATH ?? "",
    process.env.TRAILCACHE_OTP ?? "",
    process.env.TRAILCACHE_OTP_PATTERN ?? "",
    process.env.TRAILCACHE_PLAIN_PASSWORDS === "1",
    process.env.TRAILCACHE_SECRETS_FILE ?? "",
    // 仕様の不備を補って続きを探索するか・補える数（src/config.ts の bridge / bridgeLimit と同じ計算）
    /^(1|true)$/i.test(process.env.TRAILCACHE_BRIDGE ?? ""),
    Math.max(1, Number(process.env.TRAILCACHE_BRIDGE_LIMIT ?? 2) || 2),
  ]);
};

/** コードの版（src / dist 配下の最新更新時刻）。src/server.ts と同じ計算 */
function codeStamp(dir = codeDir) {
  let max = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    max = Math.max(max, e.isDirectory() ? codeStamp(p) : fs.statSync(p).mtimeMs);
  }
  return Math.floor(max);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** 停止を頼み、プロセスが実際に終わる（＝ポートが空く）まで待つ。終了処理（ブラウザを閉じる）は数秒かかることがある */
async function stopServer(s) {
  await request("POST", "/api/shutdown", {}, s.token).catch(() => {});
  for (let i = 0; i < 600; i++) {
    if (!alive(s.pid) && !(await healthy(s))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function ensureServer() {
  const s = readState();
  const h = s && (await healthInfo(s));
  if (h) {
    const codeOk = h.stamp === codeStamp();
    // Windows はパスの大文字小文字を区別しない。起動したシェルによって作業ディレクトリが c:\e2e / C:\e2e と
    // 違って見える（VS Code の拡張とターミナルなど）ので、同じ場所なのに再起動しないよう大文字小文字をそろえて比べる
    const sameKey = (a, b) => (process.platform === "win32" ? a?.toLowerCase() === b?.toLowerCase() : a === b);
    const envOk = sameKey(h.envKey, envKey());
    if (codeOk && envOk) return s;
    // コードが更新された / 知識・生成物の置き場所（TRAILCACHE_KNOWLEDGE_DIR・TRAILCACHE_OUT_DIR）が違う:
    // 探索中・実行中でなければ再起動、そうでなければ警告して今のサーバーを使う
    const why = codeOk ? "知識・生成物の置き場所・許可オリジン（TRAILCACHE_KNOWLEDGE_DIR / TRAILCACHE_OUT_DIR / TRAILCACHE_ALLOWED_ORIGINS）が違う" : "コードが更新された";
    if (h.activeSessions > 0 || h.inFlight > 0) {
      console.error(`warning: ${why}が、探索中のためサーバーを再起動しません（終わったら \`node bin/trailcache.mjs server stop\`）`);
      return s;
    }
    console.error(`info: ${why}ため、サーバーを再起動します`);
    if (!(await stopServer(s))) throw new Error("前のサーバーが終了しませんでした（`${CLI} server stop` を試してください）");
  } else if (!s && (await healthy())) throw new Error(`port ${PORT} で別のプロセスが待ち受けています（.trailcache/server.json がありません）`);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const log = fs.openSync(path.join(root, ".trailcache", "server.log"), "a");
  // Windows では中継（__server-host）経由で起動する。detached のプロセスはコンソールを持たないため、
  // その子（Playwright のブラウザなど）にそれぞれ新しいコンソール窓が開いてしまう
  const args = process.platform === "win32" ? [path.join(pkgRoot, "bin", "trailcache.mjs"), "__server-host"] : nodeArgs("server");
  const child = spawn(process.execPath, args, {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", log, log],
  });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const st = readState();
    // 並列に起動した別の CLI が先にサーバーを立てた場合もそれを使う
    if (st && (st.pid === child.pid || st.stamp === codeStamp()) && (await healthy(st))) return st;
  }
  throw new Error("サーバーを起動できませんでした（.trailcache/server.log を確認してください）");
}

/** --wait <秒>: 時間のかかるコマンドの応答を待つ秒数（0 = 最後まで待つ。指定しなければサーバーの既定 90 秒で区切る） */
let waitSec;

/**
 * 秘密の値の環境変数（env:NAME の参照先）。使ったことのある名前（<知識の置き場所>/secret-names.json）と、引数の中の env:NAME の分を、
 * このシェルの環境変数から取ってサーバーに渡す（サーバーの起動後に設定・変更した値も使えるように。中身はファイルに書かない）
 */
function secretEnv(args) {
  const names = new Set();
  try {
    const file = path.resolve(root, process.env.TRAILCACHE_KNOWLEDGE_DIR ?? path.join(process.env.TRAILCACHE_OUT_DIR ?? "trailcache", "knowledge"), "secret-names.json");
    for (const n of JSON.parse(fs.readFileSync(file, "utf8"))) if (typeof n === "string") names.add(n);
  } catch {
    // まだ無い
  }
  for (const m of JSON.stringify(args ?? {}).matchAll(/\benv:([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(m[1]);
  const env = {};
  for (const n of names) if (process.env[n]) env[n] = process.env[n];
  return env;
}

async function send(cmd, args) {
  const s = await ensureServer();
  const env = secretEnv(args);
  const r = await request("POST", "/api/cmd", { cmd, args, ...(waitSec !== undefined ? { wait_sec: waitSec } : {}), ...(Object.keys(env).length ? { env } : {}) }, s.token);
  try {
    return JSON.parse(r.text);
  } catch {
    return { text: r.text, isError: true };
  }
}

/** 結果の本文と、その結果で初めて要るようになった探索のルール（あれば後ろに付ける） */
const withRules = (r) => (r.rules ? `${r.text}\n\n${r.rules}` : r.text);

function print(result) {
  const text = withRules(result);
  process.stdout.write(text.endsWith("\n") ? text : text + "\n");
}

// ---- コマンド --------------------------------------------------------------------

function help(section) {
  const md = fs.readFileSync(path.join(codeDir, "cli-reference.md"), "utf8").replaceAll("node bin/trailcache.mjs", CLI);
  const name = { explore: "探索", generate: "生成", orchestrate: "親（オーケストレーター）", server: "サーバー・その他" }[section];
  if (!name) return md;
  const start = md.indexOf(`## ${name}`);
  const end = md.indexOf("\n## ", start + 1);
  return md.slice(start, end < 0 ? undefined : end);
}

async function main() {
  const [cmd, ...argv] = undoMsysPathConversion(process.argv.slice(2));
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(help(argv[0]));
    return 0;
  }

  if (cmd === "init") return (await import("./init.mjs")).init({ root, pkgRoot, argv, CONFIG_FILE, cli: CLI });

  // 対象アプリが決まっていないと何もできない
  const needsApp = !(cmd === "__server-host" || (cmd === "server" && argv[0] !== "start"));
  if (needsApp && !process.env.BASE_URL) {
    throw new Error(`対象アプリの URL が未設定です。${CLI} init --base-url <URL> を実行するか、${CONFIG_FILE} の baseURL を設定してください`);
  }

  // Claude API 直結モード（TypeScript 実装を呼ぶ）。ダッシュボードで見られるようサーバーも起動しておく
  if (cmd === "explore" || cmd === "generate" || cmd === "pipeline") {
    const s = await ensureServer();
    console.error(`dashboard: ${s.url}`);
    const child = spawn(process.execPath, nodeArgs("api-mode", cmd, ...argv.map((a, i) => (i === 0 && cmd !== "generate" ? relToRoot(a) : a))), {
      cwd: root,
      stdio: "inherit",
    });
    return await new Promise((r) => child.on("close", (code) => r(code ?? 1)));
  }

  // Windows 用の中継: サーバーを「窓のないコンソール」付きで起動し、終わるまで待つ。
  // stdio を継承しない + windowsHide で CREATE_NO_WINDOW になり、サーバーの子もこの見えないコンソールを使う。
  // サーバーは中継の子なので、中継が終了させられるとサーバーも終了する（Windows のジョブオブジェクト）
  if (cmd === "__server-host") {
    const log = fs.createWriteStream(path.join(root, ".trailcache", "server.log"), { flags: "a" });
    const child = spawn(process.execPath, nodeArgs("server"), { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    return await new Promise((r) => child.on("close", (code) => r(code ?? 0)));
  }

  if (cmd === "server") {
    const sub = argv[0] ?? "status";
    const s = readState();
    if (sub === "start") {
      const st = await ensureServer();
      console.log(`running: ${st.url} (pid ${st.pid})`);
    } else if (sub === "stop") {
      if (!s || !(await healthy(s))) {
        console.log("not running");
        return 0;
      }
      if (!(await stopServer(s))) {
        console.error(`error: 60 秒待ってもサーバー（pid ${s.pid}）が終了しません`);
        return 1;
      }
      console.log("stopped");
    } else {
      console.log(s && (await healthy(s)) ? `running: ${s.url} (pid ${s.pid}, since ${s.startedAt})` : "not running");
    }
    return 0;
  }

  const io = defaultIO(relToRoot);
  const request = buildRequest(cmd, argv, io, CLI);
  if (request.waitSec !== undefined) waitSec = request.waitSec;
  let result;
  if (request.batch) {
    const { ids, lines } = request.batch;
    const outputs = [];
    const rules = []; // 途中の行で要るようになったルールは切らずに、最後にまとめて出す
    result = { text: "", isError: false };
    for (const [i, line] of lines.entries()) {
      const one = batchLine(ids, line);
      // トークン節約: 途中の成功ステップは要点（コードとURL）だけ。最後と失敗時は全文
      const last = i === lines.length - 1;
      // 途中の行の画面は表示しないので、サーバーに「見せた画面」として覚えさせない（quiet）
      const r = await send(one.cmd, last ? one.args : { ...one.args, quiet: true });
      outputs.push(`$ ${line}\n${r.isError || last ? r.text : r.text.split("\n").slice(0, 2).join("\n")}`);
      if (r.rules) rules.push(r.rules);
      if (r.isError) {
        result.isError = true;
        outputs.push(`(batch 中断: ${lines.length} 行中 ${i + 1} 行目で失敗。以降は未実行)`);
        break;
      }
    }
    result.text = [outputs.join("\n"), ...rules].join("\n\n");
  } else result = await send(request.cmd, request.args);
  print(result);
  return result.isError ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`error: ${err?.message ?? err}`);
    process.exit(1);
  },
);
