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

function knownNames(): Set<string> {
  if (names) return names;
  names = new Set();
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
  const val = process.env[name];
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
  const out = new Set<string>();
  for (const m of code.matchAll(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)!/g)) if (!process.env[m[1]]) out.add(m[1]);
  return [...out];
}

/** 置き換える値（長いものから。値が別の値の一部のときに先に長い方を置き換える） */
function secretValues(): [string, string][] {
  const out: [string, string][] = [];
  for (const n of knownNames()) {
    const v = process.env[n];
    if (v && v.length >= MIN_SCRUB_LENGTH) out.push([n, v]);
  }
  return out.sort((a, b) => b[1].length - a[1].length);
}

/** 文中に出た秘密の値を `env:NAME` に置き換える（スナップショット・エラー・テストの出力） */
export function scrub(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [n, v] of secretValues()) if (out.includes(v)) out = out.split(v).join(`env:${n}`);
  return out;
}

/** JSON の文字列（エスケープ済み）の中の秘密の値を置き換える */
export function scrubJson(json: string): string {
  let out = json;
  for (const [n, v] of secretValues()) {
    const esc = JSON.stringify(v).slice(1, -1);
    for (const s of new Set([v, esc])) if (out.includes(s)) out = out.split(s).join(`env:${n}`);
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
