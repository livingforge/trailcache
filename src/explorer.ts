import { scrub } from "./secrets.ts";
import type Anthropic from "@anthropic-ai/sdk";
import type { Browser } from "@playwright/test";
import { BrowserSession, browserToolDefs, executeLogged, undeclaredText, undeclaredUses } from "./browser-tools.ts";
import { explorerBriefing } from "./briefing.ts";
import { config } from "./config.ts";
import type { EventLog } from "./events.ts";
import { addUsage, client, common, type Usage } from "./llm.ts";
import { buildReport } from "./build-report.ts";
import { persistExploration } from "./persist.ts";
import { EXPLORER_RULES, HANDOFF_GUIDE } from "./prompts.ts";
import type { ReplayCache } from "./replay-cache.ts";
import { replayInSession, type Handoff, type ReplayOutcome } from "./replay.ts";
import type { ExplorationReport, FinishInput, Scenario } from "./schema.ts";

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

const SYSTEM = EXPLORER_RULES;

const stepStatus = { type: "string", enum: ["ok", "blocked", "ambiguous", "not_checked"] } as const;

const finishTool: Anthropic.Beta.Messages.BetaTool = {
  name: "finish",
  description: "探索を終了し、シナリオの実現可能性を報告する。最後に必ず1回だけ呼ぶ。",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      feasibility: { type: "string", enum: ["feasible", "feasible_with_assumptions", "blocked", "ambiguous"] },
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

export async function exploreScenario(opts: {
  browser: Browser;
  scenario: Scenario;
  /** 仕様の共通情報（対象URL・テストユーザーなど） */
  specContext?: string;
  runDir: string;
  events: EventLog;
  /** 過去に成功した操作のキャッシュ。あれば先に LLM なしで再生し、全部通れば LLM を使わない。途中で失敗したらそこから LLM が引き継ぐ */
  replay?: ReplayCache;
  /** 進捗の表示（CLI 出力用） */
  log?: (msg: string) => void;
}): Promise<ExplorationReport> {
  const { scenario, events } = opts;
  const sid = scenario.id;
  const started = Date.now();
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  const newSession = async () => {
    const s = new BrowserSession(opts.browser, { runDir: opts.runDir, scenarioId: sid, events, baseURL: config.baseURL });
    await s.start();
    return s;
  };
  let session = await newSession();
  let handoff: Handoff | undefined;
  if (opts.replay) {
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
  } else events.emit("scenario_start", { title: scenario.title }, sid);

  const messages: MessageParam[] = [
    {
      role: "user",
      content: scrub(
        `次のシナリオを探索してください。\n\n${explorerBriefing({ runDir: opts.runDir, scenario, context: opts.specContext ?? "", handoff: !!handoff })}\n\n` +
        `## シナリオ\n${JSON.stringify(scenario, null, 2)}` +
        (handoff ? `\n\n${HANDOFF_GUIDE}\n\n${handoff.text}` : ""),
      ),
    },
  ];

  let finish: FinishInput | undefined;
  let turns = 0;
  let abortNote: string | undefined;
  let nudged = false;
  /** 宣言の無い変数を使った記録のまま finish しようとしたのを、1 回だけ差し戻したか */
  let sentBack = false;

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
        tools: [...browserToolDefs, finishTool],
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
          finish = tu.input as FinishInput;
          results.push({ type: "tool_result", tool_use_id: tu.id, content: "ok" });
          continue;
        }
        const out = await executeLogged(session, events, sid, tu.name, tu.input as Record<string, unknown>);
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
