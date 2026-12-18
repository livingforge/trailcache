import fs from "node:fs";
import path from "node:path";
import { listReplayCaches, type ReplayCache } from "./replay-cache.ts";
import { listSeeds, SEED_NAME, seedIsUser, type Seed } from "./seeds.ts";
import type { Scenario, ToolCall } from "./schema.ts";
import { scrubDeep } from "./secrets.ts";

/**
 * 共通操作の計画（LLM なし）。run の開始時に、全シナリオを見比べて「複数のシナリオに出てくる操作」を先に決める。
 *
 *   1. テストユーザー       … 仕様の共通情報から読み取る。利用者ごとにログインの seed を 1 つ作る（prepare が作る）
 *   2. 前提条件            … 同じ前提を持つシナリオをまとめ、どの seed で満たすか・seed が無ければどのシナリオが作るかを決める
 *   3. 手順の中のログイン    … 「鈴木でログインし、…」のような利用者の切り替え。ログインの seed を手順の途中で再生する（use-seed --step N）
 *   4. 同じ手順で始まるシナリオ … 前提と最初の k 手順が同じなら、先に探索したシナリオの操作を再生してから始める（begin が行う）
 *   5. 探索の順番           … seed を作るシナリオ・手順を先に探索するシナリオを先に、残りをその後に
 *
 * 文言の一致だけで決めるので、言い回しが違う共通操作は拾わない（拾えなかった分は、従来どおり探索担当が画面マップを手掛かりに操作する）。
 * 結果は runs/<RUN>/plan.json。探索担当には begin で、そのシナリオに関係する分だけを渡す。
 */
export interface PlanUser {
  /** ログインの seed 名（英数字。メールアドレスの @ より前など） */
  name: string;
  user: string;
  password: string;
  /** 仕様での呼び方（姓・氏名・役割）。「佐藤でログイン」の「佐藤」に当たる */
  labels: string[];
  /** seed が満たす前提の文言（例: 佐藤でログイン済み。利用者が 1 人だけなら ログイン済み） */
  covers: string;
}

export interface ScenarioPlan {
  /** 前提条件（「なし」「未ログイン」を除く。仕様の文言） */
  pre: string[];
  /** 前提のうちログイン済みの利用者（PlanUser.name） */
  preUser?: string;
  /** 同じ前提を持つほかのシナリオ */
  preShared: string[];
  /** 前提の seed が無いとき、それを作るシナリオ（自分なら自分の ID） */
  builder?: string;
  /** 手順の中のログイン */
  logins: { step: number; user: string; label: string }[];
  /** 前提と最初の steps 手順が同じで、先に探索するシナリオ */
  prefix?: { donor: string; steps: number };
  /** このシナリオより先に探索するシナリオ */
  after: string[];
}

export interface Plan {
  users: PlanUser[];
  /** 仕様の共通情報にあるデータの初期化（生成テストの beforeEach で呼ぶ） */
  reset?: { method: "POST" | "GET" | "PUT" | "DELETE"; url: string };
  scenarios: Record<string, ScenarioPlan>;
  /** 探索の順番（同じ段のシナリオは並列に探索してよい） */
  waves: string[][];
}

const planFile = (runDir: string) => path.join(runDir, "plan.json");

export function readPlan(runDir: string): Plan | undefined {
  try {
    return JSON.parse(fs.readFileSync(planFile(runDir), "utf8")) as Plan;
  } catch {
    return undefined;
  }
}

export function writePlan(runDir: string, plan: Plan): void {
  fs.writeFileSync(planFile(runDir), JSON.stringify(scrubDeep(plan), null, 2));
}

/** 文言の比較用（空白・句読点・かっこの種類の違いを無視する） */
export const norm = (s: string) => s.replace(/[\s、。・「」『』"'`]/g, "").toLowerCase();

const TRIVIAL_PRE = /^(なし|無し|特になし|特に無し|-|none|n\/a|未ログイン|ログインしていない|ログアウト済み)$/i;
/** 「佐藤でログイン済み」「管理者としてログインしている」「ログイン済み」 */
const LOGIN_PRE = /^(?:(.+?)(?:で|として|の(?:アカウント|ユーザー)で))?ログイン(?:済み|している|した状態)$/;

/** 前提条件のうち、満たす操作が要るもの */
export function realPreconditions(s: Scenario): string[] {
  return s.preconditions.map((p) => p.trim()).filter((p) => p && !TRIVIAL_PRE.test(p));
}

// ---- テストユーザー ---------------------------------------------------------------

export const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * 仕様の共通情報からテストユーザーを読み取る（メールアドレスでログインする形だけ）。
 *   テストユーザー: demo@example.com / password123
 *   テストユーザー（パスワードはすべて password123）:
 *   - 申請者: sato@example.com（佐藤 花子・営業1課）、ito@example.com（伊藤 健・営業2課）
 * Markdown の表（見出しの行と区切りの行があるもの）は、列の見出しで読み取る:
 *   | 氏名 | メールアドレス | パスワード | 権限 |
 *   パスワードの列が無い・空なら「パスワードはすべて …」を使う。権限は、その利用者だけの値なら呼び方に足す（管理者 など）。
 * 読み取れない書き方（ログイン ID がメールアドレスでないなど）は、親が plan --users で渡す。
 */
const tableCells = (line: string): string[] | undefined =>
  /^\s*\|/.test(line)
    ? line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/^`(.*)`$/, "$1").trim())
    : undefined;
const isTableRule = (line: string | undefined): boolean => /^\s*\|[\s:|-]+$/.test(line ?? "") && /-/.test(line ?? "");
/** 氏名から呼び方を作る（佐藤 花子 → 佐藤・佐藤 花子・佐藤花子） */
const namesOf = (full: string | undefined): string[] => (full ? [...new Set([full.split(/\s+/)[0], full, full.replace(/\s+/g, "")])] : []);

export function parseUsers(context: string): PlanUser[] {
  const common = context.match(/パスワードは(?:すべて|全員|全て|共通で|共通)?\s*[「`"']?([^\s「」`"'）)、。]+)/)?.[1];
  const found: { email: string; password?: string; names: string[]; role?: string }[] = [];
  const lines = context.split(/\r?\n/);
  /** いま読んでいる表の列（パスワード・氏名・権限）。表の外では undefined */
  let cols: { password: number; name: number; role: number } | undefined;
  const fromTable: { email: string; role: string }[] = [];
  for (const [n, line] of lines.entries()) {
    const cells = tableCells(line);
    if (!cells) cols = undefined;
    else if (isTableRule(line)) continue;
    else if (isTableRule(lines[n + 1])) {
      const col = (re: RegExp) => cells.findIndex((c) => re.test(c) && !/メール|mail/i.test(c));
      cols = { password: col(/パスワード|password|passwd|^pw$/i), name: col(/氏名|名前|ユーザー名|利用者|担当|^name$|user\s*name/i), role: col(/権限|役割|ロール|役職|区分|role/i) };
      continue;
    } else if (cols) {
      const email = cells.map((c) => c.match(new RegExp(EMAIL.source))?.[0]).find(Boolean);
      if (!email) continue;
      const cell = (i: number) => (i >= 0 ? cells[i] || undefined : undefined);
      found.push({ email, password: cell(cols.password)?.split(/\s/)[0], names: namesOf(cell(cols.name)?.replace(/[（(].*$/, "").trim()) });
      // 権限は説明のかっこを外して覚え、表を読み終えてから、その利用者だけの値を呼び方にする
      const role = cell(cols.role)?.replace(/[（(].*$/, "").trim();
      if (role) fromTable.push({ email, role });
      continue;
    }
    const emails = [...line.matchAll(EMAIL)];
    if (!emails.length) continue;
    // 行頭の「- 申請者: 」のような見出し（その行の利用者が 1 人だけなら呼び方に使う）
    const role = line.match(/^\s*(?:[-*]\s*)?([^:：@/]{1,20})[:：]/)?.[1]?.trim();
    for (const [i, m] of emails.entries()) {
      const rest = line.slice(m.index + m[0].length, emails[i + 1]?.index ?? line.length);
      const password = rest.match(/^\s*\/\s*([^\s、,（(]+)/)?.[1];
      const paren = rest.match(/^\s*[（(]([^）)]*)[）)]/)?.[1];
      // かっこの中の最初の区切りまでを氏名とみなす（佐藤 花子・営業1課 → 佐藤 花子）
      const full = paren?.split(/[・,、/]/)[0]?.trim();
      const names = namesOf(full);
      found.push({ email: m[0], password, names, role: emails.length === 1 && role && !/テスト|ユーザー|user|アカウント/i.test(role) ? role : undefined });
    }
  }
  for (const t of fromTable) {
    const f = found.find((x) => x.email === t.email);
    if (f && !f.role && t.role.length <= 20 && fromTable.filter((x) => x.role === t.role).length === 1) f.role = t.role;
  }
  const users: PlanUser[] = [];
  const single = found.length === 1;
  for (const f of found) {
    const password = f.password ?? common;
    if (password === undefined || users.some((u) => u.user === f.email)) continue;
    let name = f.email.split("@")[0].replace(/[^\w-]/g, "_");
    if (!SEED_NAME.test(name)) name = `user${users.length + 1}`;
    while (users.some((u) => u.name === name)) name += "_";
    const labels = [...f.names, ...(f.role ? [f.role] : [])].filter(Boolean);
    users.push({ name, user: f.email, password, labels, covers: single || !labels.length ? "ログイン済み" : `${labels[0]}でログイン済み` });
  }
  return users;
}

/** 仕様の共通情報にあるデータの初期化（「`POST http://…/__test/reset` で全データが初期状態に戻る」など） */
export function parseReset(context: string): Plan["reset"] {
  for (const line of context.split(/\r?\n/)) {
    if (!/初期|リセット|reset|クリア/i.test(line)) continue;
    const m = line.match(/\b(POST|GET|PUT|DELETE)\s+`?((?:https?:\/\/|\/)[^\s`「」、。）)]+)/);
    if (m) return { method: m[1] as NonNullable<Plan["reset"]>["method"], url: m[2] };
  }
  return undefined;
}

// ---- 計画 -----------------------------------------------------------------------

const userByLabel = (users: PlanUser[], label: string) => users.find((u) => u.labels.some((l) => norm(l) === norm(label)) || u.name === label || u.user === label);

/** 手順の文言にある「<呼び方>でログイン」（長い呼び方を先に見る。利用者 1 人につき 1 手順 1 回） */
function loginsIn(step: string, users: PlanUser[]): { user: string; label: string }[] {
  const text = norm(step);
  const out: { user: string; label: string; at: number }[] = [];
  for (const u of users) {
    for (const label of [...u.labels].sort((a, b) => b.length - a.length)) {
      const at = [`${label}でログイン`, `${label}としてログイン`, `${label}のアカウントでログイン`].map((p) => text.indexOf(norm(p))).find((i) => i >= 0);
      if (at === undefined) continue;
      out.push({ user: u.name, label, at });
      break;
    }
  }
  return out.sort((a, b) => a.at - b.at).map(({ user, label }) => ({ user, label }));
}

const preKey = (pre: string[]) => pre.map(norm).sort().join("\u0000");

export function buildPlan(scenarios: Scenario[], context: string, users: PlanUser[] = parseUsers(context)): Plan {
  const plan: Plan = { users, ...(parseReset(context) ? { reset: parseReset(context) } : {}), scenarios: {}, waves: [] };
  const byKey = new Map<string, Scenario[]>();
  for (const s of scenarios) {
    const pre = realPreconditions(s);
    const key = preKey(pre);
    if (pre.length) byKey.set(key, [...(byKey.get(key) ?? []), s]);
    // 前提のうちログイン済みの利用者（呼び方なしの「ログイン済み」は、利用者が 1 人だけのとき）
    let preUser: string | undefined;
    for (const p of pre) {
      const m = p.match(LOGIN_PRE);
      if (!m) continue;
      preUser = (m[1] ? userByLabel(users, m[1].trim()) : users.length === 1 ? users[0] : undefined)?.name;
      if (preUser) break;
    }
    plan.scenarios[s.id] = {
      pre,
      ...(preUser ? { preUser } : {}),
      preShared: [],
      logins: s.steps.flatMap((text, i) => loginsIn(text, users).map((l) => ({ step: i + 1, ...l }))),
      after: [],
    };
  }
  for (const group of byKey.values()) {
    for (const s of group) {
      const sp = plan.scenarios[s.id];
      sp.preShared = group.filter((x) => x.id !== s.id).map((x) => x.id);
      // ログインだけの前提は prepare が seed を作るので、作る役は要らない
      const loginOnly = sp.pre.length === 1 && !!sp.preUser;
      if (!loginOnly) sp.builder = group[0].id;
    }
  }
  // 同じ手順で始まるシナリオ: 前提が同じで、最初の k 手順（k ≥ 1）の文言が同じ。仕様で先に出てくるものを先に探索する
  for (const [i, s] of scenarios.entries()) {
    let best: ScenarioPlan["prefix"];
    for (const d of scenarios.slice(0, i)) {
      if (preKey(realPreconditions(d)) !== preKey(realPreconditions(s))) continue;
      const k = commonPrefix(d.steps, s.steps);
      if (k >= 1 && k > (best?.steps ?? 0)) best = { donor: d.id, steps: k };
    }
    if (best) plan.scenarios[s.id].prefix = best;
  }
  for (const s of scenarios) {
    const sp = plan.scenarios[s.id];
    // 1 手順だけ同じ（「ログイン画面を開く」など）なら、待たせて並列を減らすほどの得は無い。再生はキャッシュがあれば行う
    const donor = sp.prefix && sp.prefix.steps >= 2 ? sp.prefix.donor : "";
    sp.after = [...new Set([sp.builder && sp.builder !== s.id ? sp.builder : "", donor].filter(Boolean))];
  }
  plan.waves = wavesOf(scenarios.map((s) => s.id), plan);
  return plan;
}

/** 手順の文言が先頭から何件同じか */
export function commonPrefix(a: string[], b: string[]): number {
  let k = 0;
  while (k < a.length && k < b.length && norm(a[k]) === norm(b[k])) k++;
  return k;
}

/**
 * 探索の順番。ids のうち、先に探索するシナリオ（after）が ids に残っているものを後の段に回す。
 * settled（探索済み・探索しない）のシナリオは待たない。
 */
export function wavesOf(ids: string[], plan: Plan, waits: (sid: string, dep: string) => boolean = () => true): string[][] {
  const left = new Set(ids);
  const waves: string[][] = [];
  while (left.size) {
    const wave = [...left].filter((id) => !(plan.scenarios[id]?.after ?? []).some((dep) => left.has(dep) && waits(id, dep)));
    // 依存が循環することはない（after は仕様で先に出てくるシナリオだけ）が、念のため残りを 1 段にまとめて終える
    const next = wave.length ? wave : [...left];
    waves.push(next);
    for (const id of next) left.delete(id);
  }
  return waves;
}

// ---- seed の対応 ------------------------------------------------------------------

/** 前提の文言をすべて満たす seed（covers の文言が一致するもの。操作の少ないものを優先） */
export function seedCovering(pre: string[], seeds: Seed[] = listSeeds()): Seed | undefined {
  if (!pre.length) return undefined;
  return seeds
    .filter((s) => pre.every((p) => s.covers.some((c) => norm(c) === norm(p))))
    .sort((a, b) => a.covers.length - b.covers.length || a.steps.length - b.steps.length)[0];
}

/**
 * 利用者のログインの seed（利用者名の seed → その利用者の文言を満たす seed）。
 * seed は仕様・run をまたいで共有されるので、別の利用者でログインすると分かる seed は使わない（ほかの仕様の sato、利用者 1 人の仕様どうしの「ログイン済み」など）。
 * 名前が違う seed は、同じ利用者だと分かるときだけ使う
 */
export function seedOfUser(u: PlanUser, seeds: Seed[] = listSeeds()): Seed | undefined {
  return (
    seeds.find((s) => s.name === u.name && seedIsUser(s, u.user) !== false) ??
    seeds.find((s) => !s.base && s.covers.length === 1 && norm(s.covers[0]) === norm(u.covers) && seedIsUser(s, u.user) === true)
  );
}

/**
 * 利用者のログインの seed を作るときの名前。利用者名の seed が別の利用者のもの（ほかの仕様で作った）なら、
 * 上書きせずに _2, _3 … を付けた名前にする（作った seed は seedOfUser が文言と利用者で見つける）
 */
export function loginSeedName(u: PlanUser, seeds: Seed[] = listSeeds()): string {
  const taken = (n: string) => seeds.some((s) => s.name === n && seedIsUser(s, u.user) === false);
  let name = u.name;
  for (let i = 2; taken(name) && i < 100; i++) name = `${u.name.slice(0, 36)}_${i}`;
  return name;
}

/** シナリオの前提を満たす seed（前提そのものを満たす seed → ログインだけの前提なら利用者の seed） */
export function seedForScenario(plan: Plan, sid: string, seeds: Seed[] = listSeeds()): Seed | undefined {
  const sp = plan.scenarios[sid];
  if (!sp?.pre.length) return undefined;
  const u = plan.users.find((x) => x.name === sp.preUser);
  // 前提の文言が同じでも、別の利用者でログインする seed（ほかの仕様で作った「ログイン済み」など）は使わない
  const exact = seedCovering(sp.pre, u ? seeds.filter((s) => seedIsUser(s, u.user) !== false) : seeds);
  if (exact) return exact;
  return sp.pre.length === 1 && u ? seedOfUser(u, seeds) : undefined;
}

// ---- 同じ手順で始まるシナリオの操作 --------------------------------------------------

export interface PrefixTrail {
  /** 元のシナリオ（<RUN>/<SID>） */
  source: string;
  donor: Scenario;
  /** 同じ手順の数 */
  steps: number;
  seed?: string;
  calls: ToolCall[];
}

/**
 * このシナリオと前提・最初の k 手順が同じシナリオの、検証済みの操作（手順 k まで）。リプレイ用キャッシュから探す。
 * 期待結果の検証（check --expected）は元のシナリオのものなので除く。手順の途中で終わる検証（expected なし）は残す。
 */
export function findPrefixTrail(s: Scenario, caches: ReplayCache[] = listReplayCaches()): PrefixTrail | undefined {
  let best: PrefixTrail | undefined;
  for (const c of caches) {
    if (preKey(realPreconditions(c.scenario)) !== preKey(realPreconditions(s))) continue;
    const k = commonPrefix(c.scenario.steps, s.steps);
    if (k < 1 || k <= (best?.steps ?? 0)) continue;
    let last = 0;
    const calls: ToolCall[] = [];
    for (const [i, call] of c.calls.entries()) {
      // タブの切り替えなど手順番号を持たない操作は、直前の操作と同じ手順に入れる
      const step = c.steps?.[i]?.specStep ?? (typeof call.input.step === "number" ? call.input.step : last);
      last = step;
      if (step > k) break;
      if (call.name === "check" && call.input.expected !== undefined) continue;
      calls.push(call);
    }
    if (!calls.some((call) => Number(call.input.step ?? 0) >= 1)) continue;
    best = { source: c.source, donor: c.scenario, steps: k, ...(c.seed ? { seed: c.seed } : {}), calls };
  }
  return best;
}

// ---- 表示 -----------------------------------------------------------------------

/** plan コマンドの出力（共通操作の一覧）。探索の順番は呼び出し側が今の状態から作って足す */
export function renderPlan(plan: Plan, scenarios: Scenario[], seeds: Seed[] = listSeeds()): string {
  const out: string[] = [];
  out.push(`## テストユーザー（ログインの seed。prepare が LLM なしで作る）`);
  if (!plan.users.length) out.push(`（仕様の共通情報から読み取れませんでした。ログインが要る仕様なら plan <RUN> --users - で渡してください）`);
  for (const u of plan.users) {
    const seed = seedOfUser(u, seeds);
    out.push(`- ${u.name}: ${u.user}（呼び方: ${u.labels.join(" / ") || "なし"}。前提の文言: ${u.covers}）seed: ${seed ? seed.name : "未作成"}`);
  }
  if (plan.reset) out.push(``, `## データの初期化（生成テストの beforeEach で呼ぶ）`, `- ${plan.reset.method} ${plan.reset.url}`);

  const groups = new Map<string, string[]>();
  for (const s of scenarios) {
    const sp = plan.scenarios[s.id];
    if (sp?.pre.length) groups.set(sp.pre.join("、"), [...(groups.get(sp.pre.join("、")) ?? []), s.id]);
  }
  if (groups.size) out.push(``, `## 共通の前提（seed で満たす）`);
  for (const [pre, ids] of groups) {
    const seed = seedForScenario(plan, ids[0], seeds);
    const builder = plan.scenarios[ids[0]].builder;
    out.push(`- ${pre}: ${ids.join(", ")} → ${seed ? `seed ${seed.name}` : builder ? `seed 未作成（${builder} が探索の中で作る）` : "seed 未作成（prepare が作る）"}`);
  }

  const logins = new Map<string, string[]>();
  for (const s of scenarios) for (const l of plan.scenarios[s.id]?.logins ?? []) logins.set(l.user, [...(logins.get(l.user) ?? []), `${s.id} 手順${l.step}`]);
  if (logins.size) out.push(``, `## 手順の中のログイン（ログインの seed を手順の途中で再生する: use-seed <seed> --step N）`);
  for (const [user, where] of logins) out.push(`- ${user}: ${where.length} か所（${where.join("、")}）`);

  const prefixes = scenarios.filter((s) => plan.scenarios[s.id]?.prefix);
  if (prefixes.length) out.push(``, `## 同じ手順で始まるシナリオ（先に探索したシナリオの操作を begin が再生する）`);
  for (const s of prefixes) {
    const p = plan.scenarios[s.id].prefix!;
    out.push(`- ${s.id}: 手順1〜${p.steps} が ${p.donor} と同じ`);
  }
  if (!groups.size && !logins.size && !prefixes.length) out.push(``, `（複数のシナリオに共通する前提・ログイン・手順は見つかりませんでした）`);
  return out.join("\n");
}

/** begin に載せる、このシナリオの共通操作（探索担当はこのとおりに seed を使う） */
export function renderScenarioPlan(plan: Plan, s: Scenario, o: { prefixReplayed?: boolean } = {}, seeds: Seed[] = listSeeds()): string {
  const sp = plan.scenarios[s.id];
  if (!sp) return "";
  const lines: string[] = [];
  if (sp.pre.length) {
    const seed = seedForScenario(plan, s.id, seeds);
    const covers = sp.pre.join("、");
    if (seed) lines.push(`- 前提（${covers}）: 最初に \`use-seed ${seed.name}\`（${seed.steps.length} 操作を再生。自分で操作しない）`);
    else {
      const u = plan.users.find((x) => x.name === sp.preUser);
      const base = u ? seedOfUser(u, seeds) : undefined;
      const others = sp.preShared.length ? `${sp.preShared.join(", ")} も同じ前提` : "";
      lines.push(
        `- 前提（${covers}）: seed がまだ無い。${base ? `\`use-seed ${base.name}\` の後、残りの前提を` : "前提を"}操作（--step 0）で満たし、手順 1 の前に ` +
          `\`save-seed <英数字の名前> --covers "${covers}"\` で保存する${others ? `（${others}。保存した seed を使う）` : ""}`,
      );
    }
  }
  for (const l of sp.logins) {
    const u = plan.users.find((x) => x.name === l.user);
    const seed = u ? seedOfUser(u, seeds) : undefined;
    if (!seed) continue;
    lines.push(`- 手順${l.step} の「${l.label}でログイン」: \`use-seed ${seed.name} --step ${l.step}\`（ログイン画面を自分で操作しない。別の利用者でログイン中なら、先に画面のログアウトを act で操作する）`);
  }
  if (sp.prefix && !o.prefixReplayed) lines.push(`- 手順1〜${sp.prefix.steps} は ${sp.prefix.donor} と同じ文言（${sp.prefix.donor} の操作は再生できなかった。画面マップの ✓ を手掛かりに操作する）`);
  return lines.join("\n");
}
