// 套餐用量读取：复用 agy / Claude Code 状态栏脚本写出的缓存文件，统一为「已用百分比 + 重置时间」。
//   Claude: ~/.claude/usage-cache.json                     {ts, five_hour:{pct,reset_at}, seven_day:{...}}
//   agy   : ~/.gemini/antigravity-cli/usage-cache.json     {ts, gemini:{five_hour,seven_day}, claude:{...}, argon:{...}}
// 时间戳均为秒。缓存仅在对应 CLI 刷新状态栏时更新，读不到时返回空数组。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const USAGE_WINDOWS = [['five_hour', '5h'], ['seven_day', '7d']];
const AGY_FAMILIES = [['gemini', 'Gemini'], ['claude', 'Claude'], ['argon', 'Argon']];

export function usageCachePaths(env = process.env) {
  const home = env.HOME || homedir();
  return {
    claude: env.LIGHTSPACE_CLAUDE_USAGE_CACHE || join(home, '.claude', 'usage-cache.json'),
    agy: env.LIGHTSPACE_AGY_USAGE_CACHE || join(home, '.gemini', 'antigravity-cli', 'usage-cache.json'),
  };
}

function readJson(path) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

// 统一窗口：pct 为已用百分比；重置时间已过则视为已清零
function normalizeWindows(src, nowSec) {
  const windows = [];
  for (const [key, label] of USAGE_WINDOWS) {
    const w = src?.[key];
    const pct = Number(w?.pct);
    if (!w || !Number.isFinite(pct)) continue;
    const resetAt = Number.isFinite(Number(w.reset_at)) && w.reset_at !== null ? Number(w.reset_at) : null;
    const expired = resetAt !== null && resetAt <= nowSec;
    windows.push({ key, label, pct: expired ? 0 : Math.max(0, Math.min(100, pct)), resetAt: expired ? null : resetAt });
  }
  return windows;
}

// 返回 { agy: [{label, windows, ts}], claude: [...] }，按 CLI id 索引
export function readUsage({ now = Date.now(), paths = usageCachePaths() } = {}) {
  const nowSec = now / 1000;
  const out = {};
  const claude = readJson(paths.claude);
  if (claude) {
    const windows = normalizeWindows(claude, nowSec);
    if (windows.length) out.claude = [{ label: '', windows, ts: Number(claude.ts) || null }];
  }
  const agy = readJson(paths.agy);
  if (agy) {
    const groups = [];
    for (const [fam, label] of AGY_FAMILIES) {
      const windows = normalizeWindows(agy[fam], nowSec);
      if (windows.length) groups.push({ label, windows, ts: Number(agy.ts) || null });
    }
    if (groups.length) out.agy = groups;
  }
  return out;
}
