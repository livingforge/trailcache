/**
 * trailcache をプログラムから使う入口。
 *   import { Trailcache } from "trailcache";
 * 使い方は src/api.ts の先頭と README の「TypeScript から使う」
 */
export { Trailcache, TrailcacheError } from "./api.ts";
export type {
  AgentTaskRef,
  AgentTaskResult,
  CmdResult,
  GenerateOptions,
  RunResult,
  RunSnapshot,
  Scenario,
  ScenarioSnapshot,
  StartInput,
  StepOptions,
  TestUser,
  TrailcacheOptions,
} from "./api.ts";
