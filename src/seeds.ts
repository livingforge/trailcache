import fs from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import { q, toCode, type LocatorSpec } from "./locator.ts";
import { OTP_HELPER, otpSource } from "./otp.ts";
import type { RecordedStep, ToolCall } from "./schema.ts";
import { resolveSecret, scrubCode, scrubDeep } from "./secrets.ts";

/**
 * seed = 前提条件（ログイン済み・カートに商品がある など）を満たした状態の再利用。
 *   - 定義（knowledge/seeds/<name>.json）: 前提を満たす検証済みの操作列。LLM なしで再生できる
 *   - テスト（tests/seeds/index.ts）: seed ごとの関数。生成テストは最初に await seeds['<name>'](page) を呼ぶ
 * 1つのシナリオで一度前提を満たせば、後続のシナリオは前提の探索をやり直さなくて済む。
 *
 * ログイン状態（storageState）は保存して使い回さない。探索・テストのたびに seed の操作を再生してログインし直す。
 * 使い回すとサーバー側のセッションを共有するので、あるテストがログアウトすると、同じ状態を使うほかのテストや
 * 並列の探索がログイン画面に戻される。
 */
export interface SeedStep {
  intent: string;
  kind: RecordedStep["kind"];
  code: string;
  call: ToolCall;
  /**
   * この操作の後、この画面になるのを待つ（base の seed の終わり、ログイン画面へ移る操作）。
   * アプリ内はパス（/login）、別ドメインはホスト付き（idp.example.com/login）。;jsessionid= のような区切りの中のパラメーターは比べない
   */
  waitAfter?: string;
  /** この操作の後に操作対象になっているページの変数名（最初のページ page 以外のとき。ログインボタンで開いた別ウィンドウなど） */
  on?: string;
  /**
   * この操作の後、このページ（変数名）を以降の「最初のページ（page）」にする。
   * 別ウィンドウで終わる seed の上に積んだ seed で、元の seed の終わりに付く（その後の操作は page として記録されている）
   */
  rebind?: string;
}

/** ログインの後に出ることがある案内と、閉じるまでに押すボタン（before を順に押してから close） */
export interface Interrupt {
  dialog: string;
  close: LocatorSpec;
  before?: LocatorSpec[];
}

export interface Seed {
  name: string;
  /** 満たす前提条件（仕様の文言。例: ログイン済み） */
  covers: string[];
  /** 別の seed の上に積んだ場合、その名前（steps は base の分も含めて展開済み） */
  base?: string;
  steps: SeedStep[];
  /** 前提を満たし終えた時点の画面（seed の関数はこの URL になるのを待って終わる） */
  endPath?: string;
  /**
   * 前提を満たし終えた時点で操作していたページの変数名（最初のページ page 以外のとき）。
   * ログインすると業務の画面が別ウィンドウで開くアプリでは、seed はそのウィンドウで終わる。seed の関数はそのページを返し、
   * テスト・探索・クロールはそのページを「最初のページ（page）」として続ける
   */
  endPage?: string;
  /**
   * ログアウトの操作（押すリンク・ボタン）。seed-login・save-seed が、ログイン後の画面から名前で見つけて覚える（違っていれば、人がここを書き換える）。
   * verified: 実際に押して、ログアウトできた（ログイン画面に戻った・ウィンドウが閉じた）ことを確かめた
   */
  logout?: { target: LocatorSpec; verified?: boolean };
  /**
   * この seed でログインした処理の終わりにログアウトするか。未指定なら全体の設定（TRAILCACHE_LOGOUT=1 でログアウトする）に従う。
   * 利用者ごとに変えたいとき（同時ログインを断るのが特定の権限だけ、など）に書く
   */
  logoutOnEnd?: boolean;
  /**
   * この seed の利用者を、同時に 1 つの処理だけが使うようにするか。未指定なら全体の設定（TRAILCACHE_EXCLUSIVE_LOGIN=1）に従う
   */
  exclusive?: boolean;
  /**
   * ログインの後に出ることがある案内のダイアログ（最初のログインだけの「ようこそ」など）と、閉じるボタン。
   * 出るかどうかはサーバーの状態で変わる（探索ではほかの処理が先に閉じていて出ず、データを戻したテストでは出る）。
   * 探索担当が seed の直後に閉じた操作から覚える。seed の関数は「出たら閉じる」（addLocatorHandler）を登録し、探索の seed の再生は出ていれば閉じる
   */
  interrupts?: Interrupt[];
  /**
   * この seed でログインする利用者（ログイン ID。env:NAME のこともある）。seed-login・ログインの仕事で作った seed と、その上に積んだ seed が持つ。
   * 無い seed は、記録した入力（ID 欄に入れたメールアドレス）から推す（seedLoginId）
   */
  user?: string;
  createdAt: string;
  createdBy: string;
}

export const SEED_NAME = /^[A-Za-z0-9][\w-]{0,40}$/;

/** seed の終わりで操作するページが、始めのページと違う（別ウィンドウで終わる）。テストは page = await seeds['<name>'](page) で受け取る */
export const seedSwitchesPage = (seed: Seed | undefined): boolean => !!seed && (!!seed.endPage || seed.steps.some((s) => !!s.rebind));
/** テストに書く seed の呼び出し（1 行） */
export const seedCallCode = (name: string, here = false): string => `${seedSwitchesPage(getSeed(name)) ? "page = " : ""}await seeds[${q(name)}](page${here ? ", { here: true }" : ""});`;

/**
 * 手順の途中で、いま出ているログイン画面にそのまま入力できる seed（here）。
 * 未ログインで開いた画面からログイン画面に移されたとき、入口を開き直すと「元の画面に戻る」情報（/login?next=… など）が失われるので、
 * 最初の入力の手前まで（入口を開く・「ログイン」のリンクを押す）を省き、ログイン後の画面も決めつけない（ログイン画面を離れるのだけ待つ）。
 * 別ウィンドウ・別ドメインのログインや、ログインの後に別の画面を開く seed・ほかの seed に積んだ seed は対象にしない
 */
export function seedLoginHere(seed: Seed): { skip: number; from: string; leave: string } | undefined {
  const skip = seed.steps.findIndex((s) => s.call.name === "act" && (s.call.input.action === "fill" || s.call.input.action === "type"));
  if (skip < 1 || seed.base || seedSwitchesPage(seed)) return undefined;
  const rest = seed.steps.slice(skip);
  if (rest.some((s) => s.on || s.kind === "goto") || rest.at(-1)!.waitAfter) return undefined;
  const lead = seed.steps[skip - 1];
  // 手前の操作で移った画面。分からなければ（入口以外の操作で、行き先を覚えていない）空になり、対象にしない
  const from = lead.waitAfter ?? (lead.kind === "goto" ? String(lead.call.input.path ?? "").replace(/\?[^#]*/, "") : "");
  // ID とパスワードの画面が分かれていれば、最後の画面を離れるのを待つ
  const leave = rest.reduce((p, s) => s.waitAfter ?? p, from);
  return from.startsWith("/") && leave.startsWith("/") ? { skip, from, leave } : undefined;
}

// ---- seed の利用者と、同じ名前の seed の置き換え ----------------------------------------------
// knowledge/seeds は仕様・run をまたいで共有される。名前（sato）や前提の文言（ログイン済み）が同じでも、
// ほかの仕様の別の利用者の seed のことがあるので、利用者を比べてから使う・置き換える。

const EMAIL_VALUE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
/** 比べるための値（env:NAME は中身。中身が分からなければ undefined） */
const plainOf = (v: string): string | undefined => {
  try {
    return resolveSecret(v).trim().toLowerCase() || undefined;
  } catch {
    return undefined;
  }
};
/** seed の操作で入力した値 */
const typedValues = (seed: Seed): string[] =>
  seed.steps
    .flatMap((s) =>
      s.call.name === "act" && (s.call.input.action === "fill" || s.call.input.action === "type") && typeof s.call.input.value === "string" ? [plainOf(s.call.input.value)] : [],
    )
    .filter((v): v is string => !!v);

/** seed でログインする利用者（比べるための値）。user があればそれ、無ければ入力したメールアドレス（最初のもの）。分からなければ undefined */
export function seedLoginId(seed: Seed): string | undefined {
  if (seed.user) return plainOf(seed.user);
  return typedValues(seed).find((v) => EMAIL_VALUE.test(v));
}

/**
 * seed がこの利用者（ログイン ID）でログインするか。true: 同じ / false: 別の利用者 / undefined: 分からない。
 * user の無い seed は、入力した値にその ID があれば同じ。無くてメールアドレスを入れていれば別の利用者（会社コードなど、ID 以外の入力だけでは決めない）
 */
export function seedIsUser(seed: Seed, user: string): boolean | undefined {
  const want = plainOf(user);
  if (!want) return undefined;
  if (seed.user) {
    const have = plainOf(seed.user);
    return have === undefined ? undefined : have === want;
  }
  const typed = typedValues(seed);
  if (typed.includes(want)) return true;
  return typed.some((v) => EMAIL_VALUE.test(v)) ? false : undefined;
}

const normCover = (s: string) => s.replace(/[\s、。・「」『』"'`]/g, "").toLowerCase();
const sameCovers = (a: string[], b: string[]): boolean => {
  const x = new Set(a.map(normCover));
  const y = new Set(b.map(normCover));
  return x.size === y.size && [...x].every((c) => y.has(c));
};

/**
 * 同じ名前の seed（prev）を next で置き換えてはいけない理由（よければ undefined）。同じ利用者・同じ前提での作り直しはよい。
 * 利用者か前提が違うと、prev を使っているほかのシナリオ・生成テスト（seeds['<name>'](page)）が、黙って別の状態から始まるようになる
 */
export function seedClash(prev: Seed, next: Seed): string | undefined {
  const who = seedLoginId(prev);
  if (who && seedIsUser(next, who) === false) return `別の利用者（${prev.user ?? who}）でログインする seed です`;
  if (!sameCovers(prev.covers, next.covers)) return `満たす前提が違います（既存: ${prev.covers.join("、")}／今回: ${next.covers.join("、")}）`;
  return undefined;
}

/** この seed でログインした処理（探索・クロールなど）の終わりにログアウトするか（操作を覚えていて、設定で選ばれているとき） */
export const seedLogsOut = (seed: Seed | undefined): boolean => !!seed?.logout && (seed.logoutOnEnd ?? config.logoutOnEnd);

const seedsDir = () => path.join(config.knowledgeDir, "seeds");
export const seedsModulePath = () => path.join(config.seedTestsDir, "index.ts");
/** 生成テスト（tests/generated）から seed の関数を読み込むパス */
export const seedsImportPath = () => path.relative(config.testsDir, seedsModulePath()).replace(/\\/g, "/");
const relCwd = (p: string) => path.relative(process.cwd(), p).replace(/\\/g, "/");

export function listSeeds(): Seed[] {
  if (!fs.existsSync(seedsDir())) return [];
  return fs
    .readdirSync(seedsDir())
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        return [JSON.parse(fs.readFileSync(path.join(seedsDir(), f), "utf8")) as Seed];
      } catch {
        return [];
      }
    });
}

export function getSeed(name: string): Seed | undefined {
  if (!SEED_NAME.test(name)) return undefined;
  const file = path.join(seedsDir(), `${name}.json`);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Seed) : undefined;
}

export function saveSeed(seed: Seed): void {
  if (!SEED_NAME.test(seed.name)) throw new Error(`seed 名は英数字・_・- で指定してください: ${seed.name}`);
  fs.mkdirSync(seedsDir(), { recursive: true });
  fs.writeFileSync(path.join(seedsDir(), `${seed.name}.json`), JSON.stringify(scrubDeep(seed), null, 2));
  writeSeedsModule();
}

/** seed を消す（確かめたら使えなかった seed を残さない）。最後の1つなら seed の関数も空にする */
export function deleteSeed(name: string): void {
  if (!SEED_NAME.test(name)) return;
  fs.rmSync(path.join(seedsDir(), `${name}.json`), { force: true });
  if (writeSeedsModule()) return;
  if (fs.existsSync(seedsModulePath()))
    fs.writeFileSync(seedsModulePath(), `// 自動生成（trailcache save-seed）。seed はありません。\nimport type { Page } from '@playwright/test';\n\nexport const seeds: Record<string, (page: Page, opts?: { here?: boolean }) => Promise<Page>> = {};\n\nexport async function logoutAll(): Promise<void> {}\n`);
}

/**
 * tests/seeds/index.ts: すべての seed を、検証済みの操作を並べた関数として書き出す。
 * 生成テストは最初に await seeds['<name>'](page) を呼び、テストごとに前提を満たし直す（ログイン状態を共有しない）。
 * 関数は、前提を満たし終えた時点で操作していたページを返す（ふつうは渡した page。ログイン後の画面が別ウィンドウで開くアプリでは、そのウィンドウ）。
 */
/** 確認コードの関数（tests/seeds/index.ts の otp）を使うコード */
export const USES_OTP = /\botp\.(?:codes|fill)\(/;

export function writeSeedsModule(): string | undefined {
  removeLegacySetupFiles();
  const seeds = listSeeds().sort((a, b) => a.name.localeCompare(b.name));
  if (!seeds.length) return undefined;
  const file = seedsModulePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const usesExpect = seeds.some((s) => s.steps.some((st) => st.code.includes("expect(")));
  // 二段階認証の確認コードを入れる seed があるか、取得元（TRAILCACHE_OTP）が設定されていれば、コードを取る関数も書き出す（src/otp.ts）。
  // 生成テストの手順の中の確認コード（探索担当の otp）も、ここの otp を import して使う
  const usesOtp = !!otpSource() || seeds.some((s) => s.steps.some((st) => USES_OTP.test(st.code)));
  const out = [
    `// 自動生成（trailcache save-seed）。${relCwd(seedsDir())}/*.json から作られます。直接編集しないでください。`,
    `// テストごとに前提（ログイン済みなど）を検証済みの操作で満たします。ログイン状態を共有しないので、`,
    `// あるテストがログアウトしても、ほかのテストには影響しません。`,
    `import { ${usesExpect ? "expect, " : ""}type Page } from '@playwright/test';`,
    ...(usesOtp ? [`import { createHmac } from 'node:crypto';`, ``, OTP_HELPER] : []),
    ``,
    `// テストの終わりのログアウト（生成テストの afterEach が logoutAll() を呼ぶ）。ログアウトの操作を覚えている seed だけが対象で、`,
    `// するかどうかは TRAILCACHE_LOGOUT=1（seed ごとの logoutOnEnd があればそちら）で決まる。既定はログアウトしない`,
    `const pending: (() => Promise<void>)[] = [];`,
    `export async function logoutAll(): Promise<void> {`,
    `  for (const logout of pending.splice(0).reverse()) await logout().catch(() => {});`,
    `}`,
    ``,
    `// here: いま出ているログイン画面にそのまま入力する（入口を開き直さない。ログイン後の画面はアプリに任せる）`,
    `export const seeds: Record<string, (page: Page, opts?: { here?: boolean }) => Promise<Page>> = {`,
    ...seeds.flatMap((seed) => [
      `  /** 満たす前提: ${seed.covers.join("、")} */`,
      `  ${q(seed.name)}: async (page${usesHere(seed) ? ", opts" : ""}) => {`,
      ...seed.steps.flatMap((s, i) => hereLines(seed, i, [
        ...s.code.split("\n").map((l) => `    ${l}`),
        // 別ウィンドウで終わる seed の上に積んだ分は、そのウィンドウを page として記録してある
        ...(s.rebind ? [`    page = ${s.rebind};`] : []),
        ...(s.waitAfter
          ? [
              s.waitAfter.startsWith("/")
                ? `    await ${pageAfter(s)}.waitForURL((u) => u.pathname.replace(/;[^/]*/g, '')${hashPart(s.waitAfter)} === ${q(s.waitAfter)});`
                : `    await ${pageAfter(s)}.waitForURL((u) => u.host + u.pathname.replace(/;[^/]*/g, '') === ${q(s.waitAfter)});`,
            ]
          : []),
      ])),
      // 別ウィンドウで終わる seed は、そのウィンドウを返す
      ...(seed.endPage ? [`    page = ${seed.endPage};`] : []),
      // 画面遷移（ログイン後のリダイレクトなど）が終わるのを待つ
      ...(seed.endPath ? [`    ${usesHere(seed) ? "if (!opts?.here) " : ""}await page.waitForURL((u) => u.pathname${hashPart(seed.endPath)} === ${q(seed.endPath)});`] : []),
      ...interruptLines(seed),
      ...logoutLines(seed),
      `    return page;`,
      `  },`,
    ]),
    `};`,
    ``,
  ];
  fs.writeFileSync(file, scrubCode(out.join("\n")));
  return file;
}

const usesHere = (seed: Seed): boolean => !!seedLoginHere(seed);

/** seed の i 番目の操作のコードを、here（seedLoginHere）のときは「入口を開かない・ログイン後の画面を決めつけない」ように分ける */
function hereLines(seed: Seed, i: number, lines: string[]): string[] {
  const here = seedLoginHere(seed);
  if (!here) return lines;
  const when = (cond: string, body: string[]) => (body.length ? [`    if (${cond}) {`, ...body.map((l) => `  ${l}`), `    }`] : []);
  if (i < here.skip) return when("!opts?.here", lines);
  if (i < seed.steps.length - 1) return lines;
  // 最後の操作に付いている、ログイン後の画面（ホームなど）の確認
  const after = lines.filter((l) => /^\s*await expect\(/.test(l));
  return [
    ...lines.filter((l) => !after.includes(l)),
    ...when("opts?.here", [`    await page.waitForURL((u) => u.pathname.replace(/;[^/]*/g, '')${hashPart(here.leave)} !== ${q(here.leave)});`]),
    ...when("!opts?.here", after),
  ];
}

/**
 * ログインの後に出ることがある案内（seed.interrupts）を、出たら閉じる。出なければ何もしない（テストの操作・検証の前に Playwright が確かめる）。
 * 同じページで seed をもう一度呼んでも二重に登録しない
 */
function interruptLines(seed: Seed): string[] {
  return (seed.interrupts ?? []).flatMap((it) => {
    const trigger = toCode(interruptTrigger(it), "page");
    return [
      `    // ログインの後に出ることがある案内「${it.dialog}」（出るかどうかはデータの状態で変わる）。出たら閉じる`,
      `    await page.removeLocatorHandler(${trigger});`,
      `    await page.addLocatorHandler(${trigger}, async () => {`,
      ...interruptClicks(it).map((c) => `      await ${toCode(c, "page")}.click();`),
      `    });`,
    ];
  });
}

/**
 * 案内のボタン（ダイアログの中に絞る）。ダイアログの名前では絞らない: 何段かある案内（「次へ」で見出しが変わる）は、
 * 段ごとにダイアログの名前が変わるので、どの段で出ていても当たるようにする。すでに within があればそのまま
 */
export function closeWithin(it: { close: LocatorSpec }): LocatorSpec {
  return it.close.within ? it.close : { ...it.close, within: { by: "role", value: "dialog" } };
}

/** 案内を閉じるまでに押すボタン（「次へ」…「始める」）。順に押す */
export function interruptClicks(it: Interrupt): LocatorSpec[] {
  return [...(it.before ?? []), it.close].map((close) => closeWithin({ close }));
}

/**
 * 「出たら閉じる」の合図にする要素。ボタン 1 つで閉じる案内はそのボタン（どの段でも当たる）。
 * 何段か進めて閉じる案内は、最初の段で出ているダイアログ（名前で絞る。ほかのダイアログの「次へ」に反応しないように）
 */
export function interruptTrigger(it: Interrupt): LocatorSpec {
  return it.before?.length && it.dialog ? { by: "role", value: "dialog", name: it.dialog, exact: true } : closeWithin(it);
}

/** ハッシュで画面を切り替えるアプリの場所（/#/c/general）は、待つ式にハッシュも入れる（中のクエリは外す。src/config.ts の hashRoute） */
function hashPart(p: string): string {
  return p.includes("#") ? ` + (/^#!?\\//.test(u.hash) ? u.hash.replace(/\\?.*$/, '') : '')` : "";
}

/** seed の関数の終わり: テストの終わりにログアウトする操作を予約する（確認ダイアログは OK。すでにログアウト済み・ウィンドウが閉じていれば何もしない） */
function logoutLines(seed: Seed): string[] {
  if (!seed.logout || seed.logoutOnEnd === false) return [];
  const when = seed.logoutOnEnd === true ? "" : `if (process.env.TRAILCACHE_LOGOUT === '1') `;
  return [
    `    ${when}pending.push(async () => {`,
    `      if (page.isClosed()) return;`,
    `      page.once('dialog', (d) => void d.accept().catch(() => {}));`,
    // ログアウトが今の画面に無ければ（メニューの画面にだけある、など）、seed の終わりの画面を開いてから押す
    ...(seed.endPath ? [`      if ((await ${toCode(seed.logout.target)}.count()) === 0) await page.goto(${q(seed.endPath)});`] : []),
    `      await ${toCode(seed.logout.target)}.click({ timeout: 5000 });`,
    `      await page.waitForLoadState().catch(() => {});`,
    `    });`,
  ];
}

/** その操作の後に操作対象になっているページの変数名（付け替えた後は page） */
const pageAfter = (s: SeedStep) => (s.rebind ? "page" : (s.on ?? "page"));

/** 以前の形式（seed ごとの setup ファイル + storageState）で自動生成したファイルを消す */
function removeLegacySetupFiles(): void {
  const dir = config.seedTestsDir;
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".setup.ts"))) {
    const p = path.join(dir, f);
    if (fs.readFileSync(p, "utf8").startsWith("// 自動生成（trailcache save-seed）")) fs.rmSync(p);
  }
}

/** begin / API モードの初期メッセージに載せる一覧 */
/** 前提に一致しない seed を説明付きで並べる数。これを超えた分は名前だけ（seed が増えても begin の出力が長くなりすぎないように） */
const SEEDS_DETAILED = 10;

/**
 * users: 仕様の利用者のログイン ID。どの利用者でもないと分かる seed（ほかの仕様で作った別の利用者の seed）は載せない。
 * 前提の文言（ログイン済み）が同じでも、それを使うと仕様と違う利用者で探索・テストすることになる
 */
export function renderSeeds(preconditions: string[], users: string[] = []): string {
  const seeds = listSeeds().filter((s) => !users.length || users.some((u) => seedIsUser(s, u) !== false));
  if (!seeds.length) return "";
  const line = (s: Seed, match: boolean) =>
    `- ${s.name}${match ? "（このシナリオの前提に一致しそう）" : ""}: ${s.covers.join("、")}（${s.steps.length} 操作${s.base ? `、${s.base} の上に構築` : ""}）`;
  const matched = seeds.filter((s) => s.covers.some((c) => preconditions.some((p) => similar(p, c))));
  const others = seeds.filter((s) => !matched.includes(s));
  const lines = [...matched.map((s) => line(s, true)), ...others.slice(0, SEEDS_DETAILED).map((s) => line(s, false))];
  const rest = others.slice(SEEDS_DETAILED);
  if (rest.length) lines.push(`- ほか ${rest.length} 件（名前のみ）: ${rest.map((s) => s.name).join("、")}`);
  return lines.join("\n");
}

function similar(a: string, b: string): boolean {
  const n = (s: string) => s.replace(/[\s、。・「」]/g, "");
  return n(a) === n(b) || n(a).includes(n(b)) || n(b).includes(n(a));
}
