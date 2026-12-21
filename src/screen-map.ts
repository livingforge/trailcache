import { scrubDeep } from "./secrets.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, hashRoute } from "./config.ts";
import { toCode, type LocatorSpec } from "./locator.ts";
import type { RecordedStep } from "./schema.ts";

/**
 * 画面マップ（knowledge/screen-map.json）: run をまたいで蓄積する「どの画面に、どの要素があり、どう遷移するか」。
 *   - verified: 探索で実際に操作・検証に成功した要素（ロケーターがそのまま使える）
 *   - seen:     クローラー（trailcache crawl）が画面上で見つけただけの要素
 * 後続シナリオの begin に関連する画面だけを載せ、探索のやり直しを減らす。Page Object の生成元にもなる。
 */
export interface ElementEntry {
  code: string;
  target: LocatorSpec;
  /** 成功した使い方（click / fill / check:visible など） */
  uses: string[];
  intents: string[];
  verified: boolean;
  /** 同じロケーターが画面上に何件あったか（クロール時）。2件以上なら within で絞る必要がある */
  repeat?: number;
  /** Page Object でのメンバー名（一度決めたら変えない。生成済みテストが参照しているため） */
  member?: string;
  lastSeen: string;
}

export interface Screen {
  pattern: string;
  title?: string;
  /** 画面の見出し（main の最上位の h1〜h3。レコード ID は除く）。SPA ではタイトルが全画面で同じことが多いので、画面の名前にはこちらを使う */
  heading?: string;
  /**
   * サムネイル（knowledgeDir/screens/<file>）。クローラーが撮る。クローラーが開けない画面（探索の操作でだけ開く別ウィンドウ、
   * POST の先の画面など）は、探索のときのスクリーンショットを使う（score 0。後でクローラーが撮れたら置き換わる）
   */
  thumb?: ScreenThumb;
  /** 最後に開いた具体的な URL（パス＋クエリ）。ほかの利用者で開けるか確かめるときに使う */
  example?: string;
  /** ログイン画面（パスワード欄がある） */
  login?: boolean;
  /** 利用者（seed。ログインなしは "-"）ごとに開けたか。crawl が記録する */
  access?: Record<string, ScreenAccess>;
  /** 業務の分類（ダッシュボードで画面をまとめて描く単位） */
  area?: ScreenArea;
  /** クローラーが機械で読めなかった所（利用者ごと）。探索担当（LLM）に任せるときの手掛かり */
  gaps?: ScreenGap[];
  elements: Record<string, ElementEntry>;
  lastSeen: string;
}

/**
 * 画面マップの穴（クローラーが機械で読めなかった所）:
 *   snapshot: 画面の読み取りが終わらない・一部だけ読んだ（要素がとても多い）/ empty: 本文に操作できる要素が無い /
 *   canvas: 本文の大きな部分が canvas（要素が無い）
 */
export type GapKind = "snapshot" | "empty" | "canvas";
export interface ScreenGap {
  kind: GapKind;
  note: string;
  seed?: string;
  at: string;
}

/**
 * ok: 開ける / limited: 開けるが、制限の表示がある・API が 401/403 を返した / denied: 開けない（権限・ログインが要る）/
 * notfound: 存在しない（404・「ページが見つかりません」）/ redirect: 開くと別の画面に移る / error: 開けなかった（タイムアウトなど）
 */
export type AccessState = "ok" | "limited" | "denied" | "notfound" | "redirect" | "error";
export interface ScreenAccess {
  state: AccessState;
  /** 判断の根拠（画面の表示・HTTP ステータス・移った先など） */
  reason?: string;
  /** redirect のときの移った先（パターン） */
  to?: string;
  /** 開いた URL */
  url: string;
  at: string;
}
/** seed を使わない（ログインなしの）利用者 */
export const NO_SEED = "-";

export interface ScreenArea {
  key: string;
  label: string;
  /** config: knowledge/areas.json / link: その画面へのリンクの名前 / heading: 画面の見出し / path: URL の区切り / entry: ログイン画面とトップ / origin: 別オリジン（ホストごと） */
  by: "config" | "link" | "heading" | "path" | "entry" | "origin";
}

export interface ScreenThumb {
  file: string;
  /** 撮った日時（ISO） */
  at: string;
  /** 撮ったときの要素の数。利用者によって見える範囲が違うので、多く見えた方を残す */
  score: number;
  /** 撮った利用者（seed） */
  seed?: string;
}

export interface Transition {
  from: string;
  to: string;
  /** 遷移した操作のコード（1行） */
  via: string;
  /** 遷移図に出す操作対象の名前（accessible name など） */
  label?: string;
  /** 操作対象が navigation / banner の中にある（共通ナビゲーション） */
  nav?: boolean;
  /** explore: 探索（リプレイ・seed を含む）で実際に通った / crawl: クローラーがリンクとして見つけただけ */
  source?: "explore" | "crawl";
  /** この遷移を通ったシナリオ（<SID>@<RUN>。新しいものから最大 5 件） */
  scenarios?: string[];
}

export interface ScreenMap {
  version: 1;
  screens: Record<string, Screen>;
  transitions: Transition[];
  /**
   * URL のうち、データで変わる区切り（ID の形をしていないもの）。画面マップから機械で見つけて覚え、urlPattern が使う。
   * 誤ってまとめたときは、人がその項目に "off": true を書く（消すと次に保存するときにまた見つける）か、fixed に区切りを足す
   */
  params?: ParamSegment[];
  /**
   * クエリの値で画面が変わるパス（path はパターン）。/legacy/report.cgi?page=menu と ?page=top のように、
   * 1 つのプログラムがクエリで画面を切り替えるアプリ（CGI・Struts の action=…）。クローラーが同じパスの別の値を見つけて覚える
   */
  queryKeys?: QueryKey[];
  /** ログイン画面の場所（未ログインで入口を開いたときに飛ばされた先。src/auth-gate.ts が覚えて、ログイン画面の判定に使う） */
  authGate?: AuthGate;
  /**
   * ログイン後の画面を URL で直接開く（page.goto・再読み込み）と、ログインが切れる・ウィンドウが閉じるアプリ
   * （画面を離れるときにセッションを切る処理がある）。クローラーが気付いて覚え、以後はリンク・ボタンを押してたどる
   */
  leaveGuard?: { at: string; reason: string };
}

/**
 * ログイン画面の場所。URL の形（/login、/auth/…/login.jsp、別ドメインの IdP）では決めず、実際に飛ばされた先を覚える
 */
export interface AuthGate {
  /** ログイン画面のパターン（別ドメインならホスト付き: idp.example.com/login） */
  pattern: string;
  /** ログイン画面の URL（毎回変わる値を外したもの。案内用。この URL を直接開く操作は記録しない） */
  url: string;
  /** ログインを始める入口（ここを開くとログイン画面に移る。seed もここを開くところから記録する） */
  entry: string;
  /** redirect: 入口を開くと飛ばされる / link: 入口のリンクから開く / direct: 入口がログイン画面 */
  via: "redirect" | "link" | "direct";
  /** 入口からログイン画面までに通った URL（毎回変わる値を外したもの） */
  chain?: string[];
  at: string;
}

/**
 * parent（パターン）の直下の区切りを name に置き換える。
 *   :scope: 荷主・テナント・プロジェクトのように、下に同じ画面が並ぶ区切り（/t/acme/items と /t/kitahama/items）
 *   :slug:  一覧の中身から開く詳細画面の、読める名前の区切り（/items/ballpoint-pen-05-black）
 * fixed: 置き換えない区切り（メニューから開く画面など）
 */
export interface QueryKey {
  path: string;
  keys: string[];
  at: string;
}

export interface ParamSegment {
  parent: string;
  name: ":scope" | ":slug";
  fixed?: string[];
  /** 人が止めた（置き換えない。また見つけても足さない） */
  off?: boolean;
}

const file = () => path.join(config.knowledgeDir, "screen-map.json");
/** サムネイルの置き場所（サーバーが /screens/<file> で配る） */
export const thumbsDir = () => path.join(config.knowledgeDir, "screens");

/**
 * ダッシュボードの「画面遷移」に送る形（要素は含めない）。
 * map_snapshot（run の開始時点の画面マップ）と map_update（記録で増えた・変わった分）のイベントに載せる
 */
export interface MapScreenView {
  pattern: string;
  title?: string;
  heading?: string;
  /** サムネイルの URL（ダッシュボードからの相対。撮り直すと変わる） */
  thumb?: string;
  login?: boolean;
  area?: { key: string; label: string };
  /** 利用者ごとに開けたか（日時・URL は除く） */
  access?: Record<string, { state: AccessState; reason?: string; to?: string }>;
}
export interface MapTransitionView {
  from: string;
  to: string;
  label: string;
  nav: boolean;
  source: "explore" | "crawl";
  newTab?: boolean;
}
export interface MapDiff {
  /** 新しく見つかった画面（タイトルが付いた・変わった画面も含む） */
  screens: MapScreenView[];
  /** new: 新しく見つかった遷移 / verified: クローラーが見つけていた遷移を探索で通った / walked: 探索で通った（既に検証済み） */
  transitions: (MapTransitionView & { change: "new" | "verified" | "walked" })[];
}

const viewOf = (t: Transition): MapTransitionView => ({
  from: t.from,
  to: t.to,
  label: t.label ?? labelFromCode(t.via),
  nav: !!t.nav,
  source: t.source ?? "crawl",
  ...(t.via.includes("// 新しいページ") ? { newTab: true } : {}),
});

/** 画面マップ全体（要素なし）。run の開始時に map_snapshot として記録する */
export function mapSnapshot(map: ScreenMap = loadScreenMap()): { screens: MapScreenView[]; transitions: MapTransitionView[] } {
  return {
    screens: [...Object.values(map.screens).map(screenView), ...endpointViews(map, map.transitions)],
    transitions: map.transitions.map(viewOf),
  };
}

/** 画面マップに無い（リンクで見つけただけで開いていない）遷移先の分類。ダッシュボードで業務の区画に入れるため */
function endpointViews(map: ScreenMap, transitions: Transition[], areas: Map<string, ScreenArea> = computeAreas(map)): MapScreenView[] {
  const out = new Map<string, MapScreenView>();
  for (const t of transitions)
    for (const p of [t.from, t.to]) {
      const a = areas.get(p);
      if (!map.screens[p] && a && !out.has(p)) out.set(p, { pattern: p, area: { key: a.key, label: a.label } });
    }
  return [...out.values()];
}

function screenView(sc: Screen): MapScreenView {
  return {
    pattern: sc.pattern,
    ...(sc.title ? { title: sc.title } : {}),
    ...(sc.heading ? { heading: sc.heading } : {}),
    ...(sc.thumb ? { thumb: `screens/${sc.thumb.file}?v=${Date.parse(sc.thumb.at) || 0}` } : {}),
    ...(sc.login ? { login: true } : {}),
    ...(sc.area ? { area: { key: sc.area.key, label: sc.area.label } } : {}),
    ...(sc.access && Object.keys(sc.access).length
      ? {
          access: Object.fromEntries(
            Object.entries(sc.access)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([seed, a]) => [seed, { state: a.state, ...(a.reason ? { reason: a.reason } : {}), ...(a.to ? { to: a.to } : {}) }]),
          ),
        }
      : {}),
  };
}
const viewKey = (sc: Screen) => JSON.stringify(screenView(sc));

/** 変更前の画面（パターン → 表示する内容）を覚えておき、変更後と比べて増えた・タイトル・見出し・サムネイルが変わった画面を返す */
function screenChanges(before: Map<string, string>, map: ScreenMap): MapScreenView[] {
  return Object.values(map.screens)
    .filter((sc) => before.get(sc.pattern) !== viewKey(sc))
    .map(screenView);
}
const screenTitlesOf = (map: ScreenMap) => new Map(Object.values(map.screens).map((sc) => [sc.pattern, viewKey(sc)]));

export function loadScreenMap(): ScreenMap {
  let map: ScreenMap;
  try {
    map = JSON.parse(fs.readFileSync(file(), "utf8")) as ScreenMap;
  } catch {
    return { version: 1, screens: {}, transitions: [] };
  }
  for (const t of map.transitions) fillLegacyTransition(map, t);
  return map;
}

/**
 * source / label / nav を持たない古い遷移を補う。via の操作対象が遷移元の画面で検証済みの要素なら探索で通ったもの、
 * そうでなければクローラーが見つけたものとみなす
 */
function fillLegacyTransition(map: ScreenMap, t: Transition): void {
  if (!t.source) {
    const loc = locatorOfVia(t.via);
    t.source = Object.values(map.screens[t.from]?.elements ?? {}).some((e) => e.verified && e.code === loc) ? "explore" : "crawl";
  }
  t.label ??= labelFromCode(t.via);
  t.nav ??= NAV_IN_CODE.test(t.via);
}

/** "await page.getByRole(...).click();" → "page.getByRole(...)" */
function locatorOfVia(via: string): string {
  return via
    .split(" // ")[0]
    .replace(/^await /, "")
    .replace(/\.\w+\((?:'(?:[^'\\]|\\.)*'|[^()'])*\);?\s*$/, "");
}

const NAV_ROLES = new Set(["navigation", "banner"]);
const NAV_IN_CODE = /getByRole\('(?:navigation|banner)'/;

/** コードの最後の getBy… から操作対象の名前を取り出す（古い記録・ラベルの無い記録用） */
export function labelFromCode(code: string): string {
  const loc = locatorOfVia(code);
  const calls = [...loc.matchAll(/\.(getBy\w+|locator)\('((?:[^'\\]|\\.)*)'(?:,\s*\{([^}]*)\})?\)/g)];
  const last = calls.at(-1);
  if (!last) return loc;
  const name = last[3]?.match(/name: '((?:[^'\\]|\\.)*)'/)?.[1];
  return (name ?? last[2]).replace(/\\(.)/g, "$1");
}

/** 操作対象の名前（role は accessible name、無ければロール名。ほかは値） */
export function labelOf(target: LocatorSpec): string {
  return target.by === "role" ? (target.name ?? target.value) : target.value;
}

function inNav(target: LocatorSpec | undefined): boolean {
  for (let t = target?.within; t; t = t.within) if (t.by === "role" && NAV_ROLES.has(t.value)) return true;
  return false;
}

/**
 * 名前のうち、データで変わる部分: 数字を含む括弧（「承認待ち（11）」「通知（未読 0 件）」「CSV出力（0件）」）・
 * 日付・時刻・金額・件数。ID（EX-1002）やページ番号（ページ2へ）は操作する対象そのものなので含めない
 */
const DATA_PART = new RegExp(
  [
    String.raw`[（(［\[][^（）()［］\[\]]*\d[^（）()［］\[\]]*[）)］\]]`,
    String.raw`\d{4}\s*年\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?`,
    String.raw`\d{4}[-/.]\d{1,2}[-/.]\d{1,2}`,
    String.raw`\d{1,2}:\d{2}(?::\d{2})?`,
    String.raw`[¥￥$]\s*\d[\d,]*(?:\.\d+)?`,
    String.raw`\d[\d,]*\s*(?:円|件)`,
  ].join("|"),
  "g",
);
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
/** 名前からデータで変わる部分を除く（「承認待ち（11）」→「承認待ち」） */
export const stripData = (name: string) => squash(name.replace(DATA_PART, " "));
/** データで変わる部分で区切った残り（2文字以上、長い順）。データで変わる部分が無ければ空 */
export function stableParts(name: string): string[] {
  if (!new RegExp(DATA_PART.source).test(name)) return [];
  return name
    .split(DATA_PART)
    .map(squash)
    .filter((s) => s.length >= 2)
    .sort((a, b) => b.length - a.length);
}

/** 件数などで変わる数字を無視して比べる（"カート 0" と "カート 3"、「承認待ち（11）」と「承認待ち」を同じ遷移とみなす） */
export function normalizeLabel(s: string): string {
  return stripData(s).replace(/\s*\d+(?:[.,]\d+)*\s*/g, " ").replace(/\s+/g, " ").trim() || "（番号）";
}
/**
 * 同じ操作か。番号の違いと、新しいタブの印の書き方の違い（探索は「// 新しいページ page1 で開く」と開いたページの変数名を書き、
 * クローラーは「// 新しいページで開く」と書く）は無視する
 */
const viaKey = (v: string) => v.replace(/ \/\/ 新しいページ(?: [\w, ]+?)? ?で開く$/, " // 新しいページで開く").replace(/\d+/g, "N");
const sameVia = (a: string, b: string) => a === b || viaKey(a) === viaKey(b);

export function saveScreenMap(map: ScreenMap): Map<string, ScreenArea> {
  // 区切りを見つけたら付け直す。付け直した後にさらに見つかることがある（テナントをまとめたら、商品の詳細が 5 件以上並んだ）
  rekey(map);
  for (let i = 0; i < 3 && learnParams(map); i++) rekey(map);
  // 同じ回に、まとめる前の親（/t/acme/items）で見つけたものは、まとめた後の親（/t/:scope/items）の方だけ残す
  // （先に覚えた /t/acme/items の :slug は、後で /t が :scope になったら /t/:scope/items の :slug に書き換える）
  if (map.params) {
    const all = map.params;
    const out: ParamSegment[] = [];
    for (const p of all) {
      const parent = applyParams(p.parent, all.filter((x) => x !== p));
      if (!out.some((x) => x.parent === parent)) out.push(parent === p.parent ? p : { ...p, parent });
    }
    map.params = out;
  }
  if (map.params && !map.params.length) delete map.params;
  const areas = applyAreas(map);
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(scrubDeep(map), null, 2));
  fs.renameSync(tmp, file());
  paramCache = undefined;
  return areas;
}

/**
 * 数字だけ・UUID など・英字の接頭辞＋数字（EX-1016, TR_3002, ORD12345）・英字の接頭辞＋数字の組（SO-2612-00042, IN-2612-0007）の区切りは ID とみなす
 */
export const ID_SEGMENT = [/^\d+$/, /^[0-9a-f-]{16,}$/i, /^[A-Za-z]{1,6}[-_]?\d{3,}$/, /^[A-Za-z]{1,6}(?:[-_]\d{2,}){2,3}$/];

/** /products/12?x=1 → /products/:id、/trips/TR-1101/settle → /trips/:id/settle。覚えた区切り（params）も置き換える */
export function urlPattern(u: string): string {
  let p = u;
  // 対象アプリと別のオリジン（SSO の IdP のポップアップ、決済画面など）はホストを残す（localhost:4176/idp/authorize）。
  // パスだけにすると、アプリの画面と見分けがつかない
  let host = "";
  let search = "";
  try {
    const url = new URL(u, "http://x");
    // ;jsessionid=… のような区切りの中のパラメーター（毎回変わる）は画面の区別に使わない。
    // ハッシュで画面を切り替えるアプリは、ハッシュの道（#/c/general）もパスの続きとして扱う（/#/c/general）
    p = url.pathname.replace(/;[^/]*/g, "") + hashRoute(url.hash, false);
    search = url.search;
    if (/^https?:\/\//i.test(u) && url.origin !== appOrigin()) host = url.host;
  } catch {}
  const pattern =
    p
      .split("/")
      .map((seg) => (ID_SEGMENT.some((re) => re.test(seg)) ? ":id" : seg))
      .join("/") || "/";
  if (host) return host + pattern;
  const learned = learnedParams();
  const base = applyParams(pattern, learned.params);
  return base + screenQuery(base, search, learned.queryKeys);
}

/** 画面を決めるクエリの値（覚えたキーだけ。数字・ID の値は画面の区別にしない）。無ければ空文字 */
function screenQuery(base: string, search: string, keys: QueryKey[]): string {
  const q = keys.find((x) => x.path === base);
  if (!q || !search) return "";
  const sp = new URLSearchParams(search);
  const parts = q.keys.flatMap((k) => {
    const v = sp.get(k);
    return v && screenValue(v) ? [`${k}=${v}`] : [];
  });
  return parts.length ? `?${parts.join("&")}` : "";
}
const screenValue = (v: string) => !/^\d+$/.test(v) && !ID_SEGMENT.some((re) => re.test(v)) && v.length <= 40;
/** 画面を切り替えるクエリのキーによくある名前（q・id・sort・page=2 のような絞り込み・ページ送りは除く） */
const SCREEN_KEY = /^(?:page|action|cmd|command|screen|scr|view|mode|func|function|menu|op|method|event|disp|display|pg|form|tab|p)$/i;

/**
 * 同じパスでクエリの値だけが違う URL から、画面を切り替えるキーを覚える（覚えたら true）。
 * キーの名前がよくある形（page・action・view…）で、値が数字・ID でなく 2 種類以上あるとき。
 * 覚えたら、それまでパスだけで記録していた画面と遷移を、画面の例の URL で付け直す
 */
export function learnQueryKeys(urls: string[]): boolean {
  const byPath = new Map<string, Map<string, Set<string>>>();
  for (const u of urls) {
    let url: URL;
    try {
      url = new URL(u, config.baseURL);
    } catch {
      continue;
    }
    if (url.origin !== appOrigin() || !url.search) continue;
    const base = urlPattern(url.pathname);
    for (const [k, v] of url.searchParams) {
      if (!SCREEN_KEY.test(k) || !v || !screenValue(v)) continue;
      const keys = byPath.get(base) ?? byPath.set(base, new Map()).get(base)!;
      (keys.get(k) ?? keys.set(k, new Set()).get(k)!).add(v);
    }
  }
  const map = loadScreenMap();
  const learned: string[] = [];
  for (const [base, keys] of byPath)
    for (const [k, vals] of keys) {
      if (vals.size < 2) continue;
      const q = (map.queryKeys ??= []).find((x) => x.path === base);
      if (q?.keys.includes(k)) continue;
      if (q) q.keys.push(k);
      else map.queryKeys.push({ path: base, keys: [k], at: new Date().toISOString() });
      learned.push(base);
    }
  if (!learned.length) return false;
  for (const base of new Set(learned)) {
    const sc = map.screens[base];
    if (!sc?.example) continue;
    const to = base + screenQuery(base, new URL(sc.example, config.baseURL).search, map.queryKeys!);
    if (to === base) continue;
    delete map.screens[base];
    if (!map.screens[to]) map.screens[to] = { ...sc, pattern: to };
    for (const t of map.transitions) {
      if (t.from === base) t.from = to;
      if (t.to === base) t.to = to;
    }
  }
  saveScreenMap(map);
  return true;
}

/** 作成・編集など、詳細画面の名前の区切りと並んでいても画面そのものを表す区切り */
const RESERVED_SEGMENT = /^(?:new|create|add|edit|import|export|search|settings|list|all|index|upload|download|print|preview|bulk|batch|help|top|home)$/i;
/** 読める名前の区切り（英数字を - _ . でつないだもの。ballpoint-pen-05-black） */
const SLUG_SEGMENT = /^[a-z0-9]+(?:[-_.][a-z0-9]+)+$/i;

/**
 * プログラムのファイル名の区切り（orderList.jsp、login.do、index.html）。画面そのものを表すので、データで変わる区切りとはみなさない
 * （読める名前の形（英数字を . でつないだもの）に当たるので、除かないと /app/ の下の JSP の画面が全部 /app/:slug にまとまる）
 */
const PAGE_FILE = /\.(?:jspx?|jsf|faces|do|action|html?|xhtml|php\d?|aspx?|ashx|cgi|pl|cfm|seam)$/i;

export function applyParams(pattern: string, params: ParamSegment[]): string {
  if (!params.length || !pattern.startsWith("/")) return pattern;
  // 画面を決めるクエリ（?page=menu）は区切りの置き換えに含めない
  const q = pattern.indexOf("?");
  if (q >= 0) return applyParams(pattern.slice(0, q), params) + pattern.slice(q);
  const segs = pattern.split("/");
  for (let i = 1; i < segs.length; i++) {
    if (!segs[i] || segs[i].startsWith(":")) continue;
    const parent = segs.slice(0, i).join("/") || "/";
    const p = params.find((x) => x.parent === parent && !x.off);
    if (p && !p.fixed?.includes(segs[i]) && !RESERVED_SEGMENT.test(segs[i]) && !PAGE_FILE.test(segs[i])) segs[i] = p.name;
  }
  return segs.join("/") || "/";
}

/** 覚えた区切りの読み込み（urlPattern は何度も呼ばれるので、ファイルが変わったときだけ読み直す） */
let paramCache: { file: string; mtime: number; checked: number; params: ParamSegment[]; queryKeys: QueryKey[] } | undefined;
function learnedParams(): { params: ParamSegment[]; queryKeys: QueryKey[] } {
  const f = file();
  const now = Date.now();
  if (paramCache?.file === f && now - paramCache.checked < 1_000) return paramCache;
  let mtime = -1;
  try {
    mtime = fs.statSync(f).mtimeMs;
  } catch {}
  if (paramCache?.file === f && paramCache.mtime === mtime) {
    paramCache.checked = now;
    return paramCache;
  }
  let params: ParamSegment[] = [];
  let queryKeys: QueryKey[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(f, "utf8")) as ScreenMap;
    if (Array.isArray(raw.params)) params = raw.params.filter((x) => x && typeof x.parent === "string" && (x.name === ":scope" || x.name === ":slug"));
    if (Array.isArray(raw.queryKeys)) queryKeys = raw.queryKeys.filter((x) => x && typeof x.path === "string" && Array.isArray(x.keys));
  } catch {}
  paramCache = { file: f, mtime, checked: now, params, queryKeys };
  return paramCache;
}

/** アプリ内の画面のパターン（画面と遷移の両端） */
function internalPatterns(map: ScreenMap): Set<string> {
  const out = new Set<string>();
  for (const p of Object.keys(map.screens)) if (!isExternalPattern(p)) out.add(p);
  for (const t of map.transitions) for (const p of [t.from, t.to]) if (!isExternalPattern(p)) out.add(p);
  return out;
}

const joinPath = (parent: string, seg: string) => (parent === "/" ? `/${seg}` : `${parent}/${seg}`);
/** 一覧の中身（メニュー以外）から開く、読める名前の詳細画面が同じ画面にこれだけ並んだら :slug とみなす */
const SLUG_MIN = 5;

/**
 * 画面マップから、データで変わる区切りを見つける（見つけたら true）。
 *   :scope: 同じ親の下の区切りどうしで、その下の画面が 2 つ以上同じ（/t/acme/items・/t/acme/orders と /t/kitahama/items・/t/kitahama/orders）
 *   :slug:  同じ画面のメニュー以外のリンクから開く、読める名前の区切りが SLUG_MIN 個以上（商品一覧から開く /items/<商品の名前>）
 * メニュー（共通ナビ）から開く画面は、名前の形が同じでも別の画面なので置き換えない
 */
function learnParams(map: ScreenMap): boolean {
  const params = (map.params ??= []);
  const known = new Set(params.map((p) => p.parent));
  // 親 → 直下の区切り → その下の残りのパス
  const tree = new Map<string, Map<string, Set<string>>>();
  for (const p of internalPatterns(map)) {
    const segs = p.split("?")[0].split("/").filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      if (segs[i].startsWith(":")) continue;
      const parent = "/" + segs.slice(0, i).join("/");
      const kids = tree.get(parent) ?? tree.set(parent, new Map()).get(parent)!;
      const rests = kids.get(segs[i]) ?? kids.set(segs[i], new Set()).get(segs[i])!;
      rests.add(segs.slice(i + 1).join("/"));
    }
  }
  let changed = false;
  for (const [parent, kids] of tree) {
    if (known.has(parent) || kids.size < 2) continue;
    // :scope: 下に共通する画面の、最初の区切りが 2 種類以上の名前（new・edit・:id だけが共通なのは、
    // 経費と出張のように別の業務が同じ作りをしているだけ）。その区切り自体がメニューの行き先なら業務の画面なので除く
    const navTarget = new Set(map.transitions.filter((t) => t.nav).map((t) => t.to));
    const sub = [...kids].filter(([k]) => !navTarget.has(joinPath(parent, k)) && !PAGE_FILE.test(k)).map(([k, r]) => [k, new Set([...r].filter(Boolean))] as const);
    const sharedNames = (a: Set<string>, b: Set<string>) =>
      new Set([...a].filter((x) => b.has(x)).map((x) => x.split("/")[0]).filter((h) => !h.startsWith(":") && !RESERVED_SEGMENT.test(h))).size;
    const scoped = sub.filter(([k, r]) => sub.some(([k2, r2]) => k2 !== k && sharedNames(r, r2) >= 2)).map(([k]) => k);
    if (scoped.length >= 2) {
      params.push({ parent, name: ":scope", ...fixedOf(kids, scoped) });
      changed = true;
      continue;
    }
    // :slug（遷移元の画面ごとに数える）
    const slugs = new Map<string, Set<string>>();
    const navTo = new Set<string>();
    for (const t of map.transitions) {
      for (const [k] of kids) {
        if (t.to !== joinPath(parent, k)) continue;
        if (t.nav) navTo.add(k);
        else if (SLUG_SEGMENT.test(k) && !RESERVED_SEGMENT.test(k) && !PAGE_FILE.test(k)) (slugs.get(t.from) ?? slugs.set(t.from, new Set()).get(t.from)!).add(k);
      }
    }
    const best = [...slugs.values()].map((ks) => [...ks].filter((k) => !navTo.has(k))).sort((a, b) => b.length - a.length)[0] ?? [];
    if (best.length >= SLUG_MIN) {
      const all = [...kids.keys()].filter((k) => SLUG_SEGMENT.test(k) && !RESERVED_SEGMENT.test(k) && !PAGE_FILE.test(k) && !navTo.has(k));
      params.push({ parent, name: ":slug", ...fixedOf(kids, all) });
      changed = true;
    }
  }
  return changed;
}
const fixedOf = (kids: Map<string, unknown>, params: string[]) => {
  const fixed = [...kids.keys()].filter((k) => !params.includes(k)).sort();
  return fixed.length ? { fixed } : {};
};

/** 覚えた区切りで、画面と遷移のパターンを付け直す（同じパターンになった画面・遷移はまとめる） */
function rekey(map: ScreenMap): void {
  const params = map.params ?? [];
  if (!params.length) return;
  const re = (p: string) => (isExternalPattern(p) ? p : applyParams(p, params));
  const screens: Record<string, Screen> = {};
  for (const sc of Object.values(map.screens)) {
    const p = re(sc.pattern);
    const cur = screens[p];
    if (!cur) screens[p] = { ...sc, pattern: p };
    else mergeScreen(cur, sc);
  }
  map.screens = screens;
  const out: Transition[] = [];
  for (const t of map.transitions) {
    const from = re(t.from);
    const to = re(t.to);
    if (from === to) continue;
    const dup = out.find((x) => x.from === from && x.to === to && (sameVia(x.via, t.via) || normalizeLabel(x.label ?? "") === normalizeLabel(t.label ?? "") && x.source === "crawl" && t.source === "crawl"));
    if (!dup) {
      // 同じオブジェクトのまま付け直す（記録の差分を返す側が、遷移のオブジェクトで見分けている）
      t.from = from;
      t.to = to;
      out.push(t);
      continue;
    }
    if (t.source === "explore") dup.source = "explore";
    dup.nav ||= t.nav;
    const scenarios = [...(dup.scenarios ?? []), ...(t.scenarios ?? []).filter((s) => !dup.scenarios?.includes(s))];
    if (scenarios.length) dup.scenarios = scenarios.slice(0, 5);
  }
  // 一覧の中の詳細画面へのリンク（商品ごと）は、まとめると同じ行き先のリンクが何十本も並ぶ。クローラーが見つけただけのものは 3 本まで残す
  const crawlCount = new Map<string, number>();
  map.transitions = out.filter((t) => {
    if (t.source === "explore") return true;
    const k = `${t.from}\t${t.to}`;
    const n = (crawlCount.get(k) ?? 0) + 1;
    crawlCount.set(k, n);
    return n <= 3 || !t.to.split("/").some((s) => s === ":slug" || s === ":id");
  });
}

function mergeScreen(into: Screen, from: Screen): void {
  into.title ||= from.title;
  into.heading ||= from.heading;
  into.example ||= from.example;
  if (from.login) into.login = true;
  if (from.thumb && (!into.thumb || from.thumb.score > into.thumb.score)) into.thumb = from.thumb;
  for (const g of from.gaps ?? []) if (!into.gaps?.some((x) => x.kind === g.kind && x.seed === g.seed)) (into.gaps ??= []).push(g);
  for (const [seed, a] of Object.entries(from.access ?? {})) {
    const cur = into.access?.[seed];
    if (!cur || (cur.state !== "ok" && a.state === "ok")) (into.access ??= {})[seed] = a;
  }
  for (const [k, e] of Object.entries(from.elements)) {
    const cur = into.elements[k];
    if (!cur) into.elements[k] = e;
    else {
      cur.verified ||= e.verified;
      for (const u of e.uses) pushUnique(cur.uses, u, 6);
      for (const i of e.intents) pushUnique(cur.intents, i, 3);
      if (e.lastSeen > cur.lastSeen) cur.lastSeen = e.lastSeen;
    }
  }
  if (from.lastSeen > into.lastSeen) into.lastSeen = from.lastSeen;
}

function appOrigin(): string {
  try {
    return new URL(config.baseURL).origin;
  } catch {
    return "";
  }
}

/** 別オリジンの画面のパターン（urlPattern がホストを残したもの） */
export const isExternalPattern = (pattern: string) => !pattern.startsWith("/");

/** 画面として扱う URL（アプリ内のパス、または別オリジンの http(s)。about:blank などは除く） */
export const isScreenUrl = (u: string | undefined): u is string => !!u && (u.startsWith("/") || /^https?:\/\//i.test(u));

const today = () => new Date().toISOString().slice(0, 10);

function screen(map: ScreenMap, pattern: string): Screen {
  return (map.screens[pattern] ??= { pattern, elements: {}, lastSeen: today() });
}

function pushUnique(arr: string[], v: string | undefined, max: number): void {
  if (!v || arr.includes(v)) return;
  arr.push(v);
  if (arr.length > max) arr.shift();
}

/**
 * 探索で記録された（成功した）操作・検証を画面マップに反映する
 * @param scenario 遷移を通ったシナリオ（<SID>@<RUN>）
 * @param shotsRoot 記録のスクリーンショット（RecordedStep.screenshot）の基準のフォルダー（run のフォルダー）。
 *   渡すと、サムネイルの無い画面に、その画面に着いたときのスクリーンショットを付ける
 */
export function recordSteps(steps: RecordedStep[], titles: Map<string, string> = new Map(), scenario?: string, shotsRoot?: string): MapDiff {
  const map = loadScreenMap();
  const before = screenTitlesOf(map);
  const changed = new Map<Transition, MapDiff["transitions"][number]["change"]>();
  // 画面（URL）→ その画面に最初に着いたときのスクリーンショット（入力する前の、開いたままの状態）
  const arrivals = new Map<string, string>();
  for (const st of steps) if (shotsRoot && st.screenshot && isScreenUrl(st.url) && !arrivals.has(st.url)) arrivals.set(st.url, path.join(shotsRoot, st.screenshot));
  for (const [url, title] of titles) if (title) screen(map, urlPattern(url)).title = title;
  // ページ（page / page1 …）ごとの、画面が変わらなかった直前のクリック・ホバー（メニューを開く操作の候補）
  const openers = new Map<string, { at: string; line: string }>();
  for (const st of steps) {
    const input = st.call?.input ?? {};
    const target = input.target as LocatorSpec | undefined;
    const pv = st.page ?? "page";
    // about:blank（開始直後の goto）は画面として扱わない。別オリジンのページ（IdP のポップアップなど）は、
    // その画面の操作として記録する（操作後の画面に付けると、閉じたポップアップの要素が元のページの画面に入ってしまう）
    const fromPage = isScreenUrl(st.from) ? st.from : undefined;
    // goto とタブの切り替え（page）は要素を持たない
    if (st.kind === "goto" || st.kind === "page" || st.kind === "bridge" || !fromPage) {
      if (isScreenUrl(st.url)) screen(map, urlPattern(st.url)).lastSeen = today();
      if (st.kind === "goto") openers.delete(pv);
      if (st.kind === "goto" || st.kind === "page" || st.kind === "bridge") continue;
    }
    const at = urlPattern(fromPage ?? st.url);
    const sc = screen(map, at);
    sc.lastSeen = today();
    if (target) {
      const code = toCode(target);
      const el = (sc.elements[code] ??= { code, target, uses: [], intents: [], verified: true, lastSeen: today() });
      el.verified = true;
      el.lastSeen = today();
      el.target = target;
      pushUnique(el.uses, st.call?.name === "check" ? `check:${input.kind}` : String(input.action ?? st.call?.name), 6);
      pushUnique(el.intents, st.intent, 3);
    }
    const to = urlPattern(st.url);
    if (st.kind === "action" && to === at) {
      // 画面が変わらなかった操作: クリック・ホバーなら次の操作のための「開く操作」の候補にする。入力などは候補を捨てる
      const action = String(input.action ?? "");
      if (target && (action === "click" || action === "hover")) openers.set(pv, { at, line: actionLine(st) });
      else openers.delete(pv);
    }
    if (fromPage && st.kind !== "assert" && to !== at) {
      screen(map, to);
      let via = transitionVia(st);
      // メニュー・リストボックス・ダイアログの中の要素は、開く操作をしないと現れない。
      // 直前にこの画面で開く操作をしていれば、遷移の操作に含める（クローラーの記録と同じ「開く → 押す」の形）
      const opener = openers.get(pv);
      if (opener && opener.at === at && inPopup(target)) {
        const bare = via;
        via = `${opener.line} ${via}`;
        foldBare(map, at, to, bare, via);
      }
      openers.delete(pv);
      let tr = map.transitions.find((t) => t.from === at && t.to === to && sameVia(t.via, via));
      if (!tr) {
        map.transitions.push((tr = { from: at, to, via, label: target ? labelOf(target) : labelFromCode(via), nav: inNav(target), source: "explore" }));
        changed.set(tr, "new");
      } else if (!changed.has(tr)) changed.set(tr, tr.source === "explore" ? "walked" : "verified");
      // クローラーが先に見つけていた遷移も、探索で通ったら explore にする
      tr.source = "explore";
      if (scenario) tr.scenarios = [scenario, ...(tr.scenarios ?? []).filter((x) => x !== scenario)].slice(0, 5);
    }
  }
  // サムネイルの無い画面（クローラーが開いていない・開けない画面）に、探索のスクリーンショットを付ける
  for (const [url, file] of arrivals) {
    const sc = map.screens[urlPattern(url)];
    if (!sc || (sc.thumb && fs.existsSync(path.join(thumbsDir(), sc.thumb.file)))) continue;
    try {
      keepThumb(sc, fs.readFileSync(file), { score: 0 });
    } catch {
      // スクリーンショットが無い（撮れなかった・消した）なら付けない
    }
  }
  const areas = saveScreenMap(map);
  // 付け直し（rekey）で遷移のオブジェクトが入れ替わることがあるので、残っているものだけ返す
  const kept = [...changed].filter(([t]) => map.transitions.includes(t));
  return {
    screens: [...screenChanges(before, map), ...endpointViews(map, kept.map(([t]) => t), areas)],
    transitions: kept.map(([t, change]) => ({ ...viewOf(t), change })),
  };
}

/**
 * 開く操作なしで記録した遷移（「承認待ち」を押すだけ。メニューを開く操作を含めるようにする前の探索の記録）を、
 * 開く操作を含む遷移（「ワークフロー」を押す → 「承認待ち」を押す）にまとめる。
 * 開く操作を含む遷移がまだ無ければ書き換え、既にあれば（クローラーが見つけていたなど）通ったシナリオを移して消す
 */
function foldBare(map: ScreenMap, from: string, to: string, bare: string, full: string): void {
  if (sameVia(bare, full)) return;
  const old = map.transitions.find((t) => t.from === from && t.to === to && sameVia(t.via, bare));
  if (!old) return;
  const keep = map.transitions.find((t) => t !== old && t.from === from && t.to === to && sameVia(t.via, full));
  if (!keep) {
    old.via = full;
    return;
  }
  if (old.source === "explore") keep.source = "explore";
  const scenarios = [...(keep.scenarios ?? []), ...(old.scenarios ?? []).filter((s) => !keep.scenarios?.includes(s))];
  if (scenarios.length) keep.scenarios = scenarios.slice(0, 5);
  map.transitions.splice(map.transitions.indexOf(old), 1);
}

/** 記録したコードのうち、操作そのものの行（新しいタブ・ダイアログ・ウィンドウが閉じるのを待つ行を除く） */
function actionLine(st: RecordedStep): string {
  const lines = st.code.split("\n");
  return lines.find((l) => /^await /.test(l) && !/^await \w+Closed;$/.test(l)) ?? lines[0];
}

/** 開く操作をしないと現れない要素（メニューの項目・選択肢、またはメニュー・リストボックス・ダイアログの中の要素） */
const POPUP_ROLES = new Set(["menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem"]);
const POPUP_CONTAINERS = new Set(["menu", "menubar", "listbox", "tree", "dialog", "alertdialog"]);
function inPopup(t: LocatorSpec | undefined): boolean {
  if (!t) return false;
  if (t.by === "role" && POPUP_ROLES.has(t.value)) return true;
  for (let w = t.within; w; w = w.within) if (w.by === "role" && POPUP_CONTAINERS.has(w.value)) return true;
  return false;
}

/**
 * 遷移の手段（1行）。新しいタブ・ダイアログを伴う操作のコードは複数行なので、操作そのものの行だけを取り出し、
 * 新しいタブで開いた遷移には印を付ける
 */
function transitionVia(st: RecordedStep): string {
  const lines = st.code.split("\n");
  const action = actionLine(st);
  if (st.opens?.length) return `${action} // 新しいページ ${st.opens.join(", ")} で開く`;
  // 操作したページ（ポップアップ）が閉じ、開いた元のページに戻った（SSO でアカウントを選ぶと IdP のウィンドウが閉じるなど）
  if (lines.some((l) => /^await \w+Closed;$/.test(l))) return `${action} // ページが閉じて元のページに戻る`;
  return action;
}

/** 見出しから、表示中のデータで変わる部分（"出張申請の修正（TR-1101）" の "（TR-1101）" など）を除く */
export function cleanHeading(h: string): string {
  const id = String.raw`#?(?:[A-Za-z]{1,6}[-_]?\d{3,}|\d{3,}|[0-9a-f-]{16,})`;
  return h
    .replace(/\s+/g, " ")
    .replace(new RegExp(String.raw`\s*[（(［\[]\s*${id}\s*[)）］\]]`, "gi"), "")
    // 括弧なしは "申請 EX-1016"・"注文 #123" のように ID と分かる形だけ（"Top 100" などは残す）
    .replace(/(?:\s+|\s*[:：]\s*)(?:#\d+|[A-Za-z]{1,6}[-_]\d{3,})$/, "")
    .trim()
    .slice(0, 80);
}

/** パターン → サムネイルのファイル名（"/trips/:id/edit" → "trips-id-edit-1a2b3c.jpg"。記号・日本語は落とすので短いハッシュで区別する） */
export function thumbName(pattern: string): string {
  const slug =
    pattern
      .replace(/:/g, "")
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || (pattern === "/" ? "root" : "screen");
  return `${slug}-${createHash("sha1").update(pattern).digest("hex").slice(0, 6)}.jpg`;
}

/**
 * サムネイルを残すか決めて書く。無い・ファイルが消えた・要素が多く見えた（権限のある利用者で撮れた）・
 * 同じ利用者で前の crawl に撮った（画面が変わっているかもしれない）なら撮り直す
 */
function keepThumb(sc: Screen, shot: Buffer, o: { score: number; seed?: string; since?: string }): boolean {
  const cur = sc.thumb;
  const replace =
    !cur ||
    !fs.existsSync(path.join(thumbsDir(), cur.file)) ||
    o.score > cur.score ||
    (!!o.since && cur.at < o.since && (cur.seed ?? "") === (o.seed ?? ""));
  if (!replace) return false;
  const name = thumbName(sc.pattern);
  const dest = path.join(thumbsDir(), name);
  fs.mkdirSync(thumbsDir(), { recursive: true });
  // 同じ画像なら書かない（knowledge をコミットしている場合に差分を出さない）
  const same = cur?.file === name && fs.existsSync(dest) && fs.readFileSync(dest).equals(shot);
  if (!same) {
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, shot);
    fs.renameSync(tmp, dest);
  }
  sc.thumb = { file: name, at: same ? cur!.at : new Date().toISOString(), score: o.score, ...(o.seed ? { seed: o.seed } : {}) };
  return true;
}

export interface CrawlRecord {
  url: string;
  title: string;
  /** ログイン画面（パスワード欄がある） */
  login?: boolean;
  /** この利用者で開けたか（記録先は recordCrawl の seed） */
  access?: Omit<ScreenAccess, "at" | "url">;
  /** 画面の見出し（cleanHeading 前でよい） */
  heading?: string;
  /** 画面のスクリーンショット（JPEG）。残すかどうかは recordCrawl が決める */
  shot?: Buffer;
  /** full: データで変わる部分を除いて名前を短くした要素の、元の名前 / nav: 共通ナビの中の要素 */
  /** hint: 使い方の注意（カーソルを合わせると出る、など。begin の画面マップに出る） */
  elements: { target: LocatorSpec; repeat: number; full?: string; nav?: boolean; hint?: string }[];
  /** 機械で読めなかった所。渡したときは、この利用者の前の記録を置き換える（空なら消す） */
  gaps?: { kind: GapKind; note: string }[];
  /** 中身がこの画面（パターン）と同じ（crawl の結果の表示用） */
  sameAs?: string;
  /** label: 遷移図に出す名前（操作する要素の無い遷移。iframe の中に表示する画面など） */
  links: { code: string; to: string; target?: LocatorSpec; nav?: boolean; label?: string }[];
}

/**
 * 前の crawl で記録した old が、今回の cur と同じ要素か（ロケーターの書き方だけが変わった）:
 * 部分一致を完全一致（exact）にした、データで変わる部分を名前から除いた、親（within）の名前を短くした
 */
function sameElement(old: LocatorSpec, cur: LocatorSpec, full?: string): boolean {
  if (old.by !== cur.by || old.value !== cur.value || old.nth !== cur.nth || JSON.stringify(old.frame ?? null) !== JSON.stringify(cur.frame ?? null)) return false;
  const name = (n?: string) => stripData(n ?? "");
  if (old.name !== cur.name && name(old.name) !== name(full ?? cur.name)) return false;
  if (!cur.within) return true;
  // 前は名前（データで変わる部分の入った名前）で1つに決まっていたが、短くしたら同じ名前が複数になり親で絞り込むようになった
  if (!old.within) return old.name !== cur.name;
  return old.within.value === cur.within.value && (old.within.name ?? "").includes(cur.within.name ?? "");
}

/**
 * クローラーが見つけた画面と要素（未検証）を反映する。検証済みの情報は上書きしない。
 * seed: 撮った利用者 / since: この crawl を始めた日時（それより前に同じ利用者で撮ったサムネイルは撮り直す）
 */
export function recordCrawl(pages: CrawlRecord[], o: { seed?: string; since?: string } = {}): MapDiff {
  const map = loadScreenMap();
  const before = screenTitlesOf(map);
  const added: Transition[] = [];
  for (const pg of pages) {
    const at = urlPattern(pg.url);
    const sc = screen(map, at);
    sc.title ||= pg.title;
    sc.lastSeen = today();
    sc.example = pg.url;
    if (pg.login) sc.login = true;
    else delete sc.login;
    if (pg.access) (sc.access ??= {})[o.seed ?? NO_SEED] = { ...pg.access, url: pg.url, at: new Date().toISOString() };
    const heading = pg.heading ? cleanHeading(pg.heading) : "";
    // 見出しはサムネイルと同じ利用者の見え方にそろえる（サムネイルが無ければ、まだ無いときだけ入れる）
    const kept = pg.shot ? keepThumb(sc, pg.shot, { score: pg.elements.length, seed: o.seed, since: o.since }) : false;
    if (heading && (kept || !sc.heading)) sc.heading = heading;
    if (pg.gaps) {
      const seed = o.seed ?? NO_SEED;
      const at = new Date().toISOString();
      sc.gaps = [...(sc.gaps ?? []).filter((g) => (g.seed ?? NO_SEED) !== seed), ...pg.gaps.map((g) => ({ ...g, seed, at }))];
      if (!sc.gaps.length) delete sc.gaps;
    }
    const current = new Set(pg.elements.map((e) => toCode(e.target)));
    for (const e of pg.elements) {
      const code = toCode(e.target);
      const el = (sc.elements[code] ??= { code, target: e.target, uses: [], intents: [], verified: false, lastSeen: today() });
      el.lastSeen = today();
      if (e.repeat > 1) el.repeat = e.repeat;
      if (e.hint && !el.intents.includes(e.hint)) el.intents.unshift(e.hint);
      // 前の crawl で記録した、同じ要素の古い書き方（あいまいな部分一致・件数入りの名前・行の全文で絞り込んだもの）の未検証の要素を消す
      for (const [k, old] of Object.entries(sc.elements))
        if (!current.has(k) && !old.verified && sameElement(old.target, e.target, e.full)) delete sc.elements[k];
    }
    const updated = new Set<Transition>();
    for (const l of pg.links) {
      const to = urlPattern(l.to);
      if (to === at) continue;
      const label = l.label ?? (l.target ? labelOf(l.target) : labelFromCode(l.code));
      // メニューを開いてから押すリンク: 探索が開く操作なしで記録していた同じ遷移を、開く操作を含む形にまとめる
      const bare = l.target ? `await ${toCode(l.target)}.click();` : "";
      if (bare && l.code !== bare && l.code.endsWith(` ${bare}`)) foldBare(map, at, to, bare, l.code);
      const same = map.transitions.filter((t) => t.from === at && t.to === to);
      if (!same.length) {
        const tr: Transition = { from: at, to, via: l.code, label, nav: l.nav ?? (l.target ? inNav(l.target) : NAV_IN_CODE.test(l.code)), source: "crawl" };
        map.transitions.push(tr);
        added.push(tr);
        continue;
      }
      // クローラーが記録した遷移（探索で通ったものは除く）は、同じ操作対象なら最新の crawl のコードにする
      // （前の crawl のあいまいなロケーターを exact に直した、データで変わる名前を短くしたときなど）。
      // 同じ画面に同じ行き先の似たリンク（EX-1001 と EX-1002）が並ぶので、1回の crawl では最初の1件だけで置き換える
      const old = same.find(
        (t) => t.source === "crawl" && !updated.has(t) && normalizeLabel(t.label ?? labelFromCode(t.via)) === normalizeLabel(label),
      );
      if (old) {
        updated.add(old);
        // 直した操作が、探索で記録した遷移と同じになった（新しいタブで開くリンクに印を付けたなど）: 重複なので探索の方にまとめる
        const dup = same.find((t) => t !== old && sameVia(t.via, l.code));
        if (dup) {
          dup.nav ||= old.nav;
          map.transitions.splice(map.transitions.indexOf(old), 1);
        } else {
          old.via = l.code;
          old.label = label;
        }
      }
    }
  }
  const areas = saveScreenMap(map);
  const kept = added.filter((t) => map.transitions.includes(t));
  return { screens: [...screenChanges(before, map), ...endpointViews(map, kept, areas)], transitions: kept.map((t) => ({ ...viewOf(t), change: "new" as const })) };
}

/**
 * 利用者（seed）ごとに開けたかを記録する（crawl がほかの利用者の見つけた画面を開き直して確かめた結果）。
 * 画面マップに無い画面には記録しない
 */
export function recordAccess(items: { pattern: string; seed?: string; access: Omit<ScreenAccess, "at"> }[]): MapDiff {
  const map = loadScreenMap();
  const before = screenTitlesOf(map);
  for (const it of items) {
    // 開くと別の画面に移る画面（未ログインの / など）は、それまで画面マップに無いことがある。移ったことを残すために足す
    const sc = screen(map, it.pattern);
    (sc.access ??= {})[it.seed ?? NO_SEED] = { ...it.access, at: new Date().toISOString() };
  }
  saveScreenMap(map);
  return { screens: screenChanges(before, map), transitions: [] };
}

// ---- 業務の分類 ----

/** knowledge/areas.json: 分類を人が決める（{ "areas": [{ "label": "経費申請", "paths": ["/expenses", "/print"] }] }。paths は前方一致） */
export interface AreasConfig {
  areas: { label: string; paths: string[] }[];
}
const areasFile = () => path.join(config.knowledgeDir, "areas.json");
function loadAreasConfig(): AreasConfig["areas"] {
  try {
    const cfg = JSON.parse(fs.readFileSync(areasFile(), "utf8")) as AreasConfig;
    return Array.isArray(cfg.areas) ? cfg.areas.filter((a) => a && typeof a.label === "string" && Array.isArray(a.paths)) : [];
  } catch {
    return [];
  }
}
const underPath = (pattern: string, p: string) => {
  const base = p.length > 1 ? p.replace(/\/+$/, "") : p;
  return pattern === base || pattern.startsWith(base === "/" ? "/" : base + "/");
};
const LOGIN_PATH = /^\/(?:login|log-in|signin|sign-in|sign_in|logon|auth)(?:\/|$)/i;
/** 画面へのリンクの名前から、操作を表す語を除いて業務の名前にする（"購買稟議の起案" → "購買稟議"、"領収書を表示" → "領収書"） */
const ACTION_SUFFIX = /(?:の|を)?(?:新規作成|新規登録|起案|作成|登録|一覧|表示|設定|確認|検索|詳細|編集|入力|開く)(?:する)?$/;
const areaName = (label: string) => {
  const s = label.replace(ACTION_SUFFIX, "").trim();
  return s.length >= 2 ? s : label;
};
/** 分類の名前に使わない、どの画面にもありそうなリンクの名前 */
const GENERIC_LABEL = /^(?:詳細|詳しく|開く|もっと見る|一覧|一覧へ|戻る|次へ|前へ|閉じる|キャンセル|ホーム|トップ|メニュー|（番号）|top|home|menu|more|back|next|prev|previous|close|open|details?|view)$/i;

/**
 * 画面を業務ごとに分ける（LLM なし）。
 *   1. knowledge/areas.json に当てはまる画面はその分類
 *   2. ログイン画面とトップ（/）は「入口」
 *   3. 残りは URL の区切り（/expenses/...）ごとにまとめる。どの画面にも共通する先頭（/t/:scope/ のような荷主・テナントの部分）は飛ばす。
 *      名前は、その中でいちばん上の画面へのリンクの名前（共通ナビを優先）→ その画面の見出し → 区切りそのもの、の順で決める
 * 開いていない画面（リンクで見つけただけの遷移先）も分類する。画面マップの画面には area として書き、全体を返す
 */
export function applyAreas(map: ScreenMap): Map<string, ScreenArea> {
  const areas = computeAreas(map);
  for (const sc of Object.values(map.screens)) {
    const a = areas.get(sc.pattern);
    if (a) sc.area = a;
    else delete sc.area;
  }
  return areas;
}

function computeAreas(map: ScreenMap): Map<string, ScreenArea> {
  const cfg = loadAreasConfig();
  const out = new Map<string, ScreenArea>();
  const patterns = new Set([...Object.keys(map.screens), ...map.transitions.flatMap((t) => [t.from, t.to])]);
  const rest: string[] = [];
  for (const p of patterns) {
    const c = cfg
      .flatMap((a) => a.paths.filter((x) => underPath(p, x)).map((x) => ({ a, len: x.length })))
      .sort((x, y) => y.len - x.len)[0];
    if (c) out.set(p, { key: `config:${c.a.label}`, label: c.a.label, by: "config" });
    // 別オリジンの画面は、アプリの業務とは分けてホストごとにまとめる
    else if (isExternalPattern(p)) {
      const host = p.split("/")[0];
      out.set(p, { key: `origin:${host}`, label: `別オリジン（${host}）`, by: "origin" });
    } else if (map.screens[p]?.login || p === map.authGate?.pattern || p === "/" || LOGIN_PATH.test(p)) out.set(p, { key: "entry", label: "入口", by: "entry" });
    else rest.push(p);
  }
  // どの画面にも共通する先頭の区切り（2 画面以上がその先に続くときだけ）
  const segsOf = (p: string) => p.split("/").filter(Boolean);
  let common = rest.length ? segsOf(rest[0]) : [];
  for (const p of rest) {
    const s = segsOf(p);
    let i = 0;
    while (i < common.length && i < s.length && common[i] === s[i]) i++;
    common = common.slice(0, i);
  }
  while (common.length && rest.filter((p) => segsOf(p).length > common.length).length < 2) common = common.slice(0, -1);
  const groups = new Map<string, string[]>();
  for (const p of rest) {
    const s = segsOf(p);
    // 共通の先頭の次の、パラメーターでない区切り
    let i = Math.min(common.length, Math.max(0, s.length - 1));
    while (i < s.length - 1 && s[i].startsWith(":")) i++;
    const root = "/" + s.slice(0, i + 1).join("/");
    groups.set(root, [...(groups.get(root) ?? []), p]);
  }
  for (const [rootPath, list] of groups) {
    const key = `path:${rootPath}`;
    const seg = rootPath.split("/").pop() || rootPath;
    // いちばん上の画面: /expenses があればそれ。無ければ :id を含まない短いもの（ただし、同じ深さに別の画面が並ぶとき
    // （/admin/users・/admin/roles）は、どれか 1 つのリンクの名前を業務の名前にしない）
    const depth = (p: string) => segsOf(p).length;
    const sorted = [...list].sort((a, b) => Number(a.split("/").pop()!.startsWith(":")) - Number(b.split("/").pop()!.startsWith(":")) || depth(a) - depth(b) || a.length - b.length);
    const exact = list.includes(rootPath);
    const top = exact ? rootPath : sorted[0];
    const siblings = list.filter((p) => depth(p) === depth(top) && !p.split("/").pop()!.startsWith(":")).length;
    const useTop = exact || siblings <= 1;
    // いちばん上の画面へのリンクの名前。いちばん上が決まらないとき（/help/expense・/help/approval）は、
    // 2 つ以上の画面に同じ名前で入るリンク（どちらも「マニュアル」）だけを使う
    const votes = new Map<string, number>();
    const reach = new Map<string, Set<string>>();
    for (const t of map.transitions) {
      if (!(useTop ? t.to === top : list.includes(t.to)) || list.includes(t.from)) continue;
      const l = normalizeLabel(t.label ?? labelFromCode(t.via));
      if (!l || l.length > 16 || GENERIC_LABEL.test(l)) continue;
      votes.set(l, (votes.get(l) ?? 0) + (t.nav ? 3 : 1));
      reach.set(l, (reach.get(l) ?? new Set()).add(t.to));
    }
    if (!useTop) for (const l of [...votes.keys()]) if ((reach.get(l)?.size ?? 0) < 2) votes.delete(l);
    const link = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
    const heading = useTop ? map.screens[top]?.heading : undefined;
    const area: ScreenArea = link
      ? { key, label: areaName(link), by: "link" }
      : heading && heading.length <= 20
        ? { key, label: areaName(heading), by: "heading" }
        : { key, label: seg, by: "path" };
    for (const p of list) out.set(p, area);
  }
  return out;
}

/** 文字 bigram の重なりで、シナリオに関係しそうな画面から順に並べる */
function bigrams(s: string): Set<string> {
  const t = s.replace(/\s+/g, "");
  const out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

/** 利用者ごとに開けるか（全員が開けるなら書かない）。探索担当が使う seed を選べるように */
function accessLine(sc: Screen): string {
  const a = Object.entries(sc.access ?? {});
  if (!a.length || a.every(([, x]) => x.state === "ok")) return "";
  const name = (s: string) => (s === NO_SEED ? "ログインなし" : s);
  const by = (states: AccessState[]) => a.filter(([, x]) => states.includes(x.state));
  const open = by(["ok", "limited"]).map(([s, x]) => (x.state === "limited" ? `${name(s)}（制限: ${x.reason ?? ""}）` : name(s)));
  const shut = by(["denied", "notfound", "redirect", "error"]).map(([s, x]) => `${name(s)}（${x.reason ?? x.state}）`);
  return `# 開ける: ${open.join(", ") || "なし"} / 開けない: ${shut.join(", ") || "なし"}`;
}

/** begin / API モードに載せる画面マップ（関連の強い画面から、上限文字数まで） */
export function renderScreenMap(scenarioText: string, max = 3500): string {
  const map = loadScreenMap();
  const screens = Object.values(map.screens);
  if (!screens.length) return "";
  const want = bigrams(scenarioText);
  const score = (sc: Screen) => {
    const text = [sc.title ?? "", sc.pattern, ...Object.values(sc.elements).flatMap((e) => [e.code, ...e.intents])].join(" ");
    let n = 0;
    for (const b of bigrams(text)) if (want.has(b)) n++;
    return n;
  };
  const ranked = screens.map((sc) => ({ sc, s: score(sc) })).sort((a, b) => b.s - a.s);
  const out: string[] = [];
  let size = 0;
  // 要素は、シナリオに関係の深いもの（ひらがな・記号だけの 2 文字は数えない）から。同じなら検証済みを先に
  const keyWant = new Set([...want].filter((x) => /[\p{sc=Han}\p{sc=Katakana}ーA-Za-z0-9]/u.test(x)));
  const relevance = (e: Screen["elements"][string]) => {
    let n = 0;
    for (const x of bigrams([labelFromCode(e.code) ?? "", ...e.intents].join(" "))) if (keyWant.has(x)) n++;
    return n;
  };
  for (const { sc } of ranked) {
    const els = Object.values(sc.elements)
      .map((e) => ({ e, r: relevance(e) }))
      .sort((a, b) => b.r - a.r || Number(b.e.verified) - Number(a.e.verified))
      .slice(0, 10)
      .map((x) => x.e);
    const lines = [`### ${sc.pattern}${sc.heading ? ` — ${sc.heading}` : sc.title ? ` — ${sc.title}` : ""}`];
    const access = accessLine(sc);
    if (access) lines.push(access);
    // 穴は利用者が違っても同じことが多いので、種類ごとに 1 行
    for (const g of [...new Map((sc.gaps ?? []).map((x) => [x.kind, x])).values()]) lines.push(`# 機械で読めない所: ${g.note}`);
    for (const e of els) {
      const how = e.verified ? `✓ ${e.uses.join("/")}` : "・";
      const note = [e.intents[0], e.repeat ? `${e.repeat}件あり within で絞る` : ""].filter(Boolean).join(" / ");
      lines.push(`${how} ${e.code}${note ? `  # ${note}` : ""}`);
    }
    const trans = map.transitions.filter((t) => t.from === sc.pattern).slice(0, 6);
    for (const t of trans) lines.push(`→ ${t.to}: ${t.via.replace(/^await /, "")}`);
    let block = lines.join("\n");
    if (size + block.length > max) {
      // 入りきらない画面も、見出しと関係の深い行だけは載せる（関係の深い 2 番目の画面がまるごと落ちないように）
      const room = max - size;
      const kept: string[] = [];
      for (const l of lines) {
        if (kept.join("\n").length + l.length + 1 > room) break;
        kept.push(l);
      }
      if (kept.length >= 2) out.push(`${kept.join("\n")}\n…（この画面の残りは省略）`);
      out.push(`…ほか ${ranked.length - out.length} 画面（省略）`);
      break;
    }
    out.push(block);
    size += block.length;
  }
  return out.join("\n");
}
