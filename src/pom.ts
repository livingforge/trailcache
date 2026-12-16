import { scrubCode } from "./secrets.ts";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import { q, toCode, type LocatorSpec } from "./locator.ts";
import { loadScreenMap, saveScreenMap, urlPattern, type ScreenMap } from "./screen-map.ts";
import type { RecordedStep } from "./schema.ts";

/**
 * Page Object の生成（LLM なし・決定的）。画面マップの「検証済み」ロケーターから tests/pages/*.page.ts を作り、
 * ドラフトテストのロケーター（探索で記録したコード）を Page Object のメンバーに置き換える。
 *   - 画面ごとに 1 クラス（/login → LoginPage、/products/:id → ProductsDetailPage）
 *   - 一覧の中の要素（article / row / listitem の中のボタンなど）は、親の名前を引数に取るメソッドにまとめる
 *       page.getByRole('article', { name: 'ワイヤレスイヤホン' }).getByRole('button', { name: 'カートに追加' })
 *       → productsPage.カートに追加Button('ワイヤレスイヤホン')
 * メンバー名は accessible name（日本語のままでよい）+ 役割。同じ名前の要素を区別するため、
 *   - 親要素で絞り込んだもの（within）は親の名前を頭に付ける: navigation「グローバル」の中のリンク「カート」→ グローバルカートLink
 *   - 完全一致（exact）は Exact、n 番目（nth）は Nth<n> を末尾に付ける
 * 生成物は画面マップから毎回作り直すが、一度決めたメンバー名は画面マップに保存して変えない
 * （要素が増えて名前が衝突しても、既存テストの参照を壊さない）。付け直すときは trailcache pom --rename（テストの参照も書き換える）。
 */
const HEADER = "// 自動生成（trailcache pom）: knowledge/screen-map.json の検証済みロケーターから作られます。直接編集しないでください。";
const LIST_CONTAINERS = new Set(["article", "row", "listitem"]);
const ROLE_SUFFIX: Record<string, string> = {
  button: "Button",
  link: "Link",
  heading: "Heading",
  textbox: "Input",
  searchbox: "Input",
  spinbutton: "Input",
  combobox: "Select",
  checkbox: "Checkbox",
  radio: "Radio",
  row: "Row",
  cell: "Cell",
  article: "Card",
  banner: "Header",
  navigation: "Nav",
  dialog: "Dialog",
  alert: "Alert",
  status: "Status",
};
const PARAM = "\u0000";

interface Member {
  name: string;
  /** 一覧の親の名前を引数に取るか */
  param?: string;
  body: string;
  doc?: string;
}

export interface PageClass {
  pattern: string;
  className: string;
  varName: string;
  file: string;
  title?: string;
  /** ロケーターコード（page.〜）→ メンバー */
  byCode: Map<string, Member>;
  /** 引数化したロケーター（親の name を PARAM にしたコード）→ メンバー */
  byParamCode: Map<string, Member>;
  members: Member[];
}

export interface PomModel {
  classes: Map<string, PageClass>;
  /** rename で名前が変わったメンバー */
  renamed: { className: string; varName: string; from: string; to: string }[];
}

const pascal = (s: string) =>
  s
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join("");

/** 日本語も含めて JS の識別子に使える文字だけ残す */
function ident(s: string): string {
  const t = s.replace(/[^\p{L}\p{N}_$]/gu, "");
  return /^\p{N}/u.test(t) ? `_${t}` : t;
}

function className(pattern: string, used: Set<string>): string {
  // :scope（テナントなど）は画面の種類を表さないので名前に入れない（/t/:scope/items → TItemsPage）
  const segs = pattern.split("/").filter(Boolean).map((s) => (s === ":scope" ? "" : s.startsWith(":") ? "Detail" : pascal(s)));
  let base = (segs.join("") || "Top") + "Page";
  if (!/^[A-Z]/.test(base)) base = `Screen${base}`;
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base}${i}`;
  used.add(name);
  return name;
}

/** メンバー名の元。scoped=false は一覧の親を引数にする場合（親の名前は引数になるので名前に含めない） */
function memberBase(t: LocatorSpec, scoped = true): string {
  let base = baseName(t);
  if (scoped && t.within) base = containerPrefix(t.within) + base;
  if (t.exact) base += "Exact";
  if (t.nth !== undefined) base += `Nth${t.nth}`;
  return base;
}

/** 親要素の呼び名（navigation「グローバル」→ グローバル、名前のない banner → header） */
function containerPrefix(w: LocatorSpec): string {
  const own = w.by === "role" ? (w.name ? ident(w.name) : lowerFirst(ROLE_SUFFIX[w.value] ?? pascal(w.value))) : ident(w.value) || "scope";
  return (w.within ? containerPrefix(w.within) : "") + own;
}

const lowerFirst = (s: string) => (s ? s[0].toLowerCase() + s.slice(1) : s);

function baseName(t: LocatorSpec): string {
  switch (t.by) {
    case "role": {
      const suffix = ROLE_SUFFIX[t.value] ?? pascal(t.value);
      const name = ident(t.name ?? "");
      // 名前のないロール（banner など）は header / nav のような小文字始まりにする
      return name ? name + suffix : suffix[0].toLowerCase() + suffix.slice(1);
    }
    case "label":
    case "placeholder":
      return `${ident(t.value)}Input`;
    case "testid": {
      const parts = t.value.split(/[^A-Za-z0-9]+/).filter(Boolean);
      return ident(parts.map((p, i) => (i ? p[0].toUpperCase() + p.slice(1) : p)).join("")) || "testid";
    }
    case "text":
      return `${ident(t.value)}Text`;
    case "title":
      return `${ident(t.value)}Title`;
    case "css":
      return `css${pascal(t.value) || "Element"}`;
  }
}

/** 一覧の中の要素なら、親の name を引数にした形（キー）と元の name を返す */
function paramForm(t: LocatorSpec): { key: string; arg: string; paramName: string } | undefined {
  const w = t.within;
  if (!w || w.by !== "role" || !w.name || !LIST_CONTAINERS.has(w.value) || w.within) return undefined;
  return { key: toCode({ ...t, within: { ...w, name: PARAM } }), arg: w.name, paramName: w.value === "row" ? "row" : w.value === "listitem" ? "item" : "card" };
}

/**
 * 画面マップから Page Object のモデルを作る。
 * rename: 保存済みのメンバー名を使わず、今の命名規則で付け直す（変わった名前は renamed に入る）
 */
export function buildPom(map: ScreenMap = loadScreenMap(), opts: { persist?: boolean; rename?: boolean } = { persist: true }): PomModel {
  const classes = new Map<string, PageClass>();
  const renamed: PomModel["renamed"] = [];
  const usedClass = new Set<string>();
  let assigned = false;
  for (const sc of Object.values(map.screens).sort((a, b) => a.pattern.localeCompare(b.pattern))) {
    const verified = Object.values(sc.elements).filter((e) => e.verified);
    if (!verified.length) continue;
    const cn = className(sc.pattern, usedClass);
    const pc: PageClass = {
      pattern: sc.pattern,
      className: cn,
      varName: cn[0].toLowerCase() + cn.slice(1),
      file: path.join(config.pagesDir, `${cn.replace(/Page$/, "").replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()}.page.ts`),
      title: sc.title,
      byCode: new Map(),
      byParamCode: new Map(),
      members: [],
    };
    const usedMember = new Set(["page", "open", "path"]);
    const previous = new Map(verified.map((e) => [e, e.member]));
    if (opts.rename) for (const e of verified) delete e.member;
    // 保存済みのメンバー名を先に確保する
    for (const e of verified) if (e.member) usedMember.add(e.member);
    const uniq = (base: string) => {
      let n = base || "element";
      for (let i = 2; usedMember.has(n); i++) n = `${base}${i}`;
      usedMember.add(n);
      return n;
    };
    const nameFor = (e: (typeof verified)[number], group?: (typeof verified)[number][]) => {
      const kept = e.member ?? group?.find((g) => g.member)?.member;
      const name = kept ?? uniq(memberBase(e.target, !group));
      for (const x of group ?? [e]) {
        const before = previous.get(x);
        if (before !== name) {
          if (before && !renamed.some((r) => r.className === cn && r.from === before))
            renamed.push({ className: cn, varName: cn[0].toLowerCase() + cn.slice(1), from: before, to: name });
          assigned = true;
        }
        x.member = name;
      }
      return name;
    };
    for (const e of verified) {
      const pf = paramForm(e.target);
      if (pf) {
        const existing = pc.byParamCode.get(pf.key);
        if (existing) continue;
        const group = verified.filter((x) => paramForm(x.target)?.key === pf.key);
        const m: Member = {
          name: nameFor(e, group),
          param: pf.paramName,
          body: toCode({ ...e.target, within: { ...e.target.within!, name: PARAM } }, "this.page").replace(q(PARAM), pf.paramName),
          doc: e.intents[0],
        };
        pc.byParamCode.set(pf.key, m);
        pc.members.push(m);
      } else {
        const m: Member = { name: nameFor(e), body: toCode(e.target, "this.page"), doc: e.intents[0] };
        pc.byCode.set(e.code, m);
        pc.members.push(m);
      }
    }
    classes.set(sc.pattern, pc);
  }
  if (assigned && opts.persist) saveScreenMap(map);
  return { classes, renamed };
}

/**
 * rename で変わったメンバー名に合わせて、テストファイル内の参照（productsPage.古い名前）を書き換える。書き換えたファイルを返す。
 * 1回の置換で行うので、名前の入れ替え（A→B と B→C）があっても二重に書き換えない
 */
export function rewriteRenamedMembers(renamed: PomModel["renamed"], dir = config.testsDir): string[] {
  if (!renamed.length || !fs.existsSync(dir)) return [];
  const byVar = new Map<string, Map<string, string>>();
  for (const r of renamed) (byVar.get(r.varName) ?? byVar.set(r.varName, new Map()).get(r.varName)!).set(r.from, r.to);
  const changed: string[] = [];
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const p = path.join(dir, f);
    let text = fs.readFileSync(p, "utf8");
    const before = text;
    for (const [varName, names] of byVar) {
      const alt = [...names.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join("|");
      const re = new RegExp(`(?<![\\p{L}\\p{N}_$])(${escapeRe(varName)})\\.(${alt})(?![\\p{L}\\p{N}_$])`, "gu");
      text = text.replace(re, (_m, v: string, n: string) => `${v}.${names.get(n)}`);
    }
    if (text !== before) {
      fs.writeFileSync(p, text);
      changed.push(p);
    }
  }
  return changed;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * tests/pages/*.page.ts と index.ts を書き出す。
 * 画面マップに無くなった画面の自動生成ファイルは消さずに残す（既存のテストが import しているかもしれないため）。
 */
export function writePom(model: PomModel): string[] {
  fs.mkdirSync(config.pagesDir, { recursive: true });
  const written = new Set<string>();
  for (const pc of model.classes.values()) {
    const hasPath = !pc.pattern.includes(":");
    const lines = [
      HEADER,
      `import type { Page } from '@playwright/test';`,
      ``,
      `/** ${pc.pattern}${pc.title ? ` — ${pc.title}` : ""} */`,
      `export class ${pc.className} {`,
      ...(hasPath ? [`  static readonly path = ${q(pc.pattern)};`, ``] : []),
      `  constructor(readonly page: Page) {}`,
      ...(hasPath ? [``, `  async open() {`, `    await this.page.goto(${pc.className}.path);`, `  }`] : []),
      ...pc.members.flatMap((m) => [
        ``,
        ...(m.doc ? [`  /** ${m.doc.replace(/\*\//g, "* /")} */`] : []),
        m.param ? `  ${m.name}(${m.param}: string) {` : `  get ${m.name}() {`,
        `    return ${m.body};`,
        `  }`,
      ]),
      `}`,
      ``,
    ];
    fs.writeFileSync(pc.file, scrubCode(lines.join("\n")));
    written.add(path.resolve(pc.file));
  }
  const index = path.join(config.pagesDir, "index.ts");
  const exportsLines = [...model.classes.values()].map((pc) => `export { ${pc.className} } from './${path.basename(pc.file)}';`);
  for (const f of fs.readdirSync(config.pagesDir).sort()) {
    const p = path.resolve(config.pagesDir, f);
    if (written.has(p) || !f.endsWith(".page.ts")) continue;
    const text = fs.readFileSync(p, "utf8");
    const cls = text.startsWith(HEADER) ? text.match(/export class (\w+)/)?.[1] : undefined;
    if (cls && ![...model.classes.values()].some((c) => c.className === cls)) exportsLines.push(`export { ${cls} } from './${f}'; // 画面マップに無い（古い）画面`);
  }
  fs.writeFileSync(index, [HEADER, ...exportsLines, ``].join("\n"));
  written.add(path.resolve(index));
  return [...written];
}

/** 記録ステップのコード → Page Object を使うコード。置き換えられないものはそのまま */
export function pomRewrite(model: PomModel, st: RecordedStep, used: Map<string, PageClass>): string {
  const target = st.call?.input?.target as LocatorSpec | undefined;
  // 新しいタブ・ウィンドウ（page1 …）での操作はそのまま（Page Object は最初のページ page で作る）
  if (!target || st.page) return st.code;
  const pc = model.classes.get(urlPattern(st.from ?? st.url));
  if (!pc) return st.code;
  const code = toCode(target);
  if (!st.code.includes(code)) return st.code;
  const direct = pc.byCode.get(code);
  const pf = paramForm(target);
  const viaParam = pf ? pc.byParamCode.get(pf.key) : undefined;
  let expr: string | undefined;
  if (direct) expr = `${pc.varName}.${direct.name}`;
  else if (viaParam && pf) expr = `${pc.varName}.${viaParam.name}(${q(pf.arg)})`;
  if (!expr) return st.code;
  used.set(pc.pattern, pc);
  return st.code.replace(code, expr);
}

export const pomImportPath = () => path.relative(config.testsDir, path.join(config.pagesDir, "index.ts")).replace(/\\/g, "/");
