import fs from "node:fs";
import path from "node:path";
import { CLI, config } from "./config.ts";
import { destinationChoices, renderChoices } from "./destinations.ts";
import { readNotes, readReview } from "./review.ts";
import { loadScreenMap, renderScreenMap } from "./screen-map.ts";
import { renderSeeds } from "./seeds.ts";
import { describeOtp, otpSource } from "./otp.ts";
import { extractSourceHints } from "./source-hints.ts";
import type { Scenario } from "./schema.ts";
import { scrub } from "./secrets.ts";

/**
 * 探索担当に最初に渡す「事前知識」。CLI の begin と API 直結モードの初期メッセージで共用する。
 *   仕様の共通情報 / 利用できる seed / ソースから抽出したヒント / 画面マップ / 前回探索へのレビュー
 * どれも LLM なしで作れる情報で、探索のやり直し（＝トークン）を減らすためのもの。
 */
export function explorerBriefing(o: BriefingInput): string {
  const s = briefingSections(o);
  return [s.context, s.origins, s.commons, s.seeds, s.review, s.choices, s.source, s.map].filter(Boolean).join("\n\n");
}

type BriefingInput = { runDir: string; scenario: Scenario; context: string; handoff?: boolean; /** このシナリオの共通操作（src/plan.ts） */ commons?: string; /** 仕様の利用者のログイン ID（ほかの利用者でログインする seed を一覧に出さない） */ users?: string[] };

/**
 * 事前知識を節ごとに返す（無い節は空文字）。CLI の begin は、出力が長くて途中で切られても困らないよう、
 * シナリオに固有で欠かせないもの（共通操作・レビュー・テストユーザー）を先に、参考情報（ソース・画面マップ）を後ろに並べる。
 */
export function briefingSections(o: BriefingInput): Record<"context" | "origins" | "commons" | "seeds" | "review" | "choices" | "source" | "map", string> {
  const { scenario } = o;
  const out = { context: "", origins: "", commons: "", seeds: "", review: "", choices: "", source: "", map: "" };
  out.context = `## 仕様の共通情報（テストユーザー・テストデータなど）\n${o.context || "(なし)"}`;
  // クローラーが気付いたアプリの性質は、共通情報と一緒に必ず渡す（修復の引き継ぎでも）
  if (loadScreenMap().leaveGuard)
    out.context +=
      `\n\n## このアプリは URL を直接開けない\nログイン後の画面を URL で直接開く（goto）・開き直すと、ログインが切れたりウィンドウが閉じたりする（クローラーが確認済み）。` +
      `use-seed の後は goto を使わず、画面の中のリンク・ボタン（act）だけで移動すること。`;
  // 確認コードを入れる手順は、取得元が設定されていれば otp の操作で行う（受信箱を開いて読む操作をテストに残さない）
  const src = otpSource();
  const scenarioWords = [scenario.title, ...scenario.preconditions, ...scenario.steps, ...scenario.expected].join(" ");
  if (src && OTP_WORDS.test(scenarioWords))
    out.context +=
      `\n\n## 二段階認証の確認コードは otp の操作で入れる（取得元: ${describeOtp(src)}）\n` +
      (src.kind === "url"
        ? `ログインボタンを押す前に \`${CLI} otp <SID>@<RUN> mark <受信箱の宛先> --step N\`、押した後の確認コードの画面で \`${CLI} otp <SID>@<RUN> fill <受信箱の宛先> --step N\`` +
          `（入力欄と送るボタンは画面から見つける。見つからなければ fill <宛先> <入力欄の locator> --submit "<locator>"）。`
        : `確認コードの画面で \`${CLI} otp <SID>@<RUN> fill <利用者> --step N\`（認証アプリのコードを計算して入れる。mark は要らない）。`) +
      `受信箱・メールを開いてコードを読み、入力欄に打つ操作はしない（テストが受信箱の並びや日時の表示に依存して壊れる）。` +
      `テストには otp.codes / otp.fill として残り、実行のたびに新しいコードを取る。`;
  if (config.allowedOrigins.length)
    out.origins = `## 通信を許可している対象アプリ以外のオリジン（iframe・ポップアップなど。これ以外の外部への通信はブロック）\n${config.allowedOrigins.map((x) => `- ${x}`).join("\n")}`;

  if (o.commons && !o.handoff)
    out.commons =
      `## このシナリオの共通操作（run の開始時に全シナリオを見比べて決めたもの。このとおりに seed を使う）\n` +
      `ほかのシナリオと共通する操作は seed（検証済みの操作の再生）で行う。自分で1つずつ操作しない。\n${o.commons}`;

  // リプレイからの引き継ぎでは、seed は適用済みで今の画面も渡すので、seed・ソースのヒント・画面マップは省く（トークン削減）
  const seeds = o.handoff ? "" : renderSeeds(scenario.preconditions, o.users);
  if (seeds)
    out.seeds =
      `## 利用できる seed（前提条件を満たした保存済みの状態）\n` +
      `前提条件に合うものがあれば、最初に use-seed で適用すると前提の操作を省略できる（テストも同じ seed を使う）。\n${seeds}`;

  const review = readReview(o.runDir)[scenario.id];
  if (review && (review.comment || review.answers.some(Boolean))) {
    const qa = review.answers
      .map((a, i) => (a ? `- 確認事項${i + 1}への回答: ${a}` : ""))
      .filter(Boolean)
      .join("\n");
    out.review = `## 前回の探索へのレビュー（反映すること）\n${[review.comment && `- コメント: ${review.comment}`, qa].filter(Boolean).join("\n")}`;
  }

  // 利用者からの補足（探索の前に親が確かめたこと）。レビューと同じく、反映することとして前に置く
  const notes = readNotes(o.runDir)[scenario.id] ?? [];
  if (notes.length) out.review = [out.review, `## 利用者からの補足（探索の前に確認したこと。このとおりに進める）\n${notes.map((n) => `- ${n}`).join("\n")}`].filter(Boolean).join("\n\n");

  if (o.handoff) return out;

  // 行き先の候補が複数ある手順（画面マップからの推定）。候補を先に渡して、フレームごと・リンクごとに探し直す手間を省く
  const choices = destinationChoices(scenario);
  if (choices.length)
    out.choices =
      `## 行き先の候補が複数ある手順（画面マップからの推定。LLM なし）\n${renderChoices(choices)}\n` +
      (notes.length
        ? `どれを指すかは「利用者からの補足」に従う。`
        : `仕様の文面（タイトル・期待結果も）から 1 つに決まるなら、それを使う。決まらないときは全部を順に試さない: ` +
          `候補を --question に並べて ambiguous で finish する（利用者に確認してから探索し直す方が速い）。`);

  const source = readRunFile(o.runDir, "source.md");
  if (source) out.source = `## 対象アプリのソースから抽出したヒント（静的解析。存在の手掛かりであり、実際に確かめること）\n${source}`;

  const scenarioText = [scenario.title, ...scenario.preconditions, ...scenario.steps, ...scenario.expected].join(" ");
  const map = renderScreenMap(scenarioText);
  if (map)
    out.map =
      `## 画面マップ（過去の探索で分かっている画面・要素・遷移。✓=操作・検証に成功したロケーター / ・=画面上で見えただけ）\n` +
      `✓ のロケーターは優先して使ってよい。ただし画面が変わっている可能性があるので、結果は必ず確認する。\n${map}`;
  return out;
}

/** 確認コード（二段階認証）を入れる手順の言葉 */
const OTP_WORDS = /確認コード|認証コード|ワンタイム|二段階認証|2段階認証|２段階認証|多要素|\b(?:otp|2fa|mfa|one[- ]time)\b/i;

/** run 作成時にソースのヒントを抽出して runs/<run>/source.md に保存する（run の間は固定） */
export function writeSourceHints(runDir: string, dirs: string[] = config.sourceDirs): string {
  const md = dirs.length ? extractSourceHints(dirs) : "";
  if (md) fs.writeFileSync(path.join(runDir, "source.md"), scrub(md));
  return md;
}

function readRunFile(runDir: string, name: string): string {
  const f = path.join(runDir, name);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
}
