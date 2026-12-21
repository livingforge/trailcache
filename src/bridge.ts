import type { BridgeKind, RecordedStep } from "./schema.ts";

/**
 * 手順の補い（TRAILCACHE_BRIDGE=1 のときだけ）。
 *
 * 仕様の不備で手順が仕様どおりに実行できないとき、探索担当は `bridge <SID>@<RUN> N replace|insert|skip "仕様は「…」、画面は「…」"` で
 * 補いを宣言し、続きの手順も探索する。宣言は記録の 1 件（kind: "bridge"。コードはコメントだけ）として残るので、
 * 途中の記録・edit・再生・undo をそのまま通る（undo で宣言を外せば、補いも無くなる）。
 *
 * - 宣言の前に、仕様どおりの操作が失敗した記録が要る（探索担当の申告だけにしない）。置き換え・省略で、仕様の対象の要素が無かったときは、
 *   その対象があるかの検証（expect(…).toBeVisible()）をテストに残す。アプリが仕様どおりになると、この検証が通って気づける
 * - 補った手順は mismatch になる。補いのあるシナリオは feasible では終われない（レビューで、仕様の誤りかアプリの不具合かを人が決める）
 * - 宣言の後、同じ手順番号の操作が「補った操作」。期待結果の検証は補わない（いつも仕様どおりに確かめる）
 */

export const BRIDGE_KINDS = ["replace", "insert", "skip"] as const satisfies readonly BridgeKind[];

export const BRIDGE_LABEL: Record<BridgeKind, string> = { replace: "置き換え", insert: "追加", skip: "省略" };

/** 記録の中の補いの宣言 */
export interface BridgeDecl {
  /** 宣言の記録の seq（仕様どおりの検証は、テストのこの位置に置く） */
  seq: number;
  /** 補った手順の番号 */
  specStep: number;
  kind: BridgeKind;
  /** 仕様は「…」、画面は「…」 */
  note: string;
  /** 仕様どおりの対象があるかの検証（置き換え・省略で、仕様の対象が無かったとき） */
  literal?: string;
  /** 仕様どおりの操作が失敗したときの出力 */
  actual?: string;
}

type StepLike = Pick<RecordedStep, "seq" | "kind" | "specStep" | "call">;

/** 記録の中の補いの宣言（記録の順） */
export function bridgesOf(steps: StepLike[]): BridgeDecl[] {
  return steps
    .filter((s) => s.kind === "bridge" && s.call?.name === "bridge")
    .map((s) => {
      const i = s.call!.input;
      return {
        seq: s.seq,
        specStep: s.specStep,
        kind: (BRIDGE_KINDS as readonly string[]).includes(String(i.kind)) ? (i.kind as BridgeKind) : "replace",
        note: String(i.note ?? ""),
        ...(typeof i.literal === "string" && i.literal ? { literal: i.literal } : {}),
        ...(typeof i.actual === "string" && i.actual ? { actual: i.actual } : {}),
      };
    });
}

/** 補った操作の seq: 宣言の後、同じ手順番号の記録が続く間（期待結果の検証は含めない） */
export function bridgedSeqs(steps: Pick<RecordedStep, "seq" | "kind" | "specStep" | "expectedIndex">[]): Set<number> {
  const out = new Set<number>();
  let active: number | undefined;
  for (const s of steps) {
    if (s.kind === "bridge") {
      active = s.specStep;
      continue;
    }
    if (active === undefined) continue;
    if (s.specStep !== active) {
      active = undefined;
      continue;
    }
    if (s.kind === "assert" && s.expectedIndex) continue;
    out.add(s.seq);
  }
  return out;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** 宣言の記録のコード（コメントだけ。テストに残り、補った操作の始まりを示す） */
export function bridgeComment(step: number, kind: BridgeKind, note: string): string {
  const what =
    kind === "skip"
      ? `仕様のこの手順の操作は行わない`
      : kind === "insert"
        ? `この後の手順${step}の操作は、仕様に無い操作を足したもの`
        : `この後の手順${step}の操作は、仕様の操作の代わりに補ったもの`;
  return `// 手順${step}の補い（${BRIDGE_LABEL[kind]}・仕様との食い違い）: ${oneLine(note)}。${what}`;
}
