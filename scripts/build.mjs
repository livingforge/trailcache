#!/usr/bin/env node
// 配布用のビルド: src/ の TypeScript を dist/ の JS にし、実行時に読むファイル（ダッシュボード・CLI のリファレンス）を写す。
// npm pack の前に自動で実行される（package.json の prepack）。開発中は不要（CLI が src/ を tsx で直接動かす）。
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "src");
const dist = path.join(root, "dist");

fs.rmSync(dist, { recursive: true, force: true });
execSync("npx tsc -p tsconfig.build.json", { cwd: root, stdio: "inherit" });

const copy = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) copy(p);
    else if (!/\.ts$/.test(e.name)) {
      const to = path.join(dist, path.relative(src, p));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(p, to);
    }
  }
};
copy(src);
console.log(`built: ${path.relative(root, dist)}`);
