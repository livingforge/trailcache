import fs from "node:fs";
import path from "node:path";

/**
 * 対象アプリのソースから、探索の手掛かりになる情報を静的に抜き出す（LLM なし・正規表現ベース）。
 *   ルーティング / data-testid / aria-label / label / button / 見出し / placeholder / 外部 URL
 * 探索担当はこれを「どの画面に何があるか」の初期知識として使う（記録されるのは実際に操作・検証できたものだけ）。
 * フレームワークの解析はしない簡易版なので、取りこぼし・誤検出はありうる。
 */

const EXTS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".vue", ".svelte", ".html", ".htm"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".next", ".nuxt", "coverage", ".git", "out"]);
const MAX_FILES = 400;
const MAX_FILE_BYTES = 400_000;

type Kind = "routes" | "testid" | "aria-label" | "label" | "button" | "heading" | "placeholder" | "external" | "new-window" | "dialog" | "iframe";
const ORDER: Kind[] = ["routes", "testid", "label", "button", "heading", "aria-label", "placeholder", "new-window", "dialog", "iframe", "external"];

const dynamic = (s: string) => /\$\{|\{\{|\{[a-z]/i.test(s);
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

export function extractFromText(text: string): Record<Kind, string[]> {
  const found: Record<Kind, Set<string>> = Object.fromEntries(ORDER.map((k) => [k, new Set<string>()])) as never;
  const add = (k: Kind, v: string | undefined) => {
    const c = clean(v ?? "");
    if (c && c.length <= 60) found[k].add(c);
  };
  // ルート: 引用符で囲まれた "/xxx" （${...} は :param に置き換え）。拡張子付き（静的ファイル）は除く
  for (const m of text.matchAll(/["'`](\/[A-Za-z0-9_\-/:.$\{\}]*)["'`]/g)) {
    const r = m[1].replace(/\$\{[^}]*\}/g, ":param");
    if (/\.[a-z0-9]{1,5}$/i.test(r) || r.startsWith("//") || /[{}$]/.test(r)) continue;
    add("routes", r);
  }
  for (const m of text.matchAll(/data-testid=\{?["'`]([^"'`]+)["'`]/g)) if (!dynamic(m[1])) add("testid", m[1]);
  for (const m of text.matchAll(/aria-label=\{?["'`]([^"'`]+)["'`]/g)) if (!dynamic(m[1])) add("aria-label", m[1]);
  for (const m of text.matchAll(/placeholder=\{?["'`]([^"'`]+)["'`]/g)) if (!dynamic(m[1])) add("placeholder", m[1]);
  for (const m of text.matchAll(/<label\b[^>]*>\s*([^<]+?)\s*</g)) if (!dynamic(m[1])) add("label", m[1]);
  for (const m of text.matchAll(/<button\b[^>]*>\s*([^<]+?)\s*<\/button>/g)) if (!dynamic(m[1])) add("button", m[1]);
  for (const m of text.matchAll(/<h[1-3]\b[^>]*>\s*([^<]+?)\s*<\/h[1-3]>/g)) if (!dynamic(m[1])) add("heading", m[1]);
  // 新しいタブ・ウィンドウで開くもの（target="_blank" のリンク、window.open）
  for (const m of text.matchAll(/<a\b([^>]*\btarget=["']_blank["'][^>]*)>\s*([^<]*?)\s*</g)) {
    const href = m[1].match(/href=["'`]([^"'`]+)["'`]/)?.[1];
    add("new-window", `${dynamic(m[2]) ? "(リンク)" : m[2]}${href ? ` → ${href.replace(/\$\{[^}]*\}/g, ":param")}` : ""}`);
  }
  for (const m of text.matchAll(/window\.open\(\s*["'`]([^"'`]+)["'`]/g)) add("new-window", `window.open → ${m[1].replace(/\$\{[^}]*\}/g, ":param")}`);
  // ブラウザ標準のダイアログ（文言の ${...} は … にする）
  for (const m of text.matchAll(/\b(confirm|alert|prompt)\(\s*(["'`])((?:(?!\2).)*)\2/g)) add("dialog", `${m[1]}「${m[3].replace(/\$\{[^}]*\}/g, "…")}」`);
  for (const m of text.matchAll(/<iframe\b([^>]*)>/g)) {
    const title = m[1].match(/title=["']([^"']+)["']/)?.[1];
    const src = m[1].match(/src=["'`]([^"'`]+)["'`]/)?.[1];
    add("iframe", `${title ? `title=${title}` : "(title なし)"}${src ? ` src=${src.replace(/\$\{[^}]*\}/g, "…")}` : ""}`);
  }
  for (const m of text.matchAll(/https?:\/\/[^\s"'`<>)]+/g)) {
    if (/localhost|127\.0\.0\.1|w3\.org|schema\.org|example\.com\/?$/.test(m[0])) continue;
    add("external", m[0]);
  }
  return Object.fromEntries(ORDER.map((k) => [k, [...found[k]]])) as Record<Kind, string[]>;
}

function walk(dir: string, out: string[]): void {
  if (out.length >= MAX_FILES || !fs.existsSync(dir)) return;
  const st = fs.statSync(dir);
  if (st.isFile()) {
    out.push(dir);
    return;
  }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= MAX_FILES) return;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(p, out);
    } else if (EXTS.has(path.extname(e.name)) && fs.statSync(p).size <= MAX_FILE_BYTES) out.push(p);
  }
}

/** ソースディレクトリ（複数可）→ Markdown。何も見つからなければ空文字 */
export function extractSourceHints(dirs: string[], max = 4000): string {
  const files: string[] = [];
  for (const d of dirs) walk(path.resolve(d), files);
  const sections: string[] = [];
  for (const f of files) {
    const hits = extractFromText(fs.readFileSync(f, "utf8"));
    const lines = ORDER.filter((k) => hits[k].length).map((k) => `- ${k}: ${hits[k].join(", ")}`);
    if (lines.length) sections.push(`### ${path.relative(process.cwd(), f).replace(/\\/g, "/")}\n${lines.join("\n")}`);
  }
  const md = sections.join("\n");
  return md.length > max ? md.slice(0, max) + "\n…(省略)" : md;
}
