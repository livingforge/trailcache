// trailcache init: 利用者のプロジェクトに設定ファイルと、エージェント用のスキル・カスタムエージェントを書き出す。
//   trailcache init --agent claude|codex|copilot|all [--base-url <URL>]
// スキルとエージェントの文面はパッケージの templates/ が正本で、何度実行しても同じ内容で上書きする（版を上げたら再実行する）。
import fs from "node:fs";
import path from "node:path";

const SKILL_DESCRIPTION =
  "テスト仕様（Markdown）から Playwright の E2E テストを作る。シナリオごとに実アプリを探索して実現可能性を確認し、人間のレビュー後にテストを生成・実行する。一度通った操作は次から LLM なしで再生する。「この仕様からE2Eテストを作って」「/trailcache specs/xxx.md」などで使う。アプリが変わって落ちたテストの追従、中断した run の再開、テスト仕様の書き方にも使う。";
// Claude Code の /trailcache の入力欄に出る引数の案内
const SKILL_ARGUMENT_HINT = "<spec.md | run_id> [--no-review]";
// スキルのフォルダーに一緒に置く、必要なときだけ読む資料（templates/<name>.md）
const SKILL_REFERENCES = ["spec-format"];
const AGENTS = {
  explorer: {
    name: "trailcache-explorer",
    description: "E2Eテスト仕様の1シナリオについて、実アプリをブラウザで操作して実現可能性を確認する探索担当。<SID>@<RUN> を渡して起動する。trailcache スキルから使う。",
    claudeTools: "Bash",
    // 歯止め（評価での探索は 1 シナリオ 12〜29 回）。届いたら途中までの結果が親に返り、親が同じ <SID>@<RUN> で起動し直す（続きから始まる）
    claudeMaxTurns: 80,
    copilotTools: ["execute", "read"],
  },
  generator: {
    name: "trailcache-generator",
    description: "探索済みのE2Eシナリオから Playwright テストを書き、実行して通るまで直す生成担当。<SID>@<RUN> を渡して起動する。trailcache スキルから使う。",
    claudeTools: "Bash, Read, Write, Edit",
    claudeMaxTurns: 40,
    copilotTools: ["execute", "read", "edit"],
  },
};

const frontmatter = (fields) => `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n\n`;

/** ツールごとの置き場所と書式。Codex はエージェントごとのツール制限を書けないので、文面の指示だけで縛る */
const TARGETS = {
  claude: {
    label: "Claude Code",
    skill: ".claude/skills/trailcache/SKILL.md",
    skillFields: { "argument-hint": JSON.stringify(SKILL_ARGUMENT_HINT) },
    agent: (a) => `.claude/agents/${a.name}.md`,
    renderAgent: (a, body) => frontmatter({ name: a.name, description: a.description, tools: a.claudeTools, maxTurns: a.claudeMaxTurns }) + body,
  },
  codex: {
    label: "Codex",
    skill: ".agents/skills/trailcache/SKILL.md",
    agent: (a) => `.codex/agents/${a.name}.toml`,
    renderAgent: (a, body) => {
      if (body.includes("'''")) throw new Error("テンプレートに ''' は使えません（TOML の文字列に入れるため）");
      return `name = ${JSON.stringify(a.name)}\ndescription = ${JSON.stringify(a.description)}\ndeveloper_instructions = '''\n${body}'''\n`;
    },
  },
  copilot: {
    label: "GitHub Copilot",
    skill: ".github/skills/trailcache/SKILL.md",
    agent: (a) => `.github/agents/${a.name}.agent.md`,
    renderAgent: (a, body) => frontmatter({ name: a.name, description: a.description, tools: JSON.stringify(a.copilotTools) }) + body,
  },
};

// 捨ててよいものは .trailcache/ にまとめる（実行結果・サーバーの状態・Playwright の出力）。知識はコミットするが、
// 画面のサムネイル（<knowledgeDir>/screens/）は crawl で撮り直せるので、途中の探索の記録（<knowledgeDir>/drafts/）は一時的なものなので除く。
// seed を確かめる一時的なテスト（<outDir>/tests/_seed-check/）も、確かめ終わると消えるもの（途中で止まると残る）なので除く
const ignoresFor = (knowledgeDir, outDir) => {
  const dir = knowledgeDir.replace(/\\/g, "/").replace(/\/$/, "");
  const out = outDir.replace(/\\/g, "/").replace(/\/$/, "");
  return [".trailcache/", `${dir}/screens/`, `${dir}/drafts/`, `${out}/tests/_seed-check/`];
};

/** ツール（claude など）向けのスキルとエージェントのファイル。readTemplate(name) は templates/<name>.md の中身を返す */
export function renderAgentFiles(target, readTemplate, cli) {
  const t = TARGETS[target];
  const body = (name) => readTemplate(name).replace(/\r\n/g, "\n").replaceAll("{{cli}}", cli);
  return [
    { file: t.skill, template: "skill", text: frontmatter({ name: "trailcache", description: SKILL_DESCRIPTION, ...t.skillFields }) + body("skill") },
    ...SKILL_REFERENCES.map((name) => ({ file: path.posix.join(path.posix.dirname(t.skill), `${name}.md`), template: name, text: body(name) })),
    ...Object.entries(AGENTS).map(([template, a]) => ({ file: t.agent(a), template, text: t.renderAgent(a, body(template)) })),
  ];
}

function flag(argv, name) {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq?.slice(name.length + 1);
}

export function init({ root, pkgRoot, argv, CONFIG_FILE, cli }) {
  const inPackage = path.relative(pkgRoot, root) === "";
  const wanted = (flag(argv, "--agent") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const agents = wanted.includes("all") ? Object.keys(TARGETS) : wanted;
  const unknown = agents.filter((a) => !TARGETS[a]);
  if (!agents.length || unknown.length) {
    console.error(`error: --agent に ${Object.keys(TARGETS).join(" / ")} / all を指定してください（複数はカンマ区切り）${unknown.length ? `: ${unknown.join(", ")}` : ""}`);
    return 1;
  }
  const written = [];
  const setupDoc = path.join(path.dirname(TARGETS[agents[0]].skill), "setup.md").replace(/\\/g, "/");
  const notes = [];
  const write = (rel, text) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const same = fs.existsSync(file) && fs.readFileSync(file, "utf8") === text;
    if (!same) fs.writeFileSync(file, text);
    written.push(`${same ? "  同じ" : "  書いた"}: ${rel}`);
  };
  const template = (name) => fs.readFileSync(path.join(pkgRoot, "templates", `${name}.md`), "utf8");

  for (const key of agents) {
    const skillDir = path.posix.dirname(TARGETS[key].skill);
    for (const f of renderAgentFiles(key, template, cli)) write(f.file, f.text);
    // 導入・設定・注意点の参照（スキルの本文から必要なときに読む）
    write(path.posix.join(skillDir, "setup.md"), template("setup").replace(/\r\n/g, "\n").replaceAll("{{cli}}", cli));
    // 本体の README（仕組み・CLI・制約の全体のリファレンス）と LICENSE（MIT の著作権・許諾表示）もスキルと一緒に置く。
    // スキルのフォルダーだけを別のリポジトリへ写しても、表示が付いて回るようにするため
    for (const doc of ["README.md", "LICENSE"]) write(path.posix.join(skillDir, doc), fs.readFileSync(path.join(pkgRoot, doc), "utf8").replace(/\r\n/g, "\n"));
  }

  // このリポジトリ自身（開発用）では、設定ファイルなどは作らない
  if (!inPackage) {
    const baseURL = flag(argv, "--base-url");
    const configFile = path.join(root, CONFIG_FILE);
    if (!fs.existsSync(configFile)) {
      write(CONFIG_FILE, JSON.stringify({ baseURL: baseURL ?? "", loginPath: "", allowedOrigins: [], source: [] }, null, 2) + "\n");
    } else if (baseURL) {
      const c = JSON.parse(fs.readFileSync(configFile, "utf8"));
      write(CONFIG_FILE, JSON.stringify({ ...c, baseURL }, null, 2) + "\n");
    }
    const tc = JSON.parse(fs.readFileSync(configFile, "utf8"));
    if (!tc.baseURL) notes.push(`${CONFIG_FILE} の baseURL（対象アプリの URL）を設定してください（npx trailcache init --agent ${agents.join(",")} --base-url <URL>）`);
    const outDir = process.env.TRAILCACHE_OUT_DIR ?? tc.outDir ?? "trailcache";
    const knowledgeDir = process.env.TRAILCACHE_KNOWLEDGE_DIR ?? tc.knowledgeDir ?? path.join(outDir, "knowledge");
    // trailcache 専用の Playwright の設定。手を入れてよいので、あるときは上書きしない（プロジェクトの playwright.config.* には触れない）
    const pwConfig = path.posix.join(outDir.replace(/\\/g, "/"), "playwright.config.ts");
    if (fs.existsSync(path.join(root, pwConfig))) {
      written.push(`  そのまま: ${pwConfig}`);
      // 以前の版が作った設定は、仕様に平文で書かれたパスワードの値の置き場所を読まない
      if (!fs.readFileSync(path.join(root, pwConfig), "utf8").includes("secrets.json")) notes.push(`${pwConfig} は .trailcache/secrets.json（仕様に書かれたパスワードの値）を読みません。生成テストを自分で実行するなら、環境変数を設定するか、読み込みを足してください（${setupDoc} の「注意点」）`);
    } else write(pwConfig, fs.readFileSync(path.join(pkgRoot, "templates", "playwright.config.ts"), "utf8").replace(/\r\n/g, "\n"));
    const ignoreFile = path.join(root, ".gitignore");
    const current = fs.existsSync(ignoreFile) ? fs.readFileSync(ignoreFile, "utf8") : "";
    const missing = ignoresFor(knowledgeDir, outDir).filter((l) => !current.split(/\r?\n/).includes(l));
    if (missing.length) write(".gitignore", current + (current && !current.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
    notes.push(...projectNotes(root, outDir, setupDoc));
    notes.push("ブラウザが未導入なら: npx playwright install chromium");
  }

  console.log(`trailcache init（${agents.map((a) => TARGETS[a].label).join("・")}）\n${written.join("\n")}`);
  for (const n of notes) console.log(`- ${n}`);
  console.log(`次: エージェントに「specs/<仕様>.md から E2E テストを作って」と頼む（スキル trailcache）。コマンド一覧は ${cli} help`);
  return 0;
}

/**
 * プロジェクトの既存の設定のうち、生成テストとぶつかるものの案内（変えるのは利用者かエージェント。init は既存の設定ファイルに触れない）
 */
function projectNotes(root, outDir, setupDoc) {
  const notes = [];
  const exists = (...names) => names.some((n) => fs.existsSync(path.join(root, n)));
  let deps = {};
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    deps = { ...pkg.dependencies, ...pkg.devDependencies };
  } catch {}
  const dir = outDir.replace(/\\/g, "/");
  const exts = ["ts", "mts", "cts", "js", "mjs", "cjs"];
  const vitest = "vitest" in deps || exists(...exts.map((e) => `vitest.config.${e}`));
  const jest = "jest" in deps || exists(...exts.map((e) => `jest.config.${e}`));
  if (vitest || jest) notes.push(`${[vitest && "Vitest", jest && "Jest"].filter(Boolean).join("・")} が生成テスト（${dir}/**/*.spec.ts）を拾わないよう除外を足してください（${setupDoc} の「注意点」）`);
  if (exists("tsconfig.json")) notes.push(`tsconfig.json の exclude に "${dir}" を足してください（生成テストは拡張子付きの import を使うため。${setupDoc} の「注意点」）`);
  if (exists(...exts.map((e) => `playwright.config.${e}`))) notes.push(`プロジェクトの Playwright の設定はそのままです。生成テストは ${dir}/playwright.config.ts で実行します（npx playwright test -c ${dir}/playwright.config.ts）`);
  return notes;
}
