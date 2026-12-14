import path from "node:path";
import type { Browser, Frame, Page, Response } from "@playwright/test";
import { BrowserSession, emitMapUpdate, emitPosition } from "./browser-tools.ts";
import { basePath, config, entryPath } from "./config.ts";
import { EventLog } from "./events.ts";
import { noteButtons, recordProbe, safeButtonsOn, type ProbeEffect } from "./buttons.ts";
import { toCode, toLocator, type LocatorSpec } from "./locator.ts";
import { cleanHeading, loadScreenMap, saveScreenMap, NO_SEED, recordAccess, recordCrawl, stableParts, stripData, thumbsDir, urlPattern, type AccessState, type CrawlRecord, type ScreenAccess } from "./screen-map.ts";
import { getSeed, saveSeed } from "./seeds.ts";
import { blockedNote, gotoSettled, notAllowedOrigin, hasPasswordField, isAppUrl, isLoginScreen, loadAuthGate, recordAuthGate, screenKey, stableUrl, watchSettle } from "./auth-gate.ts";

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
async function headingOf(page: Page | Frame): Promise<string | undefined> {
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

/**
 * 開いたままのページ（ボタンで開いた別ウィンドウ）を、その場で画面として読み取る。
 * 別ウィンドウの URL を後から開き直しても、同じ画面にならないことがある（開いた元のウィンドウや POST の値に頼る画面）。
 * 開いた時点の見た目と要素を残しておけば、画面遷移の図に画像の無い画面が残らない
 */
async function captureScreen(p: Page): Promise<CrawlRecord | undefined> {
  try {
    await p.waitForLoadState("load", { timeout: 3_000 }).catch(() => {});
    const snap = await p.locator("body").ariaSnapshot({ timeout: 5_000 }).catch(() => "");
    const heading = await headingOf(p);
    return { url: screenKey(p.url()), title: await p.title().catch(() => ""), ...(heading ? { heading } : {}), elements: parseAria(snap).elements, links: [], shot: await thumbOf(p) };
  } catch {
    return undefined;
  }
}

/**
 * ページの iframe（フレームで組んだ画面の frame も）に表示しているアプリの画面。name は iframe の title・name・id。
 * 中の画面はページの URL に現れないので、そのままでは画面マップに入らない（図に画面も画像も出ない）。中のページも画面としてたどる。
 * 入れ子のフレーム（frameset の中の frameset、iframe の中の iframe）も、中のページごとに拾う
 */
async function innerScreens(page: Page): Promise<{ url: string; name: string; target: string; frame: Frame }[]> {
  const out: { url: string; name: string; target: string; frame: Frame }[] = [];
  const seen = new Set<string>();
  for (const f of page.frames()) {
    if (f === page.mainFrame() || !isAppUrl(f.url()) || seen.has(screenKey(f.url()))) continue;
    seen.add(screenKey(f.url()));
    const name = await f
      .frameElement()
      .then((el) => el.evaluate((e) => ((x: Element) => x.getAttribute("title") || x.getAttribute("name") || x.id || "")(e as unknown as Element)))
      .catch(() => "");
    // target: リンクの target に書かれる名前（フレームの name 属性）
    out.push({ url: screenKey(f.url()), name, target: f.name(), frame: f });
  }
  return out;
}

/** iframe の中の画面を、その場で画面として読み取る（URL を直接開けないアプリで、中の画面を単独で開く代わり） */
async function captureFrame(f: Frame): Promise<CrawlRecord | undefined> {
  try {
    const snap = await f.locator("body").ariaSnapshot({ timeout: 5_000 }).catch(() => "");
    const heading = await headingOf(f);
    const shot = await f
      .frameElement()
      .then((el) => el.screenshot({ type: "jpeg", quality: 55, timeout: 5_000 }))
      .catch(() => undefined);
    return { url: screenKey(f.url()), title: await f.title().catch(() => ""), ...(heading ? { heading } : {}), elements: parseAria(snap).elements, links: [], shot };
  } catch {
    return undefined;
  }
}

/** 画面（パターン）から、押すと別の画面に移る要素。pre: 先に押すもの（メニューを開くボタンなど） */
interface Edge {
  to: string;
  target: LocatorSpec;
  pre?: LocatorSpec;
}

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

/**
 * 新しいタブ・ウィンドウで開くリンク（target が _self・_parent・_top 以外）の行き先（絶対 URL）。
 * frameNames: この crawl で見たフレームの名前。フレームで組んだ画面のメニュー（target="body" など）は、
 * 隣のフレームに開くリンクで、新しいタブではない（中のページを単独で開いていると、フレームが無いので区別できない）
 */
async function newTabHrefs(page: Page, frameNames: Set<string>): Promise<Set<string>> {
  const links = await page
    .evaluate(() =>
      [...document.querySelectorAll<HTMLAnchorElement>("a[href][target]")]
        .filter((a) => a.target && !["_self", "_parent", "_top"].includes(a.target.toLowerCase()))
        .map((a) => ({ href: a.href, target: a.target })),
    )
    .catch(() => [] as { href: string; target: string }[]);
  return new Set(links.filter((l) => !frameNames.has(l.target)).map((l) => l.href));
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


/** 通った URL の並び（毎回変わる値を外す）: / → idp.example.com/authorize → idp.example.com/login */
function chainText(nav: string[]): string {
  const out: string[] = [];
  for (const u of nav.map(stableUrl)) if (out[out.length - 1] !== u) out.push(u);
  return out.join(" → ");
}

/** 同じ利用者をほかの処理（探索など）が使っているときに待つ時間（同じ ID で同時にログインしない設定のとき） */
const LOGIN_WAIT_MS = 10 * 60_000;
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
): Promise<{ effect: ProbeEffect; to?: string; note?: string; snapshot?: ReturnType<typeof parseAria>; hrefsBefore?: Set<string>; popup?: CrawlRecord }> {
  if (o.dirty) await gotoSettled(page, url);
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
  // 押した後の移動（ログアウト → IdP のように何度か移るものも）が終わるまで待つ
  const w = watchSettle(page);
  try {
    await loc.first().click({ timeout: 3_000 });
    await w.settle({ max: 6_000 });
  } catch (err) {
    return { effect: "error", note: String((err as Error).message).split("\n")[0] };
  } finally {
    w.dispose();
  }
  const appOrigin = new URL(config.baseURL).origin;
  const opened = ctx.pages().filter((p) => !before.has(p));
  if (opened.length) {
    await opened[0].waitForLoadState("domcontentloaded").catch(() => {});
    const u = new URL(opened[0].url());
    // 閉じる前に、開いたウィンドウをその場で読み取る（後から URL を開き直しても同じ画面にならないことがある）
    const popup = u.origin === appOrigin ? await captureScreen(opened[0]) : undefined;
    for (const p of opened) await p.close().catch(() => {});
    return u.origin === appOrigin
      ? { effect: "opened_tab", to: u.pathname + u.search, ...(popup ? { popup } : {}) }
      : { effect: "opened_tab", note: `アプリの外を新しいタブで開く（${u.origin}）` };
  }
  const u = new URL(page.url());
  if (page.url() !== urlBefore && o.seeded && (await isLoginScreen(page))) return { effect: "logged_out", to: screenKey(u.href) };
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
    const s = new BrowserSession(browser, { runDir, scenarioId: opts.seed ? `crawl-${opts.seed}` : "crawl", events: new EventLog(runDir, true), baseURL: config.baseURL, loginWaitMs: LOGIN_WAIT_MS });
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
  /**
   * リンクを押してたどる: ログイン後の画面を URL で直接開く（page.goto）とログインが切れる・ウィンドウが閉じるアプリ
   * （画面を離れるときにセッションを切る処理がある）。seed のときだけ。気付いたら画面マップに覚え、次からは最初からこうする
   */
  let byClick = !!opts.seed && !!loadScreenMap().leaveGuard;
  /**
   * 次の画面は、移動せずに今開いている画面（seed の再生が終わった画面）を読む。
   * seed でログインした crawl は、いつもログイン後の画面から始める: 入口（baseURL のパス）がログイン画面そのもののアプリや、
   * ログインすると業務の画面が別の場所・別ウィンドウで開くアプリでは、入口を開き直してもログイン後の画面に着かない。
   * 入口はその次にたどる（--start を指定したときは、指定した場所から）
   */
  const landedOnApp = () => !session.page.isClosed() && isAppUrl(session.page.url());
  let startHere = byClick || (!!opts.seed && !opts.start && landedOnApp());
  /** 画面 → 押すと移れる画面（この crawl で見たリンク・押したボタン）。リンクを押してたどる道順に使う */
  const edges = new Map<string, Edge[]>();
  const addEdge = (from: string, e: Edge) => {
    if (e.to === from) return;
    const list = edges.get(from) ?? [];
    if (!list.some((x) => x.to === e.to && toCode(x.target) === toCode(e.target))) list.push(e);
    edges.set(from, list);
  };
  const herePattern = () => (session.page.isClosed() ? undefined : urlPattern(screenKey(session.page.url())));
  /** seed の再生が終わった画面（ログインし直すとここに戻る） */
  let home = herePattern();
  const relogin = async () => {
    await session.stop().catch(() => {});
    session = await open();
    watchApi(session.page, apiErrors);
    home = herePattern();
  };
  /** from から goal までの、押す順（幅優先 = いちばん少ない回数） */
  const findRoute = (from: string, goal: string): Edge[] | undefined => {
    const prev = new Map<string, { at: string; edge: Edge }>();
    const seen = new Set([from]);
    const todo = [from];
    while (todo.length) {
      const at = todo.shift()!;
      if (at === goal) {
        const route: Edge[] = [];
        for (let x = goal; x !== from; x = prev.get(x)!.at) route.unshift(prev.get(x)!.edge);
        return route;
      }
      for (const edge of edges.get(at) ?? []) {
        if (seen.has(edge.to)) continue;
        seen.add(edge.to);
        prev.set(edge.to, { at, edge });
        todo.push(edge.to);
      }
    }
    return undefined;
  };
  /**
   * リンク・ボタンを押して target の画面まで移る。今の画面から道が無ければ、ログインし直して最初の画面からたどる（1 回だけ）。
   * 戻り値が文字列なら行けなかった理由。押した先が別の画面だった（リダイレクト）ときは、着いた画面のまま返す
   */
  const walkTo = async (target: string): Promise<{ status: number; nav: string[] } | string> => {
    const goal = urlPattern(target);
    const nav: string[] = [];
    let status = 0;
    let relogged = false;
    for (let clicks = 0; clicks < 24; clicks++) {
      const here = herePattern();
      if (here === goal) return { status, nav };
      const route = here ? findRoute(here, goal) : undefined;
      if (!route) {
        if (relogged || (here && here === home)) return "リンク・ボタンを押してたどる道がありません（URL を直接開くとログインが切れるアプリなので、押して行ける画面だけをたどります）";
        await relogin();
        relogged = true;
        continue;
      }
      const e = route[0];
      const page = session.page;
      const w = watchSettle(page);
      const onResponse = (r: Response) => {
        try {
          if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) status = r.status();
        } catch {}
      };
      page.on("response", onResponse);
      let failed = false;
      try {
        if (e.pre) await toLocator(page, e.pre).first().click({ timeout: 3_000 });
        const loc = toLocator(page, e.target);
        if ((await loc.count()) === 0) failed = true;
        else {
          await loc.first().click({ timeout: 3_000 });
          await w.settle({ max: 8_000 });
        }
      } catch {
        failed = true;
      } finally {
        w.dispose();
        page.off("response", onResponse);
      }
      nav.push(...w.nav);
      const now = herePattern();
      if (failed || !now || now === here) {
        // 押せない・移らない: この道は使わない（ほかの道を探す。ウィンドウが閉じたなら、ログインし直してから）
        edges.set(
          here!,
          (edges.get(here!) ?? []).filter((x) => x !== e),
        );
        continue;
      }
      if (now !== e.to) {
        const wasGoal = e.to === goal;
        // ログイン画面に戻された（ログインが切れていた）: 道は正しいので書き換えない。目的の画面へのひと押しなら、
        // 着いたまま返す（呼び出し側がログインし直してやり直す）。途中なら、ここでログインし直して最初からたどる
        if (await isLoginScreen(session.page)) {
          if (wasGoal) return { status, nav };
          if (relogged) return "リンクを押してたどる途中で、ログイン画面に戻されました";
          await relogin();
          relogged = true;
          continue;
        }
        e.to = now;
        if (wasGoal) return { status, nav };
      }
    }
    return "リンクを押してたどる途中で、同じところを回りました";
  };
  /** URL を直接開けないアプリと分かった: 覚えて、ログインし直し、以後はリンクを押してたどる */
  const switchToClick = async (reason: string) => {
    byClick = true;
    startHere = pages.length === 0;
    const map = loadScreenMap();
    if (!map.leaveGuard) {
      map.leaveGuard = { at: new Date().toISOString(), reason };
      saveScreenMap(map);
    }
    notes.push(`${reason}。ログインし直して、以後はリンク・ボタンを押してたどります（画面マップに覚えたので、次の crawl からは最初からそうします）`);
    await relogin();
  };
  /** 開くと別の画面に移ったリンク先（この利用者では開けない画面の候補。crawl の最後に記録する） */
  const redirects: { pattern: string; access: Omit<ScreenAccess, "at"> }[] = [];
  /** この crawl で見たフレームの名前（リンクの target がこれなら、新しいタブではなく隣のフレームに開く） */
  const frameNames = new Set<string>();
  const notes: string[] = [];
  const probes: ProbeStats = { pressed: 0, navigated: 0, opened: 0, revealed: 0 };
  /** ログインが失われてログインし直した回数と、そのきっかけになった画面（同じ画面でまた失われたら飛ばす） */
  let reseeds = 0;
  /** 直前にログインし直したときの、たどり終えた画面の数 */
  let pagesAtReseed = 0;
  const lostOn = new Set<string>();
  try {
    const origin = new URL(config.baseURL).origin;
    // from: そのリンクを見つけた画面（ダッシュボードで、どこから来たかを描く）
    // 開始位置の既定は baseURL のパス（/app/ の下で動くアプリで、サーバーの直下 / をたどらない）
    const entry = opts.start ?? entryPath();
    const queue: { path: string; from?: string }[] = [{ path: entry }];
    // 最初の 1 件は seed の再生が終わった画面に読み替えるので、入口はその次に並べる（同じ画面なら飛ばされる）
    if (startHere && !byClick) queue.push({ path: entry });
    // ログインなしの crawl: 設定したログインの場所（TRAILCACHE_LOGIN_PATH）も起点にする（入口からリンクで行けないログイン画面を画面マップに入れる）
    if (!opts.seed && !opts.start && config.loginPath && urlPattern(config.loginPath) !== urlPattern(entry)) queue.push({ path: config.loginPath });
    const visited = new Set<string>();
    let previous: string | undefined;
    while (queue.length && pages.length < opts.max) {
      let { path: target, from } = queue.shift()!;
      // リンクを押してたどるときの最初の画面: 開き直さず、今開いている画面（seed の再生が終わった画面）から始める
      if (startHere) {
        if (byClick && opts.start) notes.push(`--start ${opts.start} は使えません（URL を直接開くとログインが切れるアプリ）。seed の再生が終わった画面から始めます`);
        target = screenKey(session.page.url());
      }
      if (visited.has(urlPattern(target))) continue;
      visited.add(urlPattern(target));
      let page = session.page;
      let status = 0;
      let nav: string[] = [];
      apiErrors.length = 0;
      const blockedBefore = new Set(session.blockedNavigations);
      /** 許可していない別ドメインへ飛ばされて止めた（未ログインで別ドメインの IdP に飛ばされたなど）: 記録してたどらない */
      const blockedNow = () => {
        const blocked = [...session.blockedNavigations].filter((o) => !blockedBefore.has(o));
        if (!blocked.length) return false;
        notes.push(`${target}: ${blockedNote(blocked)}`);
        redirects.push({
          pattern: urlPattern(target),
          access: { state: "redirect", reason: `${blocked.join(", ")} に移る（通信を許可していない別ドメイン）`, to: new URL(blocked[0]).host, url: target },
        });
        return true;
      };
      try {
        // 一覧のデータが遅れて届く画面（届く前の画面を基準にすると、後から出た行のリンクを「ボタンを押したら出た」と取り違える）、
        // ログインを確かめてから移動する画面、何度も移るリダイレクト（アプリ → IdP → IdP のログイン画面）: URL と通信が落ち着くまで待つ
        if (startHere) {
          startHere = false;
          page = session.page;
          // seed の再生が終わった直後は、まだ画面ができていないことがある（ログインを確かめてから中身を出す SPA）。
          // 開き直さずに、始まっている通信が止むまで待つ（開き直すと、URL を直接開けないアプリでログインが切れる）
          const w = watchSettle(page);
          try {
            await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
            await w.settle({ max: 3_000 });
          } finally {
            w.dispose();
          }
        } else if (byClick) {
          const r = await walkTo(target);
          page = session.page;
          if (typeof r === "string") {
            notes.push(`${target}: ${r}`);
            continue;
          }
          ({ status, nav } = r);
        } else ({ status, nav } = await gotoSettled(page, target));
      } catch (err) {
        // seed でログインした後、URL を直接開いたらウィンドウが閉じた: 画面を離れるとセッションを切って閉じるアプリ
        if (opts.seed && !byClick && page.isClosed()) {
          await switchToClick(`${target} を URL で直接開くと、ウィンドウが閉じました（画面を離れるとセッションを切るアプリ）`);
          visited.delete(urlPattern(target));
          queue.unshift({ path: target, from });
          continue;
        }
        if (!blockedNow()) notes.push(`${target}: 開けません（${String((err as Error).message).split("\n")[0]}）`);
        continue;
      }
      if (blockedNow()) continue;
      const landedHref = page.url();
      const outside = notAllowedOrigin(landedHref);
      if (outside) notes.push(`${target}: ${blockedNote([outside])}`);
      // アプリ内はパス＋クエリ、別ドメインは完全な URL（画面マップではホスト付きのパターンになる）
      const landed = screenKey(landedHref);
      const external = !isAppUrl(landedHref);
      const moved = urlPattern(landed) !== urlPattern(target);
      const login = await isLoginScreen(page);
      // seed でログインしたのにログイン画面に戻された: ログインが失われている（直前に開いた画面でログアウトされた、
      // セッションが切れたなど）。このままたどるとログイン画面だけを集めるので、ログインし直してこの画面からやり直す
      if (opts.seed && moved && login) {
        visited.delete(urlPattern(target));
        // ログインした直後に入口を開いただけで、2 回続けてログインが失われた: URL を直接開くとセッションを切るアプリ
        if (!byClick && target === entry && lostOn.has(urlPattern(target))) {
          await switchToClick(`ログインした直後に ${target} を URL で直接開くと、ログイン画面に戻されました（画面を離れるとセッションを切るアプリ）`);
          queue.unshift({ path: target, from });
          continue;
        }
        if (lostOn.has(urlPattern(target))) {
          visited.add(urlPattern(target));
          notes.push(`${target}: ログインし直しても ${landed} に戻される（この seed では開けない画面）`);
          continue;
        }
        if (reseeds >= MAX_RESEEDS) {
          notes.push(`${target} → ${landed}: ログインが失われました（ログインし直しが ${MAX_RESEEDS} 回を超えたので、ここで打ち切り）`);
          break;
        }
        // ログインし直して 1 画面開いただけで、またログインが失われた: 特定の画面のせいではなく、URL を直接開くたびに
        // セッションが切れている（離れた画面が、離れるときにログアウトする）。リンクを押してたどる方式に切り替える
        if (!byClick && reseeds >= 1 && pages.length - pagesAtReseed <= 1) {
          await switchToClick(`${target} を URL で直接開くと、ログインし直した直後でもログイン画面に戻されました（画面を離れるとセッションを切るアプリ）`);
          queue.unshift({ path: target, from });
          continue;
        }
        pagesAtReseed = pages.length;
        reseeds++;
        lostOn.add(urlPattern(target));
        notes.push(`${target} → ${landed}: ログインが失われたので seed '${opts.seed}' でログインし直します${previous ? `（直前に開いた ${previous} でログアウトされた可能性）` : ""}`);
        await relogin();
        queue.unshift({ path: target, from });
        continue;
      }
      previous = landed;
      // リダイレクトされた（未ログインで /login に戻されたなど）場合は、着地した画面として扱う
      let gate = login;
      if (moved) {
        const chain = chainText(nav);
        notes.push(`${target} → ${chain.includes(" → ") ? chain.split(" → ").slice(1).join(" → ") : landed} にリダイレクト`);
        // 未ログインで入口を開いて飛ばされた先にログインの入力欄がある: そこをログイン画面として覚える（URL の形では決めない）。
        // 利用者名だけを先に入れる画面（パスワード欄がまだ無い）も、入口から飛ばされた先ならログイン画面とみなす
        if (!opts.seed && target === entry && !loadAuthGate() && (login || (await looksLikeLoginForm(page)))) {
          recordAuthGate({ pattern: urlPattern(landed), url: stableUrl(landedHref), entry: target, via: "redirect", chain: nav.map(stableUrl) });
          notes.push(`${target} を開くと ${stableUrl(landedHref)} に移るので、そこをログイン画面として覚えました`);
          gate = true;
        }
        if (!samePattern(landed, target))
          redirects.push({
            pattern: urlPattern(target),
            access: gate
              ? { state: "denied", reason: `ログインが要る（${urlPattern(landed)} に移る）`, url: target }
              : { state: "redirect", reason: `${urlPattern(landed)} に移る`, to: urlPattern(landed), url: target },
          });
        // 別ドメイン（IdP・外部サービス）の画面はたどらない（ボタンも押さない）。移ったことだけを記録する
        if (external) continue;
        if (visited.has(urlPattern(landed))) continue;
        visited.add(urlPattern(landed));
      }
      const snap = await page.locator("body").ariaSnapshot({ timeout: 5_000 }).catch(() => "");
      const parsed = parseAria(snap);
      const title = await page.title();
      // 見出しとサムネイルは、ボタンを押してみる前（開いたままの状態）で取る
      const heading = await headingOf(page);
      const shot = await thumbOf(page);
      const access = await readAccess(page, status, apiErrors);
      const links: CrawledPage["links"] = [];
      // before: その要素を出すのに先に要る操作（メニューを開くボタンを押すなど）
      // blank: 新しいタブで開くリンク（target="_blank" など）の行き先。遷移の操作に印を付ける（探索の記録と同じ遷移になる）
      const collectLinks = (found: ReturnType<typeof parseAria>["links"], blank: Set<string>, before = "", pre?: LocatorSpec) => {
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
          // 新しいタブで開くリンクは、押してたどる道にしない（リンクを押してたどるときは、行き先としても並べない）
          if (!blank.has(to.href)) addEdge(urlPattern(landed), { to: urlPattern(p), target: l.target, ...(pre ? { pre } : {}) });
          else if (byClick) continue;
          if (!visited.has(urlPattern(p))) queue.push({ path: p, from: landed });
        }
      };
      // フレームの名前を先に覚える（この画面のリンクが、中のフレームを target にしていることもある）
      const inners = await innerScreens(page);
      for (const fr of inners) if (fr.target) frameNames.add(fr.target);
      collectLinks([...parsed.links, ...(await hrefLinks(page, parsed.elements))], await newTabHrefs(page, frameNames));
      // iframe・frame の中に表示しているアプリの画面も、画面としてたどる（遷移は「iframe の中に表示」として残す）
      for (const fr of inners) {
        if (urlPattern(fr.url) === urlPattern(landed) || DANGEROUS.test(fr.url) || links.some((x) => x.to === fr.url)) continue;
        links.push({ code: `// iframe${fr.name ? `「${fr.name}」` : ""}の中に表示（中の要素は --frame で指定）`, to: fr.url, label: `iframe${fr.name ? `: ${fr.name}` : ""}` });
        if (byClick) {
          // 中の画面を単独では開けない（URL を直接開けない）ので、表示されているままを読み取る
          const inner = visited.has(urlPattern(fr.url)) ? undefined : await captureFrame(fr.frame);
          visited.add(urlPattern(fr.url));
          if (inner) {
            const innerDiff = recordCrawl([inner], { seed: opts.seed, since: opts.since });
            if (opts.events) emitMapUpdate(opts.events, innerDiff, { actor, by: "crawl", note: `${urlPattern(landed)} の iframe の中の画面を記録` });
          }
          continue;
        }
        if (!visited.has(urlPattern(fr.url))) queue.push({ path: fr.url, from: landed });
      }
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
              if (other.effect === "navigated") addEdge(pattern, { to: urlPattern(other.to), target: b.target });
              if (!visited.has(urlPattern(other.to)) && !(byClick && other.effect === "opened_tab")) queue.push({ path: other.to, from: landed });
            }
            continue;
          }
          // リンクを押してたどるとき: 前のボタンで別の画面に移っていたら、押してこの画面に戻る（URL では開き直せない）
          if (byClick && herePattern() !== pattern) {
            const back = await walkTo(landed);
            if (typeof back === "string" || herePattern() !== pattern) {
              notes.push(`${pattern}: ボタンを押した後にこの画面へ戻れないので、残りのボタンは押しません`);
              break;
            }
          }
          let publish: (v: { effect: ProbeEffect; to?: string }) => void = () => {};
          if (opts.shared && !other) opts.shared.set(key, new Promise((res) => (publish = res)));
          let r: Awaited<ReturnType<typeof probeButton>>;
          try {
            r = await probeButton(session.page, landed, b.target, { dirty: dirty && !byClick, seeded: !!opts.seed });
          } catch (err) {
            r = { effect: "error", note: String((err as Error).message).split("\n")[0] };
          }
          publish({ effect: r.effect, to: r.to });
          dirty = true;
          probes.pressed++;
          let effect = r.effect;
          if (r.effect === "logged_out") {
            notes.push(`${pattern} の「${b.target.name}」を押すとログイン画面に移ったので、以後押しません（ログインし直します）`);
            await relogin();
          } else if ((r.effect === "navigated" || r.effect === "opened_tab") && r.to) {
            r.effect === "navigated" ? probes.navigated++ : probes.opened++;
            links.push({ code: r.effect === "opened_tab" ? `${code} // 新しいページで開く` : code, to: r.to, target: b.target });
            if (r.effect === "navigated") addEdge(pattern, { to: urlPattern(r.to), target: b.target });
            // 別ウィンドウは下でその場の内容を記録する。リンクを押してたどるときは、URL で開き直さない
            if (!visited.has(urlPattern(r.to)) && !(byClick && r.effect === "opened_tab")) queue.push({ path: r.to, from: landed });
            // 開いた別ウィンドウは、その場で読み取った内容（見た目・要素）を先に記録しておく
            if (r.popup) {
              const popupDiff = recordCrawl([r.popup], { seed: opts.seed, since: opts.since });
              if (opts.events) emitMapUpdate(opts.events, popupDiff, { actor, by: "crawl", note: `${pattern} の「${b.target.name}」で開いた別ウィンドウを記録` });
            }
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
              collectLinks([...freshLinks, ...freshHref], await newTabHrefs(session.page, frameNames), `${code} `, b.target);
            }
          } else if (r.note) notes.push(`${pattern} の「${b.target.name}」: ${r.note}`);
          recordProbe(key, { at: new Date().toISOString(), effect, ...(r.to ? { to: r.to } : {}), ...(r.note ? { note: r.note } : {}) });
        }
      }
      const crawled: CrawledPage = { url: landed, title, ...(heading ? { heading } : {}), ...(gate ? { login: true } : {}), access, elements, links };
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
    const s = new BrowserSession(browser, { runDir, scenarioId: `access-${opts.seed ?? "anonymous"}`, events: new EventLog(runDir, true), baseURL: config.baseURL, loginWaitMs: LOGIN_WAIT_MS });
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
        const blockedBefore = new Set(session.blockedNavigations);
        const blocked = () => [...session.blockedNavigations].filter((o) => !blockedBefore.has(o));
        try {
          ({ status } = await gotoSettled(page, t.url));
        } catch (err) {
          access = blocked().length
            ? { state: "redirect", reason: `${blocked().join(", ")} に移る（通信を許可していない別ドメイン）`, to: new URL(blocked()[0]).host, url: t.url }
            : { state: "error", reason: String((err as Error).message).split("\n")[0].slice(0, 80), url: t.url };
          break;
        }
        if (blocked().length) {
          access = { state: "redirect", reason: `${blocked().join(", ")} に移る（通信を許可していない別ドメイン）`, to: new URL(blocked()[0]).host, url: t.url };
          break;
        }
        const to = screenKey(page.url());
        if (!samePattern(to, t.url)) {
          if (await isLoginScreen(page)) {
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
    opts.events?.emit("crawl_start", { actor, seed, start: opts.start ?? entryPath(), max });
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
  // URL を直接開けないアプリでは、ほかの利用者の画面を開き直して確かめられない（各利用者が押して行けた画面だけを記録する）
  const guarded = !!loadScreenMap().leaveGuard;
  const access =
    opts.access === false || seeds.length < 2
      ? []
      : guarded
        ? ["開けるか確認: 省略（URL を直接開くとログインが切れるアプリ。各利用者がリンク・ボタンを押して行けた画面だけを記録しました）"]
        : await crossCheck(browser, seeds, results, opts.events);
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

/** 利用者名を先に入れる二段階のログインで、パスワードの画面に進むボタン */
const NEXT_BUTTON = /^(?:次へ|次に進む|続ける|続行|next|continue)$/i;

type AriaElement = ReturnType<typeof parseAria>["elements"][number];
const nameOf = (e: AriaElement) => e.target.name ?? "";
/** 名前の短いものを優先（「ログイン」と「社内SSOでログイン」なら「ログイン」） */
const shortest = (els: AriaElement[]) => [...els].sort((a, b) => nameOf(a).length - nameOf(b).length)[0];

/** 画面のログインの入力欄とボタン（名前から推定）。パスワード欄が無ければ、利用者名を先に入れる二段階の一段目の形かを見る */
async function loginFormOf(page: Page): Promise<{ user?: AriaElement; pw?: AriaElement; button?: AriaElement; next?: AriaElement }> {
  const snap = await page.locator("body").ariaSnapshot({ timeout: 5_000 }).catch(() => "");
  const { elements } = parseAria(snap);
  const roleIs = (e: AriaElement, role: string) => e.target.by === "role" && e.target.value === role;
  const boxes = elements.filter((e) => roleIs(e, "textbox"));
  const pw = boxes.find((e) => PASSWORD_FIELD.test(nameOf(e)));
  // パスワード欄があれば、名前で分からなくてもほかの欄を利用者名とみなす。無ければ（二段階の一段目）名前で分かるものだけ
  const user = boxes.find((e) => e !== pw && USER_FIELD.test(nameOf(e))) ?? (pw ? boxes.find((e) => e !== pw) : undefined);
  const buttons = elements.filter((e) => roleIs(e, "button"));
  return { user, pw, button: shortest(buttons.filter((e) => LOGIN_BUTTON.test(nameOf(e)))), next: shortest(buttons.filter((e) => NEXT_BUTTON.test(nameOf(e)))) };
}

/** ログインの入力の形がある（パスワード欄、または利用者名の欄と「ログイン」「次へ」ボタン） */
export async function looksLikeLoginForm(page: Page): Promise<boolean> {
  if (await hasPasswordField(page)) return true;
  const f = await loginFormOf(page);
  return !!f.user && !!(f.button || f.next);
}

/** ログイン不要のトップ画面にある、ログイン画面へのリンク・ボタン */
async function loginLinkOf(page: Page): Promise<AriaElement | undefined> {
  const snap = await page.locator("body").ariaSnapshot({ timeout: 5_000 }).catch(() => "");
  const { elements } = parseAria(snap);
  return shortest(elements.filter((e) => e.target.by === "role" && (e.target.value === "link" || e.target.value === "button") && LOGIN_BUTTON.test(nameOf(e)) && !DANGEROUS.test(nameOf(e))));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * ログイン済みの seed を LLM なしで作る。
 *   1. ログイン画面を探す: URL の形では決めず、入口（--path、無ければ TRAILCACHE_LOGIN_PATH、無ければ baseURL のパス）を開いて飛ばされた先を見る。入口がログイン不要のトップ画面なら、
 *      そこのログインへのリンクを 1 回だけ押す。どちらでもなければ /login を開く
 *      （記録した操作はそのまま seed になる。入口を開くところから記録するので、毎回変わる URL ― SSO の state、;jsessionid= ― を直接開かない）
 *   2. 利用者名・パスワードの欄とログインボタンを名前から推定して操作する（利用者名 → 次へ → パスワード の二段階にも対応）
 *   3. アプリのドメインに戻り、ログイン画面でなくなったら save-seed し、ログイン画面の場所を画面マップに覚える（crawl の判定に使う）
 * 推定できない画面は失敗と理由（reason）を返す（trailcache seed-login --run なら、その理由を添えて探索担当にログインを任せる。service.ts の loginTask）。
 */
export async function seedLogin(
  browser: Browser,
  opts: { name: string; user: string; password: string; path?: string; covers?: string },
): Promise<{ ok: boolean; text: string; reason?: string; from?: string; to?: string }> {
  const runDir = path.resolve(".trailcache", "seed-login");
  const newSession = async () => {
    const s = new BrowserSession(browser, { runDir, scenarioId: `seed-login-${opts.name}`, events: new EventLog(runDir, true), baseURL: config.baseURL, loginWaitMs: LOGIN_WAIT_MS });
    await s.start();
    // 同じ ID で同時にログインしない設定: この利用者を使う番を取る（探索などが使っていれば、終わるまで待つ）
    if (config.exclusiveLogin) busy = await s.holdLogin(`id:${opts.user}`);
    return s;
  };
  let busy: string | undefined;
  let session = await newSession();
  const tried: string[] = [];
  const fail = (why: string) => {
    const reason = tried.length ? `${why}（ログイン画面を探して開いた場所: ${tried.join("、")}）` : why;
    return { ok: false, reason, text: `seed '${opts.name}' を推定では作れません: ${reason}` };
  };
  try {
    if (busy) return fail(busy);
    const step = async (name: string, input: Record<string, unknown>) => {
      const r = await session.execute(name, { ...input, step: 0 });
      if (!r.ok) throw new Error(r.text.split("\n").slice(0, 3).join(" "));
    };
    /**
     * 再生でも待つ画面（seed の操作の番号 → 画面）。ログインを確かめてから JS で移るアプリでは、入口を開いた直後にはまだログイン画面が無い。
     * 記録した操作だけを再生すると入力欄が見つからないので、画面が移った操作に「この画面になるまで待つ」を付ける
     */
    const waits = new Map<number, string>();
    const waitKey = (href: string) => {
      const u = new URL(stableUrl(href), config.baseURL);
      return isAppUrl(u.href) ? u.pathname : u.host + u.pathname;
    };
    /** 操作して、URL と通信が落ち着くまで待つ（リダイレクトの連鎖・ログインを確かめてからの移動も待つ）。通った URL を返す */
    const settled = async (name: string, input: Record<string, unknown>) => {
      const w = watchSettle(session.page);
      const before = name === "goto" ? "" : urlPattern(screenKey(session.page.url()));
      try {
        await step(name, input);
        await w.settle();
        const after = urlPattern(screenKey(session.page.url()));
        const moved = name === "goto" ? after !== urlPattern(String(input.path)) : after !== before;
        if (moved) waits.set(session.steps.length - 1, waitKey(session.page.url()));
        return [...w.nav];
      } finally {
        w.dispose();
      }
    };
    const blocked = () => {
      const origins = new Set([...session.blockedNavigations, notAllowedOrigin(session.page.url())].filter(Boolean));
      return origins.size ? blockedNote([...origins]) : "";
    };
    const where = () => (/^https?:/i.test(session.page.url()) ? stableUrl(session.page.url()) : `開けなかった画面（${session.page.url()}）`);
    const ready = (f: Awaited<ReturnType<typeof loginFormOf>>) => !!f.user && !!(f.pw ? f.button ?? f.next : f.next ?? f.button);

    // 1. ログイン画面を探す
    // 場所を明示した（--path・TRAILCACHE_LOGIN_PATH）ときは、そこだけを見る（リンクを押す・よくある場所を開く、の推定をしない）
    const explicit = opts.path ?? config.loginPath;
    const entry = explicit ?? entryPath();
    /** 入口からログイン画面に行けないときに試す、よくある場所（baseURL のフォルダーの下の login） */
    const guess = `${basePath()}login`;
    let nav = await settled("goto", { path: entry, intent: "アプリの入口を開く（未ログインならログイン画面に移る）" });
    if (blocked()) return fail(blocked());
    let via: "redirect" | "link" | "direct" = urlPattern(screenKey(session.page.url())) === urlPattern(entry) ? "direct" : "redirect";
    tried.push(via === "direct" ? entry : `${entry} → ${where()}`);
    let form = await loginFormOf(session.page);
    if (!explicit && !ready(form)) {
      // 入口がログイン不要のトップ画面: そこのログインへのリンク・ボタンを 1 回だけ押す
      const link = await loginLinkOf(session.page);
      if (link) {
        nav = [...nav, ...(await settled("act", { target: link.target, action: "click", intent: `${nameOf(link)}を押す` }))];
        if (blocked()) return fail(blocked());
        via = "link";
        tried.push(`「${nameOf(link)}」→ ${where()}`);
        form = await loginFormOf(session.page);
      }
      if (!ready(form)) {
        // 最後の手: よくある場所（baseURL のフォルダーの下の login。/login、/app/login）を直接開く。入口から辿った記録は使わないので、ブラウザごとやり直す
        await session.stop();
        session = await newSession();
        waits.clear();
        nav = await settled("goto", { path: guess, intent: "ログイン画面を開く" });
        via = "direct";
        tried.push(urlPattern(screenKey(session.page.url())) === urlPattern(guess) ? guess : `${guess} → ${where()}`);
        form = await loginFormOf(session.page);
      }
    }
    const loginAt = session.page.url();
    const loginPatterns = new Set([urlPattern(screenKey(loginAt))]);

    // 2. 入力してログインする
    if (!form.user || !(form.pw ? form.button ?? form.next : form.next ?? form.button))
      return fail(
        `${where()} で${[!form.user && "利用者名の欄", !form.pw && !form.next && "パスワードの欄（または「次へ」ボタン）", form.pw && !form.button && !form.next && "ログインボタン"].filter(Boolean).join("・")}が見つからない`,
      );
    const user = form.user;
    await step("act", { target: user.target, action: "fill", value: opts.user, intent: `${nameOf(user)}を入力` });
    if (!form.pw) {
      // 二段階（利用者名 → 次へ → パスワード）。IdP では次の画面の URL が変わることもある
      const next = (form.next ?? form.button)!;
      await settled("act", { target: next.target, action: "click", intent: `${nameOf(next)}を押す` });
      form = await loginFormOf(session.page);
      loginPatterns.add(urlPattern(screenKey(session.page.url())));
      if (!form.pw) return fail(`${where()} で利用者名を入れて「${nameOf(next)}」を押しても、パスワードの欄が出ない`);
    }
    const pw = form.pw!;
    const button = (form.button ?? form.next)!;
    if (!button) return fail(`${where()} でログインボタンが見つからない`);
    await step("act", { target: pw.target, action: "fill", value: opts.password, intent: `${nameOf(pw)}を入力` });
    // ログイン画面に最初からお知らせ（role=alert）があるなら、エラー表示での打ち切りは使わない
    const alerts = () => session.page.getByRole("alert").filter({ hasText: /\S/ });
    const alertBefore = (await alerts().count()) > 0;
    const w = watchSettle(session.page);
    let done = false;
    try {
      await step("act", { target: button.target, action: "click", intent: `${nameOf(button)}を押す` });
      // 3. ログインが済んだ = アプリのドメインに戻り、ログイン画面でなくなった（パスワード欄が無く、ログイン画面の場所から離れたか入力欄が消えた）。
      // URL が変わったかだけで決めると、IdP の中で画面が進んだだけ（ID → パスワード → 同意）でも済んだとみなしてしまう
      const loggedIn = async () => {
        const href = session.page.url();
        if (!isAppUrl(href) || (await hasPasswordField(session.page))) return false;
        if (!loginPatterns.has(urlPattern(screenKey(href)))) return true;
        return !(await toLocator(session.page, user.target).first().isVisible().catch(() => false));
      };
      // 応答の遅いアプリ向けに長め。エラー表示（role=alert）が出たら、少しだけ様子を見て打ち切る（表示と遷移が同時に起きることもある）
      const deadline = Date.now() + 15_000;
      let alertAt = 0;
      while (Date.now() < deadline && !session.page.isClosed()) {
        // ログインすると業務の画面が別ウィンドウで開くアプリ: 押した少し後に開いたウィンドウも追う（seed はそのウィンドウで終わる）
        await session.followLatePages();
        if (await loggedIn()) {
          done = true;
          break;
        }
        if (!alertBefore && !alertAt && (await alerts().first().isVisible().catch(() => false))) alertAt = Date.now();
        if (alertAt && Date.now() - alertAt > 1_000) break;
        await sleep(200);
      }
      // ログイン後のリダイレクト（IdP → /callback → /）が終わるまで待つ
      if (done) await w.settle();
      nav = [...nav, ...w.nav];
    } finally {
      w.dispose();
    }
    if (!done) {
      const alert = await alerts().first().textContent({ timeout: 500 }).catch(() => null);
      const stay = isAppUrl(session.page.url()) ? `${where()} のまま` : `アプリに戻らない（${where()}）`;
      return fail(`ログインボタンを押しても ${stay}${alert ? `（画面の表示: ${alert.trim()}）` : ""}`);
    }
    // 二段階認証（メールの確認コードなど）の画面に移っただけなら、ログインは済んでいない。
    // 確認コードは毎回変わるので、記録した操作の再生（seed）では通れない
    const extra = await extraAuthStep(session.page);
    if (extra) return fail(`パスワードの後に追加の認証を求められた（${new URL(session.page.url()).pathname}。${extra}）。確認コードは毎回変わるので、seed の再生ではログインできない`);
    const r = await session.execute("save-seed", { name: opts.name, covers: [opts.covers ?? `${opts.name}でログイン済み`], intent: "ログイン済みの状態を seed にする" });
    if (!r.ok) return fail(r.text);
    const saved = getSeed(opts.name);
    if (saved && waits.size) {
      for (const [i, p] of waits) if (saved.steps[i]) saved.steps[i].waitAfter = p;
      saveSeed(saved);
    }
    // ログイン画面の場所を覚える（crawl・アクセス確認が、別ドメインや /auth/…/login.jsp のような場所でもログイン画面と分かるように）。
    // 入口そのものがログイン画面（direct）なら覚えない: ログイン後に同じ場所が業務の画面になるので、場所では判定できない
    if (via !== "direct") recordAuthGate({ pattern: urlPattern(screenKey(loginAt)), url: stableUrl(loginAt), entry, via, chain: chainText(nav).split(" → ") });
    const landed = screenKey(session.page.url());
    // ログアウトの操作を覚えていれば、ここで押して確かめる（このセッションはどのみち閉じる。ログインしたまま残さない）
    const logoutNote = await session.verifyLogout().catch(() => undefined);
    return {
      ok: true,
      text: `seed '${opts.name}' を作成（ログイン画面: ${via === "direct" ? stableUrl(loginAt) : chainText(nav.slice(0, nav.indexOf(loginAt) + 1 || undefined))}。${opts.user} でログイン → ${urlPattern(landed)}。covers: ${opts.covers ?? `${opts.name}でログイン済み`}。LLM 不使用）${logoutNote ? `\n${logoutNote}` : ""}`,
      from: urlPattern(screenKey(loginAt)),
      to: urlPattern(landed),
    };
  } catch (err) {
    return fail(String((err as Error).message));
  } finally {
    await session.stop();
  }
}
