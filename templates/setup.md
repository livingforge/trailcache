# trailcache の導入・設定・注意点

trailcache を導入する・設定を直す・うまく動かないときに読む。E2E テストを作る手順そのものは SKILL.md。
コマンドの一覧は `{{cli}} help`。

## 前提

- Node.js（動作確認は 22）と npm。プロジェクト直下に `package.json` があること（無ければ `npm init -y`）。
- 対象アプリが起動していて、この環境からブラウザで開けること。**trailcache はアプリを起動しない**（起動方法はプロジェクトの README などで確かめ、利用者に聞く）。
- テスト仕様（Markdown）。シナリオごとに見出し・前提・手順・期待結果を書いたもの（形式は自由。読めないときは CLI がその旨を出し、エージェントが抽出する）。

## 導入

プロジェクト直下（`package.json` のあるフォルダー）で:

```bash
npm install -D <リリースの .tgz の URL>
npx playwright install chromium        # Linux の CI などでは: npx playwright install --with-deps chromium
npx trailcache init --agent <claude|codex|copilot|all> --base-url <対象アプリの URL>
```

- `--agent` は今使っているツール（Claude Code = claude、Codex = codex、GitHub Copilot = copilot。カンマ区切りで複数）。
- `@playwright/test` は peer 依存。プロジェクトに無ければ一緒に入る。古い版（1.66 未満）が入っていると npm が ERESOLVE で止まる。
  **`--force` や `--legacy-peer-deps` で押し切らず**、Playwright を上げてよいか利用者に確認する（既存のテストに影響しうるため）。
- 導入できたかの確認: `{{cli}} help` が表示され、`{{cli}} server start` で「running」と出る（確認後 `{{cli}} server stop`）。

## init が作るもの

```
trailcache.config.json            ← 設定。プロジェクト直下の目印（CLI はここから上へ探して基準にする）
trailcache/                       ← コミットする
  playwright.config.ts            ← trailcache 専用の Playwright の設定（CLI は必ずこれで実行する）
  tests/generated/<SID>.spec.ts   ← 生成テスト
  tests/pages/                    ← Page Object（自動生成。編集しない）
  tests/seeds/                    ← ログインなどの前提を満たす関数（自動生成。編集しない）
  knowledge/                      ← 知識（リプレイ・画面マップ・seed）。チームで共有すると探索が減る
.trailcache/                      ← 捨ててよい（実行結果 runs/・サーバーの状態・Playwright の出力）
```

ほかに、エージェント用のスキルとカスタムエージェント（`trailcache-explorer`・`trailcache-generator`）、`.gitignore` への追記（`.trailcache/`・`trailcache/knowledge/screens/`・`trailcache/knowledge/drafts/`・`trailcache/tests/_seed-check/`）。
スキルのフォルダーには `SKILL.md`（手順）・`setup.md`（この文書）・`spec-format.md`（テスト仕様の書き方）・`README.md`（仕組み・CLI・既知の制約を含む全体のリファレンス）・`LICENSE`（MIT の著作権・許諾表示）の 5 つが入る。
**`README.md` と `LICENSE` は消さず、書き換えない**。スキルのフォルダーを別の場所やリポジトリへ写すときも、この 5 つを一緒に写す。

| ツール | スキル | カスタムエージェント |
|---|---|---|
| Claude Code | `.claude/skills/trailcache/` | `.claude/agents/trailcache-*.md` |
| Codex | `.agents/skills/trailcache/` | `.codex/agents/trailcache-*.toml` |
| GitHub Copilot | `.github/skills/trailcache/` | `.github/agents/trailcache-*.agent.md` |

`trailcache/` と `trailcache/playwright.config.ts` は、無いときだけ作る。スキル（`README.md`・`LICENSE` を含む）とカスタムエージェントは、init を実行するたびにパッケージの版の内容で上書きする。手で書いたり部分的に写したりせず、init に書き出させる。

## 設定（trailcache.config.json）

| 項目 | 意味 | 環境変数 |
|---|---|---|
| `baseURL` | 対象アプリの URL（必須） | `BASE_URL` |
| `allowedOrigins` | 探索中に通信を許可する、対象アプリ以外のオリジン（別オリジンの iframe・OAuth のログイン画面・API サーバーなど）。**ここに無い外部オリジンへの通信はブロックする** | `TRAILCACHE_ALLOWED_ORIGINS`（カンマ区切り） |
| `source` | 探索のヒントにする対象アプリのソースのフォルダー（配列。画面の文言・ラベルを拾う） | `TRAILCACHE_SOURCE`（カンマ区切り） |
| `outDir` | コミットするものの置き場所（既定 `trailcache`） | `TRAILCACHE_OUT_DIR` |
| `knowledgeDir` | 知識の置き場所（既定 `<outDir>/knowledge`） | `TRAILCACHE_KNOWLEDGE_DIR` |
| `workers` | 生成テストの並列数（既定 1。下の「データ」を参照） | `TRAILCACHE_WORKERS` |
| `model` | Claude API 直結のときのモデル | `TRAILCACHE_MODEL` |
| `dashboardPort` | ダッシュボードのポート（既定 4300） | `DASHBOARD_PORT` |

環境変数があればそちらが優先。`outDir`・`knowledgeDir`・`allowedOrigins` の変更は、動いているサーバーが次のコマンドで自動的に再起動して反映する。
それ以外（`baseURL` など）を変えたときは `{{cli}} server stop` してから続ける。

## 注意点

### プロジェクトの既存の設定との関係

- **Playwright**: trailcache は自分の設定（`trailcache/playwright.config.ts`）だけを使い、プロジェクトの `playwright.config.*` には触れない。
  手で実行するときは `npx playwright test -c trailcache/playwright.config.ts`。CI で流すのも同じコマンドで、trailcache 本体（サーバー・知識）は要らない（対象アプリと `baseURL` は要る）。
- **Vitest・Jest**: 既定でリポジトリ中の `*.spec.ts` を拾うので、生成テスト（Playwright のテスト）を単体テストとして実行して失敗する。除外を足す:
  - Vitest（`vitest.config.*` / `vite.config.*` の `test`）: `exclude: [...configDefaults.exclude, "trailcache/**"]`（`configDefaults` は `vitest/config` から）
  - Jest: `testPathIgnorePatterns: ["/node_modules/", "<rootDir>/trailcache/"]`
- **TypeScript（tsc）・ESLint**: 生成テストは `import ... from '../pages/index.ts'` のように拡張子付きで読み込む。プロジェクトの tsconfig が `trailcache/` を含み `allowImportingTsExtensions` が無いと型チェックで TS5097 になる。
  tsconfig の `exclude` に `trailcache` を足す（Playwright は tsconfig に関係なく実行できる）。リンターの対象からも外してよい（自動生成のため）。
- 既存の設定ファイルを変えるときは、変える内容を利用者に示してから行う。

### 対象アプリ・データ

- アプリが動いていないと CLI は「対象アプリに接続できません」で止まる。アプリを起動してからやり直す。
- **テストユーザーのパスワード**: 仕様に平文で書かれていても、決まった書き方（「メール / パスワード」「パスワード: 値」など）なら `env:TRAILCACHE_PASSWORD_<利用者>` に置き換わり、値は `.trailcache/secrets.json`（コミットしない）だけに残る。文章に埋もれた値は見つけられず、知識（`trailcache/knowledge/`）と生成テスト（`trailcache/tests/`）に平文で残ることがある（どちらもコミットする）。確実に隠すには仕様に `env:NAME` と書く。本番のアカウントは使わず、テスト専用のアカウントにする。
- 生成テストはパスワードを `process.env.NAME!` で読む。CI や別の PC では同じ名前の環境変数を設定する。手元では `trailcache/playwright.config.ts` が `.trailcache/secrets.json` を読む。以前の版の init が作った設定には読み込みが無いので、`npx playwright test` を自分で実行するなら、環境変数を設定するか `export default` の前に次を足す:
  ```ts
  const secretsFile = path.resolve(process.env.TRAILCACHE_SECRETS_FILE ?? path.join(".trailcache", "secrets.json"));
  if (fs.existsSync(secretsFile)) for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(secretsFile, "utf8")))) process.env[k] ||= String(v);
  ```
- 生成テストは、テストユーザーとサーバー側のデータを共有する。そのため既定は1ワーカーで順に実行する。並列にするには、ワーカーごとにユーザーとデータを分ける用意がアプリ側に要る（用意できたら `workers`）。
- **データの初期化**: 仕様の共通情報に初期化の方法（「`POST http://…/reset` で全データが初期状態に戻る」など）があると、探索・再生・編集の前と、生成テストの前に呼ぶ。手で用意したデータも消えるので、残したいときは設定ファイルに `"resetBeforeReplay": false`（生成テストの beforeEach には効かない）。
  方法が無いアプリでは、再生のたびに登録の操作がやり直され、データが重なることがある。
- 探索は最大3並列で同じアプリを操作し、ほかの探索の途中ではデータを初期化しない。シナリオどうしが同じデータを変えると、探索結果が blocked・ambiguous になることがある（その場合はレビューで再探索する）。仕様でシナリオごとに別のデータを使うよう書くとぶつからない。
- 本番環境には向けない（探索はボタンを押し、データを登録する）。

### エージェント・実行環境

- CLI は `{{cli}} ...` の形で呼ぶ（`npx trailcache` でも動くが1回ごとに数秒かかり、何十回も呼ぶ探索には向かない）。
- 時間のかかるコマンドは 90 秒で応答を区切り「RUNNING:」を返す。同じコマンドをもう一度実行すると続きを待つ（バックグラウンド実行にしない）。
- サーバー（ダッシュボード）は `127.0.0.1:4300` で待ち受ける。ポートが使われていれば `dashboardPort` を変える。使われなければ30分で自動終了する。
- Codex・GitHub Copilot 向けのスキルとカスタムエージェントは、各ツールの公式ドキュメント（2026-12 時点）に合わせて書き出しているが、**実機での動作は未確認**。Codex はカスタムエージェントごとにツールを制限できないので、文面の指示だけで縛っている。
- サブエージェントを起動できない環境では、SKILL.md の「サブエージェントが使えない環境では」のとおり順に行う。
- Claude API 直結（`{{cli}} explore` / `generate` / `pipeline`）を使うときだけ、`npm install -D @anthropic-ai/sdk` と API キー（`ANTHROPIC_API_KEY`）が要る。既定のサブエージェントでの利用には要らない。

## 更新・削除

- 更新: 新しい版の .tgz を `npm install -D <URL>` で入れ、`npx trailcache init --agent <同じ指定>` をもう一度実行する（スキルとカスタムエージェントが新しい版になる。設定・知識・生成テストはそのまま）。動いているサーバーは次のコマンドで新しい版に切り替わる。
- 削除: `{{cli}} server stop` → `npm uninstall trailcache` → init が作ったファイル（上の一覧、スキルのフォルダーごと・カスタムエージェント、`.gitignore` の追記）を消す。
