import path from "node:path";
import type { Browser, Page } from "@playwright/test";
import { BrowserSession, emitMapUpdate, emitPosition } from "./browser-tools.ts";
import { config } from "./config.ts";
import { EventLog } from "./events.ts";
import { noteButtons, recordProbe, safeButtonsOn, type ProbeEffect } from "./buttons.ts";
import { toCode, toLocator, type LocatorSpec } from "./locator.ts";
import { cleanHeading, loadScreenMap, NO_SEED, recordAccess, recordCrawl, stableParts, stripData, thumbsDir, urlPattern, type AccessState, type CrawlRecord, type ScreenAccess } from "./screen-map.ts";
import { getSeed } from "./seeds.ts";

/**
 * クローラー（LLM なし）: 対象アプリのリンクを幅優先でたどり、画面と操作できそうな要素を画面マップに「見えただけ（未検証）」として追加する。
 *   - たどるのはリンクだけ（ボタンは押さない。副作用のある操作をしない）
 *   - ログアウト・削除などに見えるリンクは除外
 *   - seed を指定すると、その状態（ログイン済みなど）から始める
 * 実現可能性の判断まではしない。探索担当の初期知識を増やすためのもの。
 */
const INTERACTIVE = new Set(["link", "button", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "tab", "menuitem", "spinbutton", "slider"]);
const CONTAINERS = new Set(["article", "row", "listitem", "region", "dialog", "group", "form", "navigation"]);
const DANGEROUS = /logout|log-out|signout|sign-out|ログアウト|サインアウト|削除|delete|remove|退会/i;

/** links の nav: リンクが navigation / banner の中にある（共通ナビゲーション） */
export type CrawledPage = CrawlRecord;

/**
 * 画面の見出し: main（無ければ body のうちナビ・ヘッダー・ダイアログの外）にある、いちばん上の階層（h1→h2→h3）の最初の見出し。
 * SPA は <title> が全画面で同じことが多いので、画面の名前にはこちらを使う
 */
// 文字列で渡す（関数で渡すと、tsx が足す名前付けの補助関数がブラウザ側に無くて失敗する）
const HEADING_SCRIPT = `(() => {
  const outside = "nav, header, [role=navigation], [role=banner], dialog, [role=dialog]";
  const scopes = [document.querySelector("main, [role=main]"), document.body].filter(Boolean);
  for (const scope of scopes)
    for (const level of [1, 2, 3])
      for (const h of scope.querySelectorAll("h" + level + ", [role=heading][aria-level='" + level + "']")) {
        if (scope === document.body && h.closest(outside)) continue;
        const text = (h.textContent || "").replace(/\\s+/g, " ").trim();
        if (text && (h.offsetWidth > 0 || h.offsetHeight > 0)) return text;
      }
  return null;
})()`;
async function headingOf(page: Page): Promise<string | undefined> {
  const h = await page.evaluate<string | null>(HEADING_SCRIPT).catch(() => null);
  return h ? cleanHeading(h) || undefined : undefined;
}

// ---- 利用者ごとに開けるか ----

/** 開けるかの判断に使う画面の表示: 見出し（main・ナビの外）、お知らせ（role=alert）、ナビの外にある操作できる要素の数 */
const ACCESS_SCRIPT = `(() => {
  const outside = "nav, header, [role=navigation], [role=banner], dialog, [role=dialog]";
  const scope = document.querySelector("main, [role=main]") || document.body;
  const visible = (el) => el.offsetWidth > 0 || el.offsetHeight > 0;
  const text = (el) => (el.textContent || "").replace(/\\s+/g, " ").trim();
  const headings = [...scope.querySelectorAll("h1, h2, h3, [role=heading]")].filter((h) => visible(h) && !h.closest(outside)).map(text).filter(Boolean).slice(0, 4);
  const alerts = [...document.querySelectorAll("[role=alert]")].filter(visible).map(text).filter(Boolean).slice(0, 4);
  const interactive = [...scope.querySelectorAll("a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=textbox], [role=combobox], [role=row]")].filter((el) => visible(el) && !el.closest(outside)).length;
  return { headings, alerts, interactive };
})()`;

export interface AccessSignals {
  /** 画面（文書）の HTTP ステータス（取れなければ 0） */
  status: number;
  title: string;
  headings: string[];
  alerts: string[];
  /** ナビの外にある操作できる要素の数（中身が出ていない画面は少ない） */
  interactive: number;
  /** 画面を開く間に、同じ origin の API（fetch / XHR）が返した 401 / 403 */
  apiErrors: { status: number; path: string }[];
}

const NOT_FOUND = /ページが見つかりません|ページは存在しません|ページが存在しません|お探しのページ|not found|\b404\b|page (?:does not|doesn't) exist/i;
/** 画面そのものを見る・使う権限が無い */
const DENIED = /(?:表示|閲覧|参照|利用|アクセス)(?:する|できる)?権限が(?:ありません|ない)|(?:表示|閲覧|参照|アクセス)できません|のみ(?:利用|閲覧|表示|参照|アクセス)(?:でき|可能)|forbidden|access denied|not authori[sz]ed|unauthori[sz]ed|permission denied|do not have (?:permission|access)/i;
/** 開けるが、一部の操作ができない */
const LIMITED = /権限が(?:ありません|ない)|のみ.{1,12}(?:でき|可能)|できません|not allowed|read[- ]only|cannot |can't /i;
/** これより操作できる要素が少なければ、中身が出ていないとみなす */
const EMPTY_PAGE = 2;

/** 画面の表示から、開けたかを決める（LLM なし）。redirect・ログインが要る場合は呼び出し側で決める */
export function classifyAccess(s: AccessSignals): Pick<ScreenAccess, "state" | "reason"> {
  const clip = (t: string) => (t.length > 80 ? t.slice(0, 79) + "…" : t);
  const notFound = [...s.headings, s.title].find((t) => NOT_FOUND.test(t));
  if (s.status === 404 || s.status === 410) return { state: "notfound", reason: notFound ? clip(notFound) : `HTTP ${s.status}` };
  if (notFound) return { state: "notfound", reason: clip(notFound) };
  if (s.status === 401 || s.status === 403) return { state: "denied", reason: `HTTP ${s.status}` };
  if (s.status >= 500) return { state: "error", reason: `HTTP ${s.status}` };
  const denied = [...s.alerts, ...s.headings].find((t) => DENIED.test(t));
  const empty = s.interactive < EMPTY_PAGE;
  const api = s.apiErrors[0];
  const apiText = api ? `API ${api.status}（${api.path}）` : "";
  if (denied) return { state: empty || !LIMITED.test(denied) ? "denied" : "limited", reason: clip(denied) };
  const limited = s.alerts.find((t) => LIMITED.test(t));
  if (api && empty) return { state: "denied", reason: clip(limited ?? s.alerts[0] ?? apiText) };
  if (limited || api) return { state: "limited", reason: clip(limited ?? apiText) };
  return { state: "ok" };
}

/** 開いている画面の表示を読んで、開けたかを決める */
async function readAccess(page: Page, status: number, apiErrors: AccessSignals["apiErrors"]): Promise<Pick<ScreenAccess, "state" | "reason">> {
  const shown = await page.evaluate<{ headings: string[]; alerts: string[]; interactive: number }>(ACCESS_SCRIPT).catch(() => ({ headings: [], alerts: [], interactive: 99 }));
  return classifyAccess({ status, title: await page.title().catch(() => ""), ...shown, apiErrors: [...apiErrors] });
}

/** 同じ origin の API が返した 401 / 403 を集める（画面を開くたびに sink を空にして使う） */
function watchApi(page: Page, sink: AccessSignals["apiErrors"]): void {
  const origin = new URL(config.baseURL).origin;
  page.on("response", (r) => {
    const type = r.request().resourceType();
    if ((type !== "fetch" && type !== "xhr") || (r.status() !== 401 && r.status() !== 403)) return;
    const u = new URL(r.url());
    if (u.origin === origin) sink.push({ status: r.status(), path: u.pathname });
  });
}

/** 末尾の / だけが違う URL は同じ画面 */
const samePattern = (a: string, b: string) => urlPattern(a).replace(/(.)\/$/, "$1") === urlPattern(b).replace(/(.)\/$/, "$1");

/** サムネイル用のスクリーンショット（表示範囲だけ。撮れなければ無し） */
const thumbOf = (page: Page): Promise<Buffer | undefined> => page.screenshot({ type: "jpeg", quality: 55, timeout: 5_000 }).catch(() => undefined);

interface Node {
  indent: number;
  role: string;
  name?: string;
  level?: number;
}

/** ariaSnapshot（YAML 風）→ 要素とリンク先 */
export function parseAria(snapshot: string): {
  elements: { target: LocatorSpec; repeat: number; full?: string }[];
  links: { target: LocatorSpec; url: string; nav: boolean }[];
} {
  const stack: Node[] = [];
  const found: { target: LocatorSpec; key: string; full?: string }[] = [];
  const links: { target: LocatorSpec; url: string; nav: boolean }[] = [];
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  // ロールごとの、画面にあるすべての名前（入れ物の行・リストの項目も含む）。名前を短くするときに、ほかに当たらないかを確かめる
  const namesByRole = new Map<string, Set<string>>();
  let lastLink: LocatorSpec | undefined;
  let lastLinkNav = false;
  for (const line of snapshot.split("\n")) {
    const url = line.match(/^\s*- \/url: (.+)$/);
    if (url) {
      if (lastLink) links.push({ target: lastLink, url: url[1].trim().replace(/^"|"$/g, ""), nav: lastLinkNav });
      continue;
    }
    const m = line.match(/^(\s*)- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]*\])*)/);
    if (!m) continue;
    const indent = m[1].length;
    const node: Node = { indent, role: m[2], name: m[3]?.replace(/\\"/g, '"'), level: Number(m[4]?.match(/level=(\d)/)?.[1]) || undefined };
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    if (node.name) {
      const set = namesByRole.get(node.role) ?? new Set<string>();
      set.add(norm(node.name));
      namesByRole.set(node.role, set);
    }
    const container = [...stack].reverse().find((n) => CONTAINERS.has(n.role) && n.name);
    stack.push(node);
    const want = (INTERACTIVE.has(node.role) || (node.role === "heading" && (node.level ?? 9) <= 2)) && node.name;
    if (node.role === "link") lastLink = undefined;
    if (!want) continue;
    const base: LocatorSpec = { by: "role", value: node.role, name: node.name };
    found.push({ target: container ? { ...base, within: { by: "role", value: container.role, name: container.name } } : base, key: `${node.role}|${node.name}` });
    if (node.role === "link") {
      lastLink = found.at(-1)!.target;
      lastLinkNav = stack.some((n) => n.role === "navigation" || n.role === "banner");
    }
  }
  // getByRole の name は部分一致（大文字小文字・空白の違いを無視）。同じ role のほかの名前に含まれない部分なら、その部分だけで1つに当たる。
  // kin: データで変わる部分だけが違う名前（期間の「開始日 12/13」と「終了日 12/20」の日付ピッカー）は同じ種類の要素とみなし、
  // ほかの名前に数えない（同じ名前の要素が複数ある、として件数と絞り込みで扱う）
  const unique = (role: string, part: string, own: string, kin = false) => {
    const p = norm(part);
    const same = (o: string) => o === own || (kin && stripData(o) === stripData(own));
    return [...(namesByRole.get(role) ?? [])].every((o) => same(o) || !o.includes(p));
  };
  /**
   * データで変わる名前を、変わらない部分だけにする（「承認待ち（11）」→「承認待ち」、
   * 「日付を選択してください。選択した日付は 2026年12月13日 です」→「日付を選択してください。選択した日付は」）。
   * container: 絞り込みに使う親（行・リストの項目）。行の全文（「TR-1101 出張 … ¥46,600 課長承認待ち 2026-12-01」）は
   * 状態や金額で変わるので、ID（TR-1101）→ 変わらない部分 → 長い名前なら最初の語、の順で短くする
   */
  const shorten = (role: string, name: string, container = false): string => {
    const own = norm(name);
    const parts = stableParts(name);
    const long = container && name.length > 24;
    const cands = [
      ...(container && (parts.length || long) ? (name.match(RECORD_ID) ?? []) : []),
      ...parts,
      ...(long ? name.split(/\s+/).filter((w) => w.length >= 2 && !/\d/.test(w)) : []),
    ];
    return cands.find((c) => unique(role, c, own, !container)) ?? name;
  };
  for (const f of found) {
    const name = f.target.name ?? "";
    const short = name && shorten(f.target.value, name);
    if (short && short !== name) {
      f.full = name;
      f.target.name = short;
    } else {
      // 同じ role で名前がこの要素の名前を含む別の要素があると複数に当たる（メニューの「経費申請」と「新規経費申請」など）。
      // その要素は完全一致（exact）にする。リンク（links）も同じ target を指しているので、遷移の操作のコードにも反映される
      const n = norm(name);
      if (n && !unique(f.target.value, name, n, true)) f.target.exact = true;
    }
    f.key = `${f.target.value}|${f.target.name}`;
    const w = f.target.within;
    if (w?.by === "role" && w.name) w.name = shorten(w.value, w.name, true);
  }
  // 同じ role+name が複数ある要素は、最初の1件（within 付き）と件数だけ残す
  const counts = new Map<string, number>();
  for (const f of found) counts.set(f.key, (counts.get(f.key) ?? 0) + 1);
  // 1件しかないなら within は不要（短いロケーターの方が壊れにくい）。リンクも同じ
  const final = new Map<LocatorSpec, LocatorSpec>();
  for (const f of found) {
    if (counts.get(f.key) !== 1) continue;
    const { within: _, ...rest } = f.target;
    final.set(f.target, rest);
  }
  const seen = new Set<string>();
  const elements = found.flatMap((f) => {
    if (seen.has(f.key)) return [];
    seen.add(f.key);
    return [{ target: final.get(f.target) ?? f.target, repeat: counts.get(f.key)!, ...(f.full ? { full: f.full } : {}) }];
  });
  return { elements, links: links.map((l) => ({ ...l, target: final.get(l.target) ?? l.target })) };
}

/** 記録の ID（EX-1002, TR_3002, ORD12345）。行の名前を短くするときに使う */
const RECORD_ID = /\b[A-Za-z]{1,6}[-_]?\d{3,}\b/g;

/** 新しいタブ・ウィンドウで開くリンク（target が _self・_parent・_top 以外）の行き先（絶対 URL） */
async function newTabHrefs(page: Page): Promise<Set<string>> {
  const hrefs = await page
    .evaluate(() =>
      [...document.querySelectorAll<HTMLAnchorElement>("a[href][target]")]
        .filter((a) => a.target && !["_self", "_parent", "_top"].includes(a.target.toLowerCase()))
        .map((a) => a.href),
    )
    .catch(() => [] as string[]);
  return new Set(hrefs);
}

/**
 * リンク以外のロールで描かれたリンク（MUI の MenuItem を RouterLink にした `<a href role="menuitem">`、
 * `<a role="tab">` など）。ariaSnapshot は role=link にしか /url を付けないので、DOM の href を読んでリンクとして扱う
 */
const HREF_ROLES = new Set(["menuitem", "menuitemradio", "menuitemcheckbox", "tab", "option", "treeitem"]);

async function hrefLinks(page: Page, elements: ReturnType<typeof parseAria>["elements"]): Promise<ReturnType<typeof parseAria>["links"]> {
  const links: ReturnType<typeof parseAria>["links"] = [];
  for (const e of elements) {
    if (e.target.by !== "role" || !HREF_ROLES.has(e.target.value)) continue;
    const url = await toLocator(page, e.target)
      .first()
      .evaluate((el) => el.closest("a[href]")?.getAttribute("href") ?? null, undefined, { timeout: 1_000 })
      .catch(() => null);
    if (url && !url.startsWith("#") && !/^javascript:/i.test(url)) links.push({ target: e.target, url, nav: false });
  }
  return links;
}

/** ログイン画面らしい（パスワード欄がある）。名前の付いていない欄もあるので DOM で数える */
export async function isLoginPage(page: Page): Promise<boolean> {
  return (await page.locator("input[type=password]").count().catch(() => 0)) > 0;
}

/** crawl 1 回（seed 1 つ）でログインし直す上限 */
const MAX_RESEEDS = 3;
/** 1 画面で押してみるボタンの上限 */
const MAX_PROBES_PER_PAGE = 8;

export interface ProbeStats {
  pressed: number;
  navigated: number;
  opened: number;
  revealed: number;
}

/**
 * safe と判断されたボタンを1つ押して、何が起きたかを見る（LLM なし）。dirty なら先に url を開き直して、前のボタンの影響を消す。
 * ダイアログはセッションが dismiss する。新しいタブは URL だけ見て閉じる
 */
async function probeButton(
  page: Page,
  url: string,
  target: LocatorSpec,
  o: { dirty: boolean; seeded: boolean },
): Promise<{ effect: ProbeEffect; to?: string; note?: string; snapshot?: ReturnType<typeof parseAria>; hrefsBefore?: Set<string> }> {
  if (o.dirty) {
    await page.goto(url);
    await page.waitForLoadState("domcontentloaded");
    await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
    await page.waitForTimeout(300);
  }
  const loc = toLocator(page, target);
  if ((await loc.count().catch(() => 0)) === 0) return { effect: "error", note: "ボタンが見つからない" };
  // 無効なボタン（1ページ目の「前のページへ」など）は押せない。待たずに飛ばす
  if (await loc.first().isDisabled().catch(() => false)) return { effect: "no_change" };
  const ctx = page.context();
  const before = new Set(ctx.pages());
  const urlBefore = page.url();
  // 押す直前に画面にあったリンクの行き先（押して初めて出たリンクだけを、押す操作の後に付けるため）
  const hrefsBefore = new Set(
    await page
      .locator("a[href]")
      .evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href))
      .catch(() => [] as string[]),
  );
  try {
    await loc.first().click({ timeout: 3_000 });
  } catch (err) {
    return { effect: "error", note: String((err as Error).message).split("\n")[0] };
  }
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await page.waitForTimeout(500);
  const appOrigin = new URL(config.baseURL).origin;
  const opened = ctx.pages().filter((p) => !before.has(p));
  if (opened.length) {
    await opened[0].waitForLoadState("domcontentloaded").catch(() => {});
    const u = new URL(opened[0].url());
    for (const p of opened) await p.close().catch(() => {});
    return u.origin === appOrigin ? { effect: "opened_tab", to: u.pathname + u.search } : { effect: "opened_tab", note: `アプリの外を新しいタブで開く（${u.origin}）` };
  }
  const u = new URL(page.url());
  if (page.url() !== urlBefore && o.seeded && (await isLoginPage(page))) return { effect: "logged_out", to: u.pathname };
  if (u.origin !== appOrigin) return { effect: "navigated", note: `アプリの外に移る（${u.origin}）` };
  if (urlPattern(u.pathname) !== urlPattern(new URL(urlBefore).pathname)) return { effect: "navigated", to: u.pathname + u.search };
  const snap = await page.locator("body").ariaSnapshot({ timeout: 5_000 }).catch(() => "");
  return { effect: "no_change", snapshot: parseAria(snap), hrefsBefore };
}

/**
 * seed を使うときは、ログイン画面に戻されたらログインが失われたとみなし、ログインし直してその画面からやり直す。
 * 1 画面たどるごとに画面マップへ反映し、events があれば現在地（position）と増えた分（map_update）を記録する
 * （ダッシュボードの「画面遷移」で、クローラーが画面を見つけていく様子が見える）
 */
/**
 * この crawl でほかの利用者がすでに押したボタンの結果（key: ボタンのキー）。
 * 別の画面に移る・新しいタブを開く・ログアウトする、と分かったボタンは、ほかの利用者では押さずに結果だけ使う
 * （同じ画面のままのボタンは、出てくる要素が利用者によって違いうるので、利用者ごとに押す）
 */
type SharedProbes = Map<string, Promise<{ effect: ProbeEffect; to?: string }>>;

async function crawlOne(
  browser: Browser,
  opts: { start?: string; seed?: string; max: number; events?: EventLog; probe: boolean; shared?: SharedProbes; since: string },
): Promise<{ pages: CrawledPage[]; notes: string[]; probes: ProbeStats; redirects: { pattern: string; access: Omit<ScreenAccess, "at"> }[] }> {
  const actor = opts.seed ? `crawl:${opts.seed}` : "crawl";
  const runDir = path.resolve(".trailcache", "crawl");
  /** 新しいブラウザコンテキストで始め、seed があれば適用する（ログインし直すときも同じ） */
  const open = async () => {
    // 利用者ごとに並列でたどるので、トレース・スクリーンショットの置き場所を分ける
    const s = new BrowserSession(browser, { runDir, scenarioId: opts.seed ? `crawl-${opts.seed}` : "crawl", events: new EventLog(runDir, true), baseURL: config.baseURL });
    await s.start();
    if (opts.seed) {
      const r = await s.execute("use-seed", { name: opts.seed, intent: "クロール開始前に seed を適用" });
      if (!r.ok) {
        await s.stop();
        throw new Error(r.text);
      }
    }
    return s;
  };
  const apiErrors: AccessSignals["apiErrors"] = [];
  let session = await open();
  watchApi(session.page, apiErrors);
  const pages: CrawledPage[] = [];
  /** 開くと別の画面に移ったリンク先（この利用者では開けない画面の候補。crawl の最後に記録する） */
  const redirects: { pattern: string; access: Omit<ScreenAccess, "at"> }[] = [];
  const notes: string[] = [];
  const probes: ProbeStats = { pressed: 0, navigated: 0, opened: 0, revealed: 0 };
  /** ログインが失われてログインし直した回数と、そのきっかけになった画面（同じ画面でまた失われたら飛ばす） */
  let reseeds = 0;
  const lostOn = new Set<string>();
  try {
    const origin = new URL(config.baseURL).origin;
    // from: そのリンクを見つけた画面（ダッシュボードで、どこから来たかを描く）
    const queue: { path: string; from?: string }[] = [{ path: opts.start ?? "/" }];
    const visited = new Set<string>();
    let previous: string | undefined;
    while (queue.length && pages.length < opts.max) {
      const { path: target, from } = queue.shift()!;
      if (visited.has(urlPattern(target))) continue;
      visited.add(urlPattern(target));
      const page = session.page;
      let status = 0;
      apiErrors.length = 0;
      try {
        status = (await page.goto(target))?.status() ?? 0;
        await page.waitForLoadState("domcontentloaded");
        // 一覧のデータが遅れて届く画面: 届く前の画面を基準にすると、後から出た行のリンクを「ボタンを押したら出た」と取り違える
        await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
        await page.waitForTimeout(300);
      } catch (err) {
        notes.push(`${target}: 開けません（${String((err as Error).message).split("\n")[0]}）`);
        continue;
      }
      const u = new URL(page.url());
      const landed = u.pathname + u.search;
      // seed でログインしたのにログイン画面に戻された: ログインが失われている（直前に開いた画面でログアウトされた、
      // セッションが切れたなど）。このままたどるとログイン画面だけを集めるので、ログインし直してこの画面からやり直す
      if (opts.seed && urlPattern(landed) !== urlPattern(target) && (await isLoginPage(page))) {
        visited.delete(urlPattern(target));
        if (lostOn.has(urlPattern(target))) {
          visited.add(urlPattern(target));
          notes.push(`${target}: ログインし直しても ${landed} に戻される（この seed では開けない画面）`);
          continue;
        }
        if (reseeds >= MAX_RESEEDS) {
          notes.push(`${target} → ${landed}: ログインが失われました（ログインし直しが ${MAX_RESEEDS} 回を超えたので、ここで打ち切り）`);
          break;
        }
        reseeds++;
        lostOn.add(urlPattern(target));
        notes.push(`${target} → ${landed}: ログインが失われたので seed '${opts.seed}' でログインし直します${previous ? `（直前に開いた ${previous} でログアウトされた可能性）` : ""}`);
        await session.stop();
        session = await open();
        watchApi(session.page, apiErrors);
        queue.unshift({ path: target, from });
        continue;
      }
      previous = landed;
      // リダイレクトされた（未ログインで /login に戻されたなど）場合は、着地した画面として扱う
      if (urlPattern(landed) !== urlPattern(target)) {
        notes.push(`${target} → ${landed} にリダイレクト`);
        if (!samePattern(landed, target))
          redirects.push({
            pattern: urlPattern(target),
            access: (await isLoginPage(page))
              ? { state: "denied", reason: `ログインが要る（${urlPattern(landed)} に移る）`, url: target }
              : { state: "redirect", reason: `${urlPattern(landed)} に移る`, to: urlPattern(landed), url: target },
          });
        if (visited.has(urlPattern(landed))) continue;
        visited.add(urlPattern(landed));
      }
      const snap = await page.locator("body").ariaSnapshot({ timeout: 5_000 }).catch(() => "");
      const parsed = parseAria(snap);
      const title = await page.title();
      // 見出しとサムネイルは、ボタンを押してみる前（開いたままの状態）で取る
      const heading = await headingOf(page);
      const shot = await thumbOf(page);
      const login = await isLoginPage(page);
      const access = await readAccess(page, status, apiErrors);
      const links: CrawledPage["links"] = [];
      // before: その要素を出すのに先に要る操作（メニューを開くボタンを押すなど）
      // blank: 新しいタブで開くリンク（target="_blank" など）の行き先。遷移の操作に印を付ける（探索の記録と同じ遷移になる）
      const collectLinks = (found: ReturnType<typeof parseAria>["links"], blank: Set<string>, before = "") => {
        for (const l of found) {
          let to: URL;
          try {
            to = new URL(l.url, page.url());
          } catch {
            continue;
          }
          if (to.origin !== origin) continue;
          if (DANGEROUS.test(l.url) || DANGEROUS.test(l.target.name ?? "")) continue;
          const p = to.pathname + to.search;
          const code = `${before}await ${toCode(l.target)}.click();${blank.has(to.href) ? " // 新しいページで開く" : ""}`;
          if (links.some((x) => x.to === p && x.code === code)) continue;
          links.push({ code, to: p, target: l.target, nav: l.nav });
          if (!visited.has(urlPattern(p))) queue.push({ path: p, from: landed });
        }
      };
      collectLinks([...parsed.links, ...(await hrefLinks(page, parsed.elements))], await newTabHrefs(page));
      const elements = [...parsed.elements];
      // ボタンを記録し、safe と判断済みのもの（タブ・LLM が分類したもの）を押して、リンク以外の遷移と隠れた要素を見つける
      const pattern = urlPattern(landed);
      noteButtons(pattern, { url: landed, title, elements });
      if (opts.probe) {
        let dirty = false;
        for (const [key, b] of safeButtonsOn(pattern).slice(0, MAX_PROBES_PER_PAGE)) {
          const code = `await ${toCode(b.target)}.click();`;
          const other = await opts.shared?.get(key);
          if (other && (other.effect === "navigated" || other.effect === "opened_tab" || other.effect === "logged_out")) {
            if (other.to && other.effect !== "logged_out") {
              links.push({ code: other.effect === "opened_tab" ? `${code} // 新しいページで開く` : code, to: other.to, target: b.target });
              if (!visited.has(urlPattern(other.to))) queue.push({ path: other.to, from: landed });
            }
            continue;
          }
          let publish: (v: { effect: ProbeEffect; to?: string }) => void = () => {};
          if (opts.shared && !other) opts.shared.set(key, new Promise((res) => (publish = res)));
          let r: Awaited<ReturnType<typeof probeButton>>;
          try {
            r = await probeButton(session.page, landed, b.target, { dirty, seeded: !!opts.seed });
          } catch (err) {
            r = { effect: "error", note: String((err as Error).message).split("\n")[0] };
          }
          publish({ effect: r.effect, to: r.to });
          dirty = true;
          probes.pressed++;
          let effect = r.effect;
          if (r.effect === "logged_out") {
            notes.push(`${pattern} の「${b.target.name}」を押すとログイン画面に移ったので、以後押しません（ログインし直します）`);
            await session.stop();
            session = await open();
          } else if ((r.effect === "navigated" || r.effect === "opened_tab") && r.to) {
            r.effect === "navigated" ? probes.navigated++ : probes.opened++;
            links.push({ code: r.effect === "opened_tab" ? `${code} // 新しいページで開く` : code, to: r.to, target: b.target });
            if (!visited.has(urlPattern(r.to))) queue.push({ path: r.to, from: landed });
          } else if (r.snapshot) {
            // 同じ画面のまま: メニュー・ダイアログ・タブの中身など、押して初めて出た要素とリンクを足す
            const have = new Set(elements.map((e) => `${e.target.value}|${e.target.name}`));
            const fresh = r.snapshot.elements.filter((e) => !have.has(`${e.target.value}|${e.target.name}`));
            if (fresh.length) {
              effect = "revealed";
              probes.revealed++;
              elements.push(...fresh);
              // 押す前からあったリンク（共通ナビなど）は、押す操作を前に付けずに集め済み。押して初めて出たものだけ足す
              const abs = (u: string) => {
                try {
                  return new URL(u, session.page.url()).href;
                } catch {
                  return u;
                }
              };
              const freshLinks = r.snapshot.links.filter((l) => !have.has(`${l.target.value}|${l.target.name}`) && !r.hrefsBefore?.has(abs(l.url)));
              const freshHref = (await hrefLinks(session.page, fresh)).filter((l) => !r.hrefsBefore?.has(abs(l.url)));
              collectLinks([...freshLinks, ...freshHref], await newTabHrefs(session.page), `${code} `);
            }
          } else if (r.note) notes.push(`${pattern} の「${b.target.name}」: ${r.note}`);
          recordProbe(key, { at: new Date().toISOString(), effect, ...(r.to ? { to: r.to } : {}), ...(r.note ? { note: r.note } : {}) });
        }
      }
      const crawled: CrawledPage = { url: landed, title, ...(heading ? { heading } : {}), ...(login ? { login } : {}), access, elements, links };
      pages.push(crawled);
      // スクリーンショットは画面マップに渡すだけで、結果（pages）には持たない
      const diff = recordCrawl([{ ...crawled, shot }], { seed: opts.seed, since: opts.since });
      if (opts.events) {
        emitPosition(opts.events, actor, from, landed, { name: "crawl", intent: `${urlPattern(landed)} のリンクを集める` });
        emitMapUpdate(opts.events, diff, { actor, by: "crawl" });
      }
    }
  } finally {
    await session.stop();
  }
  return { pages, notes, probes, redirects };
}

/**
 * ほかの利用者が見つけた画面を、この利用者（seed）で開き直して、開けるかを確かめる（リンクはたどらない。開くだけ）。
 * ログイン画面に戻されたら一度だけログインし直す（直前の画面でログアウトされた場合）
 */
async function checkAccess(
  browser: Browser,
  opts: { seed?: string; targets: { pattern: string; url: string }[]; events?: EventLog },
): Promise<{ results: { pattern: string; access: Omit<ScreenAccess, "at"> }[]; notes: string[] }> {
  const actor = opts.seed ? `crawl:${opts.seed}` : "crawl";
  const runDir = path.resolve(".trailcache", "crawl");
  const apiErrors: AccessSignals["apiErrors"] = [];
  const open = async () => {
    const s = new BrowserSession(browser, { runDir, scenarioId: `access-${opts.seed ?? "anonymous"}`, events: new EventLog(runDir, true), baseURL: config.baseURL });
    await s.start();
    if (opts.seed) {
      const r = await s.execute("use-seed", { name: opts.seed, intent: "開けるか確かめる前に seed を適用" });
      if (!r.ok) {
        await s.stop();
        throw new Error(r.text);
      }
    }
    watchApi(s.page, apiErrors);
    return s;
  };
  let session = await open();
  const results: { pattern: string; access: Omit<ScreenAccess, "at"> }[] = [];
  const notes: string[] = [];
  try {
    for (const t of opts.targets) {
      let access: Omit<ScreenAccess, "at"> | undefined;
      for (let attempt = 0; attempt < 2 && !access; attempt++) {
        const page = session.page;
        apiErrors.length = 0;
        let status = 0;
        try {
          status = (await page.goto(t.url, { timeout: 15_000 }))?.status() ?? 0;
          await page.waitForLoadState("domcontentloaded");
          await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
          await page.waitForTimeout(300);
        } catch (err) {
          access = { state: "error", reason: String((err as Error).message).split("\n")[0].slice(0, 80), url: t.url };
          break;
        }
        const landed = new URL(page.url());
        const to = landed.pathname + landed.search;
        if (!samePattern(to, t.url)) {
          if (await isLoginPage(page)) {
            if (opts.seed && attempt === 0) {
              // ログインが失われたのか、この画面にログインし直しが要るのかを、ログインし直して確かめる
              await session.stop();
              session = await open();
              continue;
            }
            access = { state: "denied", reason: `ログインが要る（${urlPattern(to)} に移る）`, url: t.url };
          } else access = { state: "redirect", reason: `${urlPattern(to)} に移る`, to: urlPattern(to), url: t.url };
        } else access = { ...(await readAccess(page, status, apiErrors)), url: t.url };
      }
      access ??= { state: "error", reason: "開けませんでした", url: t.url };
      results.push({ pattern: t.pattern, access });
      const diff = recordAccess([{ pattern: t.pattern, seed: opts.seed, access }]);
      if (opts.events) emitMapUpdate(opts.events, diff, { actor, by: "crawl", note: `${t.pattern} を開けるか: ${ACCESS_LABEL[access.state]}${access.reason ? `（${access.reason}）` : ""}` });
    }
  } finally {
    await session.stop();
  }
  return { results, notes };
}

export const ACCESS_LABEL: Record<AccessState, string> = { ok: "開ける", limited: "開けるが制限あり", denied: "開けない", notfound: "存在しない", redirect: "別の画面に移る", error: "エラー" };

/**
 * seeds: 複数なら seed ごとにたどる（max は seed ごと）。同じ画面でも利用者によって要素が違うので、画面マップには全部を足す
 * events: 進み具合（crawl_start / position / map_update / crawl_end）の記録先
 */
export async function crawl(
  browser: Browser,
  opts: { start?: string; seeds?: string[]; max?: number; events?: EventLog; probe?: boolean; access?: boolean },
): Promise<{ pages: CrawledPage[]; text: string }> {
  const max = opts.max ?? 20;
  const seeds = opts.seeds?.length ? opts.seeds : [undefined];
  for (const s of seeds) if (s && !getSeed(s)) throw new Error(`seed '${s}' がありません（seed-login で作るか、探索で save-seed してください）`);
  const all: CrawledPage[] = [];
  const lines: string[] = [];
  // 利用者（seed）ごとに別のブラウザコンテキストで、並列にたどる（同時に config.crawlConcurrency 人まで）
  const shared: SharedProbes = new Map();
  const since = new Date().toISOString();
  const one = async (seed: string | undefined) => {
    const actor = seed ? `crawl:${seed}` : "crawl";
    opts.events?.emit("crawl_start", { actor, seed, start: opts.start ?? "/", max });
    let result: Awaited<ReturnType<typeof crawlOne>> | undefined;
    try {
      result = await crawlOne(browser, { start: opts.start, seed, max, events: opts.events, probe: opts.probe ?? true, shared, since });
    } finally {
      opts.events?.emit("crawl_end", { actor, seed, pages: result?.pages.length ?? 0, notes: result?.notes ?? [], ...(result ? {} : { error: true }) });
    }
    return result;
  };
  const results: Awaited<ReturnType<typeof one>>[] = new Array(seeds.length);
  let next = 0;
  const worker = async () => {
    while (next < seeds.length) {
      const i = next++;
      results[i] = await one(seeds[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(config.crawlConcurrency, seeds.length) }, worker));
  // たどった先で別の画面に移ったリンク先を、その利用者の「開けるか」として記録する（画面マップにある画面だけ）
  const redirectDiff = recordAccess(results.flatMap((r, i) => r.redirects.map((x) => ({ ...x, seed: seeds[i] }))));
  if (opts.events) emitMapUpdate(opts.events, redirectDiff, { actor: "crawl", by: "crawl", note: "開くと別の画面に移るリンク先を記録" });
  const access = opts.access !== false && seeds.length >= 2 ? await crossCheck(browser, seeds, results, opts.events) : [];
  for (const [i, seed] of seeds.entries()) {
    const { pages, notes, probes } = results[i];
    all.push(...pages);
    const known = new Set(all.slice(0, all.length - pages.length).map((p) => urlPattern(p.url)));
    lines.push(
      `crawled ${pages.length} 画面${seed ? `（seed: ${seed}）` : ""}`,
      ...pages.map((p) => `- ${urlPattern(p.url)}${known.has(urlPattern(p.url)) ? "" : " *"} ${p.heading ?? p.title}（要素 ${p.elements.length}・リンク ${p.links.length}）`),
      ...(probes.pressed
        ? [`  押したボタン ${probes.pressed}（画面遷移 ${probes.navigated}・新しいタブ ${probes.opened}・要素が出た ${probes.revealed}）`]
        : []),
      ...notes.map((n) => `  note: ${n}`),
    );
  }
  lines.push(...access);
  const screens = new Set(all.map((p) => urlPattern(p.url))).size;
  lines.push(
    `→ ${path.relative(process.cwd(), path.join(config.knowledgeDir, "screen-map.json"))}（画面 ${screens} 種類。* はこの crawl で初めて見た画面。サムネイルは ${path.relative(process.cwd(), thumbsDir())}）`,
  );
  return { pages: all, text: lines.join("\n") };
}

/**
 * 利用者ごとにたどった画面を、まだ開いていない利用者で開き直して、開けるかを確かめる（並列は config.crawlConcurrency 人まで）。
 * 対象はこの crawl でいずれかの利用者が開いた画面（ログイン画面を除く）。結果は画面マップの access に入る
 */
async function crossCheck(
  browser: Browser,
  seeds: (string | undefined)[],
  results: { pages: CrawledPage[]; redirects: { pattern: string }[] }[],
  events?: EventLog,
): Promise<string[]> {
  const example = new Map<string, string>();
  for (const r of results) for (const p of r.pages) if (!p.login && !DANGEROUS.test(p.url)) example.set(urlPattern(p.url), example.get(urlPattern(p.url)) ?? p.url);
  const out: string[][] = new Array(seeds.length);
  let next = 0;
  const worker = async () => {
    while (next < seeds.length) {
      const i = next++;
      const seed = seeds[i];
      const done = new Set([...results[i].pages.map((p) => urlPattern(p.url)), ...results[i].redirects.map((r) => r.pattern)]);
      const targets = [...example].filter(([p]) => !done.has(p)).map(([pattern, url]) => ({ pattern, url }));
      if (!targets.length) {
        out[i] = [`開けるか確認${seed ? `（seed: ${seed}）` : ""}: ほかの利用者だけが見つけた画面はありません`];
        continue;
      }
      try {
        const { results: checked } = await checkAccess(browser, { seed, targets, events });
        const count = (s: AccessState) => checked.filter((c) => c.access.state === s).length;
        const shut = checked.filter((c) => c.access.state !== "ok" && c.access.state !== "limited");
        out[i] = [
          `開けるか確認${seed ? `（seed: ${seed}）` : ""}: ほかの利用者が見つけた ${checked.length} 画面 → 開ける ${count("ok")}・制限あり ${count("limited")}・開けない ${count("denied")}・存在しない ${count("notfound")}・別の画面に移る ${count("redirect")}${count("error") ? `・エラー ${count("error")}` : ""}`,
          ...shut.slice(0, 8).map((c) => `  - ${c.pattern}: ${ACCESS_LABEL[c.access.state]}${c.access.reason ? `（${c.access.reason}）` : ""}`),
          ...(shut.length > 8 ? [`  - ほか ${shut.length - 8} 画面`] : []),
        ];
      } catch (err) {
        out[i] = [`開けるか確認${seed ? `（seed: ${seed}）` : ""}: 失敗（${String((err as Error).message).split("\n")[0]}）`];
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(config.crawlConcurrency, seeds.length) }, worker));
  // 全員が開けない画面は、リンクがあっても存在しない・壊れていることが多いので、まとめて知らせる
  const map = loadScreenMap();
  const names = seeds.map((s) => s ?? NO_SEED);
  const broken = [...example.keys()].filter((p) => {
    const a = map.screens[p]?.access ?? {};
    return names.every((n) => a[n] && a[n].state === "notfound");
  });
  return [...out.flat(), ...(broken.length ? [`どの利用者でも存在しない画面: ${broken.join(", ")}`] : [])];
}

/**
 * ログイン済みの seed を LLM なしで作る: ログイン画面の利用者名・パスワード欄とログインボタンを名前から推定して操作し、
 * ログイン画面から離れたら save-seed する。推定できない画面は失敗と理由（reason）を返す
 * （trailcache seed-login --run なら、その理由を添えて探索担当にログインを任せる。service.ts の loginTask）。
 */
const USER_FIELD = /メール|mail|ユーザー|user|ログイン\s*ID|社員番号|アカウント|account|login|^id$/i;
const PASSWORD_FIELD = /パスワード|password|passcode/i;
const LOGIN_BUTTON = /ログイン|サインイン|log\s*in|sign\s*in/i;
/** 二段階認証の画面の手掛かり（URL・見出し・入力欄の名前） */
const EXTRA_AUTH_PATH = /\/(otp|mfa|2fa|two-?factor|verify|verification|challenge)(\/|$)/i;
const EXTRA_AUTH_TEXT = /確認コード|認証コード|ワンタイム|セキュリティコード|二段階認証|2段階認証|verification code|one-?time|authentication code|security code|two-?factor/i;

/** ログインの後の画面が二段階認証の入力なら、その手掛かり。違えば空文字 */
export async function extraAuthStep(page: Page): Promise<string> {
  const p = new URL(page.url()).pathname;
  if (EXTRA_AUTH_PATH.test(p)) return "URL が二段階認証の画面";
  const snap = await page.locator("body").ariaSnapshot({ timeout: 5_000 }).catch(() => "");
  const hit = snap.split("\n").find((l) => /^\s*- (heading|textbox|spinbutton)\b/.test(l) && EXTRA_AUTH_TEXT.test(l));
  return hit ? `画面に「${hit.trim().replace(/^- /, "").slice(0, 40)}」` : "";
}

export async function seedLogin(
  browser: Browser,
  opts: { name: string; user: string; password: string; path?: string; covers?: string },
): Promise<{ ok: boolean; text: string; reason?: string; from?: string; to?: string }> {
  const runDir = path.resolve(".trailcache", "seed-login");
  const session = new BrowserSession(browser, { runDir, scenarioId: `seed-login-${opts.name}`, events: new EventLog(runDir, true), baseURL: config.baseURL });
  await session.start();
  const loginPath = opts.path ?? "/login";
  const fail = (why: string) => ({ ok: false, reason: why, text: `seed '${opts.name}' を推定では作れません: ${why}` });
  try {
    const step = async (name: string, input: Record<string, unknown>) => {
      const r = await session.execute(name, { ...input, step: 0 });
      if (!r.ok) throw new Error(r.text.split("\n").slice(0, 3).join(" "));
    };
    await step("goto", { path: loginPath, intent: "ログイン画面を開く" });
    // --path にログインが要る画面を指定した場合など、ログイン画面へリダイレクトされたらそこをログイン画面とみなす
    const loginAt = new URL(session.page.url()).pathname;
    const snap = await session.page.locator("body").ariaSnapshot({ timeout: 5_000 }).catch(() => "");
    const { elements } = parseAria(snap);
    const named = (e: (typeof elements)[number]) => e.target.name ?? "";
    const boxes = elements.filter((e) => e.target.by === "role" && e.target.value === "textbox");
    const pw = boxes.find((e) => PASSWORD_FIELD.test(named(e)));
    const user = boxes.find((e) => e !== pw && USER_FIELD.test(named(e))) ?? boxes.find((e) => e !== pw);
    // 名前の短いものを優先（「ログイン」と「社内SSOでログイン」なら「ログイン」）
    const button = elements
      .filter((e) => e.target.by === "role" && e.target.value === "button" && LOGIN_BUTTON.test(named(e)))
      .sort((a, b) => named(a).length - named(b).length)[0];
    if (!user || !pw || !button)
      return fail(`${loginAt} で${[!user && "利用者名の欄", !pw && "パスワードの欄", !button && "ログインボタン"].filter(Boolean).join("・")}が見つからない`);
    await step("act", { target: user.target, action: "fill", value: opts.user, intent: `${named(user)}を入力` });
    await step("act", { target: pw.target, action: "fill", value: opts.password, intent: `${named(pw)}を入力` });
    // ログイン画面に最初からお知らせ（role=alert）があるなら、エラー表示での打ち切りは使わない
    const alertBefore = (await session.page.getByRole("alert").filter({ hasText: /\S/ }).count()) > 0;
    await step("act", { target: button.target, action: "click", intent: `${named(button)}を押す` });
    // ログイン画面から離れるのを待つ（応答の遅いアプリ向けに長め）。エラー表示（role=alert）が出たらそこで打ち切る
    const leaving = session.page.waitForURL((u) => urlPattern(u.pathname) !== urlPattern(loginAt), { timeout: 15_000 }).then(
      () => true,
      () => false,
    );
    const alerted = session.page
      .getByRole("alert")
      .filter({ hasText: /\S/ })
      .first()
      .waitFor({ state: "visible", timeout: 15_000 })
      .then(
        () => false,
        () => false,
      );
    let left = await (alertBefore ? leaving : Promise.race([leaving, alerted]));
    // エラー表示とログイン後の画面への遷移が同時に起きることもあるので、少しだけ様子を見る
    if (!left) left = await session.page.waitForURL((u) => urlPattern(u.pathname) !== urlPattern(loginAt), { timeout: 1_000 }).then(() => true, () => false);
    if (!left) {
      const alert = await session.page.getByRole("alert").first().textContent({ timeout: 500 }).catch(() => null);
      return fail(`ログインボタンを押しても ${loginAt} のまま${alert ? `（画面の表示: ${alert.trim()}）` : ""}`);
    }
    await session.page.waitForLoadState("domcontentloaded");
    // 二段階認証（メールの確認コードなど）の画面に移っただけなら、ログインは済んでいない。
    // 確認コードは毎回変わるので、記録した操作の再生（seed）では通れない
    const extra = await extraAuthStep(session.page);
    if (extra) return fail(`パスワードの後に追加の認証を求められた（${new URL(session.page.url()).pathname}。${extra}）。確認コードは毎回変わるので、seed の再生ではログインできない`);
    const r = await session.execute("save-seed", { name: opts.name, covers: [opts.covers ?? `${opts.name}でログイン済み`], intent: "ログイン済みの状態を seed にする" });
    if (!r.ok) return fail(r.text);
    const landed = new URL(session.page.url()).pathname;
    return {
      ok: true,
      text: `seed '${opts.name}' を作成（${opts.user} でログイン → ${landed}。covers: ${opts.covers ?? `${opts.name}でログイン済み`}。LLM 不使用）`,
      from: urlPattern(loginAt),
      to: urlPattern(landed),
    };
  } catch (err) {
    return fail(String((err as Error).message));
  } finally {
    await session.stop();
  }
}
