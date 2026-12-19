// Light Space Cron / Schedules store and scheduler.
// Zero-dependency 5-field cron parser with explicit IANA timezone support,
// durable persistence (state/schedules.json), anti-reentrancy, and built-in actions.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync, privateDir, uid } from './runtime.mjs';

export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
export const DEFAULT_IMAGE_TIMEOUT_MS = 120_000;
export const DEFAULT_IMAGE_RETRIES = 1;
export const DEFAULT_IMAGE_RETRY_DELAY_MS = 5_000;
export const MAX_HISTORY_PER_SCHEDULE = 10;
export const DEFAULT_ONCE_GRACE_MS = 15 * 60_000;

export function isOnceSchedule(s) {
  return s?.kind === 'once';
}

// Accepts ms timestamp (number / numeric string) or ISO string. Returns ms.
export function parseRunAt(value) {
  let ms;
  if (typeof value === 'number') ms = value;
  else {
    const str = String(value ?? '').trim();
    ms = /^\d{10,}$/.test(str) ? Number(str) : Date.parse(str);
  }
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`无效的 runAt：${value}`);
  return Math.floor(ms);
}

// Returns runAt (ms) when input requests a one-shot schedule, otherwise null.
export function resolveOnceRunAt(input = {}, now = Date.now()) {
  const has = v => v !== undefined && v !== null && v !== '';
  if (has(input.runAt)) return parseRunAt(input.runAt);
  if (has(input.delayMinutes) || has(input.delaySeconds)) {
    const mins = has(input.delayMinutes) ? Number(input.delayMinutes) : 0;
    const secs = has(input.delaySeconds) ? Number(input.delaySeconds) : 0;
    if (!Number.isFinite(mins) || !Number.isFinite(secs) || mins < 0 || secs < 0 || mins * 60 + secs <= 0) {
      throw new Error('delayMinutes / delaySeconds 必须是大于 0 的数字');
    }
    return Math.floor(now + mins * 60_000 + secs * 1000);
  }
  return null;
}

export const PRESET_SCHEDULES = [];

const MONTH_NAMES = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const WEEKDAY_MAP = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

const dtfCache = new Map();

export function validateTimeZone(timeZone) {
  const tz = String(timeZone || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  if (dtfCache.has(tz)) return tz;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    dtfCache.set(tz, dtf);
    return tz;
  } catch {
    throw new Error(`无效时区：${tz}`);
  }
}

export function getZonedParts(dateInput, timeZone = DEFAULT_TIMEZONE) {
  const tz = validateTimeZone(timeZone);
  const dtf = dtfCache.get(tz);
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const parts = dtf.formatToParts(d);
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, dow = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'weekday') dow = WEEKDAY_MAP[p.value] ?? 0;
  }
  const slotKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return { year, month, day, hour, minute, dow, slotKey };
}

function parseFieldValue(token, min, max, nameMap, isDow) {
  const upper = token.toUpperCase();
  let val;
  if (nameMap && Object.prototype.hasOwnProperty.call(nameMap, upper)) {
    val = nameMap[upper];
  } else if (/^\d+$/.test(token)) {
    val = Number(token);
  } else {
    throw new Error(`非法 cron 值 "${token}"`);
  }
  if (isDow && val === 7) val = 0;
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new Error(`cron 值 "${token}" 超出范围 [${min}-${max}]`);
  }
  return val;
}

function parseCronField(raw, min, max, { nameMap = null, isDow = false } = {}) {
  const field = String(raw || '').trim();
  if (!field) throw new Error('cron 字段不能为空');
  const wildcard = field === '*';
  const values = new Set();

  for (const part of field.split(',')) {
    const seg = part.trim();
    if (!seg) throw new Error(`非法 cron 片段 "${field}"`);
    const stepParts = seg.split('/');
    if (stepParts.length > 2) throw new Error(`非法步长语法 "${seg}"`);
    const base = stepParts[0];
    let step = 1;
    if (stepParts.length === 2) {
      if (!/^\d+$/.test(stepParts[1]) || Number(stepParts[1]) <= 0) {
        throw new Error(`非法步长 "${stepParts[1]}"`);
      }
      step = Number(stepParts[1]);
    }

    let start = min;
    let end = max;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const [loRaw, hiRaw, ...extra] = base.split('-');
      if (extra.length || !loRaw || !hiRaw) throw new Error(`非法区间 "${base}"`);
      start = parseFieldValue(loRaw, min, max, nameMap, isDow);
      end = parseFieldValue(hiRaw, min, max, nameMap, isDow);
      // Allow 7 as Sunday end in e.g. 5-7
      if (isDow && hiRaw.trim() === '7') end = 7;
      if (start > end) throw new Error(`cron 区间起点大于终点 "${base}"`);
    } else {
      start = parseFieldValue(base, min, max, nameMap, isDow);
      end = stepParts.length === 2 ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(isDow && v === 7 ? 0 : v);
    }
  }

  if (!values.size) throw new Error(`cron 字段 "${field}" 未匹配任何值`);
  return { wildcard, values };
}

export function parseCronExpression(expr) {
  const cleaned = String(expr || '').trim().replace(/\s+/g, ' ');
  const parts = cleaned.split(' ');
  if (parts.length !== 5) {
    throw new Error(`标准 5 位 cron 表达式格式错误（应为 "分 时 日 月 周"）："${expr}"`);
  }
  const minute = parseCronField(parts[0], 0, 59);
  const hour = parseCronField(parts[1], 0, 23);
  const dayOfMonth = parseCronField(parts[2], 1, 31);
  const month = parseCronField(parts[3], 1, 12, { nameMap: MONTH_NAMES });
  const dayOfWeek = parseCronField(parts[4], 0, 6, { nameMap: DOW_NAMES, isDow: true });
  return {
    expression: cleaned,
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
  };
}

export function matchesCronParts(parsed, z) {
  if (!parsed.month.values.has(z.month)) return false;
  if (!parsed.hour.values.has(z.hour)) return false;
  if (!parsed.minute.values.has(z.minute)) return false;
  const domMatch = parsed.dayOfMonth.values.has(z.day);
  const dowMatch = parsed.dayOfWeek.values.has(z.dow);
  // Standard Vixie cron: if both DOM and DOW are restricted, either match triggers
  if (!parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

export function computeNextRun(cronExpr, timeZone = DEFAULT_TIMEZONE, afterMs = Date.now()) {
  const parsed = typeof cronExpr === 'string' ? parseCronExpression(cronExpr) : cronExpr;
  const tz = validateTimeZone(timeZone);
  // Start at the next whole minute after afterMs
  let cursor = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const maxCursor = cursor + 4 * 366 * 24 * 60 * 60_000;

  while (cursor <= maxCursor) {
    const z = getZonedParts(cursor, tz);
    if (!parsed.month.values.has(z.month)) {
      // Advance by 1 day (minus current hour/minute to land near 00:00)
      cursor += Math.max(60_000, ((23 - z.hour) * 60 + (60 - z.minute)) * 60_000);
      continue;
    }
    const domMatch = parsed.dayOfMonth.values.has(z.day);
    const dowMatch = parsed.dayOfWeek.values.has(z.dow);
    const dayOk = (!parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard)
      ? (domMatch || dowMatch)
      : (domMatch && dowMatch);
    if (!dayOk) {
      cursor += Math.max(60_000, ((23 - z.hour) * 60 + (60 - z.minute)) * 60_000);
      continue;
    }
    if (!parsed.hour.values.has(z.hour)) {
      cursor += Math.max(60_000, (60 - z.minute) * 60_000);
      continue;
    }
    if (!parsed.minute.values.has(z.minute)) {
      cursor += 60_000;
      continue;
    }
    return cursor;
  }
  return null;
}

export function detectImageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { ext: '.png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  return null;
}

export function normalizeAction(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('必须提供有效的 action 配置');
  }
  const type = String(raw.type || '').trim();
  if (type === 'weixin_image') {
    const url = String(raw.url || '').trim();
    if (!/^https?:\/\/\S+/i.test(url)) {
      throw new Error('weixin_image 需要有效的 http(s) 图片 URL');
    }
    const timeoutMs = Math.min(300_000, Math.max(3_000, Number(raw.timeoutMs) || DEFAULT_IMAGE_TIMEOUT_MS));
    const retries = Math.min(5, Math.max(0, Number.isFinite(Number(raw.retries)) ? Math.floor(Number(raw.retries)) : DEFAULT_IMAGE_RETRIES));
    const retryDelayMs = Math.min(60_000, Math.max(0, Number.isFinite(Number(raw.retryDelayMs)) ? Math.floor(Number(raw.retryDelayMs)) : DEFAULT_IMAGE_RETRY_DELAY_MS));
    const caption = typeof raw.caption === 'string' ? raw.caption.trim() : '';
    const detailUrl = typeof raw.detailUrl === 'string' ? raw.detailUrl.trim() : '';
    return {
      type: 'weixin_image',
      url,
      timeoutMs,
      retries,
      retryDelayMs,
      ...(caption ? { caption } : {}),
      ...(detailUrl ? { detailUrl } : {}),
    };
  }
  if (type === 'router') {
    const text = String(raw.text || '').trim();
    if (!text) throw new Error('router 动作需要提供非空指令 text');
    return { type: 'router', text };
  }
  if (type === 'worker') {
    const project = String(raw.project || '').trim();
    const text = String(raw.text || '').trim();
    if (!project) throw new Error('worker 动作需要提供目标项目 project');
    if (!text) throw new Error('worker 动作需要提供指令内容 text');
    return {
      type: 'worker',
      project,
      text,
      ...(raw.client ? { client: String(raw.client).trim() } : {}),
      ...(raw.model ? { model: String(raw.model).trim() } : {}),
      ...(raw.taskType ? { taskType: String(raw.taskType).trim() } : {}),
      ...(raw.complexity ? { complexity: String(raw.complexity).trim() } : {}),
      ...(raw.newSession ? { newSession: true } : {}),
    };
  }
  if (type === 'decisions_tidy') {
    const staleTempDays = Number.isFinite(Number(raw.staleTempDays))
      ? Math.max(1, Math.min(365, Math.floor(Number(raw.staleTempDays))))
      : 14;
    return {
      type: 'decisions_tidy',
      dryRun: raw.dryRun === true,
      notifyRouter: raw.notifyRouter !== false,
      staleTempDays,
    };
  }
  throw new Error(`不支持的定时任务动作类型 "${type}"（支持 weixin_image / router / worker / decisions_tidy）`);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

export function createScheduleManager(options = {}) {
  const filePath = options.filePath;
  if (!filePath) throw new Error('createScheduleManager 需要提供 filePath');
  const log = options.log || (() => {});
  const fetchFn = options.fetch || globalThis.fetch;
  const nowFn = options.now || (() => Date.now());
  const seedPresets = options.seedPresets !== false;
  const presets = Array.isArray(options.presets) ? options.presets : PRESET_SCHEDULES;
  const tickMs = options.tickMs ?? 15_000;
  const onceGraceMs = options.onceGraceMs ?? DEFAULT_ONCE_GRACE_MS;

  const sendWeixinFile = options.sendWeixinFile || (async () => {
    throw new Error('未配置微信文件发送通道');
  });
  const sendWeixinText = options.sendWeixinText || (async () => ({ sent: false }));
  const enqueueRouter = options.enqueueRouter || (() => {
    throw new Error('未配置 Router 投递通道');
  });
  const dispatchWorker = options.dispatchWorker || (async () => {
    throw new Error('未配置 Worker 派发通道');
  });
  const runDecisionsTidy = options.runDecisionsTidy || (async () => {
    throw new Error('未配置已拍板决定整理通道');
  });

  let store = {
    version: 1,
    nextSeq: 1,
    seededPresets: [],
    schedules: [],
  };

  const runningIds = new Set();
  const lastFiredSlot = new Map(); // scheduleId -> slotKey
  let timer = null;
  let stopped = false;

  function persist() {
    try {
      privateDir(join(filePath, '..'));
      atomicWriteFileSync(filePath, JSON.stringify(store, null, 2), { mode: 0o600 });
    } catch (err) {
      log(`保存定时任务状态失败：${err.message}`);
    }
  }

  function load() {
    let dirty = false;
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (parsed && Array.isArray(parsed.schedules)) {
          store = {
            version: 1,
            nextSeq: Number(parsed.nextSeq) || (parsed.schedules.length + 1),
            seededPresets: Array.isArray(parsed.seededPresets) ? parsed.seededPresets : [],
            schedules: parsed.schedules,
          };
          // Recover any stale running status left from an unexpected crash
          for (const s of store.schedules) {
            if (s.lastStatus === 'running') {
              s.lastStatus = 'failed';
              s.lastError = s.lastError || '服务重启中断了上次执行';
              s.lastFinishAt = s.lastFinishAt || nowFn();
              dirty = true;
            }
          }
        }
      } catch (err) {
        log(`读取定时任务文件失败，将使用空列表：${err.message}`);
      }
    }

    // One-shot schedules that were due while the service was down: run within the
    // grace window (tick will fire them), otherwise mark as missed.
    const loadNow = nowFn();
    for (const s of store.schedules) {
      if (!isOnceSchedule(s) || !s.enabled || (s.runCount || 0) !== 0) continue;
      if (Number.isFinite(s.runAt) && loadNow - s.runAt > onceGraceMs) {
        s.enabled = false;
        s.lastStatus = 'missed';
        s.lastError = `服务未运行，错过计划时间 ${new Date(s.runAt).toISOString()}，已超出 ${Math.round(onceGraceMs / 60_000)} 分钟宽容窗口`;
        s.updatedAt = loadNow;
        dirty = true;
      }
    }

    if (seedPresets) {
      for (const preset of presets) {
        if (store.seededPresets.includes(preset.presetKey)) continue;
        if (store.schedules.some(s => s.presetKey === preset.presetKey)) {
          store.seededPresets.push(preset.presetKey);
          dirty = true;
          continue;
        }
        const now = nowFn();
        const id = `S${String(store.nextSeq++).padStart(3, '0')}`;
        store.schedules.push({
          id,
          presetKey: preset.presetKey,
          name: preset.name,
          cron: parseCronExpression(preset.cron).expression,
          timezone: validateTimeZone(preset.timezone),
          enabled: preset.enabled !== false,
          action: normalizeAction(preset.action),
          createdAt: now,
          updatedAt: now,
          lastRunAt: null,
          lastFinishAt: null,
          lastDurationMs: null,
          lastStatus: null,
          lastResult: null,
          lastError: null,
          runCount: 0,
          history: [],
        });
        store.seededPresets.push(preset.presetKey);
        dirty = true;
      }
    }

    if (dirty || !existsSync(filePath)) {
      persist();
    }
  }

  function describeSpec(s) {
    return isOnceSchedule(s) ? `单次 ${new Date(s.runAt).toISOString()}` : s.cron;
  }

  function enrich(s) {
    let nextRunAt = null;
    if (isOnceSchedule(s)) {
      nextRunAt = s.enabled && (s.runCount || 0) === 0 ? s.runAt : null;
    } else if (s.enabled) {
      try {
        nextRunAt = computeNextRun(s.cron, s.timezone, nowFn());
      } catch {
        nextRunAt = null;
      }
    }
    return {
      ...s,
      running: runningIds.has(s.id),
      nextRunAt,
    };
  }

  function list() {
    return store.schedules.map(enrich);
  }

  function get(id) {
    const clean = String(id || '').trim();
    const found = store.schedules.find(s => s.id === clean);
    return found ? enrich(found) : null;
  }

  function count() {
    return store.schedules.length;
  }

  function add(input = {}) {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('定时任务名称 name 不能为空');
    const now = nowFn();
    const runAt = input.kind === 'cron' ? null : resolveOnceRunAt(input, now);
    if (input.kind === 'once' && runAt === null) throw new Error('单次任务需要提供 runAt 或 delayMinutes / delaySeconds');
    if (runAt !== null && runAt <= now) throw new Error('runAt 必须晚于当前时间');
    const cron = runAt !== null ? null : parseCronExpression(input.cron).expression;
    const timezone = validateTimeZone(input.timezone || DEFAULT_TIMEZONE);
    const action = normalizeAction(input.action);
    const enabled = input.enabled !== false;
    const id = `S${String(store.nextSeq++).padStart(3, '0')}`;
    const item = {
      id,
      presetKey: null,
      name,
      kind: runAt !== null ? 'once' : 'cron',
      cron,
      ...(runAt !== null ? { runAt, autoDelete: input.autoDelete === true } : {}),
      timezone,
      enabled,
      action,
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
      lastFinishAt: null,
      lastDurationMs: null,
      lastStatus: null,
      lastResult: null,
      lastError: null,
      runCount: 0,
      history: [],
    };
    store.schedules.push(item);
    persist();
    log(`新增定时任务 ${item.id} (${item.name}): ${describeSpec(item)} [${item.timezone}]`);
    return enrich(item);
  }

  function update(id, patch = {}) {
    const clean = String(id || '').trim();
    const item = store.schedules.find(s => s.id === clean);
    if (!item) throw new Error(`未找到定时任务：${clean}`);

    if (patch.name !== undefined) {
      const name = String(patch.name || '').trim();
      if (!name) throw new Error('定时任务名称 name 不能为空');
      item.name = name;
    }
    const newRunAt = patch.kind === 'cron' ? null : resolveOnceRunAt(patch, nowFn());
    if (newRunAt !== null) {
      if (newRunAt <= nowFn()) throw new Error('runAt 必须晚于当前时间');
      item.kind = 'once';
      item.runAt = newRunAt;
      item.cron = null;
      item.autoDelete = item.autoDelete === true;
      item.runCount = 0; // re-armed
      if (patch.enabled === undefined) item.enabled = true;
      if (item.lastStatus === 'missed') { item.lastStatus = null; item.lastError = null; }
    } else if (patch.cron !== undefined) {
      item.cron = parseCronExpression(patch.cron).expression;
      item.kind = 'cron';
      delete item.runAt;
      lastFiredSlot.delete(item.id);
    }
    if (patch.autoDelete !== undefined) item.autoDelete = patch.autoDelete === true;
    if (patch.timezone !== undefined) {
      item.timezone = validateTimeZone(patch.timezone);
      lastFiredSlot.delete(item.id);
    }
    if (patch.enabled !== undefined) {
      item.enabled = Boolean(patch.enabled);
    }
    if (patch.action !== undefined) {
      item.action = normalizeAction(patch.action);
    }
    item.updatedAt = nowFn();
    persist();
    log(`更新定时任务 ${item.id} (${item.name}): ${describeSpec(item)} [${item.timezone}] enabled=${item.enabled}`);
    return enrich(item);
  }

  function toggle(id, enabled) {
    const clean = String(id || '').trim();
    const item = store.schedules.find(s => s.id === clean);
    if (!item) throw new Error(`未找到定时任务：${clean}`);
    const nextEnabled = enabled === undefined ? !item.enabled : Boolean(enabled);
    return update(clean, { enabled: nextEnabled });
  }

  function remove(id) {
    const clean = String(id || '').trim();
    const idx = store.schedules.findIndex(s => s.id === clean);
    if (idx < 0) throw new Error(`未找到定时任务：${clean}`);
    if (runningIds.has(clean)) {
      throw new Error(`定时任务 ${clean} 正在执行中，请稍后再删除`);
    }
    const [removed] = store.schedules.splice(idx, 1);
    lastFiredSlot.delete(clean);
    persist();
    log(`删除定时任务 ${removed.id} (${removed.name})`);
    return removed;
  }

  async function fetchImageWithRetry(action, scheduleLabel) {
    const timeoutMs = action.timeoutMs || DEFAULT_IMAGE_TIMEOUT_MS;
    const retries = Number.isFinite(action.retries) ? action.retries : DEFAULT_IMAGE_RETRIES;
    const retryDelayMs = Number.isFinite(action.retryDelayMs) ? action.retryDelayMs : DEFAULT_IMAGE_RETRY_DELAY_MS;
    const maxAttempts = retries + 1;
    let lastErr = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`)), timeoutMs);
      t.unref?.();
      try {
        log(`定时任务 ${scheduleLabel} 拉取图片 (${attempt}/${maxAttempts}): ${action.url}`);
        const resp = await fetchFn(action.url, {
          method: 'GET',
          redirect: 'follow',
          signal: controller.signal,
          headers: { Accept: 'image/png,image/jpeg,image/*,*/*;q=0.8' },
        });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status} ${resp.statusText || ''}`.trim());
        }
        const ab = await resp.arrayBuffer();
        const buf = Buffer.from(ab);
        const fmt = detectImageFormat(buf);
        if (!fmt) {
          const ct = resp.headers?.get?.('content-type') || 'unknown';
          throw new Error(`响应不是有效的 PNG/JPG 图片 (content-type=${ct}, size=${buf.length})`);
        }
        return { buf, fmt, attempts: attempt };
      } catch (err) {
        lastErr = err;
        log(`定时任务 ${scheduleLabel} 拉取图片失败 (${attempt}/${maxAttempts}): ${err.message}`);
        if (attempt < maxAttempts && retryDelayMs > 0) {
          await sleep(retryDelayMs);
        }
      } finally {
        clearTimeout(t);
      }
    }
    throw lastErr || new Error('拉取图片失败');
  }

  async function executeAction(item) {
    const action = item.action;
    const label = `${item.id}(${item.name})`;

    if (action.type === 'weixin_image') {
      const { buf, fmt, attempts } = await fetchImageWithRetry(action, label);
      const tmpFile = join(tmpdir(), `lightspace-sched-${item.id}-${uid().slice(0, 8)}${fmt.ext}`);
      try {
        writeFileSync(tmpFile, buf, { mode: 0o600 });
        const sendRes = await sendWeixinFile(tmpFile);
        const noteLines = [];
        if (action.caption) noteLines.push(action.caption);
        if (action.detailUrl) noteLines.push(`详情：${action.detailUrl}`);
        if (noteLines.length) {
          await sendWeixinText(noteLines.join('\n')).catch(err => {
            log(`定时任务 ${label} 发送附言失败（图片已发送）：${err.message}`);
          });
        }
        const kb = (buf.length / 1024).toFixed(1);
        const extra = attempts > 1 ? `，第 ${attempts} 次重试成功` : '';
        return `已发送图片 (${kb} KB, ${fmt.mime}${extra})${sendRes?.message ? ` · ${sendRes.message}` : ''}`;
      } finally {
        try { unlinkSync(tmpFile); } catch {}
      }
    }

    if (action.type === 'router') {
      enqueueRouter({
        source: 'schedule',
        scheduleId: item.id,
        scheduleName: item.name,
        text: `[定时任务:${item.name}] ${action.text}`,
      });
      return `已投递指令至 Router：${action.text.slice(0, 80)}`;
    }

    if (action.type === 'worker') {
      const res = await dispatchWorker({
        project: action.project,
        text: `[定时任务:${item.name}] ${action.text}`,
        ...(action.client ? { client: action.client } : {}),
        ...(action.model ? { model: action.model } : {}),
        ...(action.taskType ? { taskType: action.taskType } : {}),
        ...(action.complexity ? { complexity: action.complexity } : {}),
        ...(action.newSession ? { newSession: true } : {}),
      });
      return `已派发至 Worker ${res?.project || action.project} (${res?.taskId || 'ok'})`;
    }

    if (action.type === 'decisions_tidy') {
      const res = await runDecisionsTidy({
        dryRun: action.dryRun === true,
        notifyRouter: action.notifyRouter !== false,
        staleTempDays: action.staleTempDays,
        scheduleId: item.id,
        scheduleName: item.name,
      });
      return res?.summary || '已完成已拍板决定整理';
    }

    throw new Error(`未知动作类型：${action.type}`);
  }

  // One-shot schedules never fire twice: disable after the run, or delete on
  // success when autoDelete is set.
  function finalizeOnce(item, ok) {
    if (!isOnceSchedule(item)) return;
    item.enabled = false;
    if (ok && item.autoDelete) {
      const idx = store.schedules.indexOf(item);
      if (idx >= 0) store.schedules.splice(idx, 1);
      lastFiredSlot.delete(item.id);
    }
  }

  async function runNow(id, { trigger = 'manual' } = {}) {
    const clean = String(id || '').trim();
    const item = store.schedules.find(s => s.id === clean);
    if (!item) throw new Error(`未找到定时任务：${clean}`);
    if (runningIds.has(clean)) {
      throw new Error(`定时任务 ${clean} (${item.name}) 正在执行中，已跳过重入`);
    }

    runningIds.add(clean);
    const runId = uid().slice(0, 8);
    const startedAt = nowFn();
    item.lastRunAt = startedAt;
    item.lastStatus = 'running';
    item.lastError = null;
    persist();
    log(`开始执行定时任务 ${item.id} (${item.name}) [trigger=${trigger}]`);

    try {
      const result = await executeAction(item);
      const finishedAt = nowFn();
      const durationMs = Math.max(0, finishedAt - startedAt);
      const record = {
        runId,
        trigger,
        startedAt,
        finishedAt,
        durationMs,
        status: 'succeeded',
        result,
        error: null,
      };
      item.lastFinishAt = finishedAt;
      item.lastDurationMs = durationMs;
      item.lastStatus = 'succeeded';
      item.lastResult = result;
      item.lastError = null;
      item.runCount = (item.runCount || 0) + 1;
      item.history = [record, ...(item.history || [])].slice(0, MAX_HISTORY_PER_SCHEDULE);
      finalizeOnce(item, true);
      persist();
      log(`定时任务 ${item.id} (${item.name}) 执行成功 (${durationMs}ms): ${result}`);
      return { ok: true, run: record, schedule: enrich(item) };
    } catch (err) {
      const finishedAt = nowFn();
      const durationMs = Math.max(0, finishedAt - startedAt);
      const errMsg = err?.message || String(err);
      const record = {
        runId,
        trigger,
        startedAt,
        finishedAt,
        durationMs,
        status: 'failed',
        result: null,
        error: errMsg,
      };
      item.lastFinishAt = finishedAt;
      item.lastDurationMs = durationMs;
      item.lastStatus = 'failed';
      item.lastResult = null;
      item.lastError = errMsg;
      item.runCount = (item.runCount || 0) + 1;
      item.history = [record, ...(item.history || [])].slice(0, MAX_HISTORY_PER_SCHEDULE);
      finalizeOnce(item, false);
      persist();
      log(`定时任务 ${item.id} (${item.name}) 执行失败 (${durationMs}ms): ${errMsg}`);
      return { ok: false, run: record, schedule: enrich(item), error: errMsg };
    } finally {
      runningIds.delete(clean);
    }
  }

  function tick(atMs = nowFn()) {
    if (stopped) return [];
    const triggered = [];
    for (const item of store.schedules) {
      if (!item.enabled) continue;
      if (runningIds.has(item.id)) continue;
      if (isOnceSchedule(item)) {
        if ((item.runCount || 0) !== 0 || !Number.isFinite(item.runAt) || atMs < item.runAt) continue;
        triggered.push(item.id);
        void runNow(item.id, { trigger: 'once' }).catch(err => {
          log(`定时任务 ${item.id} 调度异常：${err.message}`);
        });
        continue;
      }
      let parsed;
      let z;
      try {
        parsed = parseCronExpression(item.cron);
        z = getZonedParts(atMs, item.timezone);
      } catch {
        continue;
      }
      if (!matchesCronParts(parsed, z)) continue;
      if (lastFiredSlot.get(item.id) === z.slotKey) continue;
      lastFiredSlot.set(item.id, z.slotKey);
      triggered.push(item.id);
      void runNow(item.id, { trigger: 'cron' }).catch(err => {
        log(`定时任务 ${item.id} 调度异常：${err.message}`);
      });
    }
    return triggered;
  }

  function start() {
    if (timer || stopped) return;
    timer = setInterval(() => {
      tick();
    }, tickMs);
    timer.unref?.();
    const enabledCount = store.schedules.filter(s => s.enabled).length;
    log(`定时任务调度器已启动（共 ${store.schedules.length} 条，已启用 ${enabledCount} 条）`);
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  load();

  return {
    list,
    get,
    count,
    add,
    update,
    toggle,
    remove,
    runNow,
    tick,
    start,
    stop,
    isRunning: id => runningIds.has(id),
  };
}
