#!/usr/bin/env node
// trailcache CLI（薄いクライアント）。探索・生成コマンドは常駐サーバー（src/server.ts）に送る。
// サーバーが動いていなければ自動起動する。起動を速くするため、このファイルは TypeScript を使わない。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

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
  };
  for (const [key, env] of Object.entries(map)) {
    const v = c[key];
    if (v === undefined || v === null || v === "" || process.env[env] !== undefined) continue;
    // true / false の設定は、環境変数では 1 / 0
    process.env[env] = Array.isArray(v) ? v.join(",") : typeof v === "boolean" ? (v ? "1" : "0") : String(v);
  }
  return c;
}

const BROWSER_CMDS = new Set(["goto", "nav", "act", "check", "snapshot", "probe", "tab", "undo", "use-seed", "save-seed", "resume-replay", "otp"]);
const VALUE_FLAGS = new Set([
  "wait",
  "value",
  "within",
  "frame",
  "dialog",
  "prompt",
  "to",
  "step",
  "expected",
  "intent",
  "notes",
  "file",
  "scenarios",
  "covers",
  "source",
  "only",
  "seed",
  "start",
  "max",
  "focus",
  "depth",
  "user",
  "password",
  "path",
  "run",
  "summary",
  "users",
  "part",
  "submit",
]);
/** 何度でも付けられるオプション（finish の手順ごと・期待結果ごとの結果など）。値は配列になる */
const REPEAT_FLAGS = new Set(["step-result", "expected-result", "question", "assume"]);
const BOOL_FLAGS = new Set(["fresh", "no-crawl", "no-replay", "no-probe", "no-access", "rename", "close", "all", "nav", "not", "full", "direct"]);
const LOCATOR_KEYS = new Set(["role", "label", "text", "placeholder", "testid", "title", "css"]);

// ---- 引数の解釈 ---------------------------------------------------------------

/**
 * Git Bash（MSYS）は "/login" のような引数を "C:/Program Files/Git/login" に、1 文字の区切りで始まる "/t/acme/items" を
 * ドライブの "T:/acme/items" に変換してから渡してくる。仕様や upload のファイルには本物の Windows のパス（C:/…）も来るので、
 * ドライブの形は、そのドライブが無いとき（URL のパスが変換されたもの）と、URL のパスしか取らない goto のときだけ "/..." に戻す。
 */
function undoMsysPathConversion(args, env = process.env, driveExists = (d) => fs.existsSync(`${d}:/`)) {
  if (!env.MSYSTEM) return args;
  const roots = [];
  if (env.EXEPATH) roots.push(env.EXEPATH.replace(/[\\/]+bin[\\/]*$/i, ""));
  const esc = (s) => s.replace(/\\/g, "/").replace(/\/+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 例: "C:/Program Files/Git/login" → "/login"、"--value=C:/Program Files/Git/cart" → "--value=/cart"
  const patterns = roots.map((r) => new RegExp(`^([^=]*=)?${esc(r)}(/.*)?$`, "i"));
  const isGoto = args[0] === "goto";
  return args.map((a) => {
    const s = a.replace(/\\/g, "/");
    for (const re of patterns) {
      const m = s.match(re);
      if (m) return (m[1] ?? "") + (m[2] ?? "/");
    }
    // 例: "T:/acme-trading/items" → "/t/acme-trading/items"、"--value=T:/acme" → "--value=/t/acme"
    const d = s.match(/^([^=]*=)?([A-Za-z]):\/(.*)$/);
    if (d && (isGoto || !driveExists(d[2]))) return `${d[1] ?? ""}/${d[2].toLowerCase()}${d[3] ? `/${d[3]}` : ""}`;
    return a;
  });
}

/** 引用符を考慮した空白区切り（batch の各行や --within の値に使う） */
function tokenize(line) {
  const out = [];
  let cur = "";
  let quote = null;
  let has = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) throw new Error(`引用符が閉じていません: ${line}`);
  if (has || cur) out.push(cur);
  return out;
}

function parseArgs(tokens) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const key = eq > 0 ? t.slice(2, eq) : t.slice(2);
      if (BOOL_FLAGS.has(key) && eq < 0) {
        flags[key] = true;
        continue;
      }
      if (REPEAT_FLAGS.has(key)) {
        const v = eq > 0 ? t.slice(eq + 1) : tokens[++i];
        if (v === undefined) throw new Error(`--${key} に値がありません`);
        (flags[key] ??= []).push(v);
        continue;
      }
      if (!VALUE_FLAGS.has(key)) throw new Error(`不明なオプション: --${key}`);
      flags[key] = eq > 0 ? t.slice(eq + 1) : tokens[++i];
      if (flags[key] === undefined) throw new Error(`--${key} に値がありません`);
    } else positional.push(t);
  }
  return { positional, flags };
}

/** role=button name=ログイン exact nth=0 → LocatorSpec */
function parseLocator(rawTokens) {
  if (!rawTokens.length) return undefined;
  // locator 全体を1つの引数として引用符で囲んだ場合（"role=link name=詳細を見る"）も受け付ける。
  // name=/nth=/exact の前の空白で分ける（"name=カート 0" のような値の中の空白は残す）
  const tokens = rawTokens.flatMap((t) => t.split(/\s+(?=(?:name=|nth=|exact(?:=|\s|$)))/));
  const spec = {};
  for (const t of tokens) {
    if (t === "exact") {
      spec.exact = true;
      continue;
    }
    const eq = t.indexOf("=");
    if (eq <= 0) throw new Error(`locator の形式が不正: "${t}"（例: role=button name=ログイン）`);
    const k = t.slice(0, eq);
    const v = t.slice(eq + 1);
    if (LOCATOR_KEYS.has(k)) {
      if (spec.by) throw new Error(`locator の種類が複数指定されています: ${spec.by}, ${k}`);
      spec.by = k;
      spec.value = v;
    } else if (k === "name") spec.name = v;
    else if (k === "nth") spec.nth = Number(v);
    else if (k === "exact") spec.exact = v !== "false";
    else throw new Error(`locator の不明なキー: ${k}`);
  }
  if (!spec.by) throw new Error(`locator に role= / label= / text= / placeholder= / testid= / title= / css= のいずれかが必要です`);
  return spec;
}

/** --frame の値。"外側 >> 内側" は内側の frame に外側を入れる（src/locator.ts の FrameZ） */
function parseFrame(value) {
  const parts = String(value).split(/\s+>>\s+/).map((p) => parseLocator(tokenize(p)));
  if (parts.length > 2) throw new Error(`--frame の入れ子は 2 段までです: ${value}`);
  return parts.length === 2 ? { ...parts[1], frame: parts[0] } : parts[0];
}

function parseTarget(ref) {
  const at = ref?.indexOf("@") ?? -1;
  if (at <= 0) throw new Error(`<SID>@<RUN> の形式で指定してください（例: S1@2026-...-sample-spec）: ${ref ?? "(なし)"}`);
  return { scenario_id: ref.slice(0, at), run_id: ref.slice(at + 1) };
}

const num = (v) => (v === undefined ? undefined : Number(v));
/** "a,b" / "a、b" → ["a", "b"] */
const list = (v) => (v === undefined ? undefined : String(v).split(/[,、]/).map((s) => s.trim()).filter(Boolean));

/** ブラウザ操作コマンドの引数 → サーバーに送る JSON */
function browserArgs(cmd, rest, flags) {
  const common = { intent: flags.intent };
  const within = flags.within ? parseLocator(tokenize(flags.within)) : undefined;
  // --frame: 要素がある iframe（例: --frame "title=配送日時の指定"）。入れ子の iframe は外側から " >> " でつなぐ
  // （例: --frame "css=iframe >> css=iframe[name=menu]"。2 段まで）
  const frame = flags.frame ? parseFrame(flags.frame) : undefined;
  const withWithin = (loc) => (loc ? { ...loc, ...(within ? { within } : {}), ...(frame ? { frame } : {}) } : loc);
  // --dialog accept|dismiss / --prompt "入力"（prompt を指定すると accept）
  const dialog = {
    ...(flags.dialog !== undefined ? { dialog: flags.dialog } : {}),
    ...(flags.prompt !== undefined ? { prompt_text: flags.prompt } : {}),
  };
  switch (cmd) {
    case "goto":
      return {
        ...common,
        ...dialog,
        path: rest[0] && !/^[a-z]+:/i.test(rest[0]) && !rest[0].startsWith("/") ? "/" + rest[0] : rest[0],
        ...(flags.direct ? { direct: true } : {}),
        step: num(flags.step),
      };
    case "nav":
      // nav back | forward | reload: ブラウザの「戻る」「進む」「再読み込み」
      return { ...common, ...dialog, to: rest[0], step: num(flags.step) };
    case "act":
      return {
        ...common,
        ...dialog,
        action: rest[0],
        target: withWithin(parseLocator(rest.slice(1))),
        value: flags.value,
        // --to: drag のドロップ先（--frame は ドロップ先にも付ける）
        ...(flags.to ? { to: { ...parseLocator(tokenize(flags.to)), ...(frame ? { frame } : {}) } } : {}),
        step: num(flags.step),
      };
    case "check":
      return {
        ...common,
        kind: rest[0],
        target: withWithin(parseLocator(rest.slice(1))),
        value: flags.value,
        ...(flags.not ? { not: true } : {}),
        step: num(flags.step),
        expected: num(flags.expected),
      };
    case "snapshot":
      // --frame だけなら iframe の中全体
      return { ...common, scope: withWithin(parseLocator(rest) ?? (frame ? { by: "css", value: "body" } : undefined)) };
    case "probe":
      return { ...common, target: withWithin(parseLocator(rest)) };
    case "tab":
      return { ...common, ...(rest[0] ? { name: rest[0] } : {}), ...(flags.close ? { close: true } : {}) };
    case "undo":
      return { ...common, count: rest[0] === undefined ? 1 : Number(rest[0]) };
    case "use-seed":
      // --step N: 手順の途中で再生する（手順の中で別の利用者としてログインするとき）
      return { ...common, name: rest[0], ...(flags.fresh ? { fresh: true } : {}), ...(flags.step !== undefined ? { step: num(flags.step) } : {}) };
    case "save-seed":
      return { ...common, name: rest[0], covers: list(flags.covers) };
    case "resume-replay":
      return { ...common, skip: rest[0] === undefined ? 0 : Number(rest[0]) };
    case "otp": {
      // otp mark <利用者> / otp fill <利用者> [<入力欄の locator>] [--submit "<locator>"]（省略すると画面から見つける）
      const field = rest.length > 2 ? withWithin(parseLocator(rest.slice(2))) : undefined;
      return {
        ...common,
        phase: rest[0],
        user: rest[1],
        ...(field ? { targets: [field] } : {}),
        ...(flags.submit ? { submit: { ...parseLocator(tokenize(flags.submit)), ...(frame ? { frame } : {}) } } : {}),
        step: num(flags.step),
      };
    }
  }
}

/** PowerShell で日本語を渡すときの案内（エラーに添える） */
const POWERSHELL_HINT =
  `PowerShell では、パイプの前に文字コードを UTF-8 にしてください（Windows PowerShell 5.1 の既定は ASCII で、日本語が ? になります）:\n` +
  `  $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n` +
  `または、JSON をファイルに保存してファイルで渡してください（--scenarios <file> / --users <file> / classify・batch は --file <file>）`;

/**
 * 標準入力・ファイルのバイト列を文字列にする。UTF-8（BOM あり・なし）と、BOM 付きの UTF-16（Windows PowerShell 5.1 の > や Out-File）を読む。
 * 文字化けした入力は、JSON としては正しいので気づかないまま探索まで進んでしまう。ここで止めて、渡し方を案内する:
 *   - UTF-8 として読めない（Shift_JIS で渡された）
 *   - ASCII だけなのに ?? が並ぶ（日本語が ? に置き換わった。PowerShell のパイプの既定の文字コード）
 */
function decodeInput(buf, what) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString("utf16le");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new Error(`${what}が UTF-8 ではありません（Shift_JIS などの文字コードで渡されています）。UTF-8 で渡してください。\n${POWERSHELL_HINT}`);
  }
  const garbled = text.includes("\uFFFD") || (!/[^\x00-\x7F]/.test(text) && /\?{2,}/.test(text));
  if (garbled && process.env.TRAILCACHE_NO_ENCODING_CHECK !== "1") {
    const sample = text.match(/[^\n]{0,30}(?:\?{2,}|\uFFFD)[^\n]{0,30}/)?.[0]?.trim() ?? "";
    throw new Error(
      `${what}の日本語が文字化けしています（「${sample}」。文字が ? に置き換わっています）。このまま進めると、シナリオや操作対象の名前が ? になります。\n` +
        `${POWERSHELL_HINT}\n（本当に ?? を含む入力なら、環境変数 TRAILCACHE_NO_ENCODING_CHECK=1 で確認を止められます）`,
    );
  }
  return text;
}

const readStdin = () => decodeInput(fs.readFileSync(0), "標準入力");
const readTextFile = (file) => decodeInput(fs.readFileSync(file), `ファイル ${file} `);
/** JSON の入力（"-" なら標準入力、それ以外はファイル） */
const readJson = (src) => JSON.parse(src === "-" || src === undefined ? readStdin() : readTextFile(src));

const FEASIBILITY = ["feasible", "feasible_with_assumptions", "blocked", "ambiguous"];
const STATUS = ["ok", "blocked", "ambiguous", "not_checked"];

/**
 * finish の引数 → サーバーに送る JSON。標準入力を使わない形（探索担当が入力待ちで止まらないように）:
 *   finish <SID>@<RUN> feasible --summary "…" [--step-result "3:blocked:理由"] [--expected-result "2:not_checked:理由"] [--assume "…"] [--question "…"]
 * 手順ごと・期待結果ごとの結果は、書かなかった分をサーバーが記録から埋める。
 */
function finishArgs(feasibility, flags) {
  if (!FEASIBILITY.includes(feasibility)) throw new Error(`feasibility は ${FEASIBILITY.join(" | ")} のいずれか: ${feasibility}`);
  const results = (key, idKey) =>
    (flags[key] ?? []).map((v) => {
      const m = String(v).match(/^(\d+):([a-z_]+)(?::([\s\S]*))?$/);
      if (!m || !STATUS.includes(m[2])) throw new Error(`--${key} は "番号:${STATUS.join("|")}:理由" の形で指定してください: ${v}`);
      return { [idKey]: Number(m[1]), status: m[2], note: m[3] ?? "" };
    });
  return {
    feasibility,
    summary: flags.summary ?? "",
    step_results: results("step-result", "step"),
    expected_results: results("expected-result", "index"),
    assumptions: flags.assume ?? [],
    open_questions: flags.question ?? [],
  };
}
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
    process.env.TRAILCACHE_LOGIN_PATH ?? "",
    process.env.TRAILCACHE_OTP ?? "",
    process.env.TRAILCACHE_OTP_PATTERN ?? "",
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

async function send(cmd, args) {
  const s = await ensureServer();
  const r = await request("POST", "/api/cmd", { cmd, args, ...(waitSec !== undefined ? { wait_sec: waitSec } : {}) }, s.token);
  try {
    return JSON.parse(r.text);
  } catch {
    return { text: r.text, isError: true };
  }
}

function print(result) {
  process.stdout.write(result.text.endsWith("\n") ? result.text : result.text + "\n");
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

  const { positional, flags } = parseArgs(argv);
  if (flags.wait !== undefined) waitSec = Number(flags.wait);
  let result;
  switch (cmd) {
    case "start": {
      if (!positional[0] && !flags.scenarios) {
        console.error(
          `error: 仕様ファイルを指定してください: ${CLI} start <spec.md> [--scenarios -] [--source dir,dir]\n` +
            `仕様ファイルが無いときは、シナリオを JSON で直接渡せます: ${CLI} start --scenarios <file.json>（または --scenarios - で標準入力）\n` +
            `詳しくは ${CLI} help`,
        );
        return 1;
      }
      const scenarios = flags.scenarios ? readJson(flags.scenarios) : undefined;
      result = await send("start", {
        // 仕様ファイルは --scenarios があれば省略できる
        spec_path: positional[0] ? relToRoot(positional[0]) : undefined,
        scenarios: scenarios?.scenarios ?? scenarios,
        // テストユーザーを一緒に渡せる: { "scenarios": [...], "users": [{ "name": "sato", "user": "…", "password": "…", "labels": ["佐藤"] }] }
        users: scenarios?.users,
        // 仕様の共通情報（対象URL・テストユーザーなど）も渡せる: { "context": "…", "scenarios": [...] }。仕様の文面より優先する
        context: scenarios?.context,
        source: flags.source !== undefined ? list(flags.source).map(relToRoot) : undefined,
      });
      break;
    }
    case "replay":
      result = await send("replay", { run_id: positional[0], only: list(flags.only) });
      break;
    case "crawl":
      result = await send("crawl", { run_id: flags.run, seeds: list(flags.seed), start: flags.start, max: num(flags.max), ...(flags["no-probe"] ? { probe: false } : {}), ...(flags["no-access"] ? { access: false } : {}) });
      break;
    case "classify": {
      // classify MAP@<RUN> <<'EOF' [{"id":"b1","verdict":"safe","reason":"..."}] EOF（--file <json> でファイルからも渡せる）
      const body = readJson(flags.file);
      result = await send("classify", { ...parseTarget(positional[0]), items: Array.isArray(body) ? body : body.items });
      break;
    }
    case "seed-login":
      // seed-login <name> --user <id> --password <pw> [--path /] [--covers "佐藤でログイン済み"] [--run <RUN>]
      result = await send("seed-login", { name: positional[0], user: flags.user, password: flags.password ?? "", path: flags.path, covers: flags.covers, run_id: flags.run });
      break;
    case "pom":
      result = await send("pom", flags.rename ? { rename: true } : {});
      break;
    case "map":
      // map … 画面マップ全体 / map <SID>@<RUN> … そのシナリオが通った順路
      result = await send("map", {
        ...(positional[0] ? parseTarget(positional[0]) : {}),
        focus: flags.focus,
        depth: num(flags.depth),
        ...(flags.all ? { all: true } : {}),
        ...(flags.nav ? { nav: true } : {}),
      });
      break;
    case "note":
      // note <SID>@<RUN> "利用者に確かめたこと" … 記録（begin で探索担当に渡る）/ note <SID>@<RUN> … 一覧
      result = await send("note", { ...parseTarget(positional[0]), text: positional.slice(1).join(" ") || flags.notes });
      break;
    case "review": {
      // review <RUN> … 一覧 / review <SID>@<RUN> approve|reexplore|exclude [--notes "..."] … 記録
      const ids = positional[0]?.includes("@") ? parseTarget(positional[0]) : { run_id: positional[0] };
      result = await send("review", { ...ids, decision: positional[1], notes: flags.notes, by: "cli" });
      break;
    }
    case "plan": {
      // plan <RUN> … 共通操作の計画と探索の順番 / plan <RUN> --users - … テストユーザーを JSON で渡して作り直す
      const users = flags.users ? readJson(flags.users) : undefined;
      result = await send("plan", { run_id: positional[0], users: users?.users ?? users });
      break;
    }
    case "auto-gen":
      result = await send("auto-gen", { run_id: positional[0], only: list(flags.only), ...(flags.all ? { all: true } : {}) });
      break;
    case "report":
    case "status":
    case "test-all":
    case "triage":
    case "prepare":
      result = await send(cmd, { run_id: positional[0] });
      break;
    case "begin":
      // 出力が長いと分けて返る。--part N はその続きを表示するだけ（探索はやり直さない）
      result = await send("begin", { ...parseTarget(positional[0]), ...(flags["no-replay"] ? { no_replay: true } : {}), ...(flags.part ? { part: num(flags.part) } : {}) });
      break;
    case "gen-input":
      result = await send(cmd, { ...parseTarget(positional[0]), ...(flags.full ? { full: true } : {}) });
      break;
    case "draft":
    case "patch":
      result = await send(cmd, parseTarget(positional[0]));
      break;
    case "test":
      result = await send("test", { ...parseTarget(positional[0]), file: flags.file ? relToRoot(flags.file) : undefined });
      break;
    case "gen-end":
      result = await send("gen-end", { ...parseTarget(positional[0]), status: positional[1], notes: flags.notes ?? "" });
      break;
    case "finish":
      // feasibility を引数で渡せば標準入力は読まない。渡さなければ従来どおり JSON を標準入力で
      result = await send("finish", { ...(positional[1] ? finishArgs(positional[1], flags) : JSON.parse(readStdin())), ...parseTarget(positional[0]) });
      break;
    case "batch": {
      const ids = parseTarget(positional[0]);
      // 1 行 1 コマンド。標準入力、または --file <ファイル>
      const lines = (flags.file ? readTextFile(flags.file) : readStdin()).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
      const outputs = [];
      result = { text: "", isError: false };
      for (const [i, line] of lines.entries()) {
        const [sub, ...rest] = tokenize(line);
        if (!BROWSER_CMDS.has(sub)) throw new Error(`batch で使えるのは ${[...BROWSER_CMDS].join("/")} だけです: ${line}`);
        const p = parseArgs(rest);
        const r = await send(sub, { ...ids, ...browserArgs(sub, p.positional, p.flags) });
        // トークン節約: 途中の成功ステップは要点（コードとURL）だけ。最後と失敗時は全文
        const last = i === lines.length - 1;
        outputs.push(`$ ${line}\n${r.isError || last ? r.text : r.text.split("\n").slice(0, 2).join("\n")}`);
        if (r.isError) {
          result.isError = true;
          outputs.push(`(batch 中断: ${lines.length} 行中 ${i + 1} 行目で失敗。以降は未実行)`);
          break;
        }
      }
      result.text = outputs.join("\n");
      break;
    }
    default:
      if (!BROWSER_CMDS.has(cmd)) throw new Error(`不明なコマンド: ${cmd}（${CLI} help）`);
      result = await send(cmd, { ...parseTarget(positional[0]), ...browserArgs(cmd, positional.slice(1), flags) });
  }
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
