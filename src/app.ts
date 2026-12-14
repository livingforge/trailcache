/** 対象アプリに接続できることを確かめる（起動は利用者の責任。trailcache はアプリを起動しない） */
export async function ensureApp(): Promise<void> {
  if (!(await reachable(process.env.BASE_URL ?? ""))) {
    throw new Error(`対象アプリに接続できません: ${process.env.BASE_URL || "(未設定)"}（アプリを起動するか、trailcache.config.json の baseURL を確認してください）`);
  }
}

async function reachable(url: string): Promise<boolean> {
  if (!url) return false;
  try {
    await fetch(url);
    return true;
  } catch {
    return false;
  }
}
