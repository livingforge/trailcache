/**
 * 画面遷移図（Mermaid flowchart）。画面マップ（knowledge/screen-map.json）か、1 シナリオの探索結果から作る。
 *
 * 全部の遷移を描くと線が膨大になるので、既定では次のように絞る:
 *   - 共通ナビゲーション（navigation / banner の中のリンクや、多くの画面にある同じ行き先・同じ名前のリンク）は
 *     画面ごとの線にせず、「共通ナビ」ノードからの線にまとめる（--nav で画面ごとに展開）
 *   - 同じ画面の組み合わせの遷移は 1 本にまとめる（名前の数字は無視して比べる: "カート 0" と "カート 3"）
 *   - 探索で通った遷移だけ描く（クローラーが見つけただけの遷移は --all で点線として描く）
 *   - focus を指定すると、その画面から depth 本以内の画面だけ描く
 */
import { isScreenUrl, labelFromCode, labelOf, loadScreenMap, normalizeLabel, urlPattern, type ScreenMap, type Transition } from "./screen-map.ts";
import type { ExplorationReport, RecordedStep } from "./schema.ts";

export interface FlowMapOptions {
  /** クローラーが見つけただけの遷移も描く（点線） */
  all?: boolean;
  /** 共通ナビゲーションも画面ごとの遷移として描く */
  nav?: boolean;
  /** この画面（パスまたは URL パターン）の周辺だけ描く */
  focus?: string;
  /** focus からたどる遷移の本数（向きは問わない。既定 1） */
  depth?: number;
}

/** 同じ行き先・同じ名前のリンクがこの数（かつ画面数の半分）以上の画面にあれば、共通ナビとみなす */
const NAV_MIN_FROMS = 3;
const NAV_RATIO = 0.5;
const MAX_EDGE_LABELS = 2;

interface Edge {
  from: string;
  to: string;
  labels: string[];
  explored: boolean;
  newTab: boolean;
}

const navKey = (t: Transition) => `${t.to}\t${normalizeLabel(t.label ?? t.via)}`;

/** 共通ナビゲーションの遷移かどうか */
export function globalNavJudge(map: ScreenMap): (t: Transition) => boolean {
  const groups = new Map<string, { nav: boolean; froms: Set<string> }>();
  for (const t of map.transitions) {
    const g = groups.get(navKey(t)) ?? { nav: false, froms: new Set<string>() };
    g.nav ||= !!t.nav;
    g.froms.add(t.from);
    groups.set(navKey(t), g);
  }
  const minFroms = Math.max(NAV_MIN_FROMS, Math.ceil(Object.keys(map.screens).length * NAV_RATIO));
  return (t) => {
    const g = groups.get(navKey(t))!;
    return g.nav || g.froms.size >= minFroms;
  };
}

/** 画面マップ全体（または focus の周辺）の遷移図 */
export function renderFlowMap(opts: FlowMapOptions = {}, map: ScreenMap = loadScreenMap()): string {
  if (!Object.keys(map.screens).length) return "画面マップが空です（探索か trailcache crawl の後に実行してください）";
  const isNav = globalNavJudge(map);
  const shown = map.transitions.filter((t) => opts.all || t.source === "explore");
  const hiddenCrawl = map.transitions.length - shown.length;
  const navTs = opts.nav ? [] : shown.filter(isNav);
  const screenTs = opts.nav ? shown : shown.filter((t) => !isNav(t));

  // 同じ画面の組み合わせは 1 本に
  const edgeMap = new Map<string, Edge>();
  for (const t of screenTs) {
    const k = `${t.from}\t${t.to}`;
    const e = edgeMap.get(k) ?? { from: t.from, to: t.to, labels: [], explored: false, newTab: false };
    const label = normalizeLabel(t.label ?? t.via);
    if (!e.labels.includes(label)) e.labels.push(label);
    e.explored ||= t.source === "explore";
    e.newTab ||= t.via.includes("// 新しいページ");
    edgeMap.set(k, e);
  }
  let edges = [...edgeMap.values()];

  // 共通ナビは行き先と名前ごとに 1 本
  const navMap = new Map<string, { to: string; label: string; explored: boolean }>();
  for (const t of navTs) {
    const label = normalizeLabel(t.label ?? t.via);
    const n = navMap.get(`${t.to}\t${label}`) ?? { to: t.to, label, explored: false };
    n.explored ||= t.source === "explore";
    navMap.set(`${t.to}\t${label}`, n);
  }
  const navs = [...navMap.values()];

  // 描く画面: 線の端・検証済みの要素がある画面（--all なら全画面）
  let nodes = new Set<string>();
  for (const sc of Object.values(map.screens)) if (opts.all || Object.values(sc.elements).some((e) => e.verified)) nodes.add(sc.pattern);
  for (const e of edges) nodes.add(e.from).add(e.to);

  let focus: string | undefined;
  if (opts.focus !== undefined) {
    focus = urlPattern(opts.focus);
    if (!map.screens[focus]) throw new Error(`画面マップに ${focus} はありません（画面: ${Object.keys(map.screens).join(", ")}）`);
    const depth = opts.depth ?? 1;
    const reached = new Set([focus]);
    let frontier = [focus];
    for (let d = 0; d < depth && frontier.length; d++) {
      const next: string[] = [];
      for (const e of edges)
        for (const [a, b] of [[e.from, e.to], [e.to, e.from]])
          if (frontier.includes(a) && !reached.has(b)) {
            reached.add(b);
            next.push(b);
          }
      frontier = next;
    }
    nodes = reached;
    edges = edges.filter((e) => nodes.has(e.from) && nodes.has(e.to));
  }
  for (const n of navs) nodes.add(n.to);

  // 出力
  const order = Object.keys(map.screens).filter((p) => nodes.has(p));
  for (const p of nodes) if (!order.includes(p)) order.push(p);
  const id = new Map(order.map((p, i) => [p, `s${i}`]));
  const titles = screenTitles(map);
  const out: string[] = [
    `%% 画面遷移図（画面マップ）${focus ? `: ${focus} から ${opts.depth ?? 1} 本以内` : ""}`,
    `%% 画面 ${order.length}・遷移 ${edges.length}${navs.length ? `・共通ナビ ${navs.length}` : ""}。実線: 探索で通った / 点線: クローラーが見つけただけ`,
  ];
  const omitted = [
    !opts.all && hiddenCrawl ? `クローラーが見つけただけの遷移 ${hiddenCrawl} 本（--all で表示）` : "",
    navTs.length ? `共通ナビの遷移 ${navTs.length} 本を「共通ナビ」にまとめた（--nav で画面ごとに表示）` : "",
  ].filter(Boolean);
  if (omitted.length) out.push(`%% 省略: ${omitted.join("、")}`);
  out.push("flowchart LR");
  for (const p of order) {
    const title = titles.get(p);
    out.push(`  ${id.get(p)}["${esc(p)}${title ? `<br/>${esc(title)}` : ""}"]`);
  }
  let link = 0;
  const navLinks: number[] = [];
  for (const e of edges) {
    out.push(`  ${id.get(e.from)} ${e.explored ? "-->" : "-.->"}|"${esc(edgeLabel(e.labels, e.newTab))}"| ${id.get(e.to)}`);
    link++;
  }
  if (navs.length) {
    out.push(`  nav(["共通ナビ<br/>（どの画面からも）"])`);
    for (const n of navs) {
      out.push(`  nav ${n.explored ? "-->" : "-.->"}|"${esc(n.label)}"| ${id.get(n.to)}`);
      navLinks.push(link++);
    }
    out.push(`  classDef nav fill:#f4f4f5,stroke:#a1a1aa,color:#52525b`, `  class nav nav`, `  linkStyle ${navLinks.join(",")} stroke:#a1a1aa`);
  }
  if (focus) out.push(`  classDef focus stroke-width:3px`, `  class ${id.get(focus)} focus`);
  return out.join("\n") + "\n";
}

/** 1 シナリオが探索で通った画面の順路（番号付き） */
export function renderScenarioFlow(report: ExplorationReport, ref: string): string {
  const out: string[] = [
    `%% ${ref} ${report.scenario.title}（${report.feasibility}）の画面の順路`,
    "flowchart LR",
    `  start(["開始${report.seed ? `（seed: ${esc(report.seed)}）` : ""}"])`,
  ];
  const ids = new Map<string, string>();
  const node = (p: string) => {
    let i = ids.get(p);
    if (!i) {
      ids.set(p, (i = `s${ids.size}`));
      out.push(`  ${i}["${esc(p)}"]`);
    }
    return i;
  };
  let cur = "start";
  let curPattern: string | undefined;
  let n = 0;
  for (const st of report.steps) {
    if (st.kind === "assert" || st.kind === "bridge" || !isScreenUrl(st.url)) continue;
    const to = urlPattern(st.url);
    if (to === curPattern) continue;
    const next = node(to);
    out.push(`  ${cur} -->|"(${++n}) ${esc(stepLabel(st))}"| ${next}`);
    cur = next;
    curPattern = to;
  }
  if (!n) out.push(`  %% 画面の移動はありません`);
  else out.push(`  classDef last stroke-width:3px`, `  class ${cur} last`);
  return out.join("\n") + "\n";
}

function stepLabel(st: RecordedStep): string {
  // ブラウザの「戻る」「進む」「再読み込み」（記録の種類は goto と同じ）
  if (st.call?.name === "nav") return ({ back: "ブラウザの戻る", forward: "ブラウザの進む", reload: "再読み込み" } as Record<string, string>)[String(st.call.input?.to)] ?? "直接開く";
  if (st.kind === "goto") return "直接開く";
  if (st.call?.name === "wait") return "時間の経過";
  if (st.call?.name === "tab" && st.call.input?.new) return "新しいタブで開く";
  if (st.kind === "page") return "タブ切り替え";
  const target = st.call?.input?.target as Parameters<typeof labelOf>[0] | undefined;
  // call の無い古い記録はコード（複数行なら操作そのものの行）から取り出す
  const action = st.code.split("\n").find((l) => /^await /.test(l) && !/^await \w+Closed;$/.test(l)) ?? st.code;
  const label = target ? labelOf(target) : labelFromCode(action);
  return st.opens?.length ? `${label}（新しいタブ）` : label;
}

function edgeLabel(labels: string[], newTab: boolean): string {
  const shown = labels.slice(0, MAX_EDGE_LABELS).join(" / ");
  const more = labels.length > MAX_EDGE_LABELS ? ` 他${labels.length - MAX_EDGE_LABELS}` : "";
  return `${shown}${more}${newTab ? "（新しいタブ）" : ""}`;
}

/**
 * ノードに添える画面名。クローラーが取った見出し（heading）があればそれを使う。
 * 無ければタイトルから、全画面に共通する接頭辞（"Demo Shop - " など）を除いたもの。
 * パラメーターを含む画面（/products/:id）のタイトルは表示中のデータ次第なので出さない
 */
function screenTitles(map: ScreenMap): Map<string, string> {
  const titled = Object.values(map.screens).filter((s) => s.title);
  let prefix = "";
  if (titled.length >= 2) {
    let common = titled[0].title!;
    for (const s of titled) while (!s.title!.startsWith(common)) common = common.slice(0, -1);
    // 区切り（" - " など）までで切る。"カート" と "カートの中身" の "カート" は接頭辞にしない
    const cut = Math.max(...[" - ", " | ", "｜", " — ", " – ", ": ", "："].map((sep) => (common.lastIndexOf(sep) >= 0 ? common.lastIndexOf(sep) + sep.length : -1)));
    prefix = cut > 0 ? common.slice(0, cut) : "";
  }
  const out = new Map<string, string>();
  for (const s of titled) {
    if (s.heading || s.pattern.includes(":")) continue;
    const t = s.title!.slice(prefix.length).trim();
    if (t) out.set(s.pattern, t);
  }
  for (const s of Object.values(map.screens)) if (s.heading) out.set(s.pattern, s.heading);
  return out;
}

/** Mermaid の引用符付きラベル用 */
function esc(s: string): string {
  return s.replace(/"/g, "#quot;").replace(/</g, "#lt;").replace(/>/g, "#gt;").replace(/\r?\n/g, " ");
}
