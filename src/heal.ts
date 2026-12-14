import fs from "node:fs";
import path from "node:path";
import type { BrowserSession, ToolOutcome } from "./browser-tools.ts";
import { looksSideEffect } from "./buttons.ts";
import { config } from "./config.ts";
import { toCode, type LocatorSpec } from "./locator.ts";
import { diffSeq } from "./patch.ts";
import { loadScreenMap, urlPattern } from "./screen-map.ts";
import type { ToolCall } from "./schema.ts";

/**
 * リプレイの自己修復（LLM なし）。前回の操作の対象が画面に無いとき、探索担当に引き継ぐ前に機械で代わりを試す。
 *
 * 1. 置き換え表（knowledge/substitutions.json）: 以前の修復で「この要素は、今はこの要素」と分かった対応。
 *    あるシナリオで直した変更（ボタンの文言など）が、同じ要素を使うほかのシナリオのリプレイに LLM なしで効く。
 * 2. 推定（既定では無効。TRAILCACHE_HEAL_GUESS=1 で有効）: 対象と同じロールで、run の開始時点の画面マップに無かった要素（＝新しく現れた要素）が、同じ範囲に 1 つだけあればそれを試す。
 *    対象は操作（act）だけ。検証（check）の対象は推定で置き換えない（検証を機械の判断で変えないため）。
 *
 *    評価（eval/report-20261212-complex.md の c5）で、画面の作り替えで増えた無関係な要素（メニューなど）を選ぶ誤りが 2 件あり、
 *    誤った操作が成功してシナリオが別の画面へ進み、探索担当も立て直せなかったため、既定では使わない。
 *
 * どちらも、置き換えた操作が成功し、その後の操作と検証が最後まで通って初めて採用される（機械が試して、機械が確かめる）。
 * 途中で止まれば、置き換えた操作を添えて探索担当に引き継ぐ。
 */
export interface Healed {
  /** 前回の対象（コード） */
  from: string;
  /** 置き換えた対象（コード） */
  to: string;
  /** table: 置き換え表 / guess: 推定 */
  by: "table" | "guess";
  intent: string;
}

interface Substitution {
  from: string;
  to: LocatorSpec;
  toCode: string;
  at: string;
  /** 分かった探索（<RUN>/<SID>） */
  source: string;
}

type Exec = (name: string, input: Record<string, unknown>) => Promise<ToolOutcome>;

const subsFile = () => path.join(config.knowledgeDir, "substitutions.json");

function loadSubstitutions(): Substitution[] {
  try {
    return JSON.parse(fs.readFileSync(subsFile(), "utf8"));
  } catch {
    return [];
  }
}

/** 対象だけが違う呼び出しか（同じ操作・同じ入力値で、要素の指定だけが変わった） */
function onlyTargetDiffers(a: ToolCall, b: ToolCall): boolean {
  if (a.name !== b.name || !a.input.target || !b.input.target) return false;
  const rest = (c: ToolCall) => {
    const { target: _target, intent: _intent, ...others } = c.input;
    return JSON.stringify(Object.entries(others).sort(([x], [y]) => x.localeCompare(y)));
  };
  return rest(a) === rest(b) && toCode(a.input.target as LocatorSpec) !== toCode(b.input.target as LocatorSpec);
}

/**
 * 探索し直した結果から置き換え表を更新する。前回と今回の操作の並びを比べ、1 対 1 で対象だけが変わった操作を記録する。
 * 実現可能と判定された探索だけを渡すこと（最後まで通った＝置き換えが確かめられている）。
 */
export function recordSubstitutions(oldCalls: ToolCall[], newCalls: ToolCall[], source: string): number {
  const eq = (a: ToolCall, b: ToolCall) => JSON.stringify({ ...a.input, intent: 0 }) === JSON.stringify({ ...b.input, intent: 0 }) && a.name === b.name;
  const found: Substitution[] = [];
  for (const h of diffSeq(oldCalls, newCalls, eq)) {
    if (h.oldEnd - h.oldStart !== 1 || h.newEnd - h.newStart !== 1) continue;
    const a = oldCalls[h.oldStart];
    const b = newCalls[h.newStart];
    if (!onlyTargetDiffers(a, b)) continue;
    const to = b.input.target as LocatorSpec;
    found.push({ from: toCode(a.input.target as LocatorSpec), to, toCode: toCode(to), at: new Date().toISOString(), source });
  }
  if (!found.length) return 0;
  const all = loadSubstitutions();
  let added = 0;
  for (const s of found) {
    if (all.some((x) => x.from === s.from && x.toCode === s.toCode)) continue;
    all.push(s);
    added++;
  }
  if (added) {
    fs.mkdirSync(config.knowledgeDir, { recursive: true });
    fs.writeFileSync(subsFile(), JSON.stringify(all, null, 2));
  }
  return added;
}

/** run の開始時点で画面マップにあった要素（画面 → 「ロール + 名前」）。runs/<RUN>/known-elements.json */
const knownFile = (runDir: string) => path.join(runDir, "known-elements.json");
const roleKey = (role: string, name: string) => `${role}\u0000${name}`;

/** run の開始時に呼ぶ。この後のクロールや探索で画面マップに足された要素を「新しく現れた要素」と区別するため */
export function snapshotKnownElements(runDir: string): void {
  const known: Record<string, string[]> = {};
  for (const sc of Object.values(loadScreenMap().screens)) {
    const keys = Object.values(sc.elements)
      .filter((e) => e.target.by === "role" && e.target.name)
      .map((e) => roleKey(e.target.value, e.target.name!));
    if (keys.length) known[sc.pattern] = [...new Set(keys)];
  }
  fs.writeFileSync(knownFile(runDir), JSON.stringify(known));
}

function loadKnown(runDir: string): Record<string, string[]> {
  try {
    return JSON.parse(fs.readFileSync(knownFile(runDir), "utf8"));
  } catch {
    return {};
  }
}

/** 推定の候補: 同じロールで、run の開始時点には知らなかった名前が、同じ範囲に 1 つだけあるとき、その要素 */
async function guess(session: BrowserSession, target: LocatorSpec, runDir: string, usedNames: Set<string>): Promise<LocatorSpec | undefined> {
  if (target.by !== "role" || !target.name || target.frame || target.nth !== undefined || !session.appPath) return undefined;
  const known = loadKnown(runDir)[urlPattern(session.appPath)];
  // 開始時点でこの画面の要素を知らなければ、どれが新しい要素か分からない
  if (!known?.length) return undefined;
  const names = await session.roleNames(target.value, target.within);
  // 知っている名前を含む名前（「カート」に対する「カート 3」）は、知っている要素の表示が変わっただけとみなし、新しい要素に数えない
  const familiar = [...known, ...usedNames].filter((k) => k.startsWith(`${target.value}\u0000`)).map((k) => k.slice(target.value.length + 1).toLowerCase());
  const fresh = [...new Set(names)].filter((n) => n !== target.name && !familiar.some((k) => k && n.toLowerCase().includes(k)));
  if (fresh.length !== 1) return undefined;
  // データを変えそうな名前のボタンは、前回の対象もそうだった場合だけ試す
  if (looksSideEffect(fresh[0]) && !looksSideEffect(target.name)) return undefined;
  return { ...target, name: fresh[0] };
}

/**
 * リプレイの実行関数を包み、対象が見つからずに失敗した操作に代わりを試す。置き換えて成功した操作は session.healed に残る。
 * @param calls 前回の操作の全体（まだ使っている名前を推定の候補から外す）
 */
export function healing(exec: Exec, session: BrowserSession, o: { runDir: string; calls: ToolCall[] }): Exec {
  const usedNames = new Set(
    o.calls.flatMap((c) => {
      const t = c.input.target as LocatorSpec | undefined;
      return t?.by === "role" && t.name ? [roleKey(t.value, t.name)] : [];
    }),
  );
  return async (name, input) => {
    const first = await exec(name, input);
    const target = input.target as LocatorSpec | undefined;
    if (first.ok || !target || (name !== "act" && name !== "check")) return first;
    // 操作は「一致する要素が無い」ときだけ（複数一致や操作の失敗は、対象の置き換えでは直らない）。検証は置き換え表だけ試す
    if (name === "act" && !/は 0 件一致/.test(first.text)) return first;
    const from = toCode(target);
    const candidates: { to: LocatorSpec; by: Healed["by"] }[] = loadSubstitutions()
      .filter((s) => s.from === from)
      .map((s) => ({ to: s.to, by: "table" as const }));
    if (name === "act" && !candidates.length && config.healGuess) {
      const g = await guess(session, target, o.runDir, usedNames).catch(() => undefined);
      if (g) candidates.push({ to: g, by: "guess" });
    }
    for (const c of candidates) {
      const r = await exec(name, { ...input, target: c.to });
      if (!r.ok) continue;
      session.healed.push({ from, to: toCode(c.to), by: c.by, intent: String(input.intent ?? "") });
      return r;
    }
    return first;
  };
}

/** 置き換えた操作の一覧（引き継ぎ・報告用） */
export function renderHealed(healed: Healed[]): string[] {
  return healed.map((h) => `- ${h.intent ? `${h.intent}: ` : ""}${h.from} → ${h.to}（${h.by === "table" ? "置き換え表" : "推定"}）`);
}
