import { scrub, scrubCode } from "./secrets.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import { BROWSER_CMDS, batchLine, buildRequest, tokenize, type CliIO } from "../bin/cli-args.mjs";
import { CLI, PKG_ROOT, config } from "./config.ts";
import { EventLog } from "./events.ts";
import { addUsage, client, common, type Usage } from "./llm.ts";
import type { CmdResult, TrailcacheService } from "./service.ts";

/**
 * 探索担当・生成担当（エージェントの仕事）を、プログラムの中で Claude API に任せる。
 *
 * Claude Code などのエージェントは、サブエージェントに手順書（templates/explorer.md・generator.md）を渡し、
 * サブエージェントが CLI（trailcache begin / act / finish …）を Bash で実行する。ここでは同じ手順書を system にして、
 * CLI のコマンドを 1 つのツール（trailcache）として渡す。コマンドは CLI と同じ解釈（bin/cli-args.mjs）で、
 * 同じプロセスのサービス（TrailcacheService）に送る。サーバー・Bash・サブエージェントは使わない。
 *
 * 生成担当には、テストのファイルを読み書きするツールも渡す（書けるのは生成テストの置き場所 tests/generated の中だけ）。
 */

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type Tool = Anthropic.Beta.Messages.BetaTool;

export type AgentRole = "explorer" | "generator";

export interface AgentTaskResult {
  /** 担当した仕事（S1@<RUN>・LOGIN-sato@<RUN>・MAP@<RUN>） */
  ref: string;
  role: AgentRole;
  /** 最終返答（1 行） */
  reply: string;
  turns: number;
  usage: Usage;
  /** 途中で打ち切った理由（上限・拒否など） */
  aborted?: string;
}

export interface AgentTaskOptions {
  service: TrailcacheService;
  role: AgentRole;
  ref: string;
  /** 1 つの仕事のターン（API の呼び出し）の上限。既定は 80 */
  maxTurns?: number;
  /** 進み具合の表示 */
  log?: (msg: string) => void;
}

/** cli-reference.md の場所（src/ から動かしても、ビルドした dist/ から動かしても、このファイルと同じフォルダー） */
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/** エージェントが実行してよいコマンド（親・オーケストレーターのコマンドは除く） */
const EXPLORER_CMDS = new Set([...BROWSER_CMDS, "begin", "finish", "classify", "batch", "map", "help"]);
const GENERATOR_CMDS = new Set(["gen-input", "test", "gen-end", "draft", "help"]);

const TRAILCACHE_TOOL: Tool = {
  name: "trailcache",
  description:
    "trailcache の CLI コマンドを 1 つ実行し、その出力を返す。手順書・begin・gen-input に出るコマンドを、そのまま command に書く" +
    "（先頭の `" +
    CLI +
    "` は付けても省いてもよい）。シェルは無いので、パイプ・リダイレクト・変数・複数コマンドの連結は使えない。" +
    "標準入力（<<'EOF' … EOF の中身。classify の JSON・batch の行）は stdin に入れる。無ければ空文字。",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      command: { type: "string", description: "例: act S1@2026-…-spec click role=button name=ログイン --step 1" },
      stdin: { type: "string", description: "標準入力に渡す内容。無ければ空文字" },
    },
    required: ["command", "stdin"],
  },
};

const FILE_TOOLS: Tool[] = [
  {
    name: "read_file",
    description: "ファイルを読む（生成テスト・Page Object・seed の関数・実行結果の置き場所の中だけ）",
    strict: true,
    input_schema: { type: "object", additionalProperties: false, properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "write_file",
    description: "テストのファイルを丸ごと書く（生成テストの置き場所 tests/generated の中だけ）",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "テストのファイルの一部を置き換える。old_text はファイルの中に 1 回だけ現れる文字列（生成テストの置き場所 tests/generated の中だけ）",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } },
      required: ["path", "old_text", "new_text"],
    },
  },
];

/** 手順書（templates/explorer.md・generator.md）を、この実行方法に合わせた system にする */
function systemPrompt(role: AgentRole): string {
  const template = fs.readFileSync(path.join(PKG_ROOT, "templates", `${role}.md`), "utf8").replaceAll("{{cli}}", CLI);
  const how =
    role === "explorer"
      ? "コマンドは trailcache ツールで実行する（Bash は無い）。"
      : "コマンドは trailcache ツールで、テストのファイルは read_file / write_file / edit_file で扱う（Bash・Read・Write・Edit の代わり）。";
  return (
    `${template}\n\n## この実行環境\n${how}\n` +
    `手順書の「シェルでは …」「Bash をバックグラウンドで …」は、このツールに読み替える。コマンドの出力は省略されずに返る（ファイルに回されることはない）。`
  );
}

/** 探索担当・生成担当の仕事を 1 つ、終わるまで動かす */
export async function runAgentTask(o: AgentTaskOptions): Promise<AgentTaskResult> {
  const { service, role, ref } = o;
  const at = ref.indexOf("@");
  const sid = ref.slice(0, at);
  const runId = ref.slice(at + 1);
  const events = new EventLog(path.join(config.runsDir, runId), true);
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  const maxTurns = o.maxTurns ?? 80;
  const allowed = role === "explorer" ? EXPLORER_CMDS : GENERATOR_CMDS;
  const tools = role === "explorer" ? [TRAILCACHE_TOOL] : [TRAILCACHE_TOOL, ...FILE_TOOLS];
  const system = systemPrompt(role);
  const messages: MessageParam[] = [
    { role: "user", content: role === "explorer" ? `${ref} を探索してください。` : `${ref} のテストを生成してください。` },
  ];
  let turns = 0;
  let reply = "";
  let aborted: string | undefined;

  while (true) {
    if (turns >= maxTurns) {
      aborted = `ターンの上限（${maxTurns}）に達しました`;
      break;
    }
    turns++;
    const res = await (await client()).beta.messages.create({
      ...common(),
      max_tokens: 16000,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: role === "explorer" ? config.explorerEffort : config.generatorEffort },
      cache_control: { type: "ephemeral" },
      system,
      tools,
      messages,
    });
    addUsage(usage, res.usage);
    for (const block of res.content) {
      if (block.type === "thinking" && block.thinking) events.emit("thinking", { text: block.thinking.slice(0, 800) }, sid);
      if (block.type === "text" && block.text.trim()) events.emit("agent_text", { text: block.text.slice(0, 800) }, sid);
    }
    if (res.stop_reason === "refusal") {
      aborted = "モデルが応答を拒否しました";
      break;
    }
    messages.push({ role: "assistant", content: res.content });
    const toolUses = res.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
    if (!toolUses.length) {
      if (res.stop_reason === "max_tokens") aborted = "出力が max_tokens で打ち切られました";
      reply = res.content
        .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      break;
    }
    // 操作の順番に意味があるので、1 つずつ順に実行し、結果はまとめて返す
    const results: ToolResult[] = [];
    for (const tu of toolUses) {
      const out = await runTool(service, allowed, tu.name, tu.input as Record<string, unknown>);
      o.log?.(`[${ref}] ${tu.name === "trailcache" ? scrub(String((tu.input as { command?: string }).command ?? "")) : `${tu.name} ${String((tu.input as { path?: string }).path ?? "")}`} → ${out.isError ? "error" : "ok"}`);
      results.push({ type: "tool_result", tool_use_id: tu.id, content: out.text || "(出力なし)", ...(out.isError ? { is_error: true } : {}) });
    }
    messages.push({
      role: "user",
      content: turns === maxTurns - 1 ? [...results, { type: "text", text: "ターンの上限が近づいています。次で finish（生成なら gen-end）して終えてください。" }] : results,
    });
  }

  // finish しないまま終わった探索は、ここまでの記録で閉じる（サーバーにブラウザを残さない）
  if (role === "explorer" && aborted && sid !== "MAP") {
    const r = await service.dispatch("finish", {
      scenario_id: sid,
      run_id: runId,
      feasibility: sid.startsWith("LOGIN-") ? "blocked" : "ambiguous",
      summary: `探索担当が finish せずに終了: ${aborted}`,
    });
    if (!r.isError) reply ||= `${sid}: ${sid.startsWith("LOGIN-") ? "blocked" : "ambiguous"} — ${aborted}`;
  }
  if (role === "generator" && aborted) {
    await service.dispatch("gen-end", { scenario_id: sid, run_id: runId, status: "failed", notes: `生成担当が終わらなかった: ${aborted}` });
  }
  return { ref, role, reply, turns, usage, ...(aborted ? { aborted } : {}) };
}

/** ツールの呼び出し 1 つを実行する */
async function runTool(service: TrailcacheService, allowed: Set<string>, name: string, input: Record<string, unknown>): Promise<CmdResult> {
  try {
    if (name === "trailcache") return await runCommand(service, allowed, String(input.command ?? ""), String(input.stdin ?? ""));
    if (name === "read_file") return { text: scrubCode(fs.readFileSync(readablePath(String(input.path)), "utf8")), isError: false };
    if (name === "write_file") {
      const file = writablePath(String(input.path));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, scrubCode(String(input.content)));
      return { text: `wrote ${rel(file)}`, isError: false };
    }
    if (name === "edit_file") {
      const file = writablePath(String(input.path));
      // read_file と同じく、平文の秘密の値を参照に置き換えた内容と照合する（見えている文字列で編集できるように）
      const text = scrubCode(fs.readFileSync(file, "utf8"));
      const oldText = scrubCode(String(input.old_text));
      const n = oldText ? text.split(oldText).length - 1 : 0;
      if (n !== 1) return { text: `error: old_text がファイルの中に ${n} 回あります（1 回だけ現れる文字列にしてください）`, isError: true };
      fs.writeFileSync(file, scrubCode(text.replace(oldText, () => String(input.new_text))));
      return { text: `edited ${rel(file)}`, isError: false };
    }
    return { text: `error: 不明なツール: ${name}`, isError: true };
  } catch (err) {
    return { text: `error: ${(err as Error).message}`, isError: true };
  }
}

/** CLI のコマンド 1 つを、CLI と同じ解釈でサービスに送る */
async function runCommand(service: TrailcacheService, allowed: Set<string>, command: string, stdinArg: string): Promise<CmdResult> {
  // <<'EOF' … EOF（ヒアドキュメント）で書かれたら、中身を標準入力にする
  let line = command.trim();
  let stdin = stdinArg;
  const here = line.match(/<<-?\s*(['"]?)(\w+)\1/);
  if (here) {
    const rest = line.slice(here.index! + here[0].length);
    line = line.slice(0, here.index).trim();
    if (!stdin) stdin = rest.replace(/^[^\n]*\n/, "").replace(new RegExp(`\\n?${here[2]}\\s*$`), "");
  }
  const tokens = tokenize(line);
  // 先頭の呼び出し方（node bin/trailcache.mjs・npx trailcache・trailcache）は読み飛ばす
  while (tokens.length && (tokens[0] === "node" || tokens[0] === "npx" || /(^|[\\/])trailcache(\.mjs)?$/.test(tokens[0]))) tokens.shift();
  const [cmd, ...argv] = tokens;
  if (!cmd) return { text: "error: コマンドがありません", isError: true };
  if (!allowed.has(cmd)) return { text: `error: この仕事で使えないコマンドです: ${cmd}（使えるもの: ${[...allowed].join(", ")}）`, isError: true };
  if (cmd === "help") return { text: helpText(argv[0]), isError: false };
  const io: CliIO = {
    readJson: (src) => JSON.parse(src === undefined || src === "-" ? stdin : fs.readFileSync(readablePath(src), "utf8")),
    readText: (src) => (src === undefined || src === "-" ? stdin : fs.readFileSync(readablePath(src), "utf8")),
    relToRoot: (p) => path.relative(process.cwd(), path.resolve(p)).replace(/\\/g, "/"),
  };
  const req = buildRequest(cmd, argv, io, CLI);
  if (req.batch) {
    const outputs: string[] = [];
    const rules: string[] = []; // 途中の行で要るようになったルールは切らずに、最後にまとめて出す
    const joined = () => [outputs.join("\n"), ...rules].join("\n\n");
    const lines = req.batch.lines;
    for (const [i, l] of lines.entries()) {
      const one = batchLine(req.batch.ids, l);
      const last = i === lines.length - 1;
      // 途中の行の画面は表示しないので、「見せた画面」として覚えさせない（quiet）
      const r = await service.dispatch(one.cmd, last ? one.args : { ...one.args, quiet: true }, { waitSec: 0 });
      outputs.push(`$ ${l}\n${r.isError || last ? r.text : r.text.split("\n").slice(0, 2).join("\n")}`);
      if (r.rules) rules.push(r.rules);
      if (r.isError) {
        outputs.push(`(batch 中断: ${lines.length} 行中 ${i + 1} 行目で失敗。以降は未実行)`);
        return { text: joined(), isError: true };
      }
    }
    return { text: joined(), isError: false };
  }
  // 同じプロセスなので、時間のかかるコマンドも最後まで待つ（RUNNING で区切らない）
  const r = await service.dispatch(req.cmd, req.args, { waitSec: 0 });
  return r.rules ? { text: `${r.text}\n\n${r.rules}`, isError: r.isError } : r;
}

function helpText(section?: string): string {
  const md = fs.readFileSync(path.join(moduleDir, "cli-reference.md"), "utf8").replaceAll("node bin/trailcache.mjs", CLI);
  const name = section ? { explore: "探索", generate: "生成" }[section] : undefined;
  if (!name) return md;
  const start = md.indexOf(`## ${name}`);
  const end = md.indexOf("\n## ", start + 1);
  return md.slice(start, end < 0 ? undefined : end);
}

const rel = (p: string) => path.relative(process.cwd(), p).replace(/\\/g, "/");
const inside = (file: string, dir: string) => {
  const r = path.relative(dir, file);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};

/** 読んでよい場所: 生成テスト・Page Object・seed の関数・実行の記録・テストの実行結果 */
function readablePath(p: string): string {
  const file = path.resolve(p);
  const dirs = [config.testsDir, config.pagesDir, config.seedTestsDir, config.runsDir, path.resolve(".trailcache", "test-results")];
  if (!dirs.some((d) => inside(file, d))) throw new Error(`この場所のファイルは読めません: ${p}（読めるのは ${dirs.map(rel).join("・")} の中）`);
  return file;
}

/** 書いてよい場所: 生成テストの置き場所だけ */
function writablePath(p: string): string {
  const file = path.resolve(p);
  if (!inside(file, config.testsDir) || !file.endsWith(".spec.ts")) throw new Error(`書けるのは ${rel(config.testsDir)} の中の .spec.ts だけです: ${p}`);
  return file;
}
