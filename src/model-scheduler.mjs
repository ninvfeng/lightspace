// Dynamic model selection & time-aware quota pacing scheduler for Light Space.
// Reads tunable pools, points/budgets, pacing curve, and model profiles from config/models.json
// with automatic mtime-based hot-reload so rules can be adjusted anytime without code changes.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadModelPolicyFile, paths, privateDir, resolveModelPolicyPath, ROOT } from './runtime.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const TASK_TYPES = [
  'important',
  'writing',
  'backend',
  'frontend',
  'frontend_small',
  'light',
  'chore',
  'general',
];

const FALLBACK_POLICY = {
  disabledClients: [],
  pacing: {
    baseTarget: 0.15,
    curveExponent: 1.35,
    expiringThreshold: 0.6,
    expiringMaxBonus: 26,
    warmAffinityBonus: 28,
    warmMinFit: 70,
    avoidPenalty: -80,
    routerTurnUnits: 0.5,
  },
  complexityCost: { low: 1, medium: 2, high: 4 },
  pools: {
    agy: {
      label: 'AGY (default)',
      share: 100,
      costScale: 1,
      unitName: 'u',
      windows: { '5h': { durationHours: 5, budget: 30, mode: 'rolling' } },
    },
  },
  profiles: [
    {
      id: 'agy/default',
      client: 'agy',
      model: null,
      pool: 'agy',
      enabled: true,
      label: 'AGY Default',
      notes: '默认主力模型',
      avoid: [],
      fit: { important: 90, writing: 90, backend: 85, frontend: 90, frontend_small: 80, light: 70, chore: 70, general: 90 },
    },
  ],
};

function loadBundledPolicy() {
  const bundled = loadModelPolicyFile(join(ROOT, 'config', 'models.json'));
  return Object.keys(bundled).length ? bundled : FALLBACK_POLICY;
}

export const DEFAULT_MODEL_POLICY = loadBundledPolicy();

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function localDayBounds(now) {
  const d = new Date(now);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  return { windowStart: start, resetAt: start + DAY };
}

export function resolveWindowDurationMs(winCfg = {}) {
  if (typeof winCfg.durationMs === 'number' && winCfg.durationMs > 0) return winCfg.durationMs;
  if (typeof winCfg.durationDays === 'number' && winCfg.durationDays > 0) return winCfg.durationDays * DAY;
  if (typeof winCfg.durationHours === 'number' && winCfg.durationHours > 0) return winCfg.durationHours * HOUR;
  if (typeof winCfg.durationMinutes === 'number' && winCfg.durationMinutes > 0) return winCfg.durationMinutes * 60_000;
  return 5 * HOUR;
}

/**
 * Convex back-loaded target pacing curve:
 * - Early in window (p -> 0): target is conservative (starts at baseTarget, stays below linear)
 * - Late in window (p -> 1): target rises steeply toward 1.0 so unused quota is encouraged before reset
 */
export function targetUsageForProgress(progress, pacing = {}) {
  const p = clamp(Number(progress) || 0, 0, 1);
  const base = clamp(Number(pacing?.baseTarget ?? 0.15), 0.01, 0.5);
  const exp = clamp(Number(pacing?.curveExponent ?? 1.35), 1.0, 3.0);
  return base + (1 - base) * Math.pow(p, exp);
}

/**
 * Classify a task request into taskType + complexity when not explicitly provided.
 */
export function classifyTask({ text = '', project = null, taskType, complexity } = {}) {
  const body = String(text || '').trim();
  const lower = body.toLowerCase();
  const projText = `${project?.id || ''} ${project?.description || ''}`.toLowerCase();

  let resolvedType = TASK_TYPES.includes(taskType) ? taskType : null;
  let resolvedComplexity = ['low', 'medium', 'high'].includes(complexity) ? complexity : null;

  const isWriting = /(文案|写作|推广文案|推广文章|推广宣传|推广话术|文章|公众号|润色|宣传|话术|周报|总结报告|新闻稿|copywriting|blog|readme|文档撰写|写一篇|起草)/i.test(body);
  const isImportant = /(架构|重构|核心|重要|紧急|关键(?!数据|信息|指标|点|词)|设计方案|安全审计|疑难|复杂|深度排查|全面评审|review|migration|breaking|生产故障)/i.test(body);
  const isBackend = /(后端|接口|api\b|数据库|sql\b|mysql|postgres|redis|php\b|node\.?js|服务端|定时任务|cron|队列|脚本|迁移|鉴权|中间件|并发|性能|rpc|webhook|daemon|service)/i.test(lower);
  const isFrontend = /(前端|ui\b|页面|样式|css\b|scss|tailwind|布局|按钮|弹窗|模态|组件|图标|颜色|字体|间距|响应式|vue|react|html|admin_ui|prototype|交互|表单样式|导航栏)/i.test(lower);
  const isSmallUiCue = /(改个|微调|调整一下|小修|小改|颜色|间距|对齐|隐藏|显示|图标|文案改|字号|圆角|边距|padding|margin|hover|placeholder|tooltip)/i.test(lower);
  const isChore = /(杂活|整理|格式化|重命名|清理|同步|更新依赖|lint|批量替换|迁移文件|归档|补齐注释|chore|cleanup|拉取|抓取|采集|巡检|(?:取一下|取下|取最新|获取|拉一下|拉最新|刷一下|导出|汇总)[^\n，。,.]{0,8}(?:数据|统计|报表|指标)(?!库))/i.test(lower);
  const isLight = /(查一下|看看|列出|统计|状态|日志|git\s+status|git\s+log|git\s+diff|跑一下|运行测试|单测|检查|确认|打个招呼|简单|快速|grep|搜索)/i.test(lower);

  if (!resolvedType) {
    if (isWriting && !isBackend && !isFrontend) {
      resolvedType = 'writing';
    } else if (isFrontend && !isBackend) {
      resolvedType = (isSmallUiCue || (body.length <= 70 && !isImportant)) ? 'frontend_small' : 'frontend';
    } else if (isBackend && !isFrontend) {
      resolvedType = isImportant ? 'backend' : (isChore && body.length <= 60 ? 'chore' : 'backend');
    } else if (isImportant) {
      resolvedType = 'important';
    } else if (isChore) {
      resolvedType = 'chore';
    } else if (isLight && body.length <= 120) {
      resolvedType = 'light';
    } else if (isWriting) {
      resolvedType = 'writing';
    } else if (isFrontend && isBackend) {
      resolvedType = isImportant ? 'important' : 'general';
    } else if (projText.includes('推广') && body.length > 20) {
      resolvedType = 'writing';
    } else {
      resolvedType = body.length <= 45 ? 'light' : 'general';
    }
  }

  if (!resolvedComplexity) {
    if (resolvedType === 'important' || isImportant || body.length >= 260) {
      resolvedComplexity = 'high';
    } else if (resolvedType === 'light' || resolvedType === 'chore' || resolvedType === 'frontend_small' || body.length <= 60) {
      resolvedComplexity = 'low';
    } else {
      resolvedComplexity = 'medium';
    }
  }

  return { taskType: resolvedType, complexity: resolvedComplexity };
}

export function detectRateLimitError(text) {
  const s = String(text || '');
  return /(rate\s*limit|quota\s*exceeded|too\s*many\s*requests|\b429\b|usage\s*limit|limit\s*reached|insufficient.*(quota|credit|balance)|限额已满|额度已用完|额度不足|积分不足|触发限流|超出限制)/i.test(s);
}

export function mergeModelPolicy(filePolicy = {}, inlineOverride = {}) {
  const base = Object.keys(filePolicy || {}).length ? filePolicy : loadBundledPolicy();
  const basePacing = { ...FALLBACK_POLICY.pacing, ...(base.pacing || {}) };
  const overridePacing = inlineOverride?.pacing || {};
  const pacing = { ...basePacing, ...overridePacing };
  if (inlineOverride?.warmAffinityBonus !== undefined) {
    pacing.warmAffinityBonus = inlineOverride.warmAffinityBonus;
  }

  const pools = {};
  const basePools = base.pools || {};
  const overridePools = inlineOverride?.pools || {};
  for (const key of new Set([...Object.keys(basePools), ...Object.keys(overridePools)])) {
    const bp = basePools[key] || {};
    const op = overridePools[key] || {};
    const mergedWindows = {};
    const rawWins = { ...(bp.windows || {}), ...(op.windows || {}) };
    for (const [wk, wv] of Object.entries(rawWins)) {
      if (!wv) continue;
      mergedWindows[wk] = {
        ...wv,
        durationMs: resolveWindowDurationMs(wv),
      };
    }
    pools[key] = {
      ...bp,
      ...op,
      windows: mergedWindows,
    };
  }

  const rawProfiles = Array.isArray(inlineOverride?.profiles) && inlineOverride.profiles.length
    ? inlineOverride.profiles
    : (Array.isArray(base.profiles) && base.profiles.length ? base.profiles : FALLBACK_POLICY.profiles);
  const profiles = rawProfiles.map(p => ({
    ...p,
    fit: { ...(p.fit || {}) },
    avoid: [...(p.avoid || [])],
  }));

  return {
    disabledClients: Array.isArray(inlineOverride?.disabledClients)
      ? [...inlineOverride.disabledClients]
      : (Array.isArray(base.disabledClients) ? [...base.disabledClients] : [...FALLBACK_POLICY.disabledClients]),
    pacing,
    complexityCost: {
      ...FALLBACK_POLICY.complexityCost,
      ...(base.complexityCost || {}),
      ...(inlineOverride?.complexityCost || {}),
    },
    pools,
    profiles,
  };
}

export function createModelScheduler(options = {}) {
  const getConfig = options.getConfig || (() => ({}));
  const log = options.log || (() => {});
  const nowFn = options.now || (() => Date.now());
  const statePath = options.statePath || paths().quota;
  const watchPolicyFile = options.watchPolicyFile !== false;
  // 从事件流水统计出的路由先验：{ 'taskType|profileId': { adj } }
  const getPriors = options.getPriors || (() => ({}));

  let state = { version: 1, pools: {} };
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.pools) {
        state = parsed;
      }
    } catch {}
  }

  // mtime-cached hot-reload for config/models.json
  let cachedFilePath = null;
  let cachedMtimeMs = -1;
  let cachedFilePolicy = {};

  function resolvePolicyPath(cfg) {
    if (options.policyPath) return options.policyPath;
    return resolveModelPolicyPath(cfg);
  }

  function readPolicyFileCached(filePath) {
    if (!filePath || !existsSync(filePath)) {
      cachedFilePath = filePath;
      cachedMtimeMs = -1;
      cachedFilePolicy = {};
      return cachedFilePolicy;
    }
    try {
      const mtimeMs = statSync(filePath).mtimeMs;
      if (filePath === cachedFilePath && mtimeMs === cachedMtimeMs) {
        return cachedFilePolicy;
      }
      const next = loadModelPolicyFile(filePath);
      if (cachedMtimeMs !== -1 && filePath === cachedFilePath) {
        log(`检测到模型调度配置变更，已热加载：${filePath}`);
      }
      cachedFilePath = filePath;
      cachedMtimeMs = mtimeMs;
      cachedFilePolicy = next;
      return cachedFilePolicy;
    } catch {
      return cachedFilePolicy;
    }
  }

  function persist() {
    if (options.disablePersist) return;
    try {
      privateDir(paths().state);
      writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
    } catch {}
  }

  function getPolicy() {
    const cfg = getConfig() || {};
    const filePath = resolvePolicyPath(cfg);
    const filePolicy = watchPolicyFile ? readPolicyFileCached(filePath) : loadModelPolicyFile(filePath);
    const overridePolicy = 'inlineModelPolicy' in cfg ? cfg.inlineModelPolicy : cfg.modelPolicy;
    return mergeModelPolicy(filePolicy, overridePolicy);
  }

  function ensureWindowState(poolId, winKey, winCfg, now) {
    state.pools[poolId] = state.pools[poolId] || {};
    let ws = state.pools[poolId][winKey];
    const isCalendarDay = winCfg.mode === 'calendar_day';

    if (!ws) {
      if (isCalendarDay) {
        const { windowStart, resetAt } = localDayBounds(now);
        ws = { windowStart, resetAt, used: 0, count: 0, exhaustedUntil: 0, lastUsedAt: 0 };
      } else {
        ws = { windowStart: 0, resetAt: 0, used: 0, count: 0, exhaustedUntil: 0, lastUsedAt: 0 };
      }
      state.pools[poolId][winKey] = ws;
    }

    if (ws.resetAt > 0 && now >= ws.resetAt) {
      if (isCalendarDay) {
        const { windowStart, resetAt } = localDayBounds(now);
        ws.windowStart = windowStart;
        ws.resetAt = resetAt;
      } else {
        ws.windowStart = 0;
        ws.resetAt = 0;
      }
      ws.used = 0;
      ws.count = 0;
      ws.exhaustedUntil = 0;
    }

    if (ws.exhaustedUntil > 0 && now >= ws.exhaustedUntil) {
      ws.exhaustedUntil = 0;
    }

    return ws;
  }

  function evaluateWindow(poolId, winKey, winCfg, pacing, now) {
    const ws = ensureWindowState(poolId, winKey, winCfg, now);
    const budget = Math.max(1, Number(winCfg.budget) || 10);
    const durationMs = Math.max(60_000, resolveWindowDurationMs(winCfg));
    const active = ws.windowStart > 0 && ws.resetAt > ws.windowStart;
    const progress = active ? clamp((now - ws.windowStart) / durationMs, 0, 1) : 0;
    const remainingMs = active ? Math.max(0, ws.resetAt - now) : 0;
    const usageRatio = ws.used / budget;
    const targetRatio = active ? targetUsageForProgress(progress, pacing) : (pacing?.baseTarget ?? 0.15);
    const delta = targetRatio - usageRatio;
    const exhausted = (ws.exhaustedUntil > now) || usageRatio >= 0.98;
    const expThreshold = Number(pacing?.expiringThreshold ?? 0.6);

    let status = 'idle';
    if (exhausted) status = 'exhausted';
    else if (usageRatio >= 0.85 || delta <= -0.18) status = 'hot';
    else if (delta < -0.05) status = 'warm';
    else if (active && progress >= expThreshold && delta >= 0.12) status = 'expiring_surplus';
    else status = active ? 'healthy' : 'idle';

    return {
      key: winKey,
      durationMs,
      budget,
      used: Number(ws.used.toFixed(2)),
      count: ws.count || 0,
      active,
      windowStart: ws.windowStart,
      resetAt: ws.resetAt,
      remainingMs,
      progress: Number(progress.toFixed(3)),
      usageRatio: Number(usageRatio.toFixed(3)),
      targetRatio: Number(targetRatio.toFixed(3)),
      delta: Number(delta.toFixed(3)),
      exhausted,
      exhaustedUntil: ws.exhaustedUntil || 0,
      status,
    };
  }

  function evaluatePoolPacing(poolId, now = nowFn()) {
    const policy = getPolicy();
    const poolCfg = policy.pools[poolId];
    if (!poolCfg) {
      return {
        poolId,
        share: 0,
        windows: [],
        exhausted: false,
        pacingScore: 0,
        balanceBonus: 0,
        status: 'unknown',
      };
    }

    const pacing = policy.pacing;
    const winEntries = Object.entries(poolCfg.windows || {})
      .sort((a, b) => resolveWindowDurationMs(a[1]) - resolveWindowDurationMs(b[1]));
    const windows = winEntries.map(([k, cfg]) => evaluateWindow(poolId, k, cfg, pacing, now));

    if (!windows.length) {
      return {
        poolId,
        label: poolCfg.label || poolId,
        share: poolCfg.share || 0,
        unitName: poolCfg.unitName || 'u',
        windows: [],
        exhausted: false,
        pacingScore: 0,
        balanceBonus: 0,
        status: 'healthy',
      };
    }

    const anyExhausted = windows.some(w => w.exhausted);

    let worstPenalty = 0;
    for (const w of windows) {
      if (w.exhausted) {
        worstPenalty = Math.min(worstPenalty, -120);
        continue;
      }
      if (w.usageRatio > w.targetRatio) {
        const over = w.usageRatio - w.targetRatio;
        const earlyFactor = 1 + (1 - w.progress) * 0.8;
        const capFactor = w.usageRatio >= 0.8 ? 1.8 : 1.0;
        const penalty = -Math.min(55, over * 75 * earlyFactor * capFactor);
        if (penalty < worstPenalty) worstPenalty = penalty;
      }
    }

    const longest = windows[windows.length - 1];
    const longTermHeadroom = longest.exhausted
      ? 0
      : clamp(1 - Math.max(0, longest.usageRatio - longest.targetRatio) * 3, 0, 1);

    const expThreshold = Number(pacing?.expiringThreshold ?? 0.6);
    const expMaxBonus = Number(pacing?.expiringMaxBonus ?? 26);
    let expiringBonus = 0;
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i];
      if (!w.active || w.exhausted) continue;
      if (w.progress >= expThreshold && w.delta > 0.05) {
        const isLongest = i === windows.length - 1;
        const headroomGate = isLongest ? 1 : longTermHeadroom;
        const bonus = Math.min(expMaxBonus, w.delta * w.progress * 42) * headroomGate;
        if (bonus > expiringBonus) expiringBonus = bonus;
      }
    }

    const minRemainingRatio = Math.min(...windows.map(w => clamp(1 - w.usageRatio, 0, 1)));
    const balanceBonus = Number(((minRemainingRatio - 0.5) * 6).toFixed(2));

    const pacingScore = Number((worstPenalty + expiringBonus).toFixed(2));
    const status = anyExhausted
      ? 'exhausted'
      : worstPenalty <= -20
        ? 'hot'
        : worstPenalty < -5
          ? 'warm'
          : expiringBonus >= 6
            ? 'expiring_surplus'
            : windows.some(w => w.active)
              ? 'healthy'
              : 'idle';

    return {
      poolId,
      label: poolCfg.label || poolId,
      share: poolCfg.share || 0,
      unitName: poolCfg.unitName || 'u',
      windows,
      exhausted: anyExhausted,
      pacingScore,
      balanceBonus,
      status,
    };
  }

  function findProfile(client, model) {
    const policy = getPolicy();
    const normModel = model === 'default' || model === '' ? null : (model ?? null);
    return policy.profiles.find(p => p.client === client && (p.model ?? null) === normModel)
      || policy.profiles.find(p => p.client === client)
      || null;
  }

  function selectModel({
    text = '',
    project = null,
    taskType,
    complexity,
    explicitClient,
    explicitModel,
    existingWorker = null,
    newSession = false,
    now = nowFn(),
  } = {}) {
    const policy = getPolicy();
    const pacing = policy.pacing;
    const disabled = new Set(policy.disabledClients || []);
    const classified = classifyTask({ text, project, taskType, complexity });

    const reqClient = explicitClient && explicitClient !== 'auto' ? explicitClient : null;
    const reqModel = explicitModel !== undefined && explicitModel !== '' && explicitModel !== 'auto'
      ? (explicitModel === 'default' ? null : explicitModel)
      : undefined;

    if (reqClient) {
      if (disabled.has(reqClient)) {
        throw new Error(`客户端 ${reqClient} 当前已禁用/不可用，请留空使用动态调度或选择其他客户端`);
      }
      const matched = findProfile(reqClient, reqModel);
      const finalModel = reqModel !== undefined ? reqModel : (matched?.model ?? null);
      return {
        client: reqClient,
        model: finalModel,
        pool: matched?.pool || reqClient,
        profileId: matched?.id || `${reqClient}/${finalModel || 'default'}`,
        label: matched?.label || '',
        taskType: classified.taskType,
        complexity: classified.complexity,
        reason: 'explicit',
        score: null,
        notes: matched?.notes || '',
      };
    }

    const enabledProfiles = policy.profiles.filter(p => p.enabled !== false && !disabled.has(p.client));
    if (!enabledProfiles.length) {
      return {
        client: 'agy',
        model: null,
        pool: 'agy',
        profileId: 'agy/default',
        label: 'AGY Default',
        taskType: classified.taskType,
        complexity: classified.complexity,
        reason: 'fallback_default',
        score: 0,
      };
    }

    const poolCache = new Map();
    const getPoolEval = poolId => {
      if (!poolCache.has(poolId)) poolCache.set(poolId, evaluatePoolPacing(poolId, now));
      return poolCache.get(poolId);
    };

    const warmMinFit = Number(pacing?.warmMinFit ?? 70);
    const warmBonusVal = Number(pacing?.warmAffinityBonus ?? 28);
    const avoidPenaltyVal = Number(pacing?.avoidPenalty ?? -80);
    let priors = {};
    try { priors = getPriors() || {}; } catch {}

    const scored = enabledProfiles.map(prof => {
      const poolEval = getPoolEval(prof.pool);
      const fitScore = Number(prof.fit?.[classified.taskType] ?? prof.fit?.general ?? 50);
      const isAvoid = Array.isArray(prof.avoid) && prof.avoid.includes(classified.taskType);

      const matchesExisting = Boolean(
        !newSession &&
        existingWorker &&
        existingWorker.client === prof.client &&
        (existingWorker.model ?? null) === (prof.model ?? null)
      );
      const warmBonus = (matchesExisting && !isAvoid && fitScore >= warmMinFit && !poolEval.exhausted && poolEval.pacingScore >= -10)
        ? warmBonusVal
        : 0;

      const avoidPenalty = isAvoid ? avoidPenaltyVal : 0;
      const learnedAdj = Number(priors[`${classified.taskType}|${prof.id}`]?.adj || 0);
      const totalScore = Number((fitScore + poolEval.pacingScore + poolEval.balanceBonus + warmBonus + avoidPenalty + learnedAdj).toFixed(2));

      return {
        profile: prof,
        poolEval,
        fitScore,
        isAvoid,
        warmBonus,
        learnedAdj,
        totalScore,
      };
    });

    scored.sort((a, b) => b.totalScore - a.totalScore || (b.fitScore - a.fitScore));
    const best = scored[0];
    const reasons = [`type=${classified.taskType}`, `fit=${best.fitScore}`];
    if (best.poolEval.pacingScore > 2) reasons.push(`expiring+${best.poolEval.pacingScore}`);
    else if (best.poolEval.pacingScore < -2) reasons.push(`pace${best.poolEval.pacingScore}`);
    if (best.warmBonus > 0) reasons.push(`warm+${best.warmBonus}`);
    if (best.learnedAdj) reasons.push(`learned${best.learnedAdj > 0 ? '+' : ''}${best.learnedAdj}`);

    return {
      client: best.profile.client,
      model: best.profile.model ?? null,
      pool: best.profile.pool,
      profileId: best.profile.id,
      label: best.profile.label || '',
      taskType: classified.taskType,
      complexity: classified.complexity,
      score: best.totalScore,
      reason: reasons.join(', '),
      notes: best.profile.notes || '',
      candidates: scored.slice(0, 3).map(s => ({
        id: s.profile.id,
        score: s.totalScore,
        fit: s.fitScore,
        pacing: s.poolEval.pacingScore,
        ...(s.learnedAdj ? { learned: s.learnedAdj } : {}),
        poolStatus: s.poolEval.status,
      })),
    };
  }

  function recordUsage({ client, model, pool, complexity = 'medium', units, durationMs = 0, now = nowFn() } = {}) {
    const policy = getPolicy();
    const matched = pool ? null : findProfile(client, model);
    // Router turns often run with model=null and policies may define no profile for that client:
    // fall back to the pool named after the client (e.g. claude → "claude") so they still count.
    const poolId = pool || matched?.pool || (client && policy.pools?.[client] ? client : null);
    const poolCfg = poolId ? policy.pools[poolId] : null;
    if (!poolCfg) return null;

    let cost;
    if (typeof units === 'number' && Number.isFinite(units) && units >= 0) {
      cost = units;
    } else {
      const baseCost = Number(policy.complexityCost?.[complexity] ?? 2);
      const durFactor = durationMs > 180_000 ? clamp(1 + (durationMs - 180_000) / 600_000, 1, 1.5) : 1;
      cost = baseCost * durFactor * (Number(poolCfg.costScale) || 1);
    }

    for (const [winKey, winCfg] of Object.entries(poolCfg.windows || {})) {
      const ws = ensureWindowState(poolId, winKey, winCfg, now);
      if (ws.windowStart === 0) {
        if (winCfg.mode === 'calendar_day') {
          const { windowStart, resetAt } = localDayBounds(now);
          ws.windowStart = windowStart;
          ws.resetAt = resetAt;
        } else {
          ws.windowStart = now;
          ws.resetAt = now + resolveWindowDurationMs(winCfg);
        }
      }
      ws.used = Number((ws.used + cost).toFixed(2));
      ws.count = (ws.count || 0) + 1;
      ws.lastUsedAt = now;
    }
    persist();
    return evaluatePoolPacing(poolId, now);
  }

  function markRateLimited({ client, model, pool, cooldownMs, now = nowFn() } = {}) {
    const policy = getPolicy();
    const matched = pool ? null : findProfile(client, model);
    // 与 recordUsage 相同：无匹配 profile 时回退到与 client 同名的额度池。
    const poolId = pool || matched?.pool || (client && policy.pools?.[client] ? client : null);
    const poolCfg = poolId ? policy.pools[poolId] : null;
    if (!poolCfg) return null;

    const winEntries = Object.entries(poolCfg.windows || {})
      .sort((a, b) => resolveWindowDurationMs(a[1]) - resolveWindowDurationMs(b[1]));
    if (!winEntries.length) return null;

    const [winKey, winCfg] = winEntries[0];
    const ws = ensureWindowState(poolId, winKey, winCfg, now);
    const dur = resolveWindowDurationMs(winCfg);
    if (ws.windowStart === 0) {
      ws.windowStart = now;
      ws.resetAt = now + dur;
    }
    const until = cooldownMs
      ? now + cooldownMs
      : Math.min(ws.resetAt, now + Math.max(30 * 60_000, dur * 0.25));
    ws.exhaustedUntil = Math.max(ws.exhaustedUntil || 0, until);
    ws.used = Math.max(ws.used, Number(winCfg.budget) || 10);
    persist();
    log(`模型池 ${poolId} 触发限流/耗尽保护，冷却至 ${new Date(ws.exhaustedUntil).toLocaleTimeString('zh-CN', { hour12: false })}`);
    return evaluatePoolPacing(poolId, now);
  }

  function setPoolWindowUsage(poolId, winKey, used, { resetInMs, now = nowFn() } = {}) {
    const policy = getPolicy();
    const poolCfg = policy.pools[poolId];
    if (!poolCfg) throw new Error(`未知模型池：${poolId}`);
    const winCfg = poolCfg.windows?.[winKey];
    if (!winCfg) throw new Error(`模型池 ${poolId} 不存在窗口 ${winKey}（可选：${Object.keys(poolCfg.windows || {}).join(', ')}）`);

    const ws = ensureWindowState(poolId, winKey, winCfg, now);
    const val = Math.max(0, Number(used) || 0);
    const dur = resolveWindowDurationMs(winCfg);
    ws.used = Number(val.toFixed(2));
    if (val > 0 && ws.windowStart === 0) {
      ws.resetAt = resetInMs ? now + Number(resetInMs) : now + dur;
      ws.windowStart = ws.resetAt - dur;
    } else if (resetInMs) {
      ws.resetAt = now + Number(resetInMs);
      ws.windowStart = ws.resetAt - dur;
    }
    if (val < (Number(winCfg.budget) || 10)) {
      ws.exhaustedUntil = 0;
    }
    persist();
    return evaluatePoolPacing(poolId, now);
  }

  function resetPool(poolId, now = nowFn()) {
    const policy = getPolicy();
    const targets = poolId && poolId !== 'all' ? [poolId] : Object.keys(policy.pools);
    for (const id of targets) {
      if (!policy.pools[id]) throw new Error(`未知模型池：${id}`);
      delete state.pools[id];
      for (const [k, w] of Object.entries(policy.pools[id].windows || {})) {
        ensureWindowState(id, k, w, now);
      }
    }
    persist();
    return getQuotaSummary(now);
  }

  function getQuotaSummary(now = nowFn()) {
    const cfg = getConfig() || {};
    const policy = getPolicy();
    const pools = Object.keys(policy.pools).map(id => evaluatePoolPacing(id, now));
    return {
      updatedAt: now,
      policyPath: resolvePolicyPath(cfg),
      disabledClients: policy.disabledClients,
      pools,
    };
  }

  return {
    getPolicy,
    classifyTask,
    selectModel,
    evaluatePoolPacing,
    recordUsage,
    markRateLimited,
    setPoolWindowUsage,
    resetPool,
    getQuotaSummary,
  };
}
