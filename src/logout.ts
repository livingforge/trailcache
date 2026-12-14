import type { Page } from "@playwright/test";
import { toLocator, type LocatorSpec } from "./locator.ts";

/**
 * ログアウトの操作（LLM なし）。
 *   - findLogout: ログイン後の画面から、ログアウトに見えるリンク・ボタンを名前で見つける（seed に覚える）
 *   - pressLogout: 覚えた操作を押す（探索・クロール・seed の確認の終わり。設定で選んだときだけ）
 * 既定はログアウトしない（ブラウザを閉じるだけ）。同じ ID の同時ログインを断るアプリ・ログイン中の数に上限があるアプリでは、
 * 閉じただけだとサーバー側にセッションが残り、次のログインが「ログイン中」と扱われる。TRAILCACHE_LOGOUT=1（seed ごとの logoutOnEnd）で選ぶ
 */
const LOGOUT_NAME = /ログアウト|サインアウト|ログオフ|log\s*-?\s*out|sign\s*-?\s*out|log\s*-?\s*off/i;
const ROLES = ["link", "button", "menuitem"] as const;

/** ページ（とその直下の iframe・frame）から、ログアウトに見える、見えている要素を探す */
export async function findLogout(page: Page): Promise<LocatorSpec | undefined> {
  for (const role of ROLES) {
    const loc = page.getByRole(role, { name: LOGOUT_NAME }).filter({ visible: true });
    if ((await loc.count().catch(() => 0)) === 0) continue;
    const name = await accessibleName(loc.first());
    if (name) return { by: "role", value: role, name };
  }
  // フレームで組んだ画面（ヘッダーのフレームにログアウトがある）: 直下のフレームの中も見る
  for (const f of page.frames()) {
    if (f.parentFrame() !== page.mainFrame()) continue;
    const frame = await f
      .frameElement()
      .then((el) => el.evaluate((e) => ((x: Element) => ({ title: x.getAttribute("title"), name: x.getAttribute("name"), id: x.id }))(e as unknown as Element)))
      .catch(() => undefined);
    const frameSpec: LocatorSpec | undefined = frame?.title
      ? { by: "title", value: frame.title }
      : frame?.name
        ? { by: "css", value: `[name="${frame.name}"]` }
        : frame?.id
          ? { by: "css", value: `#${frame.id}` }
          : undefined;
    if (!frameSpec) continue;
    for (const role of ROLES) {
      const loc = f.getByRole(role, { name: LOGOUT_NAME }).filter({ visible: true });
      if ((await loc.count().catch(() => 0)) === 0) continue;
      const name = await accessibleName(loc.first());
      if (name) return { by: "role", value: role, name, frame: frameSpec };
    }
  }
  return undefined;
}

/** 要素のアクセシブルな名前（ariaSnapshot の 1 行目: - link "ログアウト"） */
async function accessibleName(loc: ReturnType<Page["locator"]>): Promise<string | undefined> {
  const snap = await loc.ariaSnapshot({ timeout: 2_000 }).catch(() => "");
  const m = /^- \w+ "((?:[^"\\]|\\.)*)"/.exec(snap);
  return m ? m[1].replace(/\\(.)/g, "$1") : undefined;
}

/**
 * ログアウトの操作を押す。要素が無ければ（すでにログアウト済み・別の画面）何もしないで false。
 * 確認ダイアログ（「ログアウトしますか？」）は、呼び出し側が OK にしておく。押した後は、画面の移動が落ち着くまで少し待つ
 */
export async function pressLogout(page: Page, target: LocatorSpec): Promise<boolean> {
  if (page.isClosed()) return false;
  const loc = toLocator(page, target);
  if ((await loc.count().catch(() => 0)) === 0) return false;
  try {
    await loc.first().click({ timeout: 3_000 });
  } catch {
    return false;
  }
  if (!page.isClosed()) {
    await page.waitForLoadState("load", { timeout: 5_000 }).catch(() => {});
    await page.waitForTimeout(300).catch(() => {});
  }
  return true;
}
