/**
 * エージェント向けコマンドの実装（通信方式に依存しない）。常駐サーバー（src/server.ts）が保持し、
 * CLI（bin/trailcache.mjs）からの HTTP リクエストをここに振り分ける。
 *
 * API 直結モード（src/api-mode.ts）と同じブラウザツール・中間表現・イベントログを使うので、ダッシュボードも共通。
 */
import fs from "node:fs";
import { MissingSecretError, refOf, registerSecret, rememberSecretRefs, resolveSecret, scrub, scrubCode, scrubDeep } from "./secrets.ts";
import { protectScenarios, protectSpecText } from "./spec-secrets.ts";
import path from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { z } from "zod";
import { ensureApp } from "./app.ts";
import { briefingSections, writeSourceHints } from "./briefing.ts";
import { withCleanApp, type ResetResult } from "./app-reset.ts";
import { loadDraft, saveDraft, trailOf } from "./draft-trail.ts";
import { editError, EditInput, editTrail, renderTrail, reopenTrail } from "./trail-edit.ts";
import { BrowserSession, browserToolSpecs, emitMapUpdate, executeLogged, stepRangeError, undeclaredText, undeclaredUses } from "./browser-tools.ts";
import { fileURLToPath } from "node:url";
import { CLI, config, entryPath, loginEntry } from "./config.ts";
import { crawl, seedLogin, verifySeedReplay } from "./crawler.ts";
import { EventLog, makeRunId } from "./events.ts";
import { renderFlowMap, renderScenarioFlow } from "./flow-map.ts";
import { mapSnapshot } from "./screen-map.ts";
import { buildReport, completeFinish, mismatchFinishError } from "./build-report.ts";
import { pendingButtons, recordJudgments, sameButton, VERDICTS, type ButtonEntry, type Verdict } from "./buttons.ts";
import { draftTest, mismatchMode, reportForLLM, runPlaywright, runPlaywrightSuite, verifySeedFunction, type SuiteFileResult } from "./generator.ts";
import { renderHealed, snapshotKnownElements } from "./heal.ts";
import { diffSteps, patchTest, renderHunks, stepCodes, type StepCode } from "./patch.ts";
import { loadPrevious, persistExploration } from "./persist.ts";
import { buildPom, rewriteRenamedMembers, writePom } from "./pom.ts";
import { GENERATOR_RULES, HANDOFF_RULES, loginTaskRules, mapTaskRules } from "./prompts.ts";
import { beginRules, referenceSection, rulesAfter, rulesOnRequest } from "./rule-topics.ts";
import { loadReplayCache, scenarioKey } from "./replay-cache.ts";
import { replayInSession, replayPrefix, runReplay } from "./replay.ts";
import { buildPlan, findPrefixTrail, loginSeedName, readPlan, renderPlan, renderScenarioPlan, seedForScenario, seedOfUser, wavesOf, writePlan, type Plan, type PlanUser } from "./plan.ts";
import { renderMarkdown } from "./report.ts";
import { addNote, DECISION_LABEL, DECISIONS, generationBlockedReason, readNotes, readReview, writeReview, type Decision, type ReviewEntry } from "./review.ts";
import { destinationChoices, renderChoices } from "./destinations.ts";
import { FinishShape, ScenarioSchema, type ExplorationReport, type FinishInput, type Scenario, type ToolCall } from "./schema.ts";
import { deleteSeed, getSeed, listSeeds, saveSeed, SEED_NAME, seedCallCode, seedIsUser, seedLoginId, seedsModulePath, writeSeedsModule, type Seed } from "./seeds.ts";
import { acquireLogin, loginKey, loginLabel, releaseLogin, seedIsExclusive } from "./login-lock.ts";
import { parseSpecDetailed, readSpecText, specPreamble } from "./spec-parser.ts";
import { readTestIndex, recordTest } from "./test-index.ts";

export interface CmdResult {
  text: string;
  isError: boolean;
  /**
   * この結果で初めて要るようになった探索のルール（src/rule-topics.ts）。CLI は text の後ろに付けて表示する。
   * text と分けるのは、batch が途中の行の結果を先頭だけに切っても、ルールは切らずに最後にまとめて出せるようにするため
   */
  rules?: string;
}

interface Run {
  id: string;
  dir: string;
  events: EventLog;
  scenarios: Scenario[];
  /** 仕様の共通情報（対象URL・テストユーザーなど） */
  context: string;
  generateStarted: boolean;
  genStatus: Map<string, string>;
  /** ログインの seed を探索担当に任せる仕事（key: LOGIN-<name>）。runs/<RUN>/login-tasks.json */
  loginTasks: Record<string, LoginTask>;
  /** 最後の auto-gen で、機械では通らず生成担当が必要になったシナリオ */
  needGenerator?: string[];
}
interface Live {
  session: BrowserSession;
  scenario: Scenario;
  started: number;
  toolCalls: number;
  /**
   * この探索担当に見せたルールのトピック（src/rule-topics.ts）。begin のたびに作り直す（引き継いだ別のエージェントは見ていない）。
   * 無いのは、ルールを全部 begin に載せる仕事（リプレイの引き継ぎ・ログインの seed）
   */
  shownRules?: Set<string>;
  /** ログインの仕事のとき: 始める前にあった同じ名前の seed（確かめて使えなければ元に戻す） */
  login?: { prev?: Seed };
}

/**
 * trailcache seed-login --run で、推定ではログインできなかった利用者。探索担当（LLM）が begin LOGIN-<name>@<RUN> でログインして save-seed し、
 * finish でサーバーが seed の関数をテストと同じく Playwright で実行して確かめる（LLM が判断し、機械が確かめる）
 */
interface LoginTask {
  name: string;
  user: string;
  password: string;
  path?: string;
  covers: string;
  /** 推定でログインできなかった理由（探索担当への手掛かり） */
  reason: string;
  status: "pending" | "exploring" | "done" | "failed";
  note?: string;
}
const loginSid = (name: string) => `LOGIN-${name}`;

/** 2 つの場所（パスか完全な URL）が同じ画面を指すか。末尾の / と #… は区別しない */
function samePlace(a: string, b: string): boolean {
  const norm = (x: string) => {
    try {
      const u = new URL(x, config.baseURL);
      const p = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
      return `${u.origin}${p}${u.search}`;
    } catch {
      return x;
    }
  };
  return norm(a) === norm(b);
}

/** ボタンを分類する仕事（begin MAP@<RUN> → classify MAP@<RUN>） */
const MAP_SID = "MAP";
/** 1 回の仕事で分類させるボタンの上限（残りは次の crawl の後に） */
const MAX_CLASSIFY = 120;

const Ids = { run_id: z.string(), scenario_id: z.string() };
/** テストユーザー（親が plan --users / start --scenarios で渡すとき） */
const UserZ = z.object({
  name: z.string().regex(SEED_NAME),
  user: z.string().min(1),
  password: z.string(),
  labels: z.array(z.string()).default([]),
  covers: z.string().optional(),
  /** 仕様の文面に無い ID・パスワードを、ユーザーが直接指定した（付けないと、仕様に無い値は受け付けない） */
  from_user: z.boolean().optional(),
});
const IdsZ = z.object(Ids);

const schemas: Record<string, z.ZodType> = {
  start: z.object({
    spec_path: z.string().optional(),
    scenarios: z.array(ScenarioSchema).optional(),
    users: z.array(UserZ).optional(),
    context: z.string().optional(),
    source: z.array(z.string()).optional(),
  }),
  plan: z.object({ run_id: z.string(), users: z.array(UserZ).optional() }),
  prepare: z.object({ run_id: z.string() }),
  "auto-gen": z.object({ run_id: z.string(), only: z.array(z.string()).optional(), all: z.boolean().optional() }),
  begin: z.object({ ...Ids, no_replay: z.boolean().optional(), part: z.number().int().positive().optional(), rules: z.string().optional() }),
  finish: z.object({ ...Ids, ...FinishShape }),
  report: z.object({ run_id: z.string() }),
  status: z.object({ run_id: z.string() }),
  "gen-input": z.object({ ...Ids, full: z.boolean().optional() }),
  triage: z.object({ run_id: z.string() }),
  patch: IdsZ,
  test: z.object({ ...Ids, file: z.string().optional() }),
  "test-all": z.object({ run_id: z.string() }),
  "gen-end": z.object({ ...Ids, status: z.enum(["failed", "passed"]), notes: z.string().default("") }),
  draft: IdsZ,
  replay: z.object({ run_id: z.string(), only: z.array(z.string()).optional() }),
  crawl: z.object({
    run_id: z.string().optional(),
    seeds: z.array(z.string().regex(SEED_NAME)).optional(),
    start: z.string().optional(),
    max: z.number().int().min(1).max(200).optional(),
    probe: z.boolean().optional(),
    access: z.boolean().optional(),
  }),
  classify: z.object({ ...Ids, items: z.array(z.object({ id: z.string(), verdict: z.enum(VERDICTS as [Verdict, ...Verdict[]]), reason: z.string().default("") })) }),
  "seed-login": z.object({
    name: z.string().regex(SEED_NAME),
    user: z.string().min(1),
    password: z.string(),
    path: z.string().optional(),
    covers: z.string().optional(),
    run_id: z.string().optional(),
  }),
  pom: z.object({ rename: z.boolean().optional() }),
  map: z.object({
    run_id: z.string().optional(),
    scenario_id: z.string().optional(),
    focus: z.string().optional(),
    depth: z.number().int().min(0).max(20).optional(),
    all: z.boolean().optional(),
    nav: z.boolean().optional(),
  }),
  steps: IdsZ,
  edit: EditInput.extend(Ids),
  note: z.object({ ...Ids, text: z.string().optional() }),
  review: z.object({
    run_id: z.string(),
    scenario_id: z.string().optional(),
    decision: z.enum(DECISIONS as [Decision, ...Decision[]]).optional(),
    notes: z.string().optional(),
    answers: z.array(z.string()).optional(),
    by: z.enum(["dashboard", "cli"]).default("cli"),
  }),
  // quiet: batch の途中の行（CLI が結果を先頭だけに切るので、その画面は探索担当に見えない）
  ...Object.fromEntries(browserToolSpecs.map((t) => [t.name, (t.schema as z.ZodObject).extend({ ...Ids, quiet: z.boolean().optional() })])),
};

/** 記録を変えないブラウザ操作 */
const READ_ONLY = new Set(["snapshot", "probe"]);

export const COMMANDS = Object.keys(schemas);

/** 応答を待ち時間で区切るコマンド（どれもテストの実行やブラウザ操作をまとめて行い、数分かかることがある） */
// test（生成担当の 1 件の実行）も区切る: 遅い画面のテストは 2 分を超え、Bash がバックグラウンドに回すと、
// 生成担当が終わった後もその実行が残り、親（claude -p）が終了しなくなる
const SLICED = new Set(["prepare", "auto-gen", "triage", "replay", "crawl", "test-all", "test"]);

interface Job {
  promise: Promise<void>;
  result?: CmdResult;
  started: number;
}

const ok = (text: string): CmdResult => ({ text, isError: false });
const fail = (text: string): CmdResult => ({ text, isError: true });

export interface ScenarioSnapshot {
  id: string;
  title: string;
  /** 探索の結果（pending: まだ / exploring: 探索中） */
  explore: "pending" | "exploring" | ExplorationReport["feasibility"];
  /** 探索の方式（replay: LLM なしの再生 / agent: 探索担当 / llm: API 直結） */
  mode?: ExplorationReport["mode"];
  summary?: string;
  assumptions: string[];
  openQuestions: string[];
  seed?: string;
  /** 既存のテストの仕分け（kept / fixme / broken / changed / new） */
  triage?: string;
  /** レビューの判断（approve / reexplore / exclude） */
  review?: string;
  /** 生成の状態（passed / passed(patch) / fixme / failing(N) / failed など） */
  generate?: string;
  /** 生成テストのファイル（あれば） */
  testFile?: string;
}

/** 探索担当・生成担当（LLM）が必要な仕事 */
export interface AgentTaskRef {
  ref: string;
  role: "explorer" | "generator";
  /** scenario: シナリオ / login: ログインの seed を作る / map: ボタンの分類 */
  kind: "scenario" | "login" | "map";
}

export interface RunSnapshot {
  runId: string;
  dir: string;
  scenarios: ScenarioSnapshot[];
  /** ログインの seed を探索担当に任せた仕事 */
  logins: { ref: string; name: string; status: string; note?: string }[];
  agentTasks: AgentTaskRef[];
  /** prepare の仕分け・リプレイが済んでいる */
  prepared: boolean;
}

export class TrailcacheService {
  private runs = new Map<string, Run>();
  private live = new Map<string, Live>(); // key: `${runId}/${scenarioId}`
  private genAttempts = new Map<string, number>();
  /** ドラフトをそのまま実行して落ちたときの出力（生成担当がそこだけ直す。key: `${runId}/${scenarioId}`） */
  private draftFailures = new Map<string, { output: string; errorContext?: string }>();
  private browser?: Promise<Browser>;
  /** 長くて分けた begin の出力（key: `${runId}/${scenarioId}`）。begin --part N で 2 部目以降を返す */
  private beginPages = new Map<string, string[]>();
  /** 時間のかかるコマンドの実行（key: コマンド + 引数）。CLI への応答は待ち時間で区切り、同じコマンドの再実行で続きを待つ */
  private jobs = new Map<string, Job>();
  /** 実行中の工程（run ごと。区切って返すときに進み具合として見せる） */
  private stage = new Map<string, string>();

  constructor(private readonly dashboardUrl: string) {}

  /** 探索中のシナリオ数 + 実行中のジョブ数（アイドル終了・再起動の判定に使う） */
  get activeSessions(): number {
    return this.live.size + [...this.jobs.values()].filter((j) => !j.result).length;
  }

  /**
   * コマンドを実行する。時間のかかるコマンド（SLICED）は waitSec 秒で応答を区切る:
   * 終わっていなければ「RUNNING: …」を返し、サーバー側では実行を続ける。同じコマンドをもう一度実行すると、やり直さずに続きを待つ。
   * エージェントの Bash は 1 回 2 分で打ち切られてバックグラウンドに回るので、その前に必ず返すため（waitSec 0 で最後まで待つ）
   */
  async dispatch(cmd: string, rawArgs: unknown, o: { waitSec?: number } = {}): Promise<CmdResult> {
    const r = await this.dispatchRaw(cmd, rawArgs, o);
    // 秘密の値（env:NAME の中身）が画面・テストの出力から入っていたら、env:NAME に置き換えて返す
    return { ...r, text: scrub(r.text) };
  }

  private async dispatchRaw(cmd: string, rawArgs: unknown, o: { waitSec?: number } = {}): Promise<CmdResult> {
    // 引数の env:NAME（利用者の JSON・seed-login --password など）の名前を覚える。CLI は次から、その環境変数をサーバーに渡す
    rememberSecretRefs(JSON.stringify(rawArgs ?? {}));
    const schema = schemas[cmd];
    if (!schema) return fail(`unknown command: ${cmd}（${CLI} help）`);
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) return fail(`引数が不正: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
    const args = parsed.data as Record<string, any>;
    const waitSec = o.waitSec ?? config.cmdWaitSec;
    if (!SLICED.has(cmd) || !(waitSec > 0)) return this.run(cmd, args);
    const key = `${cmd} ${JSON.stringify(args)}`;
    let job = this.jobs.get(key);
    if (!job) {
      const j: Job = { started: Date.now(), promise: Promise.resolve() };
      j.promise = this.run(cmd, args).then((r) => void (j.result = r));
      this.jobs.set(key, (job = j));
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job.promise, new Promise((r) => (timer = setTimeout(r, waitSec * 1000)))]);
    clearTimeout(timer);
    if (job.result) {
      this.jobs.delete(key);
      return job.result;
    }
    const stage = args.run_id ? this.stage.get(args.run_id) : undefined;
    return ok(
      `RUNNING: ${cmd} はまだ実行中です（開始から ${Math.round((Date.now() - job.started) / 1000)} 秒${stage ? `。いま: ${stage}` : ""}）。
` +
        `同じコマンドをそのままもう一度実行してください（最初からやり直しにはならず、続きを待って結果を返します）。ほかのコマンドは、この結果が出てから実行します。`,
    );
  }

  private async run(cmd: string, args: Record<string, any>): Promise<CmdResult> {
    try {
      switch (cmd) {
        case "start":
          return await this.start(args.spec_path, args.scenarios, args.source, args.users, args.context);
        case "plan":
          return this.plan(args.run_id, args.users);
        case "prepare":
          return await this.prepare(args.run_id);
        case "auto-gen":
          return await this.autoGen(args.run_id, args.only, args.all);
        case "begin":
          if (args.part) return this.beginPart(args.run_id, args.scenario_id, args.part);
          // 表示するだけ（探索はやり直さない）。探索中なら、見せたものとして覚える
          if (args.rules) return rulesOnRequest(args.rules, this.live.get(`${args.run_id}/${args.scenario_id}`)?.shownRules);
          return this.paged(await this.begin(args.run_id, args.scenario_id, args.no_replay), args.run_id, args.scenario_id);
        case "finish":
          return await this.finish(args);
        case "steps":
          return this.listSteps(args.run_id, args.scenario_id);
        case "edit":
          return await this.edit(args.run_id, args.scenario_id, { op: args.op, from: args.from, to: args.to });
        case "report":
          return this.report(args.run_id);
        case "status":
          return this.status(args.run_id);
        case "gen-input":
          return this.genInput(args.run_id, args.scenario_id, args.full);
        case "triage":
          return await this.triage(args.run_id);
        case "patch":
          return await this.patch(args.run_id, args.scenario_id);
        case "test":
          return await this.test(args.run_id, args.scenario_id, args.file);
        case "test-all":
          return await this.testAll(args.run_id);
        case "gen-end":
          return this.genEnd(args.run_id, args.scenario_id, args.status, args.notes);
        case "draft":
          return await this.draft(args.run_id, args.scenario_id);
        case "replay":
          return await this.replay(args.run_id, args.only);
        case "crawl":
          return await this.crawl(args);
        case "classify":
          return this.classify(args.run_id, args.scenario_id, args.items);
        case "seed-login":
          return await this.seedLogin(args as Parameters<TrailcacheService["seedLogin"]>[0]);
        case "pom":
          return this.pom(args.rename);
        case "map":
          // <SID>@<RUN> を指定したらそのシナリオの順路、なければ画面マップ全体
          if (args.run_id && args.scenario_id)
            return ok(renderScenarioFlow(this.readReport(this.getRun(args.run_id), args.scenario_id), `${args.scenario_id}@${args.run_id}`));
          return ok(renderFlowMap({ focus: args.focus, depth: args.depth, all: args.all, nav: args.nav }));
        case "review":
          return this.review(args as Parameters<TrailcacheService["review"]>[0]);
        case "note":
          return this.note(args.run_id, args.scenario_id, args.text);
        default:
          return await this.browserTool(cmd, args);
      }
    } catch (err) {
      return fail(`error: ${(err as Error)?.message ?? String(err)}`);
    }
  }

  async shutdown(): Promise<void> {
    // 各セッションはトレースを書き出してから閉じるので時間がかかる。並列に閉じる
    await Promise.all([...this.live.values()].map((l) => l.session.stop().catch(() => {})));
    this.live.clear();
    if (this.browser) await (await this.browser.catch(() => undefined))?.close().catch(() => {});
  }

  // ---- 親（オーケストレーター） -----------------------------------------------------

  private async start(specPath: string | undefined, scenarios?: Scenario[], source?: string[], users?: UserInput[], givenContext?: string): Promise<CmdResult> {
    // Windows では PowerShell から呼ばれることがある。here-document が無く、パイプの既定の文字コードでは日本語が ? になる
    const psNote =
      process.platform === "win32"
        ? `\n（PowerShell では <<'EOF' が使えません。JSON を UTF-8 のファイルに保存して --scenarios <file> で渡すか、パイプの前に ` +
          `$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) を実行してください。しないと日本語が ? になります）`
        : "";
    const jsonExample =
      `{ "context": "<仕様の共通情報（対象URL・テストユーザー・テストデータなど。仕様の文面のまま）>",\n` +
      `  "scenarios": [{ "id": "S1", "title": "...", "preconditions": [], "steps": [], "expected": [] }] }`;
    let list = scenarios ?? [];
    if (!specPath && !list.length)
      return fail(
        `仕様ファイルを指定してください: ${CLI} start <spec.md> [--scenarios -] [--source dir,dir]\n` +
          `仕様ファイルが無いときは、シナリオを JSON で直接渡せます（--scenarios <file.json> または標準入力）:\n` +
          `${CLI} start --scenarios - <<'EOF'\n${jsonExample}\nEOF${psNote}`,
      );
    if (specPath && !fs.existsSync(specPath)) return fail(`仕様ファイルが見つかりません: ${specPath}`);
    // UTF-8 のテキストとして読めない仕様（Excel・Word・PDF・Shift_JIS など）は文面を使わない（文字化けを探索担当に渡さない）
    const specText = specPath ? readSpecText(fs.readFileSync(specPath)) : undefined;
    if (specPath && specText === undefined && !list.length)
      return fail(
        `仕様ファイル ${specPath} は UTF-8 のテキストとして読めません（Excel・Word・PDF などのバイナリ、または Shift_JIS などの文字コード）。\n` +
          `仕様を読んで、シナリオと共通情報を JSON にして標準入力で渡してください（仕様に書かれていることだけを忠実に。手順や期待結果を追加・推測しない）:\n` +
          `${CLI} start ${specPath} --scenarios - <<'EOF'\n${jsonExample}\nEOF${psNote}`,
      );
    if (specText !== undefined && !list.length) {
      // まず LLM なしで読む。読み取れない箇所が 1 つでもあれば、取りこぼさないよう親（LLM）に抽出を任せる
      const parsed = parseSpecDetailed(specText);
      if (!parsed.scenarios.length || parsed.issues.length)
        return fail(
          `仕様を LLM なしでは読み取れませんでした（${parsed.scenarios.length ? parsed.issues.slice(0, 5).join(" / ") + (parsed.issues.length > 5 ? ` ほか ${parsed.issues.length - 5} 件` : "") : "「## ID: タイトル」の見出しが無い"}）。\n` +
            `仕様を読んでシナリオを JSON 配列に抽出し、標準入力で渡してください（仕様に書かれていることだけを忠実に。手順や期待結果を追加・推測しない）:\n` +
            `${CLI} start ${specPath} --scenarios - <<'EOF'\n[{ "id": "S1", "title": "...", "preconditions": [], "steps": [], "expected": [] }]\nEOF${psNote}`,
        );
      list = parsed.scenarios;
    }
    let context = givenContext?.trim() || (specText !== undefined ? specPreamble(specText) : "");
    rememberSecretRefs(`${context}\n${specText ?? ""}`);
    if (users?.length) {
      const missing = credentialsNotInSpec(users, [context, specText ?? "", JSON.stringify(list)]);
      if (missing.length) return fail(credentialsError(missing));
    }
    // 平文で書かれたパスワードは、保存する前・探索担当に渡す前に参照（env:NAME）に置き換える（値は .trailcache/secrets.json だけに置く）
    const batch = new Set<string>();
    users = users?.map((u) => ({ ...u, password: registerSecret(u.password, u.name, batch) }));
    context = protectSpecText(context, batch);
    list = protectScenarios(list, batch);
    const id = makeRunId(specPath ?? "scenarios");
    const dir = path.join(config.runsDir, id);
    const run: Run = { id, dir, events: new EventLog(dir, true), scenarios: list, context, generateStarted: false, genStatus: new GenStatus(dir), loginTasks: {} };
    this.runs.set(id, run);
    fs.writeFileSync(path.join(dir, "scenarios.json"), JSON.stringify(list, null, 2));
    fs.writeFileSync(path.join(dir, "context.md"), context);
    const hints = writeSourceHints(dir, source ?? config.sourceDirs);
    snapshotKnownElements(dir);
    const plan = buildPlan(list, context, users?.length ? users.map(toPlanUser) : undefined);
    writePlan(dir, plan);
    run.events.emit("run_start", { runId: id, phase: "explore", spec: specPath ?? "(--scenarios)", model: "subagents (CLI)" });
    run.events.emit("scenarios", { scenarios: list });
    run.events.emit("map_snapshot", mapSnapshot());
    const cached = list.filter((s) => loadReplayCache(s)).map((s) => s.id);
    return ok(
      `run_id: ${id}\ndashboard: ${this.dashboardUrl}/?run=${encodeURIComponent(id)}\n` +
        `source hints: ${hints ? `${(source ?? config.sourceDirs).join(", ")} から抽出` : "なし"}\n` +
        `シナリオの抽出: ${scenarios?.length ? "渡された JSON" : "LLM なし（簡易パーサ）"}\n` +
        `共通情報（context.md）: ${givenContext?.trim() ? "渡された JSON" : specText !== undefined ? "仕様の最初のシナリオより前" : "なし（UTF-8 のテキストとして読めない仕様。JSON の context で渡せます）"}\n` +
        `replay 可能（LLM なしで再確認できる）: ${cached.length ? cached.join(", ") : "なし"}\nscenarios:\n` +
        list.map((s) => `- ${s.id}@${id}  ${s.title}`).join("\n") +
        `\n\n# 共通操作の計画（LLM なし。${rel(path.join(dir, "plan.json"))}）\n${renderPlan(plan, list)}\n\n` +
        `次: ${CLI} prepare ${id}（仕分け・リプレイ・ログインの seed・画面マップを LLM なしでまとめて行う）`,
    );
  }

  /** 共通操作の計画（run の開始時に作ったもの。以前の版で作った run には無いので、その場で作る） */
  private planOf(run: Run): Plan {
    let plan = readPlan(run.dir);
    if (!plan) writePlan(run.dir, (plan = buildPlan(run.scenarios, run.context)));
    return plan;
  }

  /** 共通操作の計画と、今の状態から決めた探索の順番を表示する。users を渡すとテストユーザーを差し替えて作り直す */
  private plan(runId: string, users?: UserInput[]): CmdResult {
    const run = this.getRun(runId);
    let plan = this.planOf(run);
    if (users?.length) {
      const missing = credentialsNotInSpec(users, [run.context, JSON.stringify(run.scenarios)]);
      if (missing.length) return fail(credentialsError(missing));
    }
    if (users?.length) {
      const batch = new Set<string>();
      users = users.map((u) => ({ ...u, password: registerSecret(u.password, u.name, batch) }));
      // start では見つけられなかった値が今わかった: 保存済みの仕様の写しからも消す
      run.context = scrub(run.context);
      run.scenarios = scrubDeep(run.scenarios);
      fs.writeFileSync(path.join(run.dir, "context.md"), run.context);
      fs.writeFileSync(path.join(run.dir, "scenarios.json"), JSON.stringify(run.scenarios, null, 2));
    }
    if (users) writePlan(run.dir, (plan = buildPlan(run.scenarios, run.context, users.map(toPlanUser))));
    return ok(`${renderPlan(plan, run.scenarios)}\n\n${this.renderOrder(run, plan)}`);
  }

  /** まだ探索が要るシナリオ（仕分けで kept / fixme のもの、この run で探索済みのものを除く） */
  private needExploring(run: Run): string[] {
    const triage = readTriage(run.dir).results;
    return run.scenarios
      .filter((s) => triage[s.id]?.state !== "kept" && triage[s.id]?.state !== "fixme" && triage[s.id]?.state !== "mismatch" && !fs.existsSync(path.join(run.dir, "exploration", `${s.id}.json`)))
      .map((s) => s.id);
  }

  /**
   * 探索の順番（LLM なし）。親はこのとおりに探索担当を起動する。
   *   - seed を作るシナリオ・同じ手順で始まるシナリオの元になるシナリオを先に
   *   - リプレイが複数失敗しているときは、まず 1 件だけ直して replay をやり直す（同じ変更を 1 回だけ直す）
   */
  /** 探索の段（段の中は並列、段は順に）。seed を作るシナリオを先に、同じ ID で同時にログインしない設定なら同じ利用者を別の段に */
  private exploreWaves(plan: Plan, need: string[]): string[][] {
    const seeds = listSeeds();
    // 前提の seed がすでにあるなら、作る役のシナリオを待たなくてよい
    const byDeps = wavesOf(need, plan, (sid, dep) => plan.scenarios[sid]?.prefix?.donor === dep || !seedForScenario(plan, sid, seeds));
    // 同じ ID で同時にログインしない設定: 同じ利用者を使うシナリオを、同じ段（並列）に置かない。
    // 使う利用者 = 前提の seed と、手順の中のログイン。分からないシナリオ（探索の中でログインする）は、1 件だけの段にする
    const usersOf = (sid: string): Set<string> => {
      const keys = new Set<string>();
      const pre = seedForScenario(plan, sid, seeds);
      if (pre) keys.add(loginKey(pre));
      for (const l of plan.scenarios[sid]?.logins ?? []) {
        const u = plan.users.find((x) => x.name === l.user);
        const sd = u ? seedOfUser(u, seeds) : undefined;
        keys.add(sd ? loginKey(sd) : `id:${u?.user ?? l.user}`);
      }
      return keys;
    };
    const waves = !config.exclusiveLogin
      ? byDeps
      : byDeps.flatMap((wave) => {
          const bins: { ids: string[]; keys: Set<string>; alone: boolean }[] = [];
          for (const sid of wave) {
            const keys = usersOf(sid);
            const bin = keys.size ? bins.find((b) => !b.alone && ![...keys].some((k) => b.keys.has(k))) : undefined;
            if (bin) {
              bin.ids.push(sid);
              for (const k of keys) bin.keys.add(k);
            } else bins.push({ ids: [sid], keys, alone: !keys.size });
          }
          return bins.map((b) => b.ids);
        });
    return waves;
  }

  /**
   * 探索の順番（src/api.ts が使う）。リプレイが 2 件以上失敗していれば、まず 1 件だけ（first）探索して replay し直す（同じ画面の変更なら、ほかは LLM なしで直る）
   */
  exploreOrder(runId: string): { first?: string; waves: string[][] } {
    const run = this.getRun(runId);
    const need = this.needExploring(run);
    const rp = readReplayState(run.dir);
    const failed = rp.failed.filter((id) => need.includes(id));
    if (failed.length >= 2 && rp.runs < 2) return { first: failed[0], waves: [[failed[0]]] };
    return { waves: need.length ? this.exploreWaves(this.planOf(run), need) : [] };
  }

  private renderOrder(run: Run, plan: Plan): string {
    const need = this.needExploring(run);
    if (!need.length) return `## 探索の順番\n探索が必要なシナリオはありません（${CLI} report ${run.id} へ）`;
    const rp = readReplayState(run.dir);
    const failed = rp.failed.filter((id) => need.includes(id));
    const prompt = `プロンプトは「<SID>@${run.id} を探索してください。」だけ`;
    if (failed.length >= 2 && rp.runs < 2)
      return (
        `## 探索の順番\n` +
        `リプレイが失敗したシナリオが ${failed.length} 件あります（${failed.join(", ")}）。同じ画面の変更が原因かもしれないので、まず 1 件だけ直します。\n` +
        `1. trailcache-explorer を ${failed[0]} だけ起動する（${prompt}）\n` +
        `2. 終わったら ${CLI} replay ${run.id} をもう一度実行する（直した対象の置き換えが、ほかのシナリオに LLM なしで当たる）\n` +
        `3. ${CLI} plan ${run.id} で残りの順番を見る`
      );
    const seeds = listSeeds();
    const waves = this.exploreWaves(plan, need);
    const why = (sid: string) => {
      const sp = plan.scenarios[sid];
      const notes = [
        sp?.builder === sid && sp.preShared.length && !seedForScenario(plan, sid, seeds) ? `前提の seed を作る` : "",
        failed.includes(sid) ? "リプレイの失敗箇所から" : "",
      ].filter(Boolean);
      return notes.length ? `${sid}（${notes.join("・")}）` : sid;
    };
    return (
      `## 探索の順番（trailcache-explorer を段ごとに並列で起動。同時に最大5つ。${prompt}）\n` +
      waves.map((w, i) => `${i + 1} 段目${i ? "（前の段が終わってから）" : ""}: ${w.map(why).join(", ")}`).join("\n") +
      (waves.length > 1 ? `\n（後の段のシナリオは、前の段が作った seed・検証済みの操作を LLM なしで再生してから始まる）` : "") +
      (config.exclusiveLogin
        ? `\n（同じ ID で同時にログインしない設定（TRAILCACHE_EXCLUSIVE_LOGIN）: 同じ利用者を使うシナリオは別の段に分けてある。段の順を守り、前の段が finish してから次を起動する。` +
          `use-seed が「いま … が使っています」を返したら、その処理が終わるのを待ってやり直す）`
        : "")
    );
  }

  /**
   * 探索の前に LLM なしで済むことをまとめて行う: 仕分け（triage）→ リプレイ → テストユーザーごとのログインの seed → 画面マップ（crawl）。
   * 機械で決められなかった所（推定でログインできない利用者・未分類のボタン）だけ探索担当に任せる案内を出し、
   * 済んだらもう一度 prepare を実行すると続きから進む（runs/<RUN>/prepare.json に進み具合を残す）。
   */
  private async prepare(runId: string): Promise<CmdResult> {
    const run = this.getRun(runId);
    const plan = this.planOf(run);
    const file = path.join(run.dir, "prepare.json");
    const st = readJson<PrepareState>(file, { triage: false, replay: false, logins: {}, crawls: 0, mapPending: false });
    const save = () => fs.writeFileSync(file, JSON.stringify(st, null, 2));
    const out: string[] = [];
    const at = (s: string) => this.stage.set(runId, s);
    if (!st.triage) {
      at("仕分け（既存のテストを実行）");
      out.push(`## 仕分け（既存のテストを実行）`, (await this.triage(runId)).text);
      st.triage = true;
      save();
    }
    if (!st.replay) {
      at("リプレイ");
      out.push(``, `## リプレイ（過去に成功した操作の再生）`, (await this.replay(runId)).text);
      st.replay = true;
      save();
    }
    const need = this.needExploring(run);
    if (!need.length) {
      out.push(``, `探索が必要なシナリオはありません。次: ${CLI} report ${runId}（すべて仕分けで kept / fixme / mismatch なら ${CLI} status ${runId} で結果報告へ）`);
      return ok(out.join("\n"));
    }
    // ログインの seed: 探索が要るシナリオに出てくる利用者だけ。使える seed があれば、seed の関数を Playwright で実行して確かめるだけにする
    const wanted = new Set(need.flatMap((sid) => [plan.scenarios[sid]?.preUser, ...(plan.scenarios[sid]?.logins.map((l) => l.user) ?? [])].filter(Boolean) as string[]));
    const users = plan.users.filter((u) => wanted.has(u.name));
    const waiting: string[] = [];
    const lines: string[] = [];
    at("ログインの seed");
    for (const u of users) {
      // 利用者名の seed がほかの仕様の別の利用者のものなら、上書きせずに別の名前（sato_2 など）で作る
      const name = loginSeedName(u);
      const sid = loginSid(name);
      const task = run.loginTasks[sid];
      if (task && (task.status === "pending" || task.status === "exploring")) {
        waiting.push(sid);
        lines.push(`- ${u.name}: 探索担当に任せ中（${sid}）`);
        continue;
      }
      if (task?.status === "failed") {
        lines.push(`- ${u.name}: seed なし（${task.note ?? "ログインできなかった"}）。探索担当がシナリオの中でログインする`);
        continue;
      }
      const existing = seedOfUser(u);
      if (existing && (st.logins[u.name] === "ok" || (await this.verifyLoginSeed(existing.name)).ok)) {
        if (st.logins[u.name] !== "ok") lines.push(`- ${u.name}: seed '${existing.name}' の関数を Playwright で 2 回実行して、ログインできることを確認`);
        st.logins[u.name] = "ok";
        continue;
      }
      const r = await this.seedLogin({ name, user: u.user, password: u.password, covers: u.covers, run_id: runId });
      if (seedOfUser(u) && !run.loginTasks[sid]) st.logins[u.name] = "ok";
      else if (run.loginTasks[sid]?.status === "pending") waiting.push(sid);
      lines.push(`- ${u.name}: ${r.text.split("\n")[0]}`);
    }
    save();
    if (users.length) out.push(``, `## ログインの seed（${users.length} 人）`, ...(lines.length ? lines : [`（確認済み）`]));
    if (waiting.length) {
      out.push(
        ``,
        `→ 推定ではログインできない利用者がいます。trailcache-explorer を次のプロンプトで起動してください（1つのメッセージで並列に、同時に最大5つ）:`,
        ...waiting.map((sid) => `  「${sid}@${runId} を探索してください。」`),
        `  全員分が終わったら、もう一度 ${CLI} prepare ${runId} を実行する（続きから進む）`,
      );
      return ok(out.join("\n"));
    }
    // 画面マップ: 1 回目は必ず。未分類のボタンがあれば探索担当に分類させてから、もう 1 回だけ
    if (st.crawls === 0 || (st.crawls === 1 && st.mapPending)) {
      const seeds = [...new Set(plan.users.map((u) => seedOfUser(u)?.name).filter(Boolean) as string[])];
      at(`画面マップ（crawl ${st.crawls + 1} 回目。利用者 ${seeds.length || 1} 人）`);
      const r = await this.crawl({ run_id: runId, seeds: seeds.length ? seeds : undefined });
      st.crawls++;
      const pending = pendingButtons().length > 0;
      st.mapPending = st.crawls === 1 && pending && !r.isError;
      save();
      out.push(``, `## 画面マップ（crawl ${st.crawls} 回目）`, r.text.split("\n").filter((l) => !l.startsWith("未分類のボタン")).join("\n"));
      if (st.mapPending) {
        out.push(
          ``,
          `→ 押してよいか機械で決められないボタンがあります。trailcache-explorer を「${MAP_SID}@${runId} を探索してください。」で1つ起動してください（分類だけ。ブラウザは使わない）。`,
          `  終わったら、もう一度 ${CLI} prepare ${runId} を実行する（safe と分類したボタンを押して画面マップを広げる）`,
        );
        return ok(out.join("\n"));
      }
    }
    const choices = this.renderDestinationChoices(run, need);
    if (choices) out.push(``, choices);
    out.push(``, this.renderOrder(run, plan));
    return ok(out.join("\n"));
  }

  /**
   * 行き先の候補が複数ある手順（画面マップからの推定）を、探索が要るシナリオについて並べる。
   * 親が探索の前に利用者に確かめ、答えを note で記録する（補足を記録済みのシナリオは出さない）
   */
  private renderDestinationChoices(run: Run, need: string[]): string {
    const noted = readNotes(run.dir);
    const blocks = run.scenarios
      .filter((s) => need.includes(s.id) && !noted[s.id]?.length)
      .map((s) => renderChoices(destinationChoices(s), s.id))
      .filter(Boolean);
    if (!blocks.length) return "";
    return (
      `## 行き先の候補が複数ある手順（画面マップからの推定。探索の前に確認）\n${blocks.join("\n")}\n` +
      `→ 仕様の文面から 1 つに決まるものは、そのままでよい。決まらないものだけ、探索担当を起動する前に利用者に確認し、答えを記録する:\n` +
      `  ${CLI} note <SID>@${run.id} "手順N の「…」は「…」（→ 行き先）を指す"（begin で探索担当に渡る）`
    );
  }

  /** 利用者からの補足を記録する（begin の「利用者からの補足」に載る） */
  private note(runId: string, sid: string, text?: string): CmdResult {
    const run = this.getRun(runId);
    if (!run.scenarios.some((s) => s.id === sid)) return fail(`シナリオが見つかりません: ${sid}`);
    if (!text?.trim()) {
      const have = readNotes(run.dir)[sid] ?? [];
      return ok(have.length ? have.map((n) => `- ${n}`).join("\n") : `${sid} の補足はありません（${CLI} note ${sid}@${runId} "…" で記録）`);
    }
    const all = addNote(run.dir, sid, text.trim());
    return ok(`recorded: ${sid} の補足 ${all.length} 件（begin で探索担当に渡ります）`);
  }

  /**
   * 画面マップを作る（LLM なし）。run_id を指定するとその run のイベントに記録し、ダッシュボードでクロールから探索まで続けて見られる。
   * 指定しなければクロールだけの run（runs/<日時>-crawl）を作って記録する
   */
  private async crawl(args: { run_id?: string; seeds?: string[]; start?: string; max?: number; probe?: boolean; access?: boolean }): Promise<CmdResult> {
    let events: EventLog;
    let runId: string;
    if (args.run_id) {
      const run = this.getRun(args.run_id);
      events = run.events;
      runId = run.id;
    } else {
      runId = makeRunId("crawl");
      events = new EventLog(path.join(config.runsDir, runId), true);
      // シナリオの無い run として読めるようにする（MAP@<RUN> でボタンの分類を任せるため）
      fs.writeFileSync(path.join(config.runsDir, runId, "scenarios.json"), "[]");
      events.emit("run_start", { runId, phase: "crawl" });
      events.emit("map_snapshot", mapSnapshot());
    }
    try {
      const r = await crawl(await this.getBrowser(), { seeds: args.seeds, start: args.start, max: args.max, events, probe: args.probe, access: args.access });
      // 押してよいか機械で決められなかったボタンは、探索担当（LLM）に分類を任せる。分類したら次の crawl で safe のものを押す
      const pending = new Set(pendingButtons().map(([, b]) => sameButton(b.target))).size;
      const next = pending
        ? `\n未分類のボタン ${pending} 個 → 探索担当（LLM）に分類を任せます: trailcache-explorer を「${MAP_SID}@${runId} を探索してください。」で起動し、` +
          `終わったらもう一度 crawl を実行してください（safe と分類したボタンを押してたどります）`
        : "";
      return ok(`${r.text}${next}
dashboard（画面遷移）: ${this.dashboardUrl}/?run=${encodeURIComponent(runId)}&view=map`);
    } finally {
      if (!args.run_id) events.emit("run_end", { phase: "crawl" });
    }
  }

  private report(runId: string): CmdResult {
    const run = this.getRun(runId);
    const reports = this.reportsOf(run);
    const triage = readTriage(run.dir).results;
    const settled = (id: string) => triage[id]?.state === "kept" || triage[id]?.state === "fixme" || triage[id]?.state === "mismatch";
    const unexplored = run.scenarios.filter((s) => !reports.some((r) => r.scenario.id === s.id)).map((s) => s.id);
    const kept = unexplored.filter(settled);
    const missing = unexplored.filter((id) => !settled(id));
    fs.writeFileSync(path.join(run.dir, "report.md"), scrubCode(renderMarkdown(run.id, reports, missing, kept)));
    run.events.emit("run_end", { phase: "explore", report: "report.md" });
    const lines = reports.map((r) => {
      const extra = [...r.assumptions.map((a) => `    前提: ${a}`), ...r.openQuestions.map((q) => `    ? ${q}`)].join("\n");
      return `- ${r.scenario.id} ${r.scenario.title}: ${r.feasibility}${modeNote(r)} — ${r.summary}${extra ? "\n" + extra : ""}`;
    });
    return ok(
      `report: ${rel(path.join(run.dir, "report.md"))}\ndashboard（承認・回答）: ${this.dashboardUrl}/?run=${encodeURIComponent(run.id)}\n${lines.join("\n")}` +
        (kept.length ? `\n既存のテストをそのまま使う（仕分けで通過・fixme・mismatch。探索もレビューも不要）: ${kept.join(", ")}` : "") +
        (missing.length ? `\n未完了: ${missing.join(", ")}` : ""),
    );
  }

  private status(runId: string): CmdResult {
    const run = this.getRun(runId);
    const review = readReview(run.dir);
    const triage = readTriage(run.dir);
    const lines = run.scenarios.map((s) => {
      const exploring = this.live.has(`${run.id}/${s.id}`);
      const file = path.join(run.dir, "exploration", `${s.id}.json`);
      const rep = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as ExplorationReport) : undefined;
      const feas = rep ? `${rep.feasibility}${rep.mode === "replay" ? "(replay)" : rep.replayed !== undefined ? `(replay ${rep.replayed}+agent ${rep.steps.length - rep.replayed})` : ""}` : exploring ? "exploring" : "pending";
      const tri = triage.results[s.id];
      return `${s.id}: explore=${feas} review=${review[s.id]?.decision ?? "-"} generate=${run.genStatus.get(s.id) ?? "-"}${tri ? ` triage=${tri.state}` : ""}`;
    });
    for (const [sid, t] of Object.entries(run.loginTasks))
      lines.push(`${sid}: login-seed=${this.live.has(`${run.id}/${sid}`) ? "exploring" : t.status}（seed '${t.name}'${t.note ? `。${t.note}` : ""}）`);
    // トレースは、秘密の値（パスワードなど）を入力した探索では残らない。残っているものだけを案内する
    for (const s of run.scenarios)
      if (fs.existsSync(path.join(run.dir, "traces", `${s.id}.zip`))) lines.push(`trace: npx playwright show-trace ${path.relative(process.cwd(), run.dir).replace(/\\/g, "/")}/traces/${s.id}.zip`);
    return ok(lines.join("\n"));
  }

  /**
   * run の今の状態を、プログラムから読める形で返す（src/api.ts が使う。status コマンドの構造化版）。
   * agentTasks: 機械では済まず、探索担当・生成担当（LLM）が必要な仕事
   */
  snapshot(runId: string): RunSnapshot {
    const run = this.getRun(runId);
    const review = readReview(run.dir);
    const triage = readTriage(run.dir).results;
    const prep = readJson<PrepareState>(path.join(run.dir, "prepare.json"), { triage: false, replay: false, logins: {}, crawls: 0, mapPending: false });
    const scenarios = run.scenarios.map((s): ScenarioSnapshot => {
      const file = path.join(run.dir, "exploration", `${s.id}.json`);
      const rep = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as ExplorationReport) : undefined;
      const testFile = path.join(config.testsDir, `${s.id}.spec.ts`);
      return {
        id: s.id,
        title: s.title,
        explore: rep ? rep.feasibility : this.live.has(`${run.id}/${s.id}`) ? "exploring" : "pending",
        ...(rep
          ? { mode: rep.mode, summary: rep.summary, assumptions: rep.assumptions, openQuestions: rep.openQuestions, seed: rep.seed }
          : { assumptions: [], openQuestions: [] }),
        ...(triage[s.id] ? { triage: triage[s.id].state } : {}),
        ...(review[s.id] ? { review: review[s.id].decision } : {}),
        ...(run.genStatus.has(s.id) ? { generate: run.genStatus.get(s.id) } : {}),
        ...(fs.existsSync(testFile) ? { testFile } : {}),
      };
    });
    const logins = Object.entries(run.loginTasks).map(([sid, t]) => ({ ref: `${sid}@${run.id}`, name: t.name, status: t.status, ...(t.note ? { note: t.note } : {}) }));
    const agentTasks: AgentTaskRef[] = [
      ...logins.filter((l) => l.status === "pending").map((l) => ({ ref: l.ref, role: "explorer" as const, kind: "login" as const })),
      ...(prep.mapPending && prep.crawls === 1 ? [{ ref: `${MAP_SID}@${run.id}`, role: "explorer" as const, kind: "map" as const }] : []),
      ...this.needExploring(run).filter((sid) => !this.live.has(`${run.id}/${sid}`)).map((sid) => ({ ref: `${sid}@${run.id}`, role: "explorer" as const, kind: "scenario" as const })),
      ...(run.needGenerator ?? []).filter((sid) => !/^(passed|fixme|mismatch)/.test(run.genStatus.get(sid) ?? "")).map((sid) => ({ ref: `${sid}@${run.id}`, role: "generator" as const, kind: "scenario" as const })),
    ];
    return { runId: run.id, dir: run.dir, scenarios, logins, agentTasks, prepared: prep.triage && prep.replay };
  }

  // ---- 探索 ----------------------------------------------------------------------

  /**
   * 探索の開始。リプレイのキャッシュがあれば、まず LLM なしで再生する:
   * - 全部通れば探索は完了（サブエージェントは finish 不要）
   * - 途中で失敗したら、そこまでの記録とブラウザの状態を残したまま、失敗した操作からの続きをサブエージェントに任せる
   * 前の探索が途中で終わっていれば（失敗・中断・blocked）、その記録を再生して続きから任せる（src/draft-trail.ts）。
   * レビューで「再探索」と判断されたシナリオ、--no-replay 指定時は再生せず最初から探索する。
   */
  private async begin(runId: string, sid: string, noReplay = false): Promise<CmdResult> {
    const run = this.getRun(runId);
    const scenario = run.scenarios.find((s) => s.id === sid);
    if (!scenario && run.loginTasks[sid]) return this.beginLogin(run, sid);
    if (!scenario && sid === MAP_SID) return this.beginMap(run);
    if (!scenario) return fail(`シナリオが見つかりません: ${sid}`);
    const key = `${runId}/${sid}`;
    const prev = this.live.get(key);
    this.live.delete(key);
    await prev?.session.stop(); // やり直し時は前のセッションを破棄
    await this.getBrowser(); // 対象アプリが起動していなければ起動する（初期化を呼べるように）
    return withCleanApp({ reset: this.planOf(run).reset, runDir: run.dir, sid, events: run.events }, (reset) => this.beginScenario(run, scenario, noReplay, reset));
  }

  /** begin の本体（データの初期化を済ませてから呼ぶ） */
  private async beginScenario(run: Run, scenario: Scenario, noReplay: boolean, reset: ResetResult): Promise<CmdResult> {
    const runId = run.id;
    const sid = scenario.id;
    const key = `${runId}/${sid}`;
    const resetText = reset.text ? `## アプリのデータ\n${reset.text}` : "";
    const browser = await this.getBrowser();
    const newSession = async () => {
      const s = new BrowserSession(browser, { runDir: run.dir, scenarioId: sid, events: run.events, baseURL: config.baseURL, verifySeed: this.verifySavedSeed });
      await s.start();
      return s;
    };
    const started = Date.now();
    const review = readReview(run.dir)[sid];
    const reexplore = review?.decision === "reexplore";
    let cache = noReplay || reexplore ? undefined : loadReplayCache(scenario);
    // 途中の記録は、キャッシュ・再探索の指示より新しいときだけ使う（再探索の指示の後に中断したものは、続きから）
    const draft = noReplay ? undefined : loadDraft(scenario, cache?.savedAt, reexplore ? review.at : undefined);
    let draftText = "";
    let session: BrowserSession;
    if (draft) {
      cache = undefined;
      run.events.emit("scenario_start", { title: scenario.title }, sid);
      const r = await reopenTrail({ newSession, trail: draft, scenario, runDir: run.dir, events: run.events, ref: `${sid}@${runId}` });
      session = r.session;
      draftText = r.text;
    } else session = await newSession();
    let handoffText = "";
    if (cache) {
      run.events.emit("scenario_start", { title: scenario.title, mode: "replay" }, sid);
      let r: Awaited<ReturnType<typeof replayInSession>>;
      try {
        r = await replayInSession({ session, scenario, cache, runDir: run.dir, events: run.events, started, handoff: true });
      } catch (err) {
        await session.stop();
        throw err;
      }
      if (r.ok) {
        await session.stop();
        if (readReview(run.dir)[sid]) writeReview(run.dir, sid, undefined);
        return ok(
          `探索は完了しました（finish 不要）。過去に成功した操作 ${r.report.steps.length} 件をリプレイで再生し、すべて通りました（LLM 不使用）。\n` +
            `${sid}: ${r.report.feasibility} — ${r.report.summary}` +
            (r.report.healed?.length ? `\n対象を置き換えた操作（LLM なし。最後まで通ったので採用）:\n${renderHealed(r.report.healed).join("\n")}` : "") +
            (reset.text ? `\n${reset.text}` : ""),
        );
      }
      if (r.handoff) handoffText = r.handoff.text;
      else {
        await session.stop();
        session = await newSession();
        run.events.emit("scenario_start", { title: scenario.title }, sid);
      }
    } else if (!draft) run.events.emit("scenario_start", { title: scenario.title }, sid);
    // 同じ手順で始まるシナリオを先に探索してあれば、その手順までの検証済みの操作を LLM なしで再生してから渡す
    let prefixText = "";
    if (!draft && !handoffText && !noReplay && !reexplore) {
      const trail = findPrefixTrail(scenario);
      if (trail) {
        const r = await replayPrefix({ session, scenario, trail, runDir: run.dir, events: run.events }).catch((err) => {
          run.events.emit("prefix_replay", { source: trail.source, steps: trail.steps, replayed: 0, ok: false, error: String(err instanceof Error ? err.message : err).slice(0, 300) }, sid);
          return undefined;
        });
        if (r) prefixText = r.text;
        else {
          // seed の適用から失敗した: 状態が分からないので作り直す
          await session.stop();
          session = await newSession();
        }
      }
    }
    const shownRules = handoffText ? undefined : new Set<string>();
    this.live.set(key, { session, scenario, started, toolCalls: 0, shownRules });
    // 並びは「このシナリオに固有で欠かせないもの → ルール・コマンド → 参考情報」。
    // 出力が長いとエージェントのツールが後ろを切ってファイルに回す（探索担当はそれを読めない）ので、切れて困るものほど前に置く
    if (handoffText) {
      // 引き継ぎ: 失敗した操作を直すのに要るものだけ（短いルール・使うコマンド・シナリオ・引き継ぎ本文）でトークンを減らす
      const b = briefingSections({ runDir: run.dir, scenario, context: run.context, handoff: true });
      return ok(
        [
          BEGIN_PREFACE,
          `## シナリオ\n${JSON.stringify(scenario)}`,
          resetText,
          handoffText,
          b.review,
          b.context,
          b.origins,
          HANDOFF_RULES,
          `## コマンド（${sid}@${runId} を毎回指定）\n${referenceSection("引き継ぎ").replace(/^## 引き継ぎ\n+/, "")}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      );
    }
    const commons = renderScenarioPlan(this.planOf(run), scenario, { prefixReplayed: !!prefixText || !!draft });
    const b = briefingSections({ runDir: run.dir, scenario, context: run.context, commons, users: this.planOf(run).users.map((u) => u.user) });
    const before = [
      BEGIN_PREFACE,
      `## シナリオ\n${JSON.stringify(scenario, null, 2)}`,
      resetText,
      draftText,
      prefixText,
      b.commons,
      b.review,
      this.reeditHint(run, sid, reexplore && !draft),
      b.choices,
      b.context,
      b.origins,
      b.seeds,
    ].filter(Boolean);
    const after = [b.source, b.map].filter(Boolean);
    // ルールとコマンドは、どのシナリオにも要るものと、このシナリオの文面から要ると分かるものだけ。残りは必要になった時点で結果に添える。
    // 全体が 1 部の上限を超えるときは、後で結果に付けられるものを後回しにして収める（続きを読む 1 往復をなくす）
    const others = [...before, ...after].join("\n\n").length + 4;
    const rules = beginRules(`${sid}@${runId}`, { scenario: JSON.stringify(scenario), commons, choices: !!b.choices, resumed: !!draft || !!prefixText || reexplore }, shownRules!, BEGIN_PAGE_CHARS - others);
    return ok([...before, rules, ...after].join("\n\n"));
  }

  /** begin の出力が長ければ分けて 1 部目だけ返す（残りは begin --part N）。短ければそのまま */
  private paged(r: CmdResult, runId: string, sid: string): CmdResult {
    const key = `${runId}/${sid}`;
    this.beginPages.delete(key);
    if (r.isError) return r;
    const pages = splitPages(r.text, `${sid}@${runId}`);
    if (pages.length > 1) this.beginPages.set(key, pages);
    return ok(pages[0]);
  }

  private beginPart(runId: string, sid: string, part: number): CmdResult {
    const pages = this.beginPages.get(`${runId}/${sid}`);
    if (!pages) return fail(`${sid}@${runId} の begin の続きはありません（--part は、begin の出力が分かれたときに続きを表示するだけ。先に begin ${sid}@${runId} を実行する）`);
    if (part > pages.length) return fail(`begin ${sid}@${runId} の出力は全 ${pages.length} 部です（--part は 1〜${pages.length}）`);
    return ok(pages[part - 1]);
  }

  // ---- ログインの seed（推定でできなければ探索担当に任せる） --------------------------------

  /**
   * まず LLM なしで推定してログインする。できなければ、run_id があればその run にログインの仕事（LOGIN-<name>）を登録し、
   * 探索担当に任せる手順を返す（LLM は機械の手が止まった所だけで使う）
   */
  private async seedLogin(a: { name: string; user: string; password: string; path?: string; covers?: string; run_id?: string }): Promise<CmdResult> {
    a = { ...a, password: registerSecret(a.password, a.name) };
    // env:NAME の参照先が無ければ、ブラウザを開く前に止める（探索担当に任せても入力できない）
    for (const v of [a.user, a.password]) {
      try {
        resolveSecret(v);
      } catch (err) {
        if (err instanceof MissingSecretError) return fail(`seed '${a.name}' を作れません: ${err.message}`);
        throw err;
      }
    }
    // 同じ名前の seed が別の利用者のもの（ほかの仕様・run で作った）なら上書きしない: それを使うテストが別の利用者で動くようになる
    const existing = getSeed(a.name);
    if (existing && seedIsUser(existing, a.user) === false)
      return fail(
        `seed '${a.name}' は別の利用者（${existing.user ?? seedLoginId(existing)}）でログインする seed として、すでにあります（ほかの仕様・run で作ったもの）。` +
          `上書きすると、それを使うテストが別の利用者で動くので、別の名前（--name）で作ってください`,
      );
    // 作り直し（同じ利用者）で --covers が無ければ、今の文言を引き継ぐ（文言を変えると、その文言で seed を探すシナリオが見失う）
    const covers = a.covers ?? (existing && !existing.base && existing.covers.length === 1 ? existing.covers[0] : `${a.name}でログイン済み`);
    const run = a.run_id ? this.getRun(a.run_id) : undefined;
    const sid = loginSid(a.name);
    if (run && this.live.has(`${run.id}/${sid}`)) return fail(`${sid}@${run.id} は探索担当がログイン中です（終わるまで待ってください）`);
    let r = await seedLogin(await this.getBrowser(), { name: a.name, user: a.user, password: a.password, path: a.path, covers });
    if (r.ok) {
      // 推定でログインできても、テストと同じコードでログインできるとは限らない（記録に待ちが足りない、など）。seed の関数を Playwright で実行して確かめる
      const v = await this.verifyLoginSeed(a.name);
      if (!v.ok) {
        if (existing) saveSeed(existing);
        else deleteSeed(a.name);
        const reason = `推定でログインした操作を seed にしたが、seed の関数（tests/seeds/index.ts）をテストと同じく Playwright で実行するとログインできない（${v.reason}）`;
        r = { ok: false, reason, text: `seed '${a.name}' を推定では作れません: ${reason}` };
      } else r = { ...r, text: `${r.text}\nseed の関数をテストと同じく Playwright で 2 回続けて実行し、ログインできることを確かめました` };
    }
    if (r.ok && run && r.from && r.to) {
      // ログインの画面と遷移は seed の保存で画面マップに入るが、イベントは run の外（.trailcache/seed-login）に出る。
      // ダッシュボードの「画面遷移」でログイン画面に業務の分類（入口）が付くよう、run にも通知する（LLM 不使用なのでクロールとして）
      const snap = mapSnapshot();
      const diff = {
        screens: snap.screens.filter((s) => s.pattern === r.from || s.pattern === r.to),
        transitions: snap.transitions.filter((t) => t.from === r.from && t.to === r.to).map((t) => ({ ...t, change: "new" as const })),
      };
      emitMapUpdate(run.events, diff, { actor: `crawl:${a.name}`, by: "crawl", note: `seed '${a.name}' のログイン（LLM 不使用）` });
    }
    if (r.ok) {
      if (run?.loginTasks[sid]) {
        Object.assign(run.loginTasks[sid], { status: "done", note: "推定で作成" });
        this.saveLoginTasks(run);
      }
      return ok(r.text);
    }
    if (!run) return fail(`${r.text}\n（--run <RUN> を付けると、探索担当（LLM）にログインを任せる仕事をその run に用意します）`);
    if (run.scenarios.some((s) => s.id === sid)) return fail(`${r.text}\n（シナリオ ${sid} と名前が重なるので、探索担当に任せられません。別の seed 名にしてください）`);
    run.loginTasks[sid] = { name: a.name, user: a.user, password: a.password, path: a.path, covers, reason: r.reason ?? r.text, status: "pending" };
    this.saveLoginTasks(run);
    return ok(
      `${r.text}\n` +
        `→ 探索担当（LLM）に任せます: trailcache-explorer サブエージェントを「${sid}@${run.id} を探索してください。」で起動してください。\n` +
        `  探索担当がログインして seed '${a.name}' を保存し、finish でサーバーが seed の関数を Playwright で実行して確かめます。できたら crawl --seed に ${a.name} を含めてください。`,
    );
  }

  private async beginLogin(run: Run, sid: string): Promise<CmdResult> {
    const t = run.loginTasks[sid];
    const key = `${run.id}/${sid}`;
    const prev = this.live.get(key);
    this.live.delete(key);
    await prev?.session.stop();
    const session = new BrowserSession(await this.getBrowser(), {
      runDir: run.dir,
      scenarioId: sid,
      events: run.events,
      baseURL: config.baseURL,
      // この仕事で入力してよいのは、渡された利用者名・パスワードと、仕様の共通情報にある値（会社コードなど）だけ
      fillGuard: (v) => v === t.user || v === t.password || v === refOf(t.password) || v === refOf(t.user) || run.context.includes(v),
      // goto で開けるのは、ログインの入口とアプリの入口だけ。ログイン画面の URL を推測して開き続けない（ほかへは画面のリンク・ボタンで移る）
      gotoGuard: (p) => {
        const allowed = [t.path ?? loginEntry(), entryPath()];
        if (allowed.some((a) => samePlace(a, p))) return undefined;
        return (
          `この仕事で goto で開けるのは ${[...new Set(allowed)].join(" と ")} だけです。ログイン画面の URL を推測して開かないでください。` +
          `そこから画面のリンク・ボタン（act）でたどってもログイン画面が無ければ、save-seed せずに blocked で finish し、` +
          `--summary に開いた場所と「ログイン画面が見つからない（TRAILCACHE_LOGIN_PATH でログインを始める場所の指定が要る）」と書いてください`
        );
      },
    });
    await session.start();
    // 同じ ID で同時にログインしない設定: この利用者を使う番を取る（ほかの処理が使っていれば、終わってからやり直してもらう）
    if (config.exclusiveLogin) {
      const busy = await session.holdLogin(`id:${t.user}`);
      if (busy) {
        await session.stop();
        return fail(busy);
      }
    }
    const scenario: Scenario = {
      id: sid,
      title: `ログインの seed を作る（${t.name}）`,
      preconditions: [],
      steps: [`${t.user} でログインする`],
      expected: [`ログイン済みの状態を seed '${t.name}' として保存する`],
    };
    // 前回の仕事で上書きした seed ではなく、最初にあったものを元に戻す対象にする
    this.live.set(key, { session, scenario, started: Date.now(), toolCalls: 0, login: { prev: prev?.login ? prev.login.prev : getSeed(t.name) } });
    t.status = "exploring";
    this.saveLoginTasks(run);
    run.events.emit("scenario_start", { title: scenario.title }, sid);
    const ref = `${sid}@${run.id}`;
    return ok(`${loginTaskRules({ ref, ...t })}\n\n## このモードのコマンド（${ref} を毎回指定）\n${referenceSection("探索")}`);
  }

  /** 探索担当がログインを終えた: save-seed した seed の関数をテストと同じく Playwright で実行して、本当にログインできるかを機械が確かめる */
  private async finishLogin(run: Run, sid: string, l: Live, finish: FinishInput): Promise<CmdResult> {
    const t = run.loginTasks[sid];
    // この仕事で save-seed した seed か（use-seed で既存の seed を当てただけでは数えない）
    const made = getSeed(t.name);
    const saved = !!made && made.createdBy === `${path.basename(run.dir)}/${sid}` && Date.parse(made.createdAt) >= l.started;
    // 保存し忘れ: セッションは残したまま、save-seed してから finish し直してもらう
    if (!saved && finish.feasibility !== "blocked")
      return fail(`seed '${t.name}' が保存されていません。ログインできたなら save-seed ${sid}@${run.id} ${t.name} --covers "${t.covers}" をしてから finish してください（できなければ feasibility を blocked に）`);
    await l.session.stop();
    this.live.delete(`${run.id}/${sid}`);
    let result: CmdResult;
    if (!saved) {
      t.status = "failed";
      t.note = `探索担当もログインできず: ${finish.summary}`;
      result = ok(`記録しました: seed '${t.name}' は作れませんでした（${finish.summary}）。前提にこのログインが要るシナリオは、探索担当がシナリオの中でログインします`);
    } else {
      const v = await this.verifyLoginSeed(t.name);
      if (v.ok) {
        // ログインした利用者を覚える（ほかの仕様の同じ名前・同じ文言の seed と取り違えないように）
        const sd = getSeed(t.name);
        if (sd && !sd.user) saveSeed({ ...sd, user: t.user });
        t.status = "done";
        t.note = "探索担当が作成し、seed の関数を Playwright で実行して確認";
        result = ok(`seed '${t.name}' を作成しました（探索担当がログインし、seed の関数をテストと同じく Playwright で 2 回続けて実行してもログインできることを確認）。次: crawl --run ${run.id} --seed ${t.name}`);
      } else {
        if (l.login?.prev) saveSeed(l.login.prev);
        else deleteSeed(t.name);
        t.status = "failed";
        t.note = `seed の関数を Playwright で実行するとログインできない: ${v.reason}`;
        result = fail(
          `seed '${t.name}' の関数（tests/seeds/index.ts）をテストと同じく Playwright で実行すると、ログインできませんでした: ${v.reason}\n` +
            `（seed は${l.login?.prev ? "前のものに戻しました" : "消しました"}。やり直すなら begin ${sid}@${run.id} から。ログイン後の画面になったことを check で確かめてから save-seed してください。` +
            `落ちた行がログインボタンの後の操作・確認なら、画面が移り終わる前に進んでいる: その行の手前で、移った先の画面の要素を check visible で確かめてから進む）`,
        );
      }
    }
    this.saveLoginTasks(run);
    run.events.emit("scenario_end", { feasibility: t.status === "done" ? "feasible" : "blocked", summary: t.note }, sid);
    return result;
  }

  /**
   * ログインの seed を確かめる: seed の関数（tests/seeds/index.ts）を、生成テストと同じく Playwright で 2 回続けて実行する（src/generator.ts の verifySeedFunction）。
   * 同じ利用者を同時に使わない設定の seed は、その利用者を使う番を取ってから実行し、毎回ログアウトさせる（TRAILCACHE_LOGOUT=1）。
   * 通って、ログアウトの操作をまだ確かめていなければ、探索の道具で 1 回ログインして押して確かめる
   */
  private async verifyLoginSeed(name: string): Promise<{ ok: boolean; reason?: string }> {
    const seed = getSeed(name);
    if (!seed) return { ok: false, reason: `seed '${name}' がありません` };
    const exclusive = seedIsExclusive(seed);
    const owner = {};
    let v: { ok: boolean; reason?: string };
    try {
      if (exclusive) {
        const got = await acquireLogin(loginKey(seed), owner, `seed '${name}' の確認`, 10 * 60_000);
        if (!got.ok) return { ok: false, reason: `利用者 ${loginLabel(loginKey(seed))} を ${got.holder} が使い続けていて、確かめられない` };
      }
      v = await verifySeedFunction(name, exclusive ? { env: { TRAILCACHE_LOGOUT: "1" } } : {});
    } finally {
      releaseLogin(owner);
    }
    if (v.ok && seed.logout && seed.logout.verified === undefined) await verifySeedReplay(await this.getBrowser(), name, { checkLogout: true }).catch(() => {});
    return v;
  }

  /** 探索のセッションが save-seed したとき、seed の関数を Playwright で 2 回続けて実行して確かめる（src/browser-tools.ts の saveSeed） */
  private verifySavedSeed = (name: string) => verifySeedFunction(name);

  // ---- ボタンの分類（crawl が押してよいか決められなかったもの） ------------------------------

  /** 未分類のボタンを画面ごとに並べて、分類のルールと一緒に渡す。id → ボタンの対応は runs/<RUN>/map-task.json に残す */
  private beginMap(run: Run): CmdResult {
    // 同じロール・名前のボタン（共通ヘッダーの「通知」など）は1つにまとめて1回だけ分類させる
    const groups = new Map<string, { keys: string[]; b: ButtonEntry; screens: string[] }>();
    for (const [key, b] of pendingButtons()) {
      const g = groups.get(sameButton(b.target));
      if (g) {
        g.keys.push(key);
        g.screens.push(b.pattern);
      } else groups.set(sameButton(b.target), { keys: [key], b, screens: [b.pattern] });
    }
    const all = [...groups.values()];
    const pending = all.slice(0, MAX_CLASSIFY);
    if (!pending.length) return ok("分類するボタンはありません（finish 不要）。最終返答は「MAP: 分類 0 個」の1行");
    const items = pending.map((g, i) => ({ id: `b${i + 1}`, keys: g.keys }));
    fs.writeFileSync(path.join(run.dir, "map-task.json"), JSON.stringify({ items }, null, 2));
    const byScreen = new Map<string, { g: (typeof pending)[number]; id: string }[]>();
    pending.forEach((g, i) => byScreen.set(g.b.pattern, [...(byScreen.get(g.b.pattern) ?? []), { g, id: items[i].id }]));
    const listing = [...byScreen.entries()]
      .map(([pattern, list]) => {
        const { b } = list[0].g;
        const hints = [b.headings.length ? `見出し: ${b.headings.join(" / ")}` : "", b.inputs.length ? `入力欄: ${b.inputs.join(", ")}` : ""].filter(Boolean).join(" ／ ");
        return [
          `### ${pattern}（${b.title || "タイトルなし"}）`,
          ...(hints ? [hints] : []),
          ...list.map(({ g, id }) => {
            const where = g.b.target.within ? `${g.b.target.within.value} "${g.b.target.within.name ?? ""}" の中` : "";
            const others = g.screens.slice(1);
            const extra = [where, g.b.repeat ? `同じものが ${g.b.repeat} 個` : "", others.length ? `ほかに ${others.slice(0, 4).join(", ")}${others.length > 4 ? ` ほか ${others.length - 4} 画面` : ""} にもある` : ""]
              .filter(Boolean)
              .join("。");
            const what = g.b.target.by === "role" ? `${g.b.target.value} "${g.b.target.name}"` : `role の無い押せる要素 "${g.b.target.value}"`;
            return `- ${id}: ${what}${extra ? `（${extra}）` : ""}`;
          }),
        ].join("\n");
      })
      .join("\n\n");
    const rest = all.length - pending.length;
    return ok(mapTaskRules(`${MAP_SID}@${run.id}`, listing + (rest > 0 ? `\n\n（ほかに ${rest} 個あります。次の crawl の後に分類します）` : ""), pending.length));
  }

  private classify(runId: string, sid: string, items: { id: string; verdict: Verdict; reason: string }[]): CmdResult {
    const run = this.getRun(runId);
    if (sid !== MAP_SID) return fail(`classify は ${MAP_SID}@<RUN> で使います（ボタンの分類の仕事）`);
    const task = readJson<{ items: { id: string; keys: string[] }[] }>(path.join(run.dir, "map-task.json"), { items: [] });
    const keyOf = new Map(task.items.map((x) => [x.id, x.keys]));
    const unknown = items.filter((x) => !keyOf.has(x.id)).map((x) => x.id);
    if (unknown.length) return fail(`一覧に無い id: ${unknown.join(", ")}（begin ${MAP_SID}@${run.id} の一覧の id を使ってください）`);
    recordJudgments(items.flatMap((x) => keyOf.get(x.id)!.map((key) => ({ key, verdict: x.verdict, reason: x.reason }))));
    const count = (v: Verdict) => items.filter((x) => x.verdict === v).length;
    const left = task.items.filter((x) => !items.some((y) => y.id === x.id)).map((x) => x.id);
    return ok(
      `分類を記録しました: ${items.length} 個（safe ${count("safe")}・side_effect ${count("side_effect")}・needs_input ${count("needs_input")}・unknown ${count("unknown")}）` +
        (left.length ? `\n未分類のまま: ${left.join(", ")}` : "") +
        `\n次の crawl で、safe のボタンを押して画面マップを広げます`,
    );
  }

  private saveLoginTasks(run: Run): void {
    fs.writeFileSync(path.join(run.dir, "login-tasks.json"), JSON.stringify(scrubDeep(run.loginTasks), null, 2));
  }

  private async browserTool(name: string, args: Record<string, unknown>): Promise<CmdResult> {
    const { run_id, scenario_id, quiet, ...input } = args as { run_id: string; scenario_id: string; quiet?: boolean } & Record<string, unknown>;
    const run = this.getRun(run_id);
    const l = this.getLive(run_id, scenario_id);
    l.toolCalls++;
    // 仕様に無い手順の番号で記録すると、テストの区切り・ダッシュボードの手順がずれる
    const range = stepRangeError(l.scenario, input);
    if (range) return fail(range);
    // 結果が探索担当に見える呼び出しだけ、見せた画面として覚える（次にその画面へ戻ったときは、変化だけを返す）
    l.session.presenting = !quiet;
    let out: Awaited<ReturnType<typeof executeLogged>>;
    try {
      out = await executeLogged(l.session, run.events, scenario_id, name, input);
    } finally {
      l.session.presenting = false;
    }
    // 探索がどこで止まっても続きから始められるように、操作のたびに残す（ログイン・分類の仕事は対象外）
    if (!l.login && !READ_ONLY.has(name)) saveDraft(l.session, l.scenario, `${run.id}/${scenario_id}`);
    const rules = l.shownRules ? rulesAfter(l.shownRules, { name, ok: out.ok, text: out.text }) : "";
    return { text: out.text, isError: !out.ok, ...(rules ? { rules } : {}) };
  }

  /**
   * シナリオの今の記録: 探索中ならその記録、そうでなければこの run の探索結果と途中の記録のうち新しいほう。
   * 始めたばかりで何も記録していない探索中も、後の 2 つを見る（再探索で、前回の記録の一部だけを直せるように）
   */
  private currentTrail(run: Run, sid: string): { seed?: string; calls: ToolCall[]; done?: number; from: string } | undefined {
    const scenario = run.scenarios.find((s) => s.id === sid);
    if (!scenario) throw new Error(`シナリオが見つかりません: ${sid}`);
    const l = this.live.get(`${run.id}/${sid}`);
    if (l) {
      const t = trailOf(l.session);
      if (!t) throw new Error(`${sid} の記録に、再生できない操作が含まれています`);
      if (t.calls.length) return { ...t, from: "探索中" };
    }
    const file = path.join(run.dir, "exploration", `${sid}.json`);
    const at = fs.existsSync(file) ? fs.statSync(file).mtime.toISOString() : undefined;
    const draft = loadDraft(scenario, at);
    if (draft) return { seed: draft.seed, calls: draft.calls, from: `途中の記録（${draft.source}）` };
    if (!at) return undefined;
    const rep = this.readReport(run, sid);
    if (!rep.steps.length || rep.steps.some((s) => !s.call)) return undefined;
    return { seed: rep.seed, calls: rep.steps.map((s) => s.call!), from: "探索の結果" };
  }

  private listSteps(runId: string, sid: string): CmdResult {
    const t = this.currentTrail(this.getRun(runId), sid);
    if (!t) return ok(`${sid} の記録はまだありません`);
    return ok(`${sid} の操作 ${t.calls.length} 件（${t.from}）:\n${renderTrail(t)}\n途中だけ直す: ${CLI} edit ${sid}@${runId} replace N[-M] | insert N | delete N[-M]`);
  }

  /** 再探索の begin に添える、前回の記録の一部だけを直す方法 */
  private reeditHint(run: Run, sid: string, show: boolean): string {
    const n = show ? (this.currentTrail(run, sid)?.calls.length ?? 0) : 0;
    if (!n) return "";
    return (
      `## 前回の記録を使う\n前回の探索の操作が ${n} 件残っている。レビューのコメントが一部の操作だけのことなら、最初から操作せず、` +
      `steps ${sid}@${run.id} で番号を見て edit ${sid}@${run.id} replace N | insert N | delete N で直す。`
    );
  }

  /** 記録の途中の操作だけを差し替える・挿入する・削除する。finish 済みのシナリオにも使える（直したら、もう一度 finish する） */
  private async edit(runId: string, sid: string, e: EditInput): Promise<CmdResult> {
    const run = this.getRun(runId);
    const scenario = run.scenarios.find((s) => s.id === sid);
    if (!scenario) return fail(`edit はシナリオの記録だけに使えます: ${sid}`);
    const key = `${runId}/${sid}`;
    const l = this.live.get(key);
    l?.session.flushLatePages();
    const trail = this.currentTrail(run, sid);
    const bad = editError(trail?.calls ?? [], e);
    if (bad || !trail) return fail(bad ?? "");
    const browser = await this.getBrowser();
    if (!l) run.events.emit("scenario_start", { title: scenario.title }, sid);
    this.live.delete(key);
    await l?.session.stop();
    return withCleanApp({ reset: this.planOf(run).reset, runDir: run.dir, sid, events: run.events }, async (reset) => {
      const { session, out } = await editTrail({
        newSession: async () => {
          const s = new BrowserSession(browser, { runDir: run.dir, scenarioId: sid, events: run.events, baseURL: config.baseURL, verifySeed: this.verifySavedSeed });
          await s.start();
          return s;
        },
        prev: l?.session,
        trail,
        edit: e,
        reset,
        runDir: run.dir,
        events: run.events,
        sid,
      });
      this.live.set(key, { session, scenario, started: l?.started ?? Date.now(), toolCalls: (l?.toolCalls ?? 0) + 1, ...(l?.shownRules ? { shownRules: l.shownRules } : {}) });
      saveDraft(session, scenario, `${runId}/${sid}`);
      return { text: out.text, isError: !out.ok };
    });
  }

  private async finish(a: Record<string, any>): Promise<CmdResult> {
    const { run_id, scenario_id, ...finish } = a as { run_id: string; scenario_id: string } & FinishInput;
    const run = this.getRun(run_id);
    const l = this.getLive(run_id, scenario_id);
    if (l.login) return this.finishLogin(run, scenario_id, l, finish);
    // 記録はそのままテストのコードになる。宣言の無い変数（開いた操作が記録に無い page2 など）を使っていたら、保存する前に直させる
    l.session.flushLatePages();
    const undeclared = undeclaredUses(l.session.steps);
    if (undeclared.length && finish.feasibility !== "blocked")
      return fail(`finish を受け付けませんでした（探索は続いています）: ${undeclaredText(undeclared)}`);
    // edit・途中からの再開で再生していない残りがあると、その操作が記録から落ちる
    const left = l.session.resume?.mustFinish ? l.session.resume.remaining() : 0;
    if (left && (finish.feasibility === "feasible" || finish.feasibility === "feasible_with_assumptions"))
      return fail(
        `finish を受け付けませんでした（探索は続いています）: まだ再生していない操作が ${left} 件あります。resume-replay で再生してください` +
          `（もう要らない操作なら resume-replay ${scenario_id}@${run_id} ${left} で全部飛ばす）`,
      );
    // 「実現可能」と言うには、全手順の操作と全期待結果の検証が記録されている必要がある（機械で確かめる）
    const { unverified } = completeFinish(l.scenario, l.session.steps, finish);
    if (unverified.length && (finish.feasibility === "feasible" || finish.feasibility === "feasible_with_assumptions"))
      return fail(
        `finish を受け付けませんでした（探索は続いています）: ${finish.feasibility} ですが、記録が無いものがあります: ${unverified.join("、")}\n` +
          `- 検証できるなら check（--expected K）や act（--step N）で記録してから、もう一度 finish する\n` +
          `- 操作が要らない手順・別の検証で確かめた期待結果なら、理由を付けて明示する: --step-result "N:ok:理由" / --expected-result "K:ok:理由"\n` +
          `- 実行・検証できないなら、--step-result "N:blocked:理由" / --expected-result "K:not_checked:理由" を付け、feasibility を blocked か ambiguous にする\n` +
          `- 画面が仕様と違う（check が仕様どおりの値で失敗する）なら、アプリに合わせた検証に変えず、--expected-result "K:mismatch:仕様は「…」、画面は「…」" を付けて feasibility を mismatch にする`,
      );
    const mismatchError = mismatchFinishError(l.session, finish);
    if (mismatchError) return fail(`finish を受け付けませんでした（探索は続いています）: ${mismatchError}`);
    await l.session.stop();
    this.live.delete(`${run_id}/${scenario_id}`);
    const report = buildReport({
      scenario: l.scenario,
      finish,
      session: l.session,
      runDir: run.dir,
      mode: "agent",
      // トークン数はエージェント側の会話なのでサーバーからは見えない。代わりにコマンド実行回数を turns に入れる
      stats: { turns: l.toolCalls, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationMs: Date.now() - l.started },
    });
    persistExploration(run.dir, report, l.session);
    // 探索し直したので、前回の結果へのレビューは無効（コメントは begin で反映済み）
    if (readReview(run.dir)[scenario_id]) writeReview(run.dir, scenario_id, undefined);
    run.events.emit("scenario_end", { feasibility: report.feasibility, summary: report.summary, report }, scenario_id);
    return ok(
      `saved: ${scenario_id} → ${report.feasibility}（記録された操作・検証 ${report.steps.length} 件${report.replayed !== undefined ? `、うちリプレイ ${report.replayed} 件` : ""}${report.seed ? `、seed: ${report.seed}` : ""}）` +
        (report.mismatches?.length
          ? `\n食い違い ${report.mismatches.length} 件を記録しました（仕様の誤りかアプリの不具合かは、レビューで人が決めます）`
          : "") +
        (report.feasibility === "blocked" || report.feasibility === "ambiguous"
          ? `\n記録は残っています。続きから: begin ${scenario_id}@${run_id} / 途中の操作だけ直す: edit ${scenario_id}@${run_id} replace|insert|delete N`
          : ""),
    );
  }

  /** 過去の検証済み操作を LLM なしで再生する。成功したシナリオは探索済みになり、サブエージェントは不要 */
  private async replay(runId: string, only?: string[]): Promise<CmdResult> {
    const run = this.getRun(runId);
    const targets = run.scenarios.filter((s) => !only?.length || only.includes(s.id));
    const browser = await this.getBrowser();
    const lines: string[] = [];
    const need: string[] = [];
    const triage = readTriage(run.dir).results;
    /** 再生の前のデータの初期化の結果 → シナリオ（同じ説明は 1 行にまとめる） */
    const resets = new Map<string, string[]>();
    for (const s of targets) {
      const tri = triage[s.id]?.state;
      // 仕分けで「既存のテストをそのまま使う」と決まったものは再生しない（テストが通ることのほうが強い確認）
      if ((tri === "kept" || tri === "fixme" || tri === "mismatch") && !only?.includes(s.id)) {
        lines.push(`${s.id}: ${tri}（仕分け済み。既存のテストをそのまま使う）`);
        continue;
      }
      // この run で探索済みのものは再生し直さない（ほかのシナリオを直した後に replay をもう一度実行するとき）
      if (!only?.includes(s.id) && fs.existsSync(path.join(run.dir, "exploration", `${s.id}.json`))) {
        lines.push(`${s.id}: explored（この run で探索済み）`);
        continue;
      }
      const cache = loadReplayCache(s);
      if (!cache) {
        lines.push(`${s.id}: no-cache（探索が必要）`);
        need.push(s.id);
        continue;
      }
      if (this.live.has(`${run.id}/${s.id}`)) {
        lines.push(`${s.id}: skip（探索中）`);
        continue;
      }
      const r = await withCleanApp({ reset: this.planOf(run).reset, runDir: run.dir, sid: s.id, events: run.events }, (reset) => {
        if (reset.text) resets.set(reset.text, [...(resets.get(reset.text) ?? []), s.id]);
        return runReplay({ browser, scenario: s, cache, runDir: run.dir, events: run.events });
      });
      if (r.ok) {
        if (readReview(run.dir)[s.id]) writeReview(run.dir, s.id, undefined);
        const healed = r.report.healed ?? [];
        lines.push(
          `${s.id}: replayed → ${r.report.feasibility}（${r.report.steps.length} 件を再生。LLM 不使用${healed.length ? `。対象を置き換えた操作 ${healed.length} 件` : ""}）` +
            (healed.length ? `\n${renderHealed(healed).map((l) => `    ${l}`).join("\n")}` : ""),
        );
      } else {
        lines.push(`${s.id}: replay-failed — ${r.reason}（探索が必要。begin が失敗した操作の手前まで再生して引き継ぐ）`);
        need.push(s.id);
      }
    }
    const failedNow = lines.filter((l) => l.includes(": replay-failed")).map((l) => l.split(":")[0]);
    const prevState = readReplayState(run.dir);
    if (!only?.length) fs.writeFileSync(path.join(run.dir, "replay.json"), JSON.stringify({ runs: prevState.runs + 1, failed: failedNow }, null, 2));
    for (const [text, ids] of resets) lines.push(`（${ids.join(", ")}: ${text}）`);
    return ok(`${lines.join("\n")}\n探索が必要: ${need.length ? need.join(", ") : "なし"}`);
  }

  /** 画面マップから Page Object を作り直す。rename なら今の命名規則で名前を付け直し、生成テストの参照も書き換える */
  private pom(rename = false): CmdResult {
    const model = buildPom(undefined, { persist: true, rename });
    const files = writePom(model);
    const rewritten = rename ? rewriteRenamedMembers(model.renamed) : [];
    const renameNote = rename
      ? `\n名前の付け直し: ${model.renamed.length ? model.renamed.map((r) => `${r.className}.${r.from} → ${r.to}`).join(", ") : "なし"}` +
        (rewritten.length ? `\n参照を書き換えたテスト: ${rewritten.map(rel).join(", ")}` : "")
      : "";
    return ok(
      `Page Object ${model.classes.size} クラス → ${rel(config.pagesDir)}\n` +
        [...model.classes.values()].map((c) => `- ${c.className} (${c.pattern}): ${c.members.map((m) => m.name + (m.param ? `(${m.param})` : "")).join(", ")}`).join("\n") +
        (files.length ? "" : "\n（検証済みの要素がありません。先に探索してください）") +
        renameNote,
    );
  }

  /** レビューの記録（CLI / ダッシュボード）。scenario_id なしなら一覧を表示 */
  review(a: { run_id: string; scenario_id?: string; decision?: Decision; notes?: string; answers?: string[]; by: "dashboard" | "cli" }): CmdResult {
    const run = this.getRun(a.run_id);
    if (a.scenario_id) {
      if (!run.scenarios.some((s) => s.id === a.scenario_id)) return fail(`シナリオが見つかりません: ${a.scenario_id}`);
      if (!a.decision) return fail(`decision を指定してください: ${DECISIONS.join(" | ")}`);
      const entry: ReviewEntry = { decision: a.decision, answers: a.answers ?? [], comment: a.notes ?? "", at: new Date().toISOString(), by: a.by };
      writeReview(run.dir, a.scenario_id, entry);
      run.events.emit("review", { ...entry }, a.scenario_id);
      return ok(`recorded: ${a.scenario_id} ${a.decision}`);
    }
    const all = readReview(run.dir);
    const reports = this.reportsOf(run);
    const lines = run.scenarios.map((s) => {
      const r = all[s.id];
      const rep = reports.find((x) => x.scenario.id === s.id);
      if (!r) return `- ${s.id}: 未レビュー${rep ? `（${rep.feasibility}）` : "（未探索）"}`;
      const qa = r.answers.map((ans, i) => (ans ? `\n    回答${i + 1}: ${rep?.openQuestions[i] ?? ""} → ${ans}` : "")).join("");
      return `- ${s.id}: ${DECISION_LABEL[r.decision]}（${r.decision}, ${r.by}）${r.comment ? `\n    コメント: ${r.comment}` : ""}${qa}`;
    });
    return ok(lines.join("\n"));
  }

  // ---- 生成 ----------------------------------------------------------------------

  private genInput(runId: string, sid: string, full = false): CmdResult {
    const run = this.getRun(runId);
    const report = this.readReport(run, sid);
    const blocked = generationBlockedReason(run.dir, sid);
    if (blocked) return fail(blocked);
    this.markGenerateStarted(run, sid);
    if (!full) {
      const repair = this.repairInput(run, report);
      if (repair) return ok(repair);
    }
    const review = readReview(run.dir)[sid];
    const answers = review?.answers
      .map((a, i) => (a ? `- ${report.openQuestions[i] ?? `確認事項${i + 1}`} → ${a}` : ""))
      .filter(Boolean);
    const reviewMd =
      review && (review.comment || answers?.length) ? `\n\n## レビューでの回答・コメント（テストに反映すること）\n${[review.comment && `- ${review.comment}`, ...(answers ?? [])].filter(Boolean).join("\n")}` : "";
    const { draft, pomNote } = this.draftWithPom(run, report);
    const tourMd = interruptNote(report);
    const suiteFail = readSuite(run.dir).results[sid];
    const draftFail = this.draftFailures.get(`${runId}/${sid}`);
    const existing = path.join(config.testsDir, `${sid}.spec.ts`);
    const suiteMd =
      suiteFail?.status === "failed"
        ? `\n\n## 通し実行での失敗（このテストを直す）\n` +
          `全シナリオのテストを順に実行（test-all）したところ、このテストが失敗しました。単体では通っていたなら、前に実行されたテストが変えたデータ・状態の影響です。\n` +
          `- 失敗: ${suiteFail.error ?? ""}\n` +
          `- 既存のテスト ${testFileRel(sid)} を Read して Edit で直す（書き直さない）。test を実行すると、前に実行されるテストと続けて実行して確かめる\n` +
          `- 直し方の例: 仕様の共通事項にあるデータの初期化を test.beforeEach で呼ぶ / 実行のたびに変わる値（申請番号など）を画面から読み取る\n` +
          (fs.existsSync(existing) ? "" : `- （テストファイルが見つからない。新しく書く）\n`)
        : "";
    // ドラフトをそのまま実行して落ちた（auto-gen）: ドラフトは保存済みなので、書き直さずに落ちた所だけ直す
    if (draftFail && !suiteMd && fs.existsSync(existing))
      return ok(
        `${GENERATOR_RULES}\n\n## このモードの進め方（ドラフトの修復。テストを書き直さない）\n` +
          `- ${testFileRel(sid)} に、検証済みの操作を並べたドラフトが保存済み。LLM なしで実行したところ失敗した（下の出力）\n` +
          `- そのファイルを Read し、失敗の原因になっている箇所だけ Edit で直して、\`${CLI} test ${sid}@${runId}\` で実行する（修正は最大2回）\n` +
          `- よくある原因: 実行のたびに変わる値（申請番号など）を書き写している → 画面から読み取って変数にする / 待ちが足りない → expect で待つ / データが前の実行の影響を受けている → 仕様の共通事項の初期化を test.beforeEach で呼ぶ\n` +
          `- ロケーターとアサーションは検証済みのもの。発明しない・弱めない\n\n` +
          (run.context.trim() ? `## 仕様の共通事項（テスト環境・データの初期化・テストユーザーなど）\n${run.context.trim()}\n\n` : "") +
          `## シナリオ\n${JSON.stringify(report.scenario)}\n\n## 探索の結果: ${report.feasibility} — ${report.summary}${reviewMd}${tourMd}\n\n` +
          `## ドラフトの実行結果（失敗）\n${draftFail.output.slice(-3000)}` +
          (draftFail.errorContext ? `\n\n## 失敗時点のページ（error-context）\n${draftFail.errorContext.slice(0, 3000)}` : ""),
      );
    return ok(
      `${GENERATOR_RULES}\n\n## このモードの進め方\n` +
        `- テストは Write で ${testFileRel(sid)} に書き、\`${CLI} test ${sid}@${runId}\` で実行する\n` +
        `- 失敗したら出力を読み、Edit で必要な箇所だけ直して再実行する（修正は最大2回）。失敗時点のページ（error-context）は出力に含まれる\n` +
        `${referenceSection("生成")}\n\n` +
        (run.context.trim() ? `## 仕様の共通事項（テスト環境・データの初期化・テストユーザーなど）\n${run.context.trim()}\n\n` : "") +
        `## 探索レポート\n${JSON.stringify(reportForLLM(report), null, 2)}${reviewMd}${tourMd}\n\n` +
        `## 決定的ドラフト（検証済みコードを並べたもの）${pomNote}\n\`\`\`ts\n${draft}\`\`\`${suiteMd}`,
    );
  }

  /** 画面マップから Page Object を作り直し、それを使ったドラフトを返す（TRAILCACHE_POM=0 なら素のドラフト） */
  private draftWithPom(run: Run, report: ExplorationReport): { draft: string; pomNote: string } {
    const reset = this.planOf(run).reset;
    // seed の関数（tests/seeds/index.ts）は save-seed のときに書き出す。生成物の置き場所を変えた後などで無ければ、知識から書き出し直す
    // 以前の版が書き出したもの（here の無い形）も書き出し直す
    if (!fs.existsSync(seedsModulePath()) || !fs.readFileSync(seedsModulePath(), "utf8").includes("here?: boolean")) writeSeedsModule();
    if (!config.pom) return { draft: draftTest(report, { reset }), pomNote: "" };
    const model = buildPom();
    writePom(model);
    const draft = draftTest(report, { pom: model, reset });
    const used = [...model.classes.values()].filter((c) => draft.includes(`new ${c.className}(page)`));
    const pomNote = used.length
      ? `\nPage Object（${rel(config.pagesDir)}。自動生成・編集禁止。中身を見るときはこのファイルを Read）:\n` +
        used.map((c) => `- ${c.className}（${rel(c.file)}）{${c.members.map((m) => m.name + (m.param ? "()" : "")).join(", ")}}`).join("\n")
      : "";
    return { draft, pomNote };
  }

  private async test(runId: string, sid: string, fileArg?: string): Promise<CmdResult> {
    const run = this.getRun(runId);
    const file = fileArg ? path.resolve(fileArg) : path.join(config.testsDir, `${sid}.spec.ts`);
    if (!fs.existsSync(file)) return fail(`テストファイルがありません: ${rel(file)}（先に Write で作成してください）`);
    // 生成担当が Write / Edit で平文の値を書いていたら、参照に直してから実行する
    const written = fs.readFileSync(file, "utf8");
    const clean = scrubCode(written);
    if (clean !== written) fs.writeFileSync(file, clean);
    this.markGenerateStarted(run, sid);
    const key = `${runId}/${sid}`;
    const attempt = (this.genAttempts.get(key) ?? 0) + 1;
    this.genAttempts.set(key, attempt);
    await this.ensureAppRunning(); // 対象アプリに接続できるか先に確かめる（Playwright の失敗より分かりやすい）
    run.events.emit("gen_code", { attempt, notes: "", code: fs.readFileSync(file, "utf8") }, sid);
    // 通し実行で失敗したテストは、前に実行されるテストと続けて実行して確かめる（単体では干渉が再現しない）
    const suite = readSuite(run.dir);
    const res: { passed: boolean; output: string; errorContext?: string; note?: string } =
      suite.results[sid]?.status === "failed" && !fileArg ? await this.runAfterPredecessors(run, sid, file) : await runPlaywright(file, sid);
    run.events.emit("gen_attempt", { attempt, passed: res.passed, output: res.output.slice(-3000), source: "agent" }, sid);
    if (res.passed) {
      run.genStatus.set(sid, "passed");
      const scenario = run.scenarios.find((s) => s.id === sid);
      if (scenario && !fileArg) recordTest(scenario, "passed");
      if (suite.results[sid]) {
        suite.results[sid] = { status: "passed" };
        writeSuite(run.dir, suite);
      }
      run.events.emit("gen_end", { file: rel(file), status: "passed", attempts: attempt }, sid);
      return ok(`PASSED (attempt ${attempt})${res.note ?? ""}\n${res.output.trim().split("\n").slice(-2).join("\n")}`);
    }
    run.genStatus.set(sid, `failing(${attempt})`);
    return fail(
      `FAILED (attempt ${attempt})${res.note ?? ""}\n## 出力\n${res.output.slice(-4000)}` +
        (res.errorContext ? `\n## 失敗時点のページ（error-context）\n${res.errorContext.slice(0, 4000)}` : ""),
    );
  }

  /** sid のテストを、通し実行で前に来るテストと続けて実行する。合否は sid のテストだけで決める */
  private async runAfterPredecessors(run: Run, sid: string, file: string): Promise<{ passed: boolean; output: string; errorContext?: string; note: string }> {
    const files = this.suiteFiles(run);
    const idx = files.findIndex((f) => path.resolve(f) === path.resolve(file));
    const list = idx >= 0 ? files.slice(0, idx + 1) : [...files, file];
    const r = await runPlaywrightSuite(list, `gen-${sid}-suite`);
    const mine = r.results.get(path.resolve(file));
    const before = list.length - 1;
    return {
      passed: mine?.status === "passed",
      output: mine?.status === "passed" ? r.output : `${mine?.error ?? ""}\n\n${r.output}`,
      errorContext: r.errorContexts.get(path.resolve(file)),
      note: `\n（通し実行モード: 前に実行される ${before} 件のテストに続けて実行。結果はこのテストだけで判定）`,
    };
  }

  /** run のシナリオ順に、存在するテストファイル */
  private suiteFiles(run: Run): string[] {
    return run.scenarios.map((s) => path.join(config.testsDir, `${s.id}.spec.ts`)).filter((f) => fs.existsSync(f));
  }

  /**
   * 全シナリオのテストを1ワーカーで順に実行する（通し実行）。単体では通るのに、前のテストの影響で落ちるテストを見つける。
   * 結果は runs/<RUN>/suite.json に保存し、失敗したシナリオの gen-input / test は通し実行の失敗を直すモードになる。
   */
  private async testAll(runId: string): Promise<CmdResult> {
    const run = this.getRun(runId);
    const files = this.suiteFiles(run);
    if (!files.length) return fail("テストファイルがありません（先に生成してください）");
    await this.ensureAppRunning();
    const r = await runPlaywrightSuite(files, `suite-${run.id}`);
    const suite: SuiteRecord = { at: new Date().toISOString(), results: {} };
    for (const s of run.scenarios) {
      const res = r.results.get(path.resolve(path.join(config.testsDir, `${s.id}.spec.ts`)));
      if (res) suite.results[s.id] = res;
    }
    writeSuite(run.dir, suite);
    const entries = Object.entries(suite.results);
    const failed = entries.filter(([, v]) => v.status === "failed");
    run.events.emit("suite", { results: suite.results }, undefined);
    const count = (st: string) => entries.filter(([, v]) => v.status === st).length;
    return {
      isError: failed.length > 0,
      text:
        `通し実行（1ワーカーで順に ${files.length} ファイル）: passed ${count("passed")} / failed ${failed.length} / fixme ${count("fixme")}${count("mismatch") ? ` / mismatch ${count("mismatch")}（仕様との食い違い。test.fail が予想どおり失敗）` : ""}\n` +
        entries.map(([id, v]) => `- ${id}: ${v.status}${v.error ? ` — ${v.error.slice(0, 300)}` : ""}`).join("\n") +
        (failed.length
          ? `\n\n失敗したシナリオは trailcache-generator を「<SID>@${run.id} の通し実行での失敗を直してください。」で起動する（同時に最大3つ）。` +
            `gen-input に失敗の内容が出て、test は前のテストと続けて実行して確かめる。直したら test-all をもう一度実行する（直すのは1回まで）`
          : ""),
    };
  }

  // ---- 追従（既存のテストを先に実行し、落ちたものだけ直す） -------------------------------

  /**
   * 既存のテストの仕分け（LLM なし）。仕様が前回と同じシナリオのテストを1ワーカーで順に実行し、シナリオごとに次を決める:
   *   kept    … テストが通った。探索も生成もしない
   *   fixme   … 前回 blocked で test.fixme のまま。探索も生成もしない（アプリが変わって実現できそうなら begin で探索し直す）
   *   mismatch … 前回の仕様との食い違いが今もある（test.fail のテストが予想どおり失敗）。探索も生成もしない
   *   broken  … テストが落ちた。replay / begin で失敗した操作だけ直し、patch で差分だけテストに当てる
   *   changed … 仕様が前回と違う（または前回の記録が無い）。通常どおり探索・生成
   *   new     … テストが無い。通常どおり探索・生成
   * 結果は runs/<RUN>/triage.json。
   */
  private async triage(runId: string): Promise<CmdResult> {
    const run = this.getRun(runId);
    const index = readTestIndex();
    const record: TriageRecord = { at: new Date().toISOString(), results: {} };
    const fileOf = (sid: string) => path.join(config.testsDir, `${sid}.spec.ts`);
    const unchanged: Scenario[] = [];
    for (const s of run.scenarios) {
      if (!fs.existsSync(fileOf(s.id))) record.results[s.id] = { state: "new" };
      // 台帳に無いテスト（以前の版で作ったもの）は、同じ内容のシナリオのリプレイ用キャッシュがあれば「仕様は同じ」とみなす
      else if (index[s.id] ? index[s.id].key === scenarioKey(s) : !!loadReplayCache(s)) unchanged.push(s);
      else record.results[s.id] = { state: "changed" };
    }
    if (unchanged.length) {
      await this.ensureAppRunning();
      // 画面が変わって見つからない要素を、テスト全体の制限時間（30 秒）まで待たない。落ちたものはリプレイで確かめ直すので、短くてよい
      const r = await runPlaywrightSuite(unchanged.map((s) => fileOf(s.id)), `triage-${run.id}`, { actionTimeoutMs: config.triageActionTimeoutMs });
      for (const s of unchanged) {
        const res = r.results.get(path.resolve(fileOf(s.id)));
        if (res?.status === "passed") {
          record.results[s.id] = { state: "kept" };
          recordTest(s, "passed");
          run.genStatus.set(s.id, "passed(kept)");
          run.events.emit("gen_end", { file: testFileRel(s.id), status: "passed", attempts: 0, kept: true }, s.id);
        } else if (res?.status === "fixme") {
          record.results[s.id] = { state: "fixme" };
          run.genStatus.set(s.id, "fixme(kept)");
          run.events.emit("gen_end", { file: testFileRel(s.id), status: "fixme", attempts: 0, kept: true }, s.id);
        } else if (res?.status === "mismatch") {
          // test.fail のテストが予想どおり失敗した: 仕様との食い違いは前回のまま
          record.results[s.id] = { state: "mismatch" };
          run.genStatus.set(s.id, "mismatch(kept)");
          run.events.emit("gen_end", { file: testFileRel(s.id), status: "mismatch", attempts: 0, kept: true }, s.id);
        } else record.results[s.id] = { state: "broken", error: res?.error ?? "テストが実行されませんでした" };
      }
    }
    fs.writeFileSync(path.join(run.dir, "triage.json"), JSON.stringify(scrubDeep(record), null, 2));
    run.events.emit("triage", { results: record.results }, undefined);
    const ids = (st: TriageState) => run.scenarios.filter((s) => record.results[s.id]?.state === st).map((s) => s.id);
    const note: Record<TriageState, string> = {
      kept: "テストが通過。探索・生成とも不要",
      fixme: "前回 blocked の test.fixme のまま。探索・生成とも不要",
      mismatch: "前回の仕様との食い違いが今もある（test.fail が予想どおり失敗）。探索・生成とも不要。アプリか仕様が直ると broken / changed になる",
      broken: "テストが失敗。失敗した操作だけ直して patch",
      changed: "仕様が前回と違うか、前回の記録が無い。通常どおり探索・生成",
      new: "テストなし。通常どおり探索・生成",
    };
    const need = [...ids("broken"), ...ids("changed"), ...ids("new")];
    return ok(
      `既存のテストの仕分け（${unchanged.length} ファイルを1ワーカーで順に実行。LLM 不使用）: ` +
        TRIAGE_STATES.map((st) => `${st} ${ids(st).length}`).join(" / ") +
        "\n" +
        run.scenarios
          .map((s) => {
            const t = record.results[s.id];
            return `- ${s.id}: ${t.state}（${note[t.state]}）${t.error ? ` — ${t.error.slice(0, 300)}` : ""}`;
          })
          .join("\n") +
        `\n探索が必要: ${need.length ? need.join(", ") : "なし"}` +
        (ids("broken").length ? `\npatch で直す（探索の後。生成担当は patch ができなかったものだけ）: ${ids("broken").join(", ")}` : ""),
    );
  }

  /** 変更前（この run で探索し直す前）と変更後の操作を、テストに書かれている形のコードにする */
  private stepDiff(run: Run, report: ExplorationReport, source: string): { before: StepCode[]; after: StepCode[]; seedChanged: boolean } | undefined {
    const prev = loadPrevious(run.dir, report.scenario.id);
    if (!prev?.steps) return undefined;
    const pom = config.pom ? buildPom() : undefined;
    if (pom) writePom(pom);
    return { before: stepCodes(prev.steps, pom, source), after: stepCodes(report.steps, pom, source), seedChanged: prev.seed !== report.seed };
  }

  /**
   * 探索し直して変わった操作だけを、既存のテストに当てて実行する（LLM なし）。通ればそのシナリオの生成は終わり。
   * 当てられない・当てても落ちるときは、生成担当に差分で直させる（gen-input が修復用の短い入力になる）。
   */
  private async patch(runId: string, sid: string): Promise<CmdResult> {
    const run = this.getRun(runId);
    const report = this.readReport(run, sid);
    const blocked = generationBlockedReason(run.dir, sid);
    if (blocked) return fail(blocked);
    const toGenerator = `trailcache-generator を「${sid}@${runId} のテストを生成してください。」で起動してください`;
    if (report.feasibility === "blocked") return fail(`${sid} は blocked です。patch は使えません（レビューの後、draft で test.fixme にする）`);
    if (report.feasibility === "mismatch") return fail(`${sid} は mismatch（仕様との食い違い）です。patch は使えません（レビューの後、draft で test.fail にする）`);
    const file = path.join(config.testsDir, `${sid}.spec.ts`);
    if (!fs.existsSync(file)) return fail(`既存のテストがありません: ${rel(file)}。${toGenerator}`);
    const source = fs.readFileSync(file, "utf8");
    const d = this.stepDiff(run, report, source);
    this.markGenerateStarted(run, sid);
    let hunks = 0;
    if (d?.seedChanged) return fail(`前提の seed が前回と違うため、差分を当てられません。${toGenerator}（gen-input に差分が出る）`);
    if (d) {
      const p = patchTest(source, d.before, d.after);
      if (!p.ok) return fail(`差分を当てられません: ${p.reason}\n${toGenerator}（gen-input に差分が出る。テストは書き換えていない）`);
      hunks = p.applied;
      if (hunks) fs.writeFileSync(file, scrubCode(p.source));
    }
    // 操作が前回と同じ（d が無い・差分 0 件）でも実行して確かめる。通れば、仕分けの失敗は一時的なものだった
    await this.ensureAppRunning();
    const key = `${runId}/${sid}`;
    const attempt = (this.genAttempts.get(key) ?? 0) + 1;
    this.genAttempts.set(key, attempt);
    if (hunks) run.events.emit("gen_code", { attempt, notes: `patch: ${hunks} か所（LLM 不使用）`, code: fs.readFileSync(file, "utf8") }, sid);
    const res = await runPlaywright(file, sid);
    run.events.emit("gen_attempt", { attempt, passed: res.passed, output: res.output.slice(-3000), source: "patch" }, sid);
    const changes = d && hunks ? `\n${renderHunks(diffOf(d), d.before, d.after)}` : "";
    if (res.passed) {
      run.genStatus.set(sid, "passed(patch)");
      recordTest(report.scenario, "passed");
      run.events.emit("gen_end", { file: rel(file), status: "passed", attempts: attempt }, sid);
      return ok(`PATCHED PASSED: ${rel(file)}（${hunks} か所を書き換え。LLM 不使用。生成担当は不要）${changes}`);
    }
    run.genStatus.set(sid, `failing(${attempt})`);
    return fail(
      `PATCHED FAILED: ${rel(file)}（${hunks ? `${hunks} か所を書き換えたが、テストが落ちる` : "操作は前回と同じだが、テストが落ちる。画面の変更以外の原因"}）\n` +
        `${toGenerator}（gen-input が修復用の短い入力になる）\n## 出力\n${res.output.slice(-1500)}`,
    );
  }

  /**
   * 生成担当への修復用の入力。既存のテストがあり、仕分けで落ちたか、探索し直して操作が変わったシナリオでは、
   * 探索レポートとドラフトの全文の代わりに、変わった操作だけを渡して Edit で直させる（テストを書き直さない）。
   * 通し実行（test-all）で落ちたシナリオは、そのための入力（genInput の suiteMd）を使う。
   */
  private repairInput(run: Run, report: ExplorationReport): string | undefined {
    const sid = report.scenario.id;
    const file = path.join(config.testsDir, `${sid}.spec.ts`);
    if (!fs.existsSync(file) || report.feasibility === "blocked" || readSuite(run.dir).results[sid]?.status === "failed") return undefined;
    const tri = readTriage(run.dir).results[sid];
    const d = this.stepDiff(run, report, fs.readFileSync(file, "utf8"));
    const hunks = d ? diffOf(d) : [];
    if (!hunks.length && tri?.state !== "broken") return undefined;
    const review = readReview(run.dir)[sid];
    return (
      `${GENERATOR_RULES}\n\n## このモードの進め方（修復。テストを書き直さない）\n` +
      `- 既存のテスト ${testFileRel(sid)} を Read し、下の「変わった操作」に当たる箇所だけ Edit で直す。ほかの行（test.step の区切り・データの初期化・変数）は変えない\n` +
      `- \`${CLI} test ${sid}@${run.id}\` で実行する。失敗したら出力を読み、必要な箇所だけ直して再実行する（修正は最大2回）\n` +
      `- 「+」の行は探索担当が今のアプリで検証済みのコード。ロケーターを発明しない\n` +
      `- 探索レポートとドラフトの全文が要るときだけ \`${CLI} gen-input ${sid}@${run.id} --full\`\n\n` +
      (run.context.trim() ? `## 仕様の共通事項（テスト環境・データの初期化・テストユーザーなど）\n${run.context.trim()}\n\n` : "") +
      `## シナリオ\n${JSON.stringify(report.scenario)}\n\n` +
      `## 探索の結果: ${report.feasibility} — ${report.summary}\n` +
      (review?.comment ? `レビューのコメント（テストに反映すること）: ${review.comment}\n` : "") +
      (tri?.error ? `\n## 仕分けでの失敗（直す前のテストを今のアプリで実行した結果）\n${tri.error}\n` : "") +
      (d?.seedChanged ? `\n## 前提の seed が変わった\nテストの最初の seed の呼び出しを ${report.seed ? seedCallCode(report.seed) : "await seeds[''](page);"} にする${report.seed ? "" : "（seed なし。呼び出しを消す）"}\n` : "") +
      (hunks.length
        ? `\n## 変わった操作（- 前回 / + 今回。この差分だけをテストに反映する）\n\`\`\`diff\n${renderHunks(hunks, d!.before, d!.after)}\n\`\`\``
        : `\n## 操作は前回と同じ\n探索し直しても操作は変わらなかった。失敗の原因は画面の変更ではない（データ・実行順・実行のたびに変わる値など）。test を実行して出力から原因を調べる`)
    );
  }

  /**
   * LLM なしで済む生成をまとめて行う。生成担当（LLM）が要るのは、ここで通らなかったシナリオだけになる。
   *   blocked            … test.fixme のドラフトを保存
   *   仕分けで broken    … 変わった操作だけを既存のテストに当てて実行（patch）
   *   それ以外            … 検証済みの操作を並べたドラフトを保存して実行。通ればそのままテストにする
   * レビューの記録（review.json）がある run では、承認されたシナリオだけを対象にする（broken で feasible のものは承認を待たない）。
   */
  private async autoGen(runId: string, only?: string[], all = false): Promise<CmdResult> {
    const run = this.getRun(runId);
    const triage = readTriage(run.dir).results;
    const review = readReview(run.dir);
    const gated = !all && fs.existsSync(path.join(run.dir, "review.json"));
    const lines: string[] = [];
    const needGenerator: string[] = [];
    const waiting: string[] = [];
    for (const s of run.scenarios) {
      if (only?.length && !only.includes(s.id)) continue;
      const tri = triage[s.id]?.state;
      if (tri === "kept" || tri === "fixme" || tri === "mismatch") {
        lines.push(`- ${s.id}: ${tri}（既存のテストをそのまま使う）`);
        continue;
      }
      const done = run.genStatus.get(s.id) ?? "";
      if (/^(passed|fixme|mismatch)/.test(done)) {
        lines.push(`- ${s.id}: ${done}（済み）`);
        continue;
      }
      let report: ExplorationReport;
      try {
        report = this.readReport(run, s.id);
      } catch {
        lines.push(`- ${s.id}: 未探索`);
        continue;
      }
      const blockedBy = generationBlockedReason(run.dir, s.id);
      if (blockedBy) {
        lines.push(`- ${s.id}: 対象外（${blockedBy}）`);
        continue;
      }
      const autoOk = tri === "broken" && report.feasibility === "feasible";
      if (gated && !autoOk && review[s.id]?.decision !== "approve") {
        waiting.push(s.id);
        lines.push(`- ${s.id}: レビュー待ち（承認されていない）`);
        continue;
      }
      const hasTest = fs.existsSync(path.join(config.testsDir, `${s.id}.spec.ts`));
      // blocked と食い違い（mismatch）は、既存のテストに差分を当てず、ドラフトから作り直す
      const fresh = report.feasibility === "blocked" || report.feasibility === "mismatch";
      const r = fresh ? await this.draft(runId, s.id) : tri === "broken" && hasTest ? await this.patch(runId, s.id) : await this.draft(runId, s.id);
      const how = report.feasibility === "blocked" ? "fixme" : tri === "broken" && hasTest && !fresh ? "patch" : "ドラフト";
      if (r.isError) {
        needGenerator.push(s.id);
        lines.push(`- ${s.id}: ${how}では通らない → 生成担当へ（${r.text.split("\n")[0].slice(0, 160)}）`);
      } else lines.push(`- ${s.id}: ${r.text.split("\n")[0]}`);
    }
    run.needGenerator = needGenerator;
    const passed = lines.filter((l) => /PASSED|PATCHED PASSED|fixme|kept|MISMATCH: /.test(l)).length;
    return ok(
      `LLM なしの生成: ${passed} 件が完了、生成担当が必要 ${needGenerator.length} 件${waiting.length ? `、レビュー待ち ${waiting.length} 件` : ""}\n${lines.join("\n")}\n` +
        (needGenerator.length
          ? `生成担当が必要: ${needGenerator.join(", ")}\n→ trailcache-generator を「<SID>@${runId} のテストを生成してください。」で起動する（並列、同時に最大3つ）。gen-input は落ちた所だけを直す短い入力になる`
          : `生成担当が必要: なし`) +
        `\n次: 全部終わったら ${CLI} test-all ${runId}`,
    );
  }

  private genEnd(runId: string, sid: string, status: string, notes: string): CmdResult {
    const run = this.getRun(runId);
    const attempts = this.genAttempts.get(`${runId}/${sid}`) ?? 0;
    run.genStatus.set(sid, status);
    run.events.emit("gen_end", { file: testFileRel(sid), status, attempts, notes }, sid);
    return ok(`recorded: ${sid} ${status}`);
  }

  private async draft(runId: string, sid: string): Promise<CmdResult> {
    const run = this.getRun(runId);
    const report = this.readReport(run, sid);
    const file = path.join(config.testsDir, `${sid}.spec.ts`);
    fs.mkdirSync(config.testsDir, { recursive: true });
    fs.writeFileSync(file, scrubCode(this.draftWithPom(run, report).draft));
    this.markGenerateStarted(run, sid);
    this.draftFailures.delete(`${runId}/${sid}`);
    const mismatch = mismatchMode(report);
    if (report.feasibility === "blocked" || mismatch === "fixme") {
      run.genStatus.set(sid, "fixme");
      recordTest(report.scenario, "fixme");
      run.events.emit("gen_end", { file: rel(file), status: "fixme", attempts: 0 }, sid);
      return ok(`saved as test.fixme: ${rel(file)}${mismatch ? "（仕様との食い違い。残せる検証が無いので実行しないテストにした）" : ""}`);
    }
    await this.ensureAppRunning();
    // test.fail は、どこで落ちても「予想どおりの失敗」になる。先に、食い違いの検証を除いたテストが通ることを確かめる
    if (mismatch) {
      const reset = this.planOf(run).reset;
      fs.writeFileSync(file, scrubCode(draftTest(report, { ...(config.pom ? { pom: buildPom() } : {}), reset, control: true })));
      const control = await runPlaywright(file, sid);
      fs.writeFileSync(file, scrubCode(this.draftWithPom(run, report).draft));
      if (!control.passed) {
        run.genStatus.set(sid, "failed(mismatch)");
        run.events.emit("gen_attempt", { attempt: 1, passed: false, output: control.output.slice(-3000), source: "draft" }, sid);
        run.events.emit("gen_end", { file: rel(file), status: "failed", attempts: 1 }, sid);
        return ok(
          `MISMATCH 未確認: ${rel(file)}（食い違いの検証を除いても、テストが別の所で落ちる。記録した操作が足りないか、誤っている）。` +
            `生成担当には渡さない。${CLI} begin ${sid}@${runId} で探索し直す\n${control.output.trim().split("\n").slice(-8).join("\n")}`,
        );
      }
    }
    const res = await runPlaywright(file, sid);
    run.events.emit("gen_attempt", { attempt: 1, passed: res.passed, output: res.output.slice(-3000), source: "draft" }, sid);
    if (mismatch) {
      // test.fail のテスト: 仕様どおりの検証が失敗すれば「通過」。通らないのは、検証が通ってしまった（食い違いが再現しない）とき
      const status = res.passed ? "mismatch" : "failed";
      run.genStatus.set(sid, res.passed ? "mismatch" : "failed(mismatch)");
      if (res.passed) recordTest(report.scenario, "mismatch");
      run.events.emit("gen_end", { file: rel(file), status, attempts: 1 }, sid);
      return res.passed
        ? ok(`MISMATCH: ${rel(file)}（仕様どおりの検証が失敗することを確かめ、test.fail として保存。アプリが仕様どおりになると、このテストが失敗して気づける）`)
        : ok(
            `MISMATCH 未確認: ${rel(file)}（テストでは食い違いが再現しなかった。仕様どおりの検証が通ったか、テストを実行できなかった）。` +
              `生成担当には渡さない。${CLI} begin ${sid}@${runId} で探索し直す\n${res.output.trim().split("\n").slice(-6).join("\n")}`,
          );
    }
    const status = res.passed ? "passed" : "failed";
    run.genStatus.set(sid, status);
    if (res.passed) recordTest(report.scenario, "passed");
    else this.draftFailures.set(`${runId}/${sid}`, { output: res.output, errorContext: res.errorContext });
    run.events.emit("gen_end", { file: rel(file), status, attempts: 1 }, sid);
    return { text: `${status.toUpperCase()}: ${rel(file)}`, isError: !res.passed };
  }

  // ---- helpers -------------------------------------------------------------------

  private getRun(runId: string): Run {
    let run = this.runs.get(runId);
    if (run) return run;
    // 別のサーバー起動時に作った run もディスクから復元する
    const dir = path.join(config.runsDir, runId);
    if (!/^[\w.-]+$/.test(runId) || !fs.existsSync(path.join(dir, "scenarios.json"))) throw new Error(`run が見つかりません: ${runId}`);
    run = {
      id: runId,
      dir,
      events: new EventLog(dir, true),
      scenarios: JSON.parse(fs.readFileSync(path.join(dir, "scenarios.json"), "utf8")),
      context: fs.existsSync(path.join(dir, "context.md")) ? fs.readFileSync(path.join(dir, "context.md"), "utf8") : "",
      generateStarted: false,
      genStatus: new GenStatus(dir),
      loginTasks: readJson(path.join(dir, "login-tasks.json"), {}),
    };
    this.runs.set(runId, run);
    return run;
  }

  private getLive(runId: string, sid: string): Live {
    const l = this.live.get(`${runId}/${sid}`);
    if (!l) throw new Error(`${sid} は探索中ではありません。先に begin ${sid}@${runId} を実行してください。`);
    return l;
  }

  private readReport(run: Run, sid: string): ExplorationReport {
    const file = path.join(run.dir, "exploration", `${sid}.json`);
    if (!fs.existsSync(file)) throw new Error(`${sid} の探索結果がありません（finish 済みか確認してください）`);
    return JSON.parse(fs.readFileSync(file, "utf8"));
  }

  private reportsOf(run: Run): ExplorationReport[] {
    return run.scenarios.flatMap((s) => {
      try {
        return [this.readReport(run, s.id)];
      } catch {
        return [];
      }
    });
  }

  private markGenerateStarted(run: Run, sid: string): void {
    if (!run.generateStarted) {
      run.generateStarted = true;
      run.events.emit("run_start", { runId: run.id, phase: "generate" });
    }
    if (!run.genStatus.has(sid)) {
      run.genStatus.set(sid, "generating");
      run.events.emit("gen_start", { file: testFileRel(sid) }, sid);
    }
  }

  private async ensureAppRunning(): Promise<void> {
    await ensureApp();
  }

  private getBrowser(): Promise<Browser> {
    this.browser ??= (async () => {
      await this.ensureAppRunning();
      return chromium.launch({ headless: !config.headed, slowMo: config.headed ? 150 : 0 });
    })();
    return this.browser;
  }
}

export { referenceSection };

/** report の行に付ける探索方式の注記 */
function modeNote(r: ExplorationReport): string {
  if (r.mode === "replay") return "（リプレイ）";
  if (r.replayed !== undefined) return `（リプレイ ${r.replayed} 件 + 探索 ${r.steps.length - r.replayed} 件）`;
  return "";
}

/** begin の冒頭。シナリオを先に、ルールを後ろに並べているので、全部読んでから始めるよう念を押す */
const BEGIN_PREFACE = "探索の開始です。シナリオと今の状況を先に、探索のルール・コマンドを後ろに載せています。最後まで読み、ルールに従って操作してください。";

/**
 * begin の 1 部あたりの上限（文字数）。エージェントのツールは長い出力の後ろを切ってファイルに回し
 * （Claude Code の Bash は既定で 30,000 字）、探索担当（シェルは trailcache のコマンドだけ）はそれを読めない。余裕を見てこれ以下で分ける
 */
export const BEGIN_PAGE_CHARS = 11_500;

/**
 * 長いテキストを「## 」の節の境目で分ける（1 節が長すぎれば行の境目、1 行が長すぎればその途中で）。
 * 2 部以上になったら、1 部目の先頭に全体の部数と続きの出し方を、各部の末尾に次の部の出し方を書く
 */
export function splitPages(text: string, ref: string, max = BEGIN_PAGE_CHARS): string[] {
  if (text.length <= max) return [text];
  const budget = max - 400; // 見出し・案内の分
  const pieces: string[] = [];
  for (const block of text.split(/\n(?=## )/)) {
    if (block.length <= budget) {
      pieces.push(block);
      continue;
    }
    for (const line of block.split("\n")) for (let i = 0; i < Math.max(line.length, 1); i += budget) pieces.push(line.slice(i, i + budget));
  }
  const bodies: string[] = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && cur.length + 1 + p.length > budget) {
      bodies.push(cur);
      cur = p;
    } else cur = cur ? `${cur}\n${p}` : p;
  }
  if (cur) bodies.push(cur);
  const n = bodies.length;
  const cmd = (k: number) => `${CLI} begin ${ref} --part ${k}`;
  return bodies.map((body, i) => {
    const head =
      i === 0
        ? `（この出力は長いので全 ${n} 部に分けています。これは 1 部目。続きは \`${cmd(2)}\` 〜 \`--part ${n}\` で表示し、全部読んでから操作を始めること。--part は表示するだけで、ブラウザの状態は変わらない）\n\n`
        : `（begin ${ref} の ${i + 1} / ${n} 部）\n\n`;
    const tail = i < n - 1 ? `\n\n→ 続き: \`${cmd(i + 2)}\`` : `\n\n（begin ${ref} の出力はここまで）`;
    return head + body + tail;
  });
}

function rel(p: string): string {
  return path.relative(process.cwd(), p).replace(/\\/g, "/");
}

function testFileRel(sid: string): string {
  return rel(path.join(config.testsDir, `${sid}.spec.ts`));
}

/** 通し実行（test-all）の結果。runs/<RUN>/suite.json */
interface SuiteRecord {
  at: string;
  results: Record<string, SuiteFileResult>;
}

/** 既存のテストの仕分け（triage）の結果。runs/<RUN>/triage.json */
type TriageState = "kept" | "fixme" | "mismatch" | "broken" | "changed" | "new";
const TRIAGE_STATES: TriageState[] = ["kept", "fixme", "mismatch", "broken", "changed", "new"];
interface TriageRecord {
  at: string;
  results: Record<string, { state: TriageState; error?: string }>;
}

function readTriage(runDir: string): TriageRecord {
  return readJson(path.join(runDir, "triage.json"), { at: "", results: {} });
}

const diffOf = (d: { before: StepCode[]; after: StepCode[] }) => diffSteps(d.before, d.after);

function readSuite(runDir: string): SuiteRecord {
  const file = path.join(runDir, "suite.json");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as SuiteRecord;
  } catch {
    return { at: "", results: {} };
  }
}

function writeSuite(runDir: string, suite: SuiteRecord): void {
  fs.writeFileSync(path.join(runDir, "suite.json"), JSON.stringify(scrubDeep(suite), null, 2));
}

/**
 * シナリオごとの生成の状況（passed・failing(2) など）。run のフォルダーの gen-status.json にも書き、
 * サーバーが止まった後（30 分の無操作・中断した run の再開）も、生成済みのテストを auto-gen がやり直さないようにする
 */
class GenStatus extends Map<string, string> {
  private readonly file: string;
  constructor(dir: string) {
    super(Object.entries(readJson<Record<string, string>>(path.join(dir, "gen-status.json"), {})));
    this.file = path.join(dir, "gen-status.json");
  }
  override set(sid: string, status: string): this {
    super.set(sid, status);
    // super() の中（読み込み）ではまだ file が無い。読んだものを書き戻す必要もない
    if (this.file) fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(this), null, 2));
    return this;
  }
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

type UserInput = { name: string; user: string; password: string; labels: string[]; covers?: string; from_user?: boolean };

/**
 * 渡されたテストユーザーの ID・パスワードのうち、仕様の文面（共通情報・シナリオ）に無いもの。
 * 親（LLM）が読み取れなかった ID を推測・補完して渡すと、仕様に無いアカウントでログインを試すことになるので、機械で止める
 */
function credentialsNotInSpec(users: UserInput[], texts: string[]): string[] {
  const hay = texts.join("\n");
  const out: string[] = [];
  for (const u of users) {
    if (u.from_user) continue;
    if (!hay.includes(u.user)) out.push(`${u.name} の user「${u.user}」`);
    // 仕様の写しは参照（env:NAME）に置き換えてあるので、値と参照のどちらで書かれていてもよい
    const name = /^env:(\w+)$/.exec(u.password)?.[1];
    const forms = [u.password, refOf(u.password), name && process.env[name]].filter(Boolean) as string[];
    if (u.password && !forms.some((f) => hay.includes(f))) out.push(`${u.name} の password`);
  }
  return out;
}

const credentialsError = (missing: string[]) =>
  `仕様に書かれていない認証情報は使えません: ${missing.join("、")} が、仕様の共通情報・シナリオに見当たりません。\n` +
  `- 仕様に書かれた ID・パスワードを、書かれたとおりに渡してください（推測・補完しない）\n` +
  `- 仕様に書かれていなければ、渡さずにユーザーに聞いてください。ユーザーが直接指定した値なら、その利用者に "from_user": true を付けて渡せます`;

const toPlanUser = (u: UserInput): PlanUser => ({ name: u.name, user: u.user, password: u.password, labels: u.labels, covers: u.covers ?? (u.labels[0] ? `${u.labels[0]}でログイン済み` : "ログイン済み") });

/** prepare の進み具合。runs/<RUN>/prepare.json */
interface PrepareState {
  triage: boolean;
  replay: boolean;
  /** ログインの seed を確かめた利用者 */
  logins: Record<string, "ok">;
  crawls: number;
  /** 1 回目の crawl の後、未分類のボタンが残っている（分類の後にもう 1 回 crawl する） */
  mapPending: boolean;
}

/** replay の結果（何回実行したか・失敗したシナリオ）。探索の順番を決めるのに使う。runs/<RUN>/replay.json */
function readReplayState(runDir: string): { runs: number; failed: string[] } {
  return readJson(path.join(runDir, "replay.json"), { runs: 0, failed: [] });
}

/**
 * 使う seed が覚えている、ログインの後に出ることがある案内（seed.interrupts）。seed の関数が出たら閉じるので、
 * Generator がシナリオごとに閉じる操作（Escape・「スキップ」）を書き足さないように伝える。無ければ ""
 */
function interruptNote(report: ExplorationReport): string {
  const names = new Set([...(report.seed ? [report.seed] : []), ...report.steps.flatMap((st) => [...st.code.matchAll(/await seeds\['([^']+)'\]/g)].map((m) => m[1]))]);
  const dialogs = [...new Set([...names].flatMap((n) => (getSeed(n)?.interrupts ?? []).map((it) => it.dialog)))];
  if (!dialogs.length) return "";
  return (
    `\n\n## ログインの後に出る案内（テストに閉じる操作を書かない）\n` +
    `- ${dialogs.map((d) => `「${d}」`).join("・")} は、ログインの後に出ることがある（出るかどうかはデータの状態で変わる）\n` +
    `- tests/seeds の seed の関数が、案内が出たら閉じる（page.addLocatorHandler）。テストの中で閉じる操作（Escape・「スキップ」「閉じる」のクリック・出ているかの if）を書かない`
  );
}
