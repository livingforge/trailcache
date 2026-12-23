// trailcache の CLI の引数を、サーバーに送るコマンド（cmd と JSON の引数）にする。
// CLI（bin/trailcache.mjs）と、プログラムから探索担当を動かす API（src/agent-runner.ts）が共通に使う。
// 起動を速くするため、このファイルは TypeScript を使わない（型は cli-args.d.mts）。
import fs from "node:fs";

const BROWSER_CMDS = new Set(["goto", "nav", "act", "check", "snapshot", "probe", "tab", "wait", "undo", "use-seed", "save-seed", "resume-replay", "otp", "steps", "edit", "bridge"]);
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
  "rules",
  "submit",
]);
/** 何度でも付けられるオプション（finish の手順ごと・期待結果ごとの結果など）。値は配列になる */
const REPEAT_FLAGS = new Set(["step-result", "expected-result", "question", "assume"]);
const BOOL_FLAGS = new Set(["fresh", "no-crawl", "no-replay", "no-probe", "no-access", "rename", "close", "new", "all", "nav", "not", "full", "direct"]);
/** act の操作名（src/browser-tools.ts の ActInput と同じ）。batch では行頭の act を省いてもよい */
const ACTIONS = new Set(["click", "dblclick", "rightclick", "fill", "type", "press", "select", "check", "uncheck", "hover", "upload", "drag", "seek"]);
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
const tokenize = (line) => splitWords(line).map((w) => w.text);

/** tokenize の中身。語ごとに、引用符を使ったか（quoted）と、前の語との間の空白（gap）も返す */
function splitWords(line) {
  const out = [];
  let cur = "";
  let quote = null;
  let has = false;
  let quoted = false;
  let gap = "";
  const push = () => {
    out.push({ text: cur, quoted, gap });
    cur = gap = "";
    has = quoted = false;
  };
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = quoted = true;
    } else if (/\s/.test(ch)) {
      if (has) push();
      gap += ch;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) throw new Error(`引用符が閉じていません: ${line}`);
  if (has) push();
  return out;
}

const TEXT_FLAGS = "value|summary|intent|prompt|step-result|expected-result|assume|question";
/** 後ろに空白を含む値が続いてよい語: text=佐藤 / name=佐藤 / --value=佐藤（testid・css・role の値は空白を含まない） */
const OPEN_WORD = new RegExp(`^(?:(text|name|label|placeholder|title)=.|--(?:${TEXT_FLAGS})=.)`);
const OPEN_FLAG = new RegExp(`^--(?:${TEXT_FLAGS})$`);
const LOCATOR_FLAG = /^--(?:within|to|submit|frame)(=|$)/;

/**
 * 空白を含む値の引用符の付け忘れを補う: text=佐藤 花子 --step 1 → "text=佐藤 花子" --step 1。
 * 引用符のない値のすぐ後ろに続く、引用符もキー（xx=）もない語だけをつなぐ。引用符で囲んだ値の後ろの語は、値の続きではない（--value の付け忘れなど）ので
 * つながない。コメント（#）やシェルの記号もつながない。つながなかった語は、後の解析が誤りとして断る。
 * 戻り値の joined は、つないだ locator の { key, word }。
 */
function joinWords(words) {
  const tokens = [];
  const joined = [];
  let open = false; // 直前の値に語をつないでよいか
  let key; // 直前の値が locator なら、そのキー
  let locatorFlag; // 直前が引用符なしの --within などの値なら、そのオプション名
  for (const [i, w] of words.entries()) {
    if (locatorFlag && !w.quoted && /^name=/.test(w.text)) throw new Error(`${locatorFlag} の値は全体を引用符で囲んでください（${locatorFlag} "${tokens.at(-1).replace(/^--[a-z]+=/, "")} ${w.text}"）`);
    if (open && !w.quoted && !/^(?:--.*|exact|[A-Za-z]+=.*|#.*|&&|\|\|?|;|[<>]+)$/.test(w.text)) {
      tokens.push(tokens.pop() + w.gap + w.text);
      if (key) joined.push({ key, word: w.text });
      continue;
    }
    const prev = words[i - 1];
    const flag = prev && !prev.quoted ? prev.text : "";
    const m = w.quoted ? null : w.text.match(OPEN_WORD);
    tokens.push(w.text);
    open = !w.quoted && (!!m || OPEN_FLAG.test(flag));
    key = OPEN_FLAG.test(flag) || LOCATOR_FLAG.test(flag) ? undefined : m?.[1];
    locatorFlag = w.quoted ? undefined : LOCATOR_FLAG.test(flag) ? flag : w.text.match(/^(--(?:within|to|submit|frame))=./)?.[1];
  }
  return { tokens, joined };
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
    if (eq <= 0) throw new Error(`locator の形式が不正: "${t}"（例: role=button name=ログイン。画面の文言は text=…、比べる値・入力する値は --value … と書く。空白を含む値は引用符で囲む: "text=佐藤 花子"）`);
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

/** 1 つの値として渡された locator（--within "role=row name=佐藤 花子"）。locator だけなので、空白の続きは値の一部と読む */
const parseLocatorText = (text) => parseLocator(joinWords(splitWords(String(text))).tokens);

/** --frame の値。"外側 >> 内側" は内側の frame に外側を入れる（src/locator.ts の FrameZ） */
function parseFrame(value) {
  const parts = String(value).split(/\s+>>\s+/).map(parseLocatorText);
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
  const within = flags.within ? parseLocatorText(flags.within) : undefined;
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
        ...(flags.to ? { to: { ...parseLocatorText(flags.to), ...(frame ? { frame } : {}) } } : {}),
        step: num(flags.step),
      };
    case "check": {
      // 要素を取らない種類は、--value を付け忘れても値として読む（check url_contains /login）
      const bare = flags.value === undefined && rest.length === 2 && /^(url_contains|title_contains|dialog_message|page_closed|download_name|download_contains)$/.test(rest[0]);
      return {
        ...common,
        kind: rest[0],
        target: bare ? undefined : withWithin(parseLocator(rest.slice(1))),
        value: bare ? rest[1] : flags.value,
        ...(flags.not ? { not: true } : {}),
        step: num(flags.step),
        expected: num(flags.expected),
      };
    }
    case "snapshot":
      // --frame だけなら iframe の中全体
      return { ...common, scope: withWithin(parseLocator(rest) ?? (frame ? { by: "css", value: "body" } : undefined)) };
    case "probe":
      return { ...common, target: withWithin(parseLocator(rest)) };
    case "tab":
      // --user <seed>: 別のブラウザ（ログイン状態を共有しない）でその利用者としてログインし、切り替える
      // --new: 同じブラウザに新しいタブを開いて切り替える
      return {
        ...common,
        ...(rest[0] ? { name: rest[0] } : {}),
        ...(flags.close ? { close: true } : {}),
        ...(flags.new ? { new: true } : {}),
        ...(flags.user ? { user: flags.user } : {}),
        ...(flags.step !== undefined ? { step: num(flags.step) } : {}),
      };
    case "wait": {
      // wait <秒> --step N（"70s" "70秒" も受け付ける）
      const sec = Number(String(rest[0] ?? "").replace(/\s*(s|sec|秒)$/i, ""));
      if (!(sec > 0)) throw new Error("wait <SID>@<RUN> <秒> --step N の形で指定してください（例: wait S1@… 70 --step 3）");
      return { ...common, seconds: sec, step: num(flags.step) };
    }
    case "undo":
      return { ...common, count: rest[0] === undefined ? 1 : Number(rest[0]) };
    case "bridge": {
      // bridge <N> replace|insert|skip "仕様は「…」、画面は「…」"（手順 N を補って続ける。TRAILCACHE_BRIDGE=1 のときだけ）
      const step = Number(rest[0]);
      if (!Number.isInteger(step) || step < 1 || !["replace", "insert", "skip"].includes(rest[1]) || !rest[2] || rest.length > 3)
        throw new Error(`bridge <SID>@<RUN> <手順番号> replace|insert|skip "仕様は「…」、画面は「…」" の形で指定してください（説明は引用符で囲んで 1 つに）`);
      return { ...common, step, kind: rest[1], note: rest[2] };
    }
    case "use-seed":
      // --step N: 手順の途中で再生する（手順の中で別の利用者としてログインするとき）
      return { ...common, name: rest[0], ...(flags.fresh ? { fresh: true } : {}), ...(flags.step !== undefined ? { step: num(flags.step) } : {}) };
    case "save-seed":
      return { ...common, name: rest[0], covers: list(flags.covers) };
    case "steps":
      return {};
    case "edit": {
      // edit replace 5 / replace 5-7 / insert 5 / delete 5-7（番号は steps の一覧）
      const m = String(rest[1] ?? "").match(/^(\d+)(?:-(\d+))?$/);
      if (!["replace", "insert", "delete"].includes(rest[0]) || !m || rest.length > 2)
        throw new Error("edit <SID>@<RUN> replace N[-M] | insert N | delete N[-M] の形で指定してください（変える操作は、その後に act / check などで行う）");
      return { op: rest[0], from: Number(m[1]), ...(m[2] ? { to: Number(m[2]) } : {}) };
    }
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
        ...(flags.submit ? { submit: { ...parseLocatorText(flags.submit), ...(frame ? { frame } : {}) } } : {}),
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

const FEASIBILITY = ["feasible", "feasible_with_assumptions", "blocked", "ambiguous", "mismatch"];
const STATUS = ["ok", "blocked", "ambiguous", "not_checked", "mismatch"];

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

/**
 * 入力の読み方（CLI は標準入力・ファイル、API は探索担当が渡した文字列）。
 *   readJson(src): src が "-" か未指定なら標準入力、それ以外はファイルの JSON
 *   readText(src): 同じく文字列（batch の行）
 *   relToRoot(p): ファイルのパスをプロジェクト直下からの相対パスにする
 */
export const defaultIO = (relToRoot = (p) => p) => ({ readJson, readText: (src) => (src === undefined || src === "-" ? readStdin() : readTextFile(src)), relToRoot });

/**
 * CLI の引数（コマンド名の後ろ）→ サーバーに送るリクエスト。
 * 戻り値: { cmd, args, waitSec? }。batch は { batch: { ids, lines } }（1 行ずつ batchLine で送る）
 * 使い方の誤りは Error を投げる（CLI はそのまま表示する）
 */
export function buildRequest(cmd, argv, io = defaultIO(), cli = "trailcache") {
  const { positional, flags } = parseArgs(argv);
  const waitSec = flags.wait !== undefined ? Number(flags.wait) : undefined;
  const req = (c, args) => ({ cmd: c, args, ...(waitSec !== undefined ? { waitSec } : {}) });
  switch (cmd) {
    case "start": {
      if (!positional[0] && !flags.scenarios)
        throw new Error(
          `仕様ファイルを指定してください: ${cli} start <spec.md> [--scenarios -] [--source dir,dir]\n` +
            `仕様ファイルが無いときは、シナリオを JSON で直接渡せます: ${cli} start --scenarios <file.json>（または --scenarios - で標準入力）\n` +
            `詳しくは ${cli} help`,
        );
      const scenarios = flags.scenarios ? io.readJson(flags.scenarios) : undefined;
      return req("start", {
        // 仕様ファイルは --scenarios があれば省略できる
        spec_path: positional[0] ? io.relToRoot(positional[0]) : undefined,
        scenarios: scenarios?.scenarios ?? scenarios,
        // テストユーザーを一緒に渡せる: { "scenarios": [...], "users": [{ "name": "sato", "user": "…", "password": "…", "labels": ["佐藤"] }] }
        users: scenarios?.users,
        // 仕様の共通情報（対象URL・テストユーザーなど）も渡せる: { "context": "…", "scenarios": [...] }。仕様の文面より優先する
        context: scenarios?.context,
        source: flags.source !== undefined ? list(flags.source).map(io.relToRoot) : undefined,
      });
    }
    case "replay":
      return req("replay", { run_id: positional[0], only: list(flags.only) });
    case "crawl":
      return req("crawl", { run_id: flags.run, seeds: list(flags.seed), start: flags.start, max: num(flags.max), ...(flags["no-probe"] ? { probe: false } : {}), ...(flags["no-access"] ? { access: false } : {}) });
    case "classify": {
      // classify MAP@<RUN> <<'EOF' [{"id":"b1","verdict":"safe","reason":"..."}] EOF（--file <json> でファイルからも渡せる）
      const body = io.readJson(flags.file);
      return req("classify", { ...parseTarget(positional[0]), items: Array.isArray(body) ? body : body.items });
    }
    case "seed-login":
      // seed-login <name> --user <id> --password <pw> [--path /] [--covers "佐藤でログイン済み"] [--run <RUN>]
      return req("seed-login", { name: positional[0], user: flags.user, password: flags.password ?? "", path: flags.path, covers: flags.covers, run_id: flags.run });
    case "pom":
      return req("pom", flags.rename ? { rename: true } : {});
    case "map":
      // map … 画面マップ全体 / map <SID>@<RUN> … そのシナリオが通った順路
      return req("map", {
        ...(positional[0] ? parseTarget(positional[0]) : {}),
        focus: flags.focus,
        depth: num(flags.depth),
        ...(flags.all ? { all: true } : {}),
        ...(flags.nav ? { nav: true } : {}),
      });
    case "note":
      // note <SID>@<RUN> "利用者に確かめたこと" … 記録（begin で探索担当に渡る）/ note <SID>@<RUN> … 一覧
      return req("note", { ...parseTarget(positional[0]), text: positional.slice(1).join(" ") || flags.notes });
    case "review": {
      // review <RUN> … 一覧 / review <SID>@<RUN> approve|reexplore|exclude [--notes "..."] … 記録
      const ids = positional[0]?.includes("@") ? parseTarget(positional[0]) : { run_id: positional[0] };
      return req("review", { ...ids, decision: positional[1], notes: flags.notes, by: "cli" });
    }
    case "plan": {
      // plan <RUN> … 共通操作の計画と探索の順番 / plan <RUN> --users - … テストユーザーを JSON で渡して作り直す
      const users = flags.users ? io.readJson(flags.users) : undefined;
      return req("plan", { run_id: positional[0], users: users?.users ?? users });
    }
    case "auto-gen":
      return req("auto-gen", { run_id: positional[0], only: list(flags.only), ...(flags.all ? { all: true } : {}) });
    case "report":
    case "status":
    case "test-all":
    case "triage":
    case "prepare":
      return req(cmd, { run_id: positional[0] });
    case "begin":
      // 出力が長いと分けて返る。--part N はその続きを表示するだけ（探索はやり直さない）
      // --rules <名前,…|all>: begin に載せていないルール・コマンドの説明を表示するだけ（必要になれば、コマンドの結果にも付く）
      return req("begin", { ...parseTarget(positional[0]), ...(flags["no-replay"] ? { no_replay: true } : {}), ...(flags.part ? { part: num(flags.part) } : {}), ...(flags.rules ? { rules: String(flags.rules) } : {}) });
    case "gen-input":
      return req(cmd, { ...parseTarget(positional[0]), ...(flags.full ? { full: true } : {}) });
    case "draft":
    case "patch":
      return req(cmd, parseTarget(positional[0]));
    case "test":
      return req("test", { ...parseTarget(positional[0]), file: flags.file ? io.relToRoot(flags.file) : undefined });
    case "gen-end":
      return req("gen-end", { ...parseTarget(positional[0]), status: positional[1], notes: flags.notes ?? "" });
    case "finish":
      // feasibility を引数で渡せば標準入力は読まない。渡さなければ従来どおり JSON を標準入力で
      return req("finish", { ...(positional[1] ? finishArgs(positional[1], flags) : io.readJson("-")), ...parseTarget(positional[0]) });
    case "batch": {
      // 1 行 1 コマンド。標準入力、または --file <ファイル>
      const lines = io
        .readText(flags.file)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
      return { batch: { ids: parseTarget(positional[0]), lines }, ...(waitSec !== undefined ? { waitSec } : {}) };
    }
    default:
      if (!BROWSER_CMDS.has(cmd)) throw new Error(`不明なコマンド: ${cmd}（${cli} help）`);
      return req(cmd, { ...parseTarget(positional[0]), ...browserArgs(cmd, positional.slice(1), flags) });
  }
}

/**
 * つないだ語が、値（--value の付け忘れ）とも名前の続きとも読める行を断る。取り違えると、別の欄に空の値を入れたり、確かめたことにならない check が残ったりする。
 * contains_text の text= だけは、値を省くと「その文言が出ている」の確認になるので、続きと読んでよい
 */
function refuseAmbiguous(sub, { positional, flags }, joined) {
  const hit = flags.value === undefined && joined[0];
  if (!hit) return;
  const kind = positional[0];
  const needsValue =
    sub === "act" ? ["fill", "type", "press", "select", "upload", "seek"].includes(kind) : sub === "check" && (["has_text", "has_value", "count"].includes(kind) || (kind === "contains_text" && (hit.key !== "text" || !!flags.not)));
  if (needsValue) throw new Error(`"${hit.word}" が値なのか ${hit.key}= の続きなのか決められません。値なら --value を付け、続きなら引用符で囲んで --value も書いてください（例: ${sub} ${kind} "${hit.key}=佐藤 花子" --value "…"）`);
}

/** batch の 1 行 → リクエスト（ids は batch の SID@RUN）。引用符と act の書き忘れは、読み方が 1 つに決まるときだけ補う */
export function batchLine(ids, line) {
  let [{ text: sub }, ...rest] = splitWords(line);
  // act の書き忘れ（fill label=件名 …）。check は確認のコマンドなので補わない
  const action = !BROWSER_CMDS.has(sub) && ACTIONS.has(sub) ? sub : undefined;
  if (action) sub = "act";
  if (sub !== "finish" && !BROWSER_CMDS.has(sub)) throw new Error(`batch で使えるのは ${[...BROWSER_CMDS].join("/")} と、最後の行の finish だけです: ${line}`);
  // SID@RUN は要らないが、1 コマンドずつのときと同じに書いてあれば読み飛ばす
  if (rest[0]?.text === `${ids.scenario_id}@${ids.run_id}`) rest.shift();
  if (action) rest.unshift({ text: action, quoted: false, gap: "" });
  const { tokens, joined } = joinWords(rest);
  const p = parseArgs(tokens);
  refuseAmbiguous(sub, p, joined);
  if (sub === "finish" && p.positional.length > 1) throw new Error(`finish の余分な語: "${p.positional[1]}"（空白を含む値は引用符で囲む: --summary "…"）`);
  if (sub === "finish") return { cmd: sub, args: { ...finishArgs(p.positional[0], p.flags), ...ids } };
  return { cmd: sub, args: { ...ids, ...browserArgs(sub, p.positional, p.flags) } };
}

/**
 * batch を実行する（CLI と API 直結で共用）。send(cmd, args) は 1 行分を送り、{ text, isError, rules? } を返す。
 * - 失敗した行で止まる。check は画面を変えないので、失敗しても、すぐ後に続く check までは実行する（1 回の往復で全部の結果が分かる）
 * - トークン節約のため、途中の行は要点（コードと URL）だけ。最後の行・失敗した行・最後に画面を変えた行（後ろの check の前の操作）は全文
 * - finish は最後の行だけ（前の行がすべて成功したときに実行される）
 */
export async function runBatch(ids, lines, send) {
  // 書き方の誤りは、1 行も実行しないうちに全部知らせる
  const wrong = [];
  const reqs = lines.map((line, i) => {
    try {
      const r = batchLine(ids, line);
      if (r.cmd === "finish" && i < lines.length - 1) throw new Error("finish は最後の行に書いてください");
      return r;
    } catch (e) {
      wrong.push(`${i + 1} 行目: ${e.message}\n  $ ${line}`);
    }
  });
  if (wrong.length) throw new Error(`batch の書き方に誤りがあるので、1 行も実行していません（何も記録されていない）。次の行を直して、${lines.length} 行全部をもう一度送ってください\n${wrong.join("\n")}`);
  const outputs = [];
  const rules = []; // 途中の行で要るようになったルールは切らずに、最後にまとめて出す
  const lastScreen = reqs.findLastIndex((r) => r.cmd !== "check" && r.cmd !== "finish");
  let screen; // 直前に画面を変えた行 { i, text }
  let failed = 0;
  let done = 0;
  for (const [i, one] of reqs.entries()) {
    if (failed && one.cmd !== "check") break;
    const full = i === reqs.length - 1 || i === lastScreen;
    // 途中の行の画面は表示しないので、サーバーに「見せた画面」として覚えさせない（quiet）
    const r = await send(one.cmd, full || one.cmd === "finish" ? one.args : { ...one.args, quiet: true });
    done++;
    outputs.push(`$ ${lines[i]}\n${r.isError || full ? r.text : r.text.split("\n").slice(0, 2).join("\n")}`);
    if (r.rules) rules.push(r.rules);
    if (one.cmd !== "check" && !r.isError) screen = { i, text: r.text };
    if (!r.isError) continue;
    // check が失敗したら、その前の操作で画面がどう変わったかも見せる（snapshot を取り直さずに原因が分かる）
    if (one.cmd === "check" && !failed && screen) outputs[screen.i] = `$ ${lines[screen.i]}\n${screen.text}`;
    failed++;
    if (one.cmd !== "check") break;
  }
  if (failed) outputs.push(`(batch: ${lines.length} 行中 ${failed} 行が失敗。${done < lines.length ? `${done + 1} 行目以降は未実行` : "全行を実行済み"}。成功した行は記録済みなので、やり直さない)`);
  return { text: [outputs.join("\n"), ...rules].join("\n\n"), isError: failed > 0 };
}

export { ACTIONS, BROWSER_CMDS, decodeInput, tokenize, undoMsysPathConversion, POWERSHELL_HINT };
