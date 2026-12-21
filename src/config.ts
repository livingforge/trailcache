import path from "node:path";
import { fileURLToPath } from "node:url";

type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * 利用者のプロジェクトの中の置き場所（作業ディレクトリ＝プロジェクト直下からの相対）。
 * - コミットするもの（生成テスト・Page Object・seed の関数・専用の Playwright 設定・知識）は trailcache/（TRAILCACHE_OUT_DIR）
 * - 捨ててよいもの（実行結果・サーバーの状態）は .trailcache/
 * smoke テストは TRAILCACHE_OUT_DIR=.trailcache/smoke-out で本物の置き場所を汚さない
 * authDir は以前の形式（storageState を保存して使い回す）の置き場所。今は書き込まない（smoke-cli で書かれないことを確かめる）
 */
export const DEFAULT_OUT_DIR = "trailcache";
const outRoot = () => process.env.TRAILCACHE_OUT_DIR ?? DEFAULT_OUT_DIR;
const outPaths = (root = outRoot()) => ({
  outDir: path.resolve(root),
  testsDir: path.resolve(root, "tests/generated"),
  seedTestsDir: path.resolve(root, "tests/seeds"),
  pagesDir: path.resolve(root, "tests/pages"),
  /** CLI が必ず --config で使う、trailcache 専用の Playwright 設定（無ければ templates/ から作る） */
  playwrightConfig: path.resolve(root, "playwright.config.ts"),
  authDir: path.resolve(root, ".auth"),
});

/** 知識の置き場所。既定は生成物の置き場所の下（trailcache/knowledge） */
const knowledgeRoot = () => process.env.TRAILCACHE_KNOWLEDGE_DIR ?? path.join(outRoot(), "knowledge");

/** このパッケージの場所（src/ から tsx で動かしても、ビルドした dist/ から動かしても同じ） */
export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 案内文に出す CLI の呼び出し方。bin/trailcache.mjs が決めて環境変数で渡す（利用者のプロジェクトでは node node_modules/trailcache/bin/trailcache.mjs） */
export const CLI = process.env.TRAILCACHE_CMD ?? "node bin/trailcache.mjs";

/** 環境変数から設定を作る（import した時点で 1 回。API の configure は環境変数を変えてから reloadConfig で作り直す） */
const fromEnv = () => ({
  /** 対象アプリの URL（trailcache.config.json の baseURL。CLI が環境変数に写す。未設定なら CLI が止める） */
  baseURL: process.env.BASE_URL ?? "",
  /**
   * 探索中に通信を許可する、対象アプリ以外のオリジン（カンマ区切り。例: 別オリジンの iframe・OAuth のポップアップ）。
   * それ以外の外部オリジンへの通信はブロックする
   */
  allowedOrigins: allowedOrigins(),
  /**
   * ログインを始める場所（TRAILCACHE_LOGIN_PATH。パスか完全な URL）。未指定なら baseURL のパスを開いて飛ばされた先を探す。
   * 入口（baseURL）からはログイン画面に行けないアプリ（ポータルと業務の入口が別・ログイン画面だけ別のパス）向け。
   * seed-login（prepare のログインの seed も）はここを開いて入力し、ログインなしの crawl はここも起点にする。
   * 別オリジンの URL なら、そのオリジンへの通信も許可する
   */
  loginPath: loginPath(),
  model: process.env.TRAILCACHE_MODEL ?? "claude-opus-5-5",
  explorerEffort: (process.env.TRAILCACHE_EXPLORER_EFFORT ?? "medium") as Effort,
  generatorEffort: (process.env.TRAILCACHE_GENERATOR_EFFORT ?? "high") as Effort,
  /** 1シナリオあたりのLLMターン上限（超えたら ambiguous として打ち切る） */
  maxTurns: Number(process.env.TRAILCACHE_MAX_TURNS ?? 40),
  /** シナリオ探索の並列数（シナリオごとに独立したブラウザコンテキスト） */
  concurrency: Number(process.env.TRAILCACHE_CONCURRENCY ?? 2),
  /** 時間のかかるコマンド（prepare・auto-gen・triage・replay・crawl・test-all）の応答を区切る秒数。0 で最後まで待つ */
  cmdWaitSec: Number(process.env.TRAILCACHE_CMD_WAIT_SEC ?? 90),
  /**
   * seed でログインした処理（探索・クロール・seed の確認・リプレイ・生成テスト）の終わりに、ログアウトしてから閉じる（TRAILCACHE_LOGOUT=1）。
   * 既定はログアウトしない（ブラウザを閉じるだけ）。同じ ID の同時ログインを断るアプリ・ログイン中の数に上限があるアプリ向け。
   * seed ごとに knowledge/seeds/<name>.json の logoutOnEnd（true / false）で上書きできる。ログアウトの操作は seed の logout に覚える
   */
  logoutOnEnd: process.env.TRAILCACHE_LOGOUT === "1",
  /**
   * 同じ利用者（ログイン ID）を、同時に 1 つの処理だけが使う（TRAILCACHE_EXCLUSIVE_LOGIN=1）。既定は制限なし。
   * 同じ ID の同時ログインを断るアプリ・後からのログインが前のログインを切るアプリ向け（src/login-lock.ts）。
   * seed ごとに knowledge/seeds/<name>.json の exclusive（true / false）で上書きできる
   */
  exclusiveLogin: process.env.TRAILCACHE_EXCLUSIVE_LOGIN === "1",
  /**
   * 探索・リプレイ・途中からの再開・編集の前に、仕様に書かれた方法でデータを初期状態に戻す（src/app-reset.ts）。
   * 既定で行う（生成テストの beforeEach と同じ呼び出し）。TRAILCACHE_RESET=0 で行わない
   */
  resetBeforeReplay: process.env.TRAILCACHE_RESET !== "0",
  /**
   * 初期化の前に、ほかの処理（並列の探索・テストの実行）がアプリを使い終わるのを待つ時間（ミリ秒）。TRAILCACHE_RESET_WAIT_SEC で秒を指定。
   * 待つのは、前の初期化の後にそのシナリオ自身がアプリを使っていたとき（再探索・編集）だけ。過ぎたら初期化を見送る
   */
  resetWaitMs: Math.max(0, Number(process.env.TRAILCACHE_RESET_WAIT_SEC ?? 180)) * 1000,
  /** crawl で同時にたどる利用者（seed）の数 */
  crawlConcurrency: Math.max(1, Number(process.env.TRAILCACHE_CRAWL_CONCURRENCY ?? 3)),
  /** 仕分け（triage）で既存のテストを実行するときの、操作 1 つの待ち時間（ミリ秒）。0 で制限なし */
  triageActionTimeoutMs: Number(process.env.TRAILCACHE_TRIAGE_ACTION_TIMEOUT ?? 5000),
  /** 生成テストが失敗したときにLLMで修正する回数 */
  maxFixAttempts: Number(process.env.TRAILCACHE_MAX_FIX ?? 2),
  headed: process.env.HEADED === "1",
  /** 実行結果（run ごとのフォルダー）。捨ててよい。TRAILCACHE_RUNS_DIR で変えられる */
  runsDir: path.resolve(process.env.TRAILCACHE_RUNS_DIR ?? path.join(".trailcache", "runs")),
  ...outPaths(),
  /** run をまたいで蓄積する知識（seed 定義・画面マップ・リプレイ用キャッシュ）。リポジトリにコミットする */
  knowledgeDir: path.resolve(knowledgeRoot()),
  /** 探索担当にヒントとして渡す対象アプリのソース（カンマ区切り） */
  sourceDirs: (process.env.TRAILCACHE_SOURCE ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  /** 生成テストで Page Object（tests/pages）を使う。TRAILCACHE_POM=0 で無効 */
  pom: process.env.TRAILCACHE_POM !== "0",
  /** リプレイの自己修復で、置き換え表に無い対象を推定で置き換える（src/heal.ts。誤った要素を選ぶことがあるので既定は無効） */
  healGuess: process.env.TRAILCACHE_HEAL_GUESS === "1",
  /**
   * 仕様の不備で手順が仕様どおりに実行できないとき、探索担当が操作を補って続きの手順も探索する（TRAILCACHE_BRIDGE=1、設定ファイルの bridge: true）。
   * 補いは食い違い（mismatch）として記録し、テストは仕様どおりの検証を残した test.fail になる（src/bridge.ts）。既定は無効
   */
  bridge: /^(1|true)$/i.test(process.env.TRAILCACHE_BRIDGE ?? ""),
  /** 1 シナリオで補える手順の数（TRAILCACHE_BRIDGE_LIMIT）。超えたら、そこで mismatch として終える */
  bridgeLimit: Math.max(1, Number(process.env.TRAILCACHE_BRIDGE_LIMIT ?? 2) || 2),
  dashboardPort: Number(process.env.DASHBOARD_PORT ?? 4300),
});

export const config = fromEnv();

/** 環境変数から設定を読み直す（同じオブジェクトを書き換えるので、import 済みの config にも反映される） */
export function reloadConfig(): void {
  Object.assign(config, fromEnv());
}

/**
 * アプリの入口（baseURL のパス。http://host/app/ なら /app/、パスが無ければ /）。crawl の開始位置と seed-login の入口の既定。
 * "/" で決め打ちすると、コンテキストパスの下で動くアプリ（Tomcat の /app/ など）ではサーバーの直下を開いてしまう
 */
export function entryPath(): string {
  try {
    const u = new URL(config.baseURL);
    return (u.pathname || "/") + u.search;
  } catch {
    return "/";
  }
}

/**
 * ハッシュで画面を切り替えるアプリ（#/c/general、#!/inbox）のハッシュ。画面の区別にパスと同じく使う。
 * ページ内リンク（#section）は画面の区別に使わないので ""。withQuery: false でハッシュの中のクエリ（#/auth?token=…）を外す
 */
export function hashRoute(hash: string, withQuery = true): string {
  if (!/^#!?\//.test(hash)) return "";
  return withQuery ? hash : hash.replace(/\?.*$/, "");
}

/** アプリ内の場所: パス＋クエリ＋画面を切り替えるハッシュ（/#/c/general） */
export const appLocation = (u: URL): string => u.pathname + u.search + hashRoute(u.hash);

/** ログインを始める場所: 設定（TRAILCACHE_LOGIN_PATH）があればそこ、無ければアプリの入口 */
export function loginEntry(): string {
  return config.loginPath ?? entryPath();
}

/** baseURL のフォルダー（/app/login.jsp → /app/、/app → /app/、パスが無ければ /） */
export function basePath(): string {
  const p = entryPath().split("?")[0];
  if (p.endsWith("/")) return p;
  const last = p.slice(p.lastIndexOf("/") + 1);
  return last.includes(".") ? p.slice(0, p.lastIndexOf("/") + 1) : `${p}/`;
}

/** 生成物の置き場所を切り替える（smoke テスト用。子プロセスの Playwright にも伝わるよう環境変数も設定する） */
export function setOutDir(root: string): void {
  process.env.TRAILCACHE_OUT_DIR = root;
  Object.assign(config, outPaths(root));
  if (!process.env.TRAILCACHE_KNOWLEDGE_DIR) config.knowledgeDir = path.resolve(knowledgeRoot());
}

function allowedOrigins(): string[] {
  const raw = process.env.TRAILCACHE_ALLOWED_ORIGINS ?? "";
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => new URL(s).origin);
  // ログインを始める場所が別オリジンなら、そこへの通信も許可する（明示して設定した場所なので）
  const login = loginPath();
  if (login && /^https?:/i.test(login) && !list.includes(new URL(login).origin)) list.push(new URL(login).origin);
  return list;
}

/** TRAILCACHE_LOGIN_PATH: アプリと同じオリジンならパス＋クエリに、別オリジンなら完全な URL のままにする。未指定は undefined */
function loginPath(): string | undefined {
  const raw = (process.env.TRAILCACHE_LOGIN_PATH ?? "").trim();
  if (!raw) return undefined;
  if (!/^https?:/i.test(raw)) return raw.startsWith("/") ? raw : `/${raw}`;
  const u = new URL(raw);
  // baseURL が未設定・不正なら比べられない（CLI が別に止める）。完全な URL のまま持つ
  let base = "";
  try {
    base = new URL(process.env.BASE_URL ?? "").origin;
  } catch {}
  return u.origin === base ? u.pathname + u.search : u.href;
}

/**
 * サーバーと CLI で知識・生成物の置き場所・許可オリジンが一致しているかの判定に使う（食い違えばサーバーを再起動する）。
 * bin/trailcache.mjs の envKey() と同じ計算
 */
export const envKey = () =>
  JSON.stringify([
    path.resolve(knowledgeRoot()),
    path.resolve(outRoot()),
    process.env.TRAILCACHE_ALLOWED_ORIGINS ?? "",
    config.logoutOnEnd,
    config.exclusiveLogin,
    config.resetBeforeReplay,
    process.env.TRAILCACHE_LOGIN_PATH ?? "",
    process.env.TRAILCACHE_OTP ?? "",
    process.env.TRAILCACHE_OTP_PATTERN ?? "",
    process.env.TRAILCACHE_PLAIN_PASSWORDS === "1",
    process.env.TRAILCACHE_SECRETS_FILE ?? "",
    config.bridge,
    config.bridgeLimit,
  ]);

/** 拒否時にサーバ側で既定のフォールバックモデルに切り替える（Claude API のベータ機能） */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
