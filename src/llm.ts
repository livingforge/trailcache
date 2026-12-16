// @anthropic-ai/sdk は任意の依存（Claude API 直結のときだけ要る）。型だけを静的に読み、本体は使うときに読み込む
import type Anthropic from "@anthropic-ai/sdk";
import { FALLBACK_BETA, config } from "./config.ts";

let _client: Anthropic | undefined;

const MISSING_SDK =
  "Claude API 直結（explore・generate・pipeline、仕様からの LLM でのシナリオ抽出、TypeScript の API で Claude に任せる仕事）には @anthropic-ai/sdk が必要です。プロジェクトに入れてください: npm install -D @anthropic-ai/sdk";

function missingSdk(e: unknown): never {
  if ((e as { code?: string })?.code === "ERR_MODULE_NOT_FOUND") throw new Error(MISSING_SDK);
  throw e;
}

/** 認証情報は環境（ANTHROPIC_API_KEY、または `ant auth login` のプロファイル）から解決する */
export async function client(): Promise<Anthropic> {
  if (_client) return _client;
  const { default: Sdk } = await import("@anthropic-ai/sdk").catch(missingSdk);
  return (_client ??= new Sdk());
}

/** 構造化出力の補助（betaZodOutputFormat など）。SDK と同じく使うときに読み込む */
export function zodHelpers(): Promise<typeof import("@anthropic-ai/sdk/helpers/beta/zod")> {
  return import("@anthropic-ai/sdk/helpers/beta/zod").catch(missingSdk);
}

/** 使うクライアントを差し替える（API の anthropic オプション。テストでは台本どおりに応答させるクライアント） */
export function setClient(c: Anthropic | undefined): void {
  _client = c;
}

/** テスト用（scripts/smoke.ts）: setClient と同じ */
export const setClientForTest = setClient;

/** 全リクエスト共通: モデル + 拒否時のサーバ側フォールバック */
export function common() {
  return {
    model: config.model,
    betas: [FALLBACK_BETA],
    fallbacks: "default" as const,
  };
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export function addUsage(total: Usage, u: Anthropic.Beta.Messages.BetaUsage): void {
  total.inputTokens += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  total.outputTokens += u.output_tokens ?? 0;
  total.cacheReadTokens += u.cache_read_input_tokens ?? 0;
}
