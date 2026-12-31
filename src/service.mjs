#!/usr/bin/env node
// Light Space standalone persistent service:
// Owns the tmux session (`lightspace`), Router TUI window, Weixin bridge,
// multi-project Worker scheduler, and inbound/outbound message delivery.
import net from 'node:net';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  atomicWriteFileSync,
  cleanEnv,
  DEFAULT_NO_PROXY,
  ensureAgyHooksConfig,
  ensureAgyMcpConfig,
  ensureCodexHooksConfig,
  loadConfig,
  loadModelPolicyFile,
  mergeNoProxy,
  paths,
  privateDir,
  resolveModelPolicyPath,
  resolveWorkerIdleTimeoutMs,
  ROOT,
  saveProjects,
  uid,
} from './runtime.mjs';
import { rpcCall } from './client.mjs';
import { requireClientAdapter } from './clients.mjs';

export const RELOAD_EXIT_CODE = 75;
import { probeCapabilities } from './capabilities.mjs';
import { createModelScheduler } from './model-scheduler.mjs';
import { createClientUpdateManager } from './client-updates.mjs';
import { createNotesStore } from './notes.mjs';
import { createDecisionsStore, detectWorkerAsk, formatTidyReport, resolveWorkerLang } from './decisions.mjs';
import { computeRoutePriors, createEventLog } from './events.mjs';
import {
  createTmux,
  dismissAgyAgentView,
  dismissFeedbackPrompt,
  isAgyAgentView,
  isFeedbackPrompt,
  isIdleScreen,
  parseAgyStatusBar,
  visibleScreen,
} from './tmux.mjs';
import { createWeixinAdapter } from './weixin.mjs';
import { createWorkerManager } from './worker-manager.mjs';
import { createScheduleManager } from './schedules.mjs';
import { createPluginRegistry } from './plugins.mjs';
import { autoCompactPolicy, compactNotices, compactPromptIdle, contextFromScreen, createRouterContext } from './router-context.mjs';

function buildRouterSendOpts(client, prompt) {
  const len = String(prompt || '').length;
  if (client === 'codex') {
    return {
      submit: true,
      bracketedPaste: true,
      submitDelayMs: 200 + Math.min(400, Math.floor(len / 40)),
    };
  }
  if (client === 'agy') {
    return {
      submit: true,
      bracketedPaste: true,
      submitDelayMs: 60 + Math.min(440, Math.floor(len / 40)),
    };
  }
  return { submit: true };
}

function buildRouterLaunch(cfg, socketPath, stateDir) {
  const client = cfg.router?.client || 'agy';
  const model = cfg.router?.model || null;
  const extra = Array.isArray(cfg.router?.extraArgs) ? cfg.router.extraArgs : [];
  const effectiveProxy = cfg.proxy || '';
  const effectiveNoProxy = mergeNoProxy(process.env.NO_PROXY, process.env.no_proxy, cfg.noProxy, DEFAULT_NO_PROXY);
  const env = cleanEnv({
    ...(effectiveProxy ? {
      http_proxy: effectiveProxy,
      https_proxy: effectiveProxy,
      HTTP_PROXY: effectiveProxy,
      HTTPS_PROXY: effectiveProxy,
      no_proxy: effectiveNoProxy,
      NO_PROXY: effectiveNoProxy,
    } : {}),
    LIGHTSPACE_ROLE: 'router',
    LIGHTSPACE_SOCKET: socketPath,
    LIGHTSPACE_STATE: stateDir,
  });

  const adapter = requireClientAdapter(client, 'router');
  const { cmd } = adapter.routerLaunch({ cfg, model, extraArgs: extra, socketPath, stateDir, env });
  return { client, cmd, env };
}

export function parseNewCommand(text) {
  const clean = String(text ?? '')
    .trim()
    .replace(/^\[微信消息\]\s*/, '')
    .trim();
  const match = clean.match(/^\/new(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  return { rest: (match[1] || '').trim() };
}

export function parseWeixinCommand(text) {
  const clean = String(text ?? '').trim();
  if (clean === '压缩' || /^\/compact$/i.test(clean)) return { name: 'compact' };
  if (clean === '新对话') return { name: 'new', rest: '' };
  if (/^\/help$/i.test(clean)) return { name: 'help' };
  const newCmd = parseNewCommand(clean);
  return newCmd ? { name: 'new', ...newCmd } : null;
}

const WEIXIN_HELP_LINES = [
  'Light Space 微信命令',
  '/compact、压缩：压缩当前对话上下文，不重开会话。',
  '/new [消息]、新对话：重开 Router 对话，清除未投递的用户消息；/new 可附带新对话的第一条消息。',
  '/note <内容>：笔记模式（也可用 /笔记 或 #笔记）；不带内容则查看笔记。',
  '/help：查看此菜单。',
];

export function buildWeixinHelp(pluginLines = []) {
  const lines = [...WEIXIN_HELP_LINES];
  const extra = (pluginLines || []).filter(Boolean);
  if (extra.length) {
    lines.push('插件指令（由插件直接处理，不进 Router）：', ...extra.map(line => `- ${line}`));
  }
  return lines.join('\n');
}

export function parseNoteCommand(text) {
  const clean = String(text ?? '')
    .trim()
    .replace(/^\[微信消息\]\s*/, '')
    .trim();
  const match = clean.match(/^(?:\/note|\/笔记|#笔记)(?:[:：\s]+([\s\S]*))?$/i);
  if (!match) return null;
  return { content: (match[1] || '').trim() };
}

const SILENT_ROUTER_REPLY_RE = /^(?:`?\[(?:NO_REPLY|SILENT)\]`?|NO_REPLY)(?:$|[\s:：\-—.,。])/i;
const SILENT_ROUTER_PREFIX_RE = /^(?:`?\[(?:NO_REPLY|SILENT)\]`?|NO_REPLY)(?:$|[\s:：\-—.,。]+)/i;

export function isSilentRouterReply(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return true;
  return SILENT_ROUTER_REPLY_RE.test(trimmed);
}

export function stripSilentRouterPrefix(text) {
  return String(text ?? '').trim().replace(SILENT_ROUTER_PREFIX_RE, '').trim();
}

export function formatDispatchSummary(dispatches = [], replyText = '') {
  if (!Array.isArray(dispatches) || !dispatches.length) return '';
  const body = String(replyText || '');
  const missing = [];
  const seen = new Set();
  for (const d of dispatches) {
    if (!d?.project) continue;
    const profileId = d.profileId || `${d.client || 'agy'}/${d.model || 'default'}`;
    const key = `${d.project}→${profileId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (body.includes(profileId) || (d.model && body.includes(d.model))) continue;
    missing.push(`${d.project} → ${profileId}`);
  }
  if (!missing.length) return '';
  return `派发模型：${missing.join(' | ')}`;
}

const AGY_USAGE_CACHE_MAX_AGE_MS = 30 * 60_000;

// statusline.py caches the Gemini 5h / 7d quota windows on every statusline
// refresh. The Router pane can be narrower than the status line, so the cached
// percentages are the only way to recover the clipped right-hand buckets.
export function loadAgyQuotaCache(filePath = join(homedir(), '.gemini/antigravity-cli/usage-cache.json'), now = Date.now()) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const ts = Number(parsed?.ts) * 1000;
    if (!Number.isFinite(ts) || ts > now + 60_000 || now - ts > AGY_USAGE_CACHE_MAX_AGE_MS) return null;
    const read = key => {
      const bucket = parsed?.gemini?.[key];
      const pct = Number(bucket?.pct);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
      const resetAt = bucket?.reset_at == null ? null : Number(bucket.reset_at);
      return { pct: Math.round(pct), resetAt: Number.isFinite(resetAt) ? resetAt : null };
    };
    const fiveHour = read('five_hour');
    const sevenDay = read('seven_day');
    return fiveHour || sevenDay ? { fiveHour, sevenDay } : null;
  } catch {
    return null;
  }
}

function quotaDuration(resetAt, now) {
  if (!Number.isFinite(resetAt)) return '';
  const secs = Math.max(0, Math.round(resetAt - now / 1000));
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return mins > 0 ? `${hours}h${String(mins).padStart(2, '0')}m` : `${hours}h`;
  return `${mins}m`;
}

function mergeQuotaBuckets(statusBar, quotaCache, now) {
  const bars = Array.isArray(statusBar?.geminiQuotas) ? statusBar.geminiQuotas.map(b => String(b).trim()) : [];
  const cached = [quotaCache?.fiveHour, quotaCache?.sevenDay]
    .map(b => b ? { duration: quotaDuration(b.resetAt, now), pct: `${b.pct}%` } : null);
  return Array.from({ length: Math.max(bars.length, 2) }, (_, i) => {
    const bar = bars[i] || '';
    if (/\d+(?:\.\d+)?%/.test(bar)) return bar;
    // A clipped bucket has no percentage: restore it from the cache (or drop
    // the bare countdown so the footer never shows a %-less quota window).
    const cache = cached[i];
    if (!cache) return '';
    return /\d+[dhm]/.test(bar) ? `${bar} ${cache.pct}` : `${cache.duration} ${cache.pct}`.trim();
  }).filter(Boolean);
}

export function formatWeixinStatusFooter({ contextTokens = null, statusBar = null, warnThreshold = 200_000, quotaCache = null, now = Date.now() } = {}) {
  const parts = [];
  const hasTokens = typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens >= 0;
  if (hasTokens) {
    const kStr = contextTokens >= 1000
      ? `${Math.round(contextTokens / 1000)}k`
      : `${(contextTokens / 1000).toFixed(1)}k`;
    parts.push(`上下文${kStr}`);
  } else if (typeof statusBar?.ctxPct === 'number' && Number.isFinite(statusBar.ctxPct)) {
    parts.push(`上下文${Math.round(statusBar.ctxPct)}%`);
  }
  if (statusBar?.tokenSpeed) parts.push(statusBar.tokenSpeed);
  parts.push(...mergeQuotaBuckets(statusBar, quotaCache, now));
  if (!parts.length) return '';
  const line = parts.join(' | ');
  if (hasTokens && contextTokens > warnThreshold) {
    return `${line}\n提示：上下文已超200K，可发 /compact 压缩，或发 /new 重开对话`;
  }
  return line;
}

function workerTag(it) {
  const followup = it.followup ? ` 后续${it.taskId ? ` ${it.taskId}` : ''}` : '';
  return `Worker:${it.project}${followup}${it.status === 'failed' ? ' 失败' : ''}${it.ask ? ' 提问' : ''}`;
}

function formatInboxBatch(items) {
  if (items.length === 1) {
    const it = items[0];
    const modeTag = it.noteMode ? '[笔记模式] ' : '';
    if (it.source === 'weixin') return `[微信消息] ${modeTag}${it.text}`;
    if (it.source === 'worker') return `[${workerTag(it)}] ${it.text}`;
    if (it.source === 'system') return `[系统通知] ${it.text}`;
    return `${modeTag}${it.text}`;
  }
  return items.map((it, idx) => {
    const tag = it.source === 'weixin'
      ? (it.noteMode ? '微信消息·笔记模式' : '微信消息')
      : it.source === 'worker'
        ? workerTag(it)
        : it.source === 'system'
          ? '系统通知'
          : (it.noteMode ? '笔记模式' : '消息');
    return `${idx + 1}. [${tag}] ${it.text}`;
  }).join('\n');
}

export async function startLightspaceService(options = {}) {
  const p = paths();
  privateDir(p.state);
  privateDir(p.run);
  const socketPath = options.socketPath || p.socket;
  const agyQuotaCachePath = options.agyQuotaCachePath ?? join(homedir(), '.gemini/antigravity-cli/usage-cache.json');
  if (existsSync(socketPath)) { try { unlinkSync(socketPath); } catch {} }

  const log = options.log || (msg => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    process.stderr.write(line + '\n');
  });

  let config = options.config ? { ...loadConfig(), ...options.config } : loadConfig();
  const tmux = options.tmux || createTmux();

  // 可插拔入站插件链：加载失败只记日志，绝不影响主服务与 Router。
  let workerManager = null;
  // 插件受控派发 Worker：复用 worker_send 的任务记录与调度，只放行白名单参数；
  // 插件派发不经过 Router 回合，因此不计入 Router 回复里的「派发模型」摘要。
  function dispatchWorker(params = {}) {
    if (!workerManager) throw new Error('Worker 调度器尚未就绪');
    const picked = {};
    for (const key of ['project', 'text', 'client', 'model', 'taskType', 'complexity', 'newSession']) {
      if (params[key] !== undefined) picked[key] = params[key];
    }
    return workerManager.send(picked);
  }
  async function loadPluginRegistry(pluginsConfig) {
    const registry = await createPluginRegistry({
      plugins: pluginsConfig,
      log,
      // 外部 pluginHelpers 可覆盖内置 helper（便于测试 mock）
      helpers: { dispatchWorker, ...options.pluginHelpers },
    });
    for (const err of registry.errors || []) log(`插件 ${err.id} 未启用：${err.message}`);
    if (registry.plugins.length) {
      log(`已启用入站插件：${registry.plugins.map(pl => pl.id).join('、')}`);
    }
    return registry;
  }
  let pluginRegistry = options.pluginRegistry || await loadPluginRegistry(options.plugins ?? config.plugins);

  if (options.configureAgy !== false && (config.router?.client || 'agy') === 'agy') {
    ensureAgyMcpConfig();
    ensureAgyHooksConfig();
  }
  const configureCodex = options.configureCodex ?? options.configureAgy;
  if (configureCodex !== false && (config.router?.client || 'agy') === 'codex') {
    ensureCodexHooksConfig();
  }

  // Durable inbound queue (Weixin messages, Worker reports, CLI sends)
  let inbox = [];
  if (existsSync(p.inbox)) {
    try {
      const saved = JSON.parse(readFileSync(p.inbox, 'utf8'));
      if (Array.isArray(saved)) inbox = saved;
    } catch {}
  }
  function persistInbox() {
    try { atomicWriteFileSync(p.inbox, JSON.stringify(inbox, null, 2), { mode: 0o600 }); } catch {}
  }

  let configMtimeMs = 0;
  let policyFilePath = null;
  let policyMtimeMs = -1;
  try {
    if (existsSync(p.config)) configMtimeMs = statSync(p.config).mtimeMs;
  } catch {}
  try {
    policyFilePath = resolveModelPolicyPath(config);
    if (policyFilePath && existsSync(policyFilePath)) policyMtimeMs = statSync(policyFilePath).mtimeMs;
  } catch {}

  async function reloadConfig({ silent = false } = {}) {
    if (options.config) return { reloaded: false, reason: 'inline_config' };
    try {
      const next = loadConfig();
      config = {
        ...config,
        maxWorkers: next.maxWorkers,
        workerIdleTimeoutMs: next.workerIdleTimeoutMs,
        proxy: next.proxy,
        noProxy: next.noProxy,
        workerDefaults: next.workerDefaults,
        workerLanguage: next.workerLanguage,
        clientUpdates: next.clientUpdates,
        models: next.models,
        modelPolicyFile: next.modelPolicyFile,
        inlineModelPolicy: next.inlineModelPolicy,
        modelPolicy: next.modelPolicy,
        projects: next.projects,
        plugins: next.plugins,
        router: { ...config.router, ...(next.router || {}) },
        panel: { ...config.panel, ...(next.panel || {}) },
      };
      cachedCapabilities = null;
      workerManager?.syncIdleTimer?.();
      if (!options.pluginRegistry) pluginRegistry = await loadPluginRegistry(config.plugins);
      if (existsSync(p.config)) configMtimeMs = statSync(p.config).mtimeMs;
      try {
        policyFilePath = resolveModelPolicyPath(config);
        policyMtimeMs = (policyFilePath && existsSync(policyFilePath)) ? statSync(policyFilePath).mtimeMs : -1;
      } catch {}
      if (!silent) log(`已热加载配置：${p.config}`);
      return {
        reloaded: true,
        projectsCount: (config.projects || []).length,
        maxWorkers: config.maxWorkers,
        workerIdleTimeoutMs: resolveWorkerIdleTimeoutMs(config.workerIdleTimeoutMs),
        plugins: pluginRegistry.plugins.map(pl => pl.id),
      };
    } catch (err) {
      if (!silent) log(`热加载配置失败：${err.message}`);
      return { reloaded: false, error: err.message };
    }
  }

  function checkConfigHotReload() {
    if (options.config) return;
    if (existsSync(p.config)) {
      try {
        const mtime = statSync(p.config).mtimeMs;
        if (mtime && mtime !== configMtimeMs) {
          void reloadConfig().catch(err => log(`热加载配置失败：${err.message}`));
          return;
        }
      } catch {}
    }
    try {
      const nextPolicyPath = resolveModelPolicyPath(config);
      const nextPolicyMtime = (nextPolicyPath && existsSync(nextPolicyPath))
        ? statSync(nextPolicyPath).mtimeMs
        : -1;
      if (nextPolicyPath !== policyFilePath || nextPolicyMtime !== policyMtimeMs) {
        const prevPath = policyFilePath;
        const prevMtime = policyMtimeMs;
        policyFilePath = nextPolicyPath;
        policyMtimeMs = nextPolicyMtime;
        const filePolicy = loadModelPolicyFile(nextPolicyPath);
        config.modelPolicy = { ...filePolicy, ...(config.inlineModelPolicy || {}) };
        cachedCapabilities = null;
        if (prevMtime !== -1 || prevPath !== nextPolicyPath) {
          log(`检测到模型调度配置变更，已热加载：${nextPolicyPath}`);
        }
      }
    } catch {}
  }

  const startedAt = Date.now();
  let cachedCapabilities = null;

  async function getCapabilities({ refresh = false } = {}) {
    if (cachedCapabilities && !refresh) return cachedCapabilities;
    const probeFn = options.probeCapabilities || probeCapabilities;
    cachedCapabilities = await probeFn(config);
    return cachedCapabilities;
  }

  const panel = {
    enabled: config.panel?.enabled !== false,
    windowName: config.panel?.windowName || 'panel',
    windowId: null,
    target: null,
    starting: null,
  };

  const router = {
    client: config.router?.client || 'agy',
    model: config.router?.model || null,
    windowName: config.router?.windowName || 'router',
    windowId: null,
    target: null,
    ready: false,
    busy: false,
    busySince: 0,
    currentTurn: null,
    lastOverviewHash: '',
    turnDispatches: [],
    starting: null,
  };

  const routerContext = createRouterContext({ getConfig: () => config.router || {}, log, now: options.routerClock });
  const routerNow = options.routerClock || Date.now;
  let closed = false;
  let flushing = false;
  let flushTimer = null;
  let lastContextPoll = -Infinity;
  let idleAt = null;
  let compactIdleAt = null;
  const idleConfirmMs = 300;
  let restartPending = 0;
  let routerReplyPending = 0;
  let pendingCompact = null;
  const routerFeedbackState = { attempts: 0, lastSentAt: 0 };
  const routerAgentViewState = { attempts: 0, lastSentAt: 0 };

  function enqueue(item) {
    inbox.push({ id: uid().slice(0, 8), ts: Date.now(), ...item });
    persistInbox();
    void flushInbox();
  }

  const notesStore = options.notesStore || createNotesStore({ filePath: p.notes });

  function enqueueUserText({ source, userId, text }) {
    const noteCmd = parseNoteCommand(text);
    if (noteCmd) {
      const body = noteCmd.content || '列出最近记录的笔记';
      enqueue({ source, ...(userId ? { userId } : {}), text: body, noteMode: true });
      return { noteMode: true };
    }
    enqueue({ source, ...(userId ? { userId } : {}), text });
    return { noteMode: false };
  }

  const weixin = await createWeixinAdapter({
    bridgeSrc: config.weixin?.bridgeSrc,
    stateDir: config.weixin?.stateDir || undefined,
    fallbackStateDir: p.weixinState,
    replyTargetFile: p.weixinReplyTarget,
    accountId: config.weixin?.accountId || undefined,
    instanceName: config.instanceName || p.instance || null,
    weixinModules: options.weixinModules,
    sendRetryDelaysMs: options.weixinSendRetryDelaysMs,
    log,
    onMessage: msg => {
      log(`收到微信消息 (${msg.userId}): ${msg.text.slice(0, 80)}`);
      void handleWeixinText(msg).catch(err => log(`微信消息处理失败：${err.message}`));
    },
    onSystemEvent: text => {
      enqueue({ source: 'system', text });
    },
  });

  const decisionsStore = options.decisionsStore || createDecisionsStore({ filePath: p.decisions });
  const eventLog = options.eventLog || createEventLog({ filePath: p.events });
  // 路由先验按事件条数缓存，流水有新增才重算
  let priorsCache = { len: -1, priors: {} };
  function getRoutePriors() {
    const all = eventLog.all();
    if (priorsCache.len !== all.length) priorsCache = { len: all.length, priors: computeRoutePriors(all, { now: Date.now() }) };
    return priorsCache.priors;
  }

  const modelScheduler = options.modelScheduler || createModelScheduler({
    getConfig: () => config,
    log,
    getPriors: getRoutePriors,
  });

  const clientUpdates = options.clientUpdates || createClientUpdateManager({
    getConfig: () => config,
    log,
  });

  workerManager = createWorkerManager({
    tmux,
    getConfig: () => config,
    scheduler: modelScheduler,
    clientUpdates,
    eventLog,
    configureCodex,
    getDecisionsPrompt: (project, taskContext) => decisionsStore.selectForTask(
      taskContext || { project },
      { excludeKeys: taskContext?.excludeKeys, lang: resolveWorkerLang(taskContext?.client, config.workerLanguage) },
    ),
    socketPath,
    log,
    isProtectedWindow: id => Boolean(id && (id === router.windowId || id === panel.windowId)),
    onRuntimeChange: () => persistRuntime(),
    startupTimeoutMs: options.workerStartupTimeoutMs,
    pollMs: options.pollMs,
    fallbackReadyMs: options.fallbackReadyMs,
    watchIntervalMs: options.watchIntervalMs,
    idleCheckIntervalMs: options.idleCheckIntervalMs,
    nativeHookGraceMs: options.nativeHookGraceMs,
    fallbackGraceMs: options.fallbackGraceMs,
    noBusyMinMs: options.noBusyMinMs,
    submitConfirmMs: options.submitConfirmMs,
    maxSubmitRetries: options.maxSubmitRetries,
    disableTmuxFallback: options.disableTmuxFallback,
    onWorkerReply: ({ type, project, status, text, task, taskId }) => {
      // Worker 在等决定时打上「提问」标记，交给 Router 先按已拍板决定自行判断
      const ask = status !== 'failed' && detectWorkerAsk(text);
      if (ask && task) {
        task.asked = true;
        try { eventLog.append('task.asked', { taskId: task.id, project, question: String(text).slice(-200) }); } catch {}
      }
      enqueue({
        source: 'worker',
        taskId: task?.id || taskId,
        project,
        status,
        text,
        ...(type === 'worker.followup' ? { followup: true } : {}),
        ...(ask ? { ask: true } : {}),
      });
    },
  });

  function runDecisionsTidy({ dryRun = false, notifyRouter = true, staleTempDays = 14, trigger = 'schedule', scheduleId, scheduleName } = {}) {
    const report = decisionsStore.tidy({ dryRun, trigger, staleTempDays });
    const summary = `整理完成（${dryRun ? '预演' : '已生效'}）：活跃 ${report.beforeCount}→${report.afterCount}，变更 ${report.changes.length} 项，待复核 ${report.findings.length} 项`;
    log(`已拍板决定整理 [${trigger}${scheduleId ? `:${scheduleId}` : ''}]：${summary}`);
    if (!dryRun) {
      try {
        eventLog.append('decisions.tidied', {
          trigger,
          ...(scheduleId ? { scheduleId } : {}),
          beforeCount: report.beforeCount,
          afterCount: report.afterCount,
          changesCount: report.changes.length,
          findingsCount: report.findings.length,
        });
      } catch {}
    }
    let notifiedRouter = false;
    if (notifyRouter && !dryRun && report.findings.length > 0) {
      const findingLines = report.findings.slice(0, 12).map(f => `- [${f.type}] (${(f.ids || []).join(', ')}) ${f.message}`);
      const extra = report.findings.length > 12 ? `\n- ... 其余 ${report.findings.length - 12} 项可用 space_decision(action=tidy, dryRun=true) 查看` : '';
      const label = scheduleName ? `[定时任务:${scheduleName}] ` : '';
      const prompt = [
        `${label}每日「已拍板决定」巡检发现 ${report.findings.length} 项待整理/复核建议（${summary}）：`,
        ...findingLines,
        extra,
        '请按以下安全边界处理：',
        '1. 对明显重复/同主题可合并或旧名称残留的条目，可用 space_decision（action=update 或 add+supersedes）合并精炼，务必保留原始语义与用户原话、标好 appliesTo（router/worker/both）与简短 summary，worker/both 条目同时给英文 summaryEn；',
        '2. 严禁静默删除关键长期规则或你不确定的临时暂停规则；若存在需要用户拍板确认的冲突/过期暂停，整理完后简短汇总提醒用户；',
        '3. 若只是完成常规整理、无须打扰用户，请以 [NO_REPLY] 开头静默回复。',
      ].filter(Boolean).join('\n');
      enqueue({ source: 'system', text: prompt });
      notifiedRouter = true;
    }
    return { ok: true, report, summary, notifiedRouter, formatted: formatTidyReport(report) };
  }

  const scheduleManager = options.scheduleManager || createScheduleManager({
    filePath: p.schedules,
    seedPresets: options.seedPresetSchedules !== false,
    tickMs: options.scheduleTickMs,
    fetch: options.scheduleFetch,
    log,
    sendWeixinFile: filePath => weixin.sendFile(filePath),
    sendWeixinText: text => weixin.sendText(text),
    enqueueRouter: item => enqueue({ source: 'system', text: item.text }),
    dispatchWorker: params => workerManager.send(params),
    runDecisionsTidy: opts => runDecisionsTidy({ ...opts, trigger: 'schedule' }),
  });

  function persistRuntime() {
    try {
      privateDir(p.state);
      const snapshot = {
        version: 1,
        savedAt: Date.now(),
        tmuxSession: config.tmuxSession,
        panel: {
          windowName: panel.windowName,
          windowId: panel.windowId,
          target: panel.target,
        },
        router: {
          client: router.client,
          model: router.model,
          windowName: router.windowName,
          windowId: router.windowId,
          target: router.target,
          busy: router.busy,
          busySince: router.busySince,
          currentTurn: router.currentTurn,
          lastOverviewHash: router.lastOverviewHash,
          contextState: routerContext.snapshot(),
          pendingCompact,
          paneId: router.paneId,
        },
        workers: workerManager.exportRuntime(),
      };
      atomicWriteFileSync(p.runtime, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    } catch {}
  }

  async function adoptExistingRuntime() {
    let saved = null;
    if (existsSync(p.runtime)) {
      try { saved = JSON.parse(readFileSync(p.runtime, 'utf8')); } catch {}
    }
    let liveWindows = [];
    try {
      liveWindows = (await tmux.listWindows(config.tmuxSession)).filter(w => w && !w.dead);
    } catch {
      liveWindows = [];
    }
    if (!liveWindows.length) return { panel: false, router: false, workers: [] };

    const byId = new Map(liveWindows.map(w => [w.windowId, w]));
    const byName = new Map(liveWindows.map(w => [w.name, w]));
    const matchWindow = (savedWin, expectedName) => {
      if (savedWin?.windowId) {
        const w = byId.get(savedWin.windowId);
        if (w && w.name === expectedName) return w;
      }
      return byName.get(expectedName) || null;
    };

    let adoptedPanel = false;
    if (panel.enabled) {
      const pw = matchWindow(saved?.panel, panel.windowName);
      if (pw) {
        panel.windowId = pw.windowId;
        panel.target = pw.windowId || `${config.tmuxSession}:${panel.windowName}`;
        adoptedPanel = true;
        log(`已认领 Panel 窗口 ${config.tmuxSession}:${panel.windowName} (${panel.windowId})`);
      }
    }

    let adoptedRouter = false;
    const rw = matchWindow(saved?.router, router.windowName);
    const sameRouterSpec = !saved?.router || (
      (!saved.router.client || saved.router.client === router.client) &&
      ((saved.router.model ?? null) === (router.model ?? null))
    );
    if (rw && sameRouterSpec) {
      router.windowId = rw.windowId;
      router.target = rw.windowId || `${config.tmuxSession}:${router.windowName}`;
      router.ready = true;
      router.paneId = rw.paneId;
      if (rw.windowId === saved?.router?.windowId && rw.paneId && rw.paneId === saved.router.paneId) {
        routerContext.restore(saved.router.contextState);
        pendingCompact = saved.router.pendingCompact || null;
      }
      router.lastOverviewHash = saved?.router?.lastOverviewHash || '';
      const screen = await tmux.capturePane(router.target, 30).catch(() => '');
      if (saved?.router?.busy && !isIdleScreen(screen, router.client)) {
        router.busy = true;
        router.busySince = Number(saved.router.busySince) || Date.now();
        router.currentTurn = saved.router.currentTurn || null;
      } else {
        router.busy = false;
        router.busySince = 0;
        router.currentTurn = null;
      }
      adoptedRouter = true;
      log(`已认领 Router (${router.client}) 窗口 ${config.tmuxSession}:${router.windowName} (${router.windowId})`);
    }

    const adoptedWorkers = workerManager.adoptRuntime(saved?.workers || [], liveWindows);
    if (adoptedPanel || adoptedRouter || adoptedWorkers.length) {
      persistRuntime();
    }
    return { panel: adoptedPanel, router: adoptedRouter, workers: adoptedWorkers };
  }

  async function ensurePanelStarted({ forceRestart = false, select = false } = {}) {
    if (closed || !panel.enabled) return false;
    if (panel.starting) return panel.starting;
    if (!forceRestart && panel.target && !(await tmux.paneDead(panel.target))) {
      return true;
    }
    const prevWindowId = panel.windowId;
    panel.starting = (async () => {
      try {
        const env = cleanEnv({
          LIGHTSPACE_SOCKET: socketPath,
          LIGHTSPACE_STATE: p.state,
          LIGHTSPACE_CONFIG: p.config,
          ...(p.instance ? { LIGHTSPACE_INSTANCE: p.instance } : {}),
          ...(p.home ? { LIGHTSPACE_HOME: p.home } : {}),
        });
        const cmd = [process.execPath, join(ROOT, 'src', 'panel.mjs')];
        const win = await tmux.createWindow(
          config.tmuxSession,
          panel.windowName,
          config.workspace,
          cmd,
          env,
        );
        let shouldSelect = Boolean(select);
        if (!shouldSelect && prevWindowId && prevWindowId !== win.windowId && typeof tmux.run === 'function') {
          const cur = await tmux.run('display-message', '-p', '-t', config.tmuxSession, '#{window_id}').catch(() => null);
          if (cur?.stdout?.trim() === prevWindowId) shouldSelect = true;
        }
        if (shouldSelect) {
          await tmux.selectWindow(win.target).catch(() => {});
        }
        if (prevWindowId && prevWindowId !== win.windowId) {
          await tmux.killWindow(prevWindowId).catch(() => {});
        }
        panel.windowId = win.windowId;
        panel.target = win.target;
        persistRuntime();
        log(`Panel 面板已在 tmux ${config.tmuxSession}:${panel.windowName} 启动`);
        return true;
      } catch (err) {
        log(`启动 Panel 失败：${err.message}`);
        return false;
      } finally {
        panel.starting = null;
      }
    })();
    return panel.starting;
  }

  async function ensureRouterStarted({ forceRestart = false } = {}) {
    if (closed) return false;
    if (router.starting) return router.starting;
    if (!forceRestart && router.target && !(await tmux.paneDead(router.target))) {
      router.ready = true;
      return true;
    }
    const prevWindowId = router.windowId;
    router.starting = (async () => {
      try {
        router.ready = false;
        router.busy = false;
        router.busySince = 0;
        router.currentTurn = null;
        router.lastOverviewHash = '';
        router.turnDispatches = [];
        const { client, cmd, env } = buildRouterLaunch(config, socketPath, p.state);
        const win = await tmux.createWindow(
          config.tmuxSession,
          router.windowName,
          config.workspace,
          cmd,
          env,
        );
        if (prevWindowId && prevWindowId !== win.windowId) {
          await tmux.killWindow(prevWindowId).catch(() => {});
        }
        router.client = client;
        router.model = config.router?.model || null;
        router.windowId = win.windowId;
        router.target = win.target;
        router.paneId = win.paneId;
        const interrupted = pendingCompact || (routerContext.active?.manual ? routerContext.active : null);
        pendingCompact = null;
        routerContext.reset();
        if (interrupted) {
          await sendWeixinCommandReply('Router 会话已更换，未能完成压缩。', interrupted.replyTarget);
        }
        idleAt = compactIdleAt = null;
        lastContextPoll = -Infinity;
        await tmux.waitUntilReady(router.target, client, {
          timeoutMs: options.routerStartupTimeoutMs ?? 60000,
          pollMs: options.pollMs ?? 400,
          fallbackReadyMs: options.fallbackReadyMs ?? 12000,
        });
        router.ready = true;
        persistRuntime();
        log(`Router (${client}) 已在 tmux ${config.tmuxSession}:${router.windowName} 就绪`);
        return true;
      } catch (err) {
        log(`启动 Router 失败：${err.message}`);
        router.ready = false;
        return false;
      } finally {
        router.starting = null;
      }
    })();
    return router.starting;
  }

  async function restartRouter() {
    // An explicit /new may replace the session, but not mid-submission or mid-compact.
    restartPending++;
    try {
      if (pendingCompact) {
        const { replyTarget } = pendingCompact;
        pendingCompact = null;
        idleAt = null;
        persistRuntime();
        await sendWeixinCommandReply('Router 即将重开，已取消尚未执行的压缩。', replyTarget);
      }
      while (!closed && (flushing || routerContext.active)) await new Promise(resolve => setTimeout(resolve, 80));
      if (router.starting) await router.starting.catch(() => {});
      return await ensureRouterStarted({ forceRestart: true });
    } finally {
      restartPending--;
    }
  }

  async function handleNewConversation({ source = 'weixin', userId, rest = '' } = {}) {
    log(`收到 ${source === 'weixin' ? '微信' : source} /new 指令，正在开启 Router 新对话`);
    // /new is a hard conversation boundary: discard unsubmitted user prompts, keep worker/system notifications
    inbox = inbox.filter(item => item.source !== 'weixin' && item.source !== 'cli');
    persistInbox();
    if (source === 'weixin') weixin.setTyping(true);
    const ok = await restartRouter();
    if (!ok) {
      if (source === 'weixin') {
        weixin.setTyping(false);
        await weixin.sendText('开启新对话失败，请稍后重试。').catch(() => {});
      }
      return { restarted: false, queuedRest: false };
    }
    if (rest) {
      enqueue({ source, ...(userId ? { userId } : {}), text: rest });
      return { restarted: true, queuedRest: true };
    }
    if (source === 'weixin') {
      weixin.setTyping(false);
      await weixin.sendText('已开启新对话。').catch(err => {
        log(`发送新对话确认失败：${err.message}`);
      });
    }
    if (inbox.length) void flushInbox();
    return { restarted: true, queuedRest: false };
  }

  async function sendWeixinCommandReply(text, replyTarget) {
    try {
      const result = await weixin.sendText(text, { replyTarget });
      if (!result.sent) log(`微信命令回复未送达：${result.reason}`);
    } catch (err) {
      log(`微信命令回复失败：${err.message}`);
    }
  }

  async function handleWeixinText({ text, userId, contextToken }) {
    const command = parseWeixinCommand(text);
    const replyTarget = userId ? { userId, contextToken } : undefined;
    if (command?.name === 'help') {
      await sendWeixinCommandReply(buildWeixinHelp(pluginRegistry.helpLines()), replyTarget);
      return { command: 'help' };
    }
    if (command?.name === 'new') {
      const res = await handleNewConversation({ source: 'weixin', userId, rest: command.rest });
      return { newSession: true, ...res };
    }
    if (command?.name === 'compact') {
      const policy = autoCompactPolicy(config.router, router.client);
      let status, message;
      if (!policy.supported) {
        status = 'unsupported';
        message = `当前 Router（${router.client}）不支持通过微信压缩上下文。`;
      } else if (closed || !router.ready || router.starting || restartPending) {
        status = 'unavailable';
        message = 'Router 暂未就绪，请稍后重试 /compact。';
      } else if (routerContext.active) {
        status = 'running';
        message = 'Router 已有压缩请求在执行，请等待完成，无需重复发送。';
      } else if (pendingCompact) {
        status = 'pending';
        message = '已有压缩请求在等待 Router 空闲，无需重复发送。';
      } else {
        status = 'queued';
        message = '已收到压缩请求；Router 空闲且输入框为空时会压缩当前对话。';
        pendingCompact = { replyTarget, deadline: routerNow() + policy.timeoutMs };
        persistRuntime();
        void flushInbox();
      }
      await sendWeixinCommandReply(message, replyTarget);
      return { command: 'compact', status };
    }
    // 可插拔插件链：位于内建指令之后、投递 Router 之前；命中即直接回复，不写入 Router 队列。
    const pluginResult = await pluginRegistry.dispatch({ text, source: 'weixin', userId, contextToken });
    if (pluginResult.handled) {
      if (pluginResult.reply) await sendWeixinCommandReply(pluginResult.reply, replyTarget);
      try {
        eventLog.append('plugin.handled', {
          plugin: pluginResult.plugin,
          source: 'weixin',
          userId: userId || null,
          ok: pluginResult.error ? false : (pluginResult.ok ?? true),
          forward: !!pluginResult.forward,
          // 插件若派发了 Worker，记下任务号便于 lightspace why <taskId> 溯源
          taskId: pluginResult.data?.taskId ?? null,
        });
      } catch {}
      if (!pluginResult.forward) return { plugin: pluginResult.plugin, handled: true, ok: pluginResult.ok };
      return enqueueUserText({ source: 'weixin', userId, text: pluginResult.text || text });
    }
    return enqueueUserText({ source: 'weixin', userId, text });
  }

  async function flushInbox({ monitor = false } = {}) {
    if (closed || flushing || router.starting || (!router.target && !inbox.length)) return;
    if (monitor && !inbox.length && !pendingCompact && !routerContext.active && routerNow() - lastContextPoll < 2400) return;
    flushing = true;
    try {
      if (pendingCompact && routerNow() >= pendingCompact.deadline) {
        const { replyTarget } = pendingCompact;
        pendingCompact = null;
        idleAt = null;
        persistRuntime();
        await sendWeixinCommandReply('等待 Router 空闲超时，未提交 /compact。请在 Router 空闲且输入框为空时重试。', replyTarget);
        return;
      }
      if ((!monitor && !router.ready) || inbox.length || pendingCompact || routerContext.active) {
        const wakingForWeixin = inbox.some(i => i.source === 'weixin');
        if (wakingForWeixin && (!router.ready || !router.target || await tmux.paneDead(router.target))) {
          weixin.setTyping(true);
        }
        const ok = await ensureRouterStarted();
        if (!ok || !router.target) {
          if (wakingForWeixin) weixin.setTyping(false);
          return;
        }
      }
      const target = router.target;
      const client = router.client;
      const screen = await tmux.capturePane(router.paneId || target, 80);
      if (closed || router.starting || target !== router.target) return;
      lastContextPoll = routerNow();
      if (isFeedbackPrompt(screen)) {
        const sent = await dismissFeedbackPrompt(tmux, router.paneId || target, screen, routerFeedbackState, {
          now: routerNow,
          retryMs: options.feedbackRetryMs ?? 1500,
        });
        if (sent) {
          log('已自动跳过 Router 评分提示');
          if (inbox.length || pendingCompact || routerContext.active) {
            setTimeout(() => { void flushInbox(); }, 250).unref?.();
          }
        }
        idleAt = null;
        return;
      }
      if (routerFeedbackState.attempts) {
        routerFeedbackState.attempts = 0;
        routerFeedbackState.lastSentAt = 0;
      }
      if (client === 'agy' && isAgyAgentView(screen)) {
        if (inbox.length || pendingCompact || routerContext.active) {
          const sent = await dismissAgyAgentView(tmux, router.paneId || target, screen, routerAgentViewState, {
            now: routerNow,
            retryMs: options.feedbackRetryMs ?? 1500,
          });
          if (sent) {
            log('检测到 Router 处于 Agent View 分栏视图，已自动切回聊天视图');
            setTimeout(() => { void flushInbox(); }, 250).unref?.();
          }
        }
        idleAt = null;
        return;
      }
      if (routerAgentViewState.attempts) {
        routerAgentViewState.attempts = 0;
        routerAgentViewState.lastSentAt = 0;
      }
      const emptyEditor = compactPromptIdle(screen, client);
      const active = routerContext.active;
      const bar = contextFromScreen(screen, client, config.router);
      if (active) {
        if (routerContext.timeout()) {
          persistRuntime();
          if (active.manual) {
            await sendWeixinCommandReply('等待压缩结果超时，暂未确认是否完成；不会中断 Router。', active.replyTarget);
          }
        }
        if (!emptyEditor) {
          compactIdleAt = null;
          return;
        }
        // Do not mistake the old prompt (before the command is processed), a
        // single idle frame, or an arbitrary Stop hook for completion.
        const notices = compactNotices(screen);
        const failed = notices.failure > active.notices.failure;
        const dropped = bar && active.bar && bar.modelKey === active.bar.modelKey && bar.capacity === active.bar.capacity && bar.pct < active.bar.pct;
        const succeeded = active.hookDone || (!failed && (notices.success > active.notices.success || dropped));
        compactIdleAt ??= routerNow();
        if (routerNow() - compactIdleAt < idleConfirmMs || (!failed && !succeeded && !active.sendFailed && routerNow() < active.deadline)) return;
        const summary = client === 'agy' && succeeded && notices.success > active.notices.success ? notices.reading : null;
        routerContext.finish(succeeded ? 'succeeded' : 'failed', client, bar, summary);
        compactIdleAt = idleAt = null;
        persistRuntime();
        if (active.manual && (succeeded || routerContext.status(client).autoCompact.last.result !== 'timeout')) {
          const message = succeeded ? '当前对话上下文压缩已完成。'
            : active.sendFailed ? '未能确认 /compact 已提交，请查看 Router 后重试。'
              : '未能压缩当前对话（可能是上下文太短，或 Router 未能完成压缩）。';
          await sendWeixinCommandReply(message, active.replyTarget);
        }
        // Recheck the editor on the next pass before releasing queued messages.
        return;
      }

      if (routerReplyPending || restartPending) { idleAt = null; return; }
      // For native agy replies, keep the fast path driven by Stop. Recover
      // from missed hooks (and the other clients) only when visibly idle.
      if (router.busy && Date.now() - router.busySince > (options.busyStaleMs ?? 20000) && isIdleScreen(screen, client)) {
        router.busy = false;
        router.busySince = 0;
        router.currentTurn = null;
      }
      if (router.busy) { idleAt = null; return; }

      if (emptyEditor) {
        if (client === 'agy' && routerContext.status(client).autoCompact.last?.result === 'timeout' &&
            routerContext.recoverTimedOutSummary(bar, compactNotices(screen), client)) persistRuntime();
        routerContext.observeScreen(bar, client);
      }
      if (emptyEditor && (pendingCompact || routerContext.shouldStart(client))) {
        idleAt ??= routerNow();
        if (routerNow() - idleAt < idleConfirmMs) return;
        idleAt = null;
        // Manual requests bypass the automatic threshold/cooldown, but share
        // the same idle, delivery, and completion interlocks.
        const request = pendingCompact;
        pendingCompact = null;
        routerContext.begin(client, screen, request);
        persistRuntime();
        try {
          await tmux.sendText(router.paneId || target, '/compact', {
            submit: true,
            ...(router.client === 'codex' ? { submitDelayMs: 200 } : {}),
          });
        } catch (err) {
          // A failed send may have already written or submitted the command.
          // Keep the interlock until the editor can safely accept a new prompt.
          routerContext.sendFailed();
          log(`Router ${request ? '手动' : '自动'}压缩提交失败：${err.message}`);
          persistRuntime();
        }
        return;
      }
      idleAt = null;
      if (pendingCompact || !inbox.length) return;
      if (options.checkIdleBeforeSend !== false && (!screen || !isIdleScreen(screen, client))) return;

      const batch = inbox.slice();
      const prompt = formatInboxBatch(batch);
      const sources = [...new Set(batch.map(i => i.source || 'cli'))];
      const hasWeixin = batch.some(i => i.source === 'weixin');
      const hasUser = hasWeixin || batch.some(i => i.source === 'cli');

      router.busy = true;
      router.busySince = Date.now();
      router.currentTurn = {
        sources,
        hasWeixin,
        hasUser,
        count: batch.length,
        injectedAt: router.busySince,
      };
      if (batch.some(i => i.source === 'weixin' || i.source === 'worker')) {
        weixin.setTyping(true);
      }

      try {
        await tmux.sendText(router.paneId || target, prompt, buildRouterSendOpts(router.client, prompt));
        const delivered = new Set(batch);
        inbox = inbox.filter(item => !delivered.has(item));
        persistInbox();
        persistRuntime();
        log(`已通过 tmux 注入 ${batch.length} 条入站消息至 Router (${sources.join('+')})`);
      } catch (err) {
        router.busy = false;
        router.busySince = 0;
        router.currentTurn = null;
        weixin.setTyping(false);
        log(`注入 Router 失败，消息仍在队列：${err.message}`);
      }
    } catch (err) {
      log(`Router 状态检查失败：${err.message}`);
    } finally {
      flushing = false;
    }
  }

  async function getOverview() {
    const wx = await weixin.status();
    const routerAlive = router.target ? !(await tmux.paneDead(router.target)) : false;
    const panelAlive = panel.target ? !(await tmux.paneDead(panel.target)) : false;
    return {
      service: {
        pid: process.pid,
        startedAt,
        instance: config.instanceName || p.instance || null,
        home: p.home || null,
        workspace: config.workspace,
        tmuxSession: config.tmuxSession,
        maxWorkers: Number(config.maxWorkers || 3),
        workerIdleTimeoutMs: resolveWorkerIdleTimeoutMs(config.workerIdleTimeoutMs),
        socketPath,
      },
      panel: {
        enabled: panel.enabled,
        windowName: panel.windowName,
        windowId: panel.windowId,
        alive: panelAlive,
      },
      router: {
        client: router.client,
        model: router.model,
        windowName: router.windowName,
        windowId: router.windowId,
        alive: routerAlive,
        ready: router.ready && routerAlive,
        starting: Boolean(router.starting),
        busy: routerAlive && (router.busy || Boolean(routerContext.active)),
        busySince: routerAlive ? (routerContext.active?.startedAt ?? router.busySince) : 0,
        ...routerContext.status(router.client),
      },
      workerDefaults: config.workerDefaults || { client: 'auto', model: null },
      clientUpdates: clientUpdates.getStatus(),
      quota: modelScheduler.getQuotaSummary(),
      weixin: wx,
      inboxPending: inbox.length,
      projects: config.projects || [],
      workers: workerManager.listWorkers(),
      tasks: workerManager.listTasks(30),
      notes: [...notesStore.list({ limit: 100 }), ...notesStore.list({ status: 'archived', limit: 100 })],
      notesCount: notesStore.count() - notesStore.archivedCount(),
      notesArchivedCount: notesStore.archivedCount(),
      schedules: scheduleManager.list(),
      schedulesCount: scheduleManager.count(),
    };
  }

  async function handleRpc(method, params = {}) {
    if (method === 'ping') {
      return {
        ok: true,
        pid: process.pid,
        startedAt,
        uptimeMs: Date.now() - startedAt,
        supervised: Boolean(process.env.LIGHTSPACE_SUPERVISED),
        supervisorPid: Number(process.env.LIGHTSPACE_SUPERVISOR_PID) || null,
        instance: config.instanceName || p.instance || null,
        tmuxSession: config.tmuxSession,
      };
    }
    if (method === 'status') return getOverview();
    if (method === 'reload_config') return reloadConfig();
    if (method === 'capabilities') return getCapabilities({ refresh: !!params.refresh });
    if (method === 'panel_ensure') {
      const ok = await ensurePanelStarted({ forceRestart: !!params.forceRestart, select: !!params.select });
      return { ok, windowName: panel.windowName, windowId: panel.windowId };
    }
    if (method === 'window_select') {
      const target = params.windowId || (params.windowName ? `${config.tmuxSession}:${params.windowName}` : null);
      if (!target) throw new Error('window_select 需要提供 windowId 或 windowName');
      await tmux.selectWindow(target);
      return { ok: true, target };
    }
    if (method === 'status_compact') {
      const full = await getOverview();
      const activeUpdates = (full.clientUpdates || [])
        .filter(u => u.command || u.updating || u.lastStatus === 'failed');
      return {
        weixin: { connected: full.weixin.connected, hasReplyTarget: full.weixin.hasReplyTarget },
        projects: full.projects.map(proj => ({ id: proj.id, cwd: proj.cwd, client: proj.client, model: proj.model })),
        workers: full.workers.map(w => ({ project: w.project, client: w.client, model: w.model, busy: w.busy })),
        recentTasks: full.tasks.slice(-5).map(t => ({ id: t.id, project: t.project, client: t.client, model: t.model, state: t.state })),
        notesCount: full.notesCount ?? 0,
        schedulesCount: full.schedulesCount ?? 0,
        ...(activeUpdates.length ? {
          clientUpdates: activeUpdates.map(u => ({
            client: u.client,
            enabled: u.enabled,
            updating: u.updating,
            lastStatus: u.lastStatus,
            ...(u.lastError ? { lastError: u.lastError } : {}),
          })),
        } : {}),
        quota: (full.quota?.pools || []).map(p => ({
          pool: p.poolId,
          share: p.share,
          status: p.status,
          pacing: p.pacingScore,
          windows: p.windows.map(w => `${w.key}:${w.used}/${w.budget}(${Math.round(w.progress * 100)}%)`),
        })),
      };
    }

    if (method === 'send') {
      const text = String(params.text || '').trim();
      if (!text) throw new Error('text 不能为空');
      const source = params.source || 'cli';
      if (source === 'weixin') {
        const res = await handleWeixinText({ text, userId: params.userId, contextToken: params.contextToken });
        return { ...(!res.command && !res.newSession && !res.plugin ? { queued: true } : {}), ...res, inboxPending: inbox.length };
      }
      const newCmd = source === 'cli' ? parseNewCommand(text) : null;
      if (newCmd) {
        const res = await handleNewConversation({ source, userId: params.userId, rest: newCmd.rest });
        return { newSession: true, ...res, inboxPending: inbox.length };
      }
      const { noteMode } = source === 'cli'
        ? enqueueUserText({ source, userId: params.userId, text })
        : (enqueue({ source, text }), { noteMode: false });
      return { queued: true, noteMode, inboxPending: inbox.length };
    }

    if (method === 'router_context_compacted') {
      routerContext.compacted();
      persistRuntime();
      return { ok: true };
    }

    if (method === 'router_busy') {
      if (routerContext.active) return { ok: true, busy: true };
      idleAt = null;
      router.busy = !!params.busy;
      router.busySince = router.busy ? Date.now() : 0;
      if (router.busy) weixin.setTyping(true);
      return { ok: true, busy: router.busy };
    }

    if (method === 'router_turn_done') {
      if (routerContext.active) return { ok: true, maintenance: true, inboxPending: inbox.length };
      routerContext.observeUsage(params.contextTokens, router.client);
      persistRuntime();
      routerReplyPending++;
      try {
        return await handleRouterReply(params);
      } finally {
        routerReplyPending--;
      }
    }

    async function handleRouterReply(params) {
      weixin.setTyping(false);
      const turn = router.currentTurn;
      router.currentTurn = null;
      const dispatches = router.turnDispatches.splice(0);
      const rawText = String(params.text ?? '').trim();
      let wxResult = { sent: false, reason: 'empty' };
      if (!rawText) {
        if (turn?.hasWeixin) {
          log('Router 处理微信用户消息后未捕获到回复文本（已跳过微信推送）');
        }
      } else {
        const routerUnits = Number(modelScheduler.getPolicy().pacing?.routerTurnUnits ?? 0.5);
        modelScheduler.recordUsage({
          client: router.client,
          model: router.model,
          units: routerUnits,
        });
        const silent = isSilentRouterReply(rawText);
        let replyBody = params.text;
        let skipSilent = false;
        if (silent) {
          if (turn?.hasWeixin) {
            const recovered = stripSilentRouterPrefix(rawText);
            if (recovered) {
              replyBody = recovered;
              log('Router 对微信用户消息输出了 [NO_REPLY] 前缀，已剥离前缀并继续推送');
            } else {
              skipSilent = true;
              wxResult = { sent: false, reason: 'silent_empty_user_turn' };
              log('Router 对微信用户消息仅输出了 [NO_REPLY]，无正文可推送（已跳过）');
            }
          } else {
            skipSilent = true;
            wxResult = { sent: false, reason: 'silent' };
            log('Router 静默回复（已跳过微信推送）');
          }
        }
        if (!skipSilent) {
          let statusBar = null;
          if (router.target) {
            const screen = await tmux.capturePane(router.target, 30).catch(() => '');
            statusBar = parseAgyStatusBar(screen);
          }
          const dispatchLine = formatDispatchSummary(dispatches, replyBody);
          const statusFooter = formatWeixinStatusFooter({
            contextTokens: params.contextTokens,
            statusBar,
            warnThreshold: Number(config.weixin?.contextWarnTokens) || 200_000,
            quotaCache: loadAgyQuotaCache(agyQuotaCachePath),
          });
          const footerBlock = [dispatchLine, statusFooter].filter(Boolean).join('\n');
          const finalText = footerBlock ? `${String(replyBody).trimEnd()}\n\n${footerBlock}` : replyBody;
          wxResult = await weixin.sendText(finalText, {
            conversationId: params.conversationId,
            stepIndex: params.stepIndex,
          }).catch(err => ({ sent: false, error: err.message }));
          const sourceLabel = turn?.sources?.length ? `, source=${turn.sources.join('+')}` : '';
          if (wxResult.sent) {
            const retryNote = wxResult.attempts > 1 ? `, 第 ${wxResult.attempts} 次成功` : '';
            log(`已推送 Router 回复至微信 (${finalText.length} 字${sourceLabel}${retryNote})`);
          } else {
            log(`Router 回复推送微信失败 (${wxResult.error || wxResult.reason || 'unknown'}${sourceLabel})`);
          }
        }
      }
      router.busy = false;
      router.busySince = 0;
      persistRuntime();
      if (inbox.length) {
        setTimeout(() => { void flushInbox(); }, 80).unref?.();
      }
      return { ok: true, weixin: wxResult, inboxPending: inbox.length };
    }

    if (method === 'check_overview_hash') {
      const hash = String(params.hash || '');
      const changed = hash !== router.lastOverviewHash;
      if (changed) router.lastOverviewHash = hash;
      return { changed };
    }

    if (method === 'router_start') {
      const ok = await ensureRouterStarted({ forceRestart: !!params.forceRestart });
      if (ok && inbox.length) void flushInbox();
      return { ok, started: ok, windowName: router.windowName, windowId: router.windowId };
    }

    if (method === 'router_restart') {
      const ok = await restartRouter();
      return { restarted: ok };
    }

    if (method === 'router_inspect') {
      const screen = router.target ? await tmux.capturePane(router.target, 120) : '';
      return { screen: visibleScreen(screen, Number(params.lines) || 40) };
    }

    // Projects management
    if (method === 'projects_list') return { projects: config.projects || [] };
    if (method === 'projects_upsert') {
      const id = String(params.id || '').trim();
      const cwd = String(params.cwd || '').trim();
      if (!id || !cwd) throw new Error('注册项目需要提供 id 与 cwd');
      const next = {
        id,
        cwd,
        description: String(params.description || '').trim(),
        client: params.client || undefined,
        model: params.model || undefined,
        aliases: Array.isArray(params.aliases) ? params.aliases : [],
      };
      const idx = (config.projects || []).findIndex(x => x.id === id);
      if (idx >= 0) config.projects[idx] = { ...config.projects[idx], ...next };
      else config.projects = [...(config.projects || []), next];
      saveProjects(config.projects);
      return { project: next, projects: config.projects };
    }

    // Worker orchestration (unified relay)
    if (method === 'worker_send' || method === 'worker_dispatch') {
      const res = await workerManager.send(params);
      if (res?.ok) {
        router.turnDispatches.push({
          project: res.project,
          client: res.client,
          model: res.model,
          profileId: res.profileId || `${res.client}/${res.model || 'default'}`,
          taskType: res.taskType,
        });
      }
      return res;
    }
    if (method === 'worker_turn_done' || method === 'worker_report') return workerManager.handleTurnDone(params);
    if (method === 'worker_control') return workerManager.controlWorker(params.project, params);
    if (method === 'worker_inspect') return workerManager.inspectWorker(params.project, params.lines);
    if (method === 'task_get') {
      const t = workerManager.getTask(params.taskId);
      if (!t) throw new Error(`未找到任务：${params.taskId}`);
      return t;
    }
    if (method === 'task_list') return { tasks: workerManager.listTasks(params.limit || 20) };
    if (method === 'task_cancel') return workerManager.cancelTask(params.taskId);

    // Notes management
    if (method === 'notes_list') {
      const list = notesStore.list({
        category: params.category,
        tag: params.tag,
        query: params.query,
        status: params.status,
        limit: params.limit || 100,
      });
      return { notes: list, total: notesStore.count() };
    }
    if (method === 'notes_get') {
      const note = notesStore.get(params.id);
      if (!note) throw new Error(`未找到笔记：${params.id}`);
      return note;
    }
    if (method === 'notes_add') {
      const note = notesStore.add({
        title: params.title,
        content: params.content,
        category: params.category,
        tags: params.tags,
        source: params.source || 'router',
      });
      return { note, total: notesStore.count() };
    }
    if (method === 'notes_update') {
      const hasFieldPatch = ['title', 'content', 'category', 'tags'].some(k => params[k] !== undefined);
      const summary = params.updateSummary ?? params.result ?? params.summary;
      const hasUpdate = summary !== undefined && String(summary).trim() !== '';
      const updateId = params.updateId;
      let note = notesStore.get(params.id);
      if (!note) throw new Error(`未找到笔记：${params.id}`);
      if (hasFieldPatch || (params.status !== undefined && !hasUpdate && !updateId && params.taskId === undefined)) {
        note = notesStore.update(params.id, {
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.content !== undefined ? { content: params.content } : {}),
          ...(params.category !== undefined ? { category: params.category } : {}),
          ...(params.tags !== undefined ? { tags: params.tags } : {}),
          ...(params.status !== undefined ? { status: params.status } : {}),
        });
      }
      if (updateId) {
        note = notesStore.editUpdate(params.id, updateId, {
          ...(summary !== undefined ? { summary } : {}),
          ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
          ...(params.status !== undefined ? { status: params.status } : {}),
        }).note;
      } else if (hasUpdate) {
        note = notesStore.addUpdate(params.id, { summary, taskId: params.taskId, status: params.status }).note;
      } else if (!hasFieldPatch && params.status === undefined) {
        throw new Error('notes_update 需要至少一个要修改的字段或 updateSummary');
      }
      return { note };
    }
    if (method === 'notes_update_delete') {
      const { note, update } = notesStore.removeUpdate(params.id, params.updateId);
      return { note, deleted: update.id };
    }
    if (method === 'notes_delete') {
      const removed = notesStore.remove(params.id);
      return { deleted: true, id: removed.id, total: notesStore.count() };
    }

    // 已拍板决定
    if (method === 'decisions_list') {
      return {
        decisions: decisionsStore.list({ scope: params.scope, kind: params.kind, appliesTo: params.appliesTo }),
        ...(params.includeRetired ? { retired: decisionsStore.listRetired(params.retiredLimit || 30) } : {}),
        total: decisionsStore.count(),
      };
    }
    if (method === 'decisions_add') {
      const res = decisionsStore.add({
        rule: params.rule,
        quote: params.quote,
        kind: params.kind,
        scope: params.scope,
        supersedes: params.supersedes,
        appliesTo: params.appliesTo,
        tags: params.tags,
        summary: params.summary,
        summaryEn: params.summaryEn,
        pinned: params.pinned,
        source: params.source || 'router',
      });
      log(`记录已拍板决定 ${res.decision.id}${res.replaced.length ? `（替换 ${res.replaced.join(',')}）` : ''}: ${res.decision.rule}`);
      return { ...res, total: decisionsStore.count() };
    }
    if (method === 'decisions_update') {
      const res = decisionsStore.update(params.id, {
        ...(params.rule !== undefined ? { rule: params.rule } : {}),
        ...(params.quote !== undefined ? { quote: params.quote } : {}),
        ...(params.kind !== undefined ? { kind: params.kind } : {}),
        ...(params.scope !== undefined ? { scope: params.scope } : {}),
        ...(params.appliesTo !== undefined ? { appliesTo: params.appliesTo } : {}),
        ...(params.tags !== undefined ? { tags: params.tags } : {}),
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        ...(params.summaryEn !== undefined ? { summaryEn: params.summaryEn } : {}),
        ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
      });
      if (res.changed) log(`更新已拍板决定 ${res.decision.id}: ${res.decision.rule}`);
      return { ...res, total: decisionsStore.count() };
    }
    if (method === 'decisions_delete') {
      const removed = decisionsStore.remove(params.id, params.reason || 'revoked');
      return { deleted: true, id: removed.id, total: decisionsStore.count() };
    }
    if (method === 'decisions_restore') {
      const restored = decisionsStore.restore(params.id);
      log(`恢复已归档决定 ${restored.id}: ${restored.rule}`);
      return { restored: true, decision: restored, total: decisionsStore.count() };
    }
    if (method === 'decisions_tidy') {
      return runDecisionsTidy({
        dryRun: Boolean(params.dryRun),
        notifyRouter: Boolean(params.notifyRouter),
        staleTempDays: params.staleTempDays,
        trigger: params.trigger || 'manual',
      });
    }
    if (method === 'decisions_tidy_log') {
      return { logs: decisionsStore.getTidyLog(params.limit || 10) };
    }
    if (method === 'decisions_preview') {
      const proj = params.project
        ? (config.projects || []).find(pr => pr.id === params.project || (pr.aliases || []).includes(params.project))
        : null;
      return decisionsStore.selectForTask({
        project: proj?.id || params.project || null,
        projectDescription: proj?.description || params.projectDescription || '',
        text: params.text || '',
        taskType: params.taskType || '',
        complexity: params.complexity || '',
        client: params.client || '',
        model: params.model || '',
      }, {
        maxItems: params.maxItems,
        maxChars: params.maxChars,
        maxItemChars: params.maxItemChars,
        lang: params.lang || resolveWorkerLang(params.client, config.workerLanguage),
      });
    }
    if (method === 'decisions_prompt') return { text: decisionsStore.formatForPrompt({ scopes: params.scopes || [] }) };

    // Cron / Schedules management
    if (method === 'schedules_list') {
      return { schedules: scheduleManager.list(), total: scheduleManager.count() };
    }
    if (method === 'schedules_get') {
      const schedule = scheduleManager.get(params.id);
      if (!schedule) throw new Error(`未找到定时任务：${params.id}`);
      return { schedule };
    }
    if (method === 'schedules_add') {
      const schedule = scheduleManager.add(params);
      return { schedule, total: scheduleManager.count() };
    }
    if (method === 'schedules_update') {
      const schedule = scheduleManager.update(params.id, params);
      return { schedule };
    }
    if (method === 'schedules_toggle') {
      const schedule = scheduleManager.toggle(params.id, params.enabled);
      return { schedule };
    }
    if (method === 'schedules_delete') {
      const removed = scheduleManager.remove(params.id);
      return { deleted: true, id: removed.id, total: scheduleManager.count() };
    }
    if (method === 'schedules_run') {
      return scheduleManager.runNow(params.id, { trigger: params.trigger || 'manual' });
    }

    // 习惯学习：事件流水溯源 + 路由先验
    if (method === 'task_why') {
      const t = workerManager.getTask(params.taskId);
      const events = eventLog.forTask(params.taskId);
      if (!t && !events.length) throw new Error(`未找到任务：${params.taskId}`);
      return { task: t, events };
    }
    if (method === 'route_priors') return { priors: getRoutePriors() };

    // Model quota & dynamic scheduler controls
    if (method === 'quota_status') return modelScheduler.getQuotaSummary();
    if (method === 'client_updates_status') return { clients: clientUpdates.getStatus() };
    if (method === 'client_update_run') {
      if (!params.client) throw new Error('client_update_run 需要提供 client');
      return clientUpdates.runUpdate(params.client, {
        trigger: 'manual',
        fromVersion: params.fromVersion || null,
        toVersion: params.toVersion || null,
      });
    }
    if (method === 'quota_set') {
      return modelScheduler.setPoolWindowUsage(params.pool, params.window, params.used, {
        resetInMs: params.resetInMs,
      });
    }
    if (method === 'quota_reset') return modelScheduler.resetPool(params.pool);
    if (method === 'model_recommend') {
      const proj = params.project
        ? (config.projects || []).find(pr => pr.id === params.project || (pr.aliases || []).includes(params.project))
        : null;
      return modelScheduler.selectModel({
        text: params.text || '',
        project: proj,
        taskType: params.taskType,
        complexity: params.complexity,
        explicitClient: params.client,
        explicitModel: params.model,
        newSession: Boolean(params.newSession),
      });
    }

    // Weixin controls
    if (method === 'weixin_status') {
      if (params.action === 'connect') await weixin.connect();
      else if (params.action === 'disconnect') await weixin.disconnect();
      else if (params.action === 'reconnect') {
        await weixin.disconnect();
        await weixin.connect();
      }
      return weixin.status();
    }
    if (method === 'weixin_send_file') return weixin.sendFile(params.path);
    if (method === 'weixin_inject_test') {
      if (!options.allowTestInject) throw new Error('未启用测试注入');
      const userId = params.userId || 'wx-test-user';
      const contextToken = params.contextToken || 'ctx-test';
      weixin.setReplyTargetForTest(userId, contextToken);
      return { ok: true, ...await handleWeixinText({ userId, contextToken, text: params.text }) };
    }

    if (method === 'reload') {
      const supervised = Boolean(process.env.LIGHTSPACE_SUPERVISED);
      setTimeout(() => {
        void close({ keepTmux: true }).finally(() => {
          if (typeof options.onExitRequest === 'function') {
            options.onExitRequest(RELOAD_EXIT_CODE);
          }
        });
      }, 50).unref?.();
      return { reloading: true, pid: process.pid, supervised };
    }

    if (method === 'shutdown') {
      const keepTmux = Boolean(params.keepTmux);
      setTimeout(() => {
        void close({ keepTmux }).finally(() => {
          if (typeof options.onExitRequest === 'function') {
            options.onExitRequest(0);
          }
        });
      }, 50).unref?.();
      return { stopping: true, keepTmux };
    }

    throw new Error(`未知 lightspace 方法：${method}`);
  }

  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 8_000_000) return socket.destroy();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        void (async () => {
          let req;
          try { req = JSON.parse(line); } catch { return; }
          try {
            const result = await handleRpc(req.method, req.params || {});
            if (!socket.destroyed) socket.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
          } catch (err) {
            if (!socket.destroyed) socket.write(JSON.stringify({ id: req.id, ok: false, error: err.message }) + '\n');
          }
        })();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  chmodSync(socketPath, 0o600);

  const adopted = options.adoptExisting !== false
    ? await adoptExistingRuntime()
    : { panel: false, router: false, workers: [] };
  workerManager.reconcileOrphanTasks();

  if (options.autoStartPanel !== false && panel.enabled) {
    await ensurePanelStarted();
  }
  if (options.autoStartRouter !== false) {
    await ensureRouterStarted();
  }
  if (panel.target && !adopted.panel && !adopted.router) {
    await tmux.selectWindow(panel.target).catch(() => {});
  }
  const shouldAutoConnectWeixin = options.autoConnectWeixin !== false
    && (config.weixin?.enabled === true || (Boolean(options.weixinModules) && options.config?.weixin?.enabled !== false));
  if (shouldAutoConnectWeixin) {
    const res = await weixin.connect().catch(err => ({ connected: false, error: err.message }));
    if (!res.connected && res.error) log(`微信未连接：${res.error}`);
  }
  if (options.autoStartSchedules !== false) {
    scheduleManager.start();
  }
  // Warm capabilities probe asynchronously so panel gets instant data
  if (options.warmCapabilities !== false) {
    void getCapabilities().catch(() => {});
  }

  // Periodic inbox flush, config hot-reload & router health supervision
  flushTimer = setInterval(() => {
    checkConfigHotReload();
    void flushInbox({ monitor: true });
  }, options.flushIntervalMs ?? 800);
  flushTimer.unref?.();

  async function close({ keepTmux = false } = {}) {
    if (closed) return;
    closed = true;
    if (flushTimer) clearInterval(flushTimer);
    // Do not exit between typing a command and submitting it, or between
    // dequeuing a batch and handling its send result.
    while (flushing) await new Promise(resolve => setTimeout(resolve, 20));
    scheduleManager.stop();
    if (keepTmux) {
      persistRuntime();
    }
    await weixin.close().catch(() => {});
    if (keepTmux || options.killTmuxOnClose === false) {
      workerManager.detachAll();
    } else {
      await workerManager.closeAll().catch(() => {});
      if (router.windowId) await tmux.killWindow(router.windowId).catch(() => {});
      if (panel.windowId) await tmux.killWindow(panel.windowId).catch(() => {});
      await tmux.killSession(config.tmuxSession).catch(() => {});
      try { if (existsSync(p.runtime)) unlinkSync(p.runtime); } catch {}
    }
    for (const s of sockets) { try { s.destroy(); } catch {} }
    await new Promise(resolve => server.close(resolve));
    try { unlinkSync(socketPath); } catch {}
    persistInbox();
    log(keepTmux ? 'Light Space 控制面已热退出（保留 tmux 执行面）' : 'Light Space 服务已关闭');
  }

  return {
    socketPath,
    config,
    panel,
    router,
    weixin,
    modelScheduler,
    workerManager,
    notesStore,
    decisionsStore,
    scheduleManager,
    eventLog,
    get pluginRegistry() { return pluginRegistry; },
    adopted,
    persistRuntime,
    reloadConfig,
    ensurePanelStarted,
    ensureRouterStarted,
    flushInbox,
    close,
  };
}

async function runVerifyBoot() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'lightspace-verify-'));
  const prevState = process.env.LIGHTSPACE_STATE;
  const prevConfig = process.env.LIGHTSPACE_CONFIG;
  const prevInst = process.env.LIGHTSPACE_INSTANCE;
  const prevHome = process.env.LIGHTSPACE_HOME;
  try {
    const stateDir = join(tmpDir, 'state');
    const socketPath = join(tmpDir, 'verify.sock');
    process.env.LIGHTSPACE_STATE = stateDir;
    delete process.env.LIGHTSPACE_INSTANCE;
    delete process.env.LIGHTSPACE_HOME;
    const svc = await startLightspaceService({
      socketPath,
      config: {
        tmuxSession: 'lightspace-verify-noop',
        weixin: { enabled: false },
        panel: { enabled: false },
      },
      adoptExisting: false,
      autoStartPanel: false,
      autoStartRouter: false,
      autoConnectWeixin: false,
      autoStartSchedules: false,
      configureAgy: false,
      killTmuxOnClose: false,
      disableTmuxFallback: true,
      log: () => {},
    });
    const ping = await rpcCall('ping', {}, { socketPath, timeoutMs: 3000, retries: 0 });
    await svc.close({ keepTmux: true });
    if (!ping?.ok) throw new Error('verify-boot ping 失败');
    process.stdout.write(JSON.stringify({ ok: true, pid: ping.pid }) + '\n');
  } finally {
    if (prevState === undefined) delete process.env.LIGHTSPACE_STATE;
    else process.env.LIGHTSPACE_STATE = prevState;
    if (prevConfig === undefined) delete process.env.LIGHTSPACE_CONFIG;
    else process.env.LIGHTSPACE_CONFIG = prevConfig;
    if (prevInst === undefined) delete process.env.LIGHTSPACE_INSTANCE;
    else process.env.LIGHTSPACE_INSTANCE = prevInst;
    if (prevHome === undefined) delete process.env.LIGHTSPACE_HOME;
    else process.env.LIGHTSPACE_HOME = prevHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--verify-boot')) {
    await runVerifyBoot();
    process.exit(0);
  }
  const svc = await startLightspaceService({
    onExitRequest: code => process.exit(code),
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      void svc.close({ keepTmux: false }).finally(() => process.exit(0));
    });
  }
  process.on('SIGUSR2', () => {
    void svc.close({ keepTmux: true }).finally(() => process.exit(RELOAD_EXIT_CODE));
  });
}
