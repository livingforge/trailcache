import type { PageClass, PomModel } from "./pom.ts";
import { pomRewrite } from "./pom.ts";
import type { CachedStep } from "./replay-cache.ts";

/**
 * 既存のテストに、操作の差分だけを当てる（LLM なし・決定的）。
 *
 * 画面が変わって探索し直すと、変更前の操作（リプレイのキャッシュ）と変更後の操作（新しい中間表現）が手元に残る。
 * 既存のテストは変更前の操作のコードを含んでいるので、変わった操作の行だけを書き換えれば、テストを書き直さずに済む。
 * 生成担当が足したもの（test.step の区切り・データの初期化・画面から読み取る変数）はそのまま残る。
 *
 * 当てられないとき（変更前のコードがテストに見つからない＝生成担当が書き換えた行）は、何も変えずに理由を返す。
 * その場合は呼び出し側が生成担当に差分を渡して直させる。
 */
export interface StepCode {
  specStep: number;
  code: string;
}

/** 操作の並びの差分。old / new はそれぞれの並びでの位置の範囲（終わりは含まない） */
export interface Hunk {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

/** 最長共通部分列で対応する位置の組を返す */
function lcs<A, B>(a: A[], b: B[], eq: (x: A, y: B) => boolean): [number, number][] {
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) t[i * w + j] = eq(a[i], b[j]) ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (eq(a[i], b[j])) pairs.push([i++, j++]);
    else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++;
    else j++;
  }
  return pairs;
}

/** 変更前と変更後の操作（コード）の差分 */
export function diffSteps(oldSteps: StepCode[], newSteps: StepCode[]): Hunk[] {
  return diffSeq(oldSteps, newSteps, (x, y) => x.code === y.code);
}

/** 2 つの並びの差分（同じとみなす条件は eq） */
export function diffSeq<T>(oldSteps: T[], newSteps: T[], eq: (x: T, y: T) => boolean): Hunk[] {
  const pairs = [...lcs(oldSteps, newSteps, eq), [oldSteps.length, newSteps.length] as [number, number]];
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  for (const [pi, pj] of pairs) {
    if (pi > i || pj > j) hunks.push({ oldStart: i, oldEnd: pi, newStart: j, newEnd: pj });
    i = pi + 1;
    j = pj + 1;
  }
  return hunks;
}

/**
 * テストに書かれている形のコードにする。Page Object のメンバーに置き換えるのは、そのクラスをテストがすでに使っている場合だけ
 * （使っていないクラスだと import とインスタンスの追加が要る。検証済みのロケーターを直接書けば、そのまま動く）
 */
export function stepCodes(steps: CachedStep[], pom: PomModel | undefined, source: string): StepCode[] {
  return steps.map((st) => {
    if (!pom) return { specStep: st.specStep, code: st.code };
    const used = new Map<string, PageClass>();
    const code = pomRewrite(pom, { ...st, seq: 0 }, used);
    const inFile = [...used.values()].every((c) => source.includes(`new ${c.className}(page)`));
    return { specStep: st.specStep, code: inFile ? code : st.code };
  });
}

export type PatchResult =
  /** applied: 実際に書き換えた差分の数（すでに当ててある差分は数えない。何度実行しても同じ結果になる） */
  | { ok: true; source: string; hunks: Hunk[]; applied: number }
  /** hunks: 当てようとした差分（生成担当に渡す） */
  | { ok: false; reason: string; hunks: Hunk[] };

/** テストの中で、変更前の操作がどの行にあるか（操作ごとに、最初の行と最後の行。見つからなければ undefined） */
function locate(lines: string[], oldSteps: StepCode[]): ({ first: number; last: number } | undefined)[] {
  const flat = oldSteps.flatMap((s, step) => s.code.split("\n").map((l) => ({ step, text: l.trim() })));
  const trimmed = lines.map((l) => l.trim());
  const at = new Map(lcs(flat, trimmed, (x, y) => x.text === y).map(([i, j]) => [i, j]));
  const out: ({ first: number; last: number } | undefined)[] = [];
  let k = 0;
  for (const s of oldSteps) {
    const n = s.code.split("\n").length;
    const first = at.get(k);
    // 複数行の操作は、テストの中でも続けて書かれている場合だけ「見つかった」とする
    const whole = first !== undefined && Array.from({ length: n }, (_, d) => at.get(k + d) === first + d).every(Boolean);
    out.push(whole ? { first: first!, last: first! + n - 1 } : undefined);
    k += n;
  }
  return out;
}

export function patchTest(source: string, oldSteps: StepCode[], newSteps: StepCode[]): PatchResult {
  const hunks = diffSteps(oldSteps, newSteps);
  if (!hunks.length) return { ok: true, source, hunks, applied: 0 };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const where = locate(lines, oldSteps);
  const whereNew = locate(lines, newSteps);
  let applied = 0;
  const indentOf = (line: number) => lines[line].match(/^\s*/)?.[0] ?? "";
  const render = (s: StepCode, indent: string) => s.code.split("\n").map((l) => indent + l);
  /** 行の置き換え・挿入。後ろから当てて、行番号がずれないようにする */
  const edits: { at: number; remove: number; insert: string[] }[] = [];
  for (const h of hunks) {
    const olds = Array.from({ length: h.oldEnd - h.oldStart }, (_, d) => h.oldStart + d);
    const news = newSteps.slice(h.newStart, h.newEnd);
    // すでに当ててある差分（変更後の操作がテストにあり、変更前の操作が残っていない）は飛ばす
    if (news.length && news.every((_, d) => whereNew[h.newStart + d]) && olds.every((i) => !where[i])) continue;
    applied++;
    const missing = olds.find((i) => !where[i]);
    if (missing !== undefined)
      return { ok: false, hunks, reason: `変更前の操作がテストに見つかりません（生成担当が書き換えた行）: ${oldSteps[missing].code.split("\n")[0]}` };
    if (olds.length) {
      // 変更前と変更後を順に 1 対 1 で置き換える（間にある test.step の区切りやコメントを残すため）。余りは最後の操作の所に足す・消す
      olds.forEach((oi, d) => {
        const w = where[oi]!;
        const insert = d < news.length ? render(news[d], indentOf(w.first)) : [];
        if (d === olds.length - 1) insert.push(...news.slice(d + 1).flatMap((s) => render(s, indentOf(w.first))));
        edits.push({ at: w.first, remove: w.last - w.first + 1, insert });
      });
      continue;
    }
    // 追加だけ: 前後の操作を手掛かりに置き場所を決める。仕様の手順番号が後ろの操作と同じなら、その前に入れる
    const prev = h.oldStart > 0 ? where[h.oldStart - 1] : undefined;
    const next = h.oldStart < oldSteps.length ? where[h.oldStart] : undefined;
    const withNext = next && news[0].specStep === oldSteps[h.oldStart].specStep && (!prev || oldSteps[h.oldStart - 1].specStep !== news[0].specStep);
    if (prev && !withNext) edits.push({ at: prev.last + 1, remove: 0, insert: news.flatMap((s) => render(s, indentOf(prev.first))) });
    else if (next) edits.push({ at: next.first, remove: 0, insert: news.flatMap((s) => render(s, indentOf(next.first))) });
    else return { ok: false, hunks, reason: `追加する操作の置き場所が決まりません（前後の操作がテストに見つからない）: ${news[0].code.split("\n")[0]}` };
  }
  for (const e of edits.sort((a, b) => b.at - a.at)) lines.splice(e.at, e.remove, ...e.insert);
  return { ok: true, source: lines.join(eol), hunks, applied };
}

/** 差分を人と生成担当が読める形にする（- 変更前 / + 変更後） */
export function renderHunks(hunks: Hunk[], oldSteps: StepCode[], newSteps: StepCode[]): string {
  return hunks
    .map((h) => {
      const step = (newSteps[h.newStart] ?? oldSteps[h.oldStart])?.specStep ?? 0;
      const minus = oldSteps.slice(h.oldStart, h.oldEnd).flatMap((s) => s.code.split("\n").map((l) => `- ${l}`));
      const plus = newSteps.slice(h.newStart, h.newEnd).flatMap((s) => s.code.split("\n").map((l) => `+ ${l}`));
      return [`@@ ${step ? `手順${step}` : "前提"}`, ...minus, ...plus].join("\n");
    })
    .join("\n");
}
