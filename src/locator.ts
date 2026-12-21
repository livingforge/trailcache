import type { FrameLocator, Locator, Page } from "@playwright/test";
import { z } from "zod";

/**
 * エージェントが要素を指定するための構造化ロケーター。
 * - MCP の一時的な ref（e123）ではなく、そのままテストコードに書ける形で指定させる
 * - 同じ指定から「実際の Locator」と「コード文字列」を決定的に作るので、探索で動いたものが生成コードでも動く
 * - iframe の中の要素は frame（iframe 要素の指定）を付ける: page.getByTitle('…').contentFrame().getByRole(…)
 */
const LocatorBaseZ = z.object({
  by: z.enum(["role", "text", "label", "placeholder", "testid", "title", "css"]),
  value: z
    .string()
    .describe("by=role ならロール名(button/link/heading/textbox/combobox/row/article...)、それ以外は検索文字列"),
  name: z.string().optional().describe("by=role のときの accessible name"),
  exact: z.boolean().optional(),
  nth: z.number().int().optional().describe("複数一致時の0始まりインデックス（最後の手段）"),
});

/** iframe 要素の指定。入れ子の iframe は frame に外側の iframe を書く */
const FrameZ = LocatorBaseZ.extend({
  frame: LocatorBaseZ.optional().describe("入れ子の iframe の場合、外側の iframe 要素"),
});

export const LocatorZ = LocatorBaseZ.extend({
  within: LocatorBaseZ.optional().describe("親要素での絞り込み（同名要素が複数あるときに推奨）"),
  frame: FrameZ.optional().describe("要素が iframe の中にある場合、その iframe 要素（例: by=title value=配送日時の指定）。snapshot の「iframe の中」に指定方法が出る"),
});

export type LocatorSpec = z.infer<typeof LocatorBaseZ> & { within?: LocatorSpec; frame?: LocatorSpec };

export const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'`;

/** 指定 → コード文字列。root はページの変数名（新しいタブは page1, page2 …） */
export function toCode(spec: LocatorSpec, root = "page"): string {
  let base = root;
  if (spec.frame) base = `${toCode(spec.frame, root)}.contentFrame()`;
  if (spec.within) base = toCode(spec.within, base);
  const exact = spec.exact ? ", { exact: true }" : "";
  let expr: string;
  switch (spec.by) {
    case "role": {
      const opts: string[] = [];
      if (spec.name) opts.push(`name: ${q(spec.name)}`);
      if (spec.exact) opts.push("exact: true");
      expr = `${base}.getByRole(${q(spec.value)}${opts.length ? `, { ${opts.join(", ")} }` : ""})`;
      break;
    }
    case "text":
      expr = `${base}.getByText(${q(spec.value)}${exact})`;
      break;
    case "label":
      expr = `${base}.getByLabel(${q(spec.value)}${exact})`;
      break;
    case "placeholder":
      expr = `${base}.getByPlaceholder(${q(spec.value)}${exact})`;
      break;
    case "testid":
      expr = `${base}.getByTestId(${q(spec.value)})`;
      break;
    case "title":
      expr = `${base}.getByTitle(${q(spec.value)}${exact})`;
      break;
    case "css":
      expr = `${base}.locator(${q(spec.value)})`;
      break;
  }
  return spec.nth !== undefined ? `${expr}.nth(${spec.nth})` : expr;
}

type Root = Page | Locator | FrameLocator;

export function toLocator(root: Root, spec: LocatorSpec): Locator {
  let base: Root = root;
  if (spec.frame) base = toLocator(root, spec.frame).contentFrame();
  if (spec.within) base = toLocator(base, spec.within);
  const exact = spec.exact ? { exact: true } : undefined;
  let loc: Locator;
  switch (spec.by) {
    case "role":
      // 「link name=詳細を見る」「link[name="..."]」のような値は Playwright が独自構文として解釈して動いてしまい、
      // 生成コードに不自然なロケーターが残る。ロール名だけを受け付け、正しい書き方を返す
      if (!/^[a-z]+$/.test(spec.value))
        throw new Error(`role の値はロール名だけ（例: role=link name=詳細を見る。name は別のキー）。受け取った値: "${spec.value}"`);
      loc = base.getByRole(spec.value as Parameters<Page["getByRole"]>[0], {
        ...(spec.name ? { name: spec.name } : {}),
        ...(spec.exact ? { exact: true } : {}),
      });
      break;
    case "text":
      loc = base.getByText(spec.value, exact);
      break;
    case "label":
      loc = base.getByLabel(spec.value, exact);
      break;
    case "placeholder":
      loc = base.getByPlaceholder(spec.value, exact);
      break;
    case "testid":
      loc = base.getByTestId(spec.value);
      break;
    case "title":
      loc = base.getByTitle(spec.value, exact);
      break;
    case "css":
      loc = base.locator(spec.value);
      break;
  }
  return spec.nth !== undefined ? loc.nth(spec.nth) : loc;
}

/** 指定 → CLI での書き方（例: title=配送日時の指定 / role=button "name=カート 3" exact） */
export function toCli(spec: LocatorSpec): string {
  // 空白を含む値はそのキーだけ単引用符で囲む（--frame "…" の中にも書けるように）
  const kv = (k: string, v: string) => (/\s/.test(v) ? `'${k}=${v}'` : `${k}=${v}`);
  const parts = [kv(spec.by, spec.value)];
  if (spec.name) parts.push(kv("name", spec.name));
  if (spec.exact) parts.push("exact");
  if (spec.nth !== undefined) parts.push(`nth=${spec.nth}`);
  return parts.join(" ");
}

// ---- 時間の経過を待つ手順（探索の wait）の記録 ----

/** 記録した wait のコード（await page.waitForTimeout(70_000); …）の待ち時間（ミリ秒）。wait の記録でなければ undefined */
export function waitMs(code: string): number | undefined {
  const m = code.match(/^\s*await [\w$]+\.waitForTimeout\(([\d_]+)\);/);
  return m ? Number(m[1].replace(/_/g, "")) : undefined;
}

/** ミリ秒をコードに書く形（10 秒以上は 70_000 のように区切る） */
export const fmtMs = (ms: number) => (ms >= 10_000 ? String(ms).replace(/\B(?=(\d{3})+$)/g, "_") : String(ms));

/** wait の合計（ミリ秒）があるテストの制限時間: 待つ分 + ふつうのテストの制限時間（30 秒）+ 余裕 30 秒 */
export const waitTimeout = (waited: number) => fmtMs(waited + 60_000);
