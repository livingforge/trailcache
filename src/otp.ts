import { createHmac } from "node:crypto";

/**
 * 二段階認証の確認コード（LLM なし）。コードは毎回変わるので、記録した操作の再生（seed）では通れない。
 * 取得元を TRAILCACHE_OTP で指定すると、seed の再生・生成テストのたびに新しいコードを取って入れる:
 *   url:<URL>   テスト用の受信箱・SMS の API など。{user} はログインの利用者名（URL エンコード）に置き換える。
 *               ログインボタンを押す前の中身を覚え、押した後に新しく現れたコードを使う（TRAILCACHE_OTP_PATTERN、既定は 6 桁の数字）
 *   totp:<秘密鍵> 認証アプリ（TOTP、RFC 6238。Base32 の秘密鍵、30 秒・6 桁）
 * 秘密鍵は設定ファイルに書かず、環境変数で渡す（リポジトリに入れない）
 */
export type OtpSource = { kind: "url"; url: string; pattern: RegExp } | { kind: "totp"; secret: string };

export const DEFAULT_OTP_PATTERN = String.raw`(?<!\d)\d{6}(?!\d)`;

export function otpSource(raw = process.env.TRAILCACHE_OTP ?? "", pattern = process.env.TRAILCACHE_OTP_PATTERN ?? ""): OtpSource | undefined {
  const v = raw.trim();
  if (v.startsWith("url:")) return { kind: "url", url: v.slice(4).trim(), pattern: new RegExp(pattern || DEFAULT_OTP_PATTERN, "g") };
  if (v.startsWith("totp:")) return { kind: "totp", secret: v.slice(5).trim() };
  return undefined;
}

/** 取得元の説明（秘密鍵は出さない） */
export const describeOtp = (s: OtpSource) => (s.kind === "url" ? `受信箱 ${s.url}` : "TOTP（認証アプリ）");

function base32(s: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of s.replace(/[\s=-]/g, "").toUpperCase()) {
    const i = alphabet.indexOf(c);
    if (i < 0) throw new Error("TOTP の秘密鍵が Base32 ではありません");
    bits += i.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

export function totp(secret: string, now = Date.now(), digits = 6, period = 30): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / period)));
  const h = createHmac("sha1", base32(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, "0");
}

/** HTML の文字だけ（タグ・スクリプト・スタイルの中の数字をコードと取り違えない） */
const textOf = (html: string) => html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
/** メールの本文のページ（一度届いたメールは変わらないので、取り直さない） */
const mailPages = new Map<string, string[]>();

/**
 * 受信箱にある確認コード（現れた順）。TOTP は空。
 * 受信箱のページにコードが無い（一覧に件名だけが並ぶ）ときは、ページの中の同じサイトへのリンク先（メールの本文）を 20 件まで開いて探す
 */
export async function otpCodes(src: OtpSource, user: string): Promise<string[]> {
  if (src.kind === "totp") return [];
  const url = src.url.replaceAll("{user}", encodeURIComponent(user));
  const match = (t: string) => [...t.matchAll(src.pattern)].map((m) => m[1] ?? m[0]);
  const res = await fetch(url);
  const raw = await res.text();
  const html = /html/i.test(res.headers.get("content-type") ?? "");
  const codes = match(html ? textOf(raw) : raw);
  if (codes.length || !html) return codes;
  const base = new URL(url);
  const all = [...new Set([...raw.matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)].map((m) => new URL(m[1].replace(/&amp;/g, "&"), base).href))]
    .filter((h) => new URL(h).origin === base.origin && h !== base.href);
  // 新しいメールが先頭・末尾のどちらに並ぶ受信箱でも拾えるよう、両端から 10 件ずつ
  const links = all.length > 20 ? [...all.slice(0, 10), ...all.slice(-10)] : all;
  const out: string[] = [];
  for (const h of links) {
    let found = mailPages.get(h);
    if (!found) {
      const r = await fetch(h);
      found = match(textOf(await r.text()));
      // コードのあるページ（メールの本文）だけ覚える（一覧・ナビのページは中身が変わる）
      if (r.ok && found.length) mailPages.set(h, found);
    }
    out.push(...found);
  }
  return out;
}

/** before（ログインボタンを押す前の中身）より後に現れたコードを待つ。TOTP は今のコード */
export async function waitOtp(src: OtpSource, user: string, before: string[], timeoutMs = 20_000): Promise<string> {
  if (src.kind === "totp") return totp(src.secret);
  const deadline = Date.now() + timeoutMs;
  let last = "";
  for (;;) {
    const now = await otpCodes(src, user).catch((err) => {
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      last = `${(err as Error).message}${cause ? `（${cause.code ?? cause.message}）` : ""}`;
      return [] as string[];
    });
    const left = new Map<string, number>();
    for (const c of before) left.set(c, (left.get(c) ?? 0) + 1);
    const fresh = now.filter((c) => {
      const n = left.get(c) ?? 0;
      if (n > 0) left.set(c, n - 1);
      return n === 0;
    });
    if (fresh.length) return fresh[fresh.length - 1];
    if (Date.now() > deadline)
      throw new Error(`${describeOtp(src)} に新しい確認コードが ${Math.round(timeoutMs / 1000)} 秒たっても届きません（ログインボタンを押す前 ${before.length} 件・今 ${now.length} 件${last ? `。取得の失敗: ${last}` : ""}）`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/**
 * 生成テストの seed 関数（tests/seeds/index.ts）に書き出す同じ処理。テストの実行時に TRAILCACHE_OTP（と TRAILCACHE_OTP_PATTERN）を読む。
 * テストは trailcache を読み込まない（node_modules の TypeScript は変換されない）ので、関数ごと書き出す（import { createHmac } from 'node:crypto' を添える）
 */
export const OTP_HELPER = `// 二段階認証の確認コード（trailcache が書き出す。TRAILCACHE_OTP=url:<受信箱の URL。{user} は利用者名> または totp:<Base32 の秘密鍵>）
export const otp = {
  source() {
    const raw = (process.env.TRAILCACHE_OTP ?? '').trim();
    if (!raw) throw new Error('二段階認証の確認コードの取得元 TRAILCACHE_OTP が設定されていません');
    return raw;
  },
  async codes(user: string): Promise<string[]> {
    const raw = otp.source();
    if (raw.startsWith('totp:')) return [];
    const url = raw.slice(4).trim().replaceAll('{user}', encodeURIComponent(user));
    const re = new RegExp(process.env.TRAILCACHE_OTP_PATTERN || ${JSON.stringify(DEFAULT_OTP_PATTERN)}, 'g');
    const text = (s: string) => s.replace(/<(script|style)\\b[\\s\\S]*?<\\/\\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
    const match = (s: string) => [...s.matchAll(re)].map((m) => m[1] ?? m[0]);
    const res = await fetch(url);
    const body = await res.text();
    const html = /html/i.test(res.headers.get('content-type') ?? '');
    const codes = match(html ? text(body) : body);
    if (codes.length || !html) return codes;
    // 一覧に件名だけが並ぶ受信箱: リンク先（メールの本文）からコードを探す
    const base = new URL(url);
    const all = [...new Set([...body.matchAll(/href\\s*=\\s*["']([^"'#]+)["']/gi)].map((m) => new URL(m[1].replace(/&amp;/g, '&'), base).href))]
      .filter((h) => new URL(h).origin === base.origin && h !== base.href);
    const links = all.length > 20 ? [...all.slice(0, 10), ...all.slice(-10)] : all;
    const out: string[] = [];
    for (const h of links) out.push(...match(text(await (await fetch(h)).text())));
    return out;
  },
  totp(secret: string): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const c of secret.replace(/[\\s=-]/g, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
    const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
    const h = createHmac('sha1', key).update(counter).digest();
    const o = h[h.length - 1] & 0xf;
    return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1000000).padStart(6, '0');
  },
  async wait(user: string, before: string[]): Promise<string> {
    const raw = otp.source();
    if (raw.startsWith('totp:')) return otp.totp(raw.slice(5).trim());
    for (let i = 0; i < 20; i++) {
      const left = [...before];
      const fresh = (await otp.codes(user).catch(() => [] as string[])).filter((c) => {
        const k = left.indexOf(c);
        if (k >= 0) left.splice(k, 1);
        return k < 0;
      });
      if (fresh.length) return fresh[fresh.length - 1];
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('新しい確認コードが 20 秒たっても届きません（TRAILCACHE_OTP: ' + raw.split(':')[0] + '）');
  },
  /** 確認コードを入れて送る。入力欄が 1 つならそのまま、桁ごとに分かれていれば 1 桁ずつ */
  async fill(page: import('@playwright/test').Page, user: string, before: string[], boxes: import('@playwright/test').Locator[], submit?: import('@playwright/test').Locator): Promise<void> {
    const code = await otp.wait(user, before);
    if (boxes.length === 1) await boxes[0].fill(code);
    else for (const [i, box] of boxes.entries()) await box.fill(code[i] ?? '');
    if (submit) await submit.click();
    else await boxes[boxes.length - 1].press('Enter');
  },
};
`;
