import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import type { LocatorSpec } from "./locator.ts";
import { stripData, urlPattern } from "./screen-map.ts";

/**
 * ボタンの判断（knowledge/buttons.json）: クローラーがリンク以外で画面を広げるための知識。run をまたいで使い回す。
 *   - 機械（rule）: ログアウト・削除・送信などに見えるものは押さない（side_effect）、タブは押してよい（safe）。押さない側に倒す
 *   - LLM（llm）:  残りを探索担当が MAP@<RUN> で分類する（trailcache begin MAP@<RUN> → trailcache classify）
 *   - 機械（probe）: 未分類と safe のボタンを、書き込みの要求（GET 以外）を止めた状態で実際に押す。
 *     書き込みを送ろうとしたら side_effect、送らなかったら safe と、押した結果で決める（止めたので送ってはいない）。
 *     画面遷移・新しく出た要素は画面マップに足す（probe に結果を残す）
 * LLM は判断するだけで、マップに載るのは機械が押して確かめた結果だけ。押すときはいつも書き込みを止めるので、LLM の判断が誤っていてもデータは変わらない。
 */
export type Verdict = "safe" | "side_effect" | "needs_input" | "unknown";
export const VERDICTS: Verdict[] = ["safe", "side_effect", "needs_input", "unknown"];

export interface ButtonEntry {
  pattern: string;
  /** 押してみるときに開く URL（この画面で最後に見たもの） */
  url: string;
  title: string;
  target: LocatorSpec;
  /** 先に押すもの（メニューを開くボタン）。押して初めて出たボタン（メニューの項目）に付く */
  pre?: LocatorSpec;
  /** pre は押さずにカーソルを合わせる（行に合わせると出るボタン） */
  preHover?: boolean;
  /** 同じボタンが画面に何個あったか（一覧の各行の「詳細」など。押すのは最初の1つ） */
  repeat?: number;
  /** 判断の手掛かり: 同じ画面の見出しと入力欄 */
  headings: string[];
  inputs: string[];
  verdict?: Verdict;
  reason?: string;
  by?: "rule" | "llm" | "probe";
  judgedAt?: string;
  /** 最後に押してみた結果 */
  probe?: { at: string; effect: ProbeEffect; to?: string; note?: string };
}
/** write: 押すと書き込みの要求（POST など）を送ろうとした（止めたので送っていない） */
export type ProbeEffect = "navigated" | "opened_tab" | "revealed" | "no_change" | "logged_out" | "write" | "error";

/** 押してみる対象のロール（リンクはクローラーがそのままたどる）。by=text の要素は、role の無い押せる要素（div のタブなど） */
export const PROBE_ROLES = new Set(["button", "tab", "menuitem"]);
export const isProbeTarget = (t: LocatorSpec) => (t.by === "role" ? PROBE_ROLES.has(String(t.value)) && !!t.name : t.by === "text");
/** ボタンの名前（role の無い要素は文字列） */
export const buttonLabel = (t: LocatorSpec) => (t.by === "role" ? (t.name ?? "") : t.value);

/** 押さない（データが変わる・ログアウトする）とみなす名前。迷うものも押さない側に倒す */
const SIDE_EFFECT = new RegExp(
  [
    "ログアウト|サインアウト|退会|削除|消去|取り消|取消|取り下|取下|キャンセル|破棄|リセット|初期化|中止|解除",
    "送信|登録|保存|確定|申請|提出|購入|注文|支払|決済|追加|更新|変更|承認|却下|差し戻|差戻|発行|実行|適用|ログイン|サインイン|インポート|アップロード",
    // 英語は語の単位で（Address・Orders・Payment history などに当たらないように）
    String.raw`\b(?:logout|log out|sign ?out|delete|remove|cancel|reset|submit|save|send|buy|order|pay|checkout|add|update|confirm|approve|reject|apply|login|log in|sign ?in|upload|import)\b`,
  ].join("|"),
  "i",
);

const file = () => path.join(config.knowledgeDir, "buttons.json");
/** 名前から、押すとデータが変わりそうか（機械の規則） */
export const looksSideEffect = (name: string) => SIDE_EFFECT.test(name);

export const buttonKey = (pattern: string, t: LocatorSpec) => (t.by === "role" ? `${pattern} ${t.value} ${t.name ?? ""}` : `${pattern} ${t.by}:${t.value}`);
/** 画面をまたいで「同じボタン」とみなす鍵（ロールと名前） */
export const sameButton = (t: LocatorSpec) => (t.by === "role" ? `${t.value} ${t.name ?? ""}` : `${t.by}:${t.value}`);
/**
 * 名前のデータで変わる部分を除いた鍵（「承認待ち（11）」と「承認待ち（3）」、短くした「承認待ち」を同じボタンとみなす）。
 * full: クローラーが名前を短くした要素の、元の名前
 */
export const dataKey = (t: LocatorSpec, full?: string) => (t.by === "role" ? `${t.value} ${stripData(full ?? t.name ?? "")}` : `${t.by}:${stripData(t.value)}`);

export function loadButtons(): Record<string, ButtonEntry> {
  let all: Record<string, ButtonEntry>;
  try {
    all = JSON.parse(fs.readFileSync(file(), "utf8"));
  } catch {
    return {};
  }
  // 画面マップが URL の区切り（テナント・商品の名前）をまとめたら、記録した画面のパターンも付け直す（判断のあるものを残す）
  const out: Record<string, ButtonEntry> = {};
  for (const b of Object.values(all)) {
    const pattern = b.url ? urlPattern(b.url) : b.pattern;
    const key = buttonKey(pattern, b.target);
    const prev = out[key];
    if (!prev || (!prev.verdict && b.verdict)) out[key] = { ...b, pattern };
  }
  return out;
}

function saveButtons(all: Record<string, ButtonEntry>): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(all, null, 2));
}

const now = () => new Date().toISOString();

/** 機械で決められるものだけ決める（決められなければ undefined = LLM に回す） */
function ruleVerdict(t: LocatorSpec): { verdict: Verdict; reason: string } | undefined {
  if (SIDE_EFFECT.test(buttonLabel(t))) return { verdict: "side_effect", reason: "名前がデータの変更・ログアウトなどに見える" };
  if (t.value === "tab") return { verdict: "safe", reason: "タブの切り替え" };
  return undefined;
}

/** クローラーが見た画面のボタンを記録する（判断済みのものは判断を残し、URL・手掛かりだけ新しくする） */
export function noteButtons(
  pattern: string,
  page: { url: string; title: string; elements: { target: LocatorSpec; repeat: number; full?: string; pre?: LocatorSpec; preHover?: boolean }[] },
): void {
  const all = loadButtons();
  // 同じロール・名前のボタン（共通ヘッダーの「通知」など）は、ほかの画面での LLM の判断・押した結果を流用する
  const judged = new Map(Object.values(all).filter((b) => (b.by === "llm" || b.by === "probe") && b.verdict).map((b) => [dataKey(b.target), b]));
  const headings = page.elements.filter((e) => e.target.value === "heading").map((e) => e.target.name ?? "").slice(0, 5);
  const inputs = page.elements
    .filter((e) => ["textbox", "searchbox", "combobox", "spinbutton", "checkbox", "radio"].includes(String(e.target.value)))
    .map((e) => `${e.target.value} "${e.target.name ?? ""}"`)
    .slice(0, 10);
  const current = new Set(page.elements.map((e) => buttonKey(pattern, e.target)));
  for (const e of page.elements) {
    if (!isProbeTarget(e.target)) continue;
    const key = buttonKey(pattern, e.target);
    let prev = all[key];
    // 同じ画面の同じボタンを、前はデータで変わる部分の入った名前（「承認待ち（11）」）で記録していた: 判断と押した結果を引き継いで、古い記録は消す
    for (const [k, b] of Object.entries(all)) {
      if (current.has(k) || b.pattern !== pattern || dataKey(b.target) !== dataKey(e.target, e.full)) continue;
      if (!prev?.verdict && b.verdict) prev = { ...prev, ...b };
      delete all[k];
    }
    const entry: ButtonEntry = { ...prev, pattern, url: page.url, title: page.title, target: e.target, headings, inputs, ...(e.repeat > 1 ? { repeat: e.repeat } : {}), ...(e.pre ? { pre: e.pre } : {}), ...(e.preHover ? { preHover: true } : {}) };
    if (!entry.verdict) {
      const r = ruleVerdict(e.target);
      const other = judged.get(dataKey(e.target, e.full));
      if (r) Object.assign(entry, r, { by: "rule", judgedAt: now() });
      else if (other) Object.assign(entry, { verdict: other.verdict, reason: `${other.pattern} の同じボタンの判断を流用: ${other.reason ?? ""}`, by: other.by, judgedAt: now() });
    }
    all[key] = entry;
  }
  saveButtons(all);
}

/** まだ誰も判断していないボタン（LLM に回す） */
export function pendingButtons(): [string, ButtonEntry][] {
  return Object.entries(loadButtons()).filter(([, b]) => !b.verdict);
}

/**
 * その画面で押してみるボタン: safe と判断されたもの・まだ誰も判断していないもの（押した結果で決める）。
 * まだ押したことのないものを先に、次に押したのが古いものから（毎回同じものだけを押さない）
 */
export function probeCandidatesOn(pattern: string): [string, ButtonEntry][] {
  return Object.entries(loadButtons())
    .filter(([, b]) => b.pattern === pattern && (b.verdict === "safe" || !b.verdict))
    .sort(([, a], [, b]) => (a.probe?.at ?? "").localeCompare(b.probe?.at ?? ""));
}

export function recordJudgments(items: { key: string; verdict: Verdict; reason: string }[]): void {
  const all = loadButtons();
  for (const it of items) {
    const b = all[it.key];
    if (b) Object.assign(b, { verdict: it.verdict, reason: it.reason, by: "llm", judgedAt: now() });
  }
  saveButtons(all);
}

/**
 * 押してみた結果を残し、判断の無いボタンは結果で決める:
 *   - ログイン画面に移った・書き込みの要求を送ろうとした → side_effect（以後押さない）
 *   - 書き込みを送らずに、移った・開いた・要素が出た・何も起きなかった → safe
 *   - 押せなかった（error）→ 決めない
 */
export function recordProbe(key: string, probe: NonNullable<ButtonEntry["probe"]>): void {
  const all = loadButtons();
  const b = all[key];
  if (!b) return;
  b.probe = probe;
  if (probe.effect === "logged_out") Object.assign(b, { verdict: "side_effect", reason: "押すとログイン画面に移る（ログアウトなど）", by: "probe", judgedAt: now() });
  else if (probe.effect === "write") Object.assign(b, { verdict: "side_effect", reason: `押すと書き込みの要求を送る（${probe.note ?? ""}）`, by: "probe", judgedAt: now() });
  else if (probe.effect !== "error" && !b.verdict) Object.assign(b, { verdict: "safe", reason: "押しても書き込みの要求を送らない（押して確かめた）", by: "probe", judgedAt: now() });
  saveButtons(all);
}
