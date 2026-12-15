// 只追加的任务事件流水（state/events.jsonl）+ 从流水里确定性统计「路由先验」。
// 习惯不靠模型记忆，而是从派发/结果/纠正信号里算出来，再以小幅加减分喂给模型调度器。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { paths, privateDir } from './runtime.mjs';

const DAY = 86_400_000;
export const CORRECTION_WINDOW_MS = 30 * 60_000;

export const PRIOR_DEFAULTS = {
  windowDays: 30,
  minSamples: 4,
  okBadRate: 0.2,      // 不良率低于此值不扣分
  penaltyScale: 60,    // (badRate - okBadRate) * scale
  maxPenalty: 30,
  bonusMinSamples: 8,
  bonusMaxBadRate: 0.08,
  bonus: 5,
};

export function createEventLog({ filePath = paths().events, now = () => Date.now(), keepDays = 90 } = {}) {
  let events = [];

  function load() {
    events = [];
    if (!filePath || !existsSync(filePath)) return;
    const cutoff = now() - keepDays * DAY;
    let dropped = 0;
    for (const line of readFileSync(filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e?.ts >= cutoff) events.push(e);
        else dropped++;
      } catch { dropped++; }
    }
    // 过期记录在加载时压缩掉（流水语义不变：只删除超期的头部）
    if (dropped > 200) {
      privateDir(dirname(filePath));
      writeFileSync(filePath, events.map(e => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''), { mode: 0o600 });
    }
  }

  load();

  function append(type, data = {}) {
    const e = { ts: now(), type, ...data };
    events.push(e);
    if (filePath) {
      try {
        privateDir(dirname(filePath));
        appendFileSync(filePath, JSON.stringify(e) + '\n', { mode: 0o600 });
      } catch {}
    }
    return e;
  }

  function forTask(taskId) {
    return events.filter(e => e.taskId === taskId || e.correctedTaskId === taskId);
  }

  return { filePath, load, append, forTask, all: () => events };
}

// 统计每个 taskType × profileId 的样本数与「不良」次数。
// 不良 = 失败 / 被取消 / 被用户纠正（事后显式换模型重派）。显式指定模型的任务不计入样本（那不是路由选的）。
export function computeRoutePriors(events, { now = Date.now(), ...opts } = {}) {
  const o = { ...PRIOR_DEFAULTS, ...opts };
  const cutoff = now - o.windowDays * DAY;
  const tasks = new Map();
  for (const e of events) {
    if (e.ts < cutoff) continue;
    if (e.type === 'task.created' && !e.explicit) {
      tasks.set(e.taskId, { key: `${e.taskType}|${e.profileId}`, taskType: e.taskType, profileId: e.profileId, bad: false, done: false });
    } else if (e.type === 'task.finished') {
      const t = tasks.get(e.taskId);
      if (t) {
        t.done = true;
        if (e.state === 'failed' || e.state === 'cancelled') t.bad = true;
      }
    } else if (e.type === 'task.corrected') {
      const t = tasks.get(e.correctedTaskId);
      if (t) t.bad = true;
    }
  }
  const stats = new Map();
  for (const t of tasks.values()) {
    if (!t.done && !t.bad) continue;
    const s = stats.get(t.key) || { taskType: t.taskType, profileId: t.profileId, n: 0, bad: 0 };
    s.n++;
    if (t.bad) s.bad++;
    stats.set(t.key, s);
  }
  const priors = {};
  for (const [key, s] of stats) {
    const badRate = s.bad / s.n;
    let adj = 0;
    if (s.n >= o.minSamples && badRate > o.okBadRate) {
      adj = -Math.min(o.maxPenalty, Math.round((badRate - o.okBadRate) * o.penaltyScale));
    } else if (s.n >= o.bonusMinSamples && badRate <= o.bonusMaxBadRate) {
      adj = o.bonus;
    }
    priors[key] = { ...s, badRate: Number(badRate.toFixed(2)), adj };
  }
  return priors;
}

export function formatPriors(priors) {
  const rows = Object.values(priors).sort((a, b) => a.taskType.localeCompare(b.taskType) || b.n - a.n);
  if (!rows.length) return '暂无足够的派发记录（自动选型的任务完成后才会计入）';
  return rows
    .map(r => `- ${r.taskType.padEnd(14)} ${r.profileId.padEnd(32)} n=${r.n} 不良=${r.bad} (${Math.round(r.badRate * 100)}%) 调分=${r.adj > 0 ? '+' : ''}${r.adj}`)
    .join('\n');
}
