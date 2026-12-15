import { labelFromCode, loadScreenMap, type ScreenMap } from "./screen-map.ts";
import type { Scenario } from "./schema.ts";

/**
 * 行き先の候補が複数ある手順を、画面マップから見つける（LLM なし）。
 *
 * 仕様の手順が「申請画面を開く」のように書かれていて、画面には「経費申請」「出張申請」「申請一覧」と似た名前のリンクが並び、
 * それぞれ行き先が違うとき、探索担当は全部を順に試して確かめることになる（フレームで組んだ画面では、フレームごとに探すのでさらに増える）。
 * 探索の前に分かっていれば、利用者に 1 回聞くだけで済む。prepare の出力（親が利用者に確認する）と begin（探索担当に候補を渡す）に載せる。
 *
 * 推定の仕方:
 *   - 手順の文面とリンクの名前に共通する語（漢字・カタカナ・英数字が 2 文字以上続くもの。「画面」「一覧」などの一般的な語は除く）で、リンクをまとめる
 *   - 名前がそのまま手順に書かれているリンクがあれば、それだけを候補にする（仕様が名指ししている）
 *   - 同じ画面（フレームで組んだ画面は、中のフレームも同じ画面とみなす）に、行き先の違う候補が 2 つ以上あるものだけを返す
 * 画面マップに遷移として載っているリンク（クローラーが見つけたもの・探索で通ったもの）だけが対象。推定なので、仕様から決まるものも混ざる
 */
export interface DestinationChoice {
  /** 手順の番号（1 始まり） */
  step: number;
  text: string;
  /** 手順とリンクの名前に共通する語 */
  term: string;
  /** 候補が並んでいる画面（フレームで組んだ画面なら外側の画面） */
  screen: string;
  candidates: { label: string; from: string; to: string }[];
}

const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
/** 語になりうる文字（漢字・カタカナ・英数字） */
const WORD_CHAR = /[\p{sc=Han}\p{sc=Katakana}ーa-z0-9]/u;
/** どの画面にもある語。これだけが共通していても、同じものを指しているとは言えない */
const GENERIC = new Set(["画面", "一覧", "表示", "確認", "ボタン", "リンク", "メニュー", "クリック", "ページ", "選択", "入力", "検索", "ログイン", "ログアウト", "押下", "遷移", "登録", "詳細", "情報", "設定", "内容", "結果", "タブ"]);
const MAX_CHOICES = 3;
const MAX_CANDIDATES = 6;

/** a と b に共通する、語になりうる文字だけでできたいちばん長い部分（2 文字以上。無ければ空文字） */
function commonTerm(a: string, b: string): string {
  let best = "";
  for (let i = 0; i < a.length; i++) {
    if (!WORD_CHAR.test(a[i])) continue;
    let j = i;
    while (j < a.length && WORD_CHAR.test(a[j]) && b.includes(a.slice(i, j + 1))) j++;
    if (j - i > best.length) best = a.slice(i, j);
  }
  return best.length >= 2 && !GENERIC.has(best) && !insideKatakanaWord(best, b) ? best : "";
}

const KATAKANA = /[\p{sc=Katakana}ー]/u;
/**
 * カタカナの語が、手順の中では長いカタカナの語の一部でしかないか（「操作ログ」の「ログ」と、手順の「ログインする」）。
 * 漢字は語の切れ目が分からない（「商品」と「商品一覧」）ので見ない
 */
function insideKatakanaWord(term: string, text: string): boolean {
  if (![...term].every((c) => KATAKANA.test(c))) return false;
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) {
    const before = text[i - 1] ?? "";
    const after = text[i + term.length] ?? "";
    if (!KATAKANA.test(before) && !KATAKANA.test(after)) return false;
  }
  return true;
}

export function destinationChoices(scenario: Scenario, map: ScreenMap = loadScreenMap()): DestinationChoice[] {
  // フレームの中の画面 → それを表示している外側の画面（クローラーが「iframe の中に表示」として残した遷移）
  const parent = new Map<string, string>();
  for (const t of map.transitions) if ((t.label ?? "").startsWith("iframe") && t.from !== t.to) parent.set(t.to, t.from);
  const rootOf = (p: string) => {
    for (let i = 0; i < 4 && parent.has(p); i++) p = parent.get(p)!;
    return p;
  };
  const links = map.transitions
    .filter((t) => t.from !== t.to && !(t.label ?? "").startsWith("iframe"))
    .map((t) => ({ label: t.label ?? labelFromCode(t.via), from: t.from, to: t.to, root: rootOf(t.from) }))
    .filter((l) => l.label && l.label.length <= 40);
  const out: DestinationChoice[] = [];
  for (const [i, text] of scenario.steps.entries()) {
    const step = norm(text);
    // 語ごとに、その語を含むリンク
    const groups = new Map<string, typeof links>();
    for (const l of links) {
      const term = commonTerm(norm(l.label), step);
      if (!term) continue;
      groups.set(term, [...(groups.get(term) ?? []), l]);
    }
    // 名前がそのまま手順に書かれているリンク（仕様が名指ししている）
    const named = links.filter((l) => step.includes(norm(l.label)));
    for (const [term, group] of groups) {
      const exact = group.filter((l) => named.includes(l));
      // 名指しされたリンクがこの語を含むなら、候補はそれだけ（「経費申請」と書いてあれば「申請一覧」は候補にしない）
      const covered = named.filter((l) => norm(l.label).includes(term));
      const cands = exact.length ? exact : covered.length ? [] : group;
      const byRoot = new Map<string, typeof links>();
      for (const l of cands) {
        const list = byRoot.get(l.root) ?? [];
        if (!list.some((x) => x.label === l.label && x.to === l.to)) list.push(l);
        byRoot.set(l.root, list);
      }
      for (const [screen, list] of byRoot) {
        if (new Set(list.map((l) => l.to)).size < 2) continue;
        if (out.some((c) => c.step === i + 1 && c.screen === screen && c.candidates.some((x) => list.some((l) => l.label === x.label && l.to === x.to)))) continue;
        out.push({ step: i + 1, text, term, screen, candidates: list.slice(0, MAX_CANDIDATES).map(({ label, from, to }) => ({ label, from, to })) });
      }
    }
  }
  return out.slice(0, MAX_CHOICES);
}

/** 候補の一覧（1 件ごとに、手順・画面・候補の名前と行き先） */
export function renderChoices(choices: DestinationChoice[], sid?: string): string {
  return choices
    .map((c) => {
      const head = `- ${sid ? `${sid} ` : ""}手順${c.step}「${c.text}」: 「${c.term}」に当たるリンクが ${c.screen} に ${c.candidates.length} つあり、行き先が違う`;
      const rows = c.candidates.map((x) => `    - 「${x.label}」${x.from !== c.screen ? `（フレームの中の ${x.from}）` : ""} → ${x.to}`);
      return [head, ...rows].join("\n");
    })
    .join("\n");
}
