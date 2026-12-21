import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI, config } from "./config.ts";
import { EXPLORER_CORE_RULES, FLOW_SAVE_SEED, RULE_PARTS as P } from "./prompts.ts";

/**
 * 探索のルールとコマンド一覧を、必要になった時点で出す（CLI の begin とコマンドの結果）。
 *
 * begin に全部を載せると、どのエージェントにも同じ文面が毎回渡り、そのシナリオで使わない節（iframe・ダイアログ・ファイルなど）も読ませることになる。
 * begin には、どのシナリオにも要る節と基本のコマンドだけを載せる。残りは「トピック」に分け、
 *   - シナリオの文面から要ると分かるものは begin に、
 *   - 操作の結果で初めて要ると分かるもの（新しいタブが開いた・ダイアログが出た・操作が通らなかった）は、その結果の末尾に、
 * エージェントごとに 1 回だけ添える。何を見せたかはサーバーが探索のセッションごとに覚える（begin のたびに空に戻る）。
 *
 * API 直結モードは対象外（ルール全文がシステムプロンプトにあり、キャッシュされる）。文面の正本は src/prompts.ts と src/cli-reference.md
 */

/** begin の時点で分かっていること */
export interface BeginFacts {
  /** シナリオ（前提・手順・期待結果）の文面 */
  scenario: string;
  /** 「このシナリオの共通操作」の文面 */
  commons: string;
  /** 行き先の候補が複数ある手順が見つかっている */
  choices: boolean;
  /** 前の探索の続き・同じ手順で始まるシナリオの再生から始める（記録の途中を直すことがある） */
  resumed: boolean;
}

/** コマンドの結果 */
export interface ResultFacts {
  name: string;
  ok: boolean;
  text: string;
}

interface Topic {
  id: string;
  /** 見出し */
  title: string;
  /** begin の末尾の一覧に出す、ごく短い説明 */
  short: string;
  rules?: string[];
  /** cli-reference.md「探索」のコマンド（<コマンド名>#<同じ名前の中で何番目か>） */
  entries?: string[];
  /** cli-reference.md「探索」の箇条書きのうち、このトピックで出すもの */
  bullets?: RegExp;
  atBegin?: (f: BeginFacts) => boolean;
  after?: (r: ResultFacts) => boolean;
  /** 設定で有効なときだけ出す（無効なら、begin・結果・--rules のどれにも出さない。コマンドの説明も基本のコマンドに載せない） */
  enabled?: () => boolean;
}

const TOPICS: Topic[] = [
  {
    id: "seed-save",
    title: "seed の無い前提を自分で満たして保存する（save-seed）",
    short: "前提を満たして保存",
    rules: [FLOW_SAVE_SEED],
    entries: ["save-seed#0"],
    // 前提が seed の再生だけで満たせるシナリオには要らない（共通操作が use-seed だけを指示している）
    atBegin: (f) => /save-seed|seed がまだ無い/.test(f.commons) || !/use-seed/.test(f.commons),
    after: (r) => r.name === "save-seed",
  },
  {
    id: "credentials",
    title: "ログインに使う ID・パスワード",
    short: "ID・パスワード",
    rules: [P.credentials],
    // seed でログインするシナリオでは、ログイン画面を操作しない。画面にパスワード欄が出たら、そのときに出す
    atBegin: (f) => /パスワード|password|env:[A-Za-z_]/i.test(f.scenario) || (/ログイン|サインイン|login/i.test(f.scenario) && !/use-seed/.test(f.commons)),
    after: (r) => r.name !== "check" && /パスワード|password|env:[A-Za-z_]/i.test(r.text),
  },
  {
    id: "tabs",
    title: "新しいタブ・ウィンドウ（tab）",
    short: "新しいタブ",
    rules: [P.tabs],
    entries: ["tab#0", "tab#1"],
    bullets: /別ウィンドウで開くアプリ/,
    atBegin: (f) => /新しい(タブ|ウィンドウ)|別の?(タブ|ウィンドウ)|タブを(閉じ|開)|ポップアップ|popup/i.test(f.scenario),
    after: (r) => /新しいページ page\d+ が開きました/.test(r.text),
  },
  {
    id: "users",
    title: "2 人の利用者を同時に動かす（tab --user）",
    short: "2 人を同時に操作",
    entries: ["tab#2"],
    atBegin: (f) => /同時|もう一方|別のブラウザ/.test(f.scenario) || /--user/.test(f.commons),
  },
  {
    id: "dialog",
    title: "確認ダイアログ（--dialog）",
    short: "確認ダイアログ",
    rules: [P.dialog],
    // 応答は操作の前に決める必要があるので、出そうなシナリオには先に出す
    atBegin: (f) => /ダイアログ|confirm|alert|確認(メッセージ|画面)|OK|キャンセル|削除|取り?消/i.test(f.scenario),
    after: (r) => /^dialog: /m.test(r.text),
  },
  {
    id: "frames",
    title: "iframe・フレームの中（--frame）",
    short: "iframe",
    rules: [P.frame, P.frameProbe],
    atBegin: (f) => /iframe|フレーム/i.test(f.scenario),
    after: (r) => r.text.includes("iframe の中 ["),
  },
  {
    id: "files",
    title: "ファイルの添付・ドラッグ＆ドロップ・ダウンロード",
    short: "添付・ドラッグ・ダウンロード",
    rules: [P.files],
    atBegin: (f) => /添付|アップロード|ファイル|ドラッグ|ドロップ|ダウンロード|CSV|PDF|エクスポート|インポート|並(べ|び)替え/i.test(f.scenario),
    after: (r) => /^ダウンロード download\d/m.test(r.text),
  },
  {
    id: "keys",
    title: "1 文字ずつ打つ・キーを押す（act type / press）",
    short: "キー入力",
    rules: [P.type],
    atBegin: (f) => /キー|ショートカット|1 ?文字ずつ/.test(f.scenario),
    after: (r) => r.text.includes("中が見えない部品"),
  },
  {
    id: "history",
    title: "ブラウザの戻る・進む・再読み込み・通信を切る（nav）",
    short: "ブラウザの戻る・再読み込み",
    rules: [P.history],
    entries: ["nav#0"],
    atBegin: (f) => /戻る|進む|再読み込み|再読込|リロード|オフライン|通信/.test(f.scenario),
    after: (r) => r.name === "nav",
  },
  {
    id: "wait",
    title: "時間の経過を待つ（wait）",
    short: "時間の経過を待つ",
    rules: [P.wait],
    entries: ["wait#0"],
    atBegin: (f) => /待つ|待って|経過|放置|\d+ ?(秒|分|時間)(後|経|以上|待)|有効期限|期限切れ|タイムアウト|ログインが切れ|セッション/.test(f.scenario),
    after: (r) => r.name === "wait",
  },
  {
    id: "stuck",
    title: "操作がタイムアウトしたとき",
    short: "タイムアウト",
    rules: [P.timeout],
    after: (r) => !r.ok && /Timeout|intercepts pointer events|開いているダイアログ/.test(r.text),
  },
  {
    id: "guide",
    title: "ログインの直後に画面を覆う案内",
    short: "画面を覆う案内",
    rules: [P.guide],
    after: (r) => /^[+\s]*- (dialog|alertdialog)\b/m.test(r.text) || r.text.includes("開いているダイアログ"),
  },
  {
    id: "toast",
    title: "数秒で消えるメッセージ（トースト）",
    short: "すぐ消えるメッセージ",
    rules: [P.toast],
    atBegin: (f) => /トースト|通知|お知らせ/.test(f.scenario),
    after: (r) => r.text.includes("表示されたお知らせ"),
  },
  {
    id: "volatile",
    title: "確認コードなど毎回変わる値",
    short: "毎回変わる値",
    rules: [P.volatile],
    atBegin: (f) => /確認コード|認証コード|ワンタイム|届いた|受信/.test(f.scenario),
  },
  {
    id: "choices",
    title: "行き先の候補が複数あるとき",
    short: "行き先が複数",
    rules: [P.choices],
    atBegin: (f) => f.choices,
    after: (r) => r.text.includes("複数一致"),
  },
  {
    id: "bridge",
    title: "仕様どおりに実行できない手順を補って続ける（bridge）",
    short: "手順の補い",
    rules: [P.bridge],
    entries: ["bridge#0"],
    enabled: () => config.bridge,
    // 仕様の対象が画面に無かった・同じ手順で失敗が続いた（仕様の文言どおりの操作を試した後）
    after: (r) => !r.ok && /は 0 件一致|⚠ 手順\d+は続けて|not executed: 手順\d+は続けて/.test(r.text),
  },
  {
    id: "edit",
    title: "記録の途中の操作だけ直す（steps / edit / resume-replay）",
    short: "記録の途中を直す",
    entries: ["steps#0", "edit#0", "resume-replay#0"],
    atBegin: (f) => f.resumed,
    after: (r) => r.name === "undo",
  },
];

/**
 * begin に載せないコマンド: begin（実行済み。--rules の使い方は「ほかのルール・コマンド」に書く）。
 * 1 行目だけ載せるコマンド: use-seed・save-seed（続きの行は記録の形と、保存前の確認の説明。断られたときは結果に理由が出る）
 */
const DROPPED = new Set(["begin#0", "begin#1"]);
const HEAD_ONLY = new Set(["use-seed#0", "save-seed#0"]);
/**
 * コマンドの説明の続きの行のうち、begin には載せず、使う場面のトピックに回すもの（topics が空なら、どこにも出さない）。
 * rightclick の説明は「トークン節約」の節と重なる
 */
const MOVED_LINES: { entry: string; match: RegExp; topics: string[] }[] = [
  { entry: "act#0", match: /rightclick は右クリック/, topics: [] },
  { entry: "act#0", match: /press・type は locator を省略/, topics: ["keys", "files"] },
  { entry: "check#0", match: /dialog_message（/, topics: ["dialog", "tabs"] },
  { entry: "check#0", match: /download_name \/ download_contains（/, topics: ["files"] },
];
/** locator の書き方のうち、トピックに回す行 */
const MOVED_LOCATORS: { match: RegExp; topics: string[] }[] = [{ match: /^--frame /, topics: ["frames"] }];
/**
 * 箇条書きのうち、begin にもトピックにも出さないもの: PowerShell での標準入力の注意。
 * 文字化けした入力は CLI が断り、その結果にファイルで渡す方法（--file）が出る
 */
const DROPPED_BULLETS = /PowerShell/;
/** 桁揃えの空白を詰める（begin の 1 部の上限は文字数で決まる） */
const tight = (line: string) => line.replace(/^\s+#\s*/, "  # ").replace(/(\S) {3,}/g, "$1  ");

/** src/cli-reference.md の「## <name>」節を取り出す（help と begin / gen-input で同じ文面を使う） */
export function referenceSection(name: string): string {
  const md = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "cli-reference.md"), "utf8").replaceAll("node bin/trailcache.mjs", CLI);
  const start = md.indexOf(`## ${name}`);
  if (start < 0) return "";
  const end = md.indexOf("\n## ", start + 1);
  return md.slice(start, end < 0 ? undefined : end).trim();
}

interface Reference {
  /** コマンドの説明（キーは <コマンド名>#<番号>。値は 1 行目と続きの行） */
  entries: Map<string, string[]>;
  /** locator の書き方（コマンドの一覧と箇条書きの間） */
  locators: string;
  /** 箇条書き（続きの行を含む） */
  bullets: string[];
}

let cached: Reference | undefined;

/** cli-reference.md「探索」を、コマンドごと・箇条書きごとに分ける */
export function exploreReference(): Reference {
  if (cached) return cached;
  const md = referenceSection("探索").replace(/\r\n/g, "\n");
  const m = md.match(/```\n([\s\S]*?)\n```\n([\s\S]*)$/);
  if (!m) throw new Error("cli-reference.md の「探索」にコマンドの一覧（```）がありません");
  const entries = new Map<string, string[]>();
  const seen = new Map<string, number>();
  let cur: string[] | undefined;
  for (const line of m[1].split("\n")) {
    const cmd = line.match(/^trailcache (\S+)/)?.[1];
    if (cmd) {
      const n = seen.get(cmd) ?? 0;
      seen.set(cmd, n + 1);
      entries.set(`${cmd}#${n}`, (cur = [line]));
    } else cur?.push(line);
  }
  const tail = m[2].split("\n");
  const first = tail.findIndex((l) => l.startsWith("- "));
  const bullets: string[] = [];
  for (const line of first < 0 ? [] : tail.slice(first)) {
    if (line.startsWith("- ")) bullets.push(line);
    else if (line.trim() && bullets.length) bullets[bullets.length - 1] += `\n${line}`;
  }
  const ref = { entries, locators: (first < 0 ? tail : tail.slice(0, first)).join("\n").trim(), bullets };
  // 説明が見つからないトピックは、文面を変えたときの取りこぼし。黙って落とさない
  for (const t of TOPICS) {
    for (const e of t.entries ?? []) if (!entries.has(e)) throw new Error(`cli-reference.md の「探索」に ${e} がありません（src/rule-topics.ts の ${t.id}）`);
    if (t.bullets && !bullets.some((b) => t.bullets!.test(b))) throw new Error(`cli-reference.md の「探索」に ${t.bullets} に当たる箇条書きがありません（src/rule-topics.ts の ${t.id}）`);
  }
  for (const e of [...DROPPED, ...HEAD_ONLY]) if (!entries.has(e)) throw new Error(`cli-reference.md の「探索」に ${e} がありません（src/rule-topics.ts）`);
  for (const mv of MOVED_LINES) if (!entries.get(mv.entry)?.some((l) => mv.match.test(l))) throw new Error(`cli-reference.md の「探索」の ${mv.entry} に ${mv.match} に当たる行がありません（src/rule-topics.ts）`);
  for (const mv of MOVED_LOCATORS) if (!ref.locators.split("\n").some((l) => mv.match.test(l))) throw new Error(`cli-reference.md の「探索」の locator の書き方に ${mv.match} に当たる行がありません（src/rule-topics.ts）`);
  return (cached = ref);
}

/** 設定で有効なトピック */
const activeTopics = () => TOPICS.filter((t) => t.enabled?.() ?? true);
const byId = () => new Map(activeTopics().map((t) => [t.id, t]));

function renderTopic(t: Topic): string {
  const ref = exploreReference();
  const cmds = (t.entries ?? []).flatMap((e) => (HEAD_ONLY.has(e) ? (ref.entries.get(e) ?? []).slice(0, 1) : (ref.entries.get(e) ?? []))).map(tight);
  // begin のコマンド一覧から回した行（どのコマンドの説明かを頭に付ける）
  const moved = MOVED_LINES.filter((mv) => mv.topics.includes(t.id)).flatMap((mv) =>
    (ref.entries.get(mv.entry) ?? []).filter((l) => mv.match.test(l)).map((l) => `- ${mv.entry.split("#")[0]} の説明の続き: ${l.replace(/^\s*#\s*/, "")}`),
  );
  const locators = MOVED_LOCATORS.filter((mv) => mv.topics.includes(t.id)).flatMap((mv) => ref.locators.split("\n").filter((l) => mv.match.test(l)).map(tight));
  const bullets = t.bullets ? ref.bullets.filter((b) => t.bullets!.test(b)) : [];
  return [`### ${t.title}`, ...(t.rules ?? []), ...moved, ...(cmds.length || locators.length ? ["```", ...cmds, ...locators, "```"] : []), ...bullets].join("\n");
}

/** begin に載せる基本のコマンド（トピックに回したもの・載せないものを除く） */
function coreCommands(ref: string): string {
  const r = exploreReference();
  const inTopic = new Set(TOPICS.flatMap((t) => t.entries ?? []));
  const lines: string[] = [];
  for (const [key, entry] of r.entries) {
    if (DROPPED.has(key) || inTopic.has(key)) continue;
    const moved = MOVED_LINES.filter((mv) => mv.entry === key);
    lines.push(...(HEAD_ONLY.has(key) ? entry.slice(0, 1) : entry.filter((l) => !moved.some((mv) => mv.match.test(l)))).map(tight));
  }
  const locators = r.locators
    .split("\n")
    .filter((l) => !MOVED_LOCATORS.some((mv) => mv.match.test(l)))
    .map(tight)
    .join("\n");
  const bullets = r.bullets.filter((b) => !TOPICS.some((t) => t.bullets?.test(b)) && !DROPPED_BULLETS.test(b));
  return [`## このモードのコマンド（${ref} を毎回指定）`, "```", ...lines, "```", locators, ...bullets].join("\n");
}

/** まだ見せていないトピックの一覧（必要になれば結果に付くこと・先に読む方法） */
function indexOfRest(ref: string, shown: Set<string>): string {
  const rest = activeTopics().filter((t) => !shown.has(t.id));
  if (!rest.length) return "";
  return (
    `## ほかのルール・コマンド（必要になった時点で、コマンドの結果の末尾に「## ルール」として 1 回だけ付く。以降はそれにも従う）\n` +
    `先に読むなら \`${CLI} begin ${ref} --rules <名前,…|all>\`（表示するだけ）: ` +
    rest.map((t) => `${t.id}（${t.short}）`).join("・")
  );
}

/**
 * begin に入り切らないとき、後回しにしてよいトピック（先に外す順）。どれも、要る場面になればコマンドの結果に付く。
 * 後ろほど、先に知らないと 1 往復のやり直しになるもの（ダイアログへの応答は操作の前に決める）。ここに無いトピックは後回しにしない
 */
const DEFERRABLE = ["credentials", "toast", "guide", "keys", "tabs", "frames", "choices", "history", "files", "dialog"];

/**
 * begin に載せるルールとコマンド。shown に、載せたトピックを入れる。
 * 並び: どのシナリオにも要るルール → このシナリオの文面から要ると分かったトピック → 基本のコマンド → 残りの一覧
 * budget（文字数）を渡すと、収まらないときに、後回しにしてよいトピックを順に外す（begin を 1 部に収めて、続きを読む往復をなくす）
 */
export function beginRules(ref: string, facts: BeginFacts, shown: Set<string>, budget = Infinity): string {
  const due = activeTopics().filter((t) => t.atBegin?.(facts));
  const render = () => {
    const ids = new Set([...shown, ...due.map((t) => t.id)]);
    return [EXPLORER_CORE_RULES, due.length ? `## このシナリオで使うルール・コマンド\n${due.map(renderTopic).join("\n\n")}` : "", coreCommands(ref), indexOfRest(ref, ids)].filter(Boolean).join("\n\n");
  };
  let text = render();
  for (const id of DEFERRABLE) {
    if (text.length <= budget) break;
    const i = due.findIndex((t) => t.id === id);
    if (i < 0) continue;
    due.splice(i, 1);
    text = render();
  }
  for (const t of due) shown.add(t.id);
  return text;
}

/** コマンドの結果を見て、ここで初めて要るトピックを返す（無ければ空文字）。返したものは shown に入れる */
export function rulesAfter(shown: Set<string>, r: ResultFacts): string {
  const due = activeTopics().filter((t) => !shown.has(t.id) && t.after?.(r));
  if (!due.length) return "";
  for (const t of due) shown.add(t.id);
  return `## ルール（ここで必要になったもの。この探索で 1 回だけ表示する。以降も従う）\n${due.map(renderTopic).join("\n\n")}`;
}

/** begin --rules <名前,…|all>: 頼まれたトピックを表示する（見せたものとして覚える） */
export function rulesOnRequest(names: string, shown?: Set<string>): { text: string; isError: boolean } {
  const topics = byId();
  const ids = names.trim() === "all" ? [...topics.keys()] : names.split(/[,、\s]+/).filter(Boolean);
  const unknown = ids.filter((id) => !topics.has(id));
  if (unknown.length || !ids.length) return { text: `error: --rules の名前が違います: ${unknown.join(", ") || "（指定なし）"}（使えるもの: ${[...topics.keys()].join(", ")}, all）`, isError: true };
  for (const id of ids) shown?.add(id);
  return { text: ids.map((id) => renderTopic(topics.get(id)!)).join("\n\n"), isError: false };
}
