import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import { q } from "./locator.ts";

/**
 * 秘密の値（パスワードなど）を、ファイルにも探索担当（LLM）にも渡さない仕組み。
 *
 * 利用者の JSON・仕様・CLI の --value / --password に `env:NAME` と書くと、それは環境変数 NAME への参照になる:
 *   - 記録（探索の結果・seed・リプレイ用キャッシュ・イベントのログ）には `env:NAME` のまま残る
 *   - ブラウザで入力する瞬間だけ、環境変数の中身を入れる（resolveSecret）
 *   - 生成するテストのコードは `process.env.NAME!` になる（valueCode）。テストを実行するときにも同じ環境変数が要る
 *   - 画面のスナップショット（入力欄の中身が出る）・コマンドの出力・ログに中身が出たら `env:NAME` に置き換える（scrub）
 *
 * 使った環境変数の名前（中身ではない）は <知識の置き場所>/secret-names.json に覚える。
 * CLI はこの名前の環境変数を毎回サーバーに渡し、サーバーの起動後に設定した・変えた値も使えるようにする。
 *
 * 仕様・コマンドに平文で書かれたパスワードも、見つけたら名前を付けて同じ参照に置き換える（registerSecret、src/spec-secrets.ts）。
 * その値だけは .trailcache/secrets.json（コミットしない）に置く。同じ名前の環境変数があれば、そちらを使う。
 * TRAILCACHE_PLAIN_PASSWORDS=1 で、この置き換えをしない（平文のまま記録する）。
 */
export const SECRET_REF = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;
/** 文中の参照（利用者の JSON・コマンドの引数から名前を拾う） */
const SECRET_REF_IN_TEXT = /\benv:([A-Za-z_][A-Za-z0-9_]*)/g;
/** これより短い値は置き換えない（短い文字列を出力の至る所で書き換えてしまう） */
const MIN_SCRUB_LENGTH = 4;

/** `env:NAME` なら NAME */
export const secretName = (v: unknown): string | undefined => (typeof v === "string" ? SECRET_REF.exec(v.trim())?.[1] : undefined);
export const isSecretRef = (v: unknown): boolean => secretName(v) !== undefined;

export class MissingSecretError extends Error {
  constructor(readonly secret: string) {
    super(
      `環境変数 ${secret} が設定されていません（env:${secret} の値）。設定してから、同じコマンドをもう一度実行してください。` +
        `\n（CLI は使った環境変数をサーバーに渡します。API 直結モード・生成テストの実行では、そのプロセスの環境変数に設定します）`,
    );
  }
}

const namesFile = () => path.join(config.knowledgeDir, "secret-names.json");
let names: Set<string> | undefined;

/** 平文で書かれていたパスワードの値の置き場所（ここ以外には書かない）。playwright.config.ts も同じ場所を読む */
export const secretsFile = () => path.resolve(process.env.TRAILCACHE_SECRETS_FILE ?? path.join(".trailcache", "secrets.json"));
const plainAllowed = () => process.env.TRAILCACHE_PLAIN_PASSWORDS === "1";
let stored: Record<string, string> = {};

function loadStored(): void {
  stored = {};
  try {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(secretsFile(), "utf8")) as Record<string, unknown>)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== "string" || !v) continue;
      stored[k] = v;
      names!.add(k);
      // 子プロセス（生成テストの実行）も同じ環境変数を読む。設定済みの環境変数が優先
      process.env[k] ||= v;
    }
  } catch {
    // まだ無い
  }
}

function knownNames(): Set<string> {
  if (names) return names;
  names = new Set();
  loadStored();
  try {
    for (const n of JSON.parse(fs.readFileSync(namesFile(), "utf8")) as unknown[]) if (typeof n === "string") names.add(n);
  } catch {
    // まだ無い
  }
  return names;
}

/** 使った環境変数の名前を覚える（中身は書かない） */
export function rememberSecretName(name: string): void {
  const set = knownNames();
  if (set.has(name)) return;
  set.add(name);
  try {
    fs.mkdirSync(path.dirname(namesFile()), { recursive: true });
    fs.writeFileSync(namesFile(), JSON.stringify([...set].sort(), null, 2) + "\n");
  } catch {
    // 名前を覚えられなくても、この処理の中の置き換えは効く
  }
}

/** 文中の `env:NAME` の名前を覚える（利用者の JSON などを受け取ったとき） */
export function rememberSecretRefs(text: string): void {
  for (const m of text.matchAll(SECRET_REF_IN_TEXT)) rememberSecretName(m[1]);
}

/** 入力する値: `env:NAME` なら環境変数の中身。無ければ MissingSecretError */
export function resolveSecret(v: string): string {
  const name = secretName(v);
  if (!name) return v;
  rememberSecretName(name);
  const val = process.env[name]; // secrets.json の値は knownNames() が環境変数に入れている
  if (val === undefined || val === "") throw new MissingSecretError(name);
  return val;
}

/** テストのコードに書く値: `env:NAME` なら process.env.NAME!、それ以外は文字列リテラル */
export const valueCode = (v: string): string => {
  const name = secretName(v);
  return name ? `process.env.${name}!` : q(v);
};

/** コードの中で参照している環境変数（process.env.NAME!）のうち、設定されていないもの */
export function missingSecretsInCode(code: string): string[] {
  knownNames();
  const out = new Set<string>();
  for (const m of code.matchAll(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)!/g)) if (!process.env[m[1]]) out.add(m[1]);
  return [...out];
}

/** 登録済みの秘密の値と同じなら、その参照（env:NAME） */
export function refOf(value: string): string | undefined {
  if (!value || plainAllowed()) return undefined;
  for (const n of knownNames()) if (process.env[n] === value) return `env:${n}`;
  return undefined;
}

/**
 * 平文のパスワードを登録し、参照（env:NAME）を返す。すでに登録済みの値なら、その参照。
 * label（利用者の名前）があれば TRAILCACHE_PASSWORD_<LABEL>。同じ利用者の値が変わったら新しい値にする。
 * batch: 同じ仕様の中で付けた名前（違う値に同じ名前を付けない）
 */
export function registerSecret(value: string, label = "", batch: Set<string> = new Set()): string {
  if (!value || plainAllowed() || secretName(value)) return value;
  const known = refOf(value);
  if (known) {
    batch.add(known.slice(4));
    return known;
  }
  const suffix = label.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const base = `TRAILCACHE_PASSWORD${suffix ? `_${suffix}` : ""}`;
  const taken = (n: string) => {
    const cur = process.env[n];
    if (!cur) return false;
    // 利用者が設定した環境変数・この仕様で使った名前・利用者の分からない値は、上書きしない
    return cur !== stored[n] || batch.has(n) || !suffix;
  };
  let name = base;
  for (let i = 2; taken(name); i++) name = `${base}_${i}`;
  batch.add(name);
  // 別のプロセス（API 直結モード）が書いた分を消さないよう、書く直前に読み直す
  loadStored();
  stored[name] = value;
  process.env[name] = value;
  const file = secretsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(stored, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  rememberSecretName(name);
  return `env:${name}`;
}

/** 画面の文言・コードの至る所に出る言葉。値がこれと同じでも、文中では置き換えない（入力する値としては参照にする） */
const COMMON_WORD = /^(?:password|passwd|pass|admin|user|demo|test|guest|login|secret|root|true|false|null)$/i;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 文中の値。英字だけ・数字だけの値は、別の語・番号の一部には当てない。メールアドレスの @ の前にも当てない */
const valueRe = (v: string) => {
  const word = /^[A-Za-z]+$|^\d+$/.test(v);
  return new RegExp(`${word ? "(?<![A-Za-z0-9_])" : ""}${escapeRe(v)}${word ? "(?![A-Za-z0-9_])" : ""}(?!@[\\w-]+\\.)`, "g");
};

/** 置き換える値（長いものから。値が別の値の一部のときに先に長い方を置き換える） */
function secretValues(): [string, string][] {
  const out: [string, string][] = [];
  for (const n of knownNames()) {
    const v = process.env[n];
    if (v && v.length >= MIN_SCRUB_LENGTH && !COMMON_WORD.test(v)) out.push([n, v]);
  }
  return out.sort((a, b) => b[1].length - a[1].length);
}

/** 文中に出た秘密の値を `env:NAME` に置き換える（スナップショット・エラー・テストの出力） */
export function scrub(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [n, v] of secretValues()) if (out.includes(v)) out = out.replace(valueRe(v), `env:${n}`);
  return out;
}

/** コードの中の秘密の値: 文字列リテラル全体なら process.env.NAME!、それ以外（コメントなど）は env:NAME */
export function scrubCode(code: string): string {
  if (!code) return code;
  let out = code;
  for (const [n, v] of secretValues()) {
    const esc = q(v).slice(1, -1);
    if (!out.includes(v) && !out.includes(esc)) continue;
    // seeds['demo1234'] のような名前は値ではない
    for (const s of new Set([esc, v])) out = out.replace(new RegExp(`(?<!\\[)(['"\`])${escapeRe(s)}\\1`, "g"), () => `process.env.${n}!`);
    if (esc !== v) out = out.replace(valueRe(esc), `env:${n}`);
    out = out.replace(new RegExp(`(?<!\\[['"])${valueRe(v).source}`, "g"), `env:${n}`);
  }
  return out;
}

/** 値ではなく名前・識別子を入れる項目（seed 名などが、たまたま秘密の値と同じでも変えない） */
const NAME_KEYS = new Set(["name", "id", "key", "type", "runId", "scenarioId", "seed", "base", "user", "covers", "labels"]);

/** 記録（探索の結果・seed・イベントなど）の中の秘密の値を置き換えた写し。code はコードとして、ほかは文として扱う */
export function scrubDeep<T>(v: T, key = ""): T {
  if (typeof v === "string") return (NAME_KEYS.has(key) ? v : key === "code" ? scrubCode(v) : scrub(v)) as T;
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, key)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubDeep(x, k)])) as T;
  return v;
}

/** JSON の文字列（エスケープ済み）の中の秘密の値を置き換える */
export function scrubJson(json: string): string {
  let out = json;
  for (const [n, v] of secretValues()) {
    const esc = JSON.stringify(v).slice(1, -1);
    for (const s of new Set([v, esc])) if (out.includes(s)) out = out.replace(valueRe(s), `env:${n}`);
  }
  return out;
}

/** CLI から渡された環境変数を、このプロセスに設定する（参照の名前の形のものだけ） */
export function applySecretEnv(env: unknown): void {
  if (!env || typeof env !== "object") return;
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== "string" || !v) continue;
    process.env[k] = v;
    rememberSecretName(k);
  }
}

/** テスト用: 覚えた名前を読み直す（知識の置き場所を変えたとき） */
export function resetSecretNames(): void {
  names = undefined;
}
