# trailcache

エージェントによる E2E テスト作りを速くする仕組みです。一度通った道（検証済みの操作・前提条件・画面マップ）をためておき、次からは LLM なしでたどります。

テスト仕様 → **エージェントが実アプリで実現可能性を確認** → **検証済みの操作を中間表現で受け渡し** → **Playwright テストを生成・実行**。
探索の様子はダッシュボードでライブに見られ、レビュー（承認・確認事項への回答）もダッシュボードでできます。
探索で分かったこと（前提条件の状態・画面と要素・成功した操作）は `trailcache/knowledge/` に蓄積され、次のシナリオ・次の run の探索を減らします。
過去に成功したシナリオは **LLM を使わずにリプレイ** で再確認できます。

```
specs/*.md ──▶ [Spec Parser] ──▶ scenarios.json
                                   │
                                   ▼  シナリオごとに独立コンテキスト・並列
                             [Explorer]  ── events.jsonl / スクショ / trace ──▶ [Dashboard]
                                   │
                                   ▼
                       exploration/<ID>.json（中間表現） + report.md  ◀── 人間レビュー
                                   │
                                   ▼
                             [Generator] ──▶ trailcache/tests/generated/<ID>.spec.ts ──▶ playwright test
                                   ▲                                                       │
                                   └──────────── 失敗出力 + error-context ◀────────────────┘
```

対応するエージェント: Claude Code（動作確認済み）、Codex・GitHub Copilot（スキルとカスタムエージェントを書き出す。**実機での動作は未確認**）。

## 必要なもの

- Node.js（動作確認は 22）と npm
- 対象の Web アプリ（起動していて、ブラウザで開けること。trailcache はアプリを起動しません）
- テスト仕様（Markdown。シナリオごとに見出し・前提・手順・期待結果）
- `@playwright/test` 1.66 以上（peer 依存。プロジェクトに無ければ一緒に入ります）とブラウザ（Chromium）

## 導入

### エージェントに任せる（推奨）

使っているエージェント（Claude Code・Codex・GitHub Copilot）に、プロジェクトのフォルダーで次のように頼みます。エージェントはこの README の「導入」を読み、パッケージを入れて、スキル・カスタムエージェント・リファレンスをリポジトリに配備します。

> https://github.com/livingforge/trailcache の README の「導入」に従って、リリースの .tgz から trailcache を入れ、スキルとカスタムエージェントを配備して。テストしたいアプリは `http://localhost:3000` で動いている。

`http://localhost:3000` は例です。自分のアプリが動いている URL に置き換えてください（アプリは先に起動しておきます。trailcache はアプリを起動しません）。チームで複数のツールを使うなら「Claude Code・Codex・Copilot の全部に配備して」と頼みます。

#### エージェントへの指示（配備するとき）

この README を読んで導入を頼まれたエージェントは、次を守ってください。

1. 下の「手順」のとおり、`npm install -D <.tgz の URL>` → `npx playwright install chromium` → `npx trailcache init --agent <ツール> --base-url <URL>` の順に実行する。スキル・カスタムエージェントのファイルを手で書かず、init に書き出させる（呼び出し方の置き換えと、ツールごとの書式を init が行う）。
2. `--agent` は利用者が使っているツール（Claude Code = `claude`、Codex = `codex`、GitHub Copilot = `copilot`）。複数ならカンマ区切り、全部なら `all`。わからなければ利用者に聞く。
3. 配備したら、ツールごとのスキルのフォルダー（下の「init が作るもの」の表）に **`SKILL.md`・`setup.md`・`README.md`・`LICENSE` の 4 つ**があり、カスタムエージェントが 2 つ（`trailcache-explorer`・`trailcache-generator`）あることを確かめる。
4. **`README.md` と `LICENSE` は消さず、書き換えない**。`README.md` はスキルから参照する全体のリファレンス、`LICENSE` は MIT の著作権・許諾表示で、スキルのフォルダーを別の場所やリポジトリへ写すときも一緒に写す。
5. init が出す案内（Vitest・Jest・tsconfig の除外など）は、スキルの `setup.md` の「注意点」を読んで利用者に伝える。既存の設定ファイルを変えるときは利用者に確認する。
6. 最後に「導入できたかの確認」を行い、配備したファイルの一覧を利用者に報告する。

導入の後は「`specs/xxx.md` から E2E テストを作って」と頼めば、スキル `trailcache` の手順で探索・レビュー・生成まで進みます（Claude Code では `/trailcache specs/xxx.md` でも）。

### 手順（エージェント・人とも同じ）

プロジェクト直下（`package.json` のあるフォルダー）で:

```bash
npm install -D <リリースの .tgz の URL>
npx playwright install chromium
npx trailcache init --agent claude --base-url http://localhost:3000    # claude / codex / copilot / all（カンマ区切りで複数）
```

- `.tgz` の URL は GitHub のリリースのページ（https://github.com/livingforge/trailcache/releases）にあります。npm のレジストリには公開していません。
- `--agent` は使っているツール。`--base-url` は対象アプリの URL（後から `trailcache.config.json` で変えられます）。
- 導入できたかの確認: `node node_modules/trailcache/bin/trailcache.mjs help` が表示され、`... server start` で「running」と出ること（確認後 `... server stop`）。

### init が作るもの

```
trailcache.config.json            ← 設定。プロジェクト直下の目印
trailcache/                       ← コミットする
  playwright.config.ts            ← trailcache 専用の Playwright の設定（CLI は必ずこれで実行する）
  tests/generated/<ID>.spec.ts    ← 生成テスト
  tests/pages/  tests/seeds/      ← Page Object・前提（ログインなど）を満たす関数（自動生成）
  knowledge/                      ← 知識（リプレイ・画面マップ・seed）。チームで共有すると探索が減る
.trailcache/                      ← 捨ててよい（実行結果・サーバーの状態・Playwright の出力）
```

エージェント用のスキルとカスタムエージェント（探索担当 `trailcache-explorer`・生成担当 `trailcache-generator`）。3 つのツールの分がパッケージに一式入っていて、`--agent` で選んだツールの分を書き出します:

| | スキル（手順 `SKILL.md`、導入・設定・注意点の `setup.md`、全体のリファレンス `README.md`、`LICENSE`） | カスタムエージェント |
|---|---|---|
| Claude Code | `.claude/skills/trailcache/` | `.claude/agents/trailcache-*.md` |
| Codex | `.agents/skills/trailcache/` | `.codex/agents/trailcache-*.toml` |
| GitHub Copilot | `.github/skills/trailcache/` | `.github/agents/trailcache-*.agent.md` |

- `.gitignore` に `.trailcache/` と `trailcache/knowledge/screens/`（画面のサムネイル。撮り直せる）、`trailcache/knowledge/drafts/`（途中の探索の記録）、`trailcache/tests/_seed-check/`（seed を確かめる一時的なテスト。終わると消える）を足します。
- スキル（`README.md`・`LICENSE` を含む）とカスタムエージェントは init を実行するたびに、入っている版の内容で上書きします。`trailcache.config.json` と `trailcache/playwright.config.ts` は、無いときだけ作ります。
- プロジェクトの既存の設定ファイル（`playwright.config.*`・`vitest.config.*`・`tsconfig.json` など）には触れません。ぶつかりそうなものは init が案内を出します（下の「注意点」）。

### 設定（trailcache.config.json）

| 項目 | 意味 | 環境変数 |
|---|---|---|
| `baseURL` | 対象アプリの URL（必須） | `BASE_URL` |
| `loginPath` | ログインを始める場所（パスか完全な URL）。未指定なら `baseURL` のパスを開いて飛ばされた先を探す。入口からログイン画面に行けないアプリ（ポータルと業務の入口が別、など）で指定する。ログインの seed と、ログインなしの crawl の起点になる。別オリジンの URL なら、そのオリジンへの通信も許可される | `TRAILCACHE_LOGIN_PATH` |
| `otp` | 二段階認証の確認コードの取得元。`url:<URL>` はテスト用の受信箱・SMS の API や受信箱のページ（一覧に件名だけが並ぶ HTML なら、同じサイトのリンク先＝メールの本文から探す）。URL の `{user}` はログインの利用者名に置き換わる。ログインボタンを押す前の中身を覚え、押した後に新しく現れたコードを使う。`totp:<Base32 の秘密鍵>` は認証アプリ（TOTP、30 秒・6 桁）で、秘密鍵は設定ファイルに書かず環境変数で渡す。生成テストの実行時にも同じ環境変数が要る | `TRAILCACHE_OTP` |
| `otpPattern` | 確認コードの形（正規表現。既定は 6 桁の数字） | `TRAILCACHE_OTP_PATTERN` |
| `allowedOrigins` | 探索中に通信を許可する、対象アプリ以外のオリジン（別オリジンの iframe・OAuth のログイン画面・API サーバーなど）。ここに無い外部オリジンへの通信はブロック | `TRAILCACHE_ALLOWED_ORIGINS` |
| `source` | 探索のヒントにする対象アプリのソースのフォルダー | `TRAILCACHE_SOURCE` |
| `outDir` | コミットするものの置き場所（既定 `trailcache`） | `TRAILCACHE_OUT_DIR` |
| `knowledgeDir` | 知識の置き場所（既定 `<outDir>/knowledge`） | `TRAILCACHE_KNOWLEDGE_DIR` |
| `workers` | 生成テストの並列数（既定 1） | `TRAILCACHE_WORKERS` |
| `model` | Claude API 直結のときのモデル（既定 `claude-opus-5-5`） | `TRAILCACHE_MODEL` |
| `dashboardPort` | ダッシュボードのポート（既定 4300） | `DASHBOARD_PORT` |
| `logoutOnEnd` | `true` で、seed でログインした処理（探索・クロール・seed の確認）と生成テストの終わりに、ログアウトしてから閉じる（既定はログアウトしない）。seed ごとに seed の JSON の `logoutOnEnd` で上書き | `TRAILCACHE_LOGOUT=1` |
| `exclusiveLogin` | `true` で、同じ利用者（ログイン ID）を同時に 1 つの処理だけが使う（既定は制限なし）。同じ ID の同時ログインを断るアプリでは `logoutOnEnd` と一緒に使う。seed ごとに `exclusive` で上書き | `TRAILCACHE_EXCLUSIVE_LOGIN=1` |
| `resetBeforeReplay` | `false` で、探索・再生・編集の前のデータの初期化をしない（既定は、仕様の共通情報に初期化の方法があれば行う。手で用意したデータも消えるので、残したいときに指定する） | `TRAILCACHE_RESET=0` |
| `bridge` | `true` で、仕様の不備で手順が仕様どおりに実行できないとき、探索担当がその手順を補って（同じ目的の別の操作に置き換える・仕様に無い操作を足す・仕様の操作を省く）続きの手順・期待結果も確かめる（既定は無効）。補った手順は仕様との食い違い（mismatch）として記録され、テストは仕様の対象の検証を `expect.soft` で残した `test.fail` になる。補う前に仕様どおりの操作が失敗した記録が要る。API 直結の探索（`explore`）では使わない（TypeScript の API は `bridge` オプションで使える） | `TRAILCACHE_BRIDGE=1` |
| `bridgeLimit` | 1 シナリオで補える手順の数（既定 2） | `TRAILCACHE_BRIDGE_LIMIT` |

環境変数があればそちらが優先です。そのほかの環境変数: `TRAILCACHE_EXPLORER_EFFORT`（既定 `medium`）, `TRAILCACHE_GENERATOR_EFFORT`（既定 `high`）, `TRAILCACHE_MAX_TURNS`（既定 40）, `TRAILCACHE_CONCURRENCY`（既定 2）, `TRAILCACHE_IDLE_MIN`（サーバーが自動終了するまでの分。既定 30）, `TRAILCACHE_CMD_WAIT_SEC`（時間のかかるコマンドの応答を区切る秒数。既定 90、0 で最後まで待つ）, `TRAILCACHE_CRAWL_CONCURRENCY`（既定 3）, `TRAILCACHE_TRIAGE_ACTION_TIMEOUT`（既定 5000 ミリ秒）, `TRAILCACHE_POM=0`（Page Object を使わない）, `HEADED=1`（ブラウザを表示）。

### 注意点

詳しくはスキルに付く `setup.md`（エージェントが参照する）にあります。要点:

- **対象アプリは自分で起動する**。動いていないと CLI は「対象アプリに接続できません」で止まります。本番環境には向けないでください（探索はボタンを押し、データを登録します）。
- **既存の Playwright とは独立**: 生成テストは `npx playwright test -c trailcache/playwright.config.ts` で実行します（CI でも同じ。trailcache 本体は要りません）。プロジェクトの `playwright.config.*` は使いません。
- **Vitest・Jest** は既定で `*.spec.ts` を拾うので、`trailcache/**` を除外してください（Vitest: `exclude: [...configDefaults.exclude, "trailcache/**"]`、Jest: `testPathIgnorePatterns` に `"<rootDir>/trailcache/"`）。
- **TypeScript**: 生成テストは拡張子付きの import（`'../pages/index.ts'`）を使います。プロジェクトの `tsconfig.json` の `exclude` に `trailcache` を足してください。
- **`@playwright/test` が 1.66 未満**だと npm が ERESOLVE で止まります。`--force` などで押し切らず、Playwright を上げてよいか確かめてください。
- **テストユーザーのパスワード**は、決まった書き方なら自動で `env:` の参照に置き換わりますが、文章に埋もれた値は見つけられず、知識と生成テスト（どちらもコミットする）に平文で残ることがあります。確実に隠すには `env:NAME` で渡してください（下の「パスワードをファイルに残さない」）。CI で生成テストを実行するときは、テストが読む環境変数（`process.env.NAME!`）を設定してください。どちらにしてもテスト専用のアカウントを使ってください。
- **データの共有**: 生成テストはテストユーザーとサーバー側のデータを共有するので、既定は1ワーカーで順に実行します。探索は最大5並列で同じアプリを操作します（下の「既知の制約」）。
- **Codex・GitHub Copilot**: 置き場所と書式は 2026-12 時点の公式ドキュメントに基づきますが、実機での動作は未確認です。Codex はカスタムエージェントごとのツール制限を書けないので、文面の指示だけで縛っています。

### 更新・削除

- 更新: 新しい版の `.tgz` を `npm install -D <URL>` で入れ、`npx trailcache init --agent <同じ指定>` をもう一度実行します（スキルとカスタムエージェントが新しくなる。設定・知識・生成テストはそのまま）。
- 削除: `... server stop` → `npm uninstall trailcache` → init が作ったファイル（スキルのフォルダーごと・カスタムエージェント・`.gitignore` の追記）を消す。

## 使い方

以下、`trailcache` は `node node_modules/trailcache/bin/trailcache.mjs` の略です（スキルと `help` にはこの形で出ます。`npx trailcache` でも動きますが、1 回ごとに数秒かかるので何十回も呼ぶ探索には向きません）。
LLM を誰が動かすかで2通りあります。

```
                   ┌─ (A) Claude Code などのエージェント + サブエージェント … API キー不要（既定）
trailcache CLI ────┤
                   └─ (B) Claude API 直結（explore / generate / pipeline） … @anthropic-ai/sdk と API キーが必要
     │
     ▼ HTTP（127.0.0.1 + トークン）
常駐サーバー … ブラウザセッション保持 + ダッシュボード（自動起動・30分無操作で自動終了）
```

### (A) エージェント + サブエージェント（推奨）

エージェントに「`specs/xxx.md` から E2E テストを作って」と頼みます（Claude Code では `/trailcache specs/xxx.md`）。

```
親エージェント（スキル trailcache）
  ├─ trailcache start（LLM なし）: 仕様を簡易パーサで読み、共通操作の計画（plan.json）を作る。読み取れない所があるときだけ親がシナリオを JSON に抽出して渡す
  │     計画 = テストユーザー・共通の前提（どの seed で満たすか／どのシナリオが seed を作るか）・手順の中のログイン・同じ手順で始まるシナリオ・探索の順番
  ├─ trailcache prepare（LLM なし・1コマンド）: 仕分け（triage）→ リプレイ → テストユーザーごとのログインの seed → 画面マップ（crawl）→ 探索の順番
  │     機械で決められない所だけ探索担当に任せる案内が出る（推定でログインできない利用者 LOGIN-<name>・未分類のボタン MAP@<RUN>）。済んだらもう一度 prepare
  ├─ trailcache-explorer × N（prepare / plan が出した順番で、段ごとに並列。残りのシナリオだけ）:
  │     trailcache begin（このシナリオの共通操作・seed・画面マップ・ソースのヒントが付く。リプレイが途中で失敗したシナリオは失敗した操作の手前まで、
  │     先に探索したシナリオと同じ手順で始まるシナリオはその手順まで再生済み）→ use-seed / goto / act / check / batch … → save-seed → trailcache finish
  ├─ trailcache report → 人間レビュー（ダッシュボードで承認・再探索・除外、確認事項に回答）→ trailcache review で読む
  ├─ trailcache auto-gen（LLM なし）: blocked は test.fixme、mismatch（仕様との食い違い）は test.fail、仕分けで broken だったものは patch、ほかは記録から作ったドラフトを実行し、通ればそのまま確定
  ├─ trailcache-generator × N（並列。auto-gen で通らなかったものだけ）: trailcache gen-input（落ちた所だけの短い入力）→ Edit → trailcache test
  └─ trailcache test-all（全テストを1ワーカーで順に実行）→ 前のテストの影響で落ちたものは trailcache-generator で直す（test は前のテストと続けて実行して確かめる）
```

- サブエージェントの使えるツールは、探索担当が Bash のみ、生成担当が Bash / Read / Write / Edit です。
  Claude Code では歯止めとして `maxTurns`（探索担当 80・生成担当 40）を付けています。届くと途中までの結果が親に返り、親が同じ `<SID>@<RUN>` で起動し直します（成功した操作の続きから始まる）。
  Claude Code で Bash の確認を省きたい場合は、ご自身で `.claude/settings.local.json` に
  `{"permissions": {"allow": ["Bash(node node_modules/trailcache/bin/trailcache.mjs:*)"]}}` を追加してください。
- 会話が切れた・途中で止めた run は `/trailcache <run_id>` で続きから進めます（`status` で進み具合を見て、済んだ所を飛ばす。生成の状況は run のフォルダーの `gen-status.json` に残る）。
- 仕様の書き方（LLM なしで読める書式・テストユーザー・データの初期化・シナリオの書き方）は、スキルのフォルダーの `spec-format.md`。スキルが必要なときだけ読みます。
- 親のコンテキストを小さく保つため、シナリオの詳細や探索結果はサーバーから直接サブエージェントに渡り、サブエージェントの返答は1行に制限しています。
- サブエージェントを起動できない環境では、スキルの手順どおり親が1シナリオずつ順に行います。
- 人間も同じコマンドを叩いて再現・デバッグできます（`trailcache help`）。

### (B) Claude API 直結

```bash
npm install -D @anthropic-ai/sdk   # 任意の依存。(B) を使うときだけ
ant auth login                     # または ANTHROPIC_API_KEY を設定
trailcache explore specs/xxx.md            # 探索 → .trailcache/runs/<runId>/report.md（リプレイできるものは LLM なし）
trailcache generate <runId>                # レビュー後に生成・実行（review.json があれば承認済みだけ）
trailcache pipeline specs/xxx.md           # まとめて
HEADED=1 trailcache explore specs/xxx.md --only S3   # 実ブラウザを表示
trailcache explore specs/xxx.md --no-llm   # リプレイだけ（API キー不要）
trailcache explore specs/xxx.md --no-replay  # 全部 LLM で探索し直す
```

> Claude Code の `/login` が期限切れ間近と警告された場合は、先に `/login` を実行してください（そのままだと Claude Code が `ant` のサインインに切り替わり、Console 組織で課金されることがあります）。

パスワードをファイルに残さない: 仕様・テストユーザーの JSON・`seed-login --password` にパスワードの代わりに `env:NAME`（環境変数 NAME への参照）と書くと、
入力する瞬間だけ環境変数の中身を入れます。seed・探索の記録・リプレイには `env:NAME`、生成テストのコードには `process.env.NAME!` として残り、
画面のスナップショット・コマンドの出力・ログに中身が出たら `env:NAME` に置き換えます。秘密の値を入力したセッションのトレースは残さず、
trailcache が実行する生成テストもトレースを取りません。生成テストを自分で実行する（`npx playwright test -c trailcache/playwright.config.ts`）ときも同じ環境変数を設定してください
（`trace` を取る設定だと、失敗したテストのトレースには中身が入ります）。詳しくは `trailcache help` の「秘密の値」。

仕様にパスワードが平文で書かれている場合も、決まった書き方（「メール / パスワード」「パスワード: 値」など）なら `env:TRAILCACHE_PASSWORD_<利用者>` に自動で置き換えます。
値は `.trailcache/secrets.json`（コミットしない）だけに置きます。CI では同じ名前の環境変数を設定してください。文章に埋もれた値は見つけられないことがあるので、
確実に隠すには仕様に `env:NAME` と書きます。`TRAILCACHE_PLAIN_PASSWORDS=1` で、この置き換えをやめられます。

### (C) TypeScript から使う

エージェントを使わず、プログラムから探索・生成を動かせます。テストユーザーや秘密の値はコードから渡します。

```bash
npm install -D @anthropic-ai/sdk   # 任意の依存。Claude API に任せるときだけ（llm: false なら不要）
```

```ts
import { Trailcache } from "trailcache";

const tc = await Trailcache.create({
  baseURL: "http://localhost:3000",
  secrets: { SATO_PASSWORD: await vault.get("sato") }, // env:SATO_PASSWORD で参照する（ファイルに残らない）
  log: console.log,                                     // 進み具合（省略すると表示しない）
});
try {
  const result = await tc.run({
    spec: "specs/orders.md",                            // または scenarios: [...] と context
    users: [{ name: "sato", user: "sato@example.com", password: "env:SATO_PASSWORD", labels: ["佐藤"] }],
  });
  for (const s of result.scenarios) console.log(s.id, s.explore, s.generate, s.testFile);
} finally {
  await tc.close();
}
```

- `run()` は `start` → `prepare` → `explore` → `generate` を続けて行います。それぞれ個別にも呼べ、戻り値は run の状態（`RunSnapshot`）です。
  `status(runId)` で今の状態、`command(name, args)` で CLI と同じコマンドを実行できます（例: `command("review", { run_id, scenario_id: "S1", decision: "approve" })`）。
- CLI と同じサービスを同じプロセスで動かします（常駐サーバー・サブエージェントは使いません）。機械で済まない所
  （推定でログインできない利用者・未分類のボタン・リプレイで通らないシナリオの探索・ドラフトで通らないテストの生成）は、
  サブエージェントと同じ手順書（`templates/explorer.md`・`generator.md`）で Claude API に任せます（認証は `ant auth login` か `ANTHROPIC_API_KEY`。`anthropic` オプションでクライアントを渡せます）。
  `llm: false` を渡すと任せずに止まり、残った仕事は `agentTasks` に出ます（`runAgent(ref, role)` で 1 つずつ動かせます）。
- テストユーザーのパスワードにそのままの文字列を渡すと、環境変数 `TRAILCACHE_PASSWORD_<NAME>` に入れて `env:` の参照に置き換えます（ファイルに残りません。`passwords: "literal"` でそのまま使う）。
  生成テストを自分で実行するときは、同じ環境変数を設定してください。コードから渡したテストユーザーは仕様に書かれていなくても使います。
- 設定（`baseURL`・`knowledgeDir`・`outDir`・`runsDir`・`allowedOrigins`・`loginPath`・`otp`・`bridge` など）は環境変数・設定ファイルの代わりにオプションで渡します。
  1 プロセスで同時に作れるのは 1 つです（内部の設定と環境変数を書き換えるため）。

### CLI の主なコマンド

```bash
trailcache help                     # 全コマンド
trailcache start specs/xxx.md       # LLM なしで仕様を読み、共通操作の計画を作る
trailcache start --scenarios x.json # 仕様ファイルなしで、シナリオ（と共通情報 context）を JSON で渡す
trailcache plan <RUN>               # 共通操作の計画と探索の順番（--users - でテストユーザーを JSON で渡して作り直す）
trailcache prepare <RUN>            # LLM なし: 仕分け → リプレイ → ログインの seed → 画面マップ → 探索の順番（途中で止まったらもう一度実行）
                                    # 時間のかかるコマンド（prepare / auto-gen / triage / replay / crawl / test-all）は 90 秒で「RUNNING: …」を返す。
                                    # 同じコマンドをもう一度実行すると続きを待つ（--wait 0 で最後まで待つ）
trailcache begin S3@<RUN>
trailcache act S3@<RUN> click role=button name=カートに追加 --within "role=article name=ワイヤレスイヤホン" --step 1 --intent "イヤホンを追加"
trailcache check S3@<RUN> has_text testid=cart-count --value 3 --step 2 --expected 1 --intent "件数を確認"
trailcache save-seed S3@<RUN> login --covers ログイン済み --intent "ログイン状態を保存"
trailcache use-seed S4@<RUN> login                        # --intent は省略できる（操作の内容から自動で付く）
trailcache use-seed R05@<RUN> suzuki --step 3             # 手順の途中の「鈴木でログインし…」を seed の再生で済ませる（テストには await seeds['suzuki'](page)。出ていたログイン画面にそのまま入力したときは (page, { here: true })）
trailcache finish S4@<RUN> feasible --summary "…"         # 手順・期待結果ごとの結果は記録から埋まる。ok でないものだけ --step-result "2:blocked:理由"
trailcache finish S3@<RUN> mismatch --summary "…" --expected-result "2:mismatch:仕様は ¥15,000、画面は ¥15,360"   # 仕様とアプリの食い違い（下の「仕様とアプリの食い違い」）
trailcache act S6@<RUN> click role=button name=削除 --dialog accept --step 2 --intent "削除して OK を選ぶ"
trailcache check S6@<RUN> dialog_message --value 削除しますか --step 2 --expected 1 --intent "確認ダイアログの文言"
trailcache act S9@<RUN> click role=button name=メッセージを追加 --prompt お誕生日おめでとう --step 4 --intent "prompt に入力"
trailcache act S9@<RUN> check label=18-20時 --frame "title=配送日時の指定 exact" --step 3 --intent "iframe の中のラジオ"
trailcache nav S3@<RUN> back --step 3                     # ブラウザの「戻る」。forward（進む）/ reload（再読み込み）。テストには page.goBack() と着いた画面の URL の確認が残る
trailcache act S3@<RUN> dblclick text=受入数 --step 2      # ダブルクリック
trailcache act S3@<RUN> press --value Escape --step 2     # locator なしの press: フォーカスのある所にキーを送る（モーダルを閉じる、ショートカット）
trailcache tab S7@<RUN> page --intent "元のタブに戻る"      # 新しいタブ・ウィンドウは自動で切り替わる。tab で一覧・切り替え・--close
trailcache triage <RUN>             # LLM なし: 既存のテストを実行して仕分ける（kept / fixme / mismatch / broken / changed / new）
trailcache replay <RUN>             # LLM なし: 過去に成功したシナリオを再生（仕分けで kept / fixme / mismatch のものは飛ばす）
trailcache patch S3@<RUN>           # LLM なし: 探索し直して変わった操作だけを既存のテストに当てて実行
trailcache auto-gen <RUN>           # LLM なし: fixme / test.fail / patch / ドラフトの実行をまとめて行い、通らなかったものだけ生成担当に回す
trailcache seed-login sato --user sato@example.com --password pw --covers "佐藤でログイン済み" --run <RUN>   # まず LLM なし。できなければ LOGIN-sato を探索担当に
trailcache crawl --run <RUN> --seed sato,suzuki # LLM なし: 利用者ごとに画面マップを作る（--run: ダッシュボードで進み具合を見る）
trailcache map                      # 画面遷移図（Mermaid）。--focus /cart / --all / --nav、map S3@<RUN> でシナリオの順路
trailcache review <RUN>             # レビュー結果（承認・回答）
trailcache pom                      # Page Object を作り直す（決めたメンバー名は変えない）
trailcache pom --rename             # 今の命名規則で名前を付け直し、生成テストの参照も書き換える
trailcache server start|stop|status
```

## 公式 Playwright MCP との違い（トークン効率・精度のための工夫）

| 課題 | この MVP での対処 | 実装 |
|---|---|---|
| 毎操作で全ページのスナップショットが返る | `act` は **操作前後の差分（+/-行）だけ** を返す。`batch` の途中ステップはコードとURLだけ（最後に画面を変えた操作と、失敗した所は全文）。全体が必要なら `snapshot` を `scope` 付きで | `src/browser-tools.ts` |
| ref（e123）が一時的で再利用できない | 要素は **構造化ロケーター**（role+name / label / testid / within）で指定。同じ指定から Locator とコード文字列を決定的に生成 | `src/locator.ts` |
| 同名要素の取り違え | `act` は **一致が1件のときだけ実行**。複数なら候補を返して `within` で絞らせる | `act()` |
| 探索結果をテストに変換する段階で再探索 | 成功した操作・検証を **ハーネスが Playwright コードとして記録**。Generator はブラウザを触らない | `RecordedStep` |
| ツール定義が毎回コンテキストに入る | CLI なのでツールスキーマ不要。コマンド一覧は `begin` / `gen-input` の出力に必要な節だけ載る | `src/cli-reference.md` |
| 長いコンテキストで精度劣化 | シナリオごとに独立した会話。修正ループは会話を継続せず、必要な情報だけで新しいリクエストを作る | `explorer.ts`, `generator.ts` |
| 毎ターン同じ接頭辞を再送 | プロンプトキャッシュ（自動）。ダッシュボードにキャッシュ率を表示 | `cache_control` |
| スクショが画像トークンになる | スクショは **人間向けにだけ保存**（LLM には送らない） | `shot()` |
| 対象外サイトへ出ていく | 対象アプリと `TRAILCACHE_ALLOWED_ORIGINS` 以外のオリジンへの通信はブロック | `context.route` |
| 新しいタブ・ウィンドウ | 開いたページを開いた順に `page1`, `page2` … と名付けて **自動で切り替え**、閉じたら開いた元に戻る。記録するコードは `waitForEvent('popup')` / `waitForEvent('close')` を含む | `endOp()`, `composeCode()` |
| 利用者が開く新しいタブ・タブを閉じて開き直す | `tab --new` で同じブラウザに空白のタブを開き（cookie・localStorage は共有、sessionStorage は共有しない）、`goto` で画面を開く。`context().newPage()` のコードを記録する。最後に開いているページは閉じさせない（閉じると操作するページが無くなる）。「タブを閉じて開き直す」は `tab --new` → 元のタブを `tab page --close` → `goto` の順 | `newTab()`, `tab()` |
| 時間の経過を待つ手順 | `wait <秒>`（ログインの有効期限・放置など、仕様が時間の経過を求める手順だけ）。`waitForTimeout` のコードを記録し、ドラフトはその分 `test.setTimeout` で制限時間を延ばす。1 回 90 秒まで（CLI が打ち切られない長さ）。続けた wait は記録を 1 つにまとめる | `wait()`, `draftTest()` |
| ダイアログ（alert / confirm / prompt） | 出す操作に応答（`--dialog` / `--prompt`）を指定させ、**操作の前に `page.once('dialog', …)` を置いたコード** を記録。未指定は dismiss（Playwright の既定と同じ）で、結果に文言とやり直し方を返す。文言は `check dialog_message` で検証（コードは文言を変数に取っておく形に書き換わる） | `onDialog()`, `checkDialog()` |
| ファイルの添付・ダウンロード | `act upload`（`--value` にプロジェクト直下からの相対パス）はファイル入力なら `setInputFiles`、ボタンならファイル選択ダイアログを待って渡すコードを記録。ダウンロードは操作中に始まったものを **自動で捕まえて保存**（`download1`, `download2` …）し、操作の前に `waitForEvent('download')` を置いたコードを記録。ファイル名・中身は `check download_name` / `download_contains` で検証（「含まれない」は `--not`） | `act()`, `endOp()`, `composeCode()` |
| ドラッグ＆ドロップ | `act drag <つかむ要素> --to "<ドロップ先>"`。ドロップ先も一致が1件のときだけ実行し、`dragTo()` のコードを記録 | `act()` |
| iframe | ariaSnapshot は iframe の中を含まないので、**iframe ごとの中身と `--frame` の指定方法をスナップショットに付ける**。ロケーターの `frame` から `contentFrame()` のコードを決定的に作る。ブロックしたオリジンの iframe は理由を返す | `frameSections()`, `src/locator.ts` |
| ブラウザの戻る・進む・再読み込み | `nav back\|forward\|reload`。`goBack()` / `goForward()` / `reload()` のコードを記録する。戻る・進むは着いた画面の URL の確認（`toHaveURL`）も記録し、リプレイでも同じ画面に着いたかを確かめる。移る先が無い「戻る」（最初に開いた画面・履歴なし）と、`undo` で記録から外した操作で開いた画面に着く「戻る」（テストはその画面を通らない）は実行も記録もしない | `nav()` |
| frameset（旧式の `<frame>`） | body が無い画面として扱い、frame ごとの中身と `--frame "css=frame[name=…]"` の指定方法をスナップショットに付ける | `ariaPage()`, `frameSections()` |
| アクセシビリティツリーに出ないモーダル | 見えているのに `aria-hidden="true"` の部品と、`role=dialog` の無い前面の部品（div だけのモーダル）をページの中で探し、スナップショットの先頭に付ける。操作の後の差分にも出る | `scanLayers()`, `layerNotes()` |
| 表示されていない操作（行にカーソルを合わせると出るボタン） | 0 件のときと probe の候補に、`display: none` の要素の文言と入っている行、行を 1 つに決める語での `act hover` の書き方を返す。クローラーが見つけた「合わせると出る」要素は、画面マップにその案内と一緒に載る（画面マップは、シナリオに関係の深い要素から載せる） | `candidates()`, `nearMisses()` |
| 要素の無い部品（canvas のマップ） | `act seek <部品> --value <探す文字>`: 矢印キーで動かし、位置を伝える文言（aria-live など）が探す文字になるまで進める（右端まで → 下 → 左端まで…）。文言が変わったキーだけを記録し、テストは同じ順に押す | `seekByKeys()` |
| 応答の遅いアプリ | 一覧（listbox）に打つ前に選択肢が出るのを待つ（テストにも残す）。操作から遅れて出たお知らせ（非同期の処理）は、出るまでにかかった時間から検証の待ち時間を延ばして記録する | `act()`, `check()` |
| 保存した値の確かめ | 入力してから保存した（書き込みを送った）後の `check has_value` は、同じ URL を別のページで開き直しても同じ値かを確かめ、テストにもその確かめ方を残す（画面の入力欄に古い値が残るだけの不具合を見逃さない）。違えば注意を返す | `savedValue()` |
| 「はい」「OK」が 0 件 | 表記の違い（全角の「ＯＫ」、字間に空白のある「は い」）で当たらない要素と、role では当たらないが文言では当たる要素（div だけのボタン）を、指定の書き方と一緒に返す。自動では置き換えない | `nearMisses()` |

## 知識の蓄積（run をまたいで探索を減らす）

| 仕組み | 何をするか | 置き場所 | LLM |
|---|---|---|---|
| **seed**（前提条件の共有） | 探索担当が前提（ログイン済み など）を満たした時点で `save-seed`。後続のシナリオは `use-seed` で seed の検証済み操作を LLM なしで再生して始める（前提の探索をしない）。seed の上に seed を積める（cart = login + カート投入）。`save-seed` は保存の前に、seed の関数をテストと同じく Playwright で 2 回続けて実行して確かめ（一時的なテスト `trailcache/tests/_seed-check/`。終わると消える）、前提を満たせなければ保存しない（操作の後の待ちが足りない操作、今のブラウザの状態に頼った操作、実行のたびにデータが変わる操作を seed にしない。同じ利用者を同時に 1 つの処理だけが使う設定の利用者は確かめない）。生成テストは最初に `await seeds['<name>'](page)` を呼ぶ。ログイン状態（storageState）は使い回さず、探索・テストのたびにログインし直すので、あるテストのログアウトがほかのテスト・並列の探索を巻き添えにしない | 定義 `trailcache/knowledge/seeds/*.json`、関数 `trailcache/tests/seeds/index.ts` | 不要 |
| **ソースのヒント** | 対象アプリのソースからルート・`data-testid`・label・ボタン・見出し・新しいタブで開くリンク / `window.open`・ダイアログの文言・iframe・外部 URL を正規表現で抽出し、`begin` に載せる（例: 外部決済 URL があることや、クーポン欄が無いことが事前に分かる） | `.trailcache/runs/<run>/source.md` | 不要 |
| **画面マップ** | 成功した操作・検証のロケーター（✓）と画面遷移（出所が探索かクロールか・通ったシナリオ・共通ナビかどうか）を画面ごとに蓄積。`begin` にはシナリオに関連する画面から上限付きで載せる。`crawl` で見つけただけの要素（・）も追加できる | `trailcache/knowledge/screen-map.json` | 不要 |
| **ボタンの判断** | 画面ごとのボタンを押してよいか（safe / side_effect / needs_input / unknown）。機械の規則・crawl が書き込みを止めて押した結果・探索担当の分類（同じ名前のボタンはほかの画面に流用） | `trailcache/knowledge/buttons.json` | 分類だけ（`MAP@<RUN>`） |
| **Page Object** | 画面マップの検証済みロケーターから画面ごとのクラスを生成し、ドラフトのロケーターを置き換える。一覧の中の要素は親の名前を引数に取るメソッドになる（`productsPage.カートに追加Button('ワイヤレスイヤホン')`）。メンバー名は一度決めたら変えない（`pom --rename` で付け直し） | `trailcache/tests/pages/*.page.ts` | 不要 |
| **リプレイ** | 実現可能と判定されたシナリオのツール呼び出しを、シナリオ内容のハッシュで保存。次の run では再生し、全部通れば探索済み（失敗したら LLM 探索へ） | `trailcache/knowledge/replays/*.json` | 不要 |
| **共通操作の計画** | run の開始時に全シナリオを見比べ、共通する操作を先に決める（LLM なし）: 仕様の共通情報のテストユーザー → ログインの seed、複数シナリオに共通する前提 → seed（無ければ作る役のシナリオを 1 つ決める）、手順の中の「〜でログイン」→ `use-seed --step N`、同じ手順で始まるシナリオ → 先に探索した方の検証済みの操作を `begin` で再生。これらの依存から探索の順番（段）も決める | `.trailcache/runs/<run>/plan.json` | 不要 |
| **テストの台帳** | 生成したテストがどの内容のシナリオから作られたか（内容のハッシュ）。次の run の仕分け（`triage`）で「仕様は前回と同じか」を判定する | `trailcache/knowledge/tests.json` | 不要 |

`trailcache/knowledge/` はリポジトリに含めてチームで共有してよい。

## アプリが変わった後の追従（落ちたテストだけ、変わった所だけ直す）

同じ仕様でもう一度 `/trailcache specs/xxx.md` を実行すると、まず既存のテストを実行して仕分けます（`trailcache triage`。LLM なし）。

| 仕分け | 条件 | その後 |
|---|---|---|
| kept | 仕様が前回と同じで、テストが通る | 何もしない（探索・レビュー・生成とも不要。replay も飛ばす） |
| fixme | 仕様が前回と同じで、前回 blocked の `test.fixme` のまま | 何もしない（実現できるようになったはずなら `begin` で探索し直す） |
| mismatch | 仕様が前回と同じで、前回の食い違いが今もある（`test.fail` のテストが予想どおり失敗する） | 何もしない。アプリが仕様どおりになるとテストが「予想外に通った」と落ちて broken に、仕様を直すと changed になる |
| broken | 仕様が前回と同じで、テストが落ちる | リプレイ → 失敗した操作だけ探索担当が直す（部分修復）→ `trailcache patch` |
| changed / new | 仕様が前回と違う / テストが無い | 通常どおり探索・生成 |

- 「仕様が前回と同じ」は、テストの台帳（`trailcache/knowledge/tests.json`）のハッシュで判定する。台帳に無いテストは、同じ内容のシナリオのリプレイ用キャッシュがあれば同じとみなす。
- `patch` は、探索し直す前の操作（リプレイ用キャッシュに残したコード。`.trailcache/runs/<RUN>/previous/<SID>.json` に退避）と新しい操作の差分を取り、
  既存のテストの中の該当する行だけを書き換えて実行する（LLM なし）。生成担当が足した test.step の区切り・データの初期化・変数はそのまま残る。
  同じ行が何度も出てくるテスト（「次へ」を 4 回押すウィザードなど）でも、変わった操作の行だけを置き換える。何度実行しても同じ結果になる。
- 差分を当てられない（変更前の行を生成担当が書き換えていた）・当てても落ちる・seed が変わった場合は、テストを書き換えずに生成担当へ回す。
  そのときの `gen-input` は差分だけの短い入力になり、生成担当は既存のテストを Edit で直す（`--full` で従来の全文）。
- 仕分けで broken になり、探索し直した結果が feasible のシナリオは、レビューを待たずに `patch` へ進む（仕様もテストの検証も変えないため。変わった操作は patch の出力に出る）。
- **置き換え表（`trailcache/knowledge/substitutions.json`）**: 探索担当が直した結果のうち、対象の要素だけが変わった操作（ボタンの文言の変更など）を記録する。
  ほかのシナリオのリプレイで同じ要素が見つからないとき、機械がこの対応を当てて続行する（LLM なし。最後まで通れば採用し、出力と report.md に出す）。
  リプレイが失敗したシナリオが複数あるときは、まず 1 件だけ探索担当に直させてから `replay` をもう一度実行する（スキルの手順）。
- **推定による置き換え（既定では無効。`TRAILCACHE_HEAL_GUESS=1`）**: 置き換え表に無いとき、同じロールで run の開始時点の画面マップに無かった要素が 1 つだけなら試す。
  評価では、画面の作り替えで増えた無関係な要素を選ぶ誤りが出たので、既定では使わない。
- API 直結モード（`explore` / `generate`）は台帳への記録だけ対応。仕分けと patch は CLI（サブエージェント）モードで使う。

## LLM と CLI の役割分担

LLM が本当に必要なのは「仕様の自然文 → 具体的な操作」の判断だけで、それ以外は決定的に処理できます。LLM に任せるのは機械の手が止まった所だけにしています。

| 工程 | CLI（LLM なし） | LLM に残るもの |
|---|---|---|
| 仕様 → シナリオ | `start` が簡易パーサで読む | 読み取れない書式の仕様だけ、親が JSON に抽出 |
| 共通操作・探索の順番 | `start` / `plan`（文言の一致で決める） | 仕様からテストユーザーを読み取れないときだけ `plan --users -` |
| 探索の前の準備 | `prepare`（仕分け・リプレイ・ログインの seed・画面マップ） | 推定でログインできない利用者、押してよいか決められないボタンの分類 |
| 探索 | seed・手順の先頭の再生、操作の意図（intent）の自動付与、finish の手順・期待結果ごとの結果（記録から埋め、記録が無ければ feasible を断る） | 残りの手順の操作と検証、実現可能性の判断・要約・確認事項 |
| 生成 | `auto-gen`（test.step でまとめ、データの初期化を beforeEach に入れたドラフトを実行。通れば確定） | ドラフトが落ちたシナリオの修正だけ |
| アプリ変更後の追従 | `triage` / `replay`（置き換え表）/ `patch` | 失敗した操作の修復だけ |

## LLM を使わない探索

- **リプレイ**（`trailcache replay <RUN>` / `explore --no-llm`）: 一度成功したシナリオの再確認（回帰チェック・アプリ更新後の確認）は LLM 不要。リプレイが失敗した＝画面が変わったシナリオだけを LLM に回す。
  途中で失敗した場合は、成功した前半（記録とブラウザの状態）をそのまま引き継ぎ、**失敗した操作の修復だけ** を LLM / サブエージェントに任せる（部分修復）。
  探索担当は失敗した操作の代わりを見つけて実行したら `resume-replay` を呼び、前回の残りの操作は再び LLM なしで再生される。
  そこでまた失敗すれば同じことを繰り返す（代わりの操作で残りの一部も済んだ場合は skip で飛ばす）。
  引き継ぎ時の begin（API 直結では最初のメッセージ）は修復に要るものだけに絞る: 短いルール・使うコマンド・シナリオ・失敗した操作・前回の残り・今の画面。
  通常の探索ルール・seed 一覧・画面マップ・ソースのヒントは省く（例: 約 12,000 → 4,500 文字）
  引き継ぎには失敗した操作とエラー、前回その後に行った操作（resume-replay で再生される）、前回の結果、今の画面が付く。引き継いだ探索が実現可能で終われば、キャッシュは新しい操作列に更新される
- **途中の記録からの再開**: 探索担当が成功させた操作は、操作のたびに `trailcache/knowledge/drafts/`（コミットしない）に残る。探索が失敗・中断・`blocked` で終わっても、次の `begin` はそこまでを LLM なしで再生して続きから始める
  （run を作り直しても、内容が同じシナリオなら使う）。実現可能で終われば消え、リプレイのキャッシュが引き継ぐ。最初からやり直すときは `begin --no-replay`。
- **途中の操作の編集**（`trailcache edit <SID>@<RUN> replace N[-M] | insert N | delete N[-M]`。番号は `trailcache steps`）: 新しいブラウザで対象の手前までを LLM なしで再生して止まる。
  変える操作だけを実行したら `resume-replay` で残りを再生する（`delete` は残りの再生まで行う）。`finish` 済みのシナリオも編集でき、直したらもう一度 `finish` する。
  再生は操作を実際にやり直すので、次の初期化ができないときは、データを登録する操作がアプリに重ねて登録される（リプレイと同じ）。
- **再生の前のデータの初期化**（`src/app-reset.ts`）: 仕様の共通情報に初期化の方法（「`POST http://…/__test/reset` で全データが初期状態に戻る」など）があれば、`begin`・`replay`（シナリオごと）・`edit` と API 直結の探索の前に呼ぶ。
  初期化は全データに効くので、同じサーバープロセスの中でほかの探索・クロール・テストの実行がアプリを使っている間は行わず、その旨を結果に出す（途中で放置された探索も使用中に数える。`<SID>@<RUN>` で表示するので、要らなければ `finish` するか `server stop`）。
  ただし、前の初期化の後にそのシナリオ自身がアプリを使っていたとき（再探索・`edit`・途中からの再開）は、自分が前回変えたデータが必ず残っているので見送らない。ほかの処理が終わるのを `TRAILCACHE_RESET_WAIT_SEC`（既定 180 秒）まで待ってから初期化し、待つ間はほかの処理を新しく始めさせない。過ぎても終わらなければ見送り、その旨を結果に出す。
  対象アプリと `TRAILCACHE_ALLOWED_ORIGINS` 以外のオリジンの URL は呼ばない。失敗しても探索は始め、失敗したことを伝える。初期化の方法が無いアプリでは何もしない。
- **ログインの seed**（`trailcache seed-login`）: ログイン画面の利用者名・パスワード欄とログインボタンを名前から推定して操作し、ログイン済みの seed を作る。
  ログイン画面の URL は決め打ちしない: 未ログインでアプリの入口（baseURL のパス。`http://host/app/` なら `/app/`）を開いて飛ばされた先（`/login`、`/auth/…/login.jsp;jsessionid=…`、別ドメインの IdP など）をログイン画面とし、
  入口がログイン不要のトップ画面ならそこの「ログイン」リンクを押し、どちらでもなければ入口と同じフォルダーの `login` を開く。利用者名 → 次へ → パスワード の二段階にも対応する。
  パスワードの後に確認コードの画面（二段階認証）が出たら、`TRAILCACHE_OTP` の取得元から新しいコードを取って入れる（入力欄 1 つ・桁ごとの欄のどちらにも入れる）。seed には「押す前の受信箱を覚える」「届いたコードを入れて送る」の 2 つの操作として残り、
  再生・生成テストのたびに新しいコードを取る（trailcache/tests/seeds/index.ts にコードを取る関数 `otp` も書き出す）。取得元が無ければ失敗し、設定を案内する。
  確認コードを入れること自体がシナリオの手順のとき（「二段階認証でログインする」など）は、探索担当も同じ操作（`otp mark` / `otp fill`）で入れる。受信箱を開いて読む操作はテストに残らず、生成テストは `otp` を import して使う。
  seed は入口を開くところから記録し（毎回変わる `state`・`jsessionid` を含む URL を直接開かない）、ログイン画面に移るのを待つ操作も入れる。
  ただし手順の途中の `use-seed` で、未ログインで開いた画面からログイン画面に移されていたときは、入口を開き直さずにそのログイン画面へ入力し、ログイン後にどの画面へ移るかはアプリに任せる
  （`/login?next=…` のような戻り先が消えて「ログイン後に元の画面へ戻る」シナリオを誤って実現不可にしないため）。テストには `seeds['<name>'](page, { here: true })` と記録される。
  別ドメイン・別ウィンドウのログイン、ほかの seed の上に積んだ seed、利用者の切り替えでログアウトする設定のときは、これまでどおり入口から始める。
  見つけたログイン画面の場所は画面マップ（`authGate`）に覚え、crawl が「ログインが要る画面」「ログインが失われた」を判断するのに使う。推定できなければ、`--run` を付けたときはその run にログインの仕事（`LOGIN-<name>`）を用意し、探索担当（LLM）がログインして save-seed する。finish でサーバーが確かめ、ログインできなければ seed を残さない（LLM が判断し、機械が確かめる）。
  作ったログインの seed は、推定・ログインの仕事・`prepare` の既存の seed のどれも、seed の関数（`trailcache/tests/seeds/index.ts`）を生成テストと同じく Playwright で 2 回続けて実行して確かめる（道具での再生は操作ごとに読み込みを待つので、テストのコードに足りない待ちを見逃す）
- **クローラー**（`trailcache crawl`）: リンクをたどって画面と要素を集める。ボタンは、押している間だけ書き込みの要求（GET・HEAD・OPTIONS 以外。GraphQL の query は除く）を止めて押す。データが変わりそうな名前（削除・保存・ログアウトなど）は機械の規則で押さない。それ以外は押した結果で決める。書き込みを送ろうとした・確認ダイアログ（confirm / prompt）が出たら side_effect、送らなければ safe とし、`trailcache/knowledge/buttons.json` に覚える。止めた要求は送られないので、判断を誤ってもデータは変わらない。押せずに判断が残ったものだけ探索担当が `MAP@<RUN>` で分類する。押した結果の画面遷移・新しいタブ・出てきた要素とリンクを足す。押して出たボタン（メニューの項目・タブの中のボタン）は、開くボタンを先に押してから 1 段だけ押す。role の無い押せる要素（`cursor: pointer` の div のタブなど）も、文字で 1 つに決まれば要素にして押す。共通ナビのボタンは 1 回の crawl で 1 回だけ押す。
  画面を読む前に、入力欄の無い前面のお知らせ（`role=dialog`）を「閉じる」「OK」などで閉じる。行の多い一覧（画面全体で 300 行超）は一覧ごとに先頭 30 行だけを読む。それでも 5 秒で読めなければ本文（`main`）だけを読む。
  行（表・リスト）にカーソルを合わせて初めて出るボタン・リンク（`display: none` の「調整」「移動」など）は、一覧ごとに 1 行だけ合わせて見つけ、「行に合わせてから押す」要素として記録する（画面マップにも合わせる操作の案内を付ける）。
  リンクは本文のものを共通ナビのものより先にたどる。中身（本文の見出しと要素の並び）がほかの画面と同じ画面（「準備中」の並びなど）は `--max` に数えず、ボタンも押さない（たどる画面は `--max` の 3 倍まで）。
  機械で読めなかった所（一部だけ読んだ・読めない画面、canvas だけの画面、本文に操作できる要素が無い画面）は、画面マップの `gaps` に「穴」として残し、`begin` の画面マップに「機械で読めない所」と載せる。実現可能性の判断はしない。seed を複数指定すると利用者ごとにたどり、ほかの利用者が見つけた画面を各利用者で開き直して、開けるか（開ける・制限あり・開けない・存在しない・別の画面に移る）を画面マップに記録する（`--no-access` で省略）。判断は HTTP ステータス・画面の見出しとお知らせ（`role=alert`）・画面を開く間の API の 401/403 から（LLM なし）。画面は業務ごとに分類する（URL の区切りごと。どの画面にも共通する先頭は飛ばす。名前はその画面へのリンク・見出しから。リンクで見つけただけの画面も分類する。`trailcache/knowledge/areas.json` で決められる）。ID らしい区切り（`12`、`EX-1016`、`SO-2612-00042`）は `:id` にまとめる。テナント・荷主のように下に同じ画面が並ぶ区切り（`/t/acme/items` と `/t/kitahama/items`）は `:scope`、一覧の中身から開く読める名前の詳細画面（`/items/ballpoint-pen-05-black` が同じ画面に 5 件以上）は `:slug` にまとめ、`trailcache/knowledge/screen-map.json` の `params` に覚える（メニューから開く画面・`new` `edit` などは置き換えない）
- **人間が CLI で操作**: `trailcache begin / act / check / finish` を人間が叩いても同じ中間表現・テストができる
- 新しいシナリオの初回探索は LLM（またはサブエージェント）が必要。ただし seed・画面マップ・ソースのヒントで探索量は減る

## 中間表現（Explorer → Generator）

`.trailcache/runs/<runId>/exploration/<ID>.json`:

```jsonc
{
  "scenario": { "id": "S3", "title": "...", "steps": ["..."], "expected": ["..."] },
  "feasibility": "feasible",            // feasible | feasible_with_assumptions | blocked | ambiguous | mismatch
                                        // mismatch のときは "mismatches": [{ "target": "expected", "index": 2, "note": "仕様は…、画面は…", "code": "失敗した仕様どおりの検証", "actual": "…" }] が付く
  "summary": "カート件数3、合計 ¥15,360 を確認。",
  "stepResults":     [{ "specStep": 1, "status": "ok", "note": "" }],
  "expectedResults": [{ "index": 1, "status": "ok", "note": "" }],
  "assumptions": [], "openQuestions": [],
  "seed": "login",                      // 前提を満たした seed（あれば）。生成テストは最初に seeds['login'](page)
  "mode": "agent",                      // llm | agent | replay
  "replayed": 7,                        // リプレイが途中で失敗し引き継いだ場合だけ: steps のうちリプレイで記録した件数（残りが LLM / エージェント）
  "steps": [                            // 実際に成功した操作・検証のみ（実行順）
                                        // 新しいタブ・ダイアログを伴う操作の code は複数行。page（操作したページ。page1 など）・opens（開いたページ）・dialogs（文言と応答）も付く
    { "specStep": 1, "kind": "action", "intent": "ワイヤレスイヤホンのカードで追加", "from": "/products", "url": "/products",
      "code": "await page.getByRole('article', { name: 'ワイヤレスイヤホン' }).getByRole('button', { name: 'カートに追加' }).click();",
      "call": { "name": "act", "input": { "action": "click", "target": { "by": "role", "value": "button", "name": "カートに追加", "within": { "...": "..." } } } } },
    { "specStep": 2, "expectedIndex": 1, "kind": "assert",
      "code": "await expect(page.getByTestId('cart-count')).toHaveText('3');" }
  ],
  "stats": { "turns": 12, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "failedAttempts": 1, "durationMs": 0 },
  "evidence": { "trace": "traces/S3.zip", "screenshotsDir": "shots/S3" }
}
```

Generator にはこのうち `scenario / feasibility / stepResults / expectedResults / assumptions / steps[].code` だけを渡します。
`call`（元のツール呼び出し）はリプレイに、`from`（操作前の画面）は画面マップと Page Object に使います。
`blocked` のシナリオは LLM を使わず `test.fixme` として残します。

### 仕様とアプリの食い違い（mismatch）

入力の仕様が正しいとは限りません。仕様の誤りも、アプリの不具合もあります。探索担当が「通るまで試す」ことにはまらないように、食い違いは正式な結果として扱います。

- **判定 `mismatch`**: 操作はできたが、アプリの挙動・表示が仕様の手順・期待結果と違う。探索担当は、画面に合わせた検証に変えずに
  `finish … mismatch --expected-result "K:mismatch:仕様は「…」、画面は「…」"` で終える。期待結果の mismatch には、仕様どおりの `check --expected K` が失敗した記録が要る（申告だけでは受け付けない）。
- **試行錯誤の上限（機械で止める）**: 同じ手順・期待結果で失敗（検証の失敗・要素が無い・タイムアウト）が続けて 3 回になると、コマンドの結果に「食い違いとして記録して先へ進む」案内が付く。
  6 回で、その手順の操作・その期待結果の check は実行されなくなる（`TRAILCACHE_STALL_LIMIT` で 3 を変えられる。止めるのはその 2 倍）。成功すると回数は消える。リプレイ中の失敗は数えない。
- **レビュー**: 食い違いは「仕様との食い違い: … 仕様の誤りか、アプリの不具合か」という確認事項として出る。アプリの不具合なら承認、仕様の誤りなら仕様を直して作り直す。
- **テスト**: 承認すると、仕様どおりの検証（今は失敗する）を `expect.soft` で残した `test.fail` のテストになる。アプリが仕様どおりになると「予想外に通った」と落ちるので気づける。
  残せる検証が無い食い違い（手順が仕様どおりに実行できない、など）は `test.fixme` になる。`test.fail` のテストは、ほかの理由で落ちても「予想どおりの失敗」になるので、生成のときに、食い違いの検証を除いたテストが通ることを先に確かめる（通らなければ「MISMATCH 未確認」とし、探索し直す）。
  生成の後に画面が変わってほかの所で落ちるようになった場合は、気づけない。

## 可視化

- **ダッシュボード**（常駐サーバーが提供。`trailcache server start` → http://127.0.0.1:4300）: シナリオごとに状態・「いま何をしようとしているか」（intent）・思考の要約・
  操作対象を赤枠で示したスクショ・操作タイムライン（LLM が見たツール結果も展開可）・トークン/キャッシュ率・探索結果・生成結果。
  タイムラインの行をクリックすると、その時点のスクショに切り替わります。過去の実行も選んで再生できます。
  失敗した操作は、その後のやり直しで通れば「やり直して成功」、探索中でまだ決まっていなければ「未解決」、通らないまま終わったものだけ「失敗」（赤）と出します。
- **画面遷移（ダッシュボードの「画面遷移」タブ）**: クローラー（LLM なし）と探索担当（LLM）が画面マップを作っていく様子を、遷移図で見る。
  - 画面はサムネイル・見出し・URL のカードで描き、業務ごとの区画にまとめる。点線の矢印はクローラーが見つけただけの遷移、青の矢印はこの実行の探索で通った遷移
  - カードの印は開ける利用者の数（`4/6` など）。「誰として」で利用者を選ぶと、その人の結果（開ける・制限あり・開けない…）を出し、開けない画面は薄くなる。画面をクリックすると右に利用者ごとの結果と理由が出る
  - 担当ごとの色（S1・S2… / クロール:<seed>）で、今いる画面（枠と名札）と通った道筋を描く。探索担当の道筋は操作のたびに伸び、画面マップへの反映（緑の矢印）は探索の終了時
  - スライダー・右の変化の一覧で時点を戻せる（▶ 再生で最初から再生）。画面の配置は最後の時点の全体で決めるので、時点を戻しても画面は動かない
  - 共通ナビのまとめ・クローラーの遷移・道筋の表示を切り替えられる。ドラッグで移動、ホイールでズーム、画面をクリックするとその画面の遷移だけ強調、ダブルクリックで固定を外す
  - `trailcache crawl --run <RUN>` でクロールの進み具合をその run に記録する（パイプラインではこれを使い、クロールから探索まで 1 つの実行で見る）。`--run` なしならクロールだけの run を作り、自動で「画面遷移」を開く
  - 記録するイベント: `map_snapshot`（run 開始時の画面マップ）、`map_update`（反映で増えた画面・遷移と、探索で検証された遷移）、`position`（担当が画面を移ったとき）、`crawl_start` / `crawl_end`
- **画面遷移図**（`trailcache map`）: 画面マップから Mermaid の flowchart を出力（`> flow.mmd` で保存、Markdown なら ```` ```mermaid ```` で囲む）。
  全部の遷移を描くと線が膨大になるので、既定では次のように絞る。

  | 既定の絞り込み | 外すオプション |
  |---|---|
  | 共通ナビ（navigation / banner の中のリンク、または同じ行き先・同じ名前のリンクが 3 画面かつ全画面の半分以上にある）は画面ごとの線にせず、「共通ナビ」ノードからの線にまとめる | `--nav` |
  | 探索で通った遷移（実線）だけ描く。クローラーが見つけただけの遷移は省く | `--all`（点線で描く） |
  | 同じ画面の組み合わせは 1 本にまとめ、名前の数字は無視して比べる（`カート 0` と `カート 3` は同じ） | — |

  `--focus /cart [--depth 1]` でその画面から指定本数以内の画面だけ、`map S3@<RUN>` でそのシナリオが通った画面の順路（番号付き）を描く。
- **Playwright Trace**: `npx playwright show-trace .trailcache/runs/<runId>/traces/<ID>.zip` で探索中の DOM・ネットワークを後から再生。パスワードなど秘密の値を入力した探索では残さない（残っているものは `status` と report.md に出る）。
- **report.md**: 人間レビュー用の実現可能性レポート。
- **レビュー**: ダッシュボードの各シナリオで「承認して生成へ / 再探索 / 除外」を押し、確認事項に回答・コメントできる（`.trailcache/runs/<run>/review.json`）。
  再探索ではコメント・回答が `begin` に、承認後は `gen-input` に渡る。ブラウザから書き込める API なので、レビュー専用トークン（ダッシュボードに埋め込み）・Origin・Host を確認する。

イベントはエージェント自身に報告させず、ハーネス側で `.trailcache/runs/<runId>/events.jsonl` に記録しています。


## 既知の制約と次の一手

- **seed のコスト**: テストごとに seed の操作（ログインなど）を再生するので、storageState を使い回すよりテストが少し遅い（ログイン1回分）。テストどうしが干渉しないことを優先している。
- **テストは既定で1ワーカーの順次実行**: ログイン状態はテストごとに分かれたが、サーバー側のデータとテストユーザーは共有している。生成テストは beforeEach でデータ全体を初期化する（`/__test/reset` など）ので、並列に流すと別のワーカーのテストのデータを消す。
  そのため `trailcache/playwright.config.ts` の `workers` は既定 1（通し実行 `test-all` と同じ）。並列にするには、ワーカーごとにテストユーザーとデータを分ける（`testInfo.workerIndex` でアカウントを選ぶ、初期化をワーカー単位にする）アプリ側の用意が要る。用意できたら `TRAILCACHE_WORKERS` で並列にする。
- **並列の探索もサーバー側のデータを共有する**: 探索担当は最大5並列で同じアプリを操作し、データの初期化はほかに使用中の処理が無いときだけ行う（並列の 2 件目からは行わない。同じシナリオのやり直しだけは、ほかの処理が終わるのを待って行う）。仕様で各シナリオ専用のデータを用意する（シナリオごとに別の申請番号を使うなど）と、探索どうしがぶつからない。
  専用のデータが無く、同じデータを変えるシナリオがある場合は、並列の探索で前提が崩れることがある（探索結果が blocked や ambiguous になるので、レビューで再探索する）。
- **ソースのヒントは正規表現ベース**: JSX の式（`aria-label={t('...')}`）・i18n・ルーター定義ファイルの解析はしない。フレームワーク別の抽出器を足すと精度が上がる。
- **画面マップの鮮度**: 要素は追加されるだけで、消えた要素の掃除はしない（✓ は「過去に成功した」の意味）。リプレイが失敗したときに該当要素を降格する余地がある。
- **Page Object**: 名前は accessible name ベースで決定的（日本語の識別子）。同じ名前の要素は、親（`--within`）の名前を頭に付けて区別し（`グローバルカート3Link`）、
  完全一致の指定は `Exact`、`nth` は `Nth0` のように付ける。それでも重なる場合だけ連番になる。名前はテストが参照するので既定では変えず、
  命名規則を変えたときは `pom --rename` で付け直す（参照の書き換えは `trailcache/tests/generated/*.ts` の `変数名.メンバー名` の置換）。共通の操作列（ログイン → 遷移など）をメソッドにまとめる抽出は未対応（seed がその役割の一部を担う）。
- **時間のかかるコマンドは 90 秒で応答を区切る**: エージェントの Bash は 1 回 2 分で打ち切られ、コマンドがバックグラウンドに回る。
  評価では、そうなった実行だけ `claude -p`（CLI 2.1.34）が最後の報告の後に終了しなかった。そのため prepare・auto-gen・triage・replay・crawl・test-all は
  サーバー側のジョブとして動かし、90 秒たっても終わらなければ「RUNNING: …」を返す（同じコマンドの再実行で続きを待つ。`--wait 0` で最後まで待つ）。
  `test`・`draft`・`patch` は区切らない（1 テストの実行なので短い。前のテストと続けて実行する `test` が長くなる場合は未対応）。
- **仕分け（triage）は操作の待ち時間を 5 秒にして実行する**: 画面が変わって見つからない要素を、テスト全体の制限時間（30 秒）まで待たないため。
  表示が 5 秒より遅い操作があるテストは broken に仕分けられるが、リプレイで確かめ直すのでテストは壊れない。`trailcache/playwright.config.ts` が
  `TRAILCACHE_ACTION_TIMEOUT` を読む必要がある（`init` と CLI が作る設定は対応済み。手で書き換えて読まなくなった場合は短くならないだけ）。
- **crawl は利用者ごとに並列（既定 3）**: 別の画面に移る・新しいタブを開くと分かったボタンは、ほかの利用者では押さずに結果だけ使う。
  その先の画面は利用者ごとに開くが、「この利用者ではそのボタンが別の動きをする」場合は見つけられない。
- **共通操作の計画は文言の一致で決める**: 前提・手順は、空白と句読点の違いを除いて同じ文言のときだけ共通とみなす（「ログイン済み」と「ログインしている」は別扱い）。
  手順の中のログインは「<呼び方>でログイン」の形だけ拾う。言い回しが違う共通操作は、従来どおり探索担当が seed 一覧を見て判断する。
  同じ手順で始まるシナリオの再生は、前提が同じで、先に探索した方が実現可能だった場合だけ。再生が途中で止まれば、そこから探索担当が操作する。
- **LLM なしの生成（auto-gen）**: ドラフトが通ったテストは生成担当の手が入らない。検証は探索で成功した check だけなので、採番される値の取り出しや、
  より読みやすい書き方への整形はされない（気になるシナリオは `gen-input <SID>@<RUN> --full` で生成担当に回す）。
- **簡易パーサへの切り替え**: 以前の版で親（LLM）が抽出したシナリオと文言が少しでも違うと、シナリオの内容のハッシュが変わり、そのシナリオはリプレイ・仕分けの対象から外れる（1 回だけ探索し直しになる）。
- **追従（triage / patch）**: 以前の版で保存したリプレイ用キャッシュには操作のコードが無いので、そのシナリオを最初に直すときだけ patch が使えず、生成担当が差分なしで直す（直した後のキャッシュからは使える）。
  patch が Page Object のメンバーを使うのは、そのクラスをテストがすでに使っている場合だけ（それ以外は検証済みのロケーターを直接書く）。
  テストの先頭のコメント（探索結果の要約）は書き換えない。リプレイの記録には、探索時に採番された値（申請番号など）がそのまま入る。追従のときに採番がずれると後半の操作が合わなくなる。
- **リプレイの部分修復**: 失敗した操作の代わりが済んだかどうかは探索担当が判断して resume-replay を呼ぶ（自動では再開しない）。
  代わりの操作が前回の複数の操作に当たる場合の対応付けも探索担当の skip 指定に頼る。画面の流れ自体が変わり、前回の残りの操作が意味をなさない場合は、resume-replay を使わず探索担当が最後まで操作する。
  seed の適用自体が失敗した場合や、再現できた操作が1つもない場合は最初から探索する。CLI では `trailcache replay` と `begin` で同じ前半を2回再生する（セッションを持ち越さない）。
- **画面の同一視は URL のパスだけ**: クエリ・ハッシュは無視し（画面を切り替えるクエリは例外。同じパスで `page`・`action`・`view` などのキーの値（数字・ID 以外）が 2 種類以上見つかったら、`trailcache/knowledge/screen-map.json` の `queryKeys` に覚えて `/legacy/report.cgi?page=menu` のように別の画面にする）、数字や長い16進の部分は `:id` にまとめる。画面の中身は見ないので、
  同じ URL で表示データだけ変わる画面（閲覧履歴で商品が変わるなど）は同じ画面になる。逆に、URL が変わらないモーダル・ウィザードの段階は1つの画面に混ざり、
  slug の URL（`/products/wireless-earbuds`）は、同じ画面のリンクから 5 件以上見つかるまで商品ごとに別の画面になる（見つかった後は `:slug` にまとめる）。
  誤ってまとめたときは `trailcache/knowledge/screen-map.json` の `params` のその項目に `"off": true` を書くか、`fixed` に区切りを足す。見出し・ダイアログで画面を分ける仕組みは未対応。
  遷移図では同じ URL のままの変化は遷移として描かない。ポップアップを閉じて元のページに戻る操作は遷移として描く。
- **クローラー**: ボタンは 1 画面 8 個まで押す（押して出たボタンを足して 16 個まで）。まだ押していないものから順に押す。入力してから押すもの（空のまま押すと入力チェックで止まる）の先は、探索で見つかったものだけが画面マップに入る。書き込みの判定は HTTP のメソッドだけによる。GET でデータを変える API・WebSocket で送る操作は止められない。POST で読み取りをするアプリ（GraphQL の query 以外）の検索ボタンは side_effect になる。カーソルを合わせると出る操作は、一覧ごとに最初の 1 行・3 つの一覧までしか見ない（行を名前で 1 つに決められないものは飛ばす）。行のクリックで移る画面・canvas・ドラッグは押さない（canvas の画面は穴として残す）。
- **新しいタブ・ウィンドウ**: Page Object は最初のページ（`page`）での操作だけに使い、`page1` などでの操作は検証済みのロケーターのまま残す。
  ページ名は開いた順なので、開いた操作を undo すると、リプレイ時の名前（`tab page2` など）がずれることがある。save-seed は最初のページだけが開いている状態でしか使えない。
- **ダイアログ**: 1 回の操作で同じページに複数のダイアログが出る場合は `page.on('dialog')` で順番に応答し、操作の後で `removeAllListeners('dialog')` する（そのページのほかの dialog リスナーも外れる）。
  操作の外（タイマーなど）で出たダイアログは dismiss され、テストには残らない。
- **見え方の手掛かり**: 前面の部品は、画面の左右の中央（高さの 30〜60%）にある `position: fixed`（または z-index 付きの absolute）の部品だけを見る。端に出る部品や、閉じた Shadow DOM の中、alt の無い画像のボタンは見分けられない。
  操作から 0.25 秒より後に出るモーダルは、その操作の結果には出ない（次の操作・snapshot で見える）。操作の外（タイマーなど）で出た alert は知らせない。
- **戻る・進む**: 画面マップには遷移として入れない（履歴しだいで行き先が変わるため）。シナリオの順路図には「ブラウザの戻る」などの名前で描く。
- **iframe**: 入れ子の iframe は 3 階層まで。`--frame` の CLI 指定は 1 階層だけ（入れ子は API 直結モードの `frame.frame` で指定する）。
- (A) ではトークン使用量がエージェント側の会話にあるためサーバーからは見えず、ダッシュボードにはコマンド実行回数を表示する。
## ソースからのビルド

このリポジトリは、リリースの `.tgz` の材料と、型チェック・ビルド・検証に必要なものだけを含みます。

```bash
npm ci
npm run typecheck
npm run build        # src/ の TypeScript → dist/ の JS（npm pack の前にも自動で実行される）
npm pack             # trailcache-<版>.tgz
```

```
bin/trailcache.mjs  trailcache CLI（薄いクライアント。plain JS で起動が速い）。dist/ のサーバーを起動して、コマンドを送る
bin/cli-args.mjs    CLI の引数 → サービスのコマンド（CLI と、API の探索担当・生成担当で共通。型は cli-args.d.mts）
bin/init.mjs        init（設定ファイル・専用の Playwright 設定と、ツールごとのスキル・カスタムエージェントの書き出し。スキルには README.md と LICENSE も写す）
templates/          スキル（SKILL.md・setup.md・spec-format.md）・探索担当・生成担当の文面と Playwright 設定の正本（init が {{cli}} を呼び出し方に置き換える）
src/
  index.ts / api.ts TypeScript から使う API（Trailcache。start / prepare / explore / generate / run）
  agent-runner.ts   探索担当・生成担当を、サブエージェントと同じ手順書で Claude API に任せる（CLI のコマンドを 1 つのツールにする）
  secrets.ts        秘密の値（env:NAME）の解決・コードへの書き出し・出力からの置き換え
  spec-secrets.ts   仕様に平文で書かれたパスワードを見つけて env:NAME の参照に置き換える
  cli-reference.md  コマンドリファレンス（help / begin / gen-input の出力で共用）
  server.ts         常駐サーバー（ブラウザ保持 + ダッシュボード + コマンド API + レビュー API）
  service.ts        エージェント向けコマンドの実装
  briefing.ts       探索担当への事前知識（seed・ソースのヒント・画面マップ・レビュー）
  seeds.ts          seed（前提条件を満たす操作）の保存・tests/seeds/index.ts の生成
  otp.ts            二段階認証の確認コード（受信箱・TOTP から取る。seed の再生・生成テストで毎回新しいコードを入れる）
  source-hints.ts   対象アプリのソースからの静的抽出
  screen-map.ts     画面マップの蓄積と、begin 用の要約
  flow-map.ts       画面遷移図（Mermaid）。共通ナビの集約・focus・シナリオの順路
  crawler.ts        リンクをたどり、書き込みを止めてボタンを押すクローラー（LLM なし）
  buttons.ts        ボタンの判断（機械の規則・探索担当の分類・押した結果）
  replay-cache.ts / replay.ts   リプレイ用キャッシュと再生（LLM なし）。途中で失敗したら失敗箇所から探索担当に引き継ぐ
  trail-edit.ts     記録の途中の差し替え・挿入・削除（edit）と、途中の記録からの再開（begin）
  draft-trail.ts    途中の記録（knowledge/drafts。探索が失敗・中断しても次の begin が続きから始める）
  app-reset.ts      探索・再生・編集の前のデータの初期化（仕様に書かれた方法で。ほかの処理の使用中は行わない）
  persist.ts        探索終了時の保存（中間表現・画面マップ・キャッシュ・探索し直す前の操作の退避）
  heal.ts           リプレイの自己修復（置き換え表・推定）
  patch.ts          既存のテストに操作の差分だけを当てる（LLM なし）
  test-index.ts     テストの台帳（knowledge/tests.json）
  pom.ts            Page Object の生成とドラフトの置き換え
  review.ts         レビュー結果（review.json）
  api-mode.ts       Claude API 直結モード（explore / generate / pipeline）
  llm.ts            Claude API のクライアント（@anthropic-ai/sdk は使うときに読み込む）
  prompts.ts        探索・生成ルール（両モード共通）
  spec-parser.ts    仕様 → シナリオ（LLM なしの簡易パーサ。CLI の start はこれを使う）。API 直結モード用の構造化出力も同梱
  plan.ts           共通操作の計画（テストユーザー・共通の前提・手順の中のログイン・同じ手順で始まるシナリオ・探索の順番）
  explorer.ts       API 直結モードの探索ループ（Messages API）。リプレイ → 失敗箇所から LLM が引き継ぐ
  build-report.ts   finish の入力 + 記録 → 中間表現（API 直結・CLI・リプレイで共通）
  browser-tools.ts  探索用ブラウザツール（差分返却・一意性チェック・コード記録・スクショ）
  locator.ts        構造化ロケーター ⇔ Playwright Locator / コード
  generator.ts      ドラフト生成・LLM 整形・テスト実行（専用の Playwright 設定で）
  report.ts         report.md
  events.ts         events.jsonl
  dashboard/        可視化 UI（SSE）
scripts/build.mjs   ビルド（tsc → dist/、ダッシュボードなどを写す）
```

## ライセンス

MIT（`LICENSE`）
