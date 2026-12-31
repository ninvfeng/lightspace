import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createClientUpdateManager,
  DEFAULT_UPDATE_TIMEOUT_MS,
  defaultExecUpdateCommand,
  listClientUpdateConfigs,
  normalizeClientUpdateConfig,
  resolveClientUpdateConfig,
} from '../src/client-updates.mjs';
import {
  createTmux,
  detectUpdatePrompt,
  isIdleScreen,
  isReadyScreen,
  isUpdatePrompt,
  resolveUpdatePromptKeys,
} from '../src/tmux.mjs';
import { createWorkerManager } from '../src/worker-manager.mjs';
import { startLightspaceService } from '../src/service.mjs';
import { rpcCall } from '../src/client.mjs';

let tmpRoot;
before(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'lightspace-client-updates-test-'));
});
after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

const CODEX_UPDATE_MENU = [
  '  Update available · 0.179.0 → 0.180.0',
  '  › 1. Update now ...',
  '    2. Skip',
  '    3. Skip until next version',
  '    enter continue · esc skip',
].join('\n');

const CODEX_READY = [
  '  >_ OpenAI Codex (v0.180.0)',
  '     /home/me/code/demo-game',
  '  permissions: YOLO mode',
  '────────────────────────────────────────────────────',
  '› Ask Codex to do anything',
  '────────────────────────────────────────────────────',
  '  GPT-6.3-Astra medium · /home/me/code/demo-game',
  '  ← for agents · ? for shortcuts',
].join('\n');

async function waitFor(pred, timeoutMs = 3000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error('waitFor timed out');
}

test('tmux: detectUpdatePrompt identifies Codex interactive update menu and rejects false positives', () => {
  const info = detectUpdatePrompt(CODEX_UPDATE_MENU, 'codex');
  assert.deepEqual(info, {
    client: 'codex',
    currentVersion: '0.179.0',
    latestVersion: '0.180.0',
    dismissKeys: ['Escape'],
    summary: 'Update available · 0.179.0 → 0.180.0',
  });
  assert.equal(isUpdatePrompt(CODEX_UPDATE_MENU, 'codex'), true);
  assert.deepEqual(resolveUpdatePromptKeys(CODEX_UPDATE_MENU, 'codex'), ['Escape']);
  assert.equal(isIdleScreen(CODEX_UPDATE_MENU, 'codex'), false);
  assert.equal(isReadyScreen(CODEX_UPDATE_MENU, 'codex'), false);

  // Other clients without a registered detector return null safely
  assert.equal(detectUpdatePrompt(CODEX_UPDATE_MENU, 'claude'), null);

  // Normal ready screen mentioning "Update available" in output must NOT trigger false positive
  const falsePositive = [
    '  >_ OpenAI Codex (v0.180.0)',
    '  • Update available · 0.179.0 → 0.180.0',
    '  • 1. Update now',
    '  • 3. Skip until next version',
    '────────────────────────────────────────────────────',
    '› Ask Codex to do anything',
    '────────────────────────────────────────────────────',
    '  GPT-6.3-Astra medium · /home/me/code/app',
    '  ← for agents · ? for shortcuts',
  ].join('\n');
  assert.equal(detectUpdatePrompt(falsePositive, 'codex'), null);
  assert.equal(isReadyScreen(falsePositive, 'codex'), true);

  // Versionless update menu still matches
  const noVersions = [
    'Update available',
    '› 1. Update now',
    '  2. Skip',
    '  enter continue · esc skip',
  ].join('\n');
  const nv = detectUpdatePrompt(noVersions, 'codex');
  assert.equal(nv.client, 'codex');
  assert.equal(nv.currentVersion, null);
  assert.equal(nv.latestVersion, null);
  assert.equal(nv.summary, 'Update available');
});

test('tmux: waitUntilReady skips update menu with Escape by default and aborts when onUpdatePrompt returns abort', async () => {
  // Default skip behavior (no onUpdatePrompt)
  let screen = CODEX_UPDATE_MENU;
  const sentKeys = [];
  const tmuxSkip = createTmux({
    tmuxExec: async args => {
      if (args[0] === 'capture-pane') return { stdout: screen };
      if (args[0] === 'send-keys') {
        const key = args[args.length - 1];
        sentKeys.push(key);
        if (key === 'Escape') screen = CODEX_READY;
        return { stdout: '' };
      }
      if (args[0] === 'list-panes') return { stdout: '0\n' };
      return { stdout: '' };
    },
  });
  const res = await tmuxSkip.waitUntilReady('@1', 'codex', {
    timeoutMs: 2000,
    pollMs: 10,
    updatePromptRetryMs: 500,
  });
  assert.equal(res.ready, true);
  assert.deepEqual(sentKeys, ['Escape']);

  // Abort behavior when caller wants to run auto-update
  const tmuxAbort = createTmux({
    tmuxExec: async args => {
      if (args[0] === 'capture-pane') return { stdout: CODEX_UPDATE_MENU };
      if (args[0] === 'list-panes') return { stdout: '0\n' };
      return { stdout: '' };
    },
  });
  let seen = null;
  await assert.rejects(
    tmuxAbort.waitUntilReady('@1', 'codex', {
      timeoutMs: 2000,
      pollMs: 10,
      onUpdatePrompt: info => {
        seen = info;
        return 'abort';
      },
    }),
    err => err.code === 'CLI_UPDATE_PROMPT' && err.updatePrompt?.latestVersion === '0.180.0',
  );
  assert.equal(seen.currentVersion, '0.179.0');
});

test('client-updates: config normalization, bash process substitution, persistence, and lock deduplication', async () => {
  assert.deepEqual(normalizeClientUpdateConfig(undefined), {
    enabled: false,
    command: '',
    timeoutMs: DEFAULT_UPDATE_TIMEOUT_MS,
    fallback: 'skip',
  });
  assert.deepEqual(normalizeClientUpdateConfig('echo update'), {
    enabled: true,
    command: 'echo update',
    timeoutMs: DEFAULT_UPDATE_TIMEOUT_MS,
    fallback: 'skip',
  });
  assert.deepEqual(resolveClientUpdateConfig({
    clientUpdates: {
      codex: { enabled: false, command: 'echo hi', timeoutMs: 12000, fallback: 'fail' },
    },
  }, 'codex'), {
    enabled: false,
    command: 'echo hi',
    timeoutMs: 12000,
    fallback: 'fail',
  });
  const list = listClientUpdateConfigs({ clientUpdates: { customcli: 'echo x' } });
  assert.ok(list.some(c => c.client === 'codex'));
  assert.ok(list.some(c => c.client === 'customcli' && c.command === 'echo x'));

  // Verify defaultExecUpdateCommand supports bash process substitution `<(...)`
  const subRes = await defaultExecUpdateCommand({
    command: 'cat <(echo bash-proc-sub-ok)',
    env: process.env,
    timeoutMs: 5000,
  });
  assert.equal(subRes.ok, true);
  assert.match(subRes.stdout, /bash-proc-sub-ok/);

  // Timeout kills hung command cleanly
  const timeoutRes = await defaultExecUpdateCommand({
    command: 'sleep 5',
    env: process.env,
    timeoutMs: 80,
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.timedOut, true);
  assert.match(timeoutRes.error, /超时/);

  // Concurrency deduplication + state persistence + proxy forwarding
  const stateFile = join(tmpRoot, 'client-updates.json');
  let execCalls = 0;
  let capturedEnv = null;
  let releaseExec;
  const execGate = new Promise(r => { releaseExec = r; });

  const mgr = createClientUpdateManager({
    stateFile,
    getConfig: () => ({
      proxy: 'http://127.0.0.1:7890',
      noProxy: 'localhost,127.0.0.1',
      clientUpdates: {
        codex: { enabled: true, command: 'echo updating codex', timeoutMs: 10000 },
      },
    }),
    execCommand: async ({ env }) => {
      execCalls += 1;
      capturedEnv = env;
      await execGate;
      return { ok: true, exitCode: 0, stdout: 'upgraded to 0.180.0', stderr: '', error: null };
    },
  });

  const p1 = mgr.runUpdate('codex', { trigger: 'auto', fromVersion: '0.179.0', toVersion: '0.180.0' });
  const p2 = mgr.runUpdate('codex', { trigger: 'auto', fromVersion: '0.179.0', toVersion: '0.180.0' });
  assert.equal(mgr.isUpdating('codex'), true);
  assert.equal(mgr.getStatus().find(s => s.client === 'codex').updating, true);

  releaseExec();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(execCalls, 1);
  assert.equal(r1.ok, true);
  assert.equal(r1.deduplicated, false);
  assert.equal(r2.ok, true);
  assert.equal(r2.deduplicated, true);
  assert.equal(capturedEnv.https_proxy, 'http://127.0.0.1:7890');
  assert.equal(mgr.isUpdating('codex'), false);

  const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(persisted.codex.lastStatus, 'succeeded');
  assert.equal(persisted.codex.lastFromVersion, '0.179.0');
  assert.equal(persisted.codex.lastToVersion, '0.180.0');
  assert.match(persisted.codex.lastOutput, /upgraded to 0\.180\.0/);
});

function makeUpdateHarness({
  projects,
  clientUpdatesConfig = {},
  onExecUpdate,
  initialScreenFor,
  onSendKey,
  onSendText,
} = {}) {
  const stateDir = mkdtempSync(join(tmpRoot, 'wm-upd-'));
  const prevState = process.env.LIGHTSPACE_STATE;
  process.env.LIGHTSPACE_STATE = stateDir;

  let nextWin = 1;
  const windows = new Map();
  const killedWindows = [];
  const createdWindows = [];
  const events = [];
  const logs = [];
  let updatedFlag = false;

  const tmux = {
    async paneDead(target) {
      return !windows.has(target);
    },
    async createWindow(_session, windowName) {
      const id = `@${nextWin++}`;
      const win = {
        windowId: id,
        target: id,
        name: windowName,
        screen: initialScreenFor({ windowName, updated: updatedFlag, index: nextWin - 1 }),
        keys: [],
        sendCount: 0,
      };
      windows.set(id, win);
      createdWindows.push({ id, windowName, updated: updatedFlag });
      return { windowId: id, paneId: `%${nextWin}`, target: id, name: windowName };
    },
    async waitUntilReady(target, client, opts) {
      const real = createTmux({
        tmuxExec: async args => {
          const win = windows.get(target);
          if (args[0] === 'capture-pane') return { stdout: win?.screen || '' };
          if (args[0] === 'list-panes') return { stdout: win ? '0\n' : '' };
          if (args[0] === 'send-keys') {
            const key = args[args.length - 1];
            win?.keys.push(key);
            onSendKey?.(win, key);
            return { stdout: '' };
          }
          return { stdout: '' };
        },
      });
      return real.waitUntilReady(target, client, opts);
    },
    async capturePane(target) {
      return windows.get(target)?.screen || '';
    },
    async sendText(target, text, opts) {
      const win = windows.get(target);
      if (!win) return;
      win.sendCount += 1;
      onSendText?.(win, text, opts);
    },
    async sendKey(target, key) {
      const win = windows.get(target);
      if (!win) return;
      win.keys.push(key);
      onSendKey?.(win, key);
    },
    async killWindow(target) {
      killedWindows.push(target);
      windows.delete(target);
    },
  };

  const getConfig = () => ({
    tmuxSession: 'ls-upd-test',
    maxWorkers: 4,
    projects,
    clientUpdates: clientUpdatesConfig,
    modelPolicy: { disabledClients: [] },
  });

  const clientUpdates = createClientUpdateManager({
    getConfig,
    stateFile: join(stateDir, 'client-updates.json'),
    log: msg => logs.push(msg),
    execCommand: async info => {
      const res = await onExecUpdate(info);
      if (res.ok) updatedFlag = true;
      return res;
    },
  });

  const wm = createWorkerManager({
    tmux,
    socketPath: join(stateDir, 'svc.sock'),
    configureCodex: false,
    humanPacing: false,
    pollMs: 10,
    watchIntervalMs: 15,
    noBusyMinMs: 25,
    nativeHookGraceMs: 30,
    fallbackGraceMs: 30,
    submitConfirmMs: 45,
    fallbackReadyMs: 200,
    getConfig,
    clientUpdates,
    onWorkerReply: ev => events.push(ev),
    log: msg => logs.push(msg),
  });

  return {
    wm,
    clientUpdates,
    windows,
    killedWindows,
    createdWindows,
    events,
    logs,
    cleanup() {
      wm.detachAll();
      if (prevState === undefined) delete process.env.LIGHTSPACE_STATE;
      else process.env.LIGHTSPACE_STATE = prevState;
    },
  };
}

function makeCompletedScreen(promptText, replyText = '已完成示例模型 A设计') {
  return [
    '  >_ OpenAI Codex (v0.180.0)',
    `› ${promptText}`,
    `• ${replyText}`,
    '────────────────────────────────────────────────────',
    '› Ask Codex to do anything',
    '────────────────────────────────────────────────────',
    '  GPT-6.3-Astra medium · /home/me/code/demo-game',
    '  ← for agents · ? for shortcuts',
  ].join('\n');
}

test('worker-manager: auto-update closes stuck menu window, updates once, relaunches, and deduplicates concurrent codex launches without affecting busy worker', async () => {
  let execCalls = 0;
  let releaseUpdate;
  let updateStarted;
  const startedPromise = new Promise(r => { updateStarted = r; });
  const gate = new Promise(r => { releaseUpdate = r; });

  const harness = makeUpdateHarness({
    projects: [
      { id: 'busy-proj', cwd: '/code/busy', client: 'codex', model: 'gpt-6.3-astra' },
      { id: 'demo-a', cwd: '/code/demo-a', client: 'codex', model: 'gpt-6.3-astra' },
      { id: 'demo-b', cwd: '/code/demo-b', client: 'codex', model: 'gpt-6.3-astra' },
    ],
    clientUpdatesConfig: {
      codex: { enabled: true, command: 'echo custom-update', timeoutMs: 10000 },
    },
    initialScreenFor({ windowName, updated }) {
      if (windowName === 'w-busy-proj') return CODEX_READY;
      return updated ? CODEX_READY : CODEX_UPDATE_MENU;
    },
    onExecUpdate: async () => {
      execCalls += 1;
      updateStarted();
      await gate;
      return { ok: true, exitCode: 0, stdout: 'codex updated to 0.180.0', stderr: '', error: null };
    },
    onSendText(win, text) {
      if (win.name === 'w-busy-proj') {
        // Stay busy while the other two workers update codex
        win.screen = [
          '  >_ OpenAI Codex (v0.179.0)',
          `› ${text}`,
          '• Working (2s • esc to interrupt)',
          '────────────────────────────────────────────────────',
          '› Ask Codex to do anything',
          '────────────────────────────────────────────────────',
          '  GPT-6.3-Astra medium · /code/busy',
        ].join('\n');
        return;
      }
      win.screen = makeCompletedScreen(text, `${win.name} 完成`);
    },
  });

  try {
    // 1. Start an already-busy codex worker first
    const busyTask = await harness.wm.send({ project: 'busy-proj', text: '正在跑的任务', client: 'codex', model: 'gpt-6.3-astra' });
    await waitFor(() => harness.createdWindows.some(w => w.windowName === 'w-busy-proj'));
    const busyWinId = harness.createdWindows.find(w => w.windowName === 'w-busy-proj').id;

    // 2. Simultaneously launch two new codex workers that both hit the update menu
    const [t1, t2] = await Promise.all([
      harness.wm.send({ project: 'demo-a', text: '做一个示例模型 A', client: 'codex', model: 'gpt-6.3-astra' }),
      harness.wm.send({ project: 'demo-b', text: '做一个示例模型 B', client: 'codex', model: 'gpt-6.3-astra' }),
    ]);

    await startedPromise;
    await waitFor(() => harness.killedWindows.length === 2);

    // Busy worker's window was NEVER killed or touched
    assert.ok(!harness.killedWindows.includes(busyWinId));
    assert.equal(harness.windows.has(busyWinId), true);
    assert.equal(execCalls, 1);

    // Release the single shared update
    releaseUpdate();

    const [ev1, ev2] = await Promise.all([
      waitFor(() => harness.events.find(e => e.task?.id === t1.taskId)),
      waitFor(() => harness.events.find(e => e.task?.id === t2.taskId)),
    ]);

    assert.equal(execCalls, 1);
    assert.equal(ev1.status, 'succeeded');
    assert.equal(ev2.status, 'succeeded');
    assert.match(ev1.text, /w-demo-a 完成/);
    assert.match(ev2.text, /w-demo-b 完成/);
    assert.equal(harness.wm.getTask(t1.taskId).clientUpdate.status, 'succeeded');
    assert.equal(harness.wm.getTask(t2.taskId).clientUpdate.status, 'succeeded');
    assert.ok(
      harness.wm.getTask(t1.taskId).clientUpdate.deduplicated ||
      harness.wm.getTask(t2.taskId).clientUpdate.deduplicated,
    );

    // Busy worker is still running unaffected
    assert.equal(harness.wm.getTask(busyTask.taskId).state, 'running');
    assert.equal(harness.windows.has(busyWinId), true);
  } finally {
    harness.cleanup();
  }
});

test('worker-manager: update failure falls back to Escape skip by default, and fails when fallback=fail', async () => {
  // Default fallback: skip
  const skipHarness = makeUpdateHarness({
    projects: [{ id: 'demo-a', cwd: '/code/demo-a', client: 'codex', model: 'gpt-6.3-astra' }],
    clientUpdatesConfig: {
      codex: { enabled: true, command: 'exit 1', timeoutMs: 5000 },
    },
    initialScreenFor: () => CODEX_UPDATE_MENU,
    onExecUpdate: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'network down', error: '更新命令退出码 1：network down' }),
    onSendKey(win, key) {
      if (key === 'Escape') win.screen = CODEX_READY;
    },
    onSendText(win, text) {
      win.screen = makeCompletedScreen(text, '跳过更新后任务完成');
    },
  });

  try {
    const t = await skipHarness.wm.send({ project: 'demo-a', text: '测试失败兜底', client: 'codex', model: 'gpt-6.3-astra' });
    const ev = await waitFor(() => skipHarness.events.find(e => e.task?.id === t.taskId));
    assert.equal(ev.status, 'succeeded');
    assert.match(ev.text, /跳过更新后任务完成/);
    assert.equal(skipHarness.wm.getTask(t.taskId).clientUpdate.status, 'failed');
    assert.match(skipHarness.wm.getTask(t.taskId).clientUpdate.error, /network down/);
    assert.ok(skipHarness.logs.some(l => l.includes('自动更新失败')));
    assert.equal(skipHarness.createdWindows.length, 2);
  } finally {
    skipHarness.cleanup();
  }

  // Explicit fallback: fail
  const failHarness = makeUpdateHarness({
    projects: [{ id: 'demo-a', cwd: '/code/demo-a', client: 'codex', model: 'gpt-6.3-astra' }],
    clientUpdatesConfig: {
      codex: { enabled: true, command: 'exit 1', timeoutMs: 5000, fallback: 'fail' },
    },
    initialScreenFor: () => CODEX_UPDATE_MENU,
    onExecUpdate: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'bad script', error: '更新命令退出码 1：bad script' }),
  });

  try {
    const t = await failHarness.wm.send({ project: 'demo-a', text: '测试失败中止', client: 'codex', model: 'gpt-6.3-astra' });
    const ev = await waitFor(() => failHarness.events.find(e => e.task?.id === t.taskId));
    assert.equal(ev.status, 'failed');
    assert.match(ev.text, /codex 自动更新失败/);
    assert.equal(failHarness.createdWindows.length, 1);
  } finally {
    failHarness.cleanup();
  }
});

test('worker-manager: unconfigured updater skips directly without closing window, and post-update menu does not loop', async () => {
  // Unconfigured: does NOT close window, presses Escape directly
  const unconf = makeUpdateHarness({
    projects: [{ id: 'demo-a', cwd: '/code/demo-a', client: 'codex', model: 'gpt-6.3-astra' }],
    clientUpdatesConfig: {},
    initialScreenFor: () => CODEX_UPDATE_MENU,
    onExecUpdate: async () => { throw new Error('should not execute'); },
    onSendKey(win, key) {
      if (key === 'Escape') win.screen = CODEX_READY;
    },
    onSendText(win, text) {
      win.screen = makeCompletedScreen(text, '未配置时直接跳过完成');
    },
  });
  try {
    const t = await unconf.wm.send({ project: 'demo-a', text: '测试未配置跳过', client: 'codex', model: 'gpt-6.3-astra' });
    const ev = await waitFor(() => unconf.events.find(e => e.task?.id === t.taskId));
    assert.equal(ev.status, 'succeeded');
    assert.equal(unconf.createdWindows.length, 1);
    assert.equal(unconf.killedWindows.length, 0);
  } finally {
    unconf.cleanup();
  }

  // Update reports success but menu still appears on relaunch → skips via Escape instead of infinite loop
  let execCalls = 0;
  const sticky = makeUpdateHarness({
    projects: [{ id: 'demo-a', cwd: '/code/demo-a', client: 'codex', model: 'gpt-6.3-astra' }],
    clientUpdatesConfig: { codex: { enabled: true, command: 'true' } },
    initialScreenFor: () => CODEX_UPDATE_MENU,
    onExecUpdate: async () => {
      execCalls += 1;
      return { ok: true, exitCode: 0, stdout: 'done', stderr: '', error: null };
    },
    onSendKey(win, key) {
      if (key === 'Escape') win.screen = CODEX_READY;
    },
    onSendText(win, text) {
      win.screen = makeCompletedScreen(text, '无循环跳过成功');
    },
  });
  try {
    const t = await sticky.wm.send({ project: 'demo-a', text: '测试防死循环', client: 'codex', model: 'gpt-6.3-astra' });
    const ev = await waitFor(() => sticky.events.find(e => e.task?.id === t.taskId));
    assert.equal(ev.status, 'succeeded');
    assert.equal(execCalls, 1);
    assert.equal(sticky.createdWindows.length, 2);
  } finally {
    sticky.cleanup();
  }
});

test('service RPC: client_updates_status, client_update_run, and status_compact surface configured updates', async () => {
  const stateDir = mkdtempSync(join(tmpRoot, 'svc-upd-'));
  const sock = join(stateDir, 'svc.sock');
  const prevState = process.env.LIGHTSPACE_STATE;
  const prevInstances = process.env.LIGHTSPACE_INSTANCES_FILE;
  const prevHome = process.env.LIGHTSPACE_USER_HOME;
  process.env.LIGHTSPACE_STATE = stateDir;
  process.env.LIGHTSPACE_INSTANCES_FILE = join(stateDir, 'instances.json');
  process.env.LIGHTSPACE_USER_HOME = join(stateDir, 'home');

  const fakeTmux = {
    hasSession: async () => true,
    ensureSession: async () => 'ls-svc-upd',
    listWindows: async () => [],
    findWindow: async () => null,
    paneDead: async () => true,
    createWindow: async () => ({ windowId: '@1', paneId: '%1', target: '@1', name: 'router' }),
    killWindow: async () => {},
    selectWindow: async () => {},
    killSession: async () => {},
    capturePane: async () => '',
    sendKey: async () => {},
    sendText: async () => {},
    waitUntilReady: async () => ({ ready: true, screen: '' }),
  };

  const fakeWeixin = {
    connect: async () => {},
    disconnect: async () => {},
    sendText: async () => ({ sent: false }),
    sendFile: async () => ({ sent: false }),
    setTyping: () => {},
    status: async () => ({ connected: false, hasReplyTarget: false }),
    setReplyTargetForTest: () => {},
  };

  const cfg = {
    workspace: stateDir,
    tmuxSession: 'ls-svc-upd',
    maxWorkers: 2,
    router: { client: 'agy', windowName: 'router', model: null, extraArgs: [] },
    panel: { enabled: false },
    weixin: { enabled: false },
    clientUpdates: {
      codex: { enabled: true, command: 'echo ok-from-rpc', timeoutMs: 30000 },
    },
    projects: [],
  };

  const clientUpdates = createClientUpdateManager({
    getConfig: () => cfg,
    stateFile: join(stateDir, 'client-updates.json'),
    execCommand: async () => ({ ok: true, exitCode: 0, stdout: 'manual update ok', stderr: '', error: null }),
  });

  const svc = await startLightspaceService({
    socketPath: sock,
    config: cfg,
    tmux: fakeTmux,
    weixin: fakeWeixin,
    clientUpdates,
    configureAgy: false,
    autoStartRouter: false,
    autoStartWeixin: false,
  });

  try {
    const before = await rpcCall('client_updates_status', {}, { socketPath: sock });
    const codexBefore = before.clients.find(c => c.client === 'codex');
    assert.equal(codexBefore.enabled, true);
    assert.equal(codexBefore.command, 'echo ok-from-rpc');
    assert.equal(codexBefore.lastStatus, 'idle');

    const compact = await rpcCall('status_compact', {}, { socketPath: sock });
    assert.ok(compact.clientUpdates.some(u => u.client === 'codex' && u.enabled === true));

    const runRes = await rpcCall('client_update_run', { client: 'codex' }, { socketPath: sock });
    assert.equal(runRes.ok, true);
    assert.match(runRes.output, /manual update ok/);

    const after = await rpcCall('client_updates_status', {}, { socketPath: sock });
    const codexAfter = after.clients.find(c => c.client === 'codex');
    assert.equal(codexAfter.lastStatus, 'succeeded');
    assert.equal(codexAfter.lastTrigger, 'manual');
  } finally {
    await svc.close({ keepTmux: true });
    if (prevState === undefined) delete process.env.LIGHTSPACE_STATE;
    else process.env.LIGHTSPACE_STATE = prevState;
    if (prevInstances === undefined) delete process.env.LIGHTSPACE_INSTANCES_FILE;
    else process.env.LIGHTSPACE_INSTANCES_FILE = prevInstances;
    if (prevHome === undefined) delete process.env.LIGHTSPACE_USER_HOME;
    else process.env.LIGHTSPACE_USER_HOME = prevHome;
  }
});
