import { scrubCode } from "./secrets.ts";
import { protectSpecText } from "./spec-secrets.ts";
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { withCleanApp } from "./app-reset.ts";
import { ensureApp } from "./app.ts";
import { writeSourceHints } from "./briefing.ts";
import { CLI, config } from "./config.ts";
import { EventLog, makeRunId } from "./events.ts";
import { exploreScenario } from "./explorer.ts";
import { generateTest } from "./generator.ts";
import { buildPom, writePom } from "./pom.ts";
import { parseReset } from "./plan.ts";
import { loadReplayCache } from "./replay-cache.ts";
import { runReplay } from "./replay.ts";
import { renderMarkdown } from "./report.ts";
import { mapSnapshot } from "./screen-map.ts";
import { readReview } from "./review.ts";
import { parseSpecHeuristic, parseSpecWithLLM, specPreamble } from "./spec-parser.ts";
import type { ExplorationReport, Scenario } from "./schema.ts";

const USAGE = `使い方（Claude API 直結モード）:
  ${CLI} explore  <spec.md> [--only S1,S3] [--heuristic-parse] [--no-replay] [--no-llm]
        探索だけ（人間レビュー用レポートを出力）。過去に成功したシナリオはまず LLM なしでリプレイし、
        途中で失敗したものは失敗した操作から先だけ、未探索のものは最初から LLM で探索する
        --no-replay  リプレイせず全部 LLM で探索 / --no-llm  リプレイだけ（API キー不要。仕様の解析も簡易パーサ）
  ${CLI} generate <runId>   [--only S1,S3] [--no-llm]            探索結果からテスト生成・実行（review.json があれば承認済みだけ）
  ${CLI} pipeline <spec.md> [--only S1,S3]                       探索 → 生成 を続けて実行`;

async function main() {
  const [cmd, target, ...rest] = process.argv.slice(2);
  const only = flagValue(rest, "--only")?.split(",").map((s) => s.trim());
  if (!cmd || !target) return console.log(USAGE);

  if (cmd === "explore" || cmd === "pipeline") {
    const noLLM = rest.includes("--no-llm");
    const runId = await explore(target, { only, heuristic: noLLM || rest.includes("--heuristic-parse"), replay: !rest.includes("--no-replay"), llm: !noLLM });
    if (cmd === "pipeline") await generate(runId, { only, useLLM: true });
    else console.log(`\n次: レポートを確認してから  ${CLI} generate ${runId}`);
  } else if (cmd === "generate") {
    await generate(target, { only, useLLM: !rest.includes("--no-llm") });
  } else {
    console.log(USAGE);
  }
}

async function explore(specPath: string, opts: { only?: string[]; heuristic: boolean; replay: boolean; llm: boolean }): Promise<string> {
  // 平文で書かれたパスワードは、LLM に渡す前・保存する前に参照（env:NAME）に置き換える
  const specText = protectSpecText(fs.readFileSync(specPath, "utf8"));
  const runId = makeRunId(specPath);
  const runDir = path.join(config.runsDir, runId);
  const events = new EventLog(runDir);
  console.log(`run: ${runId}\ndashboard: http://127.0.0.1:${config.dashboardPort}/?run=${encodeURIComponent(runId)}\n`);
  events.emit("run_start", { runId, phase: "explore", spec: specPath, model: config.model });

  let scenarios: Scenario[] = opts.heuristic ? parseSpecHeuristic(specText) : await parseSpecWithLLM(specText);
  if (opts.only) scenarios = scenarios.filter((s) => opts.only!.includes(s.id));
  fs.writeFileSync(path.join(runDir, "scenarios.json"), JSON.stringify(scenarios, null, 2));
  const specContext = specPreamble(specText);
  fs.writeFileSync(path.join(runDir, "context.md"), specContext);
  writeSourceHints(runDir);
  events.emit("scenarios", { scenarios });
  events.emit("map_snapshot", mapSnapshot());
  const needsLLM: string[] = [];

  await ensureApp();
  const reports: ExplorationReport[] = [];
  let browser: Browser | undefined;
  try {
    const b = (browser = await chromium.launch({ headless: !config.headed, slowMo: config.headed ? 150 : 0 }));
    const results = await pool(scenarios, config.concurrency, async (scenario) => {
      try {
        // 過去に成功した検証済み操作があれば LLM なしで再生する（全部通れば探索済み）
        const cache = opts.replay ? loadReplayCache(scenario) : undefined;
        if (!opts.llm) {
          if (cache) {
            const r = await withCleanApp({ reset: parseReset(specContext), runDir, sid: scenario.id, events }, () => runReplay({ browser: b, scenario, cache, runDir, events }));
            if (r.ok) return r.report;
            console.log(`[${scenario.id}] リプレイ失敗 → LLM 探索が必要: ${r.reason}`);
          }
          needsLLM.push(scenario.id);
          return undefined;
        }
        // LLM で探索。リプレイが途中で失敗した場合は、失敗した操作から先だけを LLM が引き継ぐ
        return await exploreScenario({ browser: b, scenario, specContext, runDir, events, replay: cache, resumeDraft: opts.replay, log: (m) => console.log(m) });
      } catch (err) {
        events.emit("scenario_error", { error: String((err as Error)?.stack ?? err) }, scenario.id);
        return undefined;
      }
    });
    reports.push(...results.filter((r): r is ExplorationReport => !!r));
  } finally {
    await browser?.close();
  }

  const md = renderMarkdown(runId, reports, needsLLM);
  fs.writeFileSync(path.join(runDir, "report.md"), scrubCode(md));
  events.emit("run_end", { phase: "explore", report: "report.md" });
  console.log(`\nレポート: ${path.relative(process.cwd(), path.join(runDir, "report.md"))}`);
  if (needsLLM.length) console.log(`LLM 探索が必要（リプレイできなかった）: ${needsLLM.join(", ")}`);
  return runId;
}

async function generate(runId: string, opts: { only?: string[]; useLLM: boolean }) {
  const runDir = path.join(config.runsDir, runId);
  const dir = path.join(runDir, "exploration");
  if (!fs.existsSync(dir)) throw new Error(`探索結果がありません: ${dir}`);
  const events = new EventLog(runDir);
  events.emit("run_start", { runId, phase: "generate" });
  // レビューゲート: review.json（ダッシュボード / trailcache review で記録）があれば、承認済みのシナリオだけ生成する
  const review = fs.existsSync(path.join(runDir, "review.json")) ? readReview(runDir) : undefined;
  const reports: ExplorationReport[] = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))
    .filter((r: ExplorationReport) => !opts.only || opts.only.includes(r.scenario.id))
    .filter((r: ExplorationReport) => {
      if (!review || review[r.scenario.id]?.decision === "approve") return true;
      console.log(`[${r.scenario.id}] スキップ: レビュー${review[r.scenario.id] ? `で「${review[r.scenario.id].decision}」` : "未承認"}`);
      return false;
    });
  const pom = config.pom ? buildPom() : undefined;
  if (pom) writePom(pom);
  const ctxFile = path.join(runDir, "context.md");
  const context = fs.existsSync(ctxFile) ? fs.readFileSync(ctxFile, "utf8") : "";

  // テスト実行はアプリを共有するので順番に（Playwright の webServer がアプリを起動・再利用する）
  const summary = [];
  for (const report of reports) {
    try {
      summary.push(await generateTest({ report, events, useLLM: opts.useLLM, pom, context }));
    } catch (err) {
      events.emit("gen_error", { error: String((err as Error)?.stack ?? err) }, report.scenario.id);
    }
  }
  events.emit("run_end", { phase: "generate", summary });
  console.log("\n" + summary.map((s) => `${s.scenarioId}: ${s.status} (${s.attempts}回) ${path.relative(process.cwd(), s.file)}`).join("\n"));
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
