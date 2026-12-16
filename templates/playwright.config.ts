// trailcache 専用の Playwright の設定（trailcache が作成。生成テストを実行する）。
// trailcache の CLI はテストを必ずこの設定で実行する（--config）。プロジェクトの他の Playwright の設定とは独立している。
// 手で実行するときはプロジェクト直下（trailcache.config.json のあるフォルダー）で:
//   npx playwright test -c trailcache/playwright.config.ts
// 対象アプリの URL などは trailcache.config.json を読む（同じ意味の環境変数があればそちらが優先）。
// 手を入れてよい（trailcache は、この設定が無いときだけ作り、あるときは上書きしない）。
import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "@playwright/test";

// 作業ディレクトリはプロジェクト直下（trailcache の CLI はそこで Playwright を起動する）
const tcFile = path.resolve("trailcache.config.json");
const tc = fs.existsSync(tcFile) ? JSON.parse(fs.readFileSync(tcFile, "utf8")) : {};
const workers = String(process.env.TRAILCACHE_WORKERS ?? tc.workers ?? 1);
// テストの終わりにログアウトする設定（logoutOnEnd）を、seed の関数（tests/seeds）が読む環境変数に写す（手で実行したときも効くように）
if (process.env.TRAILCACHE_LOGOUT === undefined && tc.logoutOnEnd !== undefined) process.env.TRAILCACHE_LOGOUT = tc.logoutOnEnd ? "1" : "0";
// 仕様に書かれていたパスワードの値（trailcache が .trailcache/secrets.json に置く。コミットしない）を読む。設定済みの環境変数を優先する
const secretsFile = path.resolve(process.env.TRAILCACHE_SECRETS_FILE ?? path.join(".trailcache", "secrets.json"));
if (fs.existsSync(secretsFile)) for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(secretsFile, "utf8")))) process.env[k] ||= String(v);

export default defineConfig({
  // この設定ファイルの隣の tests/（generated・pages・seeds）
  testDir: "tests",
  timeout: 30_000,
  retries: 0,
  // 生成テストはテストユーザーとサーバー側のデータを共有するので、既定は1ワーカーで順に実行する
  workers: /^\d+$/.test(workers) ? Number(workers) : workers,
  // 実行結果は捨ててよい置き場所（.trailcache/）に出す
  outputDir: path.resolve(".trailcache", "test-results", "manual"),
  reporter: [["list"], ["html", { open: "never", outputFolder: path.resolve(".trailcache", "playwright-report") }]],
  use: {
    baseURL: process.env.BASE_URL ?? tc.baseURL,
    // 仕分け（trailcache triage）のときだけ、操作の待ち時間を短くする（0 = 制限なし）
    actionTimeout: Number(process.env.TRAILCACHE_ACTION_TIMEOUT) || 0,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  // seed の関数（tests/seeds）はテストではない
  projects: [{ name: "e2e", testIgnore: /seeds[\\/]/ }],
});
