import type { Frame, Page, Request } from "@playwright/test";
import { appLocation, config, hashRoute } from "./config.ts";
import { loadScreenMap, saveScreenMap, urlPattern, type AuthGate } from "./screen-map.ts";

/**
 * ログイン画面の場所と、画面が落ち着くまでの待ち方（LLM なし）。
 *
 * ログイン画面の URL はアプリによってまちまち（/login、/auth/login/portal/login.jsp;jsessionid=…、別ドメインの IdP など）なので、
 * URL の形では決めない。未ログインでアプリの入口（/）を開いて「飛ばされた先」をログイン画面として覚え（AuthGate。画面マップに保存）、
 * 以後はその場所かどうか・パスワード欄があるかで判定する。
 */

const appOrigin = () => new URL(config.baseURL).origin;

/** 画面マップに入れる URL の書き方: アプリ内はパス＋クエリ、別オリジンは完全な URL（urlPattern がホストを残す） */
export function screenKey(href: string): string {
  try {
    const u = new URL(href);
    return u.origin === appOrigin() ? appLocation(u) : u.origin + appLocation(u);
  } catch {
    return href;
  }
}

export const isAppUrl = (href: string): boolean => {
  try {
    return new URL(href).origin === appOrigin();
  } catch {
    return false;
  }
};

/**
 * 毎回変わる値（SSO の state・nonce、JSP の ;jsessionid=、CSRF トークンなど）を URL から外す。
 * ログイン画面の URL を覚えるとき・案内に出すときに使う（この URL を直接開く操作は記録しない。入口から開き直す）
 */
export function stableUrl(href: string): string {
  try {
    const u = new URL(href, config.baseURL);
    u.pathname = u.pathname.replace(/;[^/]*/g, "");
    u.search = "";
    // ハッシュで画面を切り替えるアプリは、ハッシュも場所に含める（中のクエリは外す）
    const route = hashRoute(u.hash, false);
    u.hash = "";
    return isAppUrl(u.href) ? u.pathname + route : u.origin + u.pathname + route;
  } catch {
    return href;
  }
}

const SETTLE_TYPES = new Set(["document", "fetch", "xhr", "script"]);
/** これより長く応答の無い通信は、待たない（ロングポーリング・SSE など。画面が落ち着いたかの判定から外す） */
const LONG_REQUEST_MS = 6_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 操作の前に呼び、操作の後に settle() で「URL が変わらなくなり、通信が止んだ」まで待つ。
 *   - リダイレクトの連鎖（アプリ → IdP → IdP のログイン画面）を最後まで待つ（nav に通った URL が残る）
 *   - 画面を出した後に /api/me などでログインを確かめてから JS で移動するアプリも、その通信が終わるまで待つ
 * 固定の待ち時間（networkidle 3 秒）では、確認の遅いアプリで移動する前の画面を記録してしまうため
 */
export function watchSettle(page: Page): { settle(o?: { quiet?: number; max?: number }): Promise<void>; nav: string[]; dispose(): void } {
  const pending = new Map<Request, number>();
  const nav: string[] = [];
  const push = (u: string) => {
    if (/^https?:/i.test(u) && nav[nav.length - 1] !== u) nav.push(u);
  };
  const onRequest = (r: Request) => {
    if (SETTLE_TYPES.has(r.resourceType())) pending.set(r, Date.now());
    // HTTP のリダイレクト（302）の途中の URL は画面にならない（framenavigated が出ない）ので、画面の要求から拾う
    try {
      if (r.isNavigationRequest() && r.frame() === page.mainFrame()) push(r.url());
    } catch {}
  };
  const onDone = (r: Request) => void pending.delete(r);
  const onNav = (f: Frame) => {
    if (f === page.mainFrame()) push(f.url());
  };
  page.on("request", onRequest);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);
  page.on("framenavigated", onNav);
  return {
    nav,
    async settle(o = {}) {
      const quiet = o.quiet ?? 500;
      const max = o.max ?? 10_000;
      const start = Date.now();
      let url = page.url();
      let calm = Date.now();
      while (Date.now() - start < max && !page.isClosed()) {
        await sleep(100);
        const now = Date.now();
        const busy = [...pending.values()].some((t) => now - t < LONG_REQUEST_MS);
        if (page.url() !== url || busy) {
          url = page.url();
          calm = now;
          continue;
        }
        if (now - calm >= quiet) break;
      }
      await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
    },
    dispose() {
      page.off("request", onRequest);
      page.off("requestfinished", onDone);
      page.off("requestfailed", onDone);
      page.off("framenavigated", onNav);
    },
  };
}

/** 開いて、落ち着くまで待つ。戻り値は文書の HTTP ステータス（取れなければ 0）と通った URL */
export async function gotoSettled(page: Page, url: string, o: { timeout?: number; max?: number } = {}): Promise<{ status: number; nav: string[] }> {
  const w = watchSettle(page);
  try {
    const res = await page.goto(url, { timeout: o.timeout ?? 15_000 });
    await w.settle({ max: o.max });
    return { status: res?.status() ?? 0, nav: [...w.nav] };
  } finally {
    w.dispose();
  }
}

/** 見えているパスワード欄がある（iframe の中も見る） */
export async function hasPasswordField(page: Page): Promise<boolean> {
  for (const f of page.frames()) {
    const n = await f
      .locator("input[type=password]")
      .filter({ visible: true })
      .count()
      .catch(() => 0);
    if (n > 0) return true;
  }
  return false;
}

/** 覚えたログイン画面（画面マップの authGate） */
export function loadAuthGate(): AuthGate | undefined {
  return loadScreenMap().authGate;
}

/** ログイン画面の場所を覚える（seed-login で入口から飛ばされた先、未ログインの crawl で入口から飛ばされた先） */
export function recordAuthGate(g: Omit<AuthGate, "at">): void {
  const map = loadScreenMap();
  const same = map.authGate && map.authGate.pattern === g.pattern && map.authGate.entry === g.entry && map.authGate.via === g.via;
  if (same) return;
  map.authGate = { ...g, at: new Date().toISOString() };
  saveScreenMap(map);
}

/** URL（完全な URL でもよい）が、覚えたログイン画面か */
export function isGateUrl(href: string, gate = loadAuthGate()): boolean {
  return !!gate && urlPattern(screenKey(new URL(href, config.baseURL).href)) === gate.pattern;
}

/**
 * ログイン画面か。手掛かりは「覚えたログイン画面の場所」と「見えているパスワード欄」。
 * 利用者名だけを先に入れる二段階の画面（パスワード欄がまだ無い）は、覚えた場所でだけ分かる
 */
export async function isLoginScreen(page: Page, gate = loadAuthGate()): Promise<boolean> {
  if (isGateUrl(page.url(), gate)) return true;
  return hasPasswordField(page);
}

/**
 * 探索で通信を許可していない別ドメインの画面なら、そのオリジン（違えば空文字）。
 * Playwright の route は HTTP リダイレクト（302）の行き先を止めないので、別ドメインの IdP の画面までは開けてしまう。
 * そこで入力して送る要求は止められるので、画面に着いた時点で案内する
 */
export function notAllowedOrigin(href: string): string {
  try {
    const u = new URL(href);
    if (!/^https?:$/.test(u.protocol) || u.origin === appOrigin() || config.allowedOrigins.includes(u.origin)) return "";
    return u.origin;
  } catch {
    return "";
  }
}

/** 通信が許可されていない別ドメインへの移動を止めたときの案内 */
export const blockedNote = (origins: string[]) =>
  `${origins.join(", ")} への移動を止めました（探索で通信を許可していない別ドメイン）。ログイン画面などアプリが使う別ドメインなら、環境変数 TRAILCACHE_ALLOWED_ORIGINS=${origins.join(",")} を設定してやり直してください`;
