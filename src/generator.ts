import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { PKG_ROOT, config } from "./config.ts";
import type { EventLog } from "./events.ts";
import { client, common, zodHelpers } from "./llm.ts";
import { q, waitMs, waitTimeout } from "./locator.ts";
import { GENERATOR_RULES } from "./prompts.ts";
import { GeneratedTestSchema, type ExplorationReport } from "./schema.ts";
import { getSeed, seedCallCode, seedsImportPath, seedsModulePath, USES_OTP } from "./seeds.ts";
import { whileUsingApp } from "./app-reset.ts";
import { parseReset, type Plan } from "./plan.ts";
import { pomImportPath, pomRewrite, type PageClass, type PomModel } from "./pom.ts";
import { recordTest } from "./test-index.ts";
import { missingSecretsInCode, scrub, scrubCode, scrubJson } from "./secrets.ts";

/**
 * seed の直後に出ていた案内を閉じた手順（dismisses）を外す。テストでは seed の関数が、案内が出たら閉じる（addLocatorHandler）。
 * 案内を seed が覚えているときだけ外す（覚えていなければ、閉じる操作をテストに残す）
 */
export function withoutDismissals(report: ExplorationReport): ExplorationReport {
  if (!report.steps.some((st) => st.dismisses !== undefined)) return report;
  const names = new Set([...(report.seed ? [report.seed] : []), ...report.steps.flatMap((st) => [...st.code.matchAll(/await seeds\['([^']+)'\]/g)].map((m) => m[1]))]);
  const handled = new Set([...names].flatMap((n) => (getSeed(n)?.interrupts ?? []).map((it) => it.dialog)));
  return { ...report, steps: report.steps.filter((st) => st.dismisses === undefined || !handled.has(st.dismisses)) };
}

/**
 * 食い違い（mismatch）のシナリオを、どの形のテストにするか。
 *   fail  … 仕様どおりの検証（失敗する）を残し、test.fail にする。アプリが仕様どおりになるとテストが「予想外に通った」と失敗して気づける
 *   fixme … 残せる検証が無い（手順が仕様どおりに実行できない、など）。blocked と同じく test.fixme にする
 */
export function mismatchMode(report: ExplorationReport): "fail" | "fixme" | undefined {
  if (report.feasibility !== "mismatch") return undefined;
  return report.mismatches?.some((m) => m.code) ? "fail" : "fixme";
}

/** 仕様どおりの検証を、失敗してもテストを止めない形にする（後の手順と、ほかの食い違いも確かめる） */
const soft = (code: string) => code.replace(/(?<![\w$.])expect\(/g, "expect.soft(");

/**
 * 探索レポート → 決定的なドラフト（LLMなし）。
 * 検証済みの code を実行順に並べ、手順ごとに test.step でまとめる。これ単体でも大抵そのまま通るので、
 * 通ればそのままテストにする（CLI の auto-gen）。落ちたものだけ生成担当（LLM）が直す。
 */
export function draftTest(report: ExplorationReport, opts: { pom?: PomModel; reset?: Plan["reset"]; /** 食い違いの検証を除いた、通るはずのテストにする（確認用） */ control?: boolean } = {}): string {
  report = withoutDismissals(report);
  const s = report.scenario;
  const mismatch = opts.control ? undefined : mismatchMode(report);
  // 実行しないテスト（test.fixme）にするもの: 実現不可と、残せる検証の無い食い違い
  const blocked = report.feasibility === "blocked" || mismatch === "fixme";
  const failing = mismatch === "fail" ? (report.mismatches ?? []).filter((m) => m.code) : [];
  // Page Object: 検証済みロケーターを tests/pages のメンバーに置き換える（置き換えられないものはそのまま）
  const used = new Map<string, PageClass>();
  // 手順の途中で page を付け替える seed（別ウィンドウで終わる seed での利用者の切り替え）があると、先に作った Page Object が
  // 古いページを指したままになるので、Page Object を使わない
  const pom = report.steps.some((st) => st.code.startsWith("page = await seeds[")) ? undefined : opts.pom;
  const codes = report.steps.map((st) => (pom ? pomRewrite(pom, st, used) : st.code));
  const pageClasses = [...used.values()];
  const usesSeeds = !!report.seed || codes.some((c) => c.includes("await seeds["));
  const out: string[] = [`import { test, expect } from '@playwright/test';`];
  if (pageClasses.length) out.push(`import { ${pageClasses.map((c) => c.className).join(", ")} } from ${q(pomImportPath())};`);
  // テストの終わりのログアウト: 使う seed がログアウトの操作を覚えているときだけ（するかどうかは実行時に TRAILCACHE_LOGOUT / seed の logoutOnEnd で決まる）
  const seedNames = new Set([...(report.seed ? [report.seed] : []), ...codes.flatMap((c) => [...c.matchAll(/await seeds\['([^']+)'\]/g)].map((m) => m[1]))]);
  const logsOut = !blocked && [...seedNames].some((n) => { const sd = getSeed(n); return !!sd?.logout && sd.logoutOnEnd !== false; });
  if (usesSeeds) out.push(`import { seeds } from ${q(seedsImportPath())};`);
  if (logsOut) out.push(`import { logoutAll } from ${q(seedsImportPath())};`);
  // 手順の中の確認コード（探索担当の otp）。取る関数は seed の関数と一緒に書き出してある
  if (codes.some((c) => USES_OTP.test(c))) out.push(`import { otp } from ${q(seedsImportPath())};`);
  out.push(``);
  out.push(`// 探索結果: ${report.feasibility} — ${report.summary}`);
  for (const m of report.mismatches ?? []) out.push(`// 仕様との食い違い: ${m.target === "step" ? "手順" : "期待結果"}${m.index} — ${m.note.replace(/\s+/g, " ")}`);
  if (mismatch === "fail")
    out.push(
      `// このテストは仕様どおりの検証を残してあり、今のアプリでは失敗する（test.fail）。アプリが仕様どおりになると「予想外に通った」と失敗する。`,
      `// 仕様のほうが誤りなら、仕様を直して作り直す。`,
    );
  for (const a of report.assumptions) out.push(`// 前提(仮定): ${a}`);
  const seed = report.seed ? getSeed(report.seed) : undefined;
  if (report.seed) out.push(`// 前提: seed "${report.seed}"（tests/seeds/index.ts。テストごとにログインし直す）${seed ? ` — ${seed.covers.join("、")}` : ""}`);
  out.push(``);
  if (opts.reset && !blocked)
    out.push(
      `test.beforeEach(async ({ page }) => {`,
      `  // データを初期状態に戻す（仕様の共通事項）。ほかのテストの後に実行しても同じ結果になるようにする`,
      `  await page.request.${opts.reset.method.toLowerCase()}(${q(opts.reset.url)});`,
      `});`,
      ``,
    );
  if (logsOut)
    out.push(
      `test.afterEach(async () => {`,
      `  // seed でログインした利用者をログアウトする（TRAILCACHE_LOGOUT=1 のとき。失敗したテストの後も、ログインしたまま残さない）`,
      `  await logoutAll();`,
      `});`,
      ``,
    );
  // 別の利用者のブラウザ（tab --user）を開く記録があれば、browser を受け取る
  const fixtures = codes.some((c) => c.includes("browser.newContext(")) ? "{ page, browser }" : "{ page }";
  out.push(`test${blocked ? ".fixme" : mismatch === "fail" ? ".fail" : ""}(${q(`${s.id}: ${s.title}`)}, async (${fixtures}) => {`);
  // 時間の経過を待つ手順（wait）があれば、待つ分だけテストの制限時間を延ばす
  const waited = codes.reduce((sum, c) => sum + (waitMs(c) ?? 0), 0);
  if (waited && !blocked) out.push(`  test.setTimeout(${waitTimeout(waited)}); // 時間の経過を待つ手順（計 ${waited / 1000} 秒）の分だけ延ばす`);
  // seed の呼び出しを先に（別ウィンドウで終わる seed は page を付け替えるので、Page Object はその後で作る）
  if (report.seed) out.push(`  // 前提${seed ? `（${seed.covers.join("、")}）` : ""}`, `  ${seedCallCode(report.seed)}`);
  for (const c of pageClasses) out.push(`  const ${c.varName} = new ${c.className}(page);`);
  // 手順ごとにまとめる（同じ手順番号が続く間が 1 つのまとまり）
  const groups: { specStep: number; lines: string[]; declared: string[] }[] = [];
  let expectedLabel = 0;
  /** 仕様どおりの検証（失敗する）を、試した位置に置く。補った手順は、仕様の対象があるかの検証を補いの宣言の位置に置く */
  const mismatchLines = (m: (typeof failing)[number]) => [
    m.target === "step"
      ? `// 手順${m.index}（仕様との食い違い）: ${s.steps[m.index - 1] ?? ""} — 仕様の対象があるかを確かめる`
      : `// 期待結果${m.index}（仕様との食い違い）: ${s.expected[m.index - 1] ?? ""}`,
    ...(m.actual && m.target === "expected" ? [`// 探索時の画面: ${m.actual.split("\n").filter((l) => /^actual/.test(l.trim()))[0]?.trim() ?? m.note.replace(/\s+/g, " ")}`] : []),
    ...soft(m.code!).split("\n"),
  ];
  const placed = new Set<(typeof failing)[number]>();
  for (const [i, st] of report.steps.entries()) {
    let g = groups.at(-1);
    if (!g || g.specStep !== st.specStep) {
      groups.push((g = { specStep: st.specStep, lines: [], declared: [] }));
      expectedLabel = 0;
    }
    if (st.kind === "assert" && st.expectedIndex && st.expectedIndex !== expectedLabel)
      g.lines.push(`// 期待結果${(expectedLabel = st.expectedIndex)}: ${s.expected[st.expectedIndex - 1] ?? ""}`);
    // 新しいタブ・ダイアログを伴う操作は複数行になる
    for (const l of codes[i].split("\n")) {
      g.lines.push(l);
      const decl = l.trim().match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/)?.[1];
      if (decl) g.declared.push(decl);
    }
    for (const m of failing.filter((m) => m.afterSeq === st.seq)) {
      g.lines.push(...mismatchLines(m));
      placed.add(m);
      expectedLabel = 0;
    }
  }
  // 試した位置の操作が記録に残っていない（undo・edit で外れた）検証は、最後にまとめて置く
  const unplaced = failing.filter((m) => !placed.has(m));
  if (unplaced.length) {
    if (!groups.length) groups.push({ specStep: 0, lines: [], declared: [] });
    for (const m of unplaced) groups.at(-1)!.lines.push(...mismatchLines(m));
  }
  for (const [gi, g] of groups.entries()) {
    const title = g.specStep === 0 ? "前提" : `手順${g.specStep}: ${s.steps[g.specStep - 1] ?? ""}`;
    // test.step の中で宣言した変数（page1 など）をほかの手順が使う場合は、囲まずにコメントで区切る（囲むと外から見えなくなる）
    const others = groups.filter((_, j) => j !== gi).flatMap((x) => x.lines).join("\n");
    const escapes = g.declared.some((name) => new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(others));
    if (escapes) out.push(`  // ${title}`, ...g.lines.map((l) => `  ${l}`));
    else out.push(`  await test.step(${q(title)}, async () => {`, ...g.lines.map((l) => `    ${l}`), `  });`);
  }
  // 補った手順は、補いの宣言のコメントがテストの中にある
  const bridgedSteps = new Set((report.mismatches ?? []).filter((m) => m.target === "step" && m.bridge).map((m) => m.index));
  for (const r of report.stepResults.filter((r) => r.status !== "ok" && !(r.status === "mismatch" && bridgedSteps.has(r.specStep))))
    out.push(`  // TODO(${r.status}) 手順${r.specStep}: ${r.note}`);
  for (const r of report.expectedResults.filter((r) => r.status !== "ok" && !failing.some((m) => m.target === "expected" && m.index === r.index)))
    out.push(`  // TODO(${r.status}) 期待結果${r.index}: ${r.note}`);
  out.push(`});`, ``);
  return out.join("\n");
}

const GEN_SYSTEM = GENERATOR_RULES;

export function reportForLLM(report: ExplorationReport) {
  // Generator に渡すのは必要最小限（スクショ・スナップショット・会話履歴は渡さない）
  report = withoutDismissals(report);
  return {
    scenario: report.scenario,
    feasibility: report.feasibility,
    summary: report.summary,
    stepResults: report.stepResults,
    expectedResults: report.expectedResults,
    assumptions: report.assumptions,
    ...(report.mismatches?.length
      ? { mismatches: report.mismatches.map((m) => ({ target: m.target, index: m.index, note: m.note, code: m.code, ...(m.bridge ? { bridge: m.bridge } : {}) })) }
      : {}),
    verifiedSteps: report.steps.map((s) => ({
      specStep: s.specStep,
      expectedIndex: s.expectedIndex,
      kind: s.kind,
      intent: s.intent,
      code: s.code,
    })),
  };
}

async function llmGenerate(prompt: string): Promise<{ code: string; notes: string }> {
  const { betaZodOutputFormat } = await zodHelpers();
  const res = await (await client()).beta.messages.parse({
    ...common(),
    max_tokens: 16000,
    output_config: { effort: config.generatorEffort, format: betaZodOutputFormat(GeneratedTestSchema) },
    system: GEN_SYSTEM,
    messages: [{ role: "user", content: scrubCode(prompt) }],
  });
  if (res.stop_reason === "refusal") throw new Error("テスト生成がモデルに拒否されました");
  if (!res.parsed_output) throw new Error("テスト生成の出力を解析できませんでした");
  return res.parsed_output;
}

export interface GenerateResult {
  scenarioId: string;
  file: string;
  /** mismatch: 仕様との食い違いを test.fail として残した（仕様どおりの検証が失敗することを確かめた） */
  status: "passed" | "failed" | "fixme" | "mismatch";
  attempts: number;
}

export async function generateTest(opts: {
  report: ExplorationReport;
  events: EventLog;
  useLLM: boolean;
  /** Page Object を使ったドラフトにする（tests/pages は呼び出し側で書き出し済み） */
  pom?: PomModel;
  /** 仕様の共通事項（テスト環境・データの初期化など） */
  context?: string;
}): Promise<GenerateResult> {
  const { report, events } = opts;
  const sid = report.scenario.id;
  fs.mkdirSync(config.testsDir, { recursive: true });
  const file = path.join(config.testsDir, `${sid}.spec.ts`);
  const draft = draftTest(report, { pom: opts.pom, reset: parseReset(opts.context ?? "") });
  events.emit("gen_start", { file: rel(file) }, sid);

  // blocked は探索で実行不能と判明しているので LLM を使わず fixme で残す。
  // 食い違い（mismatch）も LLM に直させない（仕様どおりの検証を残すのが目的で、通るように書き換えさせない）
  const mismatch = mismatchMode(report);
  const fixme = report.feasibility === "blocked" || mismatch === "fixme";
  if (fixme || mismatch || !opts.useLLM) {
    fs.writeFileSync(file, scrubCode(draft));
    if (fixme) {
      recordTest(report.scenario, "fixme");
      events.emit("gen_end", { file: rel(file), status: "fixme", attempts: 0 }, sid);
      return { scenarioId: sid, file, status: "fixme", attempts: 0 };
    }
    // test.fail は、どこで落ちても「予想どおりの失敗」になる。先に、食い違いの検証を除いたテストが通ることを確かめる
    if (mismatch) {
      fs.writeFileSync(file, scrubCode(draftTest(report, { pom: opts.pom, reset: parseReset(opts.context ?? ""), control: true })));
      const control = await runPlaywright(file, sid);
      fs.writeFileSync(file, scrubCode(draft));
      if (!control.passed) {
        events.emit("gen_attempt", { attempt: 1, passed: false, output: control.output.slice(-3000), source: "draft" }, sid);
        events.emit("gen_end", { file: rel(file), status: "failed", attempts: 1 }, sid);
        return { scenarioId: sid, file, status: "failed", attempts: 1 };
      }
    }
    const run = await runPlaywright(file, sid);
    // test.fail のテストは、仕様どおりの検証が失敗すれば「通過」になる
    const status = run.passed ? (mismatch ? "mismatch" : "passed") : "failed";
    if (run.passed) recordTest(report.scenario, mismatch ? "mismatch" : "passed");
    events.emit("gen_attempt", { attempt: 1, passed: run.passed, output: run.output.slice(-3000), source: "draft" }, sid);
    events.emit("gen_end", { file: rel(file), status, attempts: 1 }, sid);
    return { scenarioId: sid, file, status, attempts: 1 };
  }

  const specCommon = opts.context?.trim() ? `## 仕様の共通事項（テスト環境・データの初期化・テストユーザーなど）\n${opts.context.trim()}\n\n` : "";
  const base = JSON.stringify(reportForLLM(report), null, 2);
  let gen = await llmGenerate(`${specCommon}## 探索レポート\n${base}\n\n## 決定的ドラフト（検証済みコードを並べたもの）\n\`\`\`ts\n${draft}\n\`\`\``);
  let attempt = 0;
  while (true) {
    attempt++;
    gen.code = scrubCode(gen.code);
    fs.writeFileSync(file, gen.code);
    events.emit("gen_code", { attempt, notes: gen.notes, code: gen.code }, sid);
    const run = await runPlaywright(file, sid);
    events.emit("gen_attempt", { attempt, passed: run.passed, output: run.output.slice(-3000), source: "llm" }, sid);
    if (run.passed || attempt > config.maxFixAttempts) {
      const status = run.passed ? "passed" : "failed";
      if (run.passed) recordTest(report.scenario, "passed");
      events.emit("gen_end", { file: rel(file), status, attempts: attempt }, sid);
      return { scenarioId: sid, file, status, attempts: attempt };
    }
    // 失敗時: 会話を続けず、必要な情報だけで新しいリクエストを作る（コンテキストを膨らませない）
    gen = await llmGenerate(
      `${specCommon}## 探索レポート\n${base}\n\n## 現在のテストコード\n\`\`\`ts\n${gen.code}\n\`\`\`\n\n` +
        `## 実行結果（失敗）\n\`\`\`\n${run.output.slice(-4000)}\n\`\`\`\n` +
        (run.errorContext ? `\n## 失敗時点のページ（error-context）\n${run.errorContext.slice(0, 4000)}\n` : "") +
        `\nテストを修正してください。アプリの挙動が仕様と食い違う場合はアサーションを弱めず、notes にその旨を書いてください。`,
    );
  }
}

/**
 * trailcache 専用の Playwright の設定（<生成物の置き場所>/playwright.config.ts）。無ければ templates/ から作る（利用者が手を入れた設定は上書きしない）。
 * 利用者のプロジェクトの Playwright の設定（testDir・projects・webServer など）に左右されないよう、テストの実行では必ずこれを --config で渡す
 */
export function ensurePlaywrightConfig(): string {
  if (!fs.existsSync(config.playwrightConfig)) {
    fs.mkdirSync(path.dirname(config.playwrightConfig), { recursive: true });
    fs.copyFileSync(path.join(PKG_ROOT, "templates", "playwright.config.ts"), config.playwrightConfig);
  }
  return config.playwrightConfig;
}

/** Playwright の出力（スクリーンショット・トレースなど）の置き場所。捨ててよい */
const testResultsDir = (name: string) => path.resolve(".trailcache", "test-results", name);

/** テストの実行中は、探索・再生の側でアプリのデータを初期化しない（src/app-reset.ts） */
const whileTesting = <T>(label: string, fn: () => Promise<T>) => whileUsingApp({ key: label, label }, fn);

/** 1ファイルだけ実行。出力先をシナリオごとに分け、error-context.md を拾う */
export async function runPlaywright(file: string, sid: string, env: Record<string, string> = {}): Promise<{ passed: boolean; output: string; errorContext?: string }> {
  const outDir = testResultsDir(`gen-${sid}`);
  fs.rmSync(outDir, { recursive: true, force: true });
  const secrets = secretCheck([file]);
  if (secrets.missing) return { passed: false, output: secrets.missing };
  const cmd = `npx playwright test --config="${rel(ensurePlaywrightConfig())}" "${rel(file)}" --reporter=line --output="${rel(outDir)}"${secrets.used ? " --trace=off" : ""}`;
  const output = await whileTesting(`テスト ${sid}`, () => new Promise<{ code: number; text: string }>((resolve) => {
    const p = spawn(cmd, { shell: true, windowsHide: true, env: { ...process.env, FORCE_COLOR: "0", ...env } });
    let text = "";
    p.stdout.on("data", (d) => (text += d));
    p.stderr.on("data", (d) => (text += d));
    p.on("close", (code) => resolve({ code: code ?? 1, text }));
  }));
  if (secrets.used) scrubResults(outDir);
  const ctxFile = findFile(outDir, "error-context.md");
  return {
    passed: output.code === 0,
    output: scrub(output.text),
    errorContext: ctxFile ? fs.readFileSync(ctxFile, "utf8") : undefined,
  };
}

/** seed の関数を確かめる一時的なテストの置き場所（Playwright の testDir の中。tests/seeds は testIgnore なので、その隣） */
const seedCheckDir = () => path.join(path.dirname(config.seedTestsDir), "_seed-check");
/** 一時的なテストが消えずに残っても、普段のテストの実行では skip される（確かめるときだけこの環境変数を付ける） */
const SEED_CHECK_ENV = "TRAILCACHE_SEED_CHECK";

/**
 * seed の関数（tests/seeds/index.ts）を、生成テストと同じく Playwright で続けて times 回実行して確かめる（毎回新しいブラウザ）。
 * 探索の道具での再生は、操作のたびに読み込み・通信の終わりを待つので、記録に待ちが足りない seed でも通ってしまう。
 * テストと同じコードを動かして、その違いで落ちる seed を見つける。2 回目は、実行のたびにアプリのデータが変わる seed を見つける。
 * 終わりに、見えているパスワード欄が無いこと（ログイン画面のままでないこと）も確かめる。
 * env: Playwright に足す環境変数（同じ利用者を同時に使わない設定の seed は TRAILCACHE_LOGOUT=1 で、毎回ログアウトしてから次に進む）
 */
export async function verifySeedFunction(name: string, o: { times?: number; env?: Record<string, string> } = {}): Promise<{ ok: boolean; reason?: string }> {
  const times = o.times ?? 2;
  const dir = seedCheckDir();
  fs.mkdirSync(dir, { recursive: true });
  // 前の確認が途中で止まって残したファイル（10 分より前のもの）を片付ける
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (Date.now() - fs.statSync(p).mtimeMs > 10 * 60_000) fs.rmSync(p, { force: true });
  }
  const file = path.join(dir, `${name}-${process.pid}-${Date.now()}.spec.ts`);
  const imp = path.relative(dir, seedsModulePath()).replace(/\\/g, "/");
  fs.writeFileSync(
    file,
    [
      `// 自動生成（trailcache save-seed の確認）。確かめ終わると消えます。残っていたら消してかまいません。`,
      `import { test, expect } from '@playwright/test';`,
      `import { seeds, logoutAll } from ${q(imp.startsWith(".") ? imp : `./${imp}`)};`,
      ``,
      `test.skip(process.env.${SEED_CHECK_ENV} !== '1', 'trailcache が seed を確かめるときだけ実行する');`,
      `test.describe.configure({ mode: 'serial' });`,
      `test.afterEach(async () => {`,
      `  await logoutAll();`,
      `});`,
      ``,
      ...Array.from({ length: times }, (_, i) => [
        `test(${q(`seed ${name}: ${i + 1} 回目`)}, async ({ page }) => {`,
        `  const end = await seeds[${q(name)}](page);`,
        `  // ログイン画面のまま（見えているパスワード欄がある）なら、前提を満たしていない`,
        `  await expect(end.locator('input[type="password"]:visible')).toHaveCount(0);`,
        `});`,
        ``,
      ]).flat(),
    ].join("\n"),
  );
  try {
    const r = await runPlaywright(file, `seed-${name}`, { ...o.env, [SEED_CHECK_ENV]: "1" });
    if (r.passed) return { ok: true };
    return { ok: false, reason: seedCheckFailure(r.output) };
  } finally {
    fs.rmSync(file, { force: true });
    if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 一時的なテストの出力から、何回目に・どこで・なぜ落ちたか（1 行） */
export function seedCheckFailure(output: string): string {
  const head = output.match(/› seed [^\n]*?: (\d+) 回目[^\n]*\n([\s\S]*)/);
  if (!head) return output.trim().split("\n").slice(-3).join(" ").slice(0, 300) || "テストを実行できませんでした";
  const body = head[2];
  const error = body.match(/^\s*(Error: [^\n]*|TimeoutError: [^\n]*|[A-Za-z]*Error: [^\n]*)/m)?.[1]?.trim() ?? "失敗";
  // seed の関数の中のどの行で落ちたか（at …seeds/index.ts:33:5）
  const at = body.match(/seeds[\\/]index\.ts:(\d+)/)?.[1];
  const line = at ? body.match(new RegExp(`^\\s*>\\s*${at}\\s*\\|\\s*(.*)$`, "m"))?.[1]?.trim() : undefined;
  // 一時的なテストの終わりの確認（パスワード欄が見えていない）で落ちた: seed の操作は通ったが、ログイン画面のまま
  if (!at && body.includes(`input[type="password"]:visible`)) return `${head[1]} 回目の実行: seed の関数は最後まで動いたが、終わりの画面にパスワード欄が見えている（ログイン画面のまま。ログインできていない）`;
  return `${head[1]} 回目の実行: ${error}${at ? `（tests/seeds/index.ts:${at}${line ? ` ${line}` : ""}）` : ""}`;
}

export interface SuiteFileResult {
  /** passed: 全テストが通った / failed: 1件でも失敗 / fixme: すべて fixme・skip / mismatch: test.fail（仕様との食い違い）が予想どおり失敗した */
  status: "passed" | "failed" | "fixme" | "mismatch";
  /** 最初の失敗の要約（テスト名・エラーの先頭） */
  error?: string;
}

/**
 * 複数のテストファイルを1ワーカーで順に実行する（通し実行）。テストどうしの干渉（前のテストが変えたデータ・ログイン状態）を見つける。
 * ファイルごとの結果は JSON レポーターから取る。
 */
export async function runPlaywrightSuite(
  files: string[],
  name: string,
  o: { actionTimeoutMs?: number } = {},
): Promise<{ output: string; results: Map<string, SuiteFileResult>; errorContexts: Map<string, string> }> {
  const outDir = testResultsDir(name);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const json = path.join(outDir, "report.json");
  const secrets = secretCheck(files);
  if (secrets.missing) {
    const results = new Map<string, SuiteFileResult>(files.map((f) => [path.resolve(f), { status: "failed", error: secrets.missing }]));
    return { output: secrets.missing!, results, errorContexts: new Map() };
  }
  const cmd = `npx playwright test --config="${rel(ensurePlaywrightConfig())}" ${files.map((f) => `"${rel(f)}"`).join(" ")} --workers=1 --reporter=line,json --output="${rel(outDir)}"${secrets.used ? " --trace=off" : ""}`;
  const raw = await whileTesting("テストの通し実行", () => new Promise<string>((resolve) => {
    const p = spawn(cmd, { shell: true, windowsHide: true, env: { ...process.env, FORCE_COLOR: "0", PLAYWRIGHT_JSON_OUTPUT_NAME: json, ...(o.actionTimeoutMs ? { TRAILCACHE_ACTION_TIMEOUT: String(o.actionTimeoutMs) } : {}) } });
    let text = "";
    p.stdout.on("data", (d) => (text += d));
    p.stderr.on("data", (d) => (text += d));
    p.on("close", () => resolve(text));
  }));
  if (secrets.used) scrubResults(outDir);
  const output = scrub(raw);
  const results = new Map<string, SuiteFileResult>();
  const errorContexts = new Map<string, string>();
  type Spec = { title: string; file: string; tests: { status: string; results: { status: string; error?: { message?: string } }[] }[] };
  type Suite = { file?: string; specs?: Spec[]; suites?: Suite[] };
  const specs: Spec[] = [];
  const walk = (s: Suite) => {
    specs.push(...(s.specs ?? []));
    (s.suites ?? []).forEach(walk);
  };
  try {
    (JSON.parse(fs.readFileSync(json, "utf8")).suites as Suite[]).forEach(walk);
  } catch {
    // JSON が無い（構文エラーなどで実行前に失敗）: すべて失敗扱いにして出力を見せる
    for (const f of files) results.set(path.resolve(f), { status: "failed", error: output.slice(-600) });
    return { output, results, errorContexts };
  }
  for (const f of files) {
    const abs = path.resolve(f);
    const mine = specs.filter((s) => path.resolve(config.testsDir, "..", s.file) === abs || abs.endsWith(path.normalize(s.file)));
    const tests = mine.flatMap((s) => s.tests.map((t) => ({ title: s.title, t })));
    const failed = tests.find(({ t }) => t.status === "unexpected" || t.status === "flaky");
    if (failed) {
      const msg = (failed.t.results.at(-1)?.error?.message ?? "").replace(/\x1b\[[0-9;]*m/g, "").split("\n").slice(0, 4).join(" / ");
      results.set(abs, { status: "failed", error: `${failed.title}: ${msg}` });
    } else if (tests.length && tests.every(({ t }) => t.status === "skipped")) results.set(abs, { status: "fixme" });
    // test.fail のテストが予想どおり失敗した（status は expected、実行結果は failed）: 仕様との食い違いが今もある
    else if (tests.some(({ t }) => t.status === "expected" && t.results.at(-1)?.status === "failed")) results.set(abs, { status: "mismatch" });
    else if (tests.length) results.set(abs, { status: "passed" });
    else results.set(abs, { status: "failed", error: "テストが実行されませんでした（構文エラーなど）" });
    // error-context.md はテストごとのフォルダ（ファイル名を含む）にある
    const base = path.basename(f).replace(/\.spec\.ts$/, "");
    const ctx = findFile(outDir, "error-context.md", (dir) => path.basename(dir).includes(`${base}-`));
    if (failed && ctx) errorContexts.set(abs, fs.readFileSync(ctx, "utf8"));
  }
  return { output, results, errorContexts };
}

/**
 * 秘密の値（process.env.NAME!）を使うテストか、その環境変数が設定されているか。
 * 使うテストはトレースを取らない（入力の値と入力欄の中身がそのまま記録される）
 */
function secretCheck(files: string[]): { used: boolean; missing?: string } {
  const code = [...files, seedsModulePath()].map((f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "")).join("\n");
  const used = /process\.env\.[A-Za-z_][A-Za-z0-9_]*!/.test(code);
  const missing = missingSecretsInCode(code);
  return {
    used,
    missing: missing.length
      ? `テストを実行できません: 環境変数 ${missing.join(", ")} が設定されていません（テストは env:NAME の値を process.env.NAME から読みます）。設定してから、同じコマンドをもう一度実行してください`
      : undefined,
  };
}

/** テストの結果（error-context.md には入力欄の中身が出る）の中の秘密の値を env:NAME に置き換え、トレースを消す */
function scrubResults(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) scrubResults(p);
    else if (e.name === "trace.zip") fs.rmSync(p, { force: true });
    else if (/\.(md|txt|json)$/.test(e.name)) {
      const text = fs.readFileSync(p, "utf8");
      const clean = e.name.endsWith(".json") ? scrubJson(text) : scrub(text);
      if (clean !== text) fs.writeFileSync(p, clean);
    }
  }
}

function findFile(dir: string, name: string, dirFilter?: (dir: string) => boolean): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const f = findFile(p, name, dirFilter);
      if (f) return f;
    } else if (e.name === name && (!dirFilter || dirFilter(dir))) return p;
  }
  return undefined;
}

function rel(p: string): string {
  return path.relative(process.cwd(), p).replace(/\\/g, "/");
}
