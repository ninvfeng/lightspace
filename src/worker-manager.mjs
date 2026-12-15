import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync, cleanEnv, CLAUDE_UNSET_ENV_KEYS, DEFAULT_NO_PROXY, findBin, mergeNoProxy, paths, privateDir, ROOT, uid } from './runtime.mjs';
import { createModelScheduler, detectRateLimitError } from './model-scheduler.mjs';
import { CORRECTION_WINDOW_MS } from './events.mjs';
import { dismissFeedbackPrompt, isBusyScreen, isFeedbackPrompt, isIdleScreen, visibleScreen } from './tmux.mjs';

const NATIVE_SOURCES = { agy: 'agy-hook', pi: 'pi-ext', claude: 'claude-hook' };
const TURN_HISTORY_LIMIT = 256;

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
  if (client === 'agy') {
    const bin = process.env.LIGHTSPACE_AGY_BIN || findBin('agy');
    const settings = JSON.stringify({ trustedWorkspaces: [cwd], statusLine: { enabled: false } });
    const args = [
      ...(model ? ['--model', model.replace(/^agy\//, '')] : []),
      '--dangerously-skip-permissions',
      '--settings', settings,
    ];
    return { cmd: [bin, ...args], env };
  }
  if (client === 'codebuddy') {
    const bin = process.env.LIGHTSPACE_CODEBUDDY_BIN || findBin('codebuddy');
    const args = [...(model ? ['--model', model.replace(/^codebuddy\//, '')] : []), '-y'];
    return { cmd: [bin, ...args], env };
  }
  if (client === 'claude') {
    // Inherit configured HTTP(S) proxy if set; leave direct otherwise.
    // clearing relay & parent-session markers both in env object and via `env -u` against tmux server inheritance.
    for (const key of CLAUDE_UNSET_ENV_KEYS) delete env[key];
    env.IS_SANDBOX = '1';
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    const bin = process.env.LIGHTSPACE_CLAUDE_BIN || findBin('claude');
    const hookCommand = [process.execPath, join(ROOT, 'src', 'claude-worker-hook.mjs')]
      .map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
    // Per-worker settings: do not register a global hook or modify project settings.
    const settings = JSON.stringify({ hooks: { Stop: [{ hooks: [{
      type: 'command', command: hookCommand, timeout: 12,
    }] }] } });
    const args = [...(model ? ['--model', model.replace(/^claude\//, '')] : []),
      '--dangerously-skip-permissions', '--settings', settings];
    const unsetArgs = CLAUDE_UNSET_ENV_KEYS.flatMap(k => ['-u', k]);
    return { cmd: ['env', ...unsetArgs, bin, ...args], env };
  }
  if (client === 'pi') {
    const bin = process.env.LIGHTSPACE_PI_BIN || findBin('pi');
    const extPath = join(ROOT, 'src', 'pi-worker-ext.mjs');
    const args = [
      '--no-extensions',
      '-e', extPath,
      ...(model ? ['--model', model] : []),
    ];
    return { cmd: [bin, ...args], env };
  }
  throw new Error(`不支持的 Worker 客户端：${client}（可选 agy / codebuddy / claude / pi）`);
}

function extractFallbackReply(beforeScreen, afterScreen, promptText) {
  const beforeLines = new Set(
    visibleScreen(beforeScreen, 40).split('\n').map(l => l.trim()).filter(Boolean),
  );
  const promptHead = String(promptText || '').trim().split('\n')[0]?.slice(0, 40) || '';
  // 投递内容（含注入的「已拍板决定」前缀）回显在屏幕上的行不算回复
  const sentLines = new Set(String(promptText || '').split('\n').map(l => l.trim()).filter(l => l.length >= 6));
  const afterLines = visibleScreen(afterScreen, 35)
    .split('\n')
    .map(l => l.trim())
    .filter(l =>
      l &&
      !beforeLines.has(l) &&
      !/^[─-]{8,}$/.test(l) &&
      !sentLines.has(l) &&
      !l.includes('? for shortcuts') &&
      !l.includes('bypass permissions on') &&
      !/^[>❯]\s*(?:↵\s*send)?$/.test(l) &&
      !/^[>❯]\s+.+\s+↵\s*send$/.test(l) &&
      !/^\d+(?:\.\d+)?%\/\d+k\b/.test(l) &&
      (!promptHead || !l.includes(promptHead)),
    );
  const text = afterLines.slice(-15).join('\n').trim();
  return text || '(Worker 已完成当前回合，可用 space_worker inspect 查看完整输出)';
}

export function createWorkerManager(options = {}) {
  const tmux = options.tmux;
  const getConfig = options.getConfig;
  const socketPath = options.socketPath;
  const onWorkerReply = options.onWorkerReply || options.onTaskEvent || (() => {});
  const onRuntimeChange = options.onRuntimeChange || (() => {});
  const log = options.log || (() => {});
  const scheduler = options.scheduler || createModelScheduler({ getConfig, log });
  const eventLog = options.eventLog || { append: () => {} };
  const getDecisionsPrompt = options.getDecisionsPrompt || (() => ({ rev: 0, text: '' }));
  const recordEvent = (type, data) => { try { eventLog.append(type, data); } catch {} };
  const p = paths();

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

  // projectId -> { project, windowId, target, client, model, taskId, busy, dispatchedAt, sawBusy, idleSince, preScreen }
  const workers = new Map();
  let scheduling = false;
  let closed = false;
  let watchTimer = null;
  let polling = false;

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

  async function pollBusyWorkers() {
    if (closed) return;
    const now = Date.now();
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
      if (isBusyScreen(screen)) {
        worker.sawBusy = true;
        worker.idleSince = 0;
        worker.idleScreen = '';
        continue;
      }
      const idle = isIdleScreen(screen, worker.client);
      if (!idle) {
        worker.idleSince = 0;
        worker.idleScreen = '';
        continue;
      }
      // Give native callbacks a short grace window before scraping the screen.
      const hasNativeHook = Boolean(NATIVE_SOURCES[worker.client]);
      const minElapsed = worker.sawBusy ? 0 : (options.noBusyMinMs ?? 5000);
      const graceMs = hasNativeHook
        ? (options.nativeHookGraceMs ?? 2500)
        : (options.fallbackGraceMs ?? 2500);
      if (now - worker.dispatchedAt < minElapsed) continue;
      // Require the idle screen to stay unchanged for the full grace window so
      // active streaming, ticking timers, or scrolling tool output never trigger early completion.
      const stableSnapshot = visibleScreen(screen, 25);
      if (!worker.idleSince || worker.idleScreen !== stableSnapshot) {
        if (worker.idleSince && worker.idleScreen !== stableSnapshot) {
          worker.sawBusy = true;
        }
        worker.idleSince = now;
        worker.idleScreen = stableSnapshot;
        continue;
      }
      if (now - worker.idleSince < graceMs) continue;

      const task = tasks.find(t => t.id === taskId);
      const text = extractFallbackReply(worker.preScreen, screen, worker.lastSent || task?.request);
      handleTurnDone({
        project: worker.project,
        taskId,
        status: 'succeeded',
        text,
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
      dispatchedAt: 0,
      sawBusy: false,
      idleSince: 0,
      idleScreen: '',
      preScreen: '',
    };
    worker.busy = true;
    worker.taskId = task.id;
    worker.submittedAt = 0;
    worker.dispatchedAt = 0;
    worker.sawBusy = false;
    worker.idleSince = 0;
    worker.idleScreen = '';
    workers.set(task.project, worker);

    task.state = 'running';
    task.startedAt = Date.now();
    persistTasks();

    try {
      const needFreshWindow =
        task.newSession ||
        !worker.target ||
        worker.client !== task.client ||
        worker.model !== task.model ||
        (await tmux.paneDead(worker.target));

      if (needFreshWindow) {
        worker.session = uid();
        worker.seenTurns = new Set();
        worker.lastNativeReplyAt = 0;
        worker.firstSubmittedAt = 0;
        worker.lastCompletion = null;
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
        await tmux.waitUntilReady(worker.target, task.client, {
          timeoutMs: options.startupTimeoutMs ?? 60000,
          pollMs: options.pollMs ?? 400,
          fallbackReadyMs: options.fallbackReadyMs ?? 12000,
        });
      }

      // 新会话或「已拍板决定」有变化时，把本项目 + 全局决定附在任务前面（热窗口不重复注入）
      let payload = task.request;
      const decisions = getDecisionsPrompt(task.project) || { rev: 0, text: '' };
      if (decisions.text && (needFreshWindow || worker.decisionsRev !== decisions.rev)) {
        payload = `${decisions.text}\n\n---\n${task.request}`;
        task.decisionsInjected = true;
      }
      worker.decisionsRev = decisions.rev;
      worker.lastSent = payload;
      worker.preScreen = await tmux.capturePane(worker.target, 80);
      if (closed || workers.get(task.project) !== worker || worker.taskId !== task.id) return;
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
      // Set the boundary before sendText: a quick hook may arrive before sendText resolves.
      worker.submittedAt = Date.now();
      worker.firstSubmittedAt ||= worker.submittedAt;
      await tmux.sendText(worker.target, payload, { submit: true });
      if (worker.taskId !== task.id) return;
      worker.dispatchedAt = Date.now();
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
      worker.taskId = null;
      worker.dispatchedAt = 0;
      persistTasks();
      recordEvent('task.finished', { taskId: task.id, project: task.project, state: 'failed', durationMs: 0, source: 'launch' });
      stopWatcherIfIdle();
      onWorkerReply({ type: 'task.failed', project: task.project, status: 'failed', text: task.summary, task });
      void schedule();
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
      worker.taskId = null;
      worker.dispatchedAt = 0;
      worker.sawBusy = false;
      worker.idleSince = 0;
      worker.idleScreen = '';
    }

    persistTasks();
    recordEvent('task.finished', { taskId: task.id, project: task.project, state: normalized, durationMs, source });
    stopWatcherIfIdle();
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
        worker.taskId = null;
        worker.dispatchedAt = 0;
      }
      if (task && !['succeeded', 'failed', 'cancelled'].includes(task.state)) {
        task.state = 'cancelled';
        task.summary = '已取消';
        task.finishedAt = Date.now();
        persistTasks();
        recordEvent('task.finished', { taskId: task.id, project: task.project, state: 'cancelled', source: 'cancel' });
      }
      stopWatcherIfIdle();
      void schedule();
      return { ok: true, project: id, cancelledTaskId: task?.id || null };
    }

    if (action === 'close') {
      if (worker?.windowId) await tmux.killWindow(worker.windowId).catch(() => {});
      const task = worker?.taskId ? tasks.find(t => t.id === worker.taskId) : null;
      if (task && task.state === 'running') {
        task.state = 'cancelled';
        task.summary = 'Worker 窗口已关闭';
        task.finishedAt = Date.now();
        persistTasks();
        recordEvent('task.finished', { taskId: task.id, project: task.project, state: 'cancelled', source: 'close' });
      }
      workers.delete(id);
      stopWatcherIfIdle();
      onRuntimeChange();
      void schedule();
      return { ok: true, project: id, closed: true };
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
        submittedAt: w.submittedAt || 0,
        firstSubmittedAt: w.firstSubmittedAt || 0,
        dispatchedAt: w.dispatchedAt || 0,
        sawBusy: Boolean(w.sawBusy),
        lastNativeReplyAt: w.lastNativeReplyAt || 0,
        lastCompletion: w.lastCompletion || null,
        decisionsRev: w.decisionsRev ?? 0,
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
        lastSent: entry.lastSent || runningTask?.request || '',
        taskId: busy ? runningTask.id : null,
        busy,
        dispatchedAt: busy ? (Number(entry.dispatchedAt) || runningTask.startedAt || Date.now()) : 0,
        sawBusy: busy ? Boolean(entry.sawBusy) : false,
        idleSince: 0,
        idleScreen: '',
        preScreen: '',
      };
      workers.set(entry.project, worker);
      adopted.push(entry.project);
      log(`已认领 Worker 窗口 ${expectedName} (${worker.client}/${worker.model || 'default'}${busy ? `, 运行中 ${worker.taskId}` : ''})`);
    }

    if (activeWorkersCount() > 0) ensureWatcher();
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
    }));
  }

  async function closeAll() {
    closed = true;
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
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
    exportRuntime,
    adoptRuntime,
    reconcileOrphanTasks,
    detachAll,
    closeAll,
  };
}
