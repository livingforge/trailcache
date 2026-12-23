import path from "node:path";
import { scrub } from "./secrets.ts";
import type Anthropic from "@anthropic-ai/sdk";
import type { Browser } from "@playwright/test";
import { withCleanApp, type ResetResult } from "./app-reset.ts";
import { BrowserSession, browserToolDefs, executeLogged, stepRangeError, toInputSchema, undeclaredText, undeclaredUses, type ToolOutcome } from "./browser-tools.ts";
import { explorerBriefing } from "./briefing.ts";
import { config } from "./config.ts";
import { verifySeedFunction } from "./generator.ts";
import { loadDraft, saveDraft, trailOf } from "./draft-trail.ts";
import type { EventLog } from "./events.ts";
import { addUsage, client, common, type Usage } from "./llm.ts";
import { buildReport, mismatchFinishError } from "./build-report.ts";
import { persistExploration } from "./persist.ts";
import { EXPLORER_RULES, HANDOFF_GUIDE } from "./prompts.ts";
import { parseReset, type Plan } from "./plan.ts";
import type { ReplayCache } from "./replay-cache.ts";
import { replayInSession, type Handoff, type ReplayOutcome } from "./replay.ts";
import type { ExplorationReport, FinishInput, Scenario } from "./schema.ts";
import { EDIT_DESCRIPTION, editError, EditInput, editTrail, renderTrail, reopenTrail } from "./trail-edit.ts";

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

const SYSTEM = EXPLORER_RULES;

const stepStatus = { type: "string", enum: ["ok", "blocked", "ambiguous", "not_checked", "mismatch"] } as const;

const finishTool: Anthropic.Beta.Messages.BetaTool = {
  name: "finish",
  description: "探索を終了し、シナリオの実現可能性を報告する。最後に必ず1回だけ呼ぶ。",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      feasibility: { type: "string", enum: ["feasible", "feasible_with_assumptions", "blocked", "ambiguous", "mismatch"] },
      summary: { type: "string", description: "結果の要約（1〜2文）" },
      step_results: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: { step: { type: "integer" }, status: stepStatus, note: { type: "string" } },
          required: ["step", "status", "note"],
        },
      },
      expected_results: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: { index: { type: "integer" }, status: stepStatus, note: { type: "string" } },
          required: ["index", "status", "note"],
        },
      },
      assumptions: { type: "array", items: { type: "string" } },
      open_questions: { type: "array", items: { type: "string" }, description: "人間に確認したいこと" },
    },
    required: ["feasibility", "summary", "step_results", "expected_results", "assumptions", "open_questions"],
  },
};

/** 記録の一覧と途中の編集。セッションを差し替えるので、ブラウザのツール（browserToolDefs）とは別に扱う */
const trailTools: Anthropic.Beta.Messages.BetaTool[] = [
  { name: "steps", description: "記録した操作の一覧を番号付きで見る（edit で使う番号）。", input_schema: { type: "object", properties: {} } },
  { name: "edit", description: EDIT_DESCRIPTION, input_schema: toInputSchema(EditInput) },
];

interface ExploreOptions {
  browser: Browser;
  scenario: Scenario;
  /** 仕様の共通情報（対象URL・テストユーザーなど） */
  specContext?: string;
  runDir: string;
  events: EventLog;
  /** 過去に成功した操作のキャッシュ。あれば先に LLM なしで再生し、全部通れば LLM を使わない。途中で失敗したらそこから LLM が引き継ぐ */
  replay?: ReplayCache;
  /** 前の探索の途中の記録があれば、そこから続ける */
  resumeDraft?: boolean;
  /** 進捗の表示（CLI 出力用） */
  log?: (msg: string) => void;
}

/** シナリオを探索する。仕様にデータの初期化の方法があれば、先に初期化する（ほかのシナリオが使用中なら行わない） */
export function exploreScenario(opts: ExploreOptions): Promise<ExplorationReport> {
  const reset = parseReset(opts.specContext ?? "");
  return withCleanApp({ reset, runDir: opts.runDir, sid: opts.scenario.id, events: opts.events }, (r) => explore(opts, reset, r));
}

async function explore(opts: ExploreOptions, reset: Plan["reset"], first: ResetResult): Promise<ExplorationReport> {
  const { scenario, events } = opts;
  const sid = scenario.id;
  const started = Date.now();
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  const newSession = async () => {
    const s = new BrowserSession(opts.browser, {
      runDir: opts.runDir,
      scenarioId: sid,
      events,
      baseURL: config.baseURL,
      // save-seed した seed は、seed の関数を Playwright で 2 回続けて実行して確かめる
      verifySeed: (name) => verifySeedFunction(name),
    });
    await s.start();
    return s;
  };
  const source = `${path.basename(opts.runDir)}/${sid}`;
  const draft = opts.resumeDraft ? loadDraft(scenario, opts.replay?.savedAt) : undefined;
  let draftText = "";
  let session: BrowserSession;
  if (draft) {
    events.emit("scenario_start", { title: scenario.title }, sid);
    const r = await reopenTrail({ newSession, trail: draft, scenario, runDir: opts.runDir, events });
    session = r.session;
    draftText = r.text;
    opts.log?.(`[${sid}] 前の探索の途中の記録 ${session.steps.length} 件を再生 → 続きから探索`);
  } else session = await newSession();
  let handoff: Handoff | undefined;
  if (!draft && opts.replay) {
    events.emit("scenario_start", { title: scenario.title, mode: "replay" }, sid);
    let r: ReplayOutcome;
    try {
      r = await replayInSession({ session, scenario, cache: opts.replay, runDir: opts.runDir, events, started, handoff: true });
    } catch (err) {
      await session.stop();
      throw err;
    }
    if (r.ok) {
      await session.stop();
      return r.report;
    }
    handoff = r.handoff;
    if (handoff) opts.log?.(`[${sid}] リプレイ ${handoff.replayed} 件まで再現 → 失敗した操作から LLM が引き継ぎ: ${r.reason}`);
    else {
      opts.log?.(`[${sid}] リプレイ失敗 → LLM で最初から探索: ${r.reason}`);
      await session.stop();
      session = await newSession();
      events.emit("scenario_start", { title: scenario.title }, sid);
    }
  } else if (!draft) events.emit("scenario_start", { title: scenario.title }, sid);

  /** steps / edit（edit はセッションを差し替える） */
  const trailTool = async (name: string, input: unknown): Promise<ToolOutcome> => {
    session.flushLatePages();
    const trail = trailOf(session);
    if (!trail) return { ok: false, text: "記録に、再生できない操作が含まれています" };
    if (name === "steps") return { ok: true, text: trail.calls.length ? scrub(renderTrail(trail)) : "記録はまだありません" };
    const parsed = EditInput.safeParse(input);
    const bad = parsed.success ? editError(trail.calls, parsed.data) : `入力が不正: ${parsed.error.message}`;
    if (bad || !parsed.success) return { ok: false, text: bad ?? "" };
    const prev = session;
    await prev.stop();
    const r = await withCleanApp({ reset, runDir: opts.runDir, sid, events }, (done) =>
      editTrail({ newSession, prev, trail, edit: parsed.data, reset: done, runDir: opts.runDir, events, sid }),
    );
    session = r.session;
    return { ...r.out, text: scrub(r.out.text) };
  };

  const messages: MessageParam[] = [
    {
      role: "user",
      content: scrub(
        `次のシナリオを探索してください。\n\n${explorerBriefing({ runDir: opts.runDir, scenario, context: opts.specContext ?? "", handoff: !!handoff })}\n\n` +
        `## シナリオ\n${JSON.stringify(scenario, null, 2)}` +
        (first.text ? `\n\n## アプリのデータ\n${first.text}` : "") +
        (handoff ? `\n\n${HANDOFF_GUIDE}\n\n${handoff.text}` : "") +
        (draftText ? `\n\n${draftText}` : ""),
      ),
    },
  ];

  let finish: FinishInput | undefined;
  let turns = 0;
  let abortNote: string | undefined;
  let nudged = false;
  /** 宣言の無い変数を使った記録のまま finish しようとしたのを、1 回だけ差し戻したか */
  let sentBack = false;
  let mismatchSentBack = false;

  try {
    while (!finish) {
      if (turns >= config.maxTurns + 1) {
        abortNote = `探索ターン上限（${config.maxTurns}）に達しました`;
        break;
      }
      turns++;
      const res = await (await client()).beta.messages.create({
        ...common(),
        max_tokens: 16000,
        thinking: { type: "adaptive", display: "summarized" }, // 思考の要約をダッシュボードに出す
        output_config: { effort: config.explorerEffort },
        cache_control: { type: "ephemeral" }, // 会話の接頭辞を自動キャッシュ（毎ターンの再送コストを削減）
        system: SYSTEM,
        // 手順の補い（bridge）は CLI（サブエージェント）の探索だけ。API 直結では使わない
        tools: [...browserToolDefs.filter((t) => t.name !== "bridge"), ...trailTools, finishTool],
        messages,
      });
      addUsage(usage, res.usage);
      events.emit("usage", { turn: turns, ...usage }, sid);

      for (const block of res.content) {
        if (block.type === "thinking" && block.thinking) events.emit("thinking", { text: block.thinking.slice(0, 800) }, sid);
        if (block.type === "text" && block.text.trim()) events.emit("agent_text", { text: block.text.slice(0, 800) }, sid);
      }

      if (res.stop_reason === "refusal") {
        abortNote = "モデルが応答を拒否しました";
        break;
      }
      const toolUses = res.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
      messages.push({ role: "assistant", content: res.content });

      if (toolUses.length === 0) {
        if (res.stop_reason === "max_tokens") {
          abortNote = "出力が max_tokens で打ち切られました";
          break;
        }
        // finish を呼ばずに終わった → 一度だけ促す
        if (nudged) {
          abortNote = "finish が呼ばれませんでした";
          break;
        }
        nudged = true;
        messages.push({ role: "user", content: "finish ツールで結果を報告してください。" });
        continue;
      }

      const results: ToolResult[] = [];
      for (const tu of toolUses) {
        if (tu.name === "finish") {
          // 記録はそのままテストのコードになる。宣言の無い変数（開いた操作が記録に無い page2 など）を使っていたら、1 回だけ直させる
          session.flushLatePages();
          const undeclared = undeclaredUses(session.steps);
          if (undeclared.length && !sentBack && (tu.input as FinishInput).feasibility !== "blocked") {
            sentBack = true;
            results.push({ type: "tool_result", tool_use_id: tu.id, content: `finish を受け付けませんでした: ${undeclaredText(undeclared)}`, is_error: true });
            continue;
          }
          // 食い違い（mismatch）の報告が判定・証拠とそろっていなければ、1 回だけ直させる
          const mismatchError = mismatchFinishError(session, tu.input as FinishInput);
          if (mismatchError && !mismatchSentBack) {
            mismatchSentBack = true;
            results.push({ type: "tool_result", tool_use_id: tu.id, content: `finish を受け付けませんでした: ${mismatchError}`, is_error: true });
            continue;
          }
          finish = tu.input as FinishInput;
          results.push({ type: "tool_result", tool_use_id: tu.id, content: "ok" });
          continue;
        }
        // 仕様に無い手順の番号で記録すると、テストの区切り・ダッシュボードの手順がずれる
        const range = tu.name === "steps" || tu.name === "edit" ? undefined : stepRangeError(scenario, tu.input as Record<string, unknown>);
        if (range) {
          results.push({ type: "tool_result", tool_use_id: tu.id, content: range, is_error: true });
          continue;
        }
        // 結果は LLM にそのまま渡る。見せた画面として覚え、次にその画面へ戻ったときは変化だけを返す
        session.presenting = true;
        const out = await (tu.name === "steps" || tu.name === "edit" ? trailTool(tu.name, tu.input) : executeLogged(session, events, sid, tu.name, tu.input as Record<string, unknown>)).finally(() => {
          session.presenting = false;
        });
        saveDraft(session, scenario, source);
        results.push({ type: "tool_result", tool_use_id: tu.id, content: out.text, ...(out.ok ? {} : { is_error: true }) });
      }
      if (finish) break;
      const remaining = config.maxTurns - turns;
      messages.push({
        role: "user",
        content:
          remaining <= 0
            ? [...results, { type: "text", text: "探索ターンの上限に達しました。今すぐ finish を呼んで、ここまでの結果を報告してください。" }]
            : results,
      });
    }
  } finally {
    await session.stop();
  }

  const report = buildReport({
    scenario,
    finish,
    abortNote,
    session,
    runDir: opts.runDir,
    mode: "llm",
    stats: { turns, ...usage, durationMs: Date.now() - started },
  });
  persistExploration(opts.runDir, report, session);
  events.emit("scenario_end", { feasibility: report.feasibility, summary: report.summary, report }, sid);
  return report;
}
