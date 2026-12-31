import { existsSync, readFileSync } from 'node:fs';
import {
  atomicWriteFileSync,
  cleanEnv,
  DEFAULT_NO_PROXY,
  ensureCodexHooksConfig,
  mergeNoProxy,
  paths,
  privateDir,
  resolveWorkerIdleTimeoutMs,
  uid,
} from './runtime.mjs';
import { requireClientAdapter } from './clients.mjs';
import { createModelScheduler, detectRateLimitError } from './model-scheduler.mjs';
import { createClientUpdateManager } from './client-updates.mjs';
import { CORRECTION_WINDOW_MS } from './events.mjs';
import {
  dismissAgyAgentView,
  dismissFeedbackPrompt,
  getPromptBoxInfo,
  hasUnsubmittedDraft,
  isAgyAgentView,
  isBusyScreen,
  isFeedbackPrompt,
  isIdleScreen,
  isReadyScreen,
  isTrustPrompt,
  resolveTrustPromptKeys,
  visibleScreen,
} from './tmux.mjs';

const NATIVE_SOURCES = { agy: 'agy-hook', pi: 'pi-ext', claude: 'claude-hook', codex: 'codex-hook' };
const TURN_HISTORY_LIMIT = 256;
const TERMINAL_TASK_STATES = new Set(['succeeded', 'failed', 'cancelled']);
const DEFAULT_IDLE_CHECK_INTERVAL_MS = 60_000;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;

function formatIdleDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return mins > 0 ? `${hours}小时${mins}分钟` : `${hours}小时`;
  return secs > 0 ? `${mins}分钟${secs}秒` : `${mins}分钟`;
}
const CODEX_BANNER_LINE_RE = /^(?:>_\s*OpenAI Codex\b|permissions:\s+\S|←\s*for agents\b|⚠\s*\d+\s*warnings?\b|To get started, describe a task\b|\/(?:init|status|permissions|model|review)\s+-\s+)/i;
const CODEX_MODEL_FOOTER_RE = /^(?:GPT|o[134]|codex|claude|gemini)\S*(?:\s+\S+){0,3}\s*·\s*(?:\/|~|[A-Za-z]:\\|\d+%\s*(?:left|context)\b)/i;
const BRAILLE_ART_ONLY_RE = /^[⠀-⣿\s]+$/;

export function buildWorkerLaunch(client, cwd, model, proxy, envExtra, noProxy) {
  const effectiveProxy = proxy || '';
  const effectiveNoProxy = mergeNoProxy(process.env.NO_PROXY, process.env.no_proxy, noProxy, DEFAULT_NO_PROXY);
  const env = cleanEnv({
    ...(effectiveProxy ? {
      http_proxy: effectiveProxy,
      https_proxy: effectiveProxy,
      HTTP_PROXY: effectiveProxy,
      HTTPS_PROXY: effectiveProxy,
      no_proxy: effectiveNoProxy,
      NO_PROXY: effectiveNoProxy,
    } : {}),
    ...envExtra,
  });
  const { cmd } = requireClientAdapter(client, 'worker').workerLaunch({ cwd, model, env });
  return { cmd, env };
}

function buildSendOpts(client, payload, humanPacing) {
  const len = String(payload || '').length;
  if (client === 'codex') {
    const sizeBoost = Math.min(280, Math.floor(len / 20));
    return {
      submit: true,
      bracketedPaste: true,
      submitDelayMs: humanPacing ? 220 + sizeBoost : 220,
      jitterMs: humanPacing ? 180 : 0,
    };
  }
  if (client === 'agy') {
    const sizeBoost = Math.min(440, Math.floor(len / 40));
    return {
      submit: true,
      bracketedPaste: true,
      submitDelayMs: 60 + sizeBoost,
      jitterMs: humanPacing ? 120 : 0,
    };
  }
  return {
    submit: true,
    submitDelayMs: humanPacing ? 80 : 40,
    jitterMs: humanPacing ? 120 : 0,
  };
}

function cleanLine(line) {
  return String(line || '').replace(ANSI_ESCAPE_RE, '').trim();
}

export function hasSubmittedPromptEcho(beforeScreen, afterScreen, promptText, client = 'agy') {
  const firstLine = String(promptText || '').trim().split('\n').map(l => l.trim()).find(Boolean) || '';
  const anchor = firstLine.slice(0, Math.min(firstLine.length, 16));
  if (anchor.length < 2) return false;
  const outsideLines = screen => {
    const box = getPromptBoxInfo(screen);
    if (box) {
      return client === 'codex'
        ? [...box.aboveLines, ...box.footerLines]
        : box.aboveLines;
    }
    return visibleScreen(screen, 40).split('\n').map(cleanLine).filter(Boolean);
  };
  const countMatches = lines => lines.filter(l => l.includes(anchor)).length;
  return countMatches(outsideLines(afterScreen)) > countMatches(outsideLines(beforeScreen));
}

export function extractFallbackReplyDetails(beforeScreen, afterScreen, promptText, { cwd } = {}) {
  const beforeLines = new Set(
    visibleScreen(beforeScreen, 40).split('\n').map(cleanLine).filter(Boolean),
  );
  const promptHead = String(promptText || '').trim().split('\n')[0]?.slice(0, 40) || '';
  const normalizedCwd = cwd ? String(cwd).trim() : '';
  // 投递内容（含注入的「已拍板决定」前缀）回显在屏幕上的行不算回复
  const sentLines = new Set(String(promptText || '').split('\n').map(l => l.trim()).filter(l => l.length >= 6));
  const box = getPromptBoxInfo(afterScreen);
  const candidateLines = box
    ? box.aboveLines.slice(-35)
    : visibleScreen(afterScreen, 35).split('\n').map(cleanLine).filter(Boolean);
  const afterLines = candidateLines.filter(l =>
    l &&
    !beforeLines.has(l) &&
    !/^[─-]{8,}$/.test(l) &&
    !sentLines.has(l) &&
    !l.includes('? for shortcuts') &&
    !l.includes('bypass permissions on') &&
    !/^[>❯›]\s*(?:↵\s*send)?$/.test(l) &&
    !/^[>❯›]\s+.+\s+↵\s*send$/.test(l) &&
    !/^›\s+Ask Codex to do anything$/i.test(l) &&
    !/^\d+(?:\.\d+)?%\/\d+k\b/.test(l) &&
    !CODEX_BANNER_LINE_RE.test(l) &&
    !CODEX_MODEL_FOOTER_RE.test(l) &&
    !BRAILLE_ART_ONLY_RE.test(l) &&
    (!normalizedCwd || l !== normalizedCwd) &&
    (!promptHead || !l.includes(promptHead)),
  );
  const text = afterLines.slice(-15).join('\n').trim();
  return {
    hasContent: text.length > 0,
    text: text || '(Worker 已完成当前回合，可用 space_worker inspect 查看完整输出)',
  };
}

export function extractFallbackReply(beforeScreen, afterScreen, promptText, opts = {}) {
  return extractFallbackReplyDetails(beforeScreen, afterScreen, promptText, opts).text;
}

export function createWorkerManager(options = {}) {
  const tmux = options.tmux;
  const getConfig = options.getConfig;
  const socketPath = options.socketPath;
  const onWorkerReply = options.onWorkerReply || options.onTaskEvent || (() => {});
  const onRuntimeChange = options.onRuntimeChange || (() => {});
  const log = options.log || (() => {});
  const scheduler = options.scheduler || createModelScheduler({ getConfig, log });
  const clientUpdates = options.clientUpdates || createClientUpdateManager({ getConfig, log, stateFile: null });
  const eventLog = options.eventLog || { append: () => {} };
  const getDecisionsPrompt = options.getDecisionsPrompt || (() => ({ rev: 0, text: '' }));
  const isProtectedWindow = options.isProtectedWindow || (() => false);
  const nowFn = options.now || Date.now;
  const configureCodex = options.configureCodex !== false;
  let codexHooksEnsured = false;
  const recordEvent = (type, data) => { try { eventLog.append(type, data); } catch {} };
  const p = paths();
  const getIdleTimeoutMs = () => resolveWorkerIdleTimeoutMs(getConfig()?.workerIdleTimeoutMs);

  let tasks = [];
  let nextTaskSeq = 1;
  if (existsSync(p.tasks)) {
    try {
      const saved = JSON.parse(readFileSync(p.tasks, 'utf8'));
      if (Array.isArray(saved)) tasks = saved;
    } catch {}
  }

  function formatTaskId(num) {
    return `T${String(num).padStart(3, '0')}`;
  }

  // projectId -> { project, windowId, target, client, model, taskId, busy, starting, updating, idleStartAt, idleClosing, dispatchedAt, sawBusy, idleSince, preScreen }
  const workers = new Map();
  let scheduling = false;
  let closed = false;
  let watchTimer = null;
  let polling = false;
  let idleTimer = null;
  let idleTimerIntervalMs = 0;
  let idleChecking = false;

  function persistTasks() {
    try {
      privateDir(p.state);
      atomicWriteFileSync(p.tasks, JSON.stringify(tasks.slice(-100), null, 2), { mode: 0o600 });
    } catch {}
  }

  {
    let maxNum = 0;
    let needsMigrate = false;
    for (const t of tasks) {
      const m = /^T(\d+)$/.exec(String(t?.id || ''));
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
      else needsMigrate = true;
    }
    if (needsMigrate) {
      const byTime = [...tasks].sort((a, b) => ((a.createdAt || 0) - (b.createdAt || 0)));
      for (const t of byTime) {
        if (!/^T(\d+)$/.test(String(t?.id || ''))) {
          maxNum += 1;
          t.id = formatTaskId(maxNum);
        }
      }
      persistTasks();
    }
    nextTaskSeq = maxNum + 1;
  }

  function findProject(projectIdOrAlias) {
    const cfg = getConfig();
    const key = String(projectIdOrAlias || '').trim().toLowerCase();
    return (cfg.projects || []).find(proj =>
      proj.id.toLowerCase() === key ||
      (proj.aliases || []).some(a => a.toLowerCase() === key)
    ) || null;
  }

  function activeWorkersCount() {
    let n = 0;
    for (const w of workers.values()) {
      if (w.busy) n++;
    }
    return n;
  }

  function ensureWatcher() {
    if (watchTimer || closed || options.disableTmuxFallback) return;
    if (activeWorkersCount() === 0) return;
    watchTimer = setInterval(async () => {
      if (polling) return;
      polling = true;
      try { await pollBusyWorkers(); }
      catch (err) { log(`Worker 屏幕轮询失败：${err.message}`); }
      finally { polling = false; }
    }, options.watchIntervalMs ?? 1500);
    watchTimer.unref?.();
  }

  function stopWatcherIfIdle() {
    if (watchTimer && activeWorkersCount() === 0) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  }

  function hasPendingTaskForProject(projectId) {
    return tasks.some(t => t.project === projectId && !TERMINAL_TASK_STATES.has(t.state));
  }

  function isProtectedWorkerWindow(worker) {
    if (!worker) return true;
    const cfg = getConfig();
    const routerWin = cfg?.router?.windowName || 'router';
    const panelWin = cfg?.panel?.windowName || 'panel';
    const name = worker.windowName || '';
    if (name && (name === routerWin || name === panelWin)) return true;
    if (worker.windowId && isProtectedWindow(worker.windowId)) return true;
    if (worker.target && isProtectedWindow(worker.target)) return true;
    return false;
  }

  function isWorkerEligibleForIdleClose(projectId, worker, currentNow = nowFn()) {
    if (closed) return false;
    const timeoutMs = getIdleTimeoutMs();
    if (timeoutMs <= 0) return false;
    if (!worker || workers.get(projectId) !== worker) return false;
    if (!worker.windowId) return false;
    if (isProtectedWorkerWindow(worker)) return false;
    if (worker.busy || worker.taskId || worker.starting || worker.updating || worker.idleClosing) return false;
    if (clientUpdates.isUpdating?.(worker.client)) return false;
    if (hasPendingTaskForProject(projectId)) return false;
    if (!worker.idleStartAt || worker.idleStartAt <= 0) return false;
    return currentNow - worker.idleStartAt >= timeoutMs;
  }

  function hasAnyIdleWorker() {
    for (const w of workers.values()) {
      if (w && !w.busy && !w.idleClosing && w.windowId && w.idleStartAt > 0) return true;
    }
    return false;
  }

  function stopIdleTimer() {
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
      idleTimerIntervalMs = 0;
    }
  }

  function resolveIdleCheckIntervalMs(timeoutMs) {
    if (options.idleCheckIntervalMs !== undefined) {
      const explicit = Number(options.idleCheckIntervalMs);
      if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
    }
    return Math.min(DEFAULT_IDLE_CHECK_INTERVAL_MS, Math.max(1000, Math.floor(timeoutMs / 4)));
  }

  function syncIdleTimer() {
    const timeoutMs = getIdleTimeoutMs();
    if (closed || timeoutMs <= 0 || !hasAnyIdleWorker()) {
      stopIdleTimer();
      return;
    }
    const desiredInterval = resolveIdleCheckIntervalMs(timeoutMs);
    if (idleTimer && idleTimerIntervalMs === desiredInterval) return;
    stopIdleTimer();
    idleTimerIntervalMs = desiredInterval;
    idleTimer = setInterval(() => {
      void checkIdleWorkers();
    }, desiredInterval);
    idleTimer.unref?.();
  }

  async function closeWorkerEntry(id, worker, { expectedOnly = false, reason = 'close', logMessage = null } = {}) {
    if (!worker) {
      workers.delete(id);
      stopWatcherIfIdle();
      syncIdleTimer();
      onRuntimeChange();
      void schedule();
      return { ok: true, project: id, closed: true };
    }
    if (expectedOnly && (workers.get(id) !== worker || isProtectedWorkerWindow(worker))) {
      return { ok: false, project: id, closed: false, skipped: true };
    }
    const windowId = worker.windowId;
    if (expectedOnly) {
      // Remove from map BEFORE awaiting killWindow so any concurrent send/runTask
      // spawns a fresh tmux window instead of reusing one being torn down.
      worker.idleClosing = true;
      workers.delete(id);
      onRuntimeChange();
    }
    if (windowId && (!expectedOnly || !isProtectedWorkerWindow(worker))) {
      await tmux.killWindow(windowId).catch(() => {});
    }
    if (!expectedOnly) {
      const task = worker?.taskId ? tasks.find(t => t.id === worker.taskId) : null;
      if (task && task.state === 'running') {
        task.state = 'cancelled';
        task.summary = 'Worker 窗口已关闭';
        task.finishedAt = Date.now();
        persistTasks();
        recordEvent('task.finished', { taskId: task.id, project: task.project, state: 'cancelled', source: reason });
      }
      workers.delete(id);
    }
    stopWatcherIfIdle();
    syncIdleTimer();
    onRuntimeChange();
    if (logMessage) log(logMessage);
    void schedule();
    return { ok: true, project: id, closed: true };
  }

  async function checkIdleWorkers() {
    if (closed || idleChecking) return [];
    if (getIdleTimeoutMs() <= 0) {
      stopIdleTimer();
      return [];
    }
    idleChecking = true;
    const closedProjects = [];
    try {
      const snapshot = [...workers.entries()];
      for (const [projectId, worker] of snapshot) {
        if (closed) break;
        const currentNow = nowFn();
        // Second-check right before closing so queued/running/starting/updating tasks never race.
        if (!isWorkerEligibleForIdleClose(projectId, worker, currentNow)) continue;
        const idleMs = Math.max(0, currentNow - worker.idleStartAt);
        const windowName = worker.windowName || `w-${projectId}`.slice(0, 32);
        const res = await closeWorkerEntry(projectId, worker, {
          expectedOnly: true,
          reason: 'idle-timeout',
          logMessage: `自动关闭空闲 Worker ${windowName}（项目 ${projectId}，已空闲 ${formatIdleDuration(idleMs)}）`,
        });
        if (res.closed) closedProjects.push(projectId);
      }
    } catch (err) {
      log(`检查空闲 Worker 失败：${err.message}`);
    } finally {
      idleChecking = false;
      syncIdleTimer();
    }
    return closedProjects;
  }

  function resolveAdoptedIdleStartAt(project, entry, currentNow) {
    if (hasPendingTaskForProject(project)) return 0;
    const timeoutMs = getIdleTimeoutMs();
    const savedIdleAt = Number(entry.idleStartAt);
    if (Number.isFinite(savedIdleAt) && savedIdleAt > 0) {
      return Math.min(savedIdleAt, currentNow);
    }
    let lastFinishedAt = Number(entry.lastCompletion?.finishedAt) || 0;
    if (!lastFinishedAt) {
      for (let i = tasks.length - 1; i >= 0; i--) {
        const t = tasks[i];
        if (t?.project === project && Number(t.finishedAt) > lastFinishedAt) {
          lastFinishedAt = Number(t.finishedAt);
        }
      }
    }
    if (lastFinishedAt > 0 && lastFinishedAt <= currentNow) {
      if (timeoutMs <= 0 || currentNow - lastFinishedAt < timeoutMs) {
        return lastFinishedAt;
      }
    }
    return currentNow;
  }

  async function pollBusyWorkers() {
    if (closed) return;
    const now = Date.now();
    const submitConfirmMs = options.submitConfirmMs ?? 3500;
    const maxSubmitRetries = options.maxSubmitRetries ?? 2;
    const trustRetryMs = options.trustRetryMs ?? 2500;
    const humanPacing = options.humanPacing ?? (options.pollMs === undefined);
    for (const worker of workers.values()) {
      if (!worker.busy || !worker.target || !worker.taskId) continue;
      if (!worker.dispatchedAt) continue; // Still starting up
      const { taskId, target } = worker;
      const isCurrentTask = () => !closed && workers.get(worker.project) === worker && worker.taskId === taskId;
      const dead = await tmux.paneDead(target);
      if (!isCurrentTask()) continue;
      if (dead) {
        handleTurnDone({
          project: worker.project,
          taskId,
          status: 'failed',
          text: 'Worker tmux 窗口已意外退出',
          source: 'tmux-dead',
        });
        continue;
      }
      const screen = await tmux.capturePane(target, 120);
      if (!isCurrentTask() || !screen) continue;
      if (isTrustPrompt(screen) && !isIdleScreen(screen, worker.client)) {
        const trustState = worker.trustState || (worker.trustState = { attempts: 0, lastSentAt: 0 });
        if (trustState.attempts < 3 && (!trustState.lastSentAt || now - trustState.lastSentAt >= trustRetryMs)) {
          const keys = resolveTrustPromptKeys(screen);
          if (keys?.length) {
            trustState.lastSentAt = now;
            trustState.attempts += 1;
            for (const key of keys) {
              await tmux.sendKey(target, key).catch(() => {});
            }
            log(`已自动确认 Worker ${worker.windowName || worker.project} 目录信任提示`);
          }
        }
        worker.idleSince = 0;
        worker.idleScreen = '';
        continue;
      }
      if (worker.trustState?.attempts) {
        worker.trustState.attempts = 0;
        worker.trustState.lastSentAt = 0;
      }
      if (isFeedbackPrompt(screen)) {
        const dismissState = worker.feedbackState || (worker.feedbackState = { attempts: 0, lastSentAt: 0 });
        const sent = await dismissFeedbackPrompt(tmux, target, screen, dismissState, {
          retryMs: options.feedbackRetryMs ?? 1500,
        });
        if (sent) log(`已自动跳过 Worker ${worker.windowName || worker.project} 评分提示`);
        worker.idleSince = 0;
        worker.idleScreen = '';
        continue;
      }
      if (worker.feedbackState?.attempts) {
        worker.feedbackState.attempts = 0;
        worker.feedbackState.lastSentAt = 0;
      }
      if (worker.client === 'agy' && isAgyAgentView(screen)) {
        const avState = worker.agentViewState || (worker.agentViewState = { attempts: 0, lastSentAt: 0 });
        const sent = await dismissAgyAgentView(tmux, target, screen, avState, {
          retryMs: options.feedbackRetryMs ?? 1500,
        });
        if (sent) log(`检测到 Worker ${worker.windowName || worker.project} 处于 Agent View 分栏视图，已自动切回聊天视图`);
        worker.idleSince = 0;
        worker.idleScreen = '';
        continue;
      }
      if (worker.agentViewState?.attempts) {
        worker.agentViewState.attempts = 0;
        worker.agentViewState.lastSentAt = 0;
      }
      if (isBusyScreen(screen)) {
        worker.sawBusy = true;
        worker.submitConfirmed = true;
        worker.idleSince = 0;
        worker.idleScreen = '';
        continue;
      }
      const task = tasks.find(t => t.id === taskId);
      const sentPrompt = worker.lastSent || task?.request || '';
      if (!worker.submitConfirmed && hasUnsubmittedDraft(screen, worker.client, sentPrompt)) {
        worker.idleSince = 0;
        worker.idleScreen = '';
        const sinceLastAttempt = now - Math.max(worker.dispatchedAt, worker.lastSubmitRetryAt || 0);
        if (sinceLastAttempt >= submitConfirmMs) {
          if ((worker.submitRetries || 0) < maxSubmitRetries) {
            worker.submitRetries = (worker.submitRetries || 0) + 1;
            worker.lastSubmitRetryAt = now;
            await tmux.sendKey(target, 'Enter').catch(() => {});
            log(`Worker ${worker.project} (${worker.client}) 输入框残留未提交内容，补发 Enter (第 ${worker.submitRetries} 次)`);
          } else {
            handleTurnDone({
              project: worker.project,
              taskId,
              status: 'failed',
              text: `Worker (${worker.client}) 输入框残留未提交内容，补发 Enter ${worker.submitRetries} 次后仍未能提交，请用 space_worker inspect 检查窗口或重新派发`,
              source: 'submit-failed',
            });
          }
        }
        continue;
      }
      const idle = isIdleScreen(screen, worker.client);
      if (!idle) {
        worker.idleSince = 0;
        worker.idleScreen = '';
        continue;
      }

      const fallback = extractFallbackReplyDetails(worker.preScreen, screen, sentPrompt, {
        cwd: worker.cwd || task?.cwd,
      });
      const promptEchoed = hasSubmittedPromptEcho(worker.preScreen, screen, sentPrompt, worker.client);
      if (fallback.hasContent || promptEchoed) {
        worker.submitConfirmed = true;
      }

      if (!worker.submitConfirmed) {
        // Never mark a task succeeded while the pane sits on an empty startup/idle screen
        // with no busy indicator, no user prompt echo, and no meaningful output.
        worker.idleSince = 0;
        worker.idleScreen = '';
        const sinceLastAttempt = now - Math.max(worker.dispatchedAt, worker.lastSubmitRetryAt || 0);
        if (sinceLastAttempt < submitConfirmMs) continue;
        if (worker.client === 'codex' && !isReadyScreen(screen, 'codex') && sinceLastAttempt < (options.fallbackReadyMs ?? 12000)) {
          continue;
        }
        if ((worker.submitRetries || 0) < maxSubmitRetries && sentPrompt) {
          worker.submitRetries = (worker.submitRetries || 0) + 1;
          worker.preScreen = screen;
          worker.submittedAt = Date.now();
          worker.lastSubmitRetryAt = worker.submittedAt;
          try {
            await tmux.sendText(target, sentPrompt, buildSendOpts(worker.client, sentPrompt, humanPacing));
            if (!isCurrentTask()) continue;
            worker.lastSubmitRetryAt = Date.now();
            log(`Worker ${worker.project} (${worker.client}) 投递后仍停留在空闲初始状态，未检测到执行或回显，正在重试投递 (第 ${worker.submitRetries} 次)`);
          } catch (err) {
            if (!isCurrentTask()) continue;
            handleTurnDone({
              project: worker.project,
              taskId,
              status: 'failed',
              text: `Worker (${worker.client}) 重试投递失败：${err.message}`,
              source: 'submit-retry-error',
            });
          }
          continue;
        }
        handleTurnDone({
          project: worker.project,
          taskId,
          status: 'failed',
          text: `Worker (${worker.client}) 投递并重试 ${worker.submitRetries || 0} 次后仍停留在空闲初始状态，未检测到任务开始执行（已避免误判成功，请用 space_worker inspect 检查窗口或重新派发）`,
          source: 'submit-unconfirmed',
        });
        continue;
      }

      // Give native callbacks a short grace window before scraping the screen.
      const hasNativeHook = Boolean(NATIVE_SOURCES[worker.client]);
      if (hasNativeHook && !worker.sawBusy && !fallback.hasContent) {
        // Prompt was echoed, but no busy frame or reply has appeared yet; keep waiting.
        worker.idleSince = 0;
        worker.idleScreen = '';
        continue;
      }
      const minElapsed = worker.sawBusy ? 0 : (options.noBusyMinMs ?? 5000);
      const graceMs = hasNativeHook
        ? (options.nativeHookGraceMs ?? 2500)
        : (options.fallbackGraceMs ?? 2500);
      if (now - worker.dispatchedAt < minElapsed) continue;
      // Require the idle screen to stay unchanged for the full grace window so
      // active streaming, ticking timers, or scrolling tool output never trigger early completion.
      const stableSnapshot = visibleScreen(screen, 25);
      if (!worker.idleSince || worker.idleScreen !== stableSnapshot) {
        if (worker.idleSince && worker.idleScreen !== stableSnapshot && (fallback.hasContent || worker.sawBusy)) {
          worker.sawBusy = true;
        }
        worker.idleSince = now;
        worker.idleScreen = stableSnapshot;
        continue;
      }
      if (now - worker.idleSince < graceMs) continue;

      handleTurnDone({
        project: worker.project,
        taskId,
        status: 'succeeded',
        text: fallback.text,
        source: 'tmux-fallback',
      });
    }
    stopWatcherIfIdle();
  }

  // Unified send/dispatch: dynamically selects best CLI/model (or honors explicit override) and reuses warm Worker window when appropriate
  async function send({ project, text, request, client, model, taskType, complexity, newSession = false, sessionMode }) {
    const body = String(text ?? request ?? '').trim();
    const proj = findProject(project);
    if (!proj) throw new Error(`未找到项目 "${project}"，请先用 space_status 查看或注册项目`);
    if (!body) throw new Error('消息内容不能为空');

    const cfg = getConfig();
    const useNew = Boolean(newSession) || sessionMode === 'new';
    const existing = workers.get(proj.id);

    const forceAuto = client === 'auto';
    const defaultClient = cfg.workerDefaults?.client && cfg.workerDefaults.client !== 'auto'
      ? cfg.workerDefaults.client
      : null;
    const explicitClient = forceAuto ? null : (client || proj.client || defaultClient || null);
    const explicitModel = forceAuto
      ? undefined
      : (model !== undefined
          ? model
          : (proj.model !== undefined
              ? proj.model
              : (defaultClient ? cfg.workerDefaults?.model : undefined)));

    const selection = scheduler.selectModel({
      text: body,
      project: proj,
      taskType,
      complexity,
      explicitClient,
      explicitModel,
      existingWorker: existing,
      newSession: useNew,
    });

    const profileId = selection.profileId || `${selection.client}/${selection.model || 'default'}`;
    const explicit = selection.reason === 'explicit';
    const task = {
      id: formatTaskId(nextTaskSeq++),
      project: proj.id,
      cwd: proj.cwd,
      request: body,
      client: selection.client,
      model: selection.model,
      profileId,
      pool: selection.pool,
      taskType: selection.taskType,
      complexity: selection.complexity,
      routeReason: selection.reason,
      ...(selection.candidates ? { candidates: selection.candidates } : {}),
      newSession: useNew,
      state: 'queued',
      summary: null,
      windowName: `w-${proj.id}`.slice(0, 32),
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
    };
    // 纠正信号：同项目上一个自动选型的任务刚结束（或仍在跑）不久，用户就显式换了模型重派
    const prev = [...tasks].reverse().find(t => t.project === proj.id);
    const corrected = explicit && prev && prev.routeReason !== 'explicit' && prev.profileId && prev.profileId !== profileId &&
      (!prev.finishedAt || task.createdAt - prev.finishedAt <= CORRECTION_WINDOW_MS)
      ? prev : null;
    tasks.push(task);
    if (existing) existing.idleStartAt = 0;
    syncIdleTimer();
    persistTasks();
    recordEvent('task.created', {
      taskId: task.id,
      project: task.project,
      taskType: task.taskType,
      complexity: task.complexity,
      profileId,
      explicit,
      routeReason: task.routeReason,
      ...(selection.candidates ? { candidates: selection.candidates } : {}),
      request: body.slice(0, 120),
    });
    if (corrected) {
      recordEvent('task.corrected', {
        taskId: task.id,
        correctedTaskId: corrected.id,
        project: task.project,
        signal: 'model_override',
        from: corrected.profileId,
        to: profileId,
      });
    }
    void schedule();
    return {
      ok: true,
      taskId: task.id,
      project: task.project,
      client: task.client,
      model: task.model,
      profileId: task.profileId,
      ...(selection.label ? { modelLabel: selection.label } : {}),
      pool: task.pool,
      taskType: task.taskType,
      complexity: task.complexity,
      routeReason: task.routeReason,
      ...(selection.notes ? { notes: selection.notes } : {}),
      state: task.state,
    };
  }

  async function schedule() {
    if (scheduling || closed) return;
    scheduling = true;
    try {
      const cfg = getConfig();
      const maxWorkers = Number(cfg.maxWorkers || 3);
      for (const task of tasks) {
        if (task.state !== 'queued') continue;
        if (activeWorkersCount() >= maxWorkers) break;
        const existing = workers.get(task.project);
        if (existing?.busy) continue; // Same project runs serially
        void runTask(task);
      }
    } finally {
      scheduling = false;
    }
  }

  async function runTask(task) {
    const cfg = getConfig();
    const existing = workers.get(task.project);
    const worker = existing || {
      project: task.project,
      windowId: null,
      target: null,
      client: task.client,
      model: task.model,
      taskId: null,
      busy: false,
      starting: false,
      updating: false,
      idleStartAt: 0,
      idleClosing: false,
      dispatchedAt: 0,
      sawBusy: false,
      idleSince: 0,
      idleScreen: '',
      preScreen: '',
    };
    worker.busy = true;
    worker.starting = true;
    worker.updating = false;
    worker.idleStartAt = 0;
    worker.idleClosing = false;
    worker.taskId = task.id;
    worker.cwd = task.cwd;
    worker.windowName = task.windowName;
    worker.submittedAt = 0;
    worker.dispatchedAt = 0;
    worker.sawBusy = false;
    worker.submitConfirmed = false;
    worker.submitRetries = 0;
    worker.lastSubmitRetryAt = 0;
    worker.trustState = { attempts: 0, lastSentAt: 0 };
    worker.idleSince = 0;
    worker.idleScreen = '';
    workers.set(task.project, worker);
    syncIdleTimer();

    task.state = 'running';
    task.startedAt = Date.now();
    persistTasks();

    try {
      const needFreshWindow =
        task.newSession ||
        !worker.target ||
        worker.ready === false ||
        worker.client !== task.client ||
        worker.model !== task.model ||
        (await tmux.paneDead(worker.target));

      if (needFreshWindow) {
        if (task.client === 'codex' && configureCodex && !codexHooksEnsured) {
          try { ensureCodexHooksConfig(); codexHooksEnsured = true; } catch {}
        }
        worker.ready = false;
        worker.session = uid();
        worker.seenTurns = new Set();
        worker.injectedDecisionKeys = new Set();
        worker.lastNativeReplyAt = 0;
        worker.firstSubmittedAt = 0;
        worker.lastCompletion = null;
        let updateAttempted = false;
        let skipLogged = false;
        for (let launchAttempt = 0; launchAttempt < 2; launchAttempt++) {
          const { cmd, env } = buildWorkerLaunch(task.client, task.cwd, task.model, cfg.proxy, {
            LIGHTSPACE_ROLE: 'worker',
            LIGHTSPACE_SOCKET: socketPath,
            LIGHTSPACE_STATE: p.state,
            LIGHTSPACE_PROJECT: task.project,
            LIGHTSPACE_WORKER_SESSION: worker.session,
          }, cfg.noProxy);
          const win = await tmux.createWindow(cfg.tmuxSession, task.windowName, task.cwd, cmd, env);
          worker.windowId = win.windowId;
          worker.target = win.target;
          worker.client = task.client;
          worker.model = task.model;
          let detectedUpdate = null;
          try {
            await tmux.waitUntilReady(worker.target, task.client, {
              timeoutMs: options.startupTimeoutMs ?? 60000,
              pollMs: options.pollMs ?? 400,
              fallbackReadyMs: options.fallbackReadyMs ?? 12000,
              onUpdatePrompt: async info => {
                const updateCfg = clientUpdates.resolveConfig(task.client);
                if (updateAttempted) {
                  if (!skipLogged) {
                    skipLogged = true;
                    log(`Worker ${task.windowName} (${task.client}) 更新后仍出现更新菜单（${info.summary}），按 Escape 跳过继续执行`);
                  }
                  return 'skip';
                }
                if (!updateCfg.command || !updateCfg.enabled) {
                  if (!skipLogged) {
                    skipLogged = true;
                    const reason = updateCfg.command ? '已禁用自动更新' : '未配置自定义更新命令';
                    log(`检测到 ${task.client} 更新提示（${info.summary}），${reason}，按 Escape 跳过继续就绪`);
                  }
                  return 'skip';
                }
                detectedUpdate = info;
                return 'abort';
              },
            });
            break;
          } catch (err) {
            if (err?.code !== 'CLI_UPDATE_PROMPT' || !detectedUpdate || updateAttempted) throw err;
            // Close the unready window stuck on the update menu before running the updater.
            if (worker.windowId) {
              await tmux.killWindow(worker.windowId).catch(() => {});
              worker.windowId = null;
              worker.target = null;
            }
            worker.ready = false;
            if (closed || workers.get(task.project) !== worker || worker.taskId !== task.id) return;

            updateAttempted = true;
            skipLogged = false;
            worker.updating = true;
            let res;
            try {
              res = await clientUpdates.runUpdate(task.client, {
                trigger: 'auto',
                fromVersion: detectedUpdate.currentVersion,
                toVersion: detectedUpdate.latestVersion,
                project: task.project,
                taskId: task.id,
              });
            } finally {
              worker.updating = false;
            }
            task.clientUpdate = {
              client: task.client,
              status: res.ok ? 'succeeded' : 'failed',
              deduplicated: Boolean(res.deduplicated),
              fromVersion: detectedUpdate.currentVersion,
              toVersion: detectedUpdate.latestVersion,
              durationMs: res.durationMs ?? 0,
              exitCode: res.exitCode ?? null,
              ...(res.error ? { error: res.error } : {}),
            };
            persistTasks();
            if (closed || workers.get(task.project) !== worker || worker.taskId !== task.id) return;

            if (!res.ok) {
              const updateCfg = clientUpdates.resolveConfig(task.client);
              if (updateCfg.fallback === 'fail') {
                throw new Error(`${task.client} 自动更新失败：${res.error || `exit ${res.exitCode}`}`);
              }
              log(`${task.client} 自动更新失败（${res.error || `exit ${res.exitCode}`}），重新拉起 Worker 并按 Escape 跳过更新菜单继续执行任务 ${task.id}`);
            } else {
              const dedupNote = res.deduplicated ? '（复用并发更新）' : '';
              log(`${task.client} 自动更新完成${dedupNote}，重新拉起 Worker ${task.windowName} 续跑任务 ${task.id}`);
            }
          }
        }
        worker.ready = true;
      }

      // 按项目、任务类型与需求内容定向筛选少量高相关决定（热窗口内跳过已注入过的同版本条目；无相关项则不附带）
      let payload = task.request;
      if (!(worker.injectedDecisionKeys instanceof Set)) worker.injectedDecisionKeys = new Set();
      const projMeta = findProject(task.project);
      const decisions = getDecisionsPrompt(task.project, {
        project: task.project,
        projectDescription: projMeta?.description || '',
        text: task.request,
        taskType: task.taskType,
        complexity: task.complexity,
        client: task.client,
        model: task.model,
        excludeKeys: needFreshWindow ? [] : [...worker.injectedDecisionKeys],
      }) || { rev: 0, text: '' };
      if (Array.isArray(decisions.missingSummaryEn) && decisions.missingSummaryEn.length) {
        log(`Worker ${task.project} (${task.client}) 命中决定 ${decisions.missingSummaryEn.join('/')} 但缺少 summaryEn，已跳过避免混入中文`);
      }
      const usesTargetedKeys = Array.isArray(decisions.versionKeys);
      const shouldInject = usesTargetedKeys
        ? Boolean(decisions.text)
        : Boolean(decisions.text && (needFreshWindow || worker.decisionsRev !== decisions.rev));
      if (shouldInject) {
        payload = `${task.request}\n\n${decisions.text}`;
        task.decisionsInjected = true;
        if (Array.isArray(decisions.ids) && decisions.ids.length) {
          task.injectedDecisionIds = decisions.ids;
        }
        if (usesTargetedKeys) {
          for (const k of decisions.versionKeys) worker.injectedDecisionKeys.add(k);
        }
        persistTasks();
      }
      worker.decisionsRev = decisions.rev;
      worker.lastSent = payload;
      const humanPacing = options.humanPacing ?? (options.pollMs === undefined);
      if (humanPacing && needFreshWindow) {
        await new Promise(r => setTimeout(r, 250 + Math.floor(Math.random() * 400)));
        if (closed || workers.get(task.project) !== worker || worker.taskId !== task.id) return;
      }
      worker.preScreen = await tmux.capturePane(worker.target, 80);
      if (closed || workers.get(task.project) !== worker || worker.taskId !== task.id) return;
      if (isTrustPrompt(worker.preScreen) && !isIdleScreen(worker.preScreen, task.client)) {
        await tmux.waitUntilReady(worker.target, task.client, {
          timeoutMs: options.startupTimeoutMs ?? 60000,
          pollMs: options.pollMs ?? 400,
          fallbackReadyMs: options.fallbackReadyMs ?? 12000,
        });
        if (closed || workers.get(task.project) !== worker || worker.taskId !== task.id) return;
        worker.preScreen = await tmux.capturePane(worker.target, 80);
      }
      if (isFeedbackPrompt(worker.preScreen)) {
        const dismissDeadline = Date.now() + (options.feedbackDismissTimeoutMs ?? 5000);
        const dismissState = worker.feedbackState || (worker.feedbackState = { attempts: 0, lastSentAt: 0 });
        while (Date.now() < dismissDeadline && isFeedbackPrompt(worker.preScreen)) {
          const sent = await dismissFeedbackPrompt(tmux, worker.target, worker.preScreen, dismissState, {
            retryMs: options.feedbackRetryMs ?? 800,
          });
          if (sent) log(`已自动跳过 Worker ${task.windowName} 评分提示`);
          await new Promise(r => setTimeout(r, Math.min(options.pollMs ?? 200, 200)));
          if (closed || workers.get(task.project) !== worker || worker.taskId !== task.id) return;
          worker.preScreen = await tmux.capturePane(worker.target, 80);
        }
        if (!isFeedbackPrompt(worker.preScreen)) {
          dismissState.attempts = 0;
          dismissState.lastSentAt = 0;
        }
      }
      if (task.client === 'agy' && isAgyAgentView(worker.preScreen)) {
        const dismissDeadline = Date.now() + (options.feedbackDismissTimeoutMs ?? 5000);
        const avState = worker.agentViewState || (worker.agentViewState = { attempts: 0, lastSentAt: 0 });
        while (Date.now() < dismissDeadline && isAgyAgentView(worker.preScreen)) {
          const sent = await dismissAgyAgentView(tmux, worker.target, worker.preScreen, avState, {
            retryMs: options.feedbackRetryMs ?? 800,
          });
          if (sent) log(`检测到 Worker ${task.windowName} 处于 Agent View 分栏视图，已自动切回聊天视图`);
          await new Promise(r => setTimeout(r, Math.min(options.pollMs ?? 200, 200)));
          if (closed || workers.get(task.project) !== worker || worker.taskId !== task.id) return;
          worker.preScreen = await tmux.capturePane(worker.target, 80);
        }
        if (!isAgyAgentView(worker.preScreen)) {
          avState.attempts = 0;
          avState.lastSentAt = 0;
        }
      }
      // Set the boundary before sendText: a quick hook may arrive before sendText resolves.
      worker.submittedAt = Date.now();
      worker.firstSubmittedAt ||= worker.submittedAt;
      const sendOpts = buildSendOpts(task.client, payload, humanPacing);
      await tmux.sendText(worker.target, payload, sendOpts);
      if (worker.taskId !== task.id) return;
      worker.dispatchedAt = Date.now();
      worker.starting = false;
      ensureWatcher();
      onRuntimeChange();
      log(`已投递消息 ${task.id} 至 Worker ${task.windowName} (${task.client}/${task.model || 'default'}, ${task.routeReason || 'auto'})`);
    } catch (err) {
      if (worker.taskId !== task.id) return;
      worker.lastCompletion = null;
      task.state = 'failed';
      task.summary = `启动或投递 Worker 失败：${err.message}`;
      task.finishedAt = Date.now();
      worker.busy = false;
      worker.starting = false;
      worker.updating = false;
      worker.taskId = null;
      worker.dispatchedAt = 0;
      worker.idleStartAt = (worker.windowId && !hasPendingTaskForProject(task.project))
        ? (options.now ? nowFn() : task.finishedAt)
        : 0;
      persistTasks();
      recordEvent('task.finished', { taskId: task.id, project: task.project, state: 'failed', durationMs: 0, source: 'launch' });
      stopWatcherIfIdle();
      syncIdleTimer();
      onRuntimeChange();
      onWorkerReply({ type: 'task.failed', project: task.project, status: 'failed', text: task.summary, task });
      void schedule();
    } finally {
      if (worker.taskId === task.id) {
        worker.starting = false;
        worker.updating = false;
      }
    }
  }

  function handleTurnDone({ project, taskId, status = 'succeeded', text = '', summary = '', source = 'native', workerSession, turnId, replyAt }) {
    if (closed) return { ignored: true };
    let task = tasks.find(t => t.id === (taskId || workers.get(project)?.taskId) && t.state === 'running');
    // An explicit task ID is authoritative; never apply a stale callback to the next task.
    if (taskId && (!task || (project && project !== task.project))) return { ignored: true };
    const worker = workers.get(task?.project || project);
    const body = typeof (text || summary) === 'string' ? (text || summary).trim() : '';
    const isNative = Object.values(NATIVE_SOURCES).includes(source);
    if (isNative) {
      if (!worker?.firstSubmittedAt || worker.session !== workerSession || NATIVE_SOURCES[worker.client] !== source) {
        return { ignored: true };
      }
      const identified = typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 1024;
      const dated = Number.isSafeInteger(replyAt) && replyAt > 0;
      // agy transcripts can round timestamps down to the second.
      const boundary = ts => source === 'agy-hook' ? Math.floor(ts / 1000) * 1000 : ts;
      if (dated && (replyAt < boundary(worker.firstSubmittedAt) || replyAt < worker.lastNativeReplyAt)) return { ignored: true };
      if (identified) {
        if (worker.seenTurns.has(turnId)) return { ignored: true };
        worker.seenTurns.add(turnId);
        if (worker.seenTurns.size > TURN_HISTORY_LIMIT) worker.seenTurns.delete(worker.seenTurns.values().next().value);
        if (dated) worker.lastNativeReplyAt = replyAt;
      }

      const previous = worker.lastCompletion;
      // A late native hook for a turn already reported by the screen fallback is not a new notification.
      if (previous?.source === 'tmux-fallback' && (!dated || replyAt <= previous.finishedAt)) return { ignored: true };
      if (task && (!worker.submittedAt || (dated && replyAt < boundary(worker.submittedAt)))) task = null;
      if (!task) {
        // Only a new, real assistant reply from the current window may bypass the task state machine.
        if (taskId || !previous || !identified || !dated || status !== 'succeeded' || !body) return { ignored: true };
        log(`收到 Worker ${project} 后续回复 (${source})`);
        onWorkerReply({ type: 'worker.followup', project, status, text: body, taskId: previous.taskId });
        return { ok: true, followup: true };
      }
      if (!body) return { ignored: true };
    }
    if (!task) return { ignored: true };

    const normalized = ['succeeded', 'failed', 'blocked', 'waiting'].includes(status) ? status : 'succeeded';
    const replyText = body || '(无内容)';
    task.state = normalized;
    task.summary = replyText;
    task.finishedAt = Date.now();

    const durationMs = task.startedAt ? Math.max(0, task.finishedAt - task.startedAt) : 0;
    if (detectRateLimitError(replyText)) {
      scheduler.markRateLimited({ client: task.client, model: task.model, pool: task.pool });
    } else if (normalized !== 'cancelled') {
      scheduler.recordUsage({
        client: task.client,
        model: task.model,
        pool: task.pool,
        complexity: task.complexity || 'medium',
        durationMs,
      });
    }

    if (worker && worker.taskId === task.id) {
      worker.lastCompletion = source === 'tmux-dead' ? null : { taskId: task.id, finishedAt: task.finishedAt, source };
      worker.busy = false;
      worker.starting = false;
      worker.updating = false;
      worker.taskId = null;
      worker.dispatchedAt = 0;
      worker.sawBusy = false;
      worker.idleSince = 0;
      worker.idleScreen = '';
      worker.idleStartAt = (source !== 'tmux-dead' && worker.windowId && !hasPendingTaskForProject(task.project))
        ? (options.now ? nowFn() : task.finishedAt)
        : 0;
    }

    persistTasks();
    recordEvent('task.finished', { taskId: task.id, project: task.project, state: normalized, durationMs, source });
    stopWatcherIfIdle();
    syncIdleTimer();
    onRuntimeChange();
    log(`收到 Worker ${task.project} 回合回复 (${source}, ${normalized})`);
    onWorkerReply({ type: `task.${normalized}`, project: task.project, status: normalized, text: replyText, task });
    void schedule();
    return { ok: true, taskId: task.id, state: task.state };
  }

  async function controlWorker(project, { action = 'inspect', key, lines = 40 } = {}) {
    const proj = findProject(project);
    const id = proj?.id || project;
    const worker = workers.get(id);

    if (action === 'inspect') {
      if (!worker?.target) return { project: id, alive: false, screen: '' };
      const dead = await tmux.paneDead(worker.target);
      const screen = dead ? '' : await tmux.capturePane(worker.target, Math.max(lines * 2, 120));
      return {
        project: id,
        alive: !dead,
        busy: worker.busy,
        taskId: worker.taskId,
        client: worker.client,
        model: worker.model,
        idle: !dead && isIdleScreen(screen, worker.client),
        screen: visibleScreen(screen, lines),
      };
    }

    if (action === 'key') {
      if (!worker?.target || (await tmux.paneDead(worker.target))) {
        throw new Error(`项目 ${id} 当前没有运行中的 Worker 窗口`);
      }
      if (!key) throw new Error('action=key 需要提供 key 参数');
      await tmux.sendKey(worker.target, key);
      return { ok: true, project: id, key };
    }

    if (action === 'cancel') {
      const task = worker?.taskId ? tasks.find(t => t.id === worker.taskId) : null;
      if (worker?.target) {
        worker.lastCompletion = null;
        await tmux.sendKey(worker.target, 'Escape').catch(() => {});
        await tmux.sendKey(worker.target, 'C-c').catch(() => {});
        worker.busy = false;
        worker.starting = false;
        worker.updating = false;
        worker.taskId = null;
        worker.dispatchedAt = 0;
      }
      if (task && !TERMINAL_TASK_STATES.has(task.state)) {
        task.state = 'cancelled';
        task.summary = '已取消';
        task.finishedAt = Date.now();
        persistTasks();
        recordEvent('task.finished', { taskId: task.id, project: task.project, state: 'cancelled', source: 'cancel' });
      }
      if (worker) {
        worker.idleStartAt = (worker.windowId && !hasPendingTaskForProject(id))
          ? nowFn()
          : 0;
      }
      stopWatcherIfIdle();
      syncIdleTimer();
      onRuntimeChange();
      void schedule();
      return { ok: true, project: id, cancelledTaskId: task?.id || null };
    }

    if (action === 'close') {
      return closeWorkerEntry(id, worker, { reason: 'close' });
    }

    throw new Error(`未知 action：${action}（可选 inspect / key / cancel / close）`);
  }

  function exportRuntime() {
    return [...workers.values()]
      .filter(w => w && w.project && (w.windowId || w.target))
      .map(w => ({
        project: w.project,
        windowId: w.windowId || null,
        target: w.target || null,
        windowName: `w-${w.project}`.slice(0, 32),
        client: w.client || 'agy',
        model: w.model ?? null,
        session: w.session || null,
        busy: Boolean(w.busy),
        taskId: w.taskId || null,
        idleStartAt: w.busy ? 0 : (Number(w.idleStartAt) || 0),
        submittedAt: w.submittedAt || 0,
        firstSubmittedAt: w.firstSubmittedAt || 0,
        dispatchedAt: w.dispatchedAt || 0,
        sawBusy: Boolean(w.sawBusy),
        lastNativeReplyAt: w.lastNativeReplyAt || 0,
        lastCompletion: w.lastCompletion || null,
        decisionsRev: w.decisionsRev ?? 0,
        injectedDecisionKeys: w.injectedDecisionKeys instanceof Set ? [...w.injectedDecisionKeys].slice(-64) : [],
        lastSent: typeof w.lastSent === 'string' ? w.lastSent.slice(0, 4000) : '',
        seenTurns: w.seenTurns instanceof Set ? [...w.seenTurns].slice(-TURN_HISTORY_LIMIT) : [],
      }));
  }

  function adoptRuntime(savedWorkers = [], liveWindows = []) {
    if (!Array.isArray(savedWorkers) || !savedWorkers.length) return [];
    const alive = (liveWindows || []).filter(w => w && !w.dead);
    const byId = new Map(alive.map(w => [w.windowId, w]));
    const byName = new Map(alive.map(w => [w.name, w]));
    const adopted = [];

    for (const entry of savedWorkers) {
      if (!entry?.project) continue;
      const expectedName = entry.windowName || `w-${entry.project}`.slice(0, 32);
      let win = entry.windowId ? byId.get(entry.windowId) : null;
      if (win && win.name !== expectedName) win = null;
      if (!win) win = byName.get(expectedName) || null;
      if (!win) continue;

      const runningTask = entry.taskId
        ? tasks.find(t => t.id === entry.taskId && t.project === entry.project && t.state === 'running')
        : null;
      const busy = Boolean(runningTask);
      const worker = {
        project: entry.project,
        windowId: win.windowId,
        target: win.windowId || entry.target,
        client: entry.client || runningTask?.client || 'agy',
        model: entry.model ?? runningTask?.model ?? null,
        session: entry.session || uid(),
        seenTurns: new Set(Array.isArray(entry.seenTurns) ? entry.seenTurns : []),
        lastNativeReplyAt: Number(entry.lastNativeReplyAt) || 0,
        firstSubmittedAt: Number(entry.firstSubmittedAt) || 0,
        submittedAt: Number(entry.submittedAt) || 0,
        lastCompletion: entry.lastCompletion || null,
        decisionsRev: Number(entry.decisionsRev) || 0,
        injectedDecisionKeys: new Set(Array.isArray(entry.injectedDecisionKeys) ? entry.injectedDecisionKeys : []),
        lastSent: entry.lastSent || runningTask?.request || '',
        taskId: busy ? runningTask.id : null,
        busy,
        starting: false,
        updating: false,
        idleClosing: false,
        idleStartAt: busy ? 0 : resolveAdoptedIdleStartAt(entry.project, entry, nowFn()),
        ready: true,
        cwd: runningTask?.cwd || findProject(entry.project)?.cwd || '',
        windowName: expectedName,
        dispatchedAt: busy ? (Number(entry.dispatchedAt) || runningTask.startedAt || Date.now()) : 0,
        sawBusy: busy ? Boolean(entry.sawBusy) : false,
        submitConfirmed: busy,
        submitRetries: 0,
        lastSubmitRetryAt: 0,
        idleSince: 0,
        idleScreen: '',
        preScreen: '',
      };
      workers.set(entry.project, worker);
      adopted.push(entry.project);
      log(`已认领 Worker 窗口 ${expectedName} (${worker.client}/${worker.model || 'default'}${busy ? `, 运行中 ${worker.taskId}` : ''})`);
    }

    if (activeWorkersCount() > 0) ensureWatcher();
    syncIdleTimer();
    if (tasks.some(t => t.state === 'queued')) void schedule();
    return adopted;
  }

  // 启动对账：认领完存活窗口后，仍处于 running 却没有 Worker 承载的任务
  // （冷启动 tmux 会话重建、窗口已消失等）标记为失败，避免任务列表一直计时。
  function reconcileOrphanTasks() {
    const orphaned = [];
    const now = Date.now();
    for (const task of tasks) {
      if (task.state !== 'running') continue;
      const worker = workers.get(task.project);
      if (worker && worker.busy && worker.taskId === task.id) continue;
      task.state = 'failed';
      task.summary = '服务重启时 Worker 窗口已不存在，任务被中断（可重新派发）';
      task.finishedAt = now;
      task.interrupted = true;
      orphaned.push(task);
    }
    if (!orphaned.length) return [];
    persistTasks();
    for (const task of orphaned) {
      recordEvent('task.finished', { taskId: task.id, project: task.project, state: 'failed', durationMs: now - (task.startedAt || now), source: 'restart' });
      log(`任务 ${task.id} (${task.project}) 的 Worker 已不存在，已标记为中断失败`);
      onWorkerReply({ type: 'task.failed', project: task.project, status: 'failed', text: task.summary, task });
    }
    onRuntimeChange();
    return orphaned.map(t => t.id);
  }

  function detachAll() {
    closed = true;
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    stopIdleTimer();
  }

  async function cancelTask(taskId) {
    const task = tasks.find(t => t.id === taskId);
    if (!task) throw new Error(`未找到任务：${taskId}`);
    if (['succeeded', 'failed', 'cancelled'].includes(task.state)) return task;
    await controlWorker(task.project, { action: 'cancel' });
    return task;
  }

  function listTasks(limit = 20) {
    return tasks.slice(-limit);
  }

  function getTask(taskId) {
    return tasks.find(t => t.id === taskId) || null;
  }

  function listWorkers() {
    return [...workers.values()].map(w => ({
      project: w.project,
      windowId: w.windowId,
      client: w.client,
      model: w.model,
      busy: w.busy,
      taskId: w.taskId,
      idleStartAt: w.busy ? 0 : (Number(w.idleStartAt) || 0),
    }));
  }

  async function closeAll() {
    closed = true;
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    stopIdleTimer();
    for (const w of workers.values()) {
      if (w.windowId) await tmux.killWindow(w.windowId).catch(() => {});
    }
    workers.clear();
  }

  return {
    send,
    dispatch: send,
    handleTurnDone,
    handleReport: handleTurnDone,
    controlWorker,
    inspectWorker: (project, lines) => controlWorker(project, { action: 'inspect', lines }),
    cancelTask,
    listTasks,
    getTask,
    listWorkers,
    checkIdleWorkers,
    syncIdleTimer,
    exportRuntime,
    adoptRuntime,
    reconcileOrphanTasks,
    detachAll,
    closeAll,
  };
}
