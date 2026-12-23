import { appUseKey, enterApp, leaveApp } from "./app-reset.ts";
import type { Healed } from "./heal.ts";
import fs from "node:fs";
import path from "node:path";
import { expect, type Browser, type BrowserContext, type Dialog, type Download, type ElementHandle, type Frame, type Locator, type Page, type Request } from "@playwright/test";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { appLocation, config, hashRoute } from "./config.ts";
import { fmtMs, LocatorZ, q, toCli, toCode, toLocator, waitMs, type LocatorSpec } from "./locator.ts";
import type { EventLog } from "./events.ts";
import type { DialogRecord, RecordedStep, Scenario, ToolCall } from "./schema.ts";
import { BRIDGE_KINDS, BRIDGE_LABEL, bridgeComment, bridgesOf } from "./bridge.ts";
import { ID_SEGMENT, isScreenUrl, loadScreenMap, recordSteps, urlPattern, type MapDiff } from "./screen-map.ts";
import { closeWithin, deleteSeed, getSeed, interruptClicks, interruptTrigger, type Interrupt, listSeeds, saveSeed, SEED_NAME, seedCallCode, seedClash, seedIsUser, seedLoginHere, seedLogsOut, type Seed } from "./seeds.ts";
import { findLogout, pressLogout } from "./logout.ts";
import { isLoginScreen } from "./auth-gate.ts";
import { acquireLogin, loginKey, loginLabel, releaseLogin, seedIsExclusive } from "./login-lock.ts";
import { otpCodes, otpSource, waitOtp } from "./otp.ts";
import { MissingSecretError, refOf, resolveSecret, scrub, secretName, valueCode } from "./secrets.ts";

/**
 * 探索用のブラウザツール群。公式 MCP との違い（トークン節約・精度のための工夫）:
 * - act/check の結果は「画面全体」ではなく「操作前後のアクセシビリティツリー差分」だけを返す
 * - snapshot は scope で範囲を絞れる。全文はファイルに保存し、LLM には上限付きで返す
 * - act は一致が1件のときだけ実行し、複数一致なら候補を返して絞り込ませる（誤操作を防ぐ）
 * - 成功した操作・検証は Playwright コードとしてハーネス側で記録する（LLM に書き直させない）
 * - スクリーンショットは人間向け（ダッシュボード）にだけ保存し、LLM には送らない
 *
 * 新しいタブ・ウィンドウ・ダイアログ・iframe:
 * - 操作で開いたページは開いた順に page1, page2 … と名付け、自動でそちらに切り替える（tab で切り替え・クローズ）。
 *   閉じたら開いた元のページに戻る。記録するコードは waitForEvent('popup') / waitForEvent('close') を含む
 * - ダイアログ（alert / confirm / prompt / beforeunload）には、それを出す操作の dialog 指定で応答する（未指定は dismiss。
 *   Playwright の既定と同じ）。記録するコードは操作の前に page.once('dialog', …) を置く。文言は check dialog_message で検証
 * - iframe の中の要素はロケーターの frame で指定する（コードは contentFrame()）。snapshot には iframe の中も載せる
 *
 * ファイル（アップロード・ダウンロード）とドラッグ＆ドロップ:
 * - upload: ファイル入力（input[type=file]）なら setInputFiles、ボタンなどならファイル選択ダイアログ（filechooser）を待って渡す。
 *   ファイルのパスはプロジェクト直下からの相対パス（生成テストもプロジェクト直下で実行するので同じパスで動く）
 * - drag: 要素を to の要素へドラッグ＆ドロップする（dragTo）
 * - ダウンロード: 操作中に始まったダウンロードを自動で捕まえ、開いた順に download1, download2 … と名付けて保存する。
 *   記録するコードは操作の前に waitForEvent('download') を置く。ファイル名・中身は check download_name / download_contains で検証
 */

const Intent = z
  .string()
  .default("")
  .describe("今なにをしようとしているか（人間が読む。日本語で1文）。省略すると操作の内容から作る。操作から意図が読み取れないときだけ書く");
const Step = z.number().int().describe("仕様の手順番号（1始まり）。前提条件を満たすための操作は 0");
const DialogResponse = z
  .enum(["accept", "dismiss"])
  .optional()
  .describe("この操作でダイアログ（confirm / prompt / alert）が出たときの応答。省略時は dismiss（キャンセル）");
const PromptText = z.string().optional().describe("prompt ダイアログに入力する文字列（指定すると dialog=accept）");
const PAGE_NAME = /^page\d*$/;

export const GotoInput = z.object({
  path: z.string().describe("baseURL からの相対パス（例: /login）"),
  direct: z
    .boolean()
    .optional()
    .describe("仕様が URL を直接開くと書いている手順で true。手順の途中で、今の画面に同じ行き先のリンクがあると goto は断られる（リンクを act click で押す）"),
  dialog: DialogResponse,
  prompt_text: PromptText,
  step: Step,
  intent: Intent,
});
export const SnapshotInput = z.object({
  scope: LocatorZ.optional().describe("範囲を絞る要素（例: main, form, 特定の article）。省略時は body（iframe の中も含む）"),
  intent: Intent,
});
export const ProbeInput = z.object({ target: LocatorZ, intent: Intent });
export const NavInput = z.object({
  to: z
    .enum(["back", "forward", "reload", "offline", "online"])
    .describe("back = ブラウザの「戻る」、forward = 「進む」、reload = 再読み込み、offline / online = 通信を切る / 戻す（オフラインでの動きを確かめる手順）"),
  arrive: z.string().optional().describe("（指定しない。記録したときに着いた画面で、リプレイが同じ画面に着いたかを確かめるのに使う）"),
  dialog: DialogResponse,
  prompt_text: PromptText,
  step: Step,
  intent: Intent,
});
export const ActInput = z.object({
  target: LocatorZ.optional().describe("操作する要素。press だけは省略でき、そのときはフォーカスのある所にキーを送る（Escape でモーダルを閉じる、ショートカットなど）"),
  action: z.enum(["click", "dblclick", "rightclick", "fill", "type", "press", "select", "check", "uncheck", "hover", "upload", "drag", "seek"]),
  value: z
    .string()
    .optional()
    .describe(
      "fill の入力値 / type の文字列（1 文字ずつキーを打つ。入力欄でない要素への数字の打鍵や、先頭文字の連続入力で選ぶ一覧に）/ press のキー / select の選択肢（value または表示ラベル）/ upload のファイル（プロジェクト直下からの相対パス。複数はカンマ区切り）/ " +
        "seek の探す文字（canvas のマップなど要素の無い部品で、矢印キーでカーソルを動かし、お知らせ（aria-live）に出る位置がこの文字になるまで進める）",
    ),
  to: LocatorZ.optional().describe("drag のドロップ先の要素"),
  dialog: DialogResponse,
  prompt_text: PromptText,
  step: Step,
  intent: Intent,
});
export const CheckInput = z.object({
  kind: z.enum([
    "visible", "hidden", "contains_text", "has_text", "has_value", "count", "url_contains", "title_contains", "dialog_message", "page_closed",
    "download_name", "download_contains",
  ]),
  target: LocatorZ.optional().describe("url_contains / title_contains / dialog_message / page_closed / download_* 以外では必須"),
  value: z
    .string()
    .optional()
    .describe(
      "期待値（count は数値文字列、dialog_message は直前のダイアログの文言に含まれる文字列、page_closed は閉じたはずのページ名 page1 など、" +
        "download_name / download_contains は直前のダウンロードのファイル名 / 中身（テキスト）に含まれる文字列）",
    ),
  not: z
    .boolean()
    .optional()
    .describe(
      "否定の検証（含まれない・一致しない）。contains_text / has_text / has_value / url_contains / title_contains / download_name / download_contains で使える（visible の否定は hidden）",
    ),
  step: Step,
  expected: z.number().int().optional().describe("この検証が対応する期待結果の番号（1始まり）"),
  intent: Intent,
});
export const TabInput = z.object({
  name: z.string().regex(PAGE_NAME).optional().describe("切り替える（close なら閉じる）ページ。page = 最初のページ、page1, page2 … = 開いた順。省略すると一覧"),
  close: z.boolean().optional().describe("そのページを閉じる"),
  new: z
    .boolean()
    .optional()
    .describe(
      "同じブラウザに新しいタブ（空白のページ）を開いて切り替える。ログイン状態（cookie）・localStorage は共有し、sessionStorage は共有しない（利用者が新しいタブを開くのと同じ）。" +
        "開いたタブで開く画面は goto で開く（URL を打って開くのと同じ）。タブを閉じて開き直す手順は、tab --new の後に元のタブを tab <page> --close で閉じる",
    ),
  user: z
    .string()
    .regex(SEED_NAME)
    .optional()
    .describe("別のブラウザ（ログイン状態を共有しない）を開き、この seed の利用者としてログインして、そのページに切り替える。2 人の利用者を同時に動かす手順で使う"),
  step: Step.optional(),
  intent: Intent,
});
/** 1 回の wait で待てる秒数（CLI のコマンドがエージェントのシェルの制限時間内に返るように）。長い待ちは続けて呼ぶ（記録は 1 つにまとまる） */
export const WAIT_MAX_SEC = 90;
export const WaitInput = z.object({
  seconds: z
    .number()
    .positive()
    .max(3600)
    .describe(`待つ秒数。探索では 1 回 ${WAIT_MAX_SEC} 秒まで（長い待ちは続けて呼ぶ。続けた wait は記録が 1 つにまとまる）`),
  step: Step,
  intent: Intent,
});
export const UseSeedInput = z.object({
  name: z.string().regex(SEED_NAME).describe("seed 名（begin に一覧が出る）"),
  fresh: z.boolean().optional().describe("（互換のため残している。seed は毎回操作を再生して適用する）"),
  step: Step.optional().describe(
    "手順の途中で seed を再生するとき（「鈴木でログインし、…」のような利用者の切り替え）の手順番号。省略時は前提として最初に1回だけ使える",
  ),
  intent: Intent,
});
export const SaveSeedInput = z.object({
  name: z.string().regex(SEED_NAME).describe("seed 名（英数字。例: login, cart）"),
  covers: z.array(z.string()).min(1).describe("この状態が満たす前提条件（仕様の文言。例: ログイン済み）"),
  intent: Intent,
});
/**
 * 二段階認証の確認コード（TRAILCACHE_OTP の取得元から取る。seed-login と探索担当が使い、再生・生成テストでは毎回新しいコードを取る）。
 * mark: ログインボタンを押す前に、受信箱の今の中身を覚える / fill: 新しく届いたコードを入力欄に入れて送る
 */
export const OtpInput = z.object({
  phase: z.enum(["mark", "fill"]).describe("mark: ログインボタンを押す前に受信箱の今の中身を覚える / fill: 押した後、新しく届いたコードを入れて送る"),
  user: z.string().describe("受信箱の宛先（ログインに使ったメールアドレスなど。取得元の URL の {user} に入る）"),
  targets: z.array(LocatorZ).optional().describe("確認コードの入力欄（省略すると画面から見つける。桁ごとの欄なら全部）"),
  submit: LocatorZ.optional().describe("送るボタン（省略すると画面から見つける。無ければ Enter）"),
  intent: z.string(),
  step: z.number().int().optional(),
});

export const ResumeReplayInput = z.object({
  skip: z.number().int().min(0).default(0).describe("代わりの操作で「前回の残り」の先頭も済ませた場合に飛ばす件数（失敗した操作の代わりは数えない）"),
  intent: Intent,
});
export const BridgeInput = z.object({
  step: z.number().int().min(1).describe("補う手順の番号（仕様どおりの操作が失敗した手順）"),
  kind: z
    .enum(BRIDGE_KINDS)
    .describe("replace: 仕様の操作の代わりに同じ目的の別の操作をする / insert: 仕様に無い操作を足す / skip: 仕様の操作をしない（その画面・要素が無く、無くても先へ進める）"),
  note: z.string().trim().min(1).describe("仕様と画面の違い（仕様は「…」、画面は「…」）"),
  intent: Intent,
});
export const UndoInput = z.object({
  count: z.number().int().min(1).default(1).describe("記録から外す件数（直近から）"),
  intent: Intent,
});

export function toInputSchema(schema: z.ZodType): Anthropic.Beta.Messages.BetaTool.InputSchema {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json as Anthropic.Beta.Messages.BetaTool.InputSchema;
}

/** ツール仕様（API モードの tools 定義と CLI（常駐サーバー）の両方で使う） */
export const browserToolSpecs = [
  { name: "goto", schema: GotoInput, description: "ページを開く。結果としてページ概要（アクセシビリティツリー、上限あり）を返す。" },
  {
    name: "nav",
    schema: NavInput,
    description:
      "ブラウザの「戻る」「進む」「再読み込み」。結果は URL の変化と画面差分。テストコード（goBack / goForward / reload）として記録される。" +
      "仕様が「ブラウザの戻るボタン」「再読み込み」と書いているときに使う（画面の中の「戻る」ボタンは act click）。" +
      "offline / online は通信を切る・戻す（オフラインで投稿して、戻ったら送られる、などの手順）。" +
      "戻る・進むでは着いた画面の URL を確かめるコードも記録する。undo で記録から外した操作で開いた画面に着いたら、テストではその画面を通らないので実行しない。",
  },
  {
    name: "snapshot",
    schema: SnapshotInput,
    description: "現在のページ（または scope 内）のアクセシビリティツリーを取得する。iframe の中も含む。必要なときだけ、範囲を絞って使う。",
  },
  { name: "probe", schema: ProbeInput, description: "ロケーターが何件一致するか、各候補の中身を確認する（操作はしない）。" },
  {
    name: "act",
    schema: ActInput,
    description:
      "要素を操作する。一致が1件のときだけ実行される。結果は URL の変化と画面差分（+追加/-削除された行）。成功した操作はテストコードとして記録される。" +
      "dblclick はダブルクリック。rightclick は右クリック（編集・削除などが右クリックのメニューにだけあるアプリ）。" +
      "press は target を省略するとフォーカスのある所にキーを送る（type も同じく、フォーカスのある所に文字を打つ）。" +
      "新しいタブ・ウィンドウが開いたら自動でそちらに切り替わる。ダイアログが出る操作には dialog（と prompt_text）を指定する。" +
      "upload はファイルを添付（value にパス）、drag は to の要素へドラッグ＆ドロップ。操作でダウンロードが始まったら自動で保存される（check download_name / download_contains で検証）。",
  },
  {
    name: "check",
    schema: CheckInput,
    description: "期待結果を実際に検証する（Playwright の expect）。成功した検証だけがテストのアサーションとして記録される。",
  },
  {
    name: "tab",
    schema: TabInput,
    description:
      "開いているページ（タブ・ウィンドウ）の一覧を見る / 操作するページを切り替える / ページを閉じる / 同じブラウザに新しいタブを開く（new）。切り替え・クローズ・新しいタブは記録される。" +
      "最後に開いているページは閉じられない（閉じると探索が続けられない）。タブを閉じて開き直す手順は、先に new で新しいタブを開いてから元のタブを閉じる。",
  },
  {
    name: "wait",
    schema: WaitInput,
    description:
      "何もせずに時間が経つのを待つ。仕様が時間の経過そのものを求める手順（「70 秒待つ」「放置してログインを切らす」）だけに使う（表示を待つのには使わない。act・check は自動で待つ）。" +
      "テストには waitForTimeout として記録され、テストの制限時間は待つ分だけ延びる。",
  },
  {
    name: "use-seed",
    schema: UseSeedInput,
    description:
      "前提条件を満たす検証済みの操作（seed）を再生してから始める（LLM なし。ログインし直すので、ほかの探索・テストとログイン状態を共有しない）。操作を記録する前に1回だけ使える。生成テストも同じ seed を使う。" +
      "step を付けると手順の途中でも再生できる（手順の中で別の利用者としてログインするとき。テストには seeds['<name>'](page) の呼び出しとして記録される）。" +
      "ログイン後の画面が別ウィンドウで開く seed では、再生の後はそのウィンドウが最初のページ（page）になる。",
  },
  {
    name: "save-seed",
    schema: SaveSeedInput,
    description:
      "前提条件を満たした今の状態を seed として保存し、後続のシナリオで再利用できるようにする。それまでに記録した操作がすべて前提（step: 0）のときだけ使える。" +
      "操作で開いた別ウィンドウ（ログイン後の業務の画面など）を操作中でもよい。その場合、以降はそのウィンドウが最初のページ（page）になる。",
  },
  {
    name: "otp",
    schema: OtpInput,
    description:
      "二段階認証の確認コードを、設定された取得元（TRAILCACHE_OTP）から取って入れる。受信箱を開いてコードを読む操作は記録しない（テストが受信箱の並びや表示に依存して壊れる）。" +
      "ログインボタンを押す前に phase=mark、押した後の確認コードの画面で phase=fill（入力欄と送るボタンは省略すると画面から見つける）。" +
      "テストには otp.codes / otp.fill の呼び出し（tests/seeds/index.ts の otp）として記録され、実行のたびに新しいコードを取る。",
  },
  {
    name: "resume-replay",
    schema: ResumeReplayInput,
    description:
      "リプレイからの引き継ぎ中と edit の後だけ使える。失敗した操作の代わり（差し替え・挿入する操作）が成功した後に呼ぶと、前回の残りの操作を LLM なしで再生する（成功したものは記録される）。" +
      "途中で失敗したらそこで止まり、失敗した操作と今の画面を返す（その代わりを済ませたら、もう一度呼ぶ）。",
  },
  {
    name: "bridge",
    schema: BridgeInput,
    description:
      "（TRAILCACHE_BRIDGE=1 のときだけ）仕様の不備で手順が仕様どおりに実行できないとき、その手順を補って続きの手順も探索する。先に仕様どおりの操作を試して失敗している必要がある。" +
      "宣言の後、同じ step の操作が「補った操作」として記録される（skip は操作しない）。補った手順は mismatch になり、finish は mismatch（feasible にはできない）。",
  },
  {
    name: "undo",
    schema: UndoInput,
    description:
      "直近に記録された操作・検証を記録から外す（試行錯誤で行った誤った操作をテストに残さないため）。ブラウザの状態は戻らない。途中の操作だけを直すときは edit を使う。",
  },
] as const;

export const browserToolDefs: Anthropic.Beta.Messages.BetaTool[] = browserToolSpecs.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: toInputSchema(t.schema),
}));

export interface ToolOutcome {
  text: string;
  ok: boolean;
}

/** 1回の操作（goto / act / tab close）で起きたこと */
/** 見えている見出し（ダイアログの中かどうか付き）。押す前と後で比べ、操作で現れた見出しを処理の終わりの目印にする */
interface Heading {
  name: string;
  inDialog: boolean;
}
async function visibleHeadings(page: Page): Promise<Heading[]> {
  return page
    .evaluate(() => {
      const out: { name: string; inDialog: boolean }[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, [role=heading]"))) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden" || el.closest("[aria-hidden=true]")) continue;
        const name = (el.getAttribute("aria-label") ?? el.innerText ?? "").replace(/\s+/g, " ").trim();
        if (name) out.push({ name, inDialog: !!el.closest("dialog, [role=dialog], [role=alertdialog]") });
      }
      return out;
    })
    .catch(() => [] as Heading[]);
}

/**
 * 処理中を示す表示（「送信中…」「保存中」「Loading」など）の文言。お知らせの領域（role=status・aria-live・aria-busy）だけを見る。
 * 送った直後に仮に出す表示（楽観的な表示）は、サーバーの応答で消えたり置き換わったりする。テストがその前に確かめると、
 * サーバーが受け付けた結果ではなく仮の表示を見てしまうので、操作の直後に出て後で消えたものを待つ
 */
const BUSY_TEXT = /^(?:送信中|保存中|読み込み中|処理中|更新中|アップロード中|削除中|sending|saving|loading|processing|uploading|updating|deleting)(?![a-z])/i;
/**
 * 押す（Enter を送る）と必ず新しいタブ・ウィンドウを開く要素か: target="_blank" のリンク、formtarget / target が _blank のフォームの送信。
 * 新しいページは押した直後に作られるが、負荷が高いと操作の後の短い待ちに間に合わないことがある（開いたページに切り替わらず、
 * 「少し後に開いた」扱いになる）。こう分かる要素だけ、開くのを待つ。名前付きの target（frameset のフレームなど）は、
 * 既にある枠に開くことがあるので含めない
 */
/** 探索・再生でのページの既定の待ち時間 */
const PAGE_TIMEOUT_MS = 5_000;

async function opensNewWindow(loc: Locator): Promise<boolean> {
  return loc
    .evaluate((el) => {
      const blank = (t: string | null | undefined) => (t ?? "").trim().toLowerCase() === "_blank";
      const link = el.closest("a[href], area[href]");
      if (link) return blank(link.getAttribute("target"));
      const submit = el.closest("button, input");
      if (!(submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement) || !submit.form) return false;
      if (!["submit", "image"].includes(submit.type)) return false;
      return blank(submit.getAttribute("formtarget") ?? submit.form.getAttribute("target"));
    }, undefined, { timeout: 2_000 })
    .catch(() => false);
}

async function busyStatusTexts(page: Page): Promise<string[]> {
  if (page.isClosed()) return [];
  const texts = await page
    .evaluate(() => {
      const out: string[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>("[role=status], [role=progressbar], [aria-busy=true], [aria-live]"))) {
        const t = (el.innerText ?? "").replace(/\s+/g, " ").trim();
        if (t && t.length <= 30) out.push(t);
      }
      return out;
    })
    .catch(() => [] as string[]);
  return [...new Set(texts.filter((t) => BUSY_TEXT.test(t)))];
}

/** ダイアログの名前（aria-label、aria-labelledby の文言）。dialog 要素の中で計算する（page.evaluate / handle.evaluate で使う） */
const DIALOG_NAME = `(d) => {
  const by = (d.getAttribute("aria-labelledby") || "").split(/\\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ");
  return (d.getAttribute("aria-label") || by || "").replace(/\\s+/g, " ").trim();
}`;
/** いま見えているダイアログ（role=dialog / alertdialog・開いている dialog 要素）の名前 */
async function openDialogNames(page: Page): Promise<string[]> {
  return page
    .evaluate(`(() => {
      const nameOf = ${DIALOG_NAME};
      return [...document.querySelectorAll("[role=dialog], [role=alertdialog], dialog[open]")]
        .filter((d) => d.getBoundingClientRect().width > 0)
        .map(nameOf);
    })()`)
    .then((r) => r as string[], () => [] as string[]);
}

/** 要素が入っているダイアログ（role=dialog / alertdialog・dialog 要素）と、その名前。ダイアログの外なら null */
async function dialogAround(loc: Locator): Promise<{ name: string; handle: ElementHandle } | null> {
  const h = await loc
    .evaluateHandle((el) => el.closest("[role=dialog], [role=alertdialog], dialog"), undefined, { timeout: 1_000 })
    .catch(() => null);
  const handle = h?.asElement();
  if (!handle) {
    await h?.dispose().catch(() => {});
    return null;
  }
  const name = (await handle.evaluate(new Function("d", `return (${DIALOG_NAME})(d);`) as (d: Element) => string).catch(() => "")) ?? "";
  return { name, handle: handle as ElementHandle };
}

/** 要素の文言（aria-label・入力欄の値・表示文字）。ページから外れていれば null */
async function labelOf(h: ElementHandle): Promise<string | null> {
  return h
    .evaluate((el) => {
      if (!el.isConnected) return null;
      const e = el as HTMLElement;
      const text = e.getAttribute("aria-label") ?? (e instanceof HTMLInputElement ? e.value : e.innerText) ?? "";
      return text.replace(/\s+/g, " ").trim();
    })
    .catch(() => null);
}

interface OpEffects {
  /** 開いたページ（event: popup = 開いた元のページの popup イベント、page = コンテキストの page イベント） */
  opened: { name: string; opener: string; event: "popup" | "page" }[];
  /** 閉じたページ */
  closed: string[];
  dialogs: DialogRecord[];
  /** 始まったダウンロード（変数名・保存先） */
  downloads: { name: string; page: string; filename: string; file: string }[];
}

/** 記録したコードの組み立て材料（check dialog_message で、操作のコードを文言を取っておく形に書き換えるため） */
interface CodeParts {
  /** 操作したページの変数名 */
  pv: string;
  /** 操作そのもののコード（1行） */
  action: string;
  fx: OpEffects;
  /** ダイアログの文言を取っておく変数名（check dialog_message が使う） */
  capture?: string;
  /** 操作が終わった後に確かめるコード（戻る・進むで着いた画面の URL） */
  after?: string;
}

export class BrowserSession {
  /** 操作対象のページ（新しいタブ・ウィンドウが開くとそちらに切り替わる） */
  page!: Page;
  private context!: BrowserContext;
  readonly steps: RecordedStep[] = [];
  /** use-seed で適用した seed 名 */
  seed?: string;
  /** 訪れた URL → ページタイトル（画面マップに使う） */
  readonly titles = new Map<string, string>();
  failedAttempts = 0;
  /** 同じ手順・期待結果で続けて失敗した回数（「手順3」「期待結果2」→ 回数）。成功すると消える。上限で試行錯誤を止める */
  readonly stalls = new Map<string, number>();
  /** 期待結果番号 → 最後に失敗した check（仕様どおりの検証）。finish で mismatch としたとき、テストに残す */
  readonly failedChecks = new Map<number, { code?: string; actual: string; afterSeq: number }>();
  /**
   * 手順番号 → 最後に失敗した、その手順の操作・検証（補いの証拠）。仕様の対象の要素が無かった act は、その対象があるかの検証（literal）を添える。
   * bridge で補いを宣言するときに使う
   */
  readonly failedSteps = new Map<number, { literal?: string; actual: string }>();
  /** リプレイ（記録済みの操作の再生）の実行中。再生と自己修復の失敗は、探索担当の試行錯誤ではないので数えない */
  replaying = false;
  /** 実行中の check が組み立てたコード（失敗しても残すため） */
  private tryCode?: string;
  /** リプレイが途中で失敗し、LLM / エージェントに引き継いだか */
  handedOff = false;
  /** リプレイで記録したステップの seq（引き継ぎ前の再生と resume-replay の再生。それ以外は LLM / エージェントの操作） */
  readonly replayedSeqs = new Set<number>();
  /** リプレイ中に LLM なしで対象を置き換えて成功した操作（src/heal.ts） */
  readonly healed: Healed[] = [];
  /** 引き継ぎ中の残りの操作の再生（src/replay.ts が設定する）。残りが無くなったら undefined */
  resume?: { remaining(): number; /** まだ再生していない操作（代わりが済んでいない操作を含む） */ pending(): ToolCall[]; /** 残りを再生（または skip）するまで、実現可能で finish させない */ mustFinish?: boolean; run(skip: number): Promise<ToolOutcome> };
  /**
   * ページの変数名 → undo で記録から外した操作でだけ開いた画面（URL パターン）。外した画面移動はブラウザの履歴に残るが、
   * テストとリプレイは記録した操作だけを行うので、その画面を通らない。戻る・進むでここに着いたら、テストでは戻り先が変わる
   */
  private readonly undoneScreens = new Map<string, Set<string>>();
  private currentCall?: ToolCall;
  private seq = 0;
  private shotSeq = 0;
  readonly tracePath: string;
  /** トレースを残すか（秘密の値を入力したセッションは残さない） */
  get keepsTrace(): boolean {
    return !this.secretUsed;
  }
  /** 秘密の値（env:NAME）を入力した。トレースは、その時点で止めて残さない */
  private secretUsed = false;
  readonly shotsDir: string;

  // ---- ページ（タブ・ウィンドウ）とダイアログ ----
  /** ページ → 変数名（page, page1, page2 …）。閉じたページも残す */
  private readonly names = new Map<Page, string>();
  private readonly openers = new Map<Page, Page>();
  /** 開いた元のページの popup イベントで捕まえたページ（記録するコードを waitForEvent('popup') にする） */
  private readonly popups = new WeakSet<Page>();
  private pageSeq = 0;
  /**
   * 開いた操作が記録に無いページ（記録の外で開いた・開いた操作を undo で外した）。
   * テストのコードには変数の宣言が無いので、このページへの操作は記録しない（切り替え・操作を断る）
   */
  private readonly undeclared = new Set<string>();
  /** 今の操作中に開いたページ */
  private openedDuringOp: Page[] = [];
  /** 直前の act を始めた時刻（一時的なお知らせの履歴をそこから見る） */
  private lastActAt = 0;
  /** 最後に入力欄を変えた（fill・type・select など）時刻と、対象アプリに書き込みの要求（GET・HEAD・OPTIONS 以外）を送った時刻 */
  private lastEditAt = 0;
  private lastWriteAt = 0;
  /** 保存された値を確かめるために開いたページ（記録・タブの切り替えの対象にしない） */
  private quietPage = false;
  private savedSeq = 0;
  /** 応答待ちの fetch / XHR と、始まった時刻（操作で始まった通信が終わるのを待つため） */
  private pendingFetches = new Map<Request, number>();
  /** 最後に fetch / XHR が始まった時刻（押した操作で通信が始まったかを見る） */
  private lastFetchAt = 0;
  /** 今の操作中に表示されたダイアログ */
  private dialogLog: DialogRecord[] = [];
  /** 今の操作でのダイアログへの応答（act / goto の dialog 指定） */
  private dialogPolicy?: { response: "accept" | "dismiss"; text?: string };
  private dialogVarSeq = 0;
  /** 今の操作中に始まったダウンロード */
  private downloadsDuringOp: { page: Page; download: Download }[] = [];
  private downloadSeq = 0;
  /** ダウンロードの変数名 → 保存先（check download_* が使う） */
  private readonly downloadFiles = new Map<string, { filename: string; file: string }>();
  /** upload でファイル選択ダイアログを使ったときの変数名の連番 */
  private chooserSeq = 0;
  private readonly codeParts = new Map<number, CodeParts>();
  /** ページごとの直近のアクセシビリティツリー（ウィンドウが閉じて元のページに戻ったときの差分に使う） */
  private readonly lastAria = new WeakMap<Page, string>();
  /** 画面全体のスナップショットが打ち切られた画面（URL のパターン）。次からは main だけを取る */
  private readonly heavyPages = new Set<string>();
  /** main だけでも打ち切られた画面。次からは画面全体の取得をせず、ダイアログだけを知らせる */
  private readonly veryHeavyPages = new Set<string>();
  /** 許可していない別ドメインへの移動として止めた宛先（オリジン） */
  readonly blockedNavigations = new Set<string>();

  // ---- 探索担当に見せた画面 ----
  /**
   * 今の呼び出しの結果が、そのまま探索担当（LLM / エージェント）に見える。呼ぶ側（CLI のコマンド・API 直結の探索）が立てる。
   * リプレイ・seed の再生・クロール・batch の途中の行（結果を先頭だけに切る）では立てない
   */
  presenting = false;
  /** execute の入れ子の深さ（use-seed・resume-replay の中の操作は、結果が探索担当に見えない） */
  private depth = 0;
  /**
   * 探索担当に見せた画面（ページの変数名 + URL → そのとき見せた状態のアクセシビリティツリー）。
   * 前に見せた画面に戻ったら、その画面を前に見せたときからの変化だけを返す（メニュー → X → 戻る → メニュー で、メニューを 2 回渡さない）
   */
  private readonly seen = new Map<string, string>();
  /** この呼び出しの結果が探索担当に見えるか */
  private get shows(): boolean {
    return this.presenting && this.depth === 1 && !this.replaying;
  }
  private seenKey(): string {
    return `${this.pageVar} ${this.urlPath()}`;
  }
  /** 今の画面を、探索担当に見せたものとして覚える（取得が終わらなかった画面は覚えない） */
  private remember(snap: string): void {
    if (this.shows && !snap.startsWith(SNAP_FAILED)) this.seen.set(this.seenKey(), snap);
  }

  constructor(
    private readonly browser: Browser,
    private readonly opts: {
      runDir: string;
      scenarioId: string;
      events: EventLog;
      baseURL: string;
      /**
       * 入力してよい値か（ログインの seed を作る仕事で、渡された利用者名・パスワード以外を試させないため）。
       * false を返した値の fill / type は実行しない
       */
      fillGuard?: (value: string) => boolean;
      /**
       * goto で開いてよい場所か（ログインの seed を作る仕事で、ログイン画面の URL を推測して開き続けさせないため）。
       * 断るときは理由の文を返す（goto は実行しない）。画面のリンク・ボタン（act）での移動は制限しない
       */
      gotoGuard?: (path: string) => string | undefined;
      /**
       * 同じ利用者をほかの処理が使っているとき（TRAILCACHE_EXCLUSIVE_LOGIN=1）、空くのを待つ時間。既定 90 秒
       * （探索担当のコマンドは長く待てないので、待ち切れなければ「使用中」を返してやり直させる）。機械の処理（クロールなど）は長く待つ
       */
      loginWaitMs?: number;
      /**
       * save-seed で保存した seed を、テストと同じ seed の関数を Playwright で実行して確かめる（src/generator.ts の verifySeedFunction）。探索のセッションに渡す。
       * 確かめられなければ save-seed を断り、seed を元に戻す。ログインの seed を作る仕事は finish で確かめるので渡さない
       */
      verifySeed?: (name: string) => Promise<{ ok: boolean; reason?: string }>;
    },
  ) {
    this.tracePath = path.join(opts.runDir, "traces", `${opts.scenarioId}.zip`);
    this.shotsDir = path.join(opts.runDir, "shots", opts.scenarioId);
    fs.mkdirSync(this.shotsDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.tracePath), { recursive: true });
  }

  async start(): Promise<void> {
    this.context = await this.browser.newContext({ baseURL: this.opts.baseURL, viewport: { width: 1280, height: 800 } });
    await this.prepareContext(this.context);
    await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    this.names.clear();
    this.pageSeq = 0;
    this.page = await this.context.newPage();
    this.adopt(this.page, "page");
    this.context.on("page", (p) => {
      if (this.names.has(p) || this.quietPage) return;
      this.adopt(p, `page${++this.pageSeq}`);
      this.openedDuringOp.push(p);
    });
    // このブラウザが開いている間は、ほかの処理がアプリのデータを初期化しない（初期化の途中なら、終わるのを待つ）
    await enterApp(this, { key: appUseKey(this.opts.runDir, this.opts.scenarioId), label: `${this.opts.scenarioId}@${path.basename(this.opts.runDir)}` });
  }

  /**
   * seed を再生した直後のページの様子: どの seed か・そのとき出ていたダイアログ・その後の（ダイアログの外の）操作の数・
   * ダイアログの中を押した記録（案内を閉じたと分かったら、まとめて「テストに書かない」にする）
   */
  private afterSeed = new Map<Page, { seed: string; dialogs: string[]; actions: number; inDialog: { seq: number; dialog: string }[] }>();

  /** 別の利用者用に開いたブラウザ（tab --user。ログイン状態を共有しない） */
  private extraContexts: BrowserContext[] = [];

  /** コンテキストの共通の準備: 許可したオリジンへの限定・お知らせの記録・ダイアログ・通信の追跡 */
  private async prepareContext(ctx: BrowserContext): Promise<void> {
    const origin = new URL(this.opts.baseURL).origin;
    const allowed = new Set([origin, ...config.allowedOrigins]);
    // 探索範囲を対象アプリ（と許可したオリジン）に限定する（外部決済などへは出ない）
    await ctx.route(
      (url) => !allowed.has(url.origin),
      (route) => {
        // 画面ごと止めた移動（未ログインで別ドメインの IdP に飛ばされたなど）は、案内できるよう宛先を覚える
        // （iframe の中の移動は除く。埋め込みの外部ウィジェットは画面の移動ではない）
        const req = route.request();
        try {
          if (req.isNavigationRequest() && !req.frame().parentFrame()) this.blockedNavigations.add(new URL(req.url()).origin);
        } catch {}
        return route.abort("blockedbyclient");
      },
    );
    // 数秒で消えるお知らせ（トースト）の文言を、ページの中で覚えておく（LLM が次の操作を考える間に消えるので）
    await ctx.addInitScript({ content: WATCH_LIVE_REGIONS });
    // ダイアログはコンテキストで受ける（開いた直後のページが出すダイアログも取りこぼさない）
    ctx.on("dialog", (d) => void this.onDialog(d.page() ?? this.page, d));
    ctx.on("request", (r) => {
      if (["fetch", "xhr"].includes(r.resourceType())) this.pendingFetches.set(r, (this.lastFetchAt = Date.now()));
      if (["GET", "HEAD", "OPTIONS"].includes(r.method())) return;
      try {
        if (new URL(r.url()).origin === origin) this.lastWriteAt = Date.now();
      } catch {}
    });
    const done = (r: Request) => void this.pendingFetches.delete(r);
    ctx.on("requestfinished", done);
    ctx.on("requestfailed", done);
  }

  /** このセッションで最後にログインに使った seed（終わりにログアウトするかを決める） */
  private loginSeed?: string;

  /**
   * 設定（TRAILCACHE_LOGOUT=1 / seed の logoutOnEnd）で選ばれていれば、seed が覚えているログアウトの操作をする（記録には入れない）。
   * 手順の中ですでにログアウトしている・ウィンドウが閉じている・操作が見つからないときは何もしない。戻り値は行った内容（しなければ undefined）
   */
  async logout(o: { force?: boolean } = {}): Promise<string | undefined> {
    const seed = this.loginSeed ? getSeed(this.loginSeed) : undefined;
    this.loginSeed = undefined;
    if (!seed?.logout || !(o.force || seedLogsOut(seed)) || !this.context) return undefined;
    // ログアウトは業務の画面（seed が終わったウィンドウ）にある。操作中のページ → ほかの開いているページの順に探す
    const pages = [this.page, ...this.openPages().filter((p) => p !== this.page)].filter((p) => p && !p.isClosed());
    const saved = this.dialogPolicy;
    this.dialogPolicy = { response: "accept" };
    try {
      for (const p of pages) if (await pressLogout(p, seed.logout.target)) return `seed '${seed.name}' のログアウトの操作をしました`;
      // どのページにもログアウトが無い（ログアウトはメニューの画面にだけある、など）: 操作を見つけた画面（seed の終わりの画面）を開いてから押す
      const main = pages[0];
      if (main && seed.endPath && !(await isLoginScreen(main).catch(() => false))) {
        await main.goto(seed.endPath, { timeout: 10_000 }).catch(() => {});
        if (await pressLogout(main, seed.logout.target)) return `seed '${seed.name}' のログアウトの操作をしました（${seed.endPath} を開いてから）`;
      }
    } finally {
      this.dialogPolicy = saved;
    }
    return undefined;
  }

  /**
   * seed が覚えたログアウトの操作を実際に押して、ログアウトできるか確かめ、結果を seed に残す（seed を作った直後・確かめた直後の、
   * どのみち閉じるセッションで行う）。終わりにログアウトする設定のときだけ押す（既定の動きは変えない）。
   * 戻り値: 確かめた結果の説明（操作を覚えていなければ undefined）
   */
  async verifyLogout(): Promise<string | undefined> {
    const name = this.loginSeed;
    const seed = name ? getSeed(name) : undefined;
    if (!seed?.logout) return undefined;
    if (!seedLogsOut(seed)) return `ログアウトの操作: ${toCli(seed.logout.target)}（見つけただけ。終わりにログアウトするには TRAILCACHE_LOGOUT=1）`;
    const pathOf = (u: string) => {
      try {
        const url = new URL(u);
        return urlPattern(url.pathname + hashRoute(url.hash, false));
      } catch {
        return u;
      }
    };
    const page = this.page;
    const before = page.url();
    const pressed = await this.logout({ force: true }).catch(() => undefined);
    const now = this.page;
    const out = !!pressed && (page.isClosed() || (await isLoginScreen(now).catch(() => false)) || pathOf(now.url()) !== pathOf(before));
    const fresh = getSeed(seed.name);
    if (fresh?.logout) {
      fresh.logout.verified = out;
      saveSeed(fresh);
    }
    const label = toCli(seed.logout.target);
    return out ? `ログアウトの操作: ${label}（押して確かめた）` : `ログアウトの操作: ${label}（押してもログアウトを確かめられなかった。違っていれば seed の logout を書き換える）`;
  }

  /**
   * 利用者を使う番を取る（同じ ID の同時ログインを避ける設定のとき。src/login-lock.ts）。ほかの処理が使っていれば空くまで待ち、
   * 待ち切れなければ断る文を返す。番は stop() で返す
   */
  async holdLogin(key: string): Promise<string | undefined> {
    const got = await acquireLogin(key, this, this.opts.scenarioId, this.opts.loginWaitMs ?? 90_000);
    return got.ok
      ? undefined
      : `利用者 ${loginLabel(key)} は、いま ${got.holder} が使っています（同じ ID で同時にログインしない設定: TRAILCACHE_EXCLUSIVE_LOGIN）。` +
          `${got.holder} が終わる（finish する）のを待ってから、同じコマンドをもう一度実行してください`;
  }

  async stop(): Promise<void> {
    if (this.loginSeed) await this.logout().catch(() => {});
    releaseLogin(this);
    // 秘密の値（env:NAME）を入力したセッションのトレースは残さない（入力の値と入力欄の中身がそのまま記録される）
    if (!this.secretUsed) await this.context.tracing.stop({ path: this.tracePath }).catch(() => {});
    for (const c of this.extraContexts.splice(0)) await c.close().catch(() => {});
    await this.context.close().catch(() => {});
    leaveApp(this);
  }

  /** 実行イベントの記録先（画面マップの更新を map_update として記録する） */
  get events(): EventLog {
    return this.opts.events;
  }

  /** 操作対象のページの、対象アプリ内のパス（対象アプリの外なら undefined） */
  get appPath(): string | undefined {
    if (!this.page) return undefined;
    const p = this.urlOf(this.page);
    return p.startsWith("/") ? p : undefined;
  }

  /** 操作対象のページの画面（アプリ内のパス、または別オリジンの URL。about:blank などは undefined）。ダッシュボードの現在地に使う */
  get screenUrl(): string | undefined {
    if (!this.page) return undefined;
    const p = this.urlOf(this.page);
    return isScreenUrl(p) ? p : undefined;
  }

  /** 操作対象のページの変数名 */
  get pageVar(): string {
    return this.names.get(this.page) ?? "page";
  }

  private adopt(p: Page, name: string): void {
    this.names.set(p, name);
    p.setDefaultTimeout(PAGE_TIMEOUT_MS);
    p.on("popup", (child) => this.popups.add(child));
    p.on("download", (download) => this.downloadsDuringOp.push({ page: p, download }));
    void p.opener().then((o) => o && this.openers.set(p, o), () => {});
  }

  private async onDialog(p: Page, d: Dialog): Promise<void> {
    const type = d.type();
    const policy = this.dialogPolicy;
    // alert は閉じるだけ。それ以外は指定どおり（未指定なら dismiss = Playwright の既定と同じ）
    const response = type === "alert" ? "accept" : (policy?.response ?? "dismiss");
    const text = type === "prompt" && response === "accept" ? policy?.text : undefined;
    this.dialogLog.push({ page: this.names.get(p) ?? "page", type, message: d.message(), response, ...(text !== undefined ? { text } : {}) });
    await (response === "accept" ? d.accept(text) : d.dismiss()).catch(() => {});
  }

  private openPages(): Page[] {
    return [...this.names.keys()].filter((p) => !p.isClosed());
  }

  private pageByName(name: string): Page | undefined {
    return [...this.names].find(([, n]) => n === name)?.[0];
  }

  private async switchTo(p: Page): Promise<void> {
    this.page = p;
    await p.bringToFront().catch(() => {});
  }

  /** 操作の前に呼ぶ。開いたページ・閉じたページ・ダイアログを記録し始める */
  private beginOp(dialog?: "accept" | "dismiss", promptText?: string): Page[] {
    this.openedDuringOp = [];
    this.dialogLog = [];
    this.downloadsDuringOp = [];
    this.dialogPolicy = dialog || promptText !== undefined ? { response: promptText !== undefined ? "accept" : dialog!, text: promptText } : undefined;
    return this.openPages();
  }

  /**
   * 操作の後に呼ぶ。画面が落ち着くのを待ち、開いたページに切り替える（操作したページが閉じたら元のページに戻る）。
   * expectPage: 新しいページを開くと分かっている操作（opensNewWindow）。開くまで待つ（ページの既定の待ち時間まで。開かなければそのまま進む）
   */
  private async endOp(openBefore: Page[], expectPage = false): Promise<OpEffects & { switched?: "opened" | "closed" }> {
    for (const until = Date.now() + PAGE_TIMEOUT_MS; expectPage && !this.openedDuringOp.length && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
    await this.settle();
    const opened = this.openedDuringOp.splice(0);
    for (const p of opened) await p.waitForLoadState("domcontentloaded").catch(() => {});
    const closed = openBefore.filter((p) => p.isClosed());
    const dialogs = this.dialogLog.splice(0);
    this.dialogPolicy = undefined;
    const downloads: OpEffects["downloads"] = [];
    for (const { page: p, download } of this.downloadsDuringOp.splice(0)) {
      const name = `download${++this.downloadSeq}`;
      const filename = download.suggestedFilename();
      const file = path.join(this.opts.runDir, "downloads", this.opts.scenarioId, `${name}-${filename.replace(/[\\/:*?"<>|]/g, "_")}`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await download.saveAs(file);
      this.downloadFiles.set(name, { filename, file });
      downloads.push({ name, page: this.names.get(p) ?? "page", filename, file });
    }
    const fx: OpEffects = {
      opened: opened.map((p) => this.openedInfo(p)),
      closed: closed.map((p) => this.names.get(p)!),
      dialogs,
      downloads,
    };
    const live = opened.filter((p) => !p.isClosed());
    if (live.length) {
      await this.switchTo(live.at(-1)!);
      await this.settle();
      return { ...fx, switched: "opened" };
    }
    if (this.page.isClosed()) {
      const back = this.fallbackPage(this.page);
      if (!back) throw new Error("開いているページがありません（最後のページが閉じました）");
      await this.switchTo(back);
      await this.settle();
      return { ...fx, switched: "closed" };
    }
    return fx;
  }

  /**
   * 開いたページの、記録するコードでの待ち方。開いた元のページに変数があれば、そのページの popup イベントで待つ。
   * 無ければ（seed の中で開いて変数の無いページが開いた、など）コンテキストの page イベントで待つ
   */
  private openedInfo(p: Page): OpEffects["opened"][number] {
    const opener = this.openers.get(p);
    const openerName = opener && this.names.get(opener);
    return { name: this.names.get(p)!, opener: openerName ?? this.pageVar, event: openerName && this.popups.has(p) ? "popup" : "page" };
  }

  /**
   * 操作の外で開いたページ（押してから少し遅れて window.open するボタンなど。操作の後の待ちが終わってから開く）を、
   * 開く原因になった直前の操作の記録に入れる（その操作のコードを、開くのを待つ形に組み直す）。
   * 入れないと、ページに名前（page2）だけが付いて宣言の無いコードが記録され、テストが ReferenceError で落ちる。
   * 戻り値は探索担当への知らせ（無ければ空文字）
   */
  private claimLatePages(): string {
    const late = this.openedDuringOp.splice(0).filter((p) => !p.isClosed());
    if (!late.length) return "";
    const st = [...this.steps].reverse().find((s) => s.kind !== "page" && this.codeParts.has(s.seq));
    const notes: string[] = [];
    for (const p of late) {
      const name = this.names.get(p);
      if (!name) continue;
      if (!st) {
        this.undeclared.add(name);
        notes.push(`新しいページ ${name} が開いていますが、開いた操作が記録にありません（${UNDECLARED_HOW(name)}）`);
        continue;
      }
      const parts = this.codeParts.get(st.seq)!;
      parts.fx.opened.push(this.openedInfo(p));
      st.code = composeCode(parts);
      st.opens = [...(st.opens ?? []), name];
      notes.push(
        `直前の操作の少し後に、新しいページ ${name}（${this.urlOf(p)}）が開きました。記録済みの操作「${parts.action}」に、${name} が開くのを待つコードを足しました。` +
          `${name} を操作するには tab ${name}`,
      );
    }
    return notes.join("\n");
  }

  /**
   * 操作の少し後に開いたページがあれば、記録に入れてそちらに切り替える（seed-login が、ログイン後に別ウィンドウで開く業務の画面を追う）。
   * 切り替えたら true
   */
  async followLatePages(): Promise<boolean> {
    const late = this.openedDuringOp.filter((p) => !p.isClosed());
    if (!late.length) return false;
    this.claimLatePages();
    const target = late.at(-1)!;
    const name = this.names.get(target);
    if (!name || this.undeclared.has(name)) return false;
    await target.waitForLoadState("domcontentloaded").catch(() => {});
    await this.switchTo(target);
    await this.settle();
    // 開く原因になった操作の後は、このページを操作している（seed の再生で、開くのを待って切り替える目印）
    const st = [...this.steps].reverse().find((s) => s.opens?.includes(name));
    if (st) st.pageAfter = name;
    return true;
  }

  /**
   * いま操作しているページを、以降の「最初のページ（page）」にする（seed の終わりで呼ぶ）。
   * ログインすると業務の画面が別ウィンドウで開くアプリでは、seed はそのウィンドウで終わる。テストは page = await seeds['<name>'](page) で
   * そのウィンドウを page として受け取るので、探索の記録も同じ名前にそろえる。
   * seed の中で開いたほかのページ（残ったログイン画面など）はテストに変数が無いので、名前を外す（開いたままだが操作の対象にしない）。
   * keep: seed の再生より前からあったページ（手順の途中の use-seed。シナリオのコードに変数がある）
   */
  private rebindPrimary(keep: Set<Page> = new Set()): void {
    const cur = this.page;
    const wasPrimary = this.names.get(cur) === "page";
    for (const [p, n] of [...this.names]) {
      if (p === cur) continue;
      if (keep.has(p) && (wasPrimary || n !== "page")) continue;
      this.names.delete(p);
      this.undeclared.delete(n);
    }
    this.names.set(cur, "page");
  }

  /** finish の前に呼ぶ: 最後の操作の後に開いたページも記録に入れる */
  flushLatePages(): void {
    this.claimLatePages();
  }

  /** 閉じたページの代わりに操作するページ（開いた元 → 最初のページ → 最後に開いたページ） */
  private fallbackPage(closed: Page): Page | undefined {
    const opener = this.openers.get(closed);
    if (opener && !opener.isClosed()) return opener;
    const open = this.openPages();
    return open.find((p) => this.names.get(p) === "page") ?? open.at(-1);
  }

  async execute(name: string, rawInput: unknown): Promise<ToolOutcome> {
    const late = this.claimLatePages();
    const stallKey = this.replaying ? undefined : stallKeyOf(name, rawInput);
    const stalled = stallKey ? (this.stalls.get(stallKey) ?? 0) : 0;
    // 同じ手順・期待結果で失敗が続いたら、それ以上は実行しない（通るまで試し続けるのを機械で止める）
    if (stallKey && stalled >= STALL_LIMIT * 2)
      return { ok: false, text: `not executed: ${stallKey}は続けて ${stalled} 回失敗したので、これ以上は実行しません。\n${STALL_GUIDE(stallKey)}` };
    this.tryCode = undefined;
    this.depth++;
    let out: ToolOutcome;
    try {
      out = await this.dispatch(name, rawInput);
    } finally {
      this.depth--;
    }
    if (stallKey) this.noteStall(stallKey, name, rawInput as Record<string, unknown>, out);
    if (late) out.text = `${late}\n${out.text}`;
    // 入力欄の中身（パスワードも）がスナップショット・エラーに出る。秘密の値は env:NAME に置き換えて返す
    out.text = scrub(out.text);
    // 引き継ぎ中は、失敗した操作の代わりが成功したら残りを再生できることを思い出させる
    if (out.ok && (name === "act" || name === "check") && this.resume && this.resume.remaining() > 0)
      out.text += `\n（引き継ぎ中: 失敗した操作の代わり（edit 中は差し替え・挿入）が済んだら resume-replay で前回の残り ${this.resume.remaining()} 件を LLM なしで再生できる）`;
    return out;
  }

  /**
   * 手順・期待結果ごとに、続けて失敗した回数を数える。上限に達したら、食い違いとして記録して先へ進むよう結果に添える。
   * 数えるのは「画面が仕様どおりでない」失敗だけ（検証の失敗・要素が無い・タイムアウト）。複数一致や入力の誤りは指定の直し方の問題なので数えない
   */
  private noteStall(key: string, name: string, input: Record<string, unknown>, out: ToolOutcome): void {
    if (out.ok) {
      this.stalls.delete(key);
      return;
    }
    const checkFailed = name === "check" && /check failed/.test(out.text) && !/件に一致（1 件に絞らないと/.test(out.text);
    if (!checkFailed && !/は 0 件一致|Timeout \d+ms exceeded/.test(out.text)) return;
    const expected = Number(input.expected);
    const actual = truncate(scrub(out.text.replace(/^(?:error|not executed): /, "")), 600);
    if (checkFailed && Number.isInteger(expected) && expected >= 1)
      this.failedChecks.set(expected, { ...(this.tryCode ? { code: this.tryCode } : {}), actual, afterSeq: this.steps.at(-1)?.seq ?? 0 });
    // 手順の操作・検証の失敗は、補い（bridge）の証拠として覚える。要素が無かった act は、その対象があるかの検証を添える
    const step = Number(input.step);
    if (key.startsWith("手順") && Number.isInteger(step) && step >= 1) {
      const literal = (name === "act" && /は 0 件一致/.test(out.text)) || checkFailed ? this.tryCode : undefined;
      this.failedSteps.set(step, { ...(literal ? { literal } : {}), actual });
    }
    const n = (this.stalls.get(key) ?? 0) + 1;
    this.stalls.set(key, n);
    // 最初の失敗で、食い違いという終わり方があることを知らせる（ルールの前置きではなく、要るときに出す）
    if (n === 1 && checkFailed && n < STALL_LIMIT)
      out.text +=
        `\n（actual が仕様の値と違うなら、仕様とアプリの食い違い。言い換えて通そうとせず、続けられる手順を進めて finish … mismatch ${key.startsWith("期待結果") ? "--expected-result" : "--step-result"} "${key.replace(/\D/g, "")}:mismatch:仕様は「…」、画面は「…」"。` +
        `この失敗した check がテストに残る。対象の指定が誤りだったなら、正しい対象で 1 回やり直す）`;
    if (n >= STALL_LIMIT) out.text += `\n\n⚠ ${key}は続けて ${n} 回失敗しました（${STALL_LIMIT * 2} 回で、この${key.startsWith("期待結果") ? "期待結果の check " : "手順の操作"}は実行されなくなります）。\n${STALL_GUIDE(key)}`;
  }

  private async dispatch(name: string, rawInput: unknown): Promise<ToolOutcome> {
    const prevCall = this.currentCall;
    rawInput = withIntent(name, rawInput as Record<string, unknown>);
    rawInput = withSecretRef(name, rawInput as Record<string, unknown>);
    this.currentCall = { name, input: { ...(rawInput as Record<string, unknown>) } };
    try {
      // 開いた操作が記録に無いページへの操作は、宣言の無い変数を使うコードになるので記録しない
      if ((name === "goto" || name === "nav" || name === "act" || name === "check" || name === "wait") && this.undeclared.has(this.pageVar))
        return { ok: false, text: `error: 操作中のページ ${this.pageVar} は、開いた操作が記録にありません（${UNDECLARED_HOW(this.pageVar)}）\n${this.pageList()}` };
      switch (name) {
        case "goto":
          return await this.goto(GotoInput.parse(rawInput));
        case "nav":
          return await this.nav(NavInput.parse(rawInput));
        case "snapshot":
          return await this.snapshot(SnapshotInput.parse(rawInput));
        case "probe":
          return await this.probe(ProbeInput.parse(rawInput));
        case "act":
          return await this.act(ActInput.parse(rawInput));
        case "check":
          return await this.check(CheckInput.parse(rawInput));
        case "tab":
          return await this.tab(TabInput.parse(rawInput));
        case "wait":
          return await this.wait(WaitInput.parse(rawInput));
        case "undo":
          return this.undo(UndoInput.parse(rawInput));
        case "bridge":
          return this.bridge(BridgeInput.parse(rawInput));
        case "use-seed":
          return await this.useSeed(UseSeedInput.parse(rawInput));
        case "otp":
          return await this.otp(OtpInput.parse(rawInput));
        case "save-seed":
          return await this.saveSeed(SaveSeedInput.parse(rawInput));
        case "resume-replay": {
          const input = ResumeReplayInput.parse(rawInput);
          if (!this.resume) return { ok: false, text: "引き継ぎ中・edit 中ではないか、再生する残りの操作がありません" };
          return await this.resume.run(input.skip);
        }
        default:
          return { ok: false, text: `unknown tool: ${name}` };
      }
    } catch (err) {
      this.dialogPolicy = undefined;
      const raw = String((err as Error)?.message ?? err);
      // check の失敗は「actual: …」（実際の値）を後ろに付けているので切らない
      const msg =
        err instanceof z.ZodError
          ? `入力が不正: ${err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
          : raw.startsWith("check failed") ? truncate(raw, 1500) : pwErrorText(raw);
      // 操作がタイムアウトしたら、画面を覆っているダイアログ（お知らせ・自動ログアウトの警告など）が無いかを添える
      const blockers = /Timeout \d+ms exceeded/.test(raw) && !this.page.isClosed() ? await this.dialogNote(this.page) : "";
      return { ok: false, text: `error: ${msg}${blockers ? `\n${blockers}` : ""}` };
    } finally {
      this.currentCall = prevCall;
    }
  }

  // ---- tools ---------------------------------------------------------------

  private async goto(input: z.infer<typeof GotoInput>): Promise<ToolOutcome> {
    const refused = this.opts.gotoGuard?.(input.path) ?? (await this.inAppLinkTo(input));
    if (refused) return { ok: false, text: `not executed: ${refused}` };
    const from = this.urlPath();
    const pv = this.pageVar;
    const before = this.beginOp(input.dialog, input.prompt_text);
    await this.page.goto(input.path);
    const fx = await this.endOp(before);
    const parts = this.codeFor(pv, `await ${pv}.goto(${q(input.path)});`, fx);
    const shot = await this.shot("goto");
    this.record({ specStep: input.step, intent: input.intent, kind: "goto", code: composeCode(parts), screenshot: shot, from, ...stepMeta(pv, fx) }, undefined, parts);
    const snap = await this.ariaPage();
    // 前に見せた画面を開き直したら、全体をもう一度渡さず、前に見せたときからの変化だけを返す
    const known = this.shows && !snap.startsWith(SNAP_FAILED) ? this.seen.get(this.seenKey()) : undefined;
    const d = known === undefined ? "" : lineDiff(known, snap);
    const page =
      known === undefined
        ? `page:\n${truncate(forBudget(snap, 2500), 2500)}`
        : d === NO_CHANGE
          ? `page: 前に見た画面（前に見たときから変化なし。全体が要るときは snapshot）`
          : `page（前に見た画面。前に見たときからの変化だけ。全体が要るときは snapshot）:\n${d}`;
    this.remember(snap);
    return { ok: true, text: `url: ${this.urlPath()}\ntitle: ${await this.page.title()}${effectsText(fx, this)}\n${page}${await scrollNote(this.page)}` };
  }

  /**
   * 手順の途中の goto で、今の画面に同じ行き先のリンクがあれば断る理由を返す。
   * URL で開き直すと読み込み直しになり、画面の中の移動で起きる不具合（切り替え前の一覧が残るなど）をテストが確かめられないため。
   * 開始画面を開く goto（手順の操作をまだ記録していない）と、仕様が URL を開くと書く手順（direct）は断らない
   */
  private async inAppLinkTo(input: z.infer<typeof GotoInput>): Promise<string | undefined> {
    if (input.direct || !this.steps.some((s) => (s.specStep ?? 0) >= 1)) return undefined;
    let target: URL;
    try {
      target = new URL(input.path, this.page.url());
    } catch {
      return undefined;
    }
    const key = (u: URL) => `${u.origin}${u.pathname.replace(/\/+$/, "")}${u.search}${u.hash}`;
    const want = key(target);
    const names = await this.page
      .evaluate((want) => {
        const out: string[] = [];
        for (const a of Array.from(document.querySelectorAll("a[href]")) as HTMLAnchorElement[]) {
          const u = new URL(a.href, location.href);
          if (`${u.origin}${u.pathname.replace(/\/+$/, "")}${u.search}${u.hash}` !== want) continue;
          const r = a.getBoundingClientRect();
          if (!r.width || !r.height || getComputedStyle(a).visibility === "hidden") continue;
          const name = (a.getAttribute("aria-label") ?? a.textContent ?? "").replace(/\s+/g, " ").trim();
          if (name) out.push(name);
        }
        return out;
      }, want)
      .catch(() => [] as string[]);
    if (!names.length) return undefined;
    const name = names[0];
    return (
      `今の画面に ${input.path} へのリンク「${name}」があります。手順の中の画面の移動は、利用者と同じく画面のリンク・メニューで行ってください: ` +
      `act click role=link "name=${name}" --step ${input.step ?? "N"}` +
      `${names.length > 1 ? `（同じ名前が複数あれば --within で絞る）` : ""}。` +
      `URL で開き直すと読み込み直しになり、画面の中の移動で起きる不具合をテストが確かめられません。仕様が URL を直接開くと書いている手順だけ goto --direct`
    );
  }

  /** ブラウザの「戻る」「進む」「再読み込み」。画面の中の要素を使わない移動なので、記録の種類は goto と同じ */
  private async nav(input: z.infer<typeof NavInput>): Promise<ToolOutcome> {
    if (input.to === "offline" || input.to === "online") return this.setOffline(input);
    const from = this.urlPath();
    const pv = this.pageVar;
    const label = NAV_LABEL[input.to];
    const before = await this.ariaPage();
    const openBefore = this.beginOp(input.dialog, input.prompt_text);
    if (input.to === "back") await this.page.goBack();
    else if (input.to === "forward") await this.page.goForward();
    else await this.page.reload();
    const fx = await this.endOp(openBefore);
    // 最初に開いた画面からの「戻る」は、ブラウザを開いた直後の空白ページ（about:blank）に出る。利用者には起きない移動なので、元に戻して断る
    if (input.to === "back" && this.page.url() === "about:blank") {
      await this.page.goForward().catch(() => {});
      await this.settle();
      return { ok: false, text: `not executed: ${label}で移る先がありません（最初に開いた画面です）。url: ${this.urlPath()}` };
    }
    let after = await this.ariaPage();
    let to = this.urlPath();
    // 履歴が無いと goBack / goForward は何もしない（エラーにもならない）。何も起きなかった操作をテストに残さない
    if (input.to !== "reload" && to === from && after === before && !fx.dialogs.length) {
      return { ok: false, text: `not executed: ${label}で移る先がありません（履歴がありません）。url: ${to}` };
    }
    let arrived: string | undefined;
    if (input.to !== "reload") {
      // リプレイ: 記録したときと同じ画面に着くか（遅れて描き変わる画面は少し待つ）
      if (input.arrive && urlPattern(this.page.url()) !== input.arrive)
        await this.page.waitForURL((u) => urlPattern(u.href) === input.arrive, { timeout: 5_000 }).catch(() => {});
      arrived = urlPattern(this.page.url());
      to = this.urlPath();
      after = await this.ariaPage();
      const undo = async (why: string) => {
        await (input.to === "back" ? this.page.goForward() : this.page.goBack()).catch(() => {});
        await this.settle();
        return { ok: false, text: `not executed: ${label}で ${to} に着きましたが、${why}\n元の画面に戻しました。url: ${this.urlPath()}` };
      };
      // 探索: undo で記録から外した操作で開いた画面。テストとリプレイはその画面を通らないので、戻り先が変わる
      if (this.undoneScreens.get(pv)?.has(arrived))
        return undo(
          `この画面は undo で記録から外した操作で開いた画面です（ブラウザの履歴には残っていますが、テストではこの画面を通らないので、${label}の行き先が変わります）。` +
            `${label}を使うなら、記録に残る操作（act・goto）でこの画面を開き直してから行ってください。`,
        );
      if (input.arrive && arrived !== input.arrive)
        return undo(`記録したときは ${input.arrive} に着きました（ブラウザの履歴が記録したときと違います）。`);
      if (this.currentCall) this.currentCall = { ...this.currentCall, input: { ...this.currentCall.input, arrive: arrived } };
    }
    const method = input.to === "back" ? "goBack" : input.to === "forward" ? "goForward" : "reload";
    const parts = { ...this.codeFor(pv, `await ${pv}.${method}();`, fx), ...(input.to !== "reload" ? { after: `await expect(${pv}).toHaveURL(${urlRegex(this.page.url(), this.opts.baseURL)});` } : {}) };
    const code = composeCode(parts);
    const shot = await this.shot(input.to);
    this.record({ specStep: input.step, intent: input.intent, kind: "goto", code, screenshot: shot, from, ...stepMeta(pv, fx) }, undefined, parts);
    return this.opReport(`ok: ${code}`, fx, before, from);
  }

  /** 今の画面（within があればその中）にある、指定したロールの要素の名前。リプレイの自己修復が代わりの要素を探すのに使う */
  async roleNames(role: string, within?: LocatorSpec): Promise<string[]> {
    const snap = await this.aria(within ? toLocator(this.page, within).first() : this.page.locator("body"));
    const names: string[] = [];
    for (const line of snap.split("\n")) {
      const m = line.match(/^\s*- ([\w-]+) "((?:[^"\\]|\\.)*)"/);
      if (m && m[1] === role) names.push(m[2].replace(/\\(.)/g, "$1"));
    }
    return names;
  }

  private async snapshot(input: z.infer<typeof SnapshotInput>): Promise<ToolOutcome> {
    const scoped = input.scope ? await toLocator(this.page, input.scope as LocatorSpec).first().ariaSnapshot({ timeout: 3_000 }).catch(() => null) : undefined;
    if (scoped === null) await drainPage(this.page);
    let snap = scoped === undefined ? await this.ariaPage() : (scoped ?? SNAP_FAILED_SCOPE);
    if (scoped === undefined) this.remember(snap);
    // 範囲を絞ると、範囲の外にあるダイアログ（画面を覆うお知らせなど）が見えないので添える
    if (input.scope && !/dialog/.test(JSON.stringify(input.scope))) {
      const dialogs = await this.dialogNote(this.page);
      if (dialogs) snap = `${dialogs}\n${snap}`;
    }
    const file = path.join(this.opts.runDir, "snapshots", this.opts.scenarioId, `${String(++this.shotSeq).padStart(3, "0")}.yml`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, scrub(snap));
    return { ok: true, text: `${this.pageHeader()}url: ${this.urlPath()}\n${truncate(input.scope ? snap : forBudget(snap, 5000), 5000)}${await scrollNote(this.page)}` };
  }

  private async probe(input: z.infer<typeof ProbeInput>): Promise<ToolOutcome> {
    const spec = input.target as LocatorSpec;
    const loc = toLocator(this.page, spec);
    const count = await loc.count();
    // フレームで組んだ画面では、ほかのフレームの一致も 1 回で返す（0 件のときは nearMisses が同じ一覧を含む）
    const elsewhere = count === 0 ? { total: 0, text: await this.nearMisses(spec) } : await this.frameHits(spec);
    const cands = await this.candidates(loc, count);
    const found = count > 0 || /^(?:ほかのフレーム|フレームの中)の一致/m.test(elsewhere.text);
    return {
      ok: found,
      text: `${this.pageHeader()}locator: ${toCode(spec, this.pageVar)}\ncount: ${count}\n${count === 0 ? elsewhere.text : ""}${cands}${count > 0 && elsewhere.text ? `\n${elsewhere.text}` : ""}${found ? "" : await scrollNote(this.page)}`,
    };
  }

  /** 入力する値（env:NAME なら環境変数の中身）。秘密の値を初めて使うとき、トレースを止める（中身が記録されるので残さない） */
  private async secretInput(v: string): Promise<string> {
    const real = resolveSecret(v);
    if (secretName(v) && !this.secretUsed) {
      this.secretUsed = true;
      await this.context.tracing.stop().catch(() => {});
      fs.rmSync(this.tracePath, { force: true });
    }
    return real;
  }

  private async act(input: z.infer<typeof ActInput>): Promise<ToolOutcome> {
    if ((input.action === "fill" || input.action === "type") && input.value && this.opts.fillGuard && !this.opts.fillGuard(input.value))
      return {
        ok: false,
        text:
          "not executed: この仕事では、渡された利用者名・パスワード（と仕様の共通情報にある値）だけを入力できます。別の ID・パスワードを推測して試さないでください。" +
          "渡された値でログインできなければ、save-seed せずに blocked で finish し、--summary に画面の表示を書いてください",
      };
    if (!input.target) return this.pressKey(input);
    let spec = input.target as LocatorSpec;
    const pv = this.pageVar;
    // seed の直後に出る案内のボタンで、seed の再生ですでに閉じてある（テストでは seed の関数が出たら閉じる）: 何もしない
    if (input.action === "click") {
      const closed = await this.closedInterrupt(spec);
      if (closed !== undefined)
        return { ok: true, text: `ok: 案内「${closed}」は seed の再生で閉じてあるので、何もしませんでした（テストでは seed の関数が、案内が出たら閉じます）。次の操作に進んでください` };
    }
    let loc = toLocator(this.page, spec);
    let count = await loc.count();
    // 一覧などのデータが遅れて届く画面では、goto 直後はまだ 0 件のことがある。
    // 生成するテストは Playwright の自動待機で待つので、ここでも少し待ってから数え直す
    if (count === 0) {
      await loc.first().waitFor({ state: "attached", timeout: ACT_APPEAR_TIMEOUT }).catch(() => {});
      count = await loc.count();
    }
    // seed の直後の最初の操作で、押すボタンが無い: 覚えている案内の別のボタン（以前の記録の「スキップ」など）を押そうとしている。案内は seed の再生で閉じてある
    if (count === 0 && input.action === "click" && spec.by === "role" && spec.value === "button") {
      const entry = this.afterSeed.get(this.page);
      const it = entry && entry.actions === 0 ? getSeed(entry.seed)?.interrupts?.[0] : undefined;
      if (it) return { ok: true, text: `ok: ${toCode(spec, pv)} は画面にありません。ログインの直後の案内「${it.dialog}」のボタンとみなし、何もしませんでした（案内は seed の再生で閉じてあります）。次の操作に進んでください` };
    }
    // 部分一致で複数（例: 「ログイン」が「社内SSOでログイン」にも当たる）でも、完全一致なら1件のときはそれを使う
    let narrowedNote = "";
    const exactSpec = count > 1 ? await this.exactIfUnique(spec) : undefined;
    if (exactSpec) {
      narrowedNote = `（部分一致では ${count} 件だったので、完全一致 exact で絞り込みました）`;
      spec = exactSpec;
      loc = toLocator(this.page, spec);
      count = 1;
      // 記録する呼び出し（リプレイで再生する）も完全一致にする
      if (this.currentCall) this.currentCall = { ...this.currentCall, input: { ...this.currentCall.input, target: spec } };
    }
    let locCode = toCode(spec, pv);
    if (count !== 1) {
      // 仕様の対象が画面に無い: 補う（bridge）ときに、その対象があるかの検証としてテストに残す
      if (count === 0 && !this.replaying) this.tryCode = `await expect(${locCode}).toBeVisible();`;
      const hint = count === 0 ? "一致する要素がありません。snapshot で確認してください（iframe の中なら frame を指定）。" : "複数一致。within / exact / name で一意に絞り込んでください。";
      const near = count === 0 ? await this.nearMisses(spec) : "";
      if (/^(?:ほかのフレーム|フレームの中)の一致/m.test(near))
        return { ok: false, text: `not executed: ${locCode} は 0 件一致。この指定では当たりませんが、別のフレームに一致があります。下の一覧から選び、--frame を合わせて指定してください。\n${near}${await scrollNote(this.page)}` };
      return { ok: false, text: `not executed: ${locCode} は ${count} 件一致。${hint}\n${near}${await this.candidates(loc, count)}${count === 0 ? await scrollNote(this.page) : ""}` };
    }
    // 名前の無い要素（role=checkbox だけなど）は、今は1件でも、テストでは絞り込み・読み込みの途中で複数に当たる。行の名前で within を付ける
    const anchored = await this.anchorUnnamed(spec);
    if (anchored) {
      spec = anchored;
      loc = toLocator(this.page, spec);
      locCode = toCode(spec, pv);
      narrowedNote += `（名前の無い要素なので、入っている${ROW_WORD[anchored.within!.value] ?? "行"}「${anchored.within!.name}」で絞り込んで記録しました。画面の表示が変わる途中でも同じ要素に当たるように）`;
      if (this.currentCall) this.currentCall = { ...this.currentCall, input: { ...this.currentCall.input, target: spec } };
    }
    const actedOn = this.page;
    this.lastActAt = Date.now();
    if (["fill", "type", "select", "check", "uncheck", "upload"].includes(input.action)) this.lastEditAt = this.lastActAt;
    const before = await this.ariaPage();
    const urlBefore = this.urlPath();
    await this.shot(`before-${input.action}`, loc); // 人間向け: 何を操作しようとしているかを赤枠で示す

    let call: string;
    let actionCode: string | undefined; // 1 行で書けない操作（ファイル選択ダイアログ）のコード
    let seekNote = "";
    const v = input.value ?? "";
    // env:NAME（秘密の値）は入力する瞬間だけ環境変数の中身を入れる。記録とコードには参照のまま残す（process.env.NAME!）
    let real: string;
    try {
      real = await this.secretInput(v);
    } catch (err) {
      if (err instanceof MissingSecretError) return { ok: false, text: `not executed: ${err.message}` };
      throw err;
    }
    // drag のドロップ先・upload のファイルは操作の前に確かめる（記録に残る失敗を作らない）
    let dropLoc: Locator | undefined;
    let dropCode = "";
    if (input.action === "drag") {
      if (!input.to) return { ok: false, text: "error: drag にはドロップ先（to / --to）が必要です" };
      const toSpec = input.to as LocatorSpec;
      dropLoc = toLocator(this.page, toSpec);
      dropCode = toCode(toSpec, pv);
      const n = await dropLoc.count();
      if (n !== 1) {
        return { ok: false, text: `not executed: ドロップ先 ${dropCode} は ${n} 件一致。一意に絞り込んでください。\n${await this.candidates(dropLoc, n)}` };
      }
    }
    const files = input.action === "upload" ? v.split(/[,、]/).map((f) => f.trim()).filter(Boolean) : [];
    if (input.action === "upload") {
      const missing = files.filter((f) => !fs.existsSync(path.resolve(f)));
      if (!files.length || missing.length)
        return { ok: false, text: `error: upload するファイルが見つかりません: ${missing.join(", ") || "(value が空)"}（プロジェクト直下からの相対パスで指定。今のフォルダ: ${process.cwd()}）` };
    }
    const filesCode = files.length === 1 ? q(files[0]) : `[${files.map(q).join(", ")}]`;
    const clickLike = input.action === "click" || input.action === "dblclick";
    // 押す前の見出しと、押した要素の文言（押した後に「送信中…」のように変わるかを見る。処理の終わりを待つ行を選ぶため）
    const headsBefore = clickLike && !spec.frame ? await visibleHeadings(this.page) : [];
    const handle = clickLike ? await loc.elementHandle({ timeout: 1_000 }).catch(() => null) : null;
    const labelBefore = handle ? await labelOf(handle) : null;
    let labelDuring: string | null = null;
    const sends = clickLike || input.action === "press";
    const busyBefore = sends ? await busyStatusTexts(this.page) : [];
    // seed の直後に出ていた案内の中のボタンか（押して案内が消えたら、seed の案内として覚える）
    const watching = this.afterSeed.get(this.page);
    const inDialog = clickLike && watching && watching.actions === 0 ? await dialogAround(loc) : null;
    const opensWindow = clickLike || (input.action === "press" && v === "Enter") ? await opensNewWindow(loc) : false;
    const openBefore = this.beginOp(input.dialog, input.prompt_text);
    try {
      switch (input.action) {
        case "upload": {
          const isInput = await loc.evaluate((el) => el instanceof HTMLInputElement && el.type === "file");
          if (isInput) {
            call = `setInputFiles(${filesCode})`;
            await loc.setInputFiles(files.length === 1 ? files[0] : files);
          } else {
            // ボタンなどからファイル選択ダイアログを開く形
            const fc = `fileChooser${++this.chooserSeq}`;
            const [chooser] = await Promise.all([this.page.waitForEvent("filechooser"), loc.click()]);
            await chooser.setFiles(files.length === 1 ? files[0] : files);
            call = "click()";
            actionCode = [`const ${fc}Promise = ${pv}.waitForEvent('filechooser');`, `await ${locCode}.click();`, `await (await ${fc}Promise).setFiles(${filesCode});`].join("\n");
          }
          break;
        }
        case "drag":
          // 途中の pointermove を挟む。1 回の移動では、動き始めてから置き先を判定する部品（dnd-kit など）に置けない
          call = `dragTo(${dropCode}, { steps: 10 })`;
          await loc.dragTo(dropLoc!, { steps: 10 });
          break;
        case "click":
          call = "click()";
          await loc.click();
          break;
        case "dblclick":
          call = "dblclick()";
          await loc.dblclick();
          break;
        case "rightclick":
          call = "click({ button: 'right' })";
          await loc.click({ button: "right" });
          break;
        case "fill":
          call = `fill(${valueCode(v)})`;
          await loc.fill(real);
          break;
        case "type": {
          call = `pressSequentially(${valueCode(v)})`;
          // 一覧（listbox）に打って選ぶ形（先頭の文字で飛ぶ・仮想スクロール）は、選択肢が読み込まれる前に打つと何にも当たらない。
          // 応答の遅いときも同じになるよう、選択肢が出るのを待ってから打つ（テストにも残す）
          const listbox = await loc.evaluate((el) => el.getAttribute("role") === "listbox").catch(() => false);
          if (listbox) {
            await expect(loc.getByRole("option").first()).toBeVisible();
            actionCode = [`await expect(${locCode}.getByRole('option').first()).toBeVisible();`, `await ${locCode}.${call};`].join("\n");
          }
          await loc.pressSequentially(real);
          break;
        }
        case "press":
          call = `press(${valueCode(v)})`;
          await loc.press(real);
          break;
        case "select":
          call = `selectOption(${valueCode(v)})`;
          await loc.selectOption(real);
          break;
        case "check":
          call = "check()";
          await loc.check();
          break;
        case "uncheck":
          call = "uncheck()";
          await loc.uncheck();
          break;
        case "hover":
          call = "hover()";
          await loc.hover();
          break;
        case "seek": {
          // 要素の無い部品（canvas のマップなど）: 矢印キーで動かし、お知らせ（aria-live）に出る位置が探す文字になるまで進める。
          // 右端まで → 下へ 1 つ → 左端まで → 下へ…の順。表示が変わらなかったキー（端で押したもの）は記録しない
          const { keys, ready } = await seekByKeys(this.page, loc, v);
          call = "focus()";
          actionCode = [
            `await ${locCode}.focus();`,
            // 部品の準備（データの読み込み）が終わる前にキーを送ると、初期位置がずれて別の所に着く。初期位置の文言が出るのを待つ
            ...(ready && keys.length ? [`await expect(${pv}.getByText(${q(ready)}, { exact: true }).first()).toBeAttached();`] : []),
            ...(keys.length ? [`for (const key of [${keys.map(q).join(", ")}]) await ${locCode}.press(key);`] : []),
          ].join("\n");
          seekNote = `\n（「${v}」の位置まで ${keys.length} 回キーを押した。選ぶなら act press <同じ要素> --value Enter）`;
          break;
        }
      }
    } catch (err) {
      // 操作でウィンドウが閉じた（window.close）場合は、操作自体は済んでいる
      if (!actedOn.isClosed()) throw err;
    }
    // 押した直後の文言（同じ要素のまま「送信中…」「ログイン中…」に変わったか）
    if (handle) labelDuring = await labelOf(handle);
    const busyDuring = sends ? await busyStatusTexts(actedOn) : [];
    const fx = await this.endOp(openBefore, opensWindow);
    const waitGone = [
      await this.waitAfterClick({ clickLike, actedOn, urlBefore, fx, loc, locCode, spec, pv, headsBefore, labelBefore, labelDuring }),
      this.page === actedOn ? await this.busyWaits(actedOn, pv, busyBefore, busyDuring) : "",
    ]
      .filter(Boolean)
      .join("\n");
    await handle?.dispose().catch(() => {});
    const dismisses = watching ? await this.noteInterrupt(actedOn, inDialog, spec) : undefined;
    await inDialog?.handle.dispose().catch(() => {});
    const shot = await this.shot(`after-${input.action}`);
    const parts = this.codeFor(pv, actionCode ?? `await ${locCode}.${call!};`, fx);
    if (waitGone) parts.after = waitGone;
    const code = composeCode(parts);
    this.record({ specStep: input.step, intent: input.intent, kind: "action", code, screenshot: shot, from: urlBefore, ...stepMeta(pv, fx), ...(dismisses !== undefined ? { dismisses } : {}) }, undefined, parts);
    const dismissNote =
      dismisses !== undefined
        ? `\n（ログインの直後に出ていた案内「${dismisses}」を閉じた操作として、seed に覚えました。テストでは seed の関数が、案内が出たら閉じます。この操作をテストに書く必要はありません）`
        : "";

    return this.opReport(`ok: ${code}${narrowedNote}${seekNote}${dismissNote}`, fx, before, urlBefore);
  }

  /** 操作の結果（URL の変化・画面の差分・お知らせ）。開いたページに切り替わったときはそのページの概要、閉じたときは戻った先の差分 */
  private async opReport(head: string, fx: OpEffects & { switched?: "opened" | "closed" }, before: string, urlBefore: string): Promise<ToolOutcome> {
    const lines = [head];
    if (fx.switched === "opened") {
      const snap = await this.ariaPage();
      lines.push(`${effectsText(fx, this).trim()}`, `url: ${this.urlPath()}`, `title: ${await this.page.title()}`, `page:`, truncate(snap, 2500));
      this.remember(snap);
      return { ok: true, text: lines.join("\n") };
    }
    if (fx.switched === "closed") {
      const prev = this.lastAria.get(this.page) ?? "";
      const now = await this.ariaPage();
      lines.push(`${effectsText(fx, this).trim()}`, `url: ${this.urlPath()}`, `changes（${this.pageVar} を前回見たときから）:`, lineDiff(prev, now));
      this.remember(now);
      return { ok: true, text: lines.join("\n") };
    }
    const after = await this.ariaPage();
    const urlAfter = this.urlPath();
    lines.push(urlAfter !== urlBefore ? `url: ${urlBefore} → ${urlAfter}` : `url: ${urlAfter} (変化なし)`);
    const eff = effectsText(fx, this).trim();
    if (eff) lines.push(eff);
    if (before.startsWith(SNAP_FAILED) || after.startsWith(SNAP_FAILED))
      lines.push(`changes: （画面の取得が終わらなかったため、変化は分からない。範囲を絞った snapshot / probe で確かめる）`, ...after.split("\n").slice(1, 2));
    else if (this.shows && screenOf(urlAfter) !== screenOf(urlBefore)) {
      // 別の画面に移った。前の画面との行の差し引きをそのまま返すと、離れた画面の内容（- の行）と、前に見せた画面の内容（+ の行）をもう一度渡すことになる
      const known = this.seen.get(this.seenKey());
      const title = await this.page.title().catch(() => "");
      if (known === undefined) lines.push(`changes（別の画面「${title}」に移った。前の画面に無かった行だけ）:`, arrivalDiff(before, after));
      else {
        const d = lineDiff(known, after);
        if (d === NO_CHANGE) lines.push(`changes: 前に見た画面「${title}」に戻った（前に見たときから変化なし。全体が要るときは snapshot）`);
        else lines.push(`changes（前に見た画面「${title}」に戻った。前に見たときからの変化だけ。全体が要るときは snapshot）:`, d);
      }
    } else lines.push(`changes:`, lineDiff(before, after));
    this.remember(after);
    const live = await liveSince(this.page, this.lastActAt);
    if (live.length)
      lines.push(`表示されたお知らせ（数秒で消えることがある。期待結果ならすぐ check する）: ${live.map((m) => `「${truncate(m, 80)}」`).join(" ")}`);
    return { ok: true, text: lines.join("\n") };
  }

  /** 対象なしの press: フォーカスのある所にキーを送る（Escape でモーダルを閉じる、ショートカット、Tab での移動） */
  private async pressKey(input: z.infer<typeof ActInput>): Promise<ToolOutcome> {
    if (input.action !== "press" && input.action !== "type")
      return { ok: false, text: `error: ${input.action} には操作する要素（target）が必要です。省略できるのは press と type だけです` };
    if (!input.value)
      return { ok: false, text: input.action === "press" ? "error: press には押すキー（value / --value。例: Escape, Enter, Control+s）が必要です" : "error: type には打つ文字（value / --value）が必要です" };
    const pv = this.pageVar;
    const actedOn = this.page;
    this.lastActAt = Date.now();
    const before = await this.ariaPage();
    const urlBefore = this.urlPath();
    const busyBefore = await busyStatusTexts(this.page);
    const openBefore = this.beginOp(input.dialog, input.prompt_text);
    // type: 対象を指定できない所（閉じた Shadow DOM の中の検索欄など）に、フォーカスのまま文字を打つ
    const how = input.action === "type" ? "type" : "press";
    let real: string;
    try {
      real = await this.secretInput(input.value);
    } catch (err) {
      if (err instanceof MissingSecretError) return { ok: false, text: `not executed: ${err.message}` };
      throw err;
    }
    try {
      await this.page.keyboard[how](real);
    } catch (err) {
      if (!actedOn.isClosed()) throw err;
    }
    const busyDuring = await busyStatusTexts(actedOn);
    const fx = await this.endOp(openBefore);
    const busyWait = this.page === actedOn ? await this.busyWaits(actedOn, pv, busyBefore, busyDuring) : "";
    const shot = await this.shot(`after-${how}`);
    const parts = { ...this.codeFor(pv, `await ${pv}.keyboard.${how}(${valueCode(input.value)});`, fx), ...(busyWait ? { after: busyWait } : {}) };
    const code = composeCode(parts);
    this.record({ specStep: input.step, intent: input.intent, kind: "action", code, screenshot: shot, from: urlBefore, ...stepMeta(pv, fx) }, undefined, parts);
    return this.opReport(`ok: ${code}`, fx, before, urlBefore);
  }

  private async check(input: z.infer<typeof CheckInput>): Promise<ToolOutcome> {
    const opts = { timeout: CHECK_TIMEOUT };
    // 文言の検証でも、秘密の値の参照（env:NAME）は比べる瞬間だけ中身にする
    const textKind = input.kind === "contains_text" || input.kind === "has_text";
    const v = textKind ? await this.secretInput(input.value ?? "") : (input.value ?? "");
    const vCode = valueCode(input.value ?? "");
    const pv = this.pageVar;
    const NEGATABLE = ["contains_text", "has_text", "has_value", "url_contains", "title_contains", "download_name", "download_contains"];
    if (input.not && !NEGATABLE.includes(input.kind))
      return { ok: false, text: `error: --not は ${NEGATABLE.join(" / ")} で使えます（visible の否定は hidden）` };
    const neg = !!input.not;
    /** 生成するコードの expect(...)（否定なら .not を付ける） */
    const ex = (subject: string) => `expect(${subject})${neg ? ".not" : ""}`;
    /** 実行時の expect（否定なら .not） */
    const exr = <T>(subject: T) => (neg ? expect(subject).not : expect(subject));
    const noun = neg ? "含まれています（含まれないはず）" : "含まれません";
    let code: string;
    let emptyNote = "";
    let transientNote = "";
    if (input.kind === "url_contains" || input.kind === "title_contains") {
      const re = new RegExp(escapeRe(v));
      const reCode = `/${escapeRe(v).replace(/\//g, "\\/")}/`;
      if (input.kind === "url_contains") {
        code = this.tryCode = `await ${ex(pv)}.toHaveURL(${reCode});`;
        await exr(this.page).toHaveURL(re, opts).catch(async (e) => fail(e, `actual url: ${this.urlPath()}`));
      } else {
        code = this.tryCode = `await ${ex(pv)}.toHaveTitle(${reCode});`;
        await exr(this.page).toHaveTitle(re, opts).catch(async (e) => fail(e, `actual title: ${await this.page.title()}`));
      }
    } else if (input.kind === "dialog_message") {
      code = this.checkDialog(v);
    } else if (input.kind === "download_name" || input.kind === "download_contains") {
      const last = [...this.downloadFiles].at(-1);
      if (!last) throw new Error("check failed: ダウンロードされたファイルがありません（ダウンロードを始める操作の後に使う）");
      const [dv, d] = last;
      if (input.kind === "download_name") {
        if (d.filename.includes(v) === neg) throw new Error(`check failed: ファイル名に ${JSON.stringify(v)} が${noun}\nactual: ${JSON.stringify(d.filename)}`);
        code = `${ex(`${dv}.suggestedFilename()`)}.toContain(${q(v)});`;
      } else {
        const text = fs.readFileSync(d.file, "utf8");
        if (text.includes(v) === neg) {
          const at = text.indexOf(v);
          const shown = neg ? `該当箇所: ${JSON.stringify(text.slice(Math.max(0, at - 80), at + v.length + 80))}` : `actual（先頭）: ${JSON.stringify(truncate(text, 300))}`;
          throw new Error(`check failed: ${dv}（${d.filename}）の中身に ${JSON.stringify(v)} が${noun}\n${shown}`);
        }
        code = `${ex(`(await import('node:fs')).readFileSync(await ${dv}.path(), 'utf8')`)}.toContain(${q(v)});`;
      }
    } else if (input.kind === "page_closed") {
      const p = this.pageByName(v);
      if (!p) return { ok: false, text: `error: ページ ${v || "(未指定)"} はありません（value にページ名 page1 などを指定）。${this.pageList()}` };
      if (!p.isClosed()) throw new Error(`check failed: ${v} は閉じていません\n${this.pageList()}`);
      code = `expect(${v}.isClosed()).toBe(true);`;
    } else {
      if (!input.target) return { ok: false, text: "error: target が必要です" };
      const spec = input.target as LocatorSpec;
      const loc = toLocator(this.page, spec);
      const L = toCode(spec, pv);
      const actual = async () => {
        const n = await loc.count();
        if (n === 0) return "actual: 一致なし";
        if (n > 1) {
          const texts = await Promise.all(
            Array.from({ length: Math.min(n, 3) }, (_, i) => loc.nth(i).textContent({ timeout: 1000 }).catch(() => "")),
          );
          return (
            `actual: ${n} 件に一致（1 件に絞らないと検証できない。within・name・exact で絞る）\n` +
            texts.map((t, i) => `  [${i}] ${JSON.stringify(truncate((t ?? "").replace(/\s+/g, " ").trim(), 120))}`).join("\n")
          );
        }
        // Playwright の toContainText / toHaveText は textContent（空白は1つにまとめる）で比べる。画面の見た目（innerText）と違うことがある
        const norm = (s: string) => s.replace(/\s+/g, " ").trim();
        const tc = norm(await loc.first().textContent({ timeout: 1000 }).catch(() => "") ?? "");
        const it = await loc.first().innerText({ timeout: 1000 }).catch(() => "");
        const differs = norm(it) !== tc;
        return (
          `actual: count=${n}, text(first)=${JSON.stringify(truncate(tc, 200))}` +
          (differs
            ? `\n（↑ 比較に使われる textContent。画面の表示は ${JSON.stringify(truncate(it, 200))}。表のセルなど要素の間には空白が入らないので、セル・要素ごとに検証するか、空白をはさまない値で確かめる）`
            : "")
        );
      };
      // 「この文言が出ている」つもりで value を省くと toContainText('') になり、何も確かめないテストになる。
      // 表示されていることの確認に置き換える（否定はどちらの意味か分からないので断る）
      let kind = input.kind;
      if (kind === "contains_text" && v === "") {
        if (neg) return { ok: false, text: "error: contains_text の value が空です。含まれないはずの文字列を value に指定してください（要素が無いことなら hidden）" };
        kind = "visible";
        emptyNote = "\n（value が空だったので、要素が表示されていることの確認（visible）にしました）";
      }
      // 直前の操作の後に一時的なお知らせとして出て、もう消えた文言: 操作の直後に検証するテストでは通るので、通ったことにする。
      // ただしロケーターが 2 件以上に当たるならテストでも失敗するので通さない
      const want = kind === "visible" ? (spec.by === "text" ? spec.value : spec.name) : v;
      // 選択欄（select）の文言は選択肢すべての文言になる。どれが選ばれていても同じなので、選ばれている値を確かめたことにならない。
      // 探索担当の check は断り、has_value の書き方を返す（リプレイは記録どおりに再生する）
      if ((kind === "contains_text" || kind === "has_text") && !this.replaying) {
        const sel = await selectState(loc);
        if (sel) return { ok: false, text: selectTextRefusal(spec, sel, input.step, input.expected) };
      }
      const failOrSeen = async (e: unknown) => {
        const seen = !neg && want && ["visible", "contains_text", "has_text"].includes(kind) ? (await liveSince(this.page, this.lastActAt)).find((m) => (kind === "has_text" ? m === want : m.includes(want))) : undefined;
        if (seen && (await loc.count()) <= 1) {
          transientNote = `\n（今は表示されていないが、直前の操作の後に「${truncate(seen, 80)}」が一時的に表示されていた。生成するテストは操作の直後に検証する）`;
          return;
        }
        fail(e, (await actual()) + (seen ? `\n（「${truncate(seen, 80)}」は直前の操作の後に一時的に表示されていた。1 件に当たるロケーター（getByText など）で check し直せば通る）` : ""));
      };
      switch (kind) {
        case "visible":
          code = this.tryCode = `await expect(${L}).toBeVisible();`;
          await expect(loc).toBeVisible(opts).catch(failOrSeen);
          break;
        case "hidden":
          code = this.tryCode = `await expect(${L}).toBeHidden();`;
          await expect(loc).toBeHidden(opts).catch(async (e) => fail(e, await actual()));
          break;
        case "contains_text":
          code = this.tryCode = `await ${ex(L)}.toContainText(${vCode});`;
          await exr(loc).toContainText(v, opts).catch(failOrSeen);
          break;
        case "has_text":
          code = this.tryCode = `await ${ex(L)}.toHaveText(${vCode});`;
          await exr(loc).toHaveText(v, opts).catch(failOrSeen);
          break;
        case "has_value":
          code = this.tryCode = `await ${ex(L)}.toHaveValue(${valueCode(v)});`;
          await exr(loc).toHaveValue(await this.secretInput(v), opts).catch(async (e) => fail(e, await actual()));
          break;
        case "count":
          code = this.tryCode = `await expect(${L}).toHaveCount(${Number(v)});`;
          await expect(loc).toHaveCount(Number(v), opts).catch(async (e) => fail(e, await actual()));
          break;
      }
      // 操作から遅れて出たお知らせ（非同期の処理が終わってから出るもの）: テストは操作の直後に検証するので、既定の待ち時間では足りない。
      // 出るまでにかかった時間から待ち時間を決めて残す
      if (!neg && want && ["visible", "contains_text", "has_text"].includes(kind)) {
        const late = (await liveTimes(this.page, this.lastActAt)).find((m) => (kind === "has_text" ? m.text === want : m.text.includes(want)));
        const delay = late ? late.t - this.lastActAt : 0;
        if (delay > CHECK_TIMEOUT * 0.6) {
          const ms = Math.min(30_000, Math.max(10_000, Math.ceil((delay * 2) / 1000) * 1000));
          code = code!.replace(/\.toBeVisible\(\);$/, `.toBeVisible({ timeout: ${ms} });`).replace(/(\.to(?:Contain|Have)Text\(.*)\);$/, `$1, { timeout: ${ms} });`);
          transientNote += `\n（このお知らせは操作の ${(delay / 1000).toFixed(1)} 秒後に出たので、テストでは ${ms / 1000} 秒まで待つ）`;
        }
      }
      // 入力してから保存した（書き込みを送った）後の入力欄の値: 画面に残っている値で、保存された値とは限らない。
      // 同じ URL を別のページで開き直して確かめ、テストにも残す（今のページの状態は変えない）
      if (kind === "has_value" && !neg && !spec.frame && this.lastEditAt && this.lastWriteAt > this.lastEditAt) {
        const saved = await this.savedValue(spec, v);
        if (saved.code) code = `${code!}\n${saved.code}`;
        transientNote += saved.note;
      }
    }
    this.record({ specStep: input.step, expectedIndex: input.expected, intent: input.intent, kind: "assert", code: code!, from: this.urlPath(), ...(pv !== "page" ? { page: pv } : {}) });
    return { ok: true, text: `passed: ${code!}${emptyNote}${transientNote}` };
  }

  /**
   * 直前にダイアログが出た記録済みの操作を探して文言を確かめ、その操作のコードを「文言を変数に取っておく」形に書き換える。
   * 返すのは検証のコード（例: expect(dialog1).toContain('削除しますか')）
   */
  private checkDialog(v: string): string {
    const st = [...this.steps].reverse().find((s) => s.dialogs?.length);
    const parts = st && this.codeParts.get(st.seq);
    if (!st || !parts) throw new Error("check failed: 記録済みの操作でダイアログは表示されていません（ダイアログを出す操作の後に使う）");
    const messages = st.dialogs!.map((d) => d.message);
    if (!messages.some((m) => m.includes(v)))
      throw new Error(`check failed: ダイアログの文言に ${JSON.stringify(v)} が含まれません\nactual: ${messages.map((m) => JSON.stringify(m)).join(", ")}`);
    parts.capture ??= parts.fx.dialogs.length > 1 ? `dialogs${++this.dialogVarSeq}` : `dialog${++this.dialogVarSeq}`;
    st.code = composeCode(parts);
    return parts.fx.dialogs.length > 1 ? `expect(${parts.capture}.join('\\n')).toContain(${q(v)});` : `expect(${parts.capture}).toContain(${q(v)});`;
  }

  private async tab(input: z.infer<typeof TabInput>): Promise<ToolOutcome> {
    if (input.user) return this.openAsUser(input.user, input.step ?? this.currentStep(), input.intent);
    if (input.new) return this.newTab(input.step ?? this.currentStep(), input.intent);
    if (!input.name) return { ok: true, text: this.pageList() };
    let p = this.pageByName(input.name);
    let lateNote = "";
    if (!p) {
      // 直前の操作の少し後に開くページ（リプレイでは操作の直後にこの切り替えが来る）: 開くのを少し待つ
      for (let i = 0; i < 50 && !p; i++) {
        await new Promise((r) => setTimeout(r, 100));
        p = this.pageByName(input.name);
      }
      lateNote = this.claimLatePages();
      if (lateNote) lateNote += "\n";
    }
    if (!p || p.isClosed()) return { ok: false, text: `ページ ${input.name} は${p ? "閉じています" : "ありません"}。\n${this.pageList()}` };
    if (this.undeclared.has(input.name)) {
      if (!input.close) return { ok: false, text: `${lateNote}ページ ${input.name} は、開いた操作が記録にありません（${UNDECLARED_HOW(input.name)}）\n${this.pageList()}` };
      // 記録に無いページを閉じる操作は、記録しない（テストにはそのページが無い）
      await p.close({ runBeforeUnload: false });
      this.undeclared.delete(input.name);
      if (this.page.isClosed()) {
        const back = this.fallbackPage(p);
        if (back) await this.switchTo(back);
      }
      return { ok: true, text: `${input.name} を閉じました（記録に無いページなので、閉じる操作も記録していません）。操作するページ: ${this.pageVar}\n${this.pageList()}` };
    }
    if (input.close) {
      // 最後のページを閉じると、操作するページが無くなり探索を続けられない（テストの page も使えなくなる）。
      // 利用者がタブを閉じて開き直す手順は、新しいタブを先に開いてから閉じても、ブラウザに残るもの（cookie・localStorage）と消えるもの（sessionStorage・画面の状態）は同じ
      if (this.openPages().filter((x) => x !== p && x.context() === p.context()).length === 0)
        return {
          ok: false,
          text:
            `not executed: ${input.name} はこのブラウザで最後に開いているページなので閉じられません（閉じると操作するページが無くなります）。` +
            `タブを閉じて開き直す手順は、先に tab --new で新しいタブを開き、その後で tab ${input.name} --close で閉じてください` +
            `（新しいタブと cookie・localStorage は共有し、sessionStorage と画面の状態は引き継がないので、閉じて開き直すのと同じになる）\n${this.pageList()}`,
        };
      const from = this.urlPath();
      const openBefore = this.beginOp();
      const wasCurrent = p === this.page;
      await p.close({ runBeforeUnload: false });
      const fx = await this.endOp(openBefore);
      const parts: CodeParts = { pv: input.name, action: `await ${input.name}.close();`, fx: { ...fx, closed: [], downloads: [] } };
      this.record({ specStep: this.currentStep(), intent: input.intent, kind: "page", code: composeCode(parts), from, page: input.name }, undefined, parts);
      return { ok: true, text: `${input.name} を閉じました。${wasCurrent ? `操作するページ: ${this.pageVar}（${this.urlPath()}）\n` : ""}${this.pageList()}` };
    }
    if (p === this.page) return { ok: true, text: `すでに ${input.name} を操作しています。\n${this.pageList()}` };
    const from = this.urlPath();
    await this.switchTo(p);
    await this.settle();
    this.record({ specStep: this.currentStep(), intent: input.intent, kind: "page", code: `await ${input.name}.bringToFront();`, from, page: input.name });
    const snap = await this.ariaPage();
    return { ok: true, text: `${lateNote}${input.name} に切り替えました（以降の操作は ${input.name} に対して行う）\nurl: ${this.urlPath()}\ntitle: ${await this.page.title()}\npage:\n${truncate(snap, 2500)}` };
  }

  /**
   * seed の再生の後: 覚えている案内（seed.interrupts）が出ていれば閉じる（テストでは seed の関数が出たら閉じるので、探索でも同じ画面から始める）。
   * そのうえで、まだ出ているダイアログを覚える（探索担当がそれを閉じたら、seed の案内として覚える）
   */
  private async settleAfterSeed(name: string): Promise<void> {
    const page = this.page;
    for (const it of getSeed(name)?.interrupts ?? []) {
      const trigger = toLocator(page, interruptTrigger(it)).first();
      if (!(await trigger.waitFor({ state: "visible", timeout: 2_000 }).then(() => true, () => false))) continue;
      for (const c of interruptClicks(it)) await toLocator(page, c).first().click({ timeout: 3_000 }).catch(() => {});
    }
    this.afterSeed.set(page, { seed: name, dialogs: await openDialogNames(page), actions: 0, inDialog: [] });
  }

  /**
   * 押そうとしている要素が、seed が覚えている案内のボタンで、いまは出ていない（seed の再生で閉じた）。
   * 以前の探索の記録（リプレイ）や、探索担当が閉じようとしたとき、失敗にせず何もしない。案内の名前を返す
   */
  private async closedInterrupt(spec: LocatorSpec): Promise<string | undefined> {
    const entry = this.afterSeed.get(this.page);
    const seed = entry ? getSeed(entry.seed) : undefined;
    const same = (a: LocatorSpec, b: LocatorSpec) => JSON.stringify(a) === JSON.stringify(b);
    for (const it of seed?.interrupts ?? []) {
      const clicks = [...(it.before ?? []), it.close];
      if (!clicks.some((c) => same(spec, c) || same(spec, closeWithin({ close: c })))) continue;
      if (await toLocator(this.page, spec).first().isVisible().catch(() => false)) continue;
      return it.dialog;
    }
    return undefined;
  }

  /** 探索担当が seed の直後に閉じた案内を、seed に覚える（以後、テストの seed の関数が出たら閉じる） */
  private learnInterrupt(seedName: string, it: Interrupt): void {
    const seed = getSeed(seedName);
    if (!seed || seed.interrupts?.some((i) => i.dialog === it.dialog || JSON.stringify(i.close) === JSON.stringify(it.close))) return;
    (seed.interrupts ??= []).push(it);
    saveSeed(seed);
  }

  /**
   * seed の直後に出ていた案内の中のボタンを押した後: 案内が消えていたら、押した分（「次へ」…今回）を seed の案内として覚え、
   * 記録した手順に dismisses を付ける（テストの下書きからは外す。seed の関数が出たら閉じる）。
   * 案内の中で押したが消えていない（「次へ」）ときは、続きとして覚えておく。案内の外の操作をしたら、それ以後は覚えない
   */
  private async noteInterrupt(actedOn: Page, dialog: { name: string; handle: ElementHandle } | null, spec: LocatorSpec): Promise<string | undefined> {
    const entry = this.afterSeed.get(actedOn);
    if (!entry) return undefined;
    const fresh = entry.actions === 0;
    if (!dialog || !fresh || !(entry.dialogs.includes(dialog.name) || entry.inDialog.length)) {
      entry.actions++;
      return undefined;
    }
    const gone = await dialog.handle
      .evaluate((d) => !d.isConnected || (d as Element).getBoundingClientRect().width === 0 || (d instanceof HTMLDialogElement && !d.open))
      .catch(() => true);
    if (!gone) {
      entry.inDialog.push({ seq: this.seq + 1, dialog: dialog.name }); // これから記録する手順
      return undefined;
    }
    const before = entry.inDialog.map((d) => this.steps.find((x) => x.seq === d.seq)).filter((x) => x?.call?.input?.target);
    const name = entry.inDialog[0]?.dialog || dialog.name;
    this.learnInterrupt(entry.seed, { dialog: name, close: spec, ...(before.length ? { before: before.map((x) => x!.call!.input.target as LocatorSpec) } : {}) });
    for (const x of before) x!.dismisses = name;
    entry.actions++;
    entry.inDialog = [];
    return name;
  }

  /**
   * 同じブラウザ（コンテキスト）に新しいタブを開いて切り替える。cookie・localStorage は共有し、sessionStorage は共有しない。
   * 利用者が新しいタブを開いて URL を打つ手順（タブを閉じて開き直す・別のタブでも同じ画面を開く）で使う。
   * テストには const pageN = await <今のページ>.context().newPage(); と記録する（開いた元のページが後で閉じても context() は使える）
   */
  private async newTab(step: number, intent: string): Promise<ToolOutcome> {
    const pv = this.pageVar;
    const from = this.urlPath();
    const ctx = this.page.context();
    const p = await ctx.newPage();
    // コンテキストの page イベント（start で付けた）が先に名前を付けていればそれを使う。操作で開いたページではないので、待つコードには入れない
    if (!this.names.has(p)) this.adopt(p, `page${++this.pageSeq}`);
    this.openedDuringOp = this.openedDuringOp.filter((x) => x !== p);
    const name = this.names.get(p)!;
    await this.switchTo(p);
    this.record({ specStep: step, intent, kind: "page", code: `const ${name} = await ${pv}.context().newPage();`, from, page: name, opens: [name] });
    return {
      ok: true,
      text:
        `新しいタブ ${name} を開いて切り替えました（空白のページ。以降の操作は ${name} に対して行う）。` +
        `cookie（ログイン状態）・localStorage は ${pv} と共有し、sessionStorage は共有しません。\n` +
        `開く画面は goto <path> --step ${step} で開いてください（URL を打って開くのと同じ）。元のタブを閉じるなら tab ${pv} --close\n${this.pageList()}`,
    };
  }

  /**
   * 何もせずに待つ（仕様が時間の経過を求める手順: ログインの有効期限・自動保存の間隔など）。
   * 直前の記録が同じページ・同じ手順の wait なら、記録を 1 つにまとめる（探索では 1 回 WAIT_MAX_SEC 秒までなので、長い待ちは続けて呼ぶ）
   */
  private async wait(input: z.infer<typeof WaitInput>): Promise<ToolOutcome> {
    if (this.shows && input.seconds > WAIT_MAX_SEC)
      return { ok: false, text: `not executed: 1 回の wait は ${WAIT_MAX_SEC} 秒までです（コマンドが打ち切られないように）。長く待つときは wait を続けて実行してください（続けた wait は記録が 1 つにまとまる）` };
    const pv = this.pageVar;
    const from = this.urlPath();
    const before = await this.ariaPage();
    const openBefore = this.beginOp();
    await this.page.waitForTimeout(Math.round(input.seconds * 1000));
    const fx = await this.endOp(openBefore);
    const last = this.steps.at(-1);
    const prevMs = last && last.call?.name === "wait" && (last.page ?? "page") === pv && last.specStep === input.step ? waitMs(last.code) : undefined;
    const totalSec = Math.round(((prevMs ?? 0) / 1000 + input.seconds) * 1000) / 1000;
    const code = `await ${pv}.waitForTimeout(${fmtMs(Math.round(totalSec * 1000))}); // 時間の経過を待つ手順（${totalSec} 秒）`;
    if (prevMs !== undefined && last) {
      last.code = code;
      last.url = this.urlPath();
      if (last.call) last.call = { ...last.call, input: { ...last.call.input, seconds: totalSec } };
      // 操作から作った説明（「40 秒待つ」）は、まとめた秒数に直す
      if (/^[\d.]+ 秒待つ$/.test(last.intent)) last.intent = `${totalSec} 秒待つ`;
    } else this.record({ specStep: input.step, intent: input.intent, kind: "page", code, from, ...(pv !== "page" ? { page: pv } : {}) });
    return this.opReport(`ok: ${code}${prevMs !== undefined ? "（直前の wait と 1 つにまとめた）" : ""}`, fx, before, from);
  }

  /**
   * 別のブラウザ（ログイン状態・sessionStorage を共有しないコンテキスト）を開き、seed の利用者としてログインして、そのページに切り替える。
   * 2 人の利用者を同時に動かす手順（一方の画面を開いたまま、もう一方が投稿する）で使う。テストには
   * const pageN = await (await browser.newContext(…)).newPage(); と seeds['<name>'](pageN) を記録する
   */
  private async openAsUser(name: string, step: number, intent: string): Promise<ToolOutcome> {
    const seed = getSeed(name);
    if (!seed) return { ok: false, text: `seed が見つかりません: ${name}（利用可能: ${listSeeds().map((s) => s.name).join(", ") || "なし"}）` };
    if (seed.endPage || seed.steps.some((st) => (st.on ?? "page") !== "page"))
      return { ok: false, text: `seed '${name}' は別ウィンドウで終わるので、別のブラウザでは使えません` };
    const from = this.urlPath();
    const prev = this.page;
    const ctx = await this.browser.newContext({ baseURL: this.opts.baseURL, viewport: { width: 1280, height: 800 } });
    await this.prepareContext(ctx);
    this.extraContexts.push(ctx);
    const p = await ctx.newPage();
    const pv = `page${++this.pageSeq}`;
    this.adopt(p, pv);
    await this.switchTo(p);
    // seed の操作はシナリオの記録に含めない（テストでは seeds['<name>'](pageN) を呼ぶ）
    const base = this.steps.length;
    const drop = () => {
      for (const s of this.steps.splice(base)) this.codeParts.delete(s.seq);
    };
    const fail = async (why: string): Promise<ToolOutcome> => {
      drop();
      this.names.delete(p);
      this.extraContexts = this.extraContexts.filter((c) => c !== ctx);
      await ctx.close().catch(() => {});
      this.pageSeq--;
      await this.switchTo(prev);
      return { ok: false, text: `別のブラウザで seed '${name}' を再生できませんでした: ${why}` };
    };
    for (const st of seed.steps) {
      const out = await this.execute(st.call.name, st.call.input);
      if (!out.ok) return fail(`${st.code}\n${out.text}`);
      if (st.waitAfter && !(await this.reachPath(st.waitAfter))) return fail(`${st.code} の後、${st.waitAfter} になりません`);
    }
    if (seed.endPath && !(await this.reachPath(seed.endPath))) return fail(`最後の操作の後、${seed.endPath} になりません`);
    drop();
    await this.settleAfterSeed(name);
    await this.settle();
    const code = [
      `const ${pv} = await (await browser.newContext({ baseURL: test.info().project.use.baseURL })).newPage();`,
      `await seeds[${q(name)}](${pv});`,
    ].join("\n");
    this.record({ specStep: step, intent, kind: "page", code, from, page: pv, opens: [pv] });
    const snap = await this.ariaPage();
    const prevName = this.names.get(prev) ?? "page";
    return {
      ok: true,
      text:
        `別のブラウザで ${seed.covers.join("、")} の状態にし、${pv} に切り替えました（ログイン状態は ${prevName} と共有しない。元のページに戻るには tab ${prevName}）\n` +
        `url: ${this.urlPath()}\npage:\n${truncate(snap, 2500)}`,
    };
  }

  /** 通信を切る・戻す（オフラインでの動きを確かめる手順）。操作しているページのコンテキスト全体が対象 */
  private async setOffline(input: z.infer<typeof NavInput>): Promise<ToolOutcome> {
    const off = input.to === "offline";
    const pv = this.pageVar;
    const actedOn = this.page;
    const from = this.urlPath();
    const before = await this.ariaPage();
    const busyBefore = await busyStatusTexts(actedOn);
    this.lastActAt = Date.now();
    const openBefore = this.beginOp(input.dialog, input.prompt_text);
    await actedOn.context().setOffline(off);
    const busyDuring = await busyStatusTexts(actedOn);
    const fx = await this.endOp(openBefore);
    // 通信が戻ると、待っていた送信が始まる（「送信中…」）。終わるのを待たないと、次の操作（再読み込みなど）が送信を打ち切る
    const busyWait = this.page === actedOn ? await this.busyWaits(actedOn, pv, busyBefore, busyDuring) : "";
    const parts = { ...this.codeFor(pv, `await ${pv}.context().setOffline(${off});`, fx), ...(busyWait ? { after: busyWait } : {}) };
    const code = composeCode(parts);
    const shot = await this.shot(input.to);
    this.record({ specStep: input.step, intent: input.intent, kind: "action", code, screenshot: shot, from, ...stepMeta(pv, fx) }, undefined, parts);
    return this.opReport(`ok: ${code}`, fx, before, from);
  }

  /**
   * 手順の補いを宣言する（src/bridge.ts）。宣言は記録の 1 件（コメントだけのコード）として残り、再生・edit・undo をそのまま通る。
   * 再生中（記録済みの宣言）は、証拠・上限を確かめ直さない（記録したときに確かめてある）
   */
  private bridge(input: z.infer<typeof BridgeInput>): ToolOutcome {
    const declared = bridgesOf(this.steps);
    const recorded = (this.currentCall?.input ?? {}) as Record<string, unknown>;
    let literal = typeof recorded.literal === "string" ? recorded.literal : undefined;
    let actual = typeof recorded.actual === "string" ? recorded.actual : undefined;
    if (!this.replaying) {
      if (!config.bridge)
        return { ok: false, text: "not executed: 手順の補いは無効です（TRAILCACHE_BRIDGE=1、または設定ファイルの bridge: true で有効）。仕様どおりに実行できない手順は、mismatch か blocked で finish してください" };
      if (declared.some((d) => d.specStep === input.step))
        return { ok: false, text: `not executed: 手順${input.step}はもう補ってあります。補い方を変えるなら、undo で宣言（とその後の操作）を外してから宣言し直してください` };
      if (declared.length >= config.bridgeLimit)
        return {
          ok: false,
          text:
            `not executed: 1 シナリオで補えるのは ${config.bridgeLimit} 手順までです（補った手順: ${declared.map((d) => d.specStep).join(", ")}）。` +
            `仕様とアプリの違いが大きく、この先の結果は当てになりません。ここまでの結果で finish … mismatch --step-result "${input.step}:mismatch:仕様は「…」、画面は「…」" としてください`,
        };
      const later = this.steps.find((s) => s.specStep > input.step);
      if (later)
        return { ok: false, text: `not executed: 手順${input.step}より後の手順（手順${later.specStep}）の操作が記録済みです。補えるのは、今進めている手順だけです` };
      const proof = this.failedSteps.get(input.step);
      if (!proof)
        return {
          ok: false,
          text:
            `not executed: 手順${input.step}で仕様どおりの操作が失敗した記録がありません。先に仕様の文言どおりの操作を act … --step ${input.step} で 1 回試してください` +
            `（その失敗が補いの証拠になり、仕様の対象が画面に無ければ、その対象があるかの検証がテストに残ります）`,
        };
      // 足す（insert）では、仕様の対象はあるので、対象があるかの検証は残さない
      literal = input.kind === "insert" ? undefined : proof.literal;
      actual = proof.actual;
    }
    const call: ToolCall = {
      name: "bridge",
      input: { step: input.step, kind: input.kind, note: input.note, intent: input.intent, ...(literal ? { literal } : {}), ...(actual ? { actual } : {}) },
    };
    this.record({ specStep: input.step, intent: input.intent, kind: "bridge", code: bridgeComment(input.step, input.kind, input.note), from: this.urlPath(), ...(this.pageVar !== "page" ? { page: this.pageVar } : {}) }, call);
    const left = config.bridgeLimit - declared.length - 1;
    return {
      ok: true,
      text:
        `手順${input.step}の補い（${BRIDGE_LABEL[input.kind]}）を記録しました。` +
        (input.kind === "skip"
          ? `この手順の操作はしません。次の手順に進んでください。`
          : `この後に --step ${input.step} で行う操作は「補った操作」としてテストに印が付きます。補う操作を act で行ってから、次の手順に進んでください。`) +
        `\n手順${input.step}は mismatch（仕様との食い違い）になり、finish は mismatch でします（--step-result は書かなくてよい。期待結果は仕様どおりに check する）。` +
        (literal ? `\nテストには、仕様の対象があるかの検証（${literal}）が残り、今は失敗します（アプリが仕様どおりになると気づける）。` : "") +
        `\nこのシナリオで補える残り: ${Math.max(0, left)} 手順`,
    };
  }

  private undo(input: z.infer<typeof UndoInput>): ToolOutcome {
    if (this.steps.length === 0) return { ok: false, text: "記録された操作がありません" };
    const removed = this.steps.splice(-input.count);
    for (const s of removed) this.codeParts.delete(s.seq);
    // 外した操作で開いたページは、テストでは開かない（変数の宣言が消える）。開いたままなら、以後そのページへの操作は記録しない
    const lostPages = removed.flatMap((s) => s.opens ?? []);
    for (const n of lostPages) {
      const lp = this.pageByName(n);
      if (lp && !lp.isClosed()) this.undeclared.add(n);
    }
    const stillUsed = undeclaredUses(this.steps).map((u) => u.name);
    // 外した操作で開いた画面はブラウザの履歴に残る（テストは通らない）。同じページの中の画面移動だけを数える
    const moved: string[] = [];
    for (const s of removed) {
      const pv = s.page ?? "page";
      if (s.kind === "assert" || s.kind === "page" || s.kind === "bridge" || s.call?.name === "nav" || (s.pageAfter ?? "page") !== pv || !s.from || s.from === s.url) continue;
      const set = this.undoneScreens.get(pv) ?? new Set<string>();
      this.undoneScreens.set(pv, set.add(urlPattern(s.url)));
      moved.push(s.url);
    }
    return {
      ok: true,
      text:
        `記録から外した ${removed.length} 件（ブラウザの状態は戻っていません）:\n${removed.map((s) => `- ${s.code.replace(/\n/g, " ")}`).join("\n")}\n残り ${this.steps.length} 件` +
        (moved.length
          ? `\n注意: 外した操作で開いた画面（${[...new Set(moved)].join("、")}）はブラウザの履歴に残っています。テストではこの画面を通らないので、nav back / forward でここに着く操作は実行しません`
          : "") +
        (lostPages.length ? `\n注意: 外した操作で開いた ${lostPages.join(", ")} はテストでは開きません（${UNDECLARED_HOW(lostPages[0])}）` : "") +
        (stillUsed.length ? `\n注意: 残っている記録が ${stillUsed.join(", ")} を使っています。その操作も undo で外してください（このままでは finish できません）` : ""),
    };
  }

  private async useSeed(input: z.infer<typeof UseSeedInput>): Promise<ToolOutcome> {
    const mid = input.step !== undefined && (this.steps.length > 0 || !!this.seed || input.step > 0);
    if (!mid && (this.steps.length > 0 || this.seed))
      return {
        ok: false,
        text:
          "use-seed は操作を記録する前に1回だけ使えます（記録済みの操作があります。undo で外すか begin からやり直してください）。" +
          "手順の途中で別の利用者としてログインするなら --step <手順番号> を付けてください",
      };
    const seed = getSeed(input.name);
    if (!seed) {
      const names = listSeeds().map((s) => s.name);
      return { ok: false, text: `seed が見つかりません: ${input.name}（利用可能: ${names.join(", ") || "なし"}）` };
    }
    if (mid) return this.useSeedMidway(seed, input.step!, input.intent);
    // seed の検証済み操作を LLM なしで再生する。保存したログイン状態（storageState）は使い回さない:
    // 使い回すとサーバー側のセッションを共有し、ほかの探索・テストのログアウトで巻き添えになる
    const replayed = await this.replaySeedSteps(seed);
    if (!replayed.ok) return replayed;
    this.seed = seed.name;
    return {
      ok: true,
      text: `seed '${seed.name}' の操作 ${seed.steps.length} 件を再生して適用しました（現在 ${this.urlPath()}）: ${seed.covers.join("、")}\n開始画面が違えば goto で開いてください。`,
    };
  }

  /**
   * seed の操作を再生し、生成テストの seed 関数と同じく waitAfter・endPath の画面になるまで待つ。
   * 待たないと、ログインの通信が終わる前に次の goto でログインが打ち切られ、未ログインのまま進んでしまう
   * （ボタンを押した直後は画面遷移がまだ始まっておらず、settle の domcontentloaded はすぐ満たされる）
   */
  private async replaySeedSteps(seed: Seed, o: { here?: { skip: number; leave: string } } = {}): Promise<ToolOutcome> {
    // 手順の途中で別の利用者に切り替える: 設定で選ばれていれば、前の利用者をログアウトしてから（ログインしたまま残さない）
    const switching = !!this.loginSeed && this.loginSeed !== seed.name;
    if (switching) await this.logout().catch(() => {});
    // 同じ ID で同時にログインしない設定: この利用者を使う番を取る（前の利用者の番は返す）
    if (switching) releaseLogin(this);
    if (seedIsExclusive(seed)) {
      const busy = await this.holdLogin(loginKey(seed));
      if (busy) return { ok: false, text: busy };
    }
    this.loginSeed = seed.name;
    // seed の操作はシナリオの記録に含めない（テストでは seeds['<name>'](page) を呼ぶ）。再生の前からあった記録は残す
    const base = this.steps.length;
    const drop = () => {
      for (const s of this.steps.splice(base)) this.codeParts.delete(s.seq);
    };
    const fail = (why: string) => {
      drop();
      return { ok: false, text: `seed '${seed.name}' の再生に失敗しました: ${why}` };
    };
    const notReached = async (after: string, p: string) =>
      fail(`${after}の後、15 秒待っても ${p} になりません${await this.whereNow()}（ログインに失敗した・アプリの応答が遅い・アプリが変わった可能性）`);
    // seed の再生より前からあったページ（手順の途中の use-seed では、シナリオのコードに変数がある）
    const keep = new Set(this.names.keys());
    // 開くページの名前（page1, page2 …）を、seed を記録したときと同じにする（ほかに名前の付いたページが無いときだけ）
    if (![...this.names.values()].some((n) => n !== "page")) this.pageSeq = 0;
    /** 記録したときに操作していたページに切り替える（操作の少し後に開くページは、開くのを待つ） */
    const follow = async (name: string | undefined, after: string) => {
      if ((name ?? "page") === this.pageVar) return undefined;
      const sw = await this.execute("tab", { name: name ?? "page", intent: "seed を記録したときと同じページに切り替える" });
      return sw.ok ? undefined : fail(`${after}の後、ページ ${name ?? "page"} に切り替えられません（記録したときは別ウィンドウが開いた。アプリが変わった可能性）\n${sw.text}`);
    };
    for (const st of seed.steps.slice(o.here?.skip ?? 0)) {
      const out = await this.execute(st.call.name, st.call.input);
      if (!out.ok) return fail(`${st.code}（アプリが変わった可能性）\n${out.text}`);
      const lost = await follow(st.on, st.code);
      if (lost) return lost;
      if (st.rebind) this.rebindPrimary(keep);
      if (st.waitAfter && !(await this.reachPath(st.waitAfter))) return notReached(st.code, st.waitAfter);
    }
    if (seed.endPage) {
      const lost = await follow(seed.endPage, "最後の操作");
      if (lost) return lost;
    }
    if (o.here) {
      // ログイン後にどの画面へ移るかはアプリに任せる（元の画面に戻る・ホームに移る）
      if (!(await this.leavePath(o.here.leave))) return fail(`最後の操作の後、15 秒待ってもログイン画面のままです${await this.whereNow()}`);
      await this.page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
    } else if (seed.endPath) {
      if (!(await this.reachPath(seed.endPath))) return notReached("最後の操作", seed.endPath);
      // 最後の操作の通信（カートに追加など）が終わるのを待つ。ポーリングするアプリでは静かにならないので上限付き
      await this.page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
    }
    drop();
    // seed の終わりで操作しているページ（別ウィンドウのこともある）を、以降の最初のページ（page）にする
    this.rebindPrimary(keep);
    await this.settleAfterSeed(seed.name);
    return { ok: true, text: "" };
  }

  /**
   * 手順の途中で seed を再生する（手順の中で別の利用者としてログインする、など）。
   * シナリオの記録には seed の関数の呼び出し 1 行として残す。ログインの画面が変わっても、直すのは seed の 1 か所で済む。
   */
  private async useSeedMidway(seed: Seed, step: number, intent: string): Promise<ToolOutcome> {
    if (this.pageVar !== "page")
      return { ok: false, text: `手順の途中の use-seed は最初のページ（page）で使ってください（tab page で戻る）。\n${this.pageList()}` };
    const from = this.urlPath();
    // ログイン画面が出ていれば、そこに入力する。入口を開き直すと、ログインの後で元の画面に戻るアプリの戻り先が失われる。
    // 利用者の切り替えでログアウトする設定のときは、その操作で画面が変わるので、これまでどおり入口から
    const can = seedLoginHere(seed);
    const logsOut = !!this.loginSeed && this.loginSeed !== seed.name && seedLogsOut(getSeed(this.loginSeed));
    const here = can && !logsOut && (await this.reachPath(can.from, 1_000)) && (await isLoginScreen(this.page)) ? can : undefined;
    const replayed = await this.replaySeedSteps(seed, { here });
    if (!replayed.ok)
      return {
        ok: false,
        text: `${replayed.text}\n（別の利用者でログイン中なら、先に画面のログアウトを act で操作してから use-seed してください）`,
      };
    // 別ウィンドウで終わる seed は、そのウィンドウを page として受け取る（page = await seeds['<name>'](page);）
    // いつもの画面に着いたなら、入口から始めても同じなので、テストの書き方は変えない
    const elsewhere = !!here && !(seed.endPath && (await this.reachPath(seed.endPath, 100)));
    const code = seedCallCode(seed.name, elsewhere);
    this.record({ specStep: step, intent, kind: "goto", code, from });
    return {
      ok: true,
      text: `${here ? "出ていたログイン画面にそのまま入力して、" : ""}seed '${seed.name}' の操作 ${seed.steps.length - (here?.skip ?? 0)} 件を再生しました（現在 ${this.urlPath()}）: ${seed.covers.join("、")}\nrecorded: ${code}`,
    };
  }

  /**
   * 今の画面が p になるまで待つ。パス（/login）はアプリのドメインの画面で、URL パターンで比べる（別ドメインの IdP の同じパスでは止まらない）。
   * ホスト付き（idp.example.com/login）は別ドメインの画面
   */
  private async reachPath(p: string, timeout = 15_000): Promise<boolean> {
    const app = new URL(this.opts.baseURL).origin;
    const at = (u: URL) =>
      p.startsWith("/") ? u.origin === app && urlPattern(u.pathname + hashRoute(u.hash, false)) === urlPattern(p) : u.host + u.pathname.replace(/;[^/]*/g, "") === p;
    return this.page.waitForURL(at, { timeout }).then(
      () => true,
      () => false,
    );
  }

  /** 画面 p を離れるまで待つ（ログイン画面から、どこかの画面に移る） */
  private async leavePath(p: string, timeout = 15_000): Promise<boolean> {
    return this.page.waitForURL((u) => urlPattern(u.pathname + hashRoute(u.hash, false)) !== urlPattern(p), { timeout }).then(
      () => true,
      () => false,
    );
  }

  /** 失敗の説明に添える、今の画面とエラー表示 */
  private async whereNow(): Promise<string> {
    const alert = await this.page.getByRole("alert").first().textContent({ timeout: 500 }).catch(() => null);
    return `（現在 ${this.urlPath()}${alert?.trim() ? `、画面の表示: ${alert.trim()}` : ""}）`;
  }

  private async saveSeed(input: z.infer<typeof SaveSeedInput>): Promise<ToolOutcome> {
    const nonPre = this.steps.filter((s) => s.specStep !== 0);
    if (nonPre.length)
      return { ok: false, text: `save-seed は前提の操作（step: 0）だけを記録した時点で使ってください（手順の操作が ${nonPre.length} 件記録済み）` };
    const base = this.seed ? getSeed(this.seed) : undefined;
    const own = this.steps.filter((s) => s.call);
    if (!base && own.length === 0) return { ok: false, text: "前提を満たす操作が記録されていません" };
    // seed は、いま操作しているページで終わる（ログインすると業務の画面が別ウィンドウで開くアプリでは、そのウィンドウ）。
    // seed の関数はそのページを返すので、そのページを開いた操作が記録に入っている必要がある
    this.claimLatePages();
    const endPage = this.pageVar !== "page" ? this.pageVar : undefined;
    // 作り直しても、人が決めたこと（終わりにログアウトするか・書き換えたログアウトの操作）は引き継ぐ
    const previous = getSeed(input.name);
    const found = await findLogout(this.page).catch(() => undefined);
    const logout: Seed["logout"] = previous?.logout ?? (found ? { target: found } : base?.logout);
    const undeclared = undeclaredUses(this.steps);
    if (undeclared.length) return { ok: false, text: `save-seed できません: ${undeclaredText(undeclared)}` };
    if (endPage && !this.steps.some((s) => s.opens?.includes(endPage)))
      return { ok: false, text: `save-seed できません: 操作中のページ ${endPage} を開いた操作が記録にありません（${UNDECLARED_HOW(endPage)}）\n${this.pageList()}` };
    const seed: Seed = {
      name: input.name,
      covers: [...new Set([...(base?.covers ?? []), ...input.covers])],
      base: base?.name,
      // base の操作も展開して持つ（seed の関数を単独で実行できるように）
      steps: [
        // base の終わり: その画面になるのを待つ。別ウィンドウで終わる base なら、以降の操作はそのウィンドウを page として記録してある
        ...(base?.steps ?? []).map((s, i, arr) =>
          i === arr.length - 1 ? { ...s, ...(base?.endPath ? { waitAfter: base.endPath } : {}), ...(base?.endPage ? { rebind: base.endPage } : {}) } : s,
        ),
        ...own.map((s) => ({ intent: s.intent, kind: s.kind, code: s.code, call: s.call!, ...(s.pageAfter ? { on: s.pageAfter } : {}) })),
      ],
      endPath: ((u) => u.pathname + hashRoute(u.hash, false))(new URL(this.page.url())),
      ...(endPage ? { endPage } : {}),
      // ログアウトの操作: この画面から名前で見つける（無ければ base のもの）。押して確かめるのは seed-login・seed の確認のとき
      ...(logout ? { logout } : {}),
      ...(previous?.logoutOnEnd !== undefined ? { logoutOnEnd: previous.logoutOnEnd } : {}),
      // ログインする利用者: base の上に積んだなら base のもの（無ければ入力した値から推す。src/seeds.ts の seedLoginId）
      ...(base?.user ? { user: base.user } : {}),
      createdAt: new Date().toISOString(),
      createdBy: `${path.basename(this.opts.runDir)}/${this.opts.scenarioId}`,
    };
    // 同じ名前の seed があれば、同じ利用者・同じ前提の作り直しだけ認める。利用者か前提が違う seed で上書きすると、
    // それを使うほかのシナリオ・生成テスト（seeds['<name>'](page)）が黙って別の状態から始まる。
    // 並列の探索が同じ名前を同時に保存しても後から来た方が断られるよう、読み直しから保存までの間に await を挟まない
    const current = getSeed(input.name);
    const clash = current && seedClash(current, seed);
    if (clash)
      return {
        ok: false,
        text:
          `save-seed できません: seed '${input.name}' はすでにあり、${clash}。` +
          `上書きすると、この seed を使うほかのシナリオ・テストが別の状態から始まります。別の名前で save-seed してください（記録した操作はそのまま残っています）`,
      };
    if (!seed.user && current?.user && seedIsUser(seed, current.user) === true) seed.user = current.user;
    saveSeed(seed);
    // 生成テストは、この seed の関数（tests/seeds/index.ts）を新しいブラウザで毎回実行する。その関数を Playwright で 2 回続けて実行して確かめる。
    // 1 回目: いまのブラウザの状態（ログイン済み・前の操作で変わったデータ）に頼っていないか、記録した操作だけで待ちが足りているか
    // （探索の道具は操作のたびに読み込み・通信の終わりを待つが、テストのコードは記録した待ちしか無い）。
    // 2 回目: 実行のたびにデータが変わる seed（件数の確認・同じものを 2 度作る）。
    // 同じ利用者を同時に 1 つの処理だけが使う設定では確かめない（このセッションがログイン中。同時ログインを断るアプリでもある）
    const exclusive = seedIsExclusive(seed);
    const check = this.opts.verifySeed && !exclusive ? await this.opts.verifySeed(seed.name) : undefined;
    if (check && !check.ok) {
      // 確かめている間にほかの処理が同じ名前で保存し直していなければ、元に戻す
      const now = getSeed(seed.name);
      if (now?.createdAt === seed.createdAt && now.createdBy === seed.createdBy) {
        if (current) saveSeed(current);
        else deleteSeed(seed.name);
      }
      const second = /^2 回目/.test(check.reason ?? "");
      return {
        ok: false,
        text:
          `save-seed できません: seed の関数（tests/seeds/index.ts）をテストと同じく Playwright で実行すると、前提を満たせませんでした（${check.reason}）。` +
          `seed は${current ? "前のものに戻しました" : "保存していません"}。記録した操作はそのまま残っています。\n` +
          (second
            ? `1 回目の実行は通り、2 回目で落ちました。実行のたびにアプリのデータが変わる操作です。件数・合計のように実行のたびに変わる値を前提の確認にしていれば、` +
              `undo で外し、要素があることの確認（visible など）に変えてから save-seed し直してください。同じものを 2 度は作れない操作なら seed にせず、` +
              `このまま手順を続けてください（前提の操作はこのシナリオの記録に残ります）。\n`
            : `考えられる原因は 2 つです。\n` +
              `- 待ちが足りない: 探索では操作のたびに画面の読み込み・通信の終わりを待ちますが、テストのコードは待ちません。落ちた行の手前の操作の後に、` +
              `処理が終わったと分かる要素（次の画面の見出し・「送信しました」の表示など）を check visible で確かめる記録を入れてください` +
              `（undo で落ちた行の手前まで外し、check を足してから、続きの操作をやり直す）。\n` +
              `- いまのブラウザの状態に頼っている（すでにログインしていた・前に操作したデータが残っていた）: undo で直してください。\n` +
              `直してから save-seed し直してください。直せなければ seed にせず、このまま手順を続けてください（前提の操作はこのシナリオの記録に残ります）。\n`) +
          `確かめるための実行で、アプリのデータが変わっていることがあります。続ける前に画面を読み直してください。`,
      };
    }
    this.loginSeed = seed.name;
    // 手でログインして作った seed: 以後この利用者を使っている扱いにする（すでにログイン済みなので待たない。取れなくてもそのまま）
    if (exclusive) await acquireLogin(loginKey(seed), this, this.opts.scenarioId, 0);
    // 前提の操作は seed に移し、このシナリオも seed から始める扱いにする（生成テストは seeds['<name>'](page) + 開始画面への goto）
    const diff = recordSteps(own, this.titles, `${this.opts.scenarioId}@${path.basename(this.opts.runDir)}`, this.opts.runDir);
    emitMapUpdate(this.opts.events, diff, { actor: this.opts.scenarioId, scenarioId: this.opts.scenarioId, by: "explore" });
    this.steps.length = 0;
    this.codeParts.clear();
    this.seed = seed.name;
    // テストは seed の関数が返したページ（いま操作しているページ）を page として続ける
    this.rebindPrimary();
    const start = this.urlPath();
    // URL を直接開くとログインが切れるアプリ（画面マップの leaveGuard）では、開き直さない（seed の関数が開始画面で終わる）
    const reopen = !loadScreenMap().leaveGuard;
    if (reopen)
      this.record(
        { specStep: 0, intent: `seed '${seed.name}' の状態で開始画面を開く`, kind: "goto", code: `await page.goto(${q(start)});` },
        { name: "goto", input: { path: start, step: 0, intent: `seed '${seed.name}' の状態で開始画面を開く` } },
      );
    return {
      ok: true,
      text:
        `seed '${seed.name}' を保存しました（${seed.steps.length} 操作。満たす前提: ${seed.covers.join("、")}）。後続のシナリオは use-seed ${seed.name} で始められます。\n` +
        (check
          ? `seed の関数をテストと同じく Playwright で 2 回続けて実行し、前提を満たせることを確かめました（確かめるための実行で、アプリのデータが変わっていることがあります）。\n`
          : this.opts.verifySeed && exclusive
            ? `同じ利用者を同時に 1 つの処理だけが使う設定なので、seed の関数を実行しての確認はしていません。\n`
            : "") +
        (endPage ? `seed は別ウィンドウ（${endPage}）で終わります。以降はこのウィンドウが最初のページ（page）です（テストも page として受け取ります）。\n` : "") +
        `このシナリオの前提の操作も seed に移しました（テストは seed の状態から ${reopen ? `${start} を開いて` : `そのまま（${start}）`}始まります）。このまま手順を続けてください。`,
    };
  }

  /** 確認コードの受信箱の、ログインボタンを押す前の中身（mark で覚え、fill で新しいコードを見分ける） */
  private otpBefore?: string[];

  private async otp(input: z.infer<typeof OtpInput>): Promise<ToolOutcome> {
    const src = otpSource();
    if (!src) return { ok: false, text: "二段階認証の確認コードの取得元（TRAILCACHE_OTP）が設定されていません" };
    const specStep = input.step ?? this.currentStep();
    if (input.phase === "mark") {
      this.otpBefore = await otpCodes(src, input.user).catch(() => []);
      this.record({ specStep, intent: input.intent, kind: "action", code: `const otpBefore = await otp.codes(${q(input.user)});` });
      return { ok: true, text: `確認コードの受信箱の今の中身を覚えました（コード ${this.otpBefore.length} 件）` };
    }
    if (src.kind === "url" && !this.otpBefore)
      return {
        ok: false,
        text:
          "先に受信箱の中身を覚えていないので、どのコードが新しいか分かりません。ログインボタンを押す前に otp mark が要ります: " +
          "ログインの画面からやり直し（goto）、otp mark <利用者> → ログインボタンを押す → otp fill <利用者> の順にしてください",
      };
    let boxes = input.targets ?? [];
    let submit = input.submit;
    if (!boxes.length) {
      // 入力欄・送るボタンは画面から見つける（seed-login と同じ。src/crawler.ts）
      const { otpFormOf } = await import("./crawler.ts");
      const form = await otpFormOf(this.page);
      boxes = form.boxes;
      submit ??= form.submit;
      if (!boxes.length) return { ok: false, text: "確認コードの入力欄が画面に見つかりません。snapshot で欄を確かめ、targets（CLI では locator）で指定してください" };
    }
    const code = await waitOtp(src, input.user, this.otpBefore ?? []);
    const page = this.page;
    const pv = this.pageVar;
    if (boxes.length === 1) await toLocator(page, boxes[0]).fill(code);
    else for (const [i, b] of boxes.entries()) await toLocator(page, b).fill(code[i] ?? "");
    if (submit) await toLocator(page, submit).click();
    else await toLocator(page, boxes[boxes.length - 1]).press("Enter");
    await this.settle();
    const before = this.otpBefore ? "otpBefore" : "[]";
    this.otpBefore = undefined;
    this.record({
      specStep,
      intent: input.intent,
      kind: "action",
      code: `await otp.fill(${pv}, ${q(input.user)}, ${before}, [${boxes.map((b) => toCode(b, pv)).join(", ")}]${submit ? `, ${toCode(submit, pv)}` : ""});`,
    });
    return { ok: true, text: `確認コードを入れて送りました（現在 ${this.urlPath()}）` };
  }

  /**
   * 保存された値: 今の URL を別のページで開き直し、同じ入力欄が value かを確かめる。
   * 一致すれば、テストに同じ確かめ方（開き直したページでの toHaveValue）を残すコードを返す。違えば注意だけ返す
   */
  private async savedValue(spec: LocatorSpec, value: string): Promise<{ code?: string; note: string }> {
    const url = this.page.url();
    // URL を直接開くとログインが切れるアプリ・URL で開けない画面では確かめない
    if (loadScreenMap().leaveGuard || !/^https?:/.test(url)) return { note: "" };
    this.quietPage = true;
    let p: Page | undefined;
    try {
      p = await this.page.context().newPage();
      await p.goto(url, { timeout: 15_000 });
      const loc = toLocator(p, spec);
      const ok = await expect(loc).toHaveValue(resolveSecret(value), { timeout: CHECK_TIMEOUT }).then(() => true, () => false);
      if (!ok) {
        const n = await loc.count().catch(() => 0);
        if (n !== 1) return { note: "" }; // 開き直すと同じ欄が無い（入力の途中の画面など）: 確かめられない
        const actual = await loc.inputValue({ timeout: 1000 }).catch(() => "");
        return { note: `\n⚠ 同じ URL を開き直すと、この欄は ${JSON.stringify(truncate(actual, 80))}（画面の値と違う）。保存されていない可能性がある（期待結果が「保存される・残る」なら ok にしない）` };
      }
      const pv = this.pageVar;
      const sv = `saved${++this.savedSeq}`;
      // 保存の応答が遅いアプリでは、保存を押した直後に開き直すと保存前の値が出る。一致するまで開き直す（保存されなければ時間切れで落ちる）
      return {
        code: [
          `// 保存された値（同じ URL を開き直した画面）でも確かめる。保存の応答が遅いことがあるので、一致するまで開き直す`,
          `await expect(async () => {`,
          `  const ${sv} = await ${pv}.context().newPage();`,
          `  try {`,
          `    await ${sv}.goto(${pv}.url());`,
          `    await expect(${toCode(spec, sv)}).toHaveValue(${valueCode(value)}, { timeout: 2_000 });`,
          `  } finally {`,
          `    await ${sv}.close();`,
          `  }`,
          `}).toPass({ timeout: 20_000 });`,
        ].join("\n"),
        note: `\n（同じ URL を開き直した画面でも ${JSON.stringify(truncate(value, 40))} だったので、保存された値としてテストでも確かめる）`,
      };
    } catch {
      return { note: "" };
    } finally {
      await p?.close().catch(() => {});
      this.quietPage = false;
    }
  }

  // ---- helpers ---------------------------------------------------------------

  private record(s: Omit<RecordedStep, "seq" | "url" | "call">, call: ToolCall | undefined = this.currentCall, parts?: CodeParts): void {
    const seq = ++this.seq;
    this.undoneScreens.get(this.pageVar)?.delete(urlPattern(this.page.url()));
    this.steps.push({ seq, url: this.urlPath(), ...s, ...(this.pageVar !== "page" ? { pageAfter: this.pageVar } : {}), ...(call ? { call } : {}) });
    if (parts) this.codeParts.set(seq, parts);
  }

  /** コードの組み立て材料。1 回の操作で複数のダイアログが出たら、文言を入れる配列にテスト内で重ならない名前を付ける */
  private codeFor(pv: string, action: string, fx: OpEffects): CodeParts {
    return { pv, action, fx, ...(fx.dialogs.length > 1 ? { capture: `dialogs${++this.dialogVarSeq}` } : {}) };
  }

  /**
   * 押した操作の後に、処理の終わりを待つ行（テストは探索より速く次を操作するので、待たないと処理の途中の画面を操作する）。無ければ ""。
   * 1. 通信が始まった・URL が変わった操作で、新しい見出しが現れた: その見出しが出るのを待つ（次の画面・結果が出たことを確かめる）。
   *    押した要素が消えるのを待つだけでは、押した直後に文言が「送信中…」に変わった時点で待ちが終わってしまう
   * 2. 同じ画面のまま押した要素が消えた（読み込み直し・ダイアログを閉じるなど）: 消えるのを待つ。
   *    押した直後に同じ要素の文言が変わっていたら、変わった後の名前が消えるのも待つ
   * 3. 押した要素が残り、文言が一時的に変わっていた（保存 → 保存中… → 保存）: 変わった後の名前が消えるのを待つ
   */
  private async waitAfterClick(o: {
    clickLike: boolean;
    actedOn: Page;
    urlBefore: string;
    fx: OpEffects;
    loc: Locator;
    locCode: string;
    spec: LocatorSpec;
    pv: string;
    headsBefore: Heading[];
    labelBefore: string | null;
    labelDuring: string | null;
  }): Promise<string> {
    if (!o.clickLike || o.actedOn.isClosed() || this.page !== o.actedOn) return "";
    // 押して始まった通信（読み込み直しなど）が終わるまで待ってから数える（最大 5 秒。消えないボタンは通信が終われば打ち切る）
    await this.fetchesSince(this.lastActAt, 5_000);
    if (o.actedOn.isClosed() || o.fx.opened.length || o.fx.closed.length || o.fx.downloads.length) return "";
    const fetched = this.lastFetchAt >= this.lastActAt;
    const moved = this.urlPath() !== o.urlBefore;
    if ((fetched || moved) && !o.spec.frame) {
      const heading = await this.appearedHeading(o.headsBefore);
      if (heading) return `await expect(${o.pv}.getByRole('heading', { name: ${q(heading)}, exact: true })).toBeVisible();`;
    }
    if (moved) return "";
    const gone = (await o.loc.count().catch(() => 1)) === 0;
    const busy = await this.busyLocator(o);
    const busyLine = busy ? [`await expect(${busy}).toBeHidden();`] : [];
    return (gone ? [`await expect(${o.locCode}).toBeHidden();`, ...busyLine] : busyLine).join("\n");
  }

  /**
   * 操作の直後に出ていた処理中の表示（「送信中…」）が消えるまで待ち（最大 5 秒）、消えたものを待つ行を返す。
   * 操作の前からあった表示と、消えなかった表示（オフラインの「送信待ち」など）は待たない
   */
  private async busyWaits(page: Page, pv: string, before: string[], during: string[]): Promise<string> {
    // 操作の後に出て、もう消えた表示も入れる（ページの中で覚えているお知らせの領域の文言。接続が戻ってから送る、など少し遅れて出るもの）
    const seen = page.isClosed() ? [] : (await liveSince(page, this.lastActAt)).filter((t) => t.length <= 30 && BUSY_TEXT.test(t));
    const fresh = [...new Set([...during, ...seen])].filter((t) => !before.includes(t));
    if (!fresh.length) return "";
    const until = Date.now() + 5_000;
    let left = fresh;
    while (left.length && Date.now() < until && !page.isClosed()) {
      await page.waitForTimeout(150).catch(() => {});
      const now = await busyStatusTexts(page);
      left = fresh.filter((t) => now.includes(t));
    }
    return fresh
      .filter((t) => !left.includes(t))
      .map((t) => `await expect(${pv}.getByText(${q(t)}, { exact: true })).toHaveCount(0);`)
      .join("\n");
  }

  /** 操作の前に無かった見出しのうち、一意に当たるもの（ダイアログの外を先に。数字を含む名前は件数・時刻で変わるので使わない） */
  private async appearedHeading(before: Heading[]): Promise<string | undefined> {
    const had = new Set(before.map((h) => h.name));
    const now = (await visibleHeadings(this.page)).filter((h) => !had.has(h.name) && !/\d/.test(h.name) && h.name.length <= 60);
    for (const h of [...now.filter((h) => !h.inDialog), ...now.filter((h) => h.inDialog)])
      if ((await this.page.getByRole("heading", { name: h.name, exact: true }).count().catch(() => 0)) === 1) return h.name;
    return undefined;
  }

  /**
   * 押した直後に同じ要素の文言が変わり（「送信中…」）、今はその名前の要素が無い: その名前のロケーターのコード。
   * 今もその名前で残っているなら（フォロー → フォロー中）、処理中の一時的な文言ではないので使わない
   */
  private async busyLocator(o: { spec: LocatorSpec; pv: string; labelBefore: string | null; labelDuring: string | null }): Promise<string | undefined> {
    if (o.spec.by !== "role" || !o.labelBefore || !o.labelDuring || o.labelDuring === o.labelBefore || o.labelDuring.length > 40) return undefined;
    const busy: LocatorSpec = { by: "role", value: o.spec.value, name: o.labelDuring, exact: true, ...(o.spec.within ? { within: o.spec.within } : {}), ...(o.spec.frame ? { frame: o.spec.frame } : {}) };
    if ((await toLocator(this.page, busy).count().catch(() => 1)) !== 0) return undefined;
    return toCode(busy, o.pv);
  }

  /** since 以後に始まった fetch / XHR が終わるまで待つ（最大 timeout）。終わった後、画面が描き変わるまで少し待つ */
  private async fetchesSince(since: number, timeout: number): Promise<void> {
    const until = Date.now() + timeout;
    const busy = () => [...this.pendingFetches.values()].some((t) => t >= since);
    if (!busy()) return;
    while (busy() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    await this.page.waitForTimeout(150).catch(() => {});
  }

  /** タブの切り替え・クローズは仕様の手順番号を持たないので、直前の記録と同じ手順に入れる */
  private currentStep(): number {
    return this.steps.at(-1)?.specStep ?? 0;
  }

  private async settle(): Promise<void> {
    if (this.page.isClosed()) return;
    await this.page.waitForLoadState("domcontentloaded").catch(() => {});
    // 探索時のみ。生成コードでは使わない。待つ間にページが自分で閉じることがある（SSO のポップアップが
    // postMessage の後に window.close() するなど）。閉じたら元のページへの切り替えは endOp が行う
    await this.page.waitForTimeout(250).catch(() => {});
    if (this.page.isClosed()) return;
    this.titles.set(this.urlPath(), await this.page.title().catch(() => ""));
  }

  private async aria(loc: Locator): Promise<string> {
    return loc.ariaSnapshot({ timeout: 3_000 }).catch(() => "");
  }

  /** 開いているダイアログ（role=dialog / alertdialog / <dialog open>）の名前。無ければ空文字 */
  async dialogNote(page: Page): Promise<string> {
    const names = await page
      .evaluate(() => {
        const out: string[] = [];
        for (const el of Array.from(document.querySelectorAll("[role=dialog],[role=alertdialog],dialog[open]"))) {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
          const by = el.getAttribute("aria-labelledby");
          const name =
            el.getAttribute("aria-label") ??
            (by ? by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ") : "") ??
            "";
          const heading = el.querySelector("h1,h2,h3,[role=heading]")?.textContent ?? "";
          out.push(`${el.getAttribute("role") ?? "dialog"}「${(name || heading).trim() || "（名前なし）"}」`);
        }
        return out;
      })
      .catch(() => [] as string[]);
    return names.length ? `開いているダイアログ: ${names.join("、")}（画面の操作を遮っていることがある。閉じるか、ダイアログの中を操作する）` : "";
  }

  /** ページ全体のアクセシビリティツリー。ariaSnapshot は iframe の中を含まないので、iframe ごとの中身と指定方法を後ろに付ける。
   * 要素が多すぎて打ち切られたら、空にせず main だけで取り直し、それも無理ならそう書く（「変化なし」と取り違えない） */
  private async ariaPage(page = this.page): Promise<string> {
    const key = urlPattern(page.url());
    const layers = await scanLayers(page);
    // frameset の画面には body が無い（body を待つと 3 秒待って失敗する）。中身は下の各フレーム
    let snap = layers.frameset ? SNAP_FRAMESET : this.heavyPages.has(key) ? null : await page.locator("body").ariaSnapshot({ timeout: 3_000 }).catch(() => null);
    if (snap === null) {
      if (!this.heavyPages.has(key)) await drainPage(page);
      this.heavyPages.add(key);
      const dialogs = await this.dialogNote(page);
      // main も打ち切られた画面では取り直さない。打ち切られた取得はページの中で動き続け、
      // 直後の操作（要素を探す処理）が待たされて、操作そのものがタイムアウトする
      let main: string | null = null;
      if (!this.veryHeavyPages.has(key) && (await page.locator("main").count().catch(() => 0))) {
        main = await page.locator("main").first().ariaSnapshot({ timeout: 3_000 }).catch(() => null);
        if (main === null) {
          this.veryHeavyPages.add(key);
          await drainPage(page);
        }
      }
      snap = [
        main === null ? SNAP_FAILED : SNAP_MAIN_ONLY,
        ...(dialogs ? [dialogs] : []),
        ...(main === null ? [] : [`- main:`, ...main.split("\n").map((l) => `  ${l}`)]),
      ].join("\n");
    }
    const notes = layerNotes(layers);
    if (notes.length) snap += `\n${notes.join("\n")}`;
    const frames = await this.frameSections(page);
    if (frames.length) snap += `\n${frames.join("\n")}`;
    this.lastAria.set(page, snap);
    return snap;
  }

  /**
   * 画面の中のフレーム（iframe・frameset の frame）を、外側から順に並べる（入れ子は 3 段まで。--frame で指定できるのは 2 段まで）。
   * スナップショットのフレームごとの見出しと、フレームを横断した候補の一覧（frameHits）で使う
   */
  private async frameList(parent: Frame, parentSpec?: LocatorSpec, depth = 0): Promise<FrameInfo[]> {
    if (depth >= 3) return [];
    const out: FrameInfo[] = [];
    const siblings = parent.childFrames();
    for (const [i, child] of siblings.entries()) {
      const attrs = await child
        .frameElement()
        .then((el) =>
          el.evaluate((node) => {
            const e = node as Element;
            return { tag: e.tagName.toLowerCase(), title: e.getAttribute("title"), testid: e.getAttribute("data-testid"), name: e.getAttribute("name"), id: e.id, src: (e as HTMLIFrameElement).src };
          }),
        )
        .catch(() => undefined);
      if (!attrs) continue;
      // frameset の <frame> は iframe[…] では当たらない
      const tag = attrs.tag === "frame" ? "frame" : "iframe";
      const base: LocatorSpec = attrs.title
        ? { by: "title", value: attrs.title, exact: true }
        : attrs.testid
          ? { by: "testid", value: attrs.testid }
          : attrs.name
            ? { by: "css", value: /^[A-Za-z_][\w-]*$/.test(attrs.name) ? `${tag}[name=${attrs.name}]` : `${tag}[name="${attrs.name}"]` }
            : attrs.id
              ? { by: "css", value: `#${attrs.id}` }
              : { by: "css", value: tag, nth: i };
      const spec: LocatorSpec = parentSpec ? { ...base, frame: parentSpec } : base;
      // 通信をブロックした iframe はブラウザのエラーページになり URL が変わるので、iframe 要素の src で判断する
      const url = /^https?:/.test(attrs.src) ? attrs.src : child.url();
      let origin = "";
      try {
        origin = new URL(url).origin;
      } catch {}
      const blocked = /^https?:/.test(origin) && origin !== new URL(this.opts.baseURL).origin && !config.allowedOrigins.includes(origin);
      // 入れ子は外側から " >> " でつなぐ（CLI の --frame がそのまま受け付ける形）。3 段目は指定できない
      const cli = parentSpec?.frame ? undefined : parentSpec ? `${toCli(parentSpec)} >> ${toCli(base)}` : toCli(base);
      out.push({ frame: child, spec, cli, nested: !!parentSpec, url, origin, blocked });
      out.push(...(await this.frameList(child, spec, depth + 1)));
    }
    return out;
  }

  private async frameSections(page: Page): Promise<string[]> {
    const out: string[] = [];
    for (const f of await this.frameList(page.mainFrame())) {
      const body = f.blocked ? "" : await f.frame.locator("body").ariaSnapshot({ timeout: 3_000 }).catch(() => "");
      const how = !f.cli ? "3 段目の入れ子の iframe（--frame では指定できません）" : f.nested ? `入れ子の iframe。--frame "${f.cli}"` : `--frame "${f.cli}"`;
      out.push(`- ${FRAME_HEAD} [${how}] (${f.url}):`);
      if (f.blocked) out.push(`  （通信をブロックしたオリジン ${f.origin} のため中身なし。TRAILCACHE_ALLOWED_ORIGINS で許可できる）`);
      else out.push(...(body ? body.split("\n").map((l) => `  ${l}`) : ["  （空）"]));
    }
    return out;
  }

  /**
   * フレームを横断した候補の一覧: 指定したロケーター（--frame を除く）が、ほかのフレーム（と、フレームの外）で何件当たるかと、その中身。
   * フレームで組んだ画面では、同じ名前・似た名前のリンクがメニューのフレームと本文のフレームの両方にあり、
   * フレームごとに probe しないと候補がそろわない。1 回でそろえて、どのフレームのどれを使うかを選べるようにする。
   * 自動では置き換えない（記録するコードは、探索担当が確かめた指定だけにする）
   */
  private async frameHits(spec: LocatorSpec): Promise<{ total: number; text: string }> {
    const frames = (await this.frameList(this.page.mainFrame())).filter((f) => f.cli && !f.blocked);
    if (!frames.length) return { total: 0, text: "" };
    const { frame: own, ...bare } = spec;
    const ownCli = own ? JSON.stringify(own) : "";
    const rows: string[] = [];
    let total = 0;
    let places = 0;
    const add = async (where: string, loc: Locator) => {
      const n = await loc.count().catch(() => 0);
      if (!n) return;
      total += n;
      places++;
      rows.push(`- ${where}: ${n} 件`);
      for (let i = 0; i < Math.min(n, FRAME_HIT_CANDIDATES); i++) rows.push(`  候補[${i}]: ${truncate((await this.aria(loc.nth(i))).replace(/\n\s*/g, " | "), 160)}`);
      if (n > FRAME_HIT_CANDIDATES) rows.push(`  ...ほか ${n - FRAME_HIT_CANDIDATES} 件`);
    };
    // フレームを指定して探したときは、フレームの外（最上位の文書）も見る
    if (own) await add("フレームの外（--frame なし）", toLocator(this.page, bare));
    for (const f of frames) {
      if (ownCli && JSON.stringify(f.spec) === ownCli) continue;
      await add(`--frame "${f.cli}" (${this.frameUrl(f.url)})`, toLocator(this.page, { ...bare, frame: f.spec }));
    }
    if (!rows.length) return { total: 0, text: "" };
    return { total, text: `${own ? "ほかのフレームの一致" : "フレームの中の一致"}（${places} か所・計 ${total} 件。使うものに合わせて --frame を付ける。自動では選ばない）:\n${rows.join("\n")}\n` };
  }

  /** フレームの URL の短い書き方（アプリ内はパス＋クエリ） */
  private frameUrl(url: string): string {
    try {
      const u = new URL(url);
      return u.origin === new URL(this.opts.baseURL).origin ? u.pathname + u.search : url;
    } catch {
      return url;
    }
  }

  /**
   * 0 件のときの手掛かり（無ければ空文字。あれば改行で終わる）:
   * - 名前の表記が違うだけの要素（全角の「ＯＫ」、字間に空白のある「は い」）。画面の表記どおりの指定を返す
   * - role では当たらないが文言では当たる要素（role の無い div のボタン、aria-hidden の中）
   * 自動では置き換えない（記録するコードは、探索担当が確かめた指定だけにする）
   */
  private async nearMisses(spec: LocatorSpec): Promise<string> {
    // そのままの指定で、ほかのフレーム（フレームの外）に当たるもの。当たるなら、名前の近い要素からフレームの中のそのままの一致は外す（二重に出さない）
    const inFrames = await this.frameHits(spec);
    const wanted = spec.by === "role" ? spec.name : ["text", "label", "placeholder", "title"].includes(spec.by) ? spec.value : undefined;
    if (!wanted || !looseKey(wanted)) return inFrames.text;
    const key = looseKey(wanted);
    const out: string[] = inFrames.text ? [inFrames.text.trimEnd()] : [];
    const snap = await this.ariaPage();
    let frame = "";
    const seen = new Set<string>();
    const hits: { role: string; name: string; frame: string }[] = [];
    for (const line of snap.split("\n")) {
      if (/^- /.test(line)) frame = line.startsWith(`- ${FRAME_HEAD} [`) ? (line.match(/\[(--frame ".*?")\] \(/)?.[1] ?? "") : "";
      const m = line.match(/^\s*- ([\w-]+) "((?:[^"\\]|\\.)*)"/);
      if (!m) continue;
      const name = m[2].replace(/\\(.)/g, "$1");
      // 表記をそろえれば一致するのに、そのままでは一致しない名前だけ（そのままで一致するなら、別の理由で 0 件）
      if (!looseKey(name).includes(key) || (name.toLowerCase().includes(wanted.toLowerCase()) && (!frame || inFrames.total > 0))) continue;
      const id = `${m[1]}|${name}|${frame}`;
      if (!seen.has(id)) hits.push({ role: m[1], name, frame });
      seen.add(id);
    }
    // 同じロールを先に
    hits.sort((a, b) => Number(b.role === spec.value) - Number(a.role === spec.value));
    if (hits.length)
      out.push(
        `名前の近い要素（全角・半角、空白の違い、または iframe・frame の中。画面の表記どおりに指定する）: ` +
          hits.slice(0, 4).map((h) => `${toCli({ by: "role", value: h.role, name: h.name })}${h.frame ? ` ${h.frame}` : ""}`).join(" / "),
      );
    if (spec.by === "role" && spec.name) {
      const byText: LocatorSpec = { by: "text", value: spec.name, exact: true, ...(spec.within ? { within: spec.within } : {}), ...(spec.frame ? { frame: spec.frame } : {}) };
      const loc = toLocator(this.page, byText);
      const n = await loc.count().catch(() => 0);
      let visible = 0;
      for (let i = 0; i < Math.min(n, 5); i++) if (await loc.nth(i).isVisible().catch(() => false)) visible++;
      if (visible)
        out.push(
          `role=${spec.value} では 0 件だが、文言では当たる: ${toCli(byText)} が ${visible} 件表示されている` +
            `（role の付いていない要素か、aria-hidden の中にある。押せる見た目なら ${toCli(byText)} で指定する）`,
        );
      // 表示されていない（display: none など）だけで、ページにはある: 行にカーソルを合わせると出る操作など
      if (!spec.frame) {
        const hidden = this.page.getByRole(spec.value as Parameters<Page["getByRole"]>[0], { name: spec.name, exact: spec.exact, includeHidden: true });
        const n = await hidden.count().catch(() => 0);
        if (n) out.push(`role=${spec.value} "name=${spec.name}" は ${n} 件あるが、表示されていない:\n${await this.candidates(hidden, n)}`);
      }
    }
    return out.length ? `${out.join("\n")}\n` : "";
  }

  /** 部分一致で複数一致した指定を完全一致にしたとき、1件に絞れればその指定を返す */
  /**
   * 名前の無いロケーター（role だけ・css）で1件に当たる要素が、表の行・一覧の項目・記事の中にあれば、その入れ物を名前で指定した within を付けた指定を返す。
   * 入れ物の名前は、入れ物の文言から、それだけで入れ物が1つに決まり、その中で要素が1件になる語を選ぶ（番号のような数字を含む語を先に試す）
   */
  private async anchorUnnamed(spec: LocatorSpec): Promise<LocatorSpec | undefined> {
    if (spec.within || spec.nth !== undefined) return undefined;
    if (!((spec.by === "role" && !spec.name) || spec.by === "css")) return undefined;
    const box = await toLocator(this.page, spec)
      .evaluate((el) => {
        const c = el.closest("tr, [role=row], li, [role=listitem], article, [role=article]");
        if (!c) return undefined;
        const tags: Record<string, string> = { TR: "row", LI: "listitem", ARTICLE: "article" };
        return { role: c.getAttribute("role") ?? tags[c.tagName], text: (c as HTMLElement).innerText ?? c.textContent ?? "" };
      })
      .catch(() => undefined);
    if (!box?.role || !["row", "listitem", "article"].includes(box.role)) return undefined;
    const words = [...new Set(box.text.split(/\s+/).map((w) => w.trim()).filter((w) => w.length >= 3 && w.length <= 40))];
    words.sort((a, b) => Number(/\d/.test(b)) - Number(/\d/.test(a)));
    for (const w of words.slice(0, 8)) {
      const within: LocatorSpec = { by: "role", value: box.role, name: w };
      const container = toLocator(this.page, { ...within, ...(spec.frame ? { frame: spec.frame } : {}) });
      if ((await container.count().catch(() => 0)) !== 1) continue;
      const cand: LocatorSpec = { ...spec, within };
      if ((await toLocator(this.page, cand).count().catch(() => 0)) === 1) return cand;
    }
    return undefined;
  }

  private async exactIfUnique(spec: LocatorSpec): Promise<LocatorSpec | undefined> {
    if (spec.exact || spec.nth !== undefined) return undefined;
    const hasText = spec.by === "role" ? !!spec.name : ["label", "text", "placeholder"].includes(spec.by);
    if (!hasText) return undefined;
    const exact = { ...spec, exact: true };
    return (await toLocator(this.page, exact).count()) === 1 ? exact : undefined;
  }

  private async candidates(loc: Locator, count: number): Promise<string> {
    const out: string[] = [];
    let hiddenRow = "";
    for (let i = 0; i < Math.min(count, 4); i++) {
      const snap = await this.aria(loc.nth(i));
      if (snap.trim()) {
        out.push(`候補[${i}]: ${truncate(snap.replace(/\n\s*/g, " | "), 200)}`);
        continue;
      }
      // 表示されていない要素（display: none など）はアクセシビリティツリーに無い。文言と、入っている行を出す
      const h = await loc
        .nth(i)
        .evaluate((el) => {
          const row = el.closest("tr, [role=row], li");
          // （関数を変数に入れない: tsx が付ける __name がページの中には無い）
          const rowText = row ? (row as HTMLElement).innerText.replace(/\s+/g, " ").trim() : "";
          // 行を 1 つに決める語（同じ一覧のほかの行に無い語）
          const others = row ? [...(row.parentElement?.children ?? [])].filter((x) => x !== row).map((x) => (x as HTMLElement).innerText.replace(/\s+/g, " ").trim()) : [];
          const rowKey = rowText.split(" ").find((w) => w.length >= 2 && !others.some((o) => o.includes(w))) ?? "";
          return { tag: el.tagName.toLowerCase(), text: (el.textContent ?? "").replace(/\s+/g, " ").trim(), label: el.getAttribute("aria-label") ?? el.getAttribute("title") ?? "", rowText, rowKey };
        })
        .catch(() => undefined);
      if (!h) {
        out.push(`候補[${i}]: `);
        continue;
      }
      out.push(`候補[${i}]: （表示されていない）${h.tag} 「${truncate(h.label || h.text, 40)}」${h.rowText ? `（行「${truncate(h.rowText, 60)}」の中）` : ""}`);
      hiddenRow ||= h.rowKey || h.rowText.split(" ")[0];
    }
    if (count > 4) out.push(`...ほか ${count - 4} 件`);
    if (hiddenRow) {
      const key = hiddenRow;
      out.push(
        `表示されていない要素は、入っている行にカーソルを合わせると出ることがある: act hover role=row "name=${key}" の後に、` +
          `act click role=button name=<文言> --within "role=row name=${key}"（テストにも hover が残る）`,
      );
    }
    return out.join("\n");
  }

  /** 複数のページが開いているときだけ、どのページの結果かを先頭に付ける */
  private pageHeader(): string {
    return this.openPages().length > 1 ? `page: ${this.pageVar}\n` : "";
  }

  /** 開いているページの一覧（* = 操作中） */
  pageList(): string {
    const rows = [...this.names].map(([p, n]) => {
      if (p.isClosed()) return `  ${n}  （閉じた）`;
      return `${p === this.page ? "*" : " "} ${n}  ${this.urlOf(p)}${this.titles.get(this.urlOf(p)) ? ` — ${this.titles.get(this.urlOf(p))}` : ""}`;
    });
    return `pages（* = 操作中。tab <name> で切り替え）:\n${rows.join("\n")}`;
  }

  private urlOf(p: Page): string {
    try {
      const u = new URL(p.url());
      return u.origin === new URL(this.opts.baseURL).origin ? appLocation(u) : u.href;
    } catch {
      return p.url();
    }
  }

  private urlPath(): string {
    return this.urlOf(this.page);
  }

  /** 人間向けスクリーンショット（LLMには送らない）。highlight 指定時は対象要素を赤枠で囲む */
  private async shot(label: string, highlight?: Locator): Promise<string | undefined> {
    const name = `${String(++this.shotSeq).padStart(3, "0")}-${label}.jpg`;
    const file = path.join(this.shotsDir, name);
    try {
      if (highlight) {
        await highlight.evaluate((el) => {
          const s = (el as HTMLElement).style;
          s.setProperty("outline", "3px solid #ef4444");
          s.setProperty("outline-offset", "2px");
        });
      }
      await this.page.screenshot({ path: file, type: "jpeg", quality: 60 });
      if (highlight) {
        await highlight.evaluate((el) => {
          const s = (el as HTMLElement).style;
          s.removeProperty("outline");
          s.removeProperty("outline-offset");
        });
      }
    } catch {
      return undefined;
    }
    const rel = path.relative(this.opts.runDir, file).replace(/\\/g, "/");
    this.opts.events.emit("screenshot", { path: rel, label, page: this.pageVar }, this.opts.scenarioId);
    return rel;
  }
}

/**
 * 登録済みの秘密の値が平文で渡されたら、参照（env:NAME）にする。仕様に書かれた値を LLM がそのまま打った・以前の記録に平文が残っている場合でも、
 * 記録とコードに平文を残さず、トレースも止める
 */
function withSecretRef(name: string, input: Record<string, unknown>): Record<string, unknown> {
  const v = input.value;
  if (typeof v !== "string" || !v) return input;
  let ref: string | undefined;
  if ((name === "act" && (input.action === "fill" || input.action === "type")) || (name === "check" && input.kind === "has_value")) ref = refOf(v);
  else if (name === "check" && (input.kind === "contains_text" || input.kind === "has_text") && secretName(scrub(v))) ref = scrub(v);
  return ref ? { ...input, value: ref } : input;
}

/** 記録するステップの付加情報（操作したページ・開いたページ・ダイアログ） */
function stepMeta(pv: string, fx: OpEffects): Pick<RecordedStep, "page" | "opens" | "dialogs"> {
  return {
    ...(pv !== "page" ? { page: pv } : {}),
    ...(fx.opened.length ? { opens: fx.opened.map((o) => o.name) } : {}),
    ...(fx.dialogs.length ? { dialogs: fx.dialogs } : {}),
  };
}

/** LLM に返す、操作で起きたこと（新しいページ・閉じたページ・ダイアログ）の説明 */
function effectsText(fx: OpEffects & { switched?: "opened" | "closed" }, s: BrowserSession): string {
  const lines: string[] = [];
  for (const d of fx.dialogs) {
    const resp = d.response === "accept" ? `accept${d.text !== undefined ? `（入力: ${JSON.stringify(d.text)}）` : ""}` : "dismiss（キャンセル）";
    lines.push(`dialog: ${d.type}「${d.message}」→ ${resp}`);
    if (d.type !== "alert" && d.type !== "beforeunload" && d.response === "dismiss")
      lines.push(`  （OK を選ぶ必要があったなら、undo して --dialog accept${d.type === "prompt" ? ' / --prompt "…"' : ""} を付けてやり直す。ブラウザの状態は戻らない）`);
  }
  for (const d of fx.downloads) {
    let head = "";
    try {
      head = fs.readFileSync(d.file, "utf8").slice(0, 400);
    } catch {}
    const text = /[\u0000-\u0008]/.test(head) ? "（バイナリ）" : JSON.stringify(head);
    lines.push(`ダウンロード ${d.name}: ${d.filename}（check download_name / download_contains で検証できる）\n  先頭: ${text}`);
  }
  for (const o of fx.opened) lines.push(`新しいページ ${o.name} が開きました。以降の操作は ${o.name} に対して行う（元のページに戻る: tab ${o.opener}）`);
  for (const c of fx.closed) lines.push(`${c} が閉じました`);
  if (fx.switched === "closed") lines.push(`操作するページ: ${s.pageVar}`);
  if (fx.opened.length || fx.closed.length) lines.push(s.pageList());
  return lines.length ? `\n${lines.join("\n")}` : "";
}

/** ロケーターがただ 1 つの選択欄（select）に当たれば、選ばれている選択肢の値と表示。select でなければ undefined */
async function selectState(loc: Locator): Promise<{ value: string; label: string; multiple: boolean } | undefined> {
  if ((await loc.count().catch(() => 0)) !== 1) return undefined;
  const st = await loc
    .evaluate((el) => {
      if (!(el instanceof HTMLSelectElement)) return null;
      return { value: el.value, label: (el.selectedOptions[0]?.textContent ?? "").replace(/\s+/g, " ").trim(), multiple: el.multiple };
    }, undefined, { timeout: 1000 })
    .catch(() => null);
  return st ?? undefined;
}

/** 選択欄に文言の check をしたときの断りと、選ばれている値の確かめ方 */
function selectTextRefusal(spec: LocatorSpec, sel: { value: string; label: string; multiple: boolean }, step: number, expected?: number): string {
  const scope = `${spec.within ? ` --within "${toCli(spec.within)}"` : ""}${spec.frame ? ` --frame "${toCli(spec.frame)}"` : ""}`;
  const target = toCli(spec);
  const tail = `${scope} --step ${step}${expected ? ` --expected ${expected}` : ""}`;
  const now = sel.value === "" ? `今は未選択（値が空の選択肢${sel.label ? `「${sel.label}」` : ""}）` : `今は value=${JSON.stringify(sel.value)}（表示「${sel.label}」）`;
  return (
    `not executed: ${target} は選択欄（select）です。文言の check（contains_text / has_text）は選択肢すべての文言と比べるので、どれが選ばれていても通り、選ばれている値を確かめられません。\n` +
    `選ばれている選択肢は has_value で確かめてください（比べるのは option の value。${now}）:\n` +
    `  check has_value ${target} --value "<value>"${tail}\n` +
    `  未選択（「選択してください」など値が空の選択肢）であること: check has_value ${target} --value ""${tail}` +
    (sel.multiple ? `\n（複数選択の欄は、選ばれた option の数を check count css=option:checked --within "${target}" --value N で確かめる）` : "") +
    `\n選択肢の一覧そのもの（ある・ない）を確かめるなら、option の数を数える: check count role=option "name=…" exact --within "${target}" --value 1（ないことは --value 0）`
  );
}

/** 開いた操作が記録に無いページの直し方（探索担当への案内） */
const UNDECLARED_HOW = (name: string) =>
  `テストのコードに ${name} の宣言が無いので、${name} への操作は記録できません。tab ${name} --close で閉じて元のページに戻り、${name} を開く操作を act でやり直してください。新しいページとして開き直され、記録されます`;

/**
 * 記録したコードが使っているのに、それより前に宣言の無い変数（page2・download1 など）。
 * 記録はそのままテストのコードになるので、保存（finish・save-seed）の前に確かめる。空なら問題なし
 */
export function undeclaredUses(steps: Pick<RecordedStep, "code">[]): { name: string; index: number; line: string }[] {
  const declared = new Set(["page"]);
  const out: { name: string; index: number; line: string }[] = [];
  for (const [index, st] of steps.entries()) {
    for (const line of st.code.split("\n")) {
      // 文字列・正規表現・コメントの中は見ない
      const bare = line
        .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, "''")
        .replace(/\(\/(?:[^/\\\n]|\\.)+\/[a-z]*\)/g, "()")
        .replace(/\/\/.*$/, "");
      const decl = bare.match(/^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)/)?.[1];
      for (const m of bare.matchAll(/(?<![\w$.])((?:page|download|dialogs?)\d+)(?![\w$])/g)) {
        if (m[1] !== decl && !declared.has(m[1]) && !out.some((o) => o.name === m[1])) out.push({ name: m[1], index, line: line.trim() });
      }
      if (decl) declared.add(decl);
    }
  }
  return out;
}

/** 宣言の無い変数を使っている記録の説明と直し方（finish を受け付けないときに返す） */
export function undeclaredText(uses: ReturnType<typeof undeclaredUses>): string {
  const first = uses[0].name;
  return (
    `記録したコードが、宣言の無い変数を使っています（このままではテストが動きません）:\n` +
    uses.map((u) => `- ${u.name}: ${u.index + 1} 件目の記録「${u.line}」`).join("\n") +
    `\n${first} を開いた操作が記録に無い（undo で外した・記録の外で開いた）のが原因です。${first} を使っている記録を undo で外し、` +
    `tab ${first} --close で閉じてから、開く操作を act でやり直してください`
  );
}

/**
 * 操作 1 回分のコード。新しいページ・ウィンドウのクローズ・ダイアログがあれば、それを待つ・応答するコードで操作を挟む:
 *   const page1Promise = page.waitForEvent('popup');
 *   page.once('dialog', (dialog) => dialog.accept());
 *   await page.getByRole('button', { name: '…' }).click();
 *   const page1 = await page1Promise;
 */
export function composeCode(p: CodeParts): string {
  const pre: string[] = [];
  const post: string[] = [];
  for (const o of p.fx.opened) {
    pre.push(o.event === "popup" ? `const ${o.name}Promise = ${o.opener}.waitForEvent('popup');` : `const ${o.name}Promise = ${p.pv}.context().waitForEvent('page');`);
    post.push(`const ${o.name} = await ${o.name}Promise;`);
  }
  for (const c of p.fx.closed) {
    pre.push(`const ${c}Closed = ${c}.waitForEvent('close');`);
    post.push(`await ${c}Closed;`);
  }
  for (const d of p.fx.downloads ?? []) {
    pre.push(`const ${d.name}Promise = ${d.page}.waitForEvent('download');`);
    post.push(`const ${d.name} = await ${d.name}Promise;`);
  }
  const byPage = new Map<string, DialogRecord[]>();
  for (const d of p.fx.dialogs) byPage.set(d.page, [...(byPage.get(d.page) ?? []), d]);
  const openedNames = new Set(p.fx.opened.map((o) => o.name));
  for (const [pg, ds] of byPage) {
    // 同じ操作で開いたページのダイアログは、そのページの変数がまだ無いのでコンテキストで待つ
    const target = openedNames.has(pg) ? `${p.pv}.context()` : pg;
    const resp = (d: DialogRecord) => (d.response === "accept" ? `dialog.accept(${d.text !== undefined ? q(d.text) : ""})` : "dialog.dismiss()");
    const capture = p.capture && p.fx.dialogs[0].page === pg ? p.capture : undefined;
    if (ds.length === 1) {
      if (!capture) pre.push(`${target}.once('dialog', (dialog) => ${resp(ds[0])});`);
      else pre.push(`let ${capture} = '';`, `${target}.once('dialog', (dialog) => {`, `  ${capture} = dialog.message();`, `  return ${resp(ds[0])};`, `});`);
      continue;
    }
    // 1 回の操作で複数のダイアログ: 順番に応答し、操作の後でリスナーを外す（文言は配列に取っておく）
    const list = capture ?? `${pg}Dialogs${p.capture ?? ""}`;
    const same = ds.every((d) => resp(d) === resp(ds[0]));
    const chain = same ? resp(ds[0]) : ds.slice(0, -1).reduceRight((acc, d, i) => `${list}.length === ${i + 1} ? ${resp(d)} : ${acc}`, resp(ds.at(-1)!));
    pre.push(`const ${list}: string[] = [];`, `${target}.on('dialog', (dialog) => {`, `  ${list}.push(dialog.message());`, `  return ${chain};`, `});`);
    post.unshift(`${target}.removeAllListeners('dialog');`);
  }
  return [...pre, p.action, ...post, ...(p.after ? [p.after] : [])].join("\n");
}

/** 同じ手順・期待結果で続けて失敗してよい回数。これで案内を添え、2 倍で実行を止める */
const STALL_LIMIT = Math.max(1, Number(process.env.TRAILCACHE_STALL_LIMIT ?? 3));

/** 失敗を数える単位: check（expected 付き）は期待結果ごと、それ以外の act / check は手順ごと。前提（手順 0）は数えない */
function stallKeyOf(name: string, rawInput: unknown): string | undefined {
  if (name !== "act" && name !== "check") return undefined;
  const input = (rawInput ?? {}) as Record<string, unknown>;
  const expected = Number(input.expected);
  if (name === "check" && Number.isInteger(expected) && expected >= 1) return `期待結果${expected}`;
  const step = Number(input.step);
  return Number.isInteger(step) && step >= 1 ? `手順${step}` : undefined;
}

/** 失敗が続いたときの案内。仕事は「通すこと」ではなく「確かめること」 */
const STALL_GUIDE = (key: string) => {
  const n = key.replace(/\D/g, "");
  const flag = key.startsWith("期待結果") ? `--expected-result "${n}:mismatch:仕様は「…」、画面は「…」"` : `--step-result "${n}:mismatch:仕様は「…」、画面は「…」"`;
  return (
    `同じことを言い換えて試し続けないでください。仕様かアプリのどちらかが違っている可能性があります（仕様が正しいとは限りません）。画面を 1 回確かめて、次のどれかに決めます:\n` +
    `- 画面は仕様と違う動き・表示をしている → 食い違い。アプリに合わせた検証に変えず、続けられる手順は先へ進め、最後に finish … mismatch ${flag}\n` +
    `- 機能・画面そのものが無い → blocked（${key.startsWith("期待結果") ? "--expected-result" : "--step-result"} "${n}:blocked:理由"）\n` +
    (config.bridge && key.startsWith("手順")
      ? `- 仕様どおりには実行できないが、同じ目的の操作が画面にある・仕様に無い操作が要る・仕様の画面が無くても先へ進める → bridge … ${n} replace|insert|skip "仕様は「…」、画面は「…」" で補い、続きの手順も探索する（最後は finish … mismatch）\n`
      : "") +
    `- 指定の誤り（別の要素を見ていた）と分かった → 正しい対象で 1 回だけやり直す`
  );
};

function fail(e: unknown, actual: string): never {
  // 原因の行（strict mode violation: 2 件に一致 など）も残す
  const msg = pwErrorText(String((e as Error)?.message ?? e));
  throw new Error(`check failed: ${msg}\n${actual}`);
}

/** check の待ち時間。生成するテストの expect（Playwright の既定 5 秒）より短いと、探索だけが失敗と判定する */
const CHECK_TIMEOUT = Number(process.env.TRAILCACHE_CHECK_TIMEOUT ?? 5_000);
/** act の対象がまだ現れていないとき（一覧のデータが遅れて届くなど）に待つ上限 */
const ACT_APPEAR_TIMEOUT = 3_000;

const NAV_LABEL = { back: "ブラウザの「戻る」", forward: "ブラウザの「進む」", reload: "再読み込み", offline: "通信を切る", online: "通信を戻す" } as const;

/**
 * 戻る・進むで着いた画面を確かめる正規表現（テストの toHaveURL）。アプリの画面はパスだけで比べ（BASE_URL を変えても通る）、
 * 別オリジンの画面はホストも比べる。ID のような部分（/orders/123）は実行ごとに変わり得るので何でも通す。クエリ・ハッシュは見ない
 */
export function urlRegex(href: string, baseURL: string): string {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return `/${escapeRegex(href).replace(/\//g, "\\/")}/`;
  }
  const esc = (t: string) => escapeRegex(t).replace(/\//g, "\\/");
  const path = u.pathname
    .replace(/;[^/]*/g, "")
    .split("/")
    .map((seg) => (ID_SEGMENT.some((re) => re.test(seg)) ? "[^/;?#]+" : esc(seg)))
    .join("\\/");
  const host = u.origin === new URL(baseURL).origin ? "[^/]+" : esc(u.host);
  return `/^https?:\\/\\/${host}${path}(?:[;?#].*)?$/`;
}

const escapeRegex = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SNAP_FAILED = "（画面全体の取得が 3 秒で終わらなかった。要素がとても多い画面です。snapshot に範囲（例: role=dialog、form、特定の行）を指定するか、probe で探す）";
const SNAP_MAIN_ONLY = "（画面全体の取得が 3 秒で終わらなかったので、main だけを載せる。ヘッダー・メニューは省略）";
/** フレームを横断した候補の一覧で、フレームごとに中身を出す件数 */
const FRAME_HIT_CANDIDATES = 3;
interface FrameInfo {
  frame: Frame;
  /** フレームの要素の指定（入れ子なら frame に外側） */
  spec: LocatorSpec;
  /** CLI の --frame に書く形。3 段目の入れ子は指定できないので undefined */
  cli?: string;
  nested: boolean;
  url: string;
  origin: string;
  blocked: boolean;
}
const SNAP_FRAMESET = "（frameset の画面。中身は下の各 frame の中にある。要素は --frame を付けて指定する）";
/** スナップショットの中の、iframe・frame ごとの見出し */
const FRAME_HEAD = "iframe の中";
const SNAP_FAILED_SCOPE = "（指定した範囲の取得が 3 秒で終わらなかった。もっと狭い範囲を指定するか、probe で探す）";

/**
 * Playwright のエラー文を短くする。先頭 2 行に加え、Call log の後ろにある原因の行
 * （「<div class="overlay">…</div> intercepts pointer events」「element is not visible」など）を残す
 */
export function pwErrorText(s: string): string {
  // eslint-disable-next-line no-control-regex
  const lines = s.replace(/\u001b\[[0-9;]*m/g, "").split("\n").filter((l) => l.trim());
  const CAUSE = /intercepts pointer events|is not visible|not enabled|not editable|not stable|outside of the viewport|detached from the DOM|did not match|strict mode violation/;
  const causes = [...new Set(lines.slice(2).filter((l) => CAUSE.test(l)).map((l) => l.trim().replace(/^- /, "")))].slice(0, 3);
  return [...lines.slice(0, 2), ...causes.map((c) => `  - ${c}`)].join("\n");
}

/** 表記の違いを無視した比較用のキー（全角・半角、大文字・小文字、空白） */
function looseKey(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

interface LayerPart {
  text: string;
  items: { tag: string; text: string }[];
}
interface Layers {
  frameset: boolean;
  /** 画面に見えていて押せるのに、aria-hidden="true" でアクセシビリティツリーに出ない部品 */
  hidden: LayerPart[];
  /** role=dialog の無い、画面の中央で前面に出ている部品（div だけのモーダル・お知らせ） */
  front?: LayerPart;
  /** 中が見えない部品（閉じた Shadow DOM のカスタム要素。見えていて大きさがあるのに、子も文字も無い）のタグ名 */
  opaque?: string[];
}

/**
 * ページに入れるスクリプト: アクセシビリティツリー（ariaSnapshot）からは分からない部品を探す。
 * - aria-hidden="true" なのに見えていて、その位置でいちばん手前にある押せる要素（背景を aria-hidden にする正しい使い方は、モーダルに覆われるので当たらない）
 * - 画面の中央にある position: fixed / z-index 付きの部品で、role=dialog が無いもの（長い画面の末尾にあると、上限で切れて届かない）
 * 文字列で渡す（関数で渡すと、tsx が足す __name(...) がブラウザに無くて動かない）
 */
const LAYER_SCAN = `(() => {
  const out = { frameset: !!document.querySelector("frameset"), hidden: [], opaque: [] };
  if (out.frameset || !document.body) return out;
  const CLICK = 'button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=link],[onclick]';
  const DIALOG = '[role=dialog],[role=alertdialog],dialog';
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
  };
  const text = (el) => (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
  const onTop = (el) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    const t = document.elementFromPoint(x, y);
    return !!t && el.contains(t);
  };
  const items = (box, needTop) => {
    const found = [];
    const all = box.querySelectorAll(CLICK);
    for (let i = 0; i < all.length && i < 200 && found.length < 8; i++) {
      const el = all[i];
      if (!vis(el) || (needTop && !onTop(el))) continue;
      found.push({ tag: el.tagName.toLowerCase(), text: text(el).slice(0, 40) });
    }
    return found;
  };
  for (const box of document.querySelectorAll('[aria-hidden="true"]')) {
    if (out.hidden.length >= 3) break;
    if (box.parentElement && box.parentElement.closest('[aria-hidden="true"]')) continue;
    if (!vis(box)) continue;
    const found = items(box, true);
    if (found.length) out.hidden.push({ text: text(box).slice(0, 120), items: found });
  }
  // 閉じた Shadow DOM（attachShadow({ mode: "closed" })）は外から shadowRoot が見えない。大きさのあるカスタム要素に子も文字も無ければ、それとみなす
  for (const el of document.querySelectorAll("*")) {
    if (out.opaque.length >= 3) break;
    if (!el.tagName.includes("-") || el.shadowRoot || el.children.length || (el.textContent || "").trim()) continue;
    const r = el.getBoundingClientRect();
    if (r.width >= 40 && r.height >= 40 && vis(el)) out.opaque.push(el.tagName.toLowerCase());
  }
  // 画面の中央と、その少し上・下（上寄せのモーダル、小さいモーダル）で、いちばん手前にある部品を見る
  let layer = null;
  for (const y of [0.5, 0.4, 0.3, 0.6].map((r) => innerHeight * r)) {
    for (let n = document.elementFromPoint(innerWidth / 2, y); n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.position === "fixed" || (cs.position === "absolute" && Number(cs.zIndex) > 0)) layer = n;
    }
    if (layer) break;
  }
  if (
    layer &&
    !layer.closest(DIALOG) && !layer.querySelector(DIALOG) &&
    !layer.closest('[aria-hidden="true"]') &&
    !layer.querySelector('main,[role=main],nav,[role=navigation],header,[role=banner]') &&
    !layer.closest('main,[role=main],nav,[role=navigation],header,[role=banner]')
  ) {
    const t = text(layer);
    if (t && (layer.textContent || "").length * 2 < (document.body.textContent || "").length) out.front = { text: t.slice(0, 120), items: items(layer, false) };
  }
  return out;
})()`;

async function scanLayers(page: Page): Promise<Layers> {
  const none: Layers = { frameset: false, hidden: [] };
  if (page.isClosed()) return none;
  return Promise.race([page.evaluate(LAYER_SCAN).then((r) => r as Layers, () => none), new Promise<Layers>((r) => setTimeout(() => r(none), 1_500))]);
}

/** scanLayers の結果を、スナップショットに足す行にする（先頭の行は forBudget がダイアログと同じ順位で前に出す） */
function layerNotes(l: Layers): string[] {
  const part = (head: string, p: LayerPart) => [`- ${head}: ${JSON.stringify(p.text)}`, ...p.items.map((i) => `  - <${i.tag}> ${JSON.stringify(i.text)}`)];
  return [
    ...(l.front ? part(LAYER_FRONT, l.front) : []),
    ...l.hidden.flatMap((p) => part(LAYER_HIDDEN, p)),
    ...(l.opaque ?? []).map((tag) => `- ${LAYER_OPAQUE.replace("<tag>", `<${tag}>`)}`),
  ];
}
const LAYER_OPAQUE =
  "（中が見えない部品 <tag>。閉じた Shadow DOM の中は snapshot に出ず、locator も届かない。開いた直後に中の入力欄にフォーカスがあれば、" +
  "act type --value <文字>（locator なし）で打ち、act press --value Enter で選べることがある。表示されていないと判断しない）";
const LAYER_FRONT = "（role=dialog の無い前面の部品。下の画面の操作を遮っていることがある。中の要素はふつうに指定できる）";
const LAYER_HIDDEN = '（画面に見えているが aria-hidden="true" の部品。上の一覧には出ず、role では指定できない。text=… か css=… で指定する）';

/**
 * 上限で切る前に並べ替える: 開いているダイアログ → main → そのほか。長いナビゲーション（リンクの多いメニュー）は 1 行にまとめる。
 * 先頭から切ると、ヘッダーとメニューで上限を使い切り、本文が届かない。
 * max（この後で切る上限）を渡すと、全体が収まらないときにフレーム（iframe・frame）ごとの中身を上限の取り分までにする:
 * フレームで組んだ画面では、前のフレーム（メニュー）だけで上限を使い切り、後ろのフレーム（本文）が丸ごと届かない
 */
export function forBudget(snap: string, max?: number): string {
  const blocks: string[][] = [];
  for (const line of snap.split("\n")) {
    if (/^\S/.test(line) || !blocks.length) blocks.push([line]);
    else blocks.at(-1)!.push(line);
  }
  const rank = (b: string[]) => (/^- (dialog|alertdialog)\b/.test(b[0]) || /^- （/.test(b[0]) ? 0 : /^- main\b/.test(b[0]) ? 1 : /^（/.test(b[0]) ? -1 : 2);
  const fold = (b: string[]) => {
    const text = b.join("\n");
    if (!/^- navigation\b/.test(b[0]) || text.length < 800) return text;
    const links = b.filter((l) => /^\s*- link\b/.test(l)).length;
    return `${b[0].replace(/:$/, "")}（リンク ${links} 件。長いので省略。必要なら snapshot role=navigation で見る）`;
  };
  const isFrame = (b: string[]) => b[0].startsWith(`- ${FRAME_HEAD} [`);
  const frames = blocks.filter(isFrame).length;
  const share = max && frames && snap.length > max ? Math.max(400, Math.floor((max * 0.7) / frames)) : 0;
  const cap = (b: string[]) => {
    if (!share || !isFrame(b) || b.join("\n").length <= share) return b;
    const kept = [b[0]];
    let size = b[0].length;
    for (const line of b.slice(1)) {
      if (size + line.length + 1 > share) break;
      kept.push(line);
      size += line.length + 1;
    }
    const how = b[0].match(/\[(?:入れ子の iframe。)?(--frame ".*?")\] \(/)?.[1];
    return [...kept, `  …（このフレームの続き ${b.length - kept.length} 行は省略。${how ? `snapshot ${how} で全部見る` : "範囲を絞った snapshot で見る"}）`];
  };
  return blocks
    .map((b, i) => ({ b: cap(b), i, r: rank(b) }))
    .sort((x, y) => x.r - y.r || x.i - y.i)
    .map(({ b }) => fold(b))
    .join("\n");
}

/**
 * ページに入れるスクリプト: お知らせの領域（role=status / alert、aria-live、toast・snackbar という名前のクラス）に出た文言を、
 * 時刻と一緒に最大 50 件覚える。ページを移ると消える。
 * 文字列で渡す（関数で渡すと、tsx が足す __name(...) がブラウザに無くて動かない）
 */
const WATCH_LIVE_REGIONS = `(() => {
  if (window.__tcLive) return;
  const log = (window.__tcLive = []);
  const SEL = '[role=status],[role=alert],[aria-live],[class*="toast" i],[class*="snackbar" i]';
  const last = new WeakMap();
  function note(el) {
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (!text || last.get(el) === text) return;
    last.set(el, text);
    log.push({ t: Date.now(), text: text.slice(0, 300) });
    if (log.length > 50) log.shift();
  }
  function start() {
    new MutationObserver(function (muts) {
      const seen = new Set();
      for (const m of muts) {
        const n = m.target.nodeType === 1 ? m.target : m.target.parentElement;
        const el = n && n.closest ? n.closest(SEL) : null;
        if (el && !seen.has(el)) { seen.add(el); note(el); }
        for (const a of m.addedNodes)
          if (a.nodeType === 1 && a.matches(SEL) && !seen.has(a)) { seen.add(a); note(a); }
      }
    }).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  }
  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start);
})();`;

/**
 * 中でスクロールする一覧（仮想スクロールのリストボックス・表など）。見えている分しか画面（とスナップショット）に無いことがあるので知らせる。
 * 高さが見えている分の 1.5 倍以上で、中にリンク・選択肢・行・項目があるもの（ページ全体のスクロールは除く）
 */
async function scrollNote(page: Page): Promise<string> {
  if (page.isClosed()) return "";
  const found = await Promise.race([
    page
      .evaluate(() => {
        const out: { name: string; items: number; ratio: number }[] = [];
        const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT);
        for (let n = walker.nextNode() as HTMLElement | null; n && out.length < 3; n = walker.nextNode() as HTMLElement | null) {
          if (n.clientHeight < 60 || n.scrollHeight < n.clientHeight * 1.5) continue;
          // メニュー（サイドナビなど）は一覧ではない（goto・snapshot で別にまとめて知らせている）
          if (n.closest("nav,[role=navigation],[role=menu],[role=menubar],header,[role=banner]")) continue;
          const oy = getComputedStyle(n).overflowY;
          if (oy !== "auto" && oy !== "scroll") continue;
          const items = n.querySelectorAll('a[href],[role=option],[role=row],[role=listitem],[role=treeitem],li,tr').length;
          if (!items) continue;
          const role = n.getAttribute("role");
          const labelled = n.getAttribute("aria-labelledby");
          const label =
            n.getAttribute("aria-label") ??
            (labelled ? labelled.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim() ?? "").join(" ").trim() : "");
          const cls = typeof n.className === "string" && n.className ? `.${n.className.trim().split(/\s+/)[0]}` : "";
          out.push({ name: `${role ?? n.tagName.toLowerCase() + cls}${label ? `「${label}」` : ""}`, items, ratio: n.scrollHeight / n.clientHeight });
        }
        return out;
      })
      .catch(() => []),
    new Promise<[]>((r) => setTimeout(() => r([]), 1_500)),
  ]);
  if (!found.length) return "";
  const list = found.map((f) => `${f.name}（中に ${f.items} 件。見えているのは全体の高さの ${Math.max(1, Math.round(100 / f.ratio))}%）`).join("、");
  return `\nスクロールする一覧: ${list}。見えている分しか画面に無いことがある（仮想スクロール）。目的の項目が無くても「無い」と決めず、その一覧の中でキー入力（文字を打つ・End・PageDown）やスクロール、検索欄で探す`;
}

/** t 以降にお知らせの領域に出た文言（新しい順ではなく出た順。重複は除く） */
async function liveSince(page: Page, t: number): Promise<string[]> {
  return [...new Set((await liveTimes(page, t)).map((x) => x.text))];
}

/** 部品の位置を伝える文言（お知らせの領域・部品の aria-valuetext / aria-activedescendant / aria-label） */
const ROW_WORD: Record<string, string> = { row: "行", listitem: "項目", article: "記事" };

const FEEDBACK_SCRIPT = `(el) => {
  const parts = [...document.querySelectorAll("[aria-live], [role=status], [role=log], [role=alert]")].map((x) => x.textContent || "");
  const active = el.getAttribute("aria-activedescendant");
  if (active) parts.push(document.getElementById(active)?.textContent || "");
  parts.push(el.getAttribute("aria-valuetext") || "", el.getAttribute("aria-label") || "");
  return parts.join(" | ").replace(/\\s+/g, " ");
}`;

/**
 * 矢印キーで、位置を伝える文言が want になる所まで進める（右端まで → 下へ → 左端まで → 下へ…）。
 * 押して文言が変わったキーだけを返す（テストはこの順に押せば同じ位置に着く）。見つからなければエラー
 */
async function seekByKeys(page: Page, loc: Locator, want: string, maxKeys = 400): Promise<{ keys: string[]; ready?: string }> {
  if (!want) throw new Error("seek には探す文字（value / --value）が必要です");
  // 位置を伝える要素ごとの文言。押す前の文言（初期位置）を、テストでキーを送る前に待つ目印にする
  const liveTexts = () =>
    page.evaluate(() => [...document.querySelectorAll("[aria-live], [role=status], [role=log], [role=alert]")].map((x) => (x.textContent || "").replace(/\s+/g, " ").trim())).catch(() => [] as string[]);
  const hit = new RegExp(`(?<![\\w-])${escapeRe(want)}(?![\\w-])`);
  const read = async () => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(0)))).catch(() => {});
    return loc.evaluate(new Function(`return ${FEEDBACK_SCRIPT}`)() as (el: Element) => string).catch(() => "");
  };
  await loc.focus();
  let cur = await read();
  const startTexts = await liveTexts();
  const keys: string[] = [];
  let pressed = 0;
  const step = async (key: string): Promise<boolean> => {
    await loc.press(key);
    pressed++;
    const now = await read();
    if (now === cur) return false;
    keys.push(key);
    cur = now;
    return true;
  };
  const done = async () => {
    const now = await liveTexts();
    const i = now.findIndex((t, k) => hit.test(t) && t !== startTexts[k]);
    const ready = i >= 0 ? startTexts[i] : undefined;
    return { keys, ready: ready && ready.length <= 80 ? ready : undefined };
  };
  if (hit.test(cur)) return { keys };
  let across = "ArrowRight";
  while (pressed < maxKeys) {
    while (pressed < maxKeys && (await step(across))) if (hit.test(cur)) return done();
    if (!(await step("ArrowDown"))) break;
    if (hit.test(cur)) return done();
    across = across === "ArrowRight" ? "ArrowLeft" : "ArrowRight";
  }
  if (!keys.length) throw new Error(`seek: 矢印キーを押しても、位置を伝える文言（aria-live など）が変わらない。この部品はキーボードで探せない（今の文言: ${JSON.stringify(truncate(cur, 120))}）`);
  throw new Error(`seek: 「${want}」に当たる位置が見つからない（キーを ${pressed} 回押した。最後の文言: ${JSON.stringify(truncate(cur, 120))}）`);
}

/** t より後に出たお知らせと、出た時刻（ページの Date.now） */
async function liveTimes(page: Page, t: number): Promise<{ t: number; text: string }[]> {
  if (!t || page.isClosed()) return [];
  return page
    .evaluate((since) => ((window as unknown as { __tcLive?: { t: number; text: string }[] }).__tcLive ?? []).filter((x) => x.t >= since), t)
    .catch(() => []);
}

/**
 * 打ち切った ariaSnapshot は、ページの中では最後まで動き続ける。
 * ページで何か評価して、それが返るまで（＝前の処理が終わるまで）待つ。上限 8 秒
 */
async function drainPage(page: Page): Promise<void> {
  await Promise.race([page.evaluate(() => 0).catch(() => 0), new Promise((r) => setTimeout(r, 8_000))]);
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + `\n…(${s.length - max} 文字省略)`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const NO_CHANGE = "(画面に変化なし)";

/** 画面の区別に使う URL（検索条件などのクエリは同じ画面の中の変化として扱う。ハッシュは画面の区別に使うアプリがあるので残す） */
const screenOf = (url: string) => url.replace(/\?[^#]*/g, "");

/** 行の差し引き（順序を保った多重集合差分）。比較はインデントを無視して行い、出力は元のインデントを残す（親子関係＝within の手掛かりを保つ） */
function diffLines(before: string, after: string): { a: string[]; b: string[]; added: string[]; removed: string[] } {
  const norm = (s: string) => s.split("\n").filter((l) => l.trim());
  const a = norm(before);
  const b = norm(after);
  const minus = (x: string[], y: string[]) => {
    const counts = new Map<string, number>();
    for (const l of y) counts.set(l.trim(), (counts.get(l.trim()) ?? 0) + 1);
    const out: string[] = [];
    for (const l of x) {
      const c = counts.get(l.trim()) ?? 0;
      if (c > 0) counts.set(l.trim(), c - 1);
      else out.push(l);
    }
    return out;
  };
  return { a, b, added: minus(b, a), removed: minus(a, b) };
}

const fmtDiff = (arr: string[], sign: string, maxLines: number) =>
  arr.slice(0, maxLines).map((l) => `${sign} ${l}`).concat(arr.length > maxLines ? [`${sign} …ほか ${arr.length - maxLines} 行`] : []);

/** アクセシビリティツリーの行単位差分（順序を保った多重集合差分） */
export function lineDiff(before: string, after: string, maxLines = 30): string {
  const { a, b, added, removed } = diffLines(before, after);
  if (added.length === 0 && removed.length === 0) {
    // 同じ行の並び替え（ドラッグ＆ドロップなど）は多重集合の差分には出ないので、順序の違いだけ知らせる
    if (a.map((l) => l.trim()).join("\n") !== b.map((l) => l.trim()).join("\n")) return "(要素の並び順が変わった。内容は snapshot で確認できる)";
    return NO_CHANGE;
  }
  return [...fmtDiff(added, "+", maxLines), ...fmtDiff(removed, "-", maxLines)].join("\n");
}

/**
 * 別の画面に初めて移ったときの差分: 前の画面に無かった行だけを返す。前の画面から消えた行は、離れた画面の内容なので件数だけにする。
 * 増えた行が無いとき（移った先が前の画面の一部だけ）は、消えた行が手掛かりになるので通常の差分を返す
 */
export function arrivalDiff(before: string, after: string, maxLines = 30): string {
  const { added, removed } = diffLines(before, after);
  if (!added.length) return lineDiff(before, after, maxLines);
  return [...fmtDiff(added, "+", maxLines), ...(removed.length ? [`（前の画面から消えた ${removed.length} 行は省略）`] : [])].join("\n");
}

/**
 * intent（いま何をしようとしているか）が無ければ、操作の内容から作る。
 * 探索担当（LLM）に毎回書かせると出力が増えるので、操作から読み取れるものは機械で付ける。
 */
export function withIntent(name: string, input: Record<string, unknown>): Record<string, unknown> {
  if (typeof input?.intent === "string" && input.intent.trim()) return input;
  return { ...input, intent: describeOp(name, input ?? {}) };
}

function describeOp(name: string, input: Record<string, unknown>): string {
  const t = input.target as LocatorSpec | undefined;
  const label = (x?: LocatorSpec) => (x ? `「${x.name ?? x.value}」${x.within ? `（${x.within.name ?? x.within.value} の中）` : ""}` : "");
  const v = input.value === undefined ? "" : `「${String(input.value)}」`;
  switch (name) {
    case "goto":
      return `${String(input.path ?? "")} を開く`;
    case "nav":
      return NAV_LABEL[input.to as keyof typeof NAV_LABEL] ?? String(input.to ?? "");
    case "act": {
      // 対象なしの press（フォーカスのある所にキーを送る）
      if (!t && input.action === "press") return `${String(input.value ?? "")} キーを押す`;
      if (!t && input.action === "type") return `${v}を打つ`;
      const verbs: Record<string, string> = {
        click: `${label(t)}を押す`,
        dblclick: `${label(t)}をダブルクリック`,
        rightclick: `${label(t)}を右クリック`,
        fill: `${label(t)}に${v}を入力`,
        type: `${label(t)}で${v}を打つ`,
        press: `${label(t)}で ${String(input.value ?? "")} キーを押す`,
        select: `${label(t)}で${v}を選ぶ`,
        check: `${label(t)}にチェックを入れる`,
        uncheck: `${label(t)}のチェックを外す`,
        hover: `${label(t)}にカーソルを合わせる`,
        upload: `${label(t)}に ${String(input.value ?? "")} を添付`,
        drag: `${label(t)}を${label(input.to as LocatorSpec | undefined)}へドラッグ`,
      };
      return verbs[String(input.action)] ?? `${String(input.action)} ${label(t)}`;
    }
    case "check": {
      const not = input.not ? "ない" : "";
      const kinds: Record<string, string> = {
        visible: `${label(t)}が表示されている`,
        hidden: `${label(t)}が表示されていない`,
        contains_text: input.value ? `${label(t)}に${v}が含まれ${not ? "ない" : "る"}` : `${label(t)}が表示されている`,
        has_text: `${label(t)}が${v}で${not ? "ない" : "ある"}`,
        has_value: `${label(t)}の値が${v}で${not ? "ない" : "ある"}`,
        count: `${label(t)}が ${String(input.value ?? "")} 件`,
        url_contains: `URL に${v}が含まれ${not ? "ない" : "る"}`,
        title_contains: `タイトルに${v}が含まれ${not ? "ない" : "る"}`,
        dialog_message: `ダイアログの文言に${v}が含まれ${not ? "ない" : "る"}`,
        page_closed: `${String(input.value ?? "")} が閉じている`,
        download_name: `ダウンロードしたファイル名に${v}が含まれ${not ? "ない" : "る"}`,
        download_contains: `ダウンロードしたファイルに${v}が含まれ${not ? "ない" : "る"}`,
      };
      return `${kinds[String(input.kind)] ?? String(input.kind)}ことを確認`;
    }
    case "snapshot":
      return input.scope ? `${label(input.scope as LocatorSpec)}の中を見る` : "画面を見る";
    case "probe":
      return `${label(t)}を探す`;
    case "tab":
      return input.new
        ? "新しいタブを開く"
        : input.close
          ? `${String(input.name ?? "")} を閉じる`
          : input.name
            ? `${String(input.name)} に切り替える`
            : "開いているページを見る";
    case "wait":
      return `${String(input.seconds ?? "")} 秒待つ`;
    case "undo":
      return "誤った操作を記録から外す";
    case "bridge":
      return `手順${String(input.step ?? "")}を補う（${BRIDGE_LABEL[input.kind as keyof typeof BRIDGE_LABEL] ?? String(input.kind ?? "")}）`;
    case "use-seed":
      return `seed '${String(input.name ?? "")}' を再生する`;
    case "save-seed":
      return `前提を満たした状態を seed '${String(input.name ?? "")}' として保存`;
    case "resume-replay":
      return "前回の残りの操作を再生する";
    case "otp":
      return input.phase === "mark" ? "確認コードの受信箱の今の中身を覚える" : "届いた確認コードを入れて送る";
    default:
      return name;
  }
}

/**
 * 失敗試行（stats.failedAttempts）に数えないツール。probe の失敗は「見つからない」という調べた結果、
 * resume-replay の失敗は中で再生した操作の失敗（その操作の側で数える）
 */
const NOT_ATTEMPTS = new Set(["probe", "resume-replay"]);

/** 仕様に無い手順・期待結果の番号なら、その説明（探索担当の呼び出しを実行する前に確かめる。記録した操作の再生には使わない） */
export function stepRangeError(scenario: Pick<Scenario, "steps" | "expected">, input: Record<string, unknown>): string | undefined {
  const { step, expected } = input;
  const steps = scenario.steps.length, exps = scenario.expected.length;
  if (typeof step === "number" && (step < 0 || step > steps))
    return (
      `not executed: 手順${step} はこのシナリオにありません（手順は 1〜${steps}、前提条件を満たす操作は 0）。` +
      `仕様の 1 つの手順に操作がいくつあっても、同じ手順の番号を付けてください`
    );
  if (typeof expected === "number" && (expected < 1 || expected > exps))
    return `not executed: 期待結果${expected} はこのシナリオにありません（期待結果は 1〜${exps}）`;
  return undefined;
}

/** ツールを実行し、ダッシュボード用のイベント（tool_call / tool_result）を記録する。API 直結・CLI・リプレイで共通 */
export async function executeLogged(session: BrowserSession, events: EventLog, sid: string, name: string, input: Record<string, unknown>): Promise<ToolOutcome> {
  input = withIntent(name, input);
  events.emit("tool_call", { name, intent: input.intent, step: input.step, input }, sid);
  const recorded = session.steps.length;
  const before = session.screenUrl;
  const out = await session.execute(name, input);
  // 失敗試行は、失敗で返った呼び出しの数（ダッシュボードの操作の記録で失敗と出るものと同じ）
  if (!out.ok && !NOT_ATTEMPTS.has(name)) session.failedAttempts++;
  const code = session.steps.length > recorded ? session.steps.at(-1)?.code : undefined; // 今回記録された操作のみ
  events.emit("tool_result", { name, ok: out.ok, summary: out.text.slice(0, 2000), code }, sid);
  emitPosition(events, sid, before, session.screenUrl, { name, intent: input.intent, ok: out.ok, recorded: !!code, scenarioId: sid });
  return out;
}

/**
 * 探索担当・クローラーが今いる画面（ダッシュボードの「画面遷移」に現在地と通った道筋を描く）。画面（URL パターン）が変わったときだけ記録する。
 * 画面マップへの反映（map_update）は探索の終了時だが、これは操作のたびに出るので、探索の途中の動きが見える
 */
export function emitPosition(
  events: EventLog,
  actor: string,
  before: string | undefined,
  after: string | undefined,
  how: { name: string; intent?: unknown; ok?: boolean; recorded?: boolean; scenarioId?: string },
): void {
  if (!after) return;
  const from = before ? urlPattern(before) : undefined;
  const to = urlPattern(after);
  if (from === to) return;
  const data = { actor, ...(from ? { from } : {}), to, path: after, name: how.name, intent: typeof how.intent === "string" ? how.intent : undefined, ok: how.ok, recorded: how.recorded };
  // 探索担当の現在地はシナリオのイベントとして（scenarioId 付き）、クローラーは actor だけで記録する
  events.emit("position", data, how.scenarioId);
}

/** 画面マップの更新（増えた画面・遷移、探索で検証された遷移）を記録する。変化が無ければ何も出さない */
/** note: ダッシュボードの変化の記録に出す説明（開けるかの確認など、画面・遷移が増えたのではない更新） */
export function emitMapUpdate(events: EventLog, diff: MapDiff, who: { actor: string; scenarioId?: string; by: "crawl" | "explore"; note?: string }): void {
  if (!diff.screens.length && !diff.transitions.length) return;
  events.emit("map_update", { actor: who.actor, by: who.by, screens: diff.screens, transitions: diff.transitions, ...(who.note ? { note: who.note } : {}) }, who.scenarioId);
}
