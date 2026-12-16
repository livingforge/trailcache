import { EMAIL } from "./plan.ts";
import type { Scenario } from "./schema.ts";
import { registerSecret, scrub, secretName } from "./secrets.ts";

/**
 * 仕様に平文で書かれたパスワードを見つけて、参照（env:NAME）に置き換える（LLM なし）。
 * run に保存する前・LLM に渡す前に通す。見つけるのは次の書き方だけで、文章の中に埋もれた値は拾えないことがある:
 *   demo@example.com / password123　　パスワードはすべて password123　　パスワード: Abc-123　　パスワードに「abc」を入力
 *   Abc-123 をパスワード欄に入力　　| ユーザー | パスワード | の表
 * 「誤ったパスワード xxx」は、本物ではなくテストの入力値なので置き換えない。
 */
const TOKEN = "[!#-&*+\\-.\\/0-9:;=?@A-Z\\[\\]^_a-z{}~]";
const WRONG = /(?:誤|間違|違う|違った|不正|無効|異なる|wrong|invalid|incorrect)[^。\n]{0,12}$/i;
/** 「パスワードは 8文字以上」「パスワードを 1234 回」のような、値ではない数 */
const UNIT_AFTER = /^\s*(?:文字|桁|回|分|日|時間|秒|件|characters?|chars?|digits?)/i;

/** 文の終わりの . などを値に含めない */
const trimEnd = (t: string) => t.replace(/[.:;]+$/, "");
const notValue = (t: string) => !!secretName(t) || /^env:/.test(t) || /^https?:/i.test(t) || /@[\w-]+\./.test(t) || /^[-=:|*_.\/]+$/.test(t);

const JP_LEAD = String.raw`パスワード(?:の?入力欄|の?欄)?[」』"'\x60*]*(?:\s*(?:には|に|は|を|が|[:：=\/])\s*|\s+|(?=[「『"'\x60]))(?:すべて|全員|全て|共通で|共通)?\s*`;
const EN_LEAD = String.raw`\b(?:password|passwd|pw)["'\x60*]*\s*[:：=]\s*`;
const FORWARD = new RegExp(`(${JP_LEAD}|${EN_LEAD})([「『"'\`*]*)(${TOKEN}+)`, "gi");
/** ID/パスワード: demo1 / pass123 */
const PAIR_HEAD = String.raw`(?:ID|ユーザー名?|ユーザーID|利用者名?|アカウント|メール(?:アドレス)?|user(?:name)?)\s*[\/・と]\s*(?:パスワード|password|pw)`;
const PAIR = new RegExp(`(${PAIR_HEAD}["'\`*]*\\s*(?:は|[:：=])\\s*["'\`]?([^\\s\\/"'\`]+)["'\`]?\\s*\\/\\s*["'\`]?)(${TOKEN}+)`, "gi");
const PAIR_BEFORE = /(?:ID|ユーザー名?|利用者名?|アカウント|メール(?:アドレス)?|user(?:name)?)\s*[\/・と]\s*$/i;
const BACKWARD = new RegExp(`(?<!${TOKEN})(${TOKEN}{4,})([」』"'\`]?\\s*を\\s*[「『"'\`]?パスワード)`, "g");
const AFTER_EMAIL = new RegExp(`(${EMAIL.source}[\`"'*]*\\s*\\/\\s*[\`"'*]*)(${TOKEN}+)`, "g");

export function protectSpecText(text: string, batch: Set<string> = new Set()): string {
  if (!text) return text;
  let out = protectTables(text, batch);
  out = out.replace(AFTER_EMAIL, (all, lead: string, raw: string) => {
    const t = trimEnd(raw);
    return !t || notValue(t) ? all : lead + registerSecret(t, lead.split("@")[0], batch) + raw.slice(t.length);
  });
  out = out.replace(PAIR, (all, lead: string, user: string, raw: string) => {
    const t = trimEnd(raw);
    return t.length < 4 || notValue(t) ? all : lead + registerSecret(t, user.split("@")[0], batch) + raw.slice(t.length);
  });
  out = out.replace(FORWARD, (all, lead: string, quote: string, raw: string, at: number, whole: string) => {
    const t = trimEnd(raw);
    if (t.length < 4 || notValue(t) || PAIR_BEFORE.test(whole.slice(0, at)) || WRONG.test(whole.slice(0, at)) || (/^\d+$/.test(t) && UNIT_AFTER.test(whole.slice(at + all.length)))) return all;
    // 引用符も「は」も無い英単語だけの語（パスワード field など）は値とみなさない
    if (!quote && /^[A-Za-z]+$/.test(t) && !/パスワードは/.test(lead)) return all;
    return lead + quote + registerSecret(t, "", batch) + raw.slice(t.length);
  });
  out = out.replace(BACKWARD, (all, t: string, tail: string, at: number, whole: string) =>
    notValue(t) || /^[A-Za-z]+$/.test(t) || WRONG.test(whole.slice(0, at)) ? all : registerSecret(t, "", batch) + tail,
  );
  // 見つけた値がほかの書き方で出てくる所も置き換える
  return scrub(out);
}

/** Markdown の表の「パスワード」の列 */
function protectTables(text: string, batch: Set<string>): string {
  const lines = text.split("\n");
  let col = -1;
  return lines
    .map((line, i) => {
      if (!/^\s*\|/.test(line)) {
        col = -1;
        return line;
      }
      const cells = line.split("|");
      if (/^\s*\|[\s:|-]+$/.test(lines[i + 1] ?? "")) {
        col = cells.findIndex((c) => /^[\s*`]*(?:パスワード|password|pw)[\s*`]*$/i.test(c));
        return line;
      }
      const value = col >= 0 ? cells[col]?.match(/^[\s`*]*([!-~]*[^\s`*])[\s`*]*$/)?.[1] : undefined;
      if (!value || !/^[!-~]+$/.test(value) || notValue(value)) return line;
      const user = line.match(new RegExp(EMAIL.source))?.[0].split("@")[0] ?? "";
      const ref = registerSecret(value, user, batch);
      cells[col] = cells[col].replace(value, () => ref);
      return cells.join("|");
    })
    .join("\n");
}

export function protectScenarios(list: Scenario[], batch: Set<string> = new Set()): Scenario[] {
  const p = (s: string) => protectSpecText(s, batch);
  return list.map((s) => ({ ...s, title: p(s.title), preconditions: s.preconditions.map(p), steps: s.steps.map(p), expected: s.expected.map(p) }));
}
