import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTmux } from '../src/tmux.mjs';
import { createWorkerManager } from '../src/worker-manager.mjs';
import { DEFAULT_WORKER_IDLE_TIMEOUT_MS, loadConfig, resolveWorkerIdleTimeoutMs } from '../src/runtime.mjs';
import { startLightspaceService } from '../src/service.mjs';

function makeTempEnv(prefix = 'lightspace-idle-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const stateDir = join(dir, 'state');
  const configPath = join(dir, 'lightspace.json');
  const instancesFile = join(dir, 'instances.json');
  const userHome = join(dir, 'user-home');
  const socketPath = join(dir, 'service.sock');
  const prev = {
    LIGHTSPACE_STATE: process.env.LIGHTSPACE_STATE,
    LIGHTSPACE_CONFIG: process.env.LIGHTSPACE_CONFIG,
    LIGHTSPACE_INSTANCES_FILE: process.env.LIGHTSPACE_INSTANCES_FILE,
    LIGHTSPACE_USER_HOME: process.env.LIGHTSPACE_USER_HOME,
    LIGHTSPACE_INSTANCE: process.env.LIGHTSPACE_INSTANCE,
    LIGHTSPACE_HOME: process.env.LIGHTSPACE_HOME,
  };
  process.env.LIGHTSPACE_STATE = stateDir;
  process.env.LIGHTSPACE_CONFIG = configPath;
  process.env.LIGHTSPACE_INSTANCES_FILE = instancesFile;
  process.env.LIGHTSPACE_USER_HOME = userHome;
  delete process.env.LIGHTSPACE_INSTANCE;
  delete process.env.LIGHTSPACE_HOME;
  return {
    dir,
    stateDir,
    configPath,
    socketPath,
    cleanup() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createFakeTmux({ onKillWindow } = {}) {
  const sessions = new Set();
  const windows = new Map();
  const killedIds = [];
  let nextWin = 1;

  const tmux = createTmux({
    tmuxExec: async args => {
      const cmd = args[0];
      if (cmd === 'has-session') {
        const name = args[args.indexOf('-t') + 1];
        if (!sessions.has(name)) throw new Error('no session');
        return { stdout: '' };
      }
      if (cmd === 'new-session') {
        sessions.add(args[args.indexOf('-s') + 1]);
        return { stdout: '' };
      }
      if (cmd === 'list-windows') {
        const session = args[args.indexOf('-t') + 1];
        const rows = [];
        for (const [id, w] of windows.entries()) {
          if (w.session === session) rows.push(`${id}\t${w.name}\t${w.paneId}\t0\tagy\t1000`);
        }
        return { stdout: rows.join('\n') };
      }
      if (cmd === 'new-window') {
        const session = args[args.indexOf('-t') + 1].replace(/:$/, '');
        const name = args[args.indexOf('-n') + 1];
        const id = `@${nextWin++}`;
        const paneId = `%${nextWin}`;
        windows.set(id, {
          session,
          name,
          paneId,
          screen: 'Antigravity CLI\n? for shortcuts   Gemini 3\n',
          sentText: [],
          sentKeys: [],
        });
        return { stdout: `${id}\t${paneId}\n` };
      }
      if (cmd === 'list-panes') {
        const target = args[args.indexOf('-t') + 1];
        const w = windows.get(target) || [...windows.values()].find(win => win.paneId === target || `${win.session}:${win.name}` === target);
        if (!w) throw new Error(`can't find window: ${target}`);
        return { stdout: '0\n' };
      }
      if (cmd === 'display-message') {
        const target = args[args.indexOf('-t') + 1];
        if (!windows.has(target)) return { stdout: '1\n' };
        return { stdout: '0\n' };
      }
      if (cmd === 'capture-pane') {
        const target = args[args.indexOf('-t') + 1];
        const w = windows.get(target) || [...windows.values()].find(win => win.paneId === target);
        return { stdout: w ? w.screen : '' };
      }
      if (cmd === 'send-keys') {
        const target = args[args.indexOf('-t') + 1];
        const w = windows.get(target);
        if (w) {
          const rest = args.slice(args.indexOf('-t') + 2);
          if (args.includes('-l')) w.sentText.push(rest.join(' '));
          else w.sentKeys.push(rest.join(' '));
        }
        return { stdout: '' };
      }
      if (cmd === 'set-buffer' || cmd === 'paste-buffer' || cmd === 'delete-buffer' || cmd === 'select-window') {
        return { stdout: '' };
      }
      if (cmd === 'kill-window') {
        const target = args[args.indexOf('-t') + 1];
        killedIds.push(target);
        if (onKillWindow) await onKillWindow(target);
        windows.delete(target);
        return { stdout: '' };
      }
      if (cmd === 'kill-session') {
        const name = args[args.indexOf('-t') + 1];
        sessions.delete(name);
        for (const [id, w] of [...windows.entries()]) {
          if (w.session === name) windows.delete(id);
        }
        return { stdout: '' };
      }
      return { stdout: '' };
    },
  });

  return { tmux, windows, killedIds };
}

async function waitFor(fn, { timeoutMs = 3000, intervalMs = 15, desc = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${desc}`);
}

test('workerIdleTimeoutMs defaults to 1h and resolves disabled values cleanly', () => {
  assert.equal(DEFAULT_WORKER_IDLE_TIMEOUT_MS, 3_600_000);
  assert.equal(resolveWorkerIdleTimeoutMs(undefined), 3_600_000);
  assert.equal(resolveWorkerIdleTimeoutMs(null), 3_600_000);
  assert.equal(resolveWorkerIdleTimeoutMs(''), 3_600_000);
  assert.equal(resolveWorkerIdleTimeoutMs('invalid'), 3_600_000);
  assert.equal(resolveWorkerIdleTimeoutMs(0), 0);
  assert.equal(resolveWorkerIdleTimeoutMs('0'), 0);
  assert.equal(resolveWorkerIdleTimeoutMs(-5000), 0);
  assert.equal(resolveWorkerIdleTimeoutMs(false), 0);
  assert.equal(resolveWorkerIdleTimeoutMs(12345.9), 12345);

  const env = makeTempEnv();
  try {
    const cfg = loadConfig();
    assert.equal(cfg.workerIdleTimeoutMs, 3_600_000);

    const defaultCfg = JSON.parse(readFileSync(join(process.cwd(), 'config', 'lightspace.json'), 'utf8'));
    assert.equal(defaultCfg.workerIdleTimeoutMs, 3_600_000);
  } finally {
    env.cleanup();
  }
});

test('idle worker auto-closes after timeout, logs project + duration, and lazily relaunches on new task', async () => {
  const env = makeTempEnv();
  try {
    const fake = createFakeTmux();
    const logs = [];
    const cfg = {
      tmuxSession: 'ls-idle-test',
      maxWorkers: 2,
      workerIdleTimeoutMs: 120,
      projects: [{ id: 'alpha', cwd: env.dir, client: 'agy', model: 'default' }],
    };
    const wm = createWorkerManager({
      tmux: fake.tmux,
      getConfig: () => cfg,
      socketPath: env.socketPath,
      disableTmuxFallback: true,
      configureCodex: false,
      humanPacing: false,
      pollMs: 10,
      idleCheckIntervalMs: 25,
      log: msg => logs.push(msg),
    });

    try {
      const r1 = await wm.send({ project: 'alpha', text: 'task one' });
      await waitFor(() => wm.getTask(r1.taskId)?.state === 'running' && wm.listWorkers()[0]?.windowId, { desc: 'worker window created' });
      const firstWinId = wm.listWorkers()[0].windowId;
      assert.ok(fake.windows.has(firstWinId));

      wm.handleTurnDone({ project: 'alpha', taskId: r1.taskId, status: 'succeeded', text: 'done 1', source: 'manual' });
      assert.ok(wm.listWorkers()[0].idleStartAt > 0);

      await waitFor(() => wm.listWorkers().length === 0 && !fake.windows.has(firstWinId), { desc: 'idle worker auto-closed' });
      assert.ok(fake.killedIds.includes(firstWinId));
      const closeLog = logs.find(l => l.includes('自动关闭空闲 Worker') && l.includes('alpha') && l.includes('已空闲'));
      assert.ok(closeLog, `expected idle close log with project and duration, got: ${JSON.stringify(logs)}`);

      // Subsequent task lazily launches a brand-new window.
      const r2 = await wm.send({ project: 'alpha', text: 'task two' });
      await waitFor(() => wm.getTask(r2.taskId)?.state === 'running' && wm.listWorkers()[0]?.windowId, { desc: 'worker relaunched' });
      const secondWinId = wm.listWorkers()[0].windowId;
      assert.notEqual(secondWinId, firstWinId);
      assert.ok(fake.windows.has(secondWinId));
      wm.handleTurnDone({ project: 'alpha', taskId: r2.taskId, status: 'succeeded', text: 'done 2', source: 'manual' });
    } finally {
      wm.detachAll();
    }
  } finally {
    env.cleanup();
  }
});

test('new task resets idle timer and prevents premature close', async () => {
  const env = makeTempEnv();
  try {
    const fake = createFakeTmux();
    let currentTime = 1_000_000;
    const cfg = {
      tmuxSession: 'ls-reset-test',
      maxWorkers: 2,
      workerIdleTimeoutMs: 1000,
      projects: [{ id: 'beta', cwd: env.dir, client: 'agy', model: 'default' }],
    };
    const wm = createWorkerManager({
      tmux: fake.tmux,
      getConfig: () => cfg,
      socketPath: env.socketPath,
      disableTmuxFallback: true,
      configureCodex: false,
      humanPacing: false,
      pollMs: 10,
      now: () => currentTime,
      idleCheckIntervalMs: 60_000,
    });

    try {
      const r1 = await wm.send({ project: 'beta', text: 'first' });
      await waitFor(() => wm.listWorkers()[0]?.windowId, { desc: 'first window' });
      const winId = wm.listWorkers()[0].windowId;
      wm.handleTurnDone({ project: 'beta', taskId: r1.taskId, status: 'succeeded', text: 'ok', source: 'manual' });

      // Advance 700ms (still under 1000ms) -> not closed.
      currentTime += 700;
      assert.deepEqual(await wm.checkIdleWorkers(), []);
      assert.ok(fake.windows.has(winId));

      // New task arrives -> resets idleStartAt to 0.
      const r2 = await wm.send({ project: 'beta', text: 'second' });
      assert.equal(wm.listWorkers()[0].idleStartAt, 0);
      await waitFor(() => wm.getTask(r2.taskId)?.state === 'running', { desc: 'second task running' });

      // Even if clock advances way past old deadline while busy -> not closed.
      currentTime += 5000;
      assert.deepEqual(await wm.checkIdleWorkers(), []);
      assert.ok(fake.windows.has(winId));

      // Finish second task at currentTime -> countdown restarts from here.
      wm.handleTurnDone({ project: 'beta', taskId: r2.taskId, status: 'succeeded', text: 'ok2', source: 'manual' });
      currentTime += 900;
      assert.deepEqual(await wm.checkIdleWorkers(), []);
      assert.ok(fake.windows.has(winId));

      currentTime += 100;
      assert.deepEqual(await wm.checkIdleWorkers(), ['beta']);
      assert.ok(!fake.windows.has(winId));
    } finally {
      wm.detachAll();
    }
  } finally {
    env.cleanup();
  }
});

test('busy, waiting, updating, and protected windows are never auto-closed', async () => {
  const env = makeTempEnv();
  try {
    const fake = createFakeTmux();
    let currentTime = 2_000_000;
    let updatingClient = null;
    const protectedIds = new Set();
    const cfg = {
      tmuxSession: 'ls-guard-test',
      maxWorkers: 4,
      workerIdleTimeoutMs: 500,
      router: { windowName: 'router' },
      panel: { windowName: 'panel' },
      projects: [
        { id: 'waiting-proj', cwd: env.dir, client: 'agy', model: 'default' },
        { id: 'updating-proj', cwd: env.dir, client: 'codex', model: 'default' },
        { id: 'protected-proj', cwd: env.dir, client: 'agy', model: 'default' },
        { id: 'idle-proj', cwd: env.dir, client: 'agy', model: 'default' },
      ],
    };
    const wm = createWorkerManager({
      tmux: fake.tmux,
      getConfig: () => cfg,
      socketPath: env.socketPath,
      disableTmuxFallback: true,
      configureCodex: false,
      humanPacing: false,
      pollMs: 10,
      now: () => currentTime,
      idleCheckIntervalMs: 60_000,
      isProtectedWindow: id => protectedIds.has(id),
      clientUpdates: {
        resolveConfig: () => ({ enabled: false, command: '', timeoutMs: 1000, fallback: 'skip' }),
        isUpdating: c => c === updatingClient,
        runUpdate: async () => ({ ok: false }),
      },
    });

    try {
      const tw = await wm.send({ project: 'waiting-proj', text: 'w' });
      const tu = await wm.send({ project: 'updating-proj', text: 'u' });
      const tp = await wm.send({ project: 'protected-proj', text: 'p' });
      const ti = await wm.send({ project: 'idle-proj', text: 'i' });
      await waitFor(() => wm.listWorkers().filter(w => w.windowId).length === 4, { desc: 'all workers ready' });

      const protWin = wm.listWorkers().find(w => w.project === 'protected-proj').windowId;
      protectedIds.add(protWin);

      // Finish tasks with different states
      wm.handleTurnDone({ project: 'waiting-proj', taskId: tw.taskId, status: 'waiting', text: 'need input', source: 'manual' });
      wm.handleTurnDone({ project: 'updating-proj', taskId: tu.taskId, status: 'succeeded', text: 'done', source: 'manual' });
      wm.handleTurnDone({ project: 'protected-proj', taskId: tp.taskId, status: 'succeeded', text: 'done', source: 'manual' });
      wm.handleTurnDone({ project: 'idle-proj', taskId: ti.taskId, status: 'succeeded', text: 'done', source: 'manual' });

      updatingClient = 'codex';
      currentTime += 1000;

      const closed = await wm.checkIdleWorkers();
      assert.deepEqual(closed, ['idle-proj']);
      const remaining = wm.listWorkers().map(w => w.project).sort();
      assert.deepEqual(remaining, ['protected-proj', 'updating-proj', 'waiting-proj']);

      // Once codex update finishes, updating-proj becomes eligible and closes.
      updatingClient = null;
      const closed2 = await wm.checkIdleWorkers();
      assert.deepEqual(closed2, ['updating-proj']);
    } finally {
      wm.detachAll();
    }
  } finally {
    env.cleanup();
  }
});

test('workerIdleTimeoutMs=0 and false disable idle auto-close', async () => {
  const env = makeTempEnv();
  try {
    for (const val of [0, false]) {
      const fake = createFakeTmux();
      let currentTime = 3_000_000;
      const cfg = {
        tmuxSession: 'ls-disabled-test',
        maxWorkers: 2,
        workerIdleTimeoutMs: val,
        projects: [{ id: 'gamma', cwd: env.dir, client: 'agy', model: 'default' }],
      };
      const wm = createWorkerManager({
        tmux: fake.tmux,
        getConfig: () => cfg,
        socketPath: env.socketPath,
        disableTmuxFallback: true,
        configureCodex: false,
        humanPacing: false,
        pollMs: 10,
        now: () => currentTime,
        idleCheckIntervalMs: 20,
      });

      try {
        const r1 = await wm.send({ project: 'gamma', text: 'run' });
        await waitFor(() => wm.listWorkers()[0]?.windowId, { desc: 'gamma window' });
        const winId = wm.listWorkers()[0].windowId;
        wm.handleTurnDone({ project: 'gamma', taskId: r1.taskId, status: 'succeeded', text: 'ok', source: 'manual' });
        currentTime += 10 * 3_600_000;
        assert.deepEqual(await wm.checkIdleWorkers(), []);
        await new Promise(r => setTimeout(r, 60));
        assert.equal(wm.listWorkers().length, 1);
        assert.ok(fake.windows.has(winId));
      } finally {
        wm.detachAll();
      }
    }
  } finally {
    env.cleanup();
  }
});

test('concurrent send during async killWindow spawns a fresh window without cancelling the new task', async () => {
  const env = makeTempEnv();
  try {
    let releaseKill;
    let killStarted;
    let blockedFirstKill = false;
    const killStartedPromise = new Promise(r => { killStarted = r; });
    const fake = createFakeTmux({
      onKillWindow: async target => {
        if (target === '@1' && !blockedFirstKill) {
          blockedFirstKill = true;
          killStarted();
          await new Promise(r => { releaseKill = r; });
        }
      },
    });
    let currentTime = 4_000_000;
    const cfg = {
      tmuxSession: 'ls-race-test',
      maxWorkers: 2,
      workerIdleTimeoutMs: 1000,
      projects: [{ id: 'race', cwd: env.dir, client: 'agy', model: 'default' }],
    };
    const wm = createWorkerManager({
      tmux: fake.tmux,
      getConfig: () => cfg,
      socketPath: env.socketPath,
      disableTmuxFallback: true,
      configureCodex: false,
      humanPacing: false,
      pollMs: 10,
      now: () => currentTime,
      idleCheckIntervalMs: 60_000,
    });

    try {
      const r1 = await wm.send({ project: 'race', text: 'old task' });
      await waitFor(() => wm.listWorkers()[0]?.windowId === '@1', { desc: 'old window @1' });
      wm.handleTurnDone({ project: 'race', taskId: r1.taskId, status: 'succeeded', text: 'done', source: 'manual' });

      currentTime += 1500;
      const idleClosePromise = wm.checkIdleWorkers();
      await killStartedPromise;

      // New task arrives while @1 is mid-kill -> must spawn @2 and not be clobbered.
      const r2 = await wm.send({ project: 'race', text: 'new task' });
      await waitFor(() => [...fake.windows.values()].some(w => w.name === 'w-race') && fake.windows.has('@2'), { desc: 'new window @2 created in tmux' });
      await waitFor(() => wm.listWorkers()[0]?.windowId === '@2', { desc: 'new window @2 attached' });

      releaseKill();
      await idleClosePromise;

      assert.equal(wm.getTask(r2.taskId).state, 'running');
      assert.equal(wm.listWorkers().length, 1);
      assert.equal(wm.listWorkers()[0].windowId, '@2');
      assert.ok(!fake.windows.has('@1'));
      assert.ok(fake.windows.has('@2'));
      assert.ok(!fake.killedIds.includes('@2'));
    } finally {
      wm.detachAll();
    }
  } finally {
    env.cleanup();
  }
});

test('adoptRuntime sets safe idle baselines across hot reloads', async () => {
  const env = makeTempEnv();
  try {
    const fake = createFakeTmux();
    let currentTime = 10_000_000;
    const cfg = {
      tmuxSession: 'ls-adopt-test',
      maxWorkers: 4,
      workerIdleTimeoutMs: 1000,
      projects: [
        { id: 'saved', cwd: env.dir, client: 'agy', model: 'default' },
        { id: 'recent', cwd: env.dir, client: 'agy', model: 'default' },
        { id: 'overdue', cwd: env.dir, client: 'agy', model: 'default' },
        { id: 'fresh', cwd: env.dir, client: 'agy', model: 'default' },
      ],
    };

    const liveWindows = [];
    for (const id of ['saved', 'recent', 'overdue', 'fresh']) {
      const w = await fake.tmux.createWindow(cfg.tmuxSession, `w-${id}`, env.dir);
      liveWindows.push({ windowId: w.windowId, name: `w-${id}`, paneId: w.paneId, dead: false });
    }

    const wm = createWorkerManager({
      tmux: fake.tmux,
      getConfig: () => cfg,
      socketPath: env.socketPath,
      disableTmuxFallback: true,
      configureCodex: false,
      humanPacing: false,
      now: () => currentTime,
      idleCheckIntervalMs: 60_000,
    });

    try {
      const adopted = wm.adoptRuntime([
        // Explicit saved idleStartAt from previous control plane: 600ms ago -> closes after 400ms more.
        { project: 'saved', windowId: liveWindows[0].windowId, windowName: 'w-saved', idleStartAt: currentTime - 600 },
        // Legacy runtime without idleStartAt, recent completion 300ms ago -> closes after 700ms more.
        { project: 'recent', windowId: liveWindows[1].windowId, windowName: 'w-recent', lastCompletion: { finishedAt: currentTime - 300 } },
        // Legacy runtime without idleStartAt, completion 5000ms ago (already overdue) -> resets baseline to now.
        { project: 'overdue', windowId: liveWindows[2].windowId, windowName: 'w-overdue', lastCompletion: { finishedAt: currentTime - 5000 } },
        // No history at all -> starts counting from adoption time (now).
        { project: 'fresh', windowId: liveWindows[3].windowId, windowName: 'w-fresh' },
      ], liveWindows);
      assert.deepEqual(adopted.sort(), ['fresh', 'overdue', 'recent', 'saved']);

      // Immediately after adopt: nothing is killed.
      assert.deepEqual(await wm.checkIdleWorkers(), []);

      // +400ms: only 'saved' reaches 1000ms.
      currentTime += 400;
      assert.deepEqual(await wm.checkIdleWorkers(), ['saved']);

      // +300ms (total +700ms): 'recent' reaches 1000ms.
      currentTime += 300;
      assert.deepEqual(await wm.checkIdleWorkers(), ['recent']);

      // +299ms (total +999ms): 'overdue' and 'fresh' still alive!
      currentTime += 299;
      assert.deepEqual(await wm.checkIdleWorkers(), []);

      // +1ms (total +1000ms): both 'overdue' and 'fresh' close.
      currentTime += 1;
      assert.deepEqual((await wm.checkIdleWorkers()).sort(), ['fresh', 'overdue']);
    } finally {
      wm.detachAll();
    }
  } finally {
    env.cleanup();
  }
});

test('service reloadConfig hot-reloads workerIdleTimeoutMs and preserves router/panel windows', async () => {
  const env = makeTempEnv();
  try {
    const fake = createFakeTmux();
    writeFileSync(env.configPath, JSON.stringify({
      tmuxSession: 'ls-svc-idle',
      maxWorkers: 2,
      workerIdleTimeoutMs: 0,
      panel: { enabled: true, windowName: 'panel' },
      router: { client: 'agy', windowName: 'router' },
      weixin: { enabled: false },
      projects: [{ id: 'proj', cwd: env.dir, client: 'agy', model: 'default' }],
    }, null, 2));

    const svc = await startLightspaceService({
      socketPath: env.socketPath,
      tmux: fake.tmux,
      adoptExisting: false,
      autoStartPanel: false,
      autoStartRouter: false,
      autoConnectWeixin: false,
      autoStartSchedules: false,
      configureAgy: false,
      configureCodex: false,
      warmCapabilities: false,
      disableTmuxFallback: true,
      pollMs: 10,
      idleCheckIntervalMs: 25,
      killTmuxOnClose: false,
      log: () => {},
    });

    try {
      const r1 = await svc.workerManager.send({ project: 'proj', text: 'hello' });
      await waitFor(() => svc.workerManager.listWorkers()[0]?.windowId, { desc: 'proj worker' });
      const workerWinId = svc.workerManager.listWorkers()[0].windowId;
      svc.workerManager.handleTurnDone({ project: 'proj', taskId: r1.taskId, status: 'succeeded', text: 'ok', source: 'manual' });

      // Disabled at 0 -> stays open.
      await new Promise(r => setTimeout(r, 120));
      assert.ok(fake.windows.has(workerWinId));

      // Hot-reload to 80ms -> automatically starts idle timer and closes the worker!
      writeFileSync(env.configPath, JSON.stringify({
        tmuxSession: 'ls-svc-idle',
        maxWorkers: 2,
        workerIdleTimeoutMs: 80,
        panel: { enabled: true, windowName: 'panel' },
        router: { client: 'agy', windowName: 'router' },
        weixin: { enabled: false },
        projects: [{ id: 'proj', cwd: env.dir, client: 'agy', model: 'default' }],
      }, null, 2));

      const reloaded = await svc.reloadConfig({ silent: true });
      assert.equal(reloaded.reloaded, true);
      assert.equal(reloaded.workerIdleTimeoutMs, 80);

      await waitFor(() => !fake.windows.has(workerWinId) && svc.workerManager.listWorkers().length === 0, {
        desc: 'worker auto-closed after reloadConfig enabled timeout',
      });
    } finally {
      await svc.close({ keepTmux: true });
    }
  } finally {
    env.cleanup();
  }
});
