import type Anthropic from "@anthropic-ai/sdk";
import { runAgentTask, type AgentTaskResult } from "./agent-runner.ts";
import { config, reloadConfig } from "./config.ts";
import { setClient } from "./llm.ts";
import type { Scenario } from "./schema.ts";
import { rememberSecretName, resetSecretNames, secretName } from "./secrets.ts";
import { TrailcacheService, type AgentTaskRef, type CmdResult, type RunSnapshot } from "./service.ts";

/**
 * TypeScript から trailcache を動かす API。
 *
 *   const tc = await Trailcache.create({ baseURL: "http://localhost:3000", secrets: { SATO_PASSWORD: pw } });
 *   try {
 *     const result = await tc.run({ spec: "specs/orders.md", users: [{ name: "sato", user: "sato@example.com", password: "env:SATO_PASSWORD" }] });
 *     for (const s of result.scenarios) console.log(s.id, s.explore, s.generate);
 *   } finally {
 *     await tc.close();
 *   }
 *
 * CLI（エージェント）と同じサービスを同じプロセスで動かす。サーバー・サブエージェントは使わない。
 * 機械で済まない所（推定でログインできない利用者・未分類のボタン・リプレイで通らないシナリオの探索・ドラフトで通らないテストの生成）は、
 * エージェントと同じ手順書で Claude API に任せる（llm: false なら任せずに止まり、agentTasks に残る）。
 *
 * 設定は 1 プロセスに 1 つ（内部の設定と環境変数を書き換える）。同時に 2 つ作らない。
 */

/** テストユーザー */
export interface TestUser {
  /** seed の名前（英数字・_・-） */
  name: string;
  /** ログイン ID（`env:NAME` なら環境変数 NAME の中身） */
  user: string;
  /**
   * パスワード。`env:NAME` なら環境変数 NAME への参照（中身はファイルに残らない）。
   * そのままの文字列を渡すと、既定では環境変数 TRAILCACHE_PASSWORD_<NAME> に入れて参照に置き換える（passwords: "literal" で、そのまま使う）
   */
  password: string;
  /** 仕様での呼び方（「佐藤でログイン」の「佐藤」） */
  labels?: string[];
  /** この利用者でログインした状態が満たす前提（仕様の前提条件の書き方。既定は「<labels[0]>でログイン済み」） */
  covers?: string;
}

export interface TrailcacheOptions {
  /** 対象アプリの URL（必須） */
  baseURL: string;
  /** ログインを始める場所（パスか完全な URL）。入口からログイン画面に行けないアプリ向け */
  loginPath?: string;
  /** 探索中に通信を許可する、対象アプリ以外のオリジン（別オリジンの iframe・IdP など） */
  allowedOrigins?: string[];
  /** 知識（seed・画面マップ・リプレイ）の置き場所。既定 knowledge */
  knowledgeDir?: string;
  /** 生成物（tests/）の置き場所のルート。既定はカレントディレクトリ */
  outDir?: string;
  /** 実行の記録（runs/<runId>）の置き場所。既定 runs */
  runsDir?: string;
  /** 探索のヒントにする対象アプリのソース（フォルダー） */
  source?: string[];
  /** 二段階認証の確認コードの取得元（url:<URL> / totp:<秘密鍵>。秘密鍵は secrets 経由で env:NAME にする） */
  otp?: string;
  otpPattern?: string;
  /** seed でログインした処理の終わりにログアウトする */
  logoutOnEnd?: boolean;
  /** 同じ利用者を同時に 1 つの処理だけが使う */
  exclusiveLogin?: boolean;
  /** 探索・再生の前に、仕様に書かれた方法でデータを初期状態に戻す。既定 true */
  resetBeforeReplay?: boolean;
  /**
   * 仕様の不備で手順が仕様どおりに実行できないとき、探索担当がその手順を補って続きを探索する（既定 false）。
   * 補った手順は仕様との食い違い（mismatch）になり、テストは仕様の対象の検証を残した test.fail になる
   */
  bridge?: boolean;
  /** 1 シナリオで補える手順の数。既定 2 */
  bridgeLimit?: number;
  /** 使う Claude のモデル。既定 claude-opus-5-5 */
  model?: string;
  explorerEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  generatorEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** 探索担当・生成担当を同時に動かす数。既定 2 */
  concurrency?: number;
  /** 探索担当・生成担当 1 つあたりのターンの上限。既定 80 */
  maxAgentTurns?: number;
  /** ブラウザを表示する */
  headed?: boolean;
  /** 生成テストで Page Object を使う。既定 true */
  pom?: boolean;
  /**
   * 秘密の値（環境変数の名前 → 中身）。このプロセスの環境変数に入れ、`env:NAME` で参照する。
   * 中身はファイル・ログ・探索担当に渡らない。生成テストを自分で実行するときも、同じ環境変数が要る
   */
  secrets?: Record<string, string>;
  /** TestUser.password にそのままの文字列を渡したとき: env（既定。環境変数に入れて参照にする）/ literal（そのまま使い、ファイルにも残る） */
  passwords?: "env" | "literal";
  /** Claude API のクライアント（既定は環境の認証情報で作る: ANTHROPIC_API_KEY か `ant auth login`） */
  anthropic?: Anthropic;
  /** 進み具合の表示（既定は表示しない） */
  log?: (msg: string) => void;
}

export interface StartInput {
  /** 仕様ファイル（Markdown など UTF-8 のテキスト）。scenarios を渡すなら省略できる */
  spec?: string;
  /** シナリオ（仕様ファイルの代わり） */
  scenarios?: Scenario[];
  /** 仕様の共通情報（対象 URL・テストユーザー・データなど）。仕様の文面より優先する */
  context?: string;
  /** テストユーザー（コードから渡した値は仕様に無くても使う） */
  users?: TestUser[];
  /** 探索のヒントにする対象アプリのソース（この run だけ） */
  source?: string[];
}

export interface StepOptions {
  /** 対象のシナリオ（既定はすべて） */
  only?: string[];
  /** 機械で済まない所を Claude API に任せる（既定 true）。false なら任せずに止まり、agentTasks に残る */
  llm?: boolean;
}

export interface GenerateOptions extends StepOptions {
  /** レビューの記録があっても、承認されていないシナリオも生成する */
  all?: boolean;
}

export interface RunResult extends RunSnapshot {
  /** この run で動かした探索担当・生成担当 */
  agents: AgentTaskResult[];
}

/** trailcache のコマンドが失敗した（出力はそのまま message に入る） */
export class TrailcacheError extends Error {
  constructor(
    readonly command: string,
    readonly output: string,
  ) {
    super(`${command}: ${output}`);
  }
}

export type { AgentTaskResult, AgentTaskRef, CmdResult, RunSnapshot, Scenario };
export type { ScenarioSnapshot } from "./service.ts";

export class Trailcache {
  private static active?: Trailcache;
  private readonly agents: AgentTaskResult[] = [];
  private closed = false;

  private constructor(
    private readonly service: TrailcacheService,
    private readonly opts: TrailcacheOptions,
  ) {}

  /** 設定を反映してサービスを用意する（ブラウザは最初に使うときに起動する） */
  static async create(opts: TrailcacheOptions): Promise<Trailcache> {
    if (Trailcache.active) throw new Error("Trailcache はすでに作られています（1 プロセスに 1 つ。前のものを close してから作る）");
    if (!opts.baseURL) throw new Error("baseURL を指定してください");
    if (opts.bridgeLimit !== undefined && !(Number.isInteger(opts.bridgeLimit) && opts.bridgeLimit >= 1)) throw new Error(`bridgeLimit は 1 以上の整数で: ${opts.bridgeLimit}`);
    configure(opts);
    const tc = new Trailcache(new TrailcacheService(`http://127.0.0.1:${config.dashboardPort}`), opts);
    Trailcache.active = tc;
    return tc;
  }

  /** start → prepare → explore → generate を続けて行う */
  async run(input: StartInput & GenerateOptions): Promise<RunResult> {
    const { runId } = await this.start(input);
    await this.prepare(runId, input);
    await this.explore(runId, input);
    await this.generate(runId, input);
    return this.result(runId);
  }

  /** run を作る（仕様を読み、共通操作の計画を作る。LLM なし） */
  async start(input: StartInput): Promise<RunSnapshot> {
    if (!input.spec && !input.scenarios?.length) throw new Error("spec か scenarios を指定してください");
    const users = input.users?.map((u) => this.userInput(u));
    const r = await this.cmd("start", {
      spec_path: input.spec,
      scenarios: input.scenarios,
      context: input.context,
      users,
      source: input.source,
    });
    const runId = r.text.match(/^run_id: (\S+)/m)?.[1];
    if (!runId) throw new TrailcacheError("start", r.text);
    return this.status(runId);
  }

  /**
   * 探索の前に機械で済むことを行う（仕分け・リプレイ・ログインの seed・画面マップ）。
   * 推定でログインできない利用者・未分類のボタンは探索担当に任せて、済んだら続きから進める
   */
  async prepare(runId: string, o: StepOptions = {}): Promise<RunSnapshot> {
    for (let round = 0; round < 4; round++) {
      await this.cmd("prepare", { run_id: runId });
      const tasks = this.status(runId).agentTasks.filter((t) => t.kind !== "scenario");
      if (!tasks.length || o.llm === false) break;
      await this.runAgents(tasks);
    }
    return this.status(runId);
  }

  /** リプレイで済まないシナリオを探索担当に任せる（計画の段の順に。段の中は並列） */
  async explore(runId: string, o: StepOptions = {}): Promise<RunSnapshot> {
    if (o.llm !== false) {
      const want = (sid: string) => !o.only?.length || o.only.includes(sid);
      let order = this.service.exploreOrder(runId);
      if (order.first && want(order.first)) {
        // リプレイの失敗が複数: 1 件だけ直して、ほかはリプレイし直す（同じ画面の変更なら LLM なしで直る）
        await this.runAgents([{ ref: `${order.first}@${runId}`, role: "explorer", kind: "scenario" }]);
        await this.cmd("replay", { run_id: runId });
        order = this.service.exploreOrder(runId);
      }
      for (const wave of order.waves) {
        const tasks = wave.filter(want).map((sid): AgentTaskRef => ({ ref: `${sid}@${runId}`, role: "explorer", kind: "scenario" }));
        if (tasks.length) await this.runAgents(tasks);
      }
    }
    await this.cmd("report", { run_id: runId });
    return this.status(runId);
  }

  /** テストを作る: 機械で済むもの（fixme・patch・ドラフト）をまとめて作り、通らないものだけ生成担当に任せる */
  async generate(runId: string, o: GenerateOptions = {}): Promise<RunSnapshot> {
    await this.cmd("auto-gen", { run_id: runId, ...(o.only?.length ? { only: o.only } : {}), ...(o.all ? { all: true } : {}) });
    if (o.llm !== false) {
      const tasks = this.status(runId).agentTasks.filter((t) => t.role === "generator");
      if (tasks.length) await this.runAgents(tasks);
    }
    return this.status(runId);
  }

  /** run の今の状態 */
  status(runId: string): RunSnapshot {
    return this.service.snapshot(runId);
  }

  /** run の状態と、動かした探索担当・生成担当 */
  result(runId: string): RunResult {
    return { ...this.status(runId), agents: this.agents.filter((a) => a.ref.endsWith(`@${runId}`)) };
  }

  /** 探索担当・生成担当を 1 つ動かす（ref: S1@<RUN>・LOGIN-sato@<RUN>・MAP@<RUN>） */
  async runAgent(ref: string, role: "explorer" | "generator" = "explorer"): Promise<AgentTaskResult> {
    const r = await runAgentTask({ service: this.service, role, ref, maxTurns: this.opts.maxAgentTurns, log: this.opts.log });
    this.agents.push(r);
    this.opts.log?.(`[${ref}] ${r.reply || r.aborted || "(返答なし)"}`);
    return r;
  }

  /**
   * サービスのコマンドをそのまま実行する（CLI と同じ名前・引数。例: command("review", { run_id, scenario_id: "S1", decision: "approve" })）。
   * 失敗しても例外にせず、結果（isError）を返す
   */
  command(cmd: string, args: Record<string, unknown> = {}): Promise<CmdResult> {
    return this.service.dispatch(cmd, args, { waitSec: 0 });
  }

  /** ブラウザ・デモアプリを閉じる */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.service.shutdown();
    if (Trailcache.active === this) Trailcache.active = undefined;
    if (this.opts.anthropic) setClient(undefined);
  }

  private async cmd(cmd: string, args: Record<string, unknown>): Promise<CmdResult> {
    const r = await this.command(cmd, args);
    this.opts.log?.(`$ ${cmd}\n${r.text}`);
    if (r.isError) throw new TrailcacheError(cmd, r.text);
    return r;
  }

  private async runAgents(tasks: AgentTaskRef[]): Promise<void> {
    const n = Math.max(1, this.opts.concurrency ?? config.concurrency);
    let i = 0;
    await Promise.all(
      Array.from({ length: Math.min(n, tasks.length) }, async () => {
        while (i < tasks.length) {
          const t = tasks[i++];
          await this.runAgent(t.ref, t.role);
        }
      }),
    );
  }

  /** テストユーザー → サービスの形（コードから渡した値は仕様に無くても使う） */
  private userInput(u: TestUser) {
    let password = u.password;
    if (!secretName(password) && (this.opts.passwords ?? "env") === "env") {
      const name = `TRAILCACHE_PASSWORD_${u.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
      process.env[name] = password;
      rememberSecretName(name);
      password = `env:${name}`;
    }
    return { name: u.name, user: u.user, password, labels: u.labels ?? [], ...(u.covers ? { covers: u.covers } : {}), from_user: true };
  }
}

/** オプションを環境変数に写して設定を読み直す（子プロセスの Playwright も同じ環境変数を読む） */
function configure(o: TrailcacheOptions): void {
  const env: Record<string, string | undefined> = {
    BASE_URL: o.baseURL,
    TRAILCACHE_LOGIN_PATH: o.loginPath,
    TRAILCACHE_ALLOWED_ORIGINS: o.allowedOrigins?.join(","),
    TRAILCACHE_KNOWLEDGE_DIR: o.knowledgeDir,
    TRAILCACHE_OUT_DIR: o.outDir,
    TRAILCACHE_RUNS_DIR: o.runsDir,
    TRAILCACHE_SOURCE: o.source?.join(","),
    TRAILCACHE_OTP: o.otp,
    TRAILCACHE_OTP_PATTERN: o.otpPattern,
    TRAILCACHE_LOGOUT: o.logoutOnEnd === undefined ? undefined : o.logoutOnEnd ? "1" : "0",
    TRAILCACHE_EXCLUSIVE_LOGIN: o.exclusiveLogin === undefined ? undefined : o.exclusiveLogin ? "1" : "0",
    TRAILCACHE_RESET: o.resetBeforeReplay === undefined ? undefined : o.resetBeforeReplay ? "1" : "0",
    TRAILCACHE_BRIDGE: o.bridge === undefined ? undefined : o.bridge ? "1" : "0",
    TRAILCACHE_BRIDGE_LIMIT: o.bridgeLimit === undefined ? undefined : String(o.bridgeLimit),
    TRAILCACHE_MODEL: o.model,
    TRAILCACHE_EXPLORER_EFFORT: o.explorerEffort,
    TRAILCACHE_GENERATOR_EFFORT: o.generatorEffort,
    TRAILCACHE_CONCURRENCY: o.concurrency === undefined ? undefined : String(o.concurrency),
    HEADED: o.headed === undefined ? undefined : o.headed ? "1" : "0",
    TRAILCACHE_PLAIN_PASSWORDS: o.passwords === undefined ? undefined : o.passwords === "literal" ? "1" : "0",
    TRAILCACHE_POM: o.pom === undefined ? undefined : o.pom ? "1" : "0",
  };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
  // 対象アプリのソースを指定しなければ、ヒントは使わない（デモアプリの既定を使わない）
  process.env.TRAILCACHE_SOURCE ??= "";
  reloadConfig();
  resetSecretNames();
  for (const [k, v] of Object.entries(o.secrets ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`secrets の名前は英数字と _ で: ${k}`);
    process.env[k] = v;
    rememberSecretName(k);
  }
  if (o.anthropic) setClient(o.anthropic);
}
