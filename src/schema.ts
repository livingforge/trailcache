import { z } from "zod";

/** テスト仕様から抽出した1シナリオ */
export const ScenarioSchema = z.object({
  id: z.string().describe("仕様に書かれたID（例: S1）。無ければ S1, S2... と採番"),
  title: z.string(),
  preconditions: z.array(z.string()),
  steps: z.array(z.string()).describe("手順。番号順"),
  expected: z.array(z.string()).describe("期待結果"),
});
export const ScenarioListSchema = z.object({ scenarios: z.array(ScenarioSchema) });
export type Scenario = z.infer<typeof ScenarioSchema>;

/** mismatch: 操作はできたが、アプリの挙動が仕様（手順・期待結果）と違う。仕様の誤りかアプリの不具合かは人が決める */
export type Feasibility = "feasible" | "feasible_with_assumptions" | "blocked" | "ambiguous" | "mismatch";
export type StepStatus = "ok" | "blocked" | "ambiguous" | "not_checked" | "mismatch";

/** 仕様とアプリの食い違い 1 件（finish で mismatch とした手順・期待結果） */
export interface Mismatch {
  target: "step" | "expected";
  /** 手順番号・期待結果番号（1始まり） */
  index: number;
  /** 探索担当の説明（仕様は「…」、画面は「…」） */
  note: string;
  /** 仕様どおりの検証で、失敗したもの（期待結果だけ）。テストにそのまま残す */
  code?: string;
  /** その検証が失敗したときの実際の値（check の出力） */
  actual?: string;
  /** その検証を試した時点で、最後に記録されていた操作の seq（テストのどこに置くか） */
  afterSeq?: number;
  /** 手順の食い違いを操作で補って続きを探索した（src/bridge.ts）。code は仕様どおりの対象があるかの検証（置き換え・省略で、要素が無かったとき） */
  bridge?: BridgeKind;
}

/**
 * 手順の補い方（TRAILCACHE_BRIDGE=1 のときだけ）:
 *   replace … 仕様の操作の代わりに、同じ目的の別の操作をする（仕様は「申請」ボタン、画面は「提出」ボタン）
 *   insert  … 仕様に無い操作を足す（仕様に無い必須の入力があり、手順が進まない）
 *   skip    … 仕様の操作をしない（仕様の確認画面が無く、すぐ完了する）
 */
export type BridgeKind = "replace" | "insert" | "skip";

/** 探索中に「実際に成功した」操作・検証。code はそのまま Playwright テストに使える */
export interface RecordedStep {
  seq: number;
  /** 仕様の手順番号（1始まり）。前提条件を満たすための操作は 0 */
  specStep: number;
  /** 期待結果の検証（kind=assert）の場合、対応する期待結果番号（1始まり） */
  expectedIndex?: number;
  intent: string;
  /** page = タブの切り替え・クローズ（tab）。bridge = 手順の補いの宣言（code はコメントだけ。後に続く同じ手順の操作が補った操作） */
  kind: "goto" | "action" | "assert" | "page" | "bridge";
  /** 複数行のこともある（新しいタブを待つ・ダイアログに応答する・ウィンドウが閉じるのを待つコードを含む） */
  code: string;
  /** 操作したページの変数名（最初のページ page 以外のとき。新しいタブ・ウィンドウは開いた順に page1, page2 …） */
  page?: string;
  /** この操作で開いたページの変数名 */
  opens?: string[];
  /** 操作の後に操作対象になっているページの変数名（最初のページ page 以外のとき。開いたページに切り替わった後など） */
  pageAfter?: string;
  /** この操作中に表示されたダイアログ（alert / confirm / prompt / beforeunload）と応答 */
  dialogs?: DialogRecord[];
  /** 記録時点（操作後）の URL */
  url: string;
  /** 操作前の URL（要素がどの画面にあったか。画面マップ・Page Object に使う） */
  from?: string;
  /** 記録の元になったツール呼び出し。LLM なしでそのまま再実行（リプレイ）できる */
  call?: ToolCall;
  /**
   * seed の直後に出ていた案内のダイアログ（最初のログインだけ、など）を閉じた操作なら、そのダイアログの名前。
   * テストでは seed の関数が「出たら閉じる」（addLocatorHandler）ので、この操作はテストに書かない
   */
  dismisses?: string;
  screenshot?: string;
}

export interface DialogRecord {
  /** ダイアログを出したページの変数名 */
  page: string;
  type: string;
  message: string;
  response: "accept" | "dismiss";
  /** prompt に入力した文字列 */
  text?: string;
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

/** 探索の方式: llm = API 直結、agent = サブエージェント（CLI）、replay = 過去の検証済み操作の再生（LLM なし） */
export type ExploreMode = "llm" | "agent" | "replay";

/** Explorer → Generator に渡す中間表現（これが「探索結果を効率的に渡す」ための成果物） */
export interface ExplorationReport {
  scenario: Scenario;
  feasibility: Feasibility;
  summary: string;
  stepResults: { specStep: number; status: StepStatus; note: string }[];
  expectedResults: { index: number; status: StepStatus; note: string }[];
  assumptions: string[];
  openQuestions: string[];
  /** 仕様とアプリの食い違い（feasibility が mismatch のとき） */
  mismatches?: Mismatch[];
  /** 前提条件を満たすために使った seed。生成テストは最初に seeds[name](page) を呼んで再利用する */
  seed?: string;
  mode?: ExploreMode;
  /**
   * リプレイが途中で失敗し、LLM / エージェントが失敗箇所から引き継いだ場合の、steps のうちリプレイで記録した件数
   * （引き継ぎ前の再生と、失敗した操作を直した後の resume-replay の再生。残りが LLM / エージェントの操作）
   */
  replayed?: number;
  /** リプレイ中に LLM なしで対象を置き換えた操作（置き換え表・推定。前回の対象 → 置き換えた対象） */
  healed?: { from: string; to: string; by: "table" | "guess"; intent: string }[];
  /** 検証済みの操作・アサーション（成功したものだけ、実行順） */
  steps: RecordedStep[];
  stats: {
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    failedAttempts: number;
    durationMs: number;
  };
  /** trace: 秘密の値を入力した探索では残さないので、無い */
  evidence: { trace?: string; screenshotsDir: string };
}

const StepStatusZ = z.enum(["ok", "blocked", "ambiguous", "not_checked", "mismatch"]);

/** 探索の終了報告（API モードの finish ツール / CLI の finish で共通の内容） */
export const FinishShape = {
  feasibility: z.enum(["feasible", "feasible_with_assumptions", "blocked", "ambiguous", "mismatch"]),
  summary: z.string().describe("結果の要約（1〜2文）"),
  step_results: z
    .array(z.object({ step: z.number().int(), status: StepStatusZ, note: z.string().default("") }))
    .default([])
    .describe("ok 以外の手順だけ書けばよい。書かなかった手順は、記録された操作・検証があれば ok、無ければ not_checked になる"),
  expected_results: z
    .array(z.object({ index: z.number().int(), status: StepStatusZ, note: z.string().default("") }))
    .default([])
    .describe("ok 以外の期待結果だけ書けばよい。書かなかった期待結果は、check（expected 付き）の記録があれば ok、無ければ not_checked になる"),
  assumptions: z.array(z.string()).default([]),
  open_questions: z.array(z.string()).default([]).describe("人間に確認したいこと"),
};
export const FinishZ = z.object(FinishShape);
export type FinishInput = z.infer<typeof FinishZ>;

/** Generator の出力 */
export const GeneratedTestSchema = z.object({
  code: z.string().describe("完全な Playwright テストファイル（TypeScript）"),
  notes: z.string().describe("生成上の判断・注意点（日本語で簡潔に）"),
});
