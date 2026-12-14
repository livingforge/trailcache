import { config } from "./config.ts";
import { getSeed, type Seed } from "./seeds.ts";

/**
 * 同じ利用者（ログイン ID）を、同時に 1 つの処理だけが使うようにする（TRAILCACHE_EXCLUSIVE_LOGIN=1。seed ごとに exclusive で上書き）。
 * 既定は制限なし（シナリオごとに別のブラウザで、同じ ID で同時にログインする）。同じ ID の同時ログインを断るアプリや、
 * 後からのログインが前のログインを切るアプリでは、並列の探索・クロール・seed の確認が互いを壊す。
 * 探索・クロール・リプレイ・seed の確認は 1 つのサーバープロセスの中で動くので、プロセスの中の順番待ちで足りる
 * （生成テストの実行は別プロセスで、1 ワーカーで順に動く。探索と同時には走らせないこと）。
 */
interface Hold {
  owner: object;
  label: string;
}
const held = new Map<string, Hold>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** この seed でログインする処理を、同時に 1 つに絞るか */
export const seedIsExclusive = (seed: Seed | undefined): boolean => !!seed && (seed.exclusive ?? config.exclusiveLogin);

/**
 * seed がログインする利用者を表すキー。別の名前の seed でも、同じ ID でログインするなら同じキーになる:
 * 土台の seed（base をたどった先）の、最初の入力（利用者 ID）の値。入力が無ければ土台の seed の名前
 */
export function loginKey(seed: Seed): string {
  let root = seed;
  for (let i = 0; i < 8 && root.base; i++) {
    const b = getSeed(root.base);
    if (!b) break;
    root = b;
  }
  const first = root.steps.find((s) => s.call?.name === "act" && /^(fill|type)$/.test(String(s.call.input?.action)) && typeof s.call.input?.value === "string");
  return first ? `id:${String(first.call.input.value)}` : `seed:${root.name}`;
}

/** キーの表示（案内用） */
export const loginLabel = (key: string): string => key.replace(/^id:/, "").replace(/^seed:/, "seed ");

/**
 * 利用者を使う番を取る。ほかの処理が使っていれば、空くまで maxWaitMs 待つ。取れなければ、使っている処理の名前を返す。
 * 同じ owner が同じキーを取り直すのはそのまま通す
 */
export async function acquireLogin(key: string, owner: object, label: string, maxWaitMs: number): Promise<{ ok: true } | { ok: false; holder: string }> {
  const start = Date.now();
  for (;;) {
    const h = held.get(key);
    if (!h || h.owner === owner) {
      held.set(key, { owner, label });
      return { ok: true };
    }
    if (Date.now() - start >= maxWaitMs) return { ok: false, holder: h.label };
    await sleep(250);
  }
}

/** owner が取っている番をすべて返す（処理の終わり・利用者の切り替え） */
export function releaseLogin(owner: object): void {
  for (const [key, h] of held) if (h.owner === owner) held.delete(key);
}

/** いま使われている利用者（案内・確認用） */
export const heldLogins = (): { key: string; label: string }[] => [...held].map(([key, h]) => ({ key, label: h.label }));
