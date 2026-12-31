import test, { before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureAgyHooksConfig,
  ensureAgyMcpConfig,
  loadConfig,
  loadInstancesRegistry,
  paths,
  registerInstance,
  resolveModelPolicyPath,
  saveModelPolicyFile,
  sharedModelPolicyPath,
} from '../src/runtime.mjs';
import { parseGlobalArgs, reloadAllInstances, verifyBoot } from '../src/cli.mjs';
import { runSupervisor } from '../src/supervisor.mjs';
import { createLocalWeixinStore, renderQrTerminal, runWeixinQRLogin } from '../src/weixin.mjs';
import {
  createTmux,
  dismissAgyAgentView,
  dismissFeedbackPrompt,
  hasUnsubmittedDraft,
  isAgyAgentView,
  isBusyScreen,
  isFeedbackPrompt,
  isIdleScreen,
  isReadyScreen,
  isTrustPrompt,
  parseAgyStatusBar,
  resolveAgyAgentViewKeys,
  resolveFeedbackPromptKeys,
  resolveTrustPromptKeys,
} from '../src/tmux.mjs';
import { buildWeixinHelp, formatDispatchSummary, formatWeixinStatusFooter, isSilentRouterReply, loadAgyQuotaCache, parseNewCommand, parseNoteCommand, parseWeixinCommand, startLightspaceService as rawStartLightspaceService, stripSilentRouterPrefix } from '../src/service.mjs';
import { createPluginRegistry, normalizePluginsConfig, readEnvFile } from '../src/plugins.mjs';
import { buildWorkerLaunch } from '../src/worker-manager.mjs';
import { rpcCall } from '../src/client.mjs';
import { handleMcpRequest, ROUTER_MCP_TOOLS } from '../src/mcp-server.mjs';
import { extractLatestAssistantReply, handleHookEvent } from '../src/router-hook.mjs';
import { autoCompactPolicy, compactNotices, compactPromptIdle, contextFromScreen, createRouterContext } from '../src/router-context.mjs';
import { handleClaudeRouterHook, parseClaudeContext } from '../src/claude-router-hook.mjs';
import lightspacePiWorker from '../src/pi-worker-ext.mjs';
import { handleClaudeWorkerStop } from '../src/claude-worker-hook.mjs';
import { parseVersionString, probeCapabilities } from '../src/capabilities.mjs';
import { classifyTask, createModelScheduler, detectRateLimitError, targetUsageForProgress } from '../src/model-scheduler.mjs';
import { categoryLabel, createNotesStore, normalizeCategory, normalizeTags } from '../src/notes.mjs';
import { createDecisionsStore, detectWorkerAsk } from '../src/decisions.mjs';
import { computeRoutePriors, createEventLog } from '../src/events.mjs';
import { readUsage } from '../src/usage.mjs';
import {
  applyNoteEditorKey,
  buildClientFlatRows,
  buildNoteEntries,
  NOTE_FILTER_ORDER,
  computeLayout,
  computeNoteEditorLayout,
  createNoteEditorState,
  displayWidth,
  fitWidth,
  formatDuration,
  formatNoteFile,
  hitTestPanel,
  parseNoteFile,
  parseSgrMouse,
  renderPanelFrame,
  stripAnsi,
} from '../src/panel.mjs';

let tmpRoot;
const ISOLATED_ENV_KEYS = [
  'LIGHTSPACE_STATE',
  'LIGHTSPACE_CONFIG',
  'LIGHTSPACE_HOME',
  'LIGHTSPACE_INSTANCE',
  'LIGHTSPACE_INSTANCES_FILE',
  'LIGHTSPACE_MODEL_POLICY',
  'LIGHTSPACE_SHARED_MODEL_POLICY',
  'LIGHTSPACE_USER_HOME',
  'LIGHTSPACE_SUPERVISED',
  'LIGHTSPACE_SUPERVISOR_PID',
];
const savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map(k => [k, process.env[k]]));
const activeServices = new Set();

async function startLightspaceService(opts = {}) {
  // Never read the real agy usage cache from tests; individual cases opt in
  // with an explicit fixture path.
  const svc = await rawStartLightspaceService({
    warmCapabilities: false,
    agyQuotaCachePath: join(tmpRoot, 'no-usage-cache.json'),
    ...opts,
  });
  activeServices.add(svc);
  const origClose = svc.close.bind(svc);
  svc.close = async (...args) => {
    activeServices.delete(svc);
    return origClose(...args);
  };
  return svc;
}

before(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'lightspace-test-'));
  for (const k of ISOLATED_ENV_KEYS) delete process.env[k];
  process.env.LIGHTSPACE_STATE = join(tmpRoot, 'state');
  process.env.LIGHTSPACE_INSTANCES_FILE = join(tmpRoot, 'empty-instances.json');
  process.env.LIGHTSPACE_USER_HOME = join(tmpRoot, 'user-home');
  mkdirSync(process.env.LIGHTSPACE_STATE, { recursive: true });
});

afterEach(async () => {
  for (const svc of [...activeServices]) {
    await svc.close().catch(() => {});
  }
});

after(() => {
  for (const k of ISOLATED_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

function createFakeTmux() {
  const sessions = new Set();
  const windows = new Map(); // windowId -> { session, name, paneId, screen, sentText: [], pastedText: [], sentKeys: [], launchArgs: [] }
  const buffers = new Map();
  const selectedWindows = [];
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
        const name = args[args.indexOf('-s') + 1];
        sessions.add(name);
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
        const isPi = args.some(a => String(a).endsWith('pi-worker-ext.mjs'));
        windows.set(id, {
          session,
          name,
          paneId,
          screen: isPi
            ? '──────────────────────────────\n\n──────────────────────────────\n0.0%/200k (auto)  (zhipu) glm-5.4 • high\n'
            : 'Antigravity CLI\n? for shortcuts   Gemini 3\n',
          sentText: [],
          pastedText: [],
          sentKeys: [],
          launchArgs: args,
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
      if (cmd === 'set-buffer') {
        const append = args.includes('-a');
        const name = args[args.indexOf('-b') + 1];
        const text = args[args.length - 1];
        buffers.set(name, (append ? (buffers.get(name) || '') : '') + text);
        return { stdout: '' };
      }
      if (cmd === 'paste-buffer') {
        const name = args[args.indexOf('-b') + 1];
        const target = args[args.indexOf('-t') + 1];
        const w = windows.get(target) || [...windows.values()].find(win => win.paneId === target);
        if (!w) throw new Error('missing window');
        const text = buffers.get(name) || '';
        w.sentText.push(text);
        w.pastedText.push(text);
        if (args.includes('-d')) buffers.delete(name);
        return { stdout: '' };
      }
      if (cmd === 'delete-buffer') {
        const name = args[args.indexOf('-b') + 1];
        buffers.delete(name);
        return { stdout: '' };
      }
      if (cmd === 'send-keys') {
        const target = args[args.indexOf('-t') + 1];
        const w = windows.get(target) || [...windows.values()].find(win => win.paneId === target);
        if (!w) throw new Error('missing window');
        const litIdx = args.indexOf('-l');
        if (litIdx >= 0) w.sentText.push(args[args.length - 1]);
        else w.sentKeys.push(args[args.length - 1]);
        return { stdout: '' };
      }
      if (cmd === 'kill-window') {
        const target = args[args.indexOf('-t') + 1];
        windows.delete(target);
        return { stdout: '' };
      }
      if (cmd === 'select-window') {
        const target = args[args.indexOf('-t') + 1];
        selectedWindows.push(target);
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

  return { tmux, sessions, windows, selectedWindows };
}

function workerSessionOf(win) {
  return win.launchArgs.find(arg => arg.startsWith('LIGHTSPACE_WORKER_SESSION=')).split('=')[1];
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    const value = check();
    if (value) return value;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.fail('timed out waiting for test fixture');
}

function createFakeWeixinModules() {
  const sentTexts = [];
  const sentFiles = [];
  const typingStates = [];
  let lockOwner = null;
  let deliverFn = null;

  const modules = {
    auth: {
      getLoggedInAccounts: () => [{ accountId: 'wx-acc-lightspace', token: 'tok', baseUrl: 'http://fake' }],
    },
    api: {
      DEFAULT_BASE_URL: 'http://fake',
      getUpdates: async ({ signal }) => new Promise(resolve => {
        const t = setTimeout(() => resolve({ ret: 0, msgs: [] }), 5000);
        signal?.addEventListener('abort', () => { clearTimeout(t); resolve({ ret: 0, msgs: [] }); }, { once: true });
      }),
    },
    lock: {
      acquireLock: async sid => {
        if (lockOwner && lockOwner !== sid) return { success: false, message: 'locked' };
        lockOwner = sid;
        return { success: true, message: 'ok' };
      },
      releaseLock: async sid => { if (lockOwner === sid) lockOwner = null; },
      checkLockStatus: async () => ({ locked: !!lockOwner, ownedByMe: !!lockOwner }),
    },
    messaging: {
      createMessaging: () => ({
        sendTextMessage: async (to, text, ctx) => { sentTexts.push({ to, text, ctx }); },
        sendFileMessage: async (path, to, ctx) => { sentFiles.push({ path, to, ctx }); return `ok:${path}`; },
      }),
    },
    media: { downloadInboundMedia: async () => null },
    inbound: {
      prepareInbound: async m => m,
      createInboundQueue: opts => {
        deliverFn = opts.deliver;
        return { enqueue: () => {}, dispose: () => {} };
      },
    },
    typing: {
      createTyping: () => ({
        refreshTarget: () => {},
        setRunning: v => typingStates.push(v),
        reset: () => {},
        whenIdle: async () => {},
      }),
    },
  };

  return { modules, sentTexts, sentFiles, typingStates, getLockOwner: () => lockOwner, deliver: m => deliverFn?.(m) };
}

const compactScreen = (pct, lines = '', draft = '>') => [lines,
  '──────────────────────────────', draft, '──────────────────────────────',
  `Gemini 4 Neon (Medium) │ Ctx:${pct}% │ G:22m 18%`,
].join('\n');
const agyCompactResult = '> /compact\n──────────────── Conversation compacted ────────────────\n232 steps summarized · context 156.9k → ~22.9k (3.7k summary) · took 44s';

test('Router context readers use per-request usage or explicit window estimates', async () => {
  assert.equal(autoCompactPolicy({}, 'agy').thresholdTokens, 120_000);
  assert.equal(autoCompactPolicy({}, 'agy').enabled, true);
  assert.equal(autoCompactPolicy({ autoCompactTokens: -1 }, 'agy').thresholdTokens, 120_000);
  assert.equal(autoCompactPolicy({}, 'codebuddy').supported, false);
  assert.equal(contextFromScreen(compactScreen(12), 'agy').tokens, 120_000);
  assert.equal(contextFromScreen('Other │ Ctx:24%', 'agy', { contextWindowTokens: 500_000 }).tokens, 120_000);
  assert.equal(contextFromScreen('Other │ Ctx:24%', 'agy').tokens, null);
  assert.equal(contextFromScreen('↑800k ↓4k R2M 60.0%/200k (auto)', 'pi').tokens, 120_000);
  assert.equal(contextFromScreen('↑800k ↓4k R2M ?/200k (auto)', 'pi'), null);
  assert.equal(compactPromptIdle(compactScreen(12), 'agy'), true);
  assert.equal(compactPromptIdle(compactScreen(12, 'Compacting conversation...'), 'agy'), false);
  assert.equal(compactPromptIdle(compactScreen(12, compactScreen(12), '> draft'), 'agy'), false);
  assert.deepEqual(compactNotices(compactScreen(15, agyCompactResult)), {
    success: 1, failure: 0, latestCommandIsCompact: true,
    reading: { tokens: 22900, estimated: true, source: 'agy-compact-summary' },
  });
  assert.equal(compactNotices(compactScreen(15, `${agyCompactResult}\n> another turn`)).latestCommandIsCompact, false);

  const dir = mkdtempSync(join(tmpRoot, 'compact-transcript-'));
  const transcriptPath = join(dir, 'transcript_full.jsonl');
  writeFileSync(transcriptPath, [
    { type: 'PLANNER_RESPONSE', input_tokens: 999999 },
    { type: 'USER_INPUT' },
    { type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: ['call'], input_tokens: 1000,
      cache_read_tokens: 115000, cache_creation_tokens: 3000, output_tokens: 1000 },
    { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'reply', output_tokens: 120 },
  ].map(e => JSON.stringify(e)).join('\n') + '\n{partial');
  assert.equal(extractLatestAssistantReply(transcriptPath).contextTokens, 120_000);
  const claudeUsage = { type: 'assistant', message: { usage: { input_tokens: 2000, cache_read_input_tokens: 112000,
    cache_creation_input_tokens: 5000, output_tokens: 1000 } } };
  const boundary = { type: 'system', subtype: 'compact_boundary' };
  const jsonl = (...entries) => entries.map(e => JSON.stringify(e)).join('\n');
  assert.equal(parseClaudeContext(jsonl(boundary, claudeUsage, { ...claudeUsage, isSidechain: true })), 120_000);
  assert.equal(parseClaudeContext(jsonl(claudeUsage, boundary)), null);
  writeFileSync(transcriptPath, jsonl(claudeUsage));
  const calls = [];
  const opts = { env: { LIGHTSPACE_ROLE: 'router' }, rpcCall: async (...args) => calls.push(args), retryDelaysMs: [] };
  await handleClaudeRouterHook({ hook_event_name: 'Stop', transcript_path: transcriptPath }, opts);
  await handleClaudeRouterHook({ hook_event_name: 'PostCompact' }, opts);
  await handleClaudeRouterHook({ hook_event_name: 'PostCompact' }, { ...opts, env: { LIGHTSPACE_ROLE: 'worker' } });
  assert.deepEqual(calls.map(c => c.slice(0, 2)), [['router_turn_done', { contextTokens: 120_000 }], ['router_context_compacted', {}]]);
});

test('Router compaction respects equality, cooldown, backoff, timeout and one attempt per high-water episode', () => {
  let now = 1000;
  let enabled = true;
  const client = 'agy';
  const c = createRouterContext({ now: () => now, log: () => {}, getConfig: () => ({
    autoCompactEnabled: enabled, autoCompactCooldownMs: 600, autoCompactTimeoutMs: 150,
  }) });
  c.observeUsage(119999, client);
  assert.equal(c.shouldStart(client), false);
  c.observeUsage(120000, client);
  enabled = false;
  assert.equal(c.shouldStart(client), false);
  enabled = true;
  assert.equal(c.shouldStart(client), true);
  c.begin(client, compactScreen(12));
  assert.equal(c.shouldStart(client), false);
  now += 150;
  assert.equal(c.timeout(), true);
  assert.equal(c.timeout(), false);
  assert.equal(c.status(client).autoCompact.inProgress, true);
  c.finish('failed', client, contextFromScreen(compactScreen(12), client));
  assert.equal(c.status(client).autoCompact.last.result, 'timeout');
  c.observeUsage(127000, client);
  assert.equal(c.shouldStart(client), false);
  now += 600;
  assert.equal(c.shouldStart(client), true);
  c.begin(client, compactScreen(13));
  c.finish('failed', client);
  assert.equal(c.status(client).autoCompact.nextEligibleAt, now + 1200);
  now += 1200;
  assert.equal(c.shouldStart(client), false, 'same high reading must not loop');
  c.observeUsage(135000, client);
  assert.equal(c.shouldStart(client), true);
  c.begin(client, compactScreen(14));
  c.finish('succeeded', client, contextFromScreen(compactScreen(13), client));
  c.observeUsage(160000, client);
  now += 600;
  assert.equal(c.shouldStart(client), false, 'success without going below the threshold must not loop');
  c.observeUsage(98000, client);
  c.observeUsage(120000, client);
  assert.equal(c.shouldStart(client), true);
});

test('Router compaction waits for idle, preserves queued Weixin/Worker messages across reload and releases them after completion', async () => {
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const socketPath = join(tmpRoot, 'router-compact.sock');
  const log = [];
  let now = 1000;
  const opts = {
    socketPath, tmux: fakeTmux.tmux, weixinModules: fakeWx.modules, configureAgy: false,
    allowTestInject: true, disableTmuxFallback: true, autoStartSchedules: false,
    flushIntervalMs: 60000, routerClock: () => now, log: msg => log.push(msg),
    config: { workspace: tmpRoot, tmuxSession: 'lightspace-compact-test', panel: { enabled: false },
      router: { client: 'agy', autoCompactTimeoutMs: 500 },
      projects: [{ id: 'demo', cwd: tmpRoot }] },
  };
  let svc = await startLightspaceService(opts);
  const call = (method, params = {}) => rpcCall(method, params, { socketPath });
  try {
    const win = fakeTmux.windows.get(svc.router.windowId);
    await call('router_busy', { busy: true });
    win.screen = compactScreen(12, '⣯  Calling MCP tool... 7s');
    await svc.flushInbox();
    await svc.flushInbox();
    assert.deepEqual(win.sentText, []);
    await call('router_turn_done', { contextTokens: 120001 });
    win.screen = compactScreen(12, '', '> manual draft');
    await svc.flushInbox();
    await svc.flushInbox();
    assert.deepEqual(win.sentText, []);
    win.screen = compactScreen(12);
    await svc.flushInbox();
    assert.deepEqual(win.sentText, []);
    now += 300;
    await svc.flushInbox();
    assert.deepEqual(win.sentText, ['/compact']);
    assert.deepEqual(win.sentKeys, ['Enter']);
    const during = await call('status');
    assert.equal(during.router.context.tokens, 120001);
    assert.equal(during.router.context.estimated, false);
    assert.equal(during.router.autoCompact.inProgress, true);
    assert.equal(during.router.autoCompact.last.result, 'running');

    // An unchanged idle frame or a model Stop RPC alone must not complete it.
    await call('router_turn_done', { text: 'internal compact output', contextTokens: 800 });
    await svc.flushInbox();
    await svc.flushInbox();
    win.screen = compactScreen(12, 'Compacting conversation...');
    await call('weixin_inject_test', { text: '微信压缩期间的消息' });
    const task = await call('worker_send', { project: 'demo', text: 'test task', client: 'agy' });
    await waitFor(() => fakeTmux.windows.size === 2 && [...fakeTmux.windows.values()].some(w => w.name === 'w-demo' && w.sentKeys.includes('Enter')));
    const worker = [...fakeTmux.windows.values()].find(w => w.name === 'w-demo');
    await call('worker_turn_done', { project: 'demo', taskId: task.taskId, workerSession: workerSessionOf(worker), text: 'Worker 压缩期间的回复' });
    await svc.flushInbox();
    assert.deepEqual(win.sentText, ['/compact']);
    assert.equal(JSON.parse(readFileSync(paths().inbox)).length, 2);
    assert.deepEqual(fakeWx.sentTexts, []);

    await svc.close({ keepTmux: true });
    svc = await startLightspaceService(opts);
    assert.equal(svc.adopted.router, true);
    assert.equal((await call('status')).router.autoCompact.inProgress, true);
    now += 600;
    await svc.flushInbox();
    assert.equal((await call('status')).router.autoCompact.last.result, 'timeout');
    assert.deepEqual(win.sentText, ['/compact'], 'timeout must not type into a busy pane');
    win.screen = compactScreen(12, agyCompactResult); // agy retains the old footer until the next request
    await svc.flushInbox();
    now += 300;
    await svc.flushInbox();
    await svc.flushInbox();
    const done = await call('status');
    assert.equal(done.router.context.tokens, 22900);
    assert.equal(done.router.context.source, 'agy-compact-summary');
    assert.equal(done.router.context.estimated, true);
    assert.equal(done.router.autoCompact.last.completedAfterTimeout, true);
    assert.equal(done.inboxPending, 0);
    assert.deepEqual(JSON.parse(readFileSync(paths().inbox)), []);
    assert.equal(win.sentText.filter(t => t === '/compact').length, 1);
    assert.match(win.sentText.slice(1).join('\n'), /微信压缩期间的消息[\s\S]+Worker 压缩期间的回复/);
    assert.equal(win.sentKeys.filter(k => k === 'Enter').length, 2);
    assert.match(log.join('\n'), /Router 自动压缩超时/);
    assert.match(log.join('\n'), /22900.*估算/);
  } finally {
    await svc.close();
  }
});

test('Weixin command aliases match whole messages for compact and new', () => {
  for (const text of ['/compact', ' /COMPACT\n', '  压缩  ']) {
    assert.deepEqual(parseWeixinCommand(text), { name: 'compact' });
  }
  for (const text of ['新对话', '\n新对话\t', '  新对话  ']) {
    assert.deepEqual(parseWeixinCommand(text), { name: 'new', rest: '' });
  }
  for (const text of ['压缩日志', '请问怎么开启新对话？', '压缩。', '新对话\n继续', '/compact now', '/compacted']) {
    assert.equal(parseWeixinCommand(text), null);
  }
  assert.deepEqual(parseWeixinCommand(' /help '), { name: 'help' });
  assert.deepEqual(parseWeixinCommand('/new 继续'), { name: 'new', rest: '继续' });
});

function manualCompactFixture(label, router = {}) {
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const socketPath = join(tmpRoot, `${label}.sock`);
  let now = 1000;
  const opts = {
    socketPath, tmux: fakeTmux.tmux, weixinModules: fakeWx.modules, configureAgy: false,
    allowTestInject: true, autoStartSchedules: false, flushIntervalMs: 60000,
    routerClock: () => now, log: () => {},
    config: { workspace: tmpRoot, tmuxSession: label, panel: { enabled: false }, projects: [],
      router: { client: 'agy', autoCompactEnabled: false, autoCompactTimeoutMs: 2000, ...router } },
  };
  return { opts, windows: fakeTmux.windows, replies: fakeWx.sentTexts, advance: ms => { now += ms; },
    call: (method, params) => rpcCall(method, params, { socketPath }),
    deliver: (text, userId = 'wx-u1', contextToken = 'ctx-1') => fakeWx.deliver({
      userId, contextToken, content: [{ type: 'text', text }],
    }),
  };
}

test('Weixin manual compact waits for an empty editor, sends native command once, and replies to the requester after reload', async () => {
  const f = manualCompactFixture('weixin-manual-compact');
  let svc = await startLightspaceService(f.opts);
  try {
    const id = svc.router.windowId;
    const win = f.windows.get(id);
    f.deliver('/help');
    await waitFor(() => f.replies.length === 1);
    assert.match(f.replies[0].text, /\/compact、压缩[\s\S]*\/new \[消息\]、新对话[\s\S]*\/note/);
    assert.deepEqual(win.sentText, []);

    win.screen = compactScreen(2, '⣯  Calling MCP tool... 7s');
    f.deliver(' 压缩 ');
    await waitFor(() => f.replies.length === 2);
    assert.match(f.replies[1].text, /已收到压缩请求/);
    await svc.flushInbox();
    assert.deepEqual(win.sentText, []);

    await svc.close({ keepTmux: true }); // Also preserve a request that hasn't been submitted yet.
    svc = await startLightspaceService(f.opts);
    win.screen = compactScreen(2, '', '> local draft');
    f.deliver('请帮我压缩日志，不用开新对话', 'wx-u2', 'ctx-2');
    await svc.flushInbox();
    assert.deepEqual(win.sentText, []);
    assert.equal((await f.call('status')).inboxPending, 1);
    assert.equal((await f.call('weixin_inject_test', { text: '压缩', userId: 'wx-u2' })).status, 'pending');

    // No known context budget: a manual request still runs with auto compact disabled.
    win.screen = compactScreen(2).replace('Gemini 4 Neon (Medium)', 'Other model');
    await svc.flushInbox();
    f.advance(300);
    await svc.flushInbox();
    assert.deepEqual(win.sentText, ['/compact']);
    assert.deepEqual(win.sentKeys, ['Enter']);
    assert.equal((await f.call('status')).router.autoCompact.last.trigger, 'manual');
    assert.equal((await f.call('weixin_inject_test', { text: '/compact', userId: 'wx-u2' })).status, 'running');

    await svc.close({ keepTmux: true });
    svc = await startLightspaceService(f.opts);
    await svc.flushInbox();
    f.advance(300);
    await svc.flushInbox(); // Stale idle editor is not success.
    assert.equal(f.replies.length, 4);
    win.screen = compactScreen(2, agyCompactResult);
    await svc.flushInbox();
    assert.deepEqual(f.replies[4], { to: 'wx-u1', ctx: 'ctx-1', text: '当前对话上下文压缩已完成。' });
    await svc.flushInbox();
    assert.equal(svc.router.windowId, id);
    assert.deepEqual(win.sentText, ['/compact', '[微信消息] 请帮我压缩日志，不用开新对话']);
  } finally {
    await svc.close();
  }
});

test('Weixin manual compact reports wait timeout, native failure, and execution timeout without interrupting the pane', async () => {
  const f = manualCompactFixture('weixin-compact-results');
  const svc = await startLightspaceService(f.opts);
  const request = async () => assert.equal((await f.call('weixin_inject_test', { text: '/compact' })).status, 'queued');
  try {
    const win = f.windows.get(svc.router.windowId);
    win.screen = compactScreen(2, '', '> draft');
    await request();
    f.advance(2000);
    await svc.flushInbox();
    assert.match(f.replies.at(-1).text, /空闲超时，未提交/);
    assert.deepEqual(win.sentText, []);

    win.screen = compactScreen(2);
    await request();
    await svc.flushInbox();
    f.advance(300);
    await svc.flushInbox();
    win.screen = compactScreen(2, '> /compact\nNothing to compact yet.');
    await svc.flushInbox();
    f.advance(300);
    await svc.flushInbox();
    assert.match(f.replies.at(-1).text, /未能压缩当前对话/);

    // Manual retry bypasses automatic failure cooldown; the old failure notice is not reused.
    await request();
    await svc.flushInbox();
    f.advance(300);
    await svc.flushInbox();
    win.screen = compactScreen(2, 'Compacting conversation...');
    f.advance(2000);
    await svc.flushInbox();
    assert.match(f.replies.at(-1).text, /等待压缩结果超时/);
    assert.equal((await f.call('status')).router.autoCompact.inProgress, true);
    assert.deepEqual(win.sentText, ['/compact', '/compact']);
    assert.deepEqual(win.sentKeys, ['Enter', 'Enter']);
  } finally {
    await svc.close();
  }
});

test('Weixin /new cancels a waiting compaction instead of running it in the new session', async () => {
  const f = manualCompactFixture('weixin-cancel-compact');
  const svc = await startLightspaceService(f.opts);
  try {
    const first = svc.router.windowId;
    f.windows.get(first).screen = compactScreen(2, '', '> draft');
    assert.equal((await f.call('weixin_inject_test', { text: '/compact' })).status, 'queued');
    assert.equal((await f.call('weixin_inject_test', { text: '/new' })).restarted, true);
    assert.notEqual(svc.router.windowId, first);
    assert.match(f.replies[1].text, /已取消尚未执行的压缩/);
    const win = f.windows.get(svc.router.windowId);
    win.screen = compactScreen(2);
    await svc.flushInbox();
    f.advance(300);
    await svc.flushInbox();
    assert.deepEqual(win.sentText, []);
  } finally {
    await svc.close();
  }
});

test('Weixin manual compact handles unsupported Router without injecting anything', async () => {
  const f = manualCompactFixture('weixin-compact-unsupported', { client: 'codebuddy' });
  const svc = await startLightspaceService(f.opts);
  try {
    const res = await f.call('weixin_inject_test', { text: '压缩' });
    assert.equal(res.status, 'unsupported');
    assert.match(f.replies[0].text, /codebuddy.*不支持/);
    assert.deepEqual(f.windows.get(svc.router.windowId).sentText, []);
  } finally {
    await svc.close();
  }
});

test('tmux sendText passes literal text after -- so lines starting with - are not parsed as flags', async () => {
  const calls = [];
  const tmux = createTmux({ tmuxExec: async args => { calls.push(args); return { stdout: '' }; } });
  await tmux.sendText('%1', '[Worker:demo]\n- **改动** 一\n--- 分隔');
  const literal = calls.filter(a => a.includes('-l'));
  assert.equal(literal.length, 3);
  for (const a of literal) {
    const dd = a.indexOf('--');
    assert.ok(dd > a.indexOf('-l'), 'literal text must follow --');
    assert.equal(dd, a.length - 2);
  }
  assert.deepEqual(literal.map(a => a.at(-1)), ['[Worker:demo]', '- **改动** 一', '--- 分隔']);
});

test('agy and pi screen detection handle custom statusLine and pi editor box', () => {
  const customIdle = [
    'Antigravity CLI 1.5.18',
    '──────────────────────────────',
    '>',
    '──────────────────────────────',
    'Gemini 4 Neon (Medium) │ Ctx:0% │ G:22m 18%',
  ].join('\n');
  assert.equal(isBusyScreen(customIdle), false);
  assert.equal(isIdleScreen(customIdle, 'agy'), true);
  assert.equal(isReadyScreen(customIdle, 'agy'), true);

  const customBusy = [
    '⠋ Thinking...',
    '──────────────────────────────',
    '>',
    '──────────────────────────────',
    'Gemini 4 Neon (Medium) │ Ctx:5%',
  ].join('\n');
  assert.equal(isBusyScreen(customBusy), true);
  assert.equal(isIdleScreen(customBusy, 'agy'), false);

  const piIdle = [
    '当前模型是 GLM-5.4',
    '──────────────────────────────',
    '',
    '──────────────────────────────',
    '↑14k ↓191 7.0%/200k (auto)   (zhipu) glm-5.4 • high',
  ].join('\n');
  assert.equal(isBusyScreen(piIdle), false);
  assert.equal(isIdleScreen(piIdle, 'pi'), true);
  assert.equal(isReadyScreen(piIdle, 'pi'), true);

  const piBusy = [
    '⠸ Working',
    '──────────────────────────────',
    '',
    '──────────────────────────────',
    '↑14k ↓191 7.0%/200k (auto)   (zhipu) glm-5.4 • high',
  ].join('\n');
  assert.equal(isBusyScreen(piBusy), true);
  assert.equal(isIdleScreen(piBusy, 'pi'), false);
});

test('claude workspace trust prompt detection handles cursor on No, exit and Yes, I trust this folder with throttling', async () => {
  const trustDefaultNo = [
    ' Accessing workspace:',
    ' /home/user/demo-app',
    ' Quick safety check: Is this a project you created or one you trust?',
    ' ⚠ This folder pre-approves 11 tool permissions in .claude/settings.local.json:',
    ' Trusting this folder loads .claude/settings.local.json.',
    ' Security guide',
    ' ❯ No, exit',
    '   Yes, I trust this folder',
    ' Enter to confirm · Esc to cancel',
  ].join('\n');

  const trustDefaultYes = [
    ' Accessing workspace:',
    ' /home/user/demo-app',
    ' Quick safety check: Is this a project you created or one you trust?',
    ' ❯ Yes, I trust this folder',
    '   No, exit',
    ' Enter to confirm · Esc to cancel',
  ].join('\n');

  const claudeReady = [
    ' Claude Code',
    '──────────────────────────────',
    '❯',
    '──────────────────────────────',
    ' ? for shortcuts',
  ].join('\n');

  assert.equal(isTrustPrompt(trustDefaultNo), true);
  assert.equal(isReadyScreen(trustDefaultNo, 'claude'), false);
  assert.deepEqual(resolveTrustPromptKeys(trustDefaultNo), ['Down', 'Enter']);

  assert.equal(isTrustPrompt(trustDefaultYes), true);
  assert.equal(isReadyScreen(trustDefaultYes, 'claude'), false);
  assert.deepEqual(resolveTrustPromptKeys(trustDefaultYes), ['Enter']);

  // Case 1: default cursor on "No, exit" -> sends Down then Enter, throttled while dialog dismisses
  {
    let screen = trustDefaultNo;
    let capturesAfterEnter = 0;
    const sentKeys = [];
    const tmux = createTmux({
      tmuxExec: async args => {
        const cmd = args[0];
        if (cmd === 'capture-pane') {
          if (sentKeys.includes('Enter')) {
            capturesAfterEnter += 1;
            if (capturesAfterEnter >= 3) screen = claudeReady;
          }
          return { stdout: screen };
        }
        if (cmd === 'set-buffer') {
        const append = args.includes('-a');
        const name = args[args.indexOf('-b') + 1];
        const text = args[args.length - 1];
        buffers.set(name, (append ? (buffers.get(name) || '') : '') + text);
        return { stdout: '' };
      }
      if (cmd === 'paste-buffer') {
        const name = args[args.indexOf('-b') + 1];
        const target = args[args.indexOf('-t') + 1];
        const w = windows.get(target) || [...windows.values()].find(win => win.paneId === target);
        if (!w) throw new Error('missing window');
        const text = buffers.get(name) || '';
        w.sentText.push(text);
        w.pastedText.push(text);
        if (args.includes('-d')) buffers.delete(name);
        return { stdout: '' };
      }
      if (cmd === 'delete-buffer') {
        const name = args[args.indexOf('-b') + 1];
        buffers.delete(name);
        return { stdout: '' };
      }
      if (cmd === 'send-keys') {
          sentKeys.push(args[args.length - 1]);
          return { stdout: '' };
        }
        if (cmd === 'list-panes' || cmd === 'display-message') return { stdout: '0\n' };
        return { stdout: '' };
      },
    });
    const res = await tmux.waitUntilReady('@1', 'claude', {
      timeoutMs: 2000,
      pollMs: 20,
      trustRetryMs: 5000,
      trustKeyDelayMs: 5,
    });
    assert.equal(res.ready, true);
    assert.deepEqual(sentKeys, ['Down', 'Enter']);
  }

  // Case 2: default cursor already on "Yes, I trust this folder" -> sends only Enter
  {
    let screen = trustDefaultYes;
    const sentKeys = [];
    const tmux = createTmux({
      tmuxExec: async args => {
        const cmd = args[0];
        if (cmd === 'capture-pane') return { stdout: screen };
        if (cmd === 'set-buffer') {
        const append = args.includes('-a');
        const name = args[args.indexOf('-b') + 1];
        const text = args[args.length - 1];
        buffers.set(name, (append ? (buffers.get(name) || '') : '') + text);
        return { stdout: '' };
      }
      if (cmd === 'paste-buffer') {
        const name = args[args.indexOf('-b') + 1];
        const target = args[args.indexOf('-t') + 1];
        const w = windows.get(target) || [...windows.values()].find(win => win.paneId === target);
        if (!w) throw new Error('missing window');
        const text = buffers.get(name) || '';
        w.sentText.push(text);
        w.pastedText.push(text);
        if (args.includes('-d')) buffers.delete(name);
        return { stdout: '' };
      }
      if (cmd === 'delete-buffer') {
        const name = args[args.indexOf('-b') + 1];
        buffers.delete(name);
        return { stdout: '' };
      }
      if (cmd === 'send-keys') {
          const key = args[args.length - 1];
          sentKeys.push(key);
          if (key === 'Enter') screen = claudeReady;
          return { stdout: '' };
        }
        if (cmd === 'list-panes' || cmd === 'display-message') return { stdout: '0\n' };
        return { stdout: '' };
      },
    });
    const res = await tmux.waitUntilReady('@2', 'claude', {
      timeoutMs: 2000,
      pollMs: 20,
      trustRetryMs: 5000,
      trustKeyDelayMs: 5,
    });
    assert.equal(res.ready, true);
    assert.deepEqual(sentKeys, ['Enter']);
  }
});

test('agy MCP and hooks config upsert preserves existing third-party entries', () => {
  const mcpPath = join(tmpRoot, 'mcp_config.json');
  writeFileSync(mcpPath, JSON.stringify({ mcpServers: { otherMcp: { command: 'node', args: ['otherMcp.mjs'] } } }));
  ensureAgyMcpConfig(mcpPath);
  const mcp = JSON.parse(readFileSync(mcpPath, 'utf8'));
  assert.ok(mcp.mcpServers.otherMcp);
  assert.ok(mcp.mcpServers.lightspace);

  const hooksPath = join(tmpRoot, 'hooks.json');
  writeFileSync(hooksPath, JSON.stringify({ otherHook: { PreInvocation: [{ type: 'command', command: 'echo hi' }] } }));
  ensureAgyHooksConfig(hooksPath);
  const hooks = JSON.parse(readFileSync(hooksPath, 'utf8'));
  assert.ok(hooks.otherHook);
  assert.ok(hooks['lightspace-router'].SessionStart);
  assert.ok(hooks['lightspace-router'].PreInvocation);
  assert.ok(hooks['lightspace-router'].Stop);
});

test('MCP server exposes 7 tools to router and 0 tools to worker/normal sessions', async () => {
  const routerList = await handleMcpRequest({ id: 1, method: 'tools/list' }, { role: 'router' });
  assert.equal(routerList.result.tools.length, ROUTER_MCP_TOOLS.length);
  assert.deepEqual(routerList.result.tools.map(t => t.name), ['space_send', 'space_worker', 'space_status', 'weixin_send_file', 'space_note', 'space_decision', 'space_schedule']);

  const workerList = await handleMcpRequest({ id: 2, method: 'tools/list' }, { role: 'worker' });
  assert.deepEqual(workerList.result.tools, []);

  const normalList = await handleMcpRequest({ id: 3, method: 'tools/list' }, { role: '' });
  assert.deepEqual(normalList.result.tools, []);
});

test('extractLatestAssistantReply reads transcript_full.jsonl and stops at USER_INPUT', () => {
  const dir = join(tmpRoot, 'conv');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'transcript.jsonl'), JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'truncated' }) + '\n');
  writeFileSync(join(dir, 'transcript_full.jsonl'), [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'hi' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'calling', tool_calls: [{ name: 'space_status' }] }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: '完整回复内容' }),
  ].join('\n') + '\n');
  const reply = extractLatestAssistantReply(join(dir, 'transcript.jsonl'));
  assert.deepEqual(reply, { stepIndex: 3, text: '完整回复内容' });
});

test('end-to-end unified relay: Weixin <-> Router <-> Worker (zero Worker MCP, warm reuse, pi ext + agy hook)', async () => {
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'service.sock');

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    disableTmuxFallback: true,
    workerStartupTimeoutMs: 3000,
    pollMs: 20,
    flushIntervalMs: 50,
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-test',
      maxWorkers: 2,
      router: { client: 'agy', windowName: 'router' },
      projects: [{ id: 'demo', cwd: tmpRoot, description: 'Demo project', aliases: ['示例'] }],
    },
  });

  // 1. Router tmux window started & Weixin connected
  const st0 = await rpcCall('status', {}, { socketPath: sock });
  assert.equal(st0.router.ready, true);
  assert.equal(st0.weixin.connected, true);
  assert.equal(fakeWx.getLockOwner() !== null, true);

  // 2. Non-router/non-worker hook is a no-op
  assert.deepEqual(await handleHookEvent({ hookEventName: 'SessionStart' }, { env: {} }), {});

  // 3. SessionStart injects concise guideline; PreInvocation injects 0 tokens
  const hookOpts = { env: { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: sock }, socketPath: sock };
  const ss = await handleHookEvent({ hookEventName: 'SessionStart' }, hookOpts);
  assert.match(ss.injectSteps[0].systemMessage.systemMessage, /space_send/);
  assert.deepEqual(await handleHookEvent({ hookEventName: 'PreInvocation' }, hookOpts), {});
  await rpcCall('router_turn_done', { text: '' }, { socketPath: sock });

  // 4. First Weixin message injected into Router tmux pane
  await rpcCall('weixin_inject_test', { userId: 'wx-u1', text: '帮我看下示例项目' }, { socketPath: sock });
  await new Promise(r => setTimeout(r, 120));
  const routerWin = fakeTmux.windows.get(svc.router.windowId);
  assert.ok(routerWin.sentText.join('').includes('[微信消息] 帮我看下示例项目'));
  assert.equal(svc.router.busy, true);

  // 5. Stop hook delivers final reply to Weixin & clears busy
  const tFile = join(tmpRoot, 'router-stop.jsonl');
  writeFileSync(tFile, JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', content: '示例项目一切正常！' }) + '\n');
  await handleHookEvent({
    hookEventName: 'Stop',
    terminationReason: 'NO_TOOL_CALL',
    conversationId: 'c1',
    transcriptPath: tFile,
  }, hookOpts);
  assert.equal(fakeWx.sentTexts.length, 1);
  assert.equal(fakeWx.sentTexts[0].text, '示例项目一切正常！');

  // 6. Router sends message to pi Worker via space_send -> plain text injected (no worker_report boilerplate)
  const sendRes = await handleMcpRequest({
    id: 10,
    method: 'tools/call',
    params: { name: 'space_send', arguments: { project: '示例', text: '跑一下单测', client: 'pi', model: 'zhipu/glm-5.4' } },
  }, { role: 'router', socketPath: sock });
  const sent = JSON.parse(sendRes.result.content[0].text);
  assert.equal(sent.ok, true);
  assert.equal(sent.project, 'demo');

  await new Promise(r => setTimeout(r, 150));
  const workerWin = [...fakeTmux.windows.values()].find(w => w.name === 'w-demo');
  assert.ok(workerWin);
  // Verify pi launched with --no-extensions -e pi-worker-ext.mjs
  assert.ok(workerWin.launchArgs.includes('--no-extensions'));
  assert.ok(workerWin.launchArgs.some(a => a.endsWith('pi-worker-ext.mjs')));
  // Verify plain text prompt without worker_report instructions
  assert.equal(workerWin.sentText.join(''), '跑一下单测');

  // 7. Pi worker extension turn_end ignores toolUse and relays final reply directly to Router
  const handlers = {};
  const origRole = process.env.LIGHTSPACE_ROLE;
  const origSock = process.env.LIGHTSPACE_SOCKET;
  const origProj = process.env.LIGHTSPACE_PROJECT;
  const origSession = process.env.LIGHTSPACE_WORKER_SESSION;
  process.env.LIGHTSPACE_ROLE = 'worker';
  process.env.LIGHTSPACE_SOCKET = sock;
  process.env.LIGHTSPACE_PROJECT = 'demo';
  process.env.LIGHTSPACE_WORKER_SESSION = workerSessionOf(workerWin);
  lightspacePiWorker({ on: (ev, fn) => { handlers[ev] = fn; } });
  await handlers.turn_end({ message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'running...' }] } });
  await handlers.turn_end({ message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '全部 12 个测试通过' }] } });
  if (origSession === undefined) delete process.env.LIGHTSPACE_WORKER_SESSION;
  else process.env.LIGHTSPACE_WORKER_SESSION = origSession;
  process.env.LIGHTSPACE_ROLE = origRole;
  process.env.LIGHTSPACE_SOCKET = origSock;
  process.env.LIGHTSPACE_PROJECT = origProj;

  await new Promise(r => setTimeout(r, 150));
  assert.ok(routerWin.sentText.join('').includes('[Worker:demo] 全部 12 个测试通过'));
  await rpcCall('router_turn_done', { text: '' }, { socketPath: sock });

  // 8. Follow-up space_send reuses the warm Worker window (no new window created)
  const winCountBefore = fakeTmux.windows.size;
  await handleMcpRequest({
    id: 11,
    method: 'tools/call',
    params: { name: 'space_send', arguments: { project: 'demo', text: '顺便看下 git status', client: 'pi', model: 'zhipu/glm-5.4' } },
  }, { role: 'router', socketPath: sock });
  await new Promise(r => setTimeout(r, 120));
  assert.equal(fakeTmux.windows.size, winCountBefore);
  assert.ok(workerWin.sentText.join('').includes('顺便看下 git status'));

  // 9. Complete the warm Pi task, then dispatch a real agy Worker for the Stop hook.
  const followupTurn = {
    messageEntryId: 'pi-background-1',
    message: { role: 'assistant', stopReason: 'stop', timestamp: Date.now(), content: [{ type: 'text', text: '工作区干净' }] },
  };
  await handlers.turn_end(followupTurn);
  await new Promise(r => setTimeout(r, 150));
  assert.ok(routerWin.sentText.join('').includes('[Worker:demo] 工作区干净'));
  await rpcCall('router_turn_done', { text: '' }, { socketPath: sock });
  const asyncTurn = { ...followupTurn, messageEntryId: 'pi-background-2', message: {
    ...followupTurn.message, timestamp: Date.now(), content: [{ type: 'text', text: 'Pi 后台校验完成' }],
  } };
  await handlers.turn_end(asyncTurn);
  await handlers.turn_end(asyncTurn);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(routerWin.sentText.join('').split('Pi 后台校验完成').length, 2);
  await rpcCall('router_turn_done', { text: '' }, { socketPath: sock });

  const agy = await rpcCall('worker_send', { project: 'demo', client: 'agy', text: '部署后自动检查' }, { socketPath: sock });
  const agyWin = await waitFor(() => [...fakeTmux.windows.values()].find(w => w.name === 'w-demo' && w.sentKeys.includes('Enter')));
  const workerHookOpts = { env: { LIGHTSPACE_ROLE: 'worker', LIGHTSPACE_SOCKET: sock, LIGHTSPACE_PROJECT: 'demo',
    LIGHTSPACE_WORKER_SESSION: workerSessionOf(agyWin) }, socketPath: sock };
  assert.deepEqual(await handleHookEvent({ hookEventName: 'SessionStart' }, workerHookOpts), {});
  const wtFile = join(tmpRoot, 'worker-stop.jsonl');
  const stop = { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', transcriptPath: wtFile, conversationId: 'agy-session' };
  const planner = (step_index, content) => ({ step_index, type: 'PLANNER_RESPONSE', content, source: 'MODEL', status: 'DONE', created_at: new Date().toISOString() });
  const progress = planner(2, '等待 CI 部署');
  const writeTranscript = (...rows) => writeFileSync(wtFile, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  writeTranscript(progress);
  await handleHookEvent(stop, workerHookOpts);
  await waitFor(() => routerWin.sentText.join('').includes('[Worker:demo] 等待 CI 部署'));
  const finished = svc.workerManager.getTask(agy.taskId);
  assert.equal(finished.state, 'succeeded');
  const snapshot = { ...finished };
  await handleHookEvent(stop, workerHookOpts); // duplicate Stop with an unchanged transcript
  await handleHookEvent({ ...stop, terminationReason: 'USER_CANCELED' }, workerHookOpts);
  writeTranscript(progress, planner(3, ' '));
  await handleHookEvent(stop, workerHookOpts);
  writeTranscript(progress, { ...planner(3, '只调用工具'), tool_calls: [{ name: 'schedule' }] });
  await handleHookEvent(stop, workerHookOpts);
  const final = planner(4, 'CI 部署完成，线上版本校验通过');
  writeTranscript(progress, { type: 'GENERIC', content: 'timer wakeup' }, final);
  const wrongSession = { ...workerHookOpts, env: { ...workerHookOpts.env, LIGHTSPACE_WORKER_SESSION: 'retired-worker' } };
  await handleHookEvent(stop, wrongSession);
  assert.equal(JSON.parse(readFileSync(paths().inbox, 'utf8')).length, 0);
  await handleHookEvent(stop, workerHookOpts);
  await handleHookEvent(stop, workerHookOpts);
  assert.equal(JSON.parse(readFileSync(paths().inbox, 'utf8')).length, 1); // Router is still busy
  assert.deepEqual(finished, snapshot);
  assert.equal(svc.workerManager.listWorkers()[0].busy, false);
  await rpcCall('router_turn_done', { text: '' }, { socketPath: sock });
  await waitFor(() => routerWin.sentText.join('').includes(`[Worker:demo 后续 ${agy.taskId}] ${final.content}`));
  await rpcCall('router_turn_done', { text: '线上版本校验通过' }, { socketPath: sock });
  assert.equal(fakeWx.sentTexts.at(-1).text, '线上版本校验通过');

  // A queued/retried old native callback must not finish the next task in the reused window.
  const next = await rpcCall('worker_send', { project: 'demo', client: 'agy', text: '新任务' }, { socketPath: sock });
  await waitFor(() => agyWin.sentText.includes('新任务'));
  await handleHookEvent(stop, workerHookOpts);
  const staleExplicit = await rpcCall('worker_turn_done', { project: 'demo', taskId: agy.taskId, text: '迟到的抓屏' }, { socketPath: sock });
  assert.equal(staleExplicit.ignored, true);
  assert.equal(svc.workerManager.getTask(next.taskId).state, 'running');

  // 10. space_worker inspect & close + weixin_send_file
  const insp = await handleMcpRequest({
    id: 12,
    method: 'tools/call',
    params: { name: 'space_worker', arguments: { project: 'demo', action: 'inspect' } },
  }, { role: 'router', socketPath: sock });
  assert.equal(JSON.parse(insp.result.content[0].text).alive, true);

  const fileCall = await handleMcpRequest({
    id: 13,
    method: 'tools/call',
    params: { name: 'weixin_send_file', arguments: { path: '/tmp/report.png' } },
  }, { role: 'router', socketPath: sock });
  assert.equal(JSON.parse(fileCall.result.content[0].text).sent, true);
  assert.equal(fakeWx.sentFiles.length, 1);

  await svc.close();
  assert.equal(fakeWx.getLockOwner(), null);
  assert.equal(fakeTmux.sessions.size, 0);
});

test('Claude Stop relays only new top-level assistant replies, including after tmux fallback', async t => {
  const previousState = process.env.LIGHTSPACE_STATE;
  process.env.LIGHTSPACE_STATE = join(tmpRoot, 'claude-stop-state');
  t.after(() => { process.env.LIGHTSPACE_STATE = previousState; });
  const fakeTmux = createFakeTmux();
  const socketPath = join(tmpRoot, 'claude-stop.sock');
  const svc = await startLightspaceService({
    tmux: fakeTmux.tmux, socketPath, weixinModules: createFakeWeixinModules().modules,
    configureAgy: false, pollMs: 10, noBusyMinMs: 50, watchIntervalMs: 10, nativeHookGraceMs: 30,
    config: {
      workspace: tmpRoot, tmuxSession: 'lightspace-claude-stop-test', panel: { enabled: false },
      modelPolicy: { disabledClients: [] },
      router: { client: 'agy', windowName: 'router' }, projects: [{ id: 'demo', cwd: tmpRoot }],
    },
  });
  t.after(() => svc.close());
  const run = (method, params) => rpcCall(method, params, { socketPath });
  const { taskId } = await run('worker_send', { project: 'demo', client: 'claude', model: 'claude-opus-5-5', text: '等待异步任务' });
  const worker = await waitFor(() => [...fakeTmux.windows.values()].find(w => w.name === 'w-demo' && w.sentKeys.includes('Enter')));
  const router = fakeTmux.windows.get(svc.router.windowId);
  const transcript_path = join(tmpRoot, 'claude-stop.jsonl');
  const input = { hook_event_name: 'Stop', transcript_path };
  const env = { LIGHTSPACE_ROLE: 'worker', LIGHTSPACE_SOCKET: socketPath, LIGHTSPACE_PROJECT: 'demo', LIGHTSPACE_WORKER_SESSION: workerSessionOf(worker) };
  const reply = (uuid, text) => ({ type: 'assistant', uuid, timestamp: new Date().toISOString(),
    message: { id: uuid, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
  const progress = reply('claude-1', '正在等待后台任务');
  const write = (...rows) => writeFileSync(transcript_path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  worker.screen = `正在等待后台任务\n${worker.screen}`;
  await waitFor(() => router.sentKeys.includes('Enter') && router.sentText.join('').includes('[Worker:demo] 正在等待后台任务'));
  assert.equal(svc.workerManager.getTask(taskId).state, 'succeeded');

  write(progress);
  await handleClaudeWorkerStop(input, { env }); // late hook for the fallback completion
  const toolCall = reply('claude-tool', '这不是最终回复');
  toolCall.message.stop_reason = 'tool_use';
  write(progress, toolCall);
  await handleClaudeWorkerStop(input, { env });
  const final = reply('claude-2', '后台任务完成');
  write(progress, { type: 'user', message: { role: 'user', content: 'task notification' } },
    final, { ...reply('subagent', '子代理私有记录'), isSidechain: true });
  await handleClaudeWorkerStop(input, { env: { ...env, LIGHTSPACE_ROLE: 'router' } });
  assert.equal(JSON.parse(readFileSync(paths().inbox, 'utf8')).length, 0);
  await handleClaudeWorkerStop(input, { env });
  await handleClaudeWorkerStop(input, { env });
  assert.equal(JSON.parse(readFileSync(paths().inbox, 'utf8')).length, 1);
  await run('router_turn_done', { text: '' });
  await waitFor(() => router.sentText.join('').includes(`[Worker:demo 后续 ${taskId}] 后台任务完成`));
});

test('parseNewCommand recognizes /new and [微信消息] /new with optional trailing prompt', () => {
  assert.deepEqual(parseNewCommand('/new'), { rest: '' });
  assert.deepEqual(parseNewCommand('  /NEW  '), { rest: '' });
  assert.deepEqual(parseNewCommand('[微信消息] /new'), { rest: '' });
  assert.deepEqual(parseNewCommand('/new 帮我看下 demo-app'), { rest: '帮我看下 demo-app' });
  assert.deepEqual(parseNewCommand('[微信消息] /new   继续排查'), { rest: '继续排查' });
  assert.equal(parseNewCommand('/newsletter'), null);
  assert.equal(parseNewCommand('请帮我 /new'), null);
});

test('Weixin /new restarts Router for a fresh conversation without injecting [微信消息] /new', async () => {
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'service-new.sock');

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    disableTmuxFallback: true,
    pollMs: 20,
    flushIntervalMs: 50,
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-new-test',
      maxWorkers: 2,
      router: { client: 'agy', windowName: 'router' },
      projects: [],
    },
  });

  const firstWinId = svc.router.windowId;
  assert.ok(firstWinId);

  // Simulate Router currently busy with an earlier message
  fakeWx.deliver({
    userId: 'wx-u1',
    contextToken: 'ctx-1',
    content: [{ type: 'text', text: '旧对话消息' }],
  });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(svc.router.busy, true);

  // Send bare /new from Weixin -> restarts Router, replies confirmation, never injects /new text
  fakeWx.deliver({
    userId: 'wx-u1',
    contextToken: 'ctx-2',
    content: [{ type: 'text', text: '/new' }],
  });
  await new Promise(r => setTimeout(r, 150));

  const secondWinId = svc.router.windowId;
  assert.ok(secondWinId && secondWinId !== firstWinId);
  assert.equal(fakeTmux.windows.has(firstWinId), false);
  assert.equal(fakeTmux.sessions.has('lightspace-new-test'), true);
  assert.equal(svc.router.ready, true);
  assert.equal(svc.router.busy, false);
  assert.equal(fakeTmux.windows.get(secondWinId).sentText.join(''), '');
  assert.equal(fakeWx.sentTexts.length, 1);
  assert.equal(fakeWx.sentTexts[0].text, '已开启新对话。');

  // Send /new with trailing prompt -> restarts Router and delivers trailing prompt to fresh window
  fakeWx.deliver({
    userId: 'wx-u1',
    contextToken: 'ctx-3',
    content: [{ type: 'text', text: '/new 重新检查一下' }],
  });
  await new Promise(r => setTimeout(r, 180));

  const thirdWinId = svc.router.windowId;
  assert.ok(thirdWinId && thirdWinId !== secondWinId);
  assert.equal(fakeTmux.windows.get(thirdWinId).sentText.join(''), '[微信消息] 重新检查一下');
  assert.equal(fakeWx.sentTexts.length, 1);

  // Send bare 新对话 from Weixin -> restarts Router and replies confirmation, never triggers /compact
  fakeWx.deliver({
    userId: 'wx-u1',
    contextToken: 'ctx-4',
    content: [{ type: 'text', text: '  新对话  ' }],
  });
  await new Promise(r => setTimeout(r, 150));

  const fourthWinId = svc.router.windowId;
  assert.ok(fourthWinId && fourthWinId !== thirdWinId);
  assert.equal(fakeTmux.windows.has(thirdWinId), false);
  assert.equal(svc.router.ready, true);
  assert.equal(svc.router.busy, false);
  assert.equal(fakeTmux.windows.get(fourthWinId).sentText.join(''), '');
  assert.equal(fakeWx.sentTexts.length, 2);
  assert.equal(fakeWx.sentTexts[1].text, '已开启新对话。');

  await svc.close();
});

test('service launches panel + router windows by default, selects panel, and serves capabilities RPC', async () => {
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'service-panel.sock');

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    disableTmuxFallback: true,
    workerStartupTimeoutMs: 1000,
    pollMs: 20,
    probeCapabilities: async cfg => probeCapabilities(cfg, {
      resolveBin: name => (name === 'codebuddy' ? null : `/usr/local/bin/${name}`),
      probeVersion: async bin => (bin.endsWith('/agy') ? 'v1.5.18' : 'v0.9.1'),
    }),
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-panel-test',
      maxWorkers: 3,
      router: { client: 'agy', windowName: 'router', model: 'gemini-2.5-pro' },
      panel: { enabled: true, windowName: 'panel', refreshMs: 1000 },
      workerDefaults: { client: 'pi', model: 'zhipu/glm-5.4' },
      models: {
        agy: ['default', 'gemini-2.5-pro'],
        claude: ['default'],
        codebuddy: ['default'],
        pi: ['default', 'zhipu/glm-5.4'],
      },
      projects: [{ id: 'demo', cwd: tmpRoot, description: 'Demo' }],
    },
  });

  // Panel and Router windows both exist in order, and panel is selected by default
  const winList = [...fakeTmux.windows.values()].map(w => w.name);
  assert.deepEqual(winList, ['panel', 'router']);
  assert.equal(fakeTmux.selectedWindows[fakeTmux.selectedWindows.length - 1], svc.panel.windowId);

  // Panel launch command runs panel.mjs without LIGHTSPACE_ROLE
  const panelWin = fakeTmux.windows.get(svc.panel.windowId);
  assert.ok(panelWin.launchArgs.some(a => String(a).endsWith('panel.mjs')));
  assert.equal(panelWin.launchArgs.some(a => String(a).startsWith('LIGHTSPACE_ROLE=')), false);

  // Status & capabilities RPC
  const st = await rpcCall('status', {}, { socketPath: sock });
  assert.equal(st.panel.alive, true);
  assert.equal(st.panel.windowName, 'panel');
  assert.equal(st.router.model, 'gemini-2.5-pro');
  assert.equal(st.service.maxWorkers, 3);
  assert.equal(typeof st.service.startedAt, 'number');

  const caps = await rpcCall('capabilities', {}, { socketPath: sock });
  assert.equal(caps.clients.length, 5);
  const agyCli = caps.clients.find(c => c.id === 'agy');
  const cbCli = caps.clients.find(c => c.id === 'codebuddy');
  assert.equal(agyCli.installed, true);
  assert.equal(agyCli.version, 'v1.5.18');
  assert.equal(agyCli.isRouter, true);
  assert.deepEqual(agyCli.models, ['default', 'gemini-2.5-pro']);
  assert.equal(cbCli.installed, false);

  // window_select RPC switches tmux window
  await rpcCall('window_select', { windowId: svc.router.windowId }, { socketPath: sock });
  assert.equal(fakeTmux.selectedWindows[fakeTmux.selectedWindows.length - 1], svc.router.windowId);

  await svc.close();
  assert.equal(fakeTmux.sessions.size, 0);
});

test('panel layout helpers and frame renderer handle CJK alignment, narrow mode, and modal', () => {
  assert.equal(parseVersionString('agy version 1.5.18 (build 42)'), '1.5.18');
  assert.equal(displayWidth('轻空间abc'), 9);
  assert.equal(displayWidth(fitWidth('轻空间测试超长标题', 10)), 10);
  assert.equal(formatDuration(125_000), '2m5s');

  const sampleState = {
    status: {
      service: { pid: 4321, startedAt: 1_000_000, tmuxSession: 'lightspace', maxWorkers: 3 },
      router: { client: 'agy', model: null, windowName: 'router', windowId: '@2', alive: true, ready: true, busy: false, busySince: 0 },
      weixin: { connected: true, accountId: 'wx-1' },
      inboxPending: 0,
      workerDefaults: { client: 'agy', model: null },
      projects: [{ id: 'demo-app', cwd: '/tmp/demo-app' }],
      workers: [{ project: 'demo-app', windowId: '@3', client: 'pi', model: 'zhipu/glm-5.4', busy: true, taskId: 'T1234AB' }],
      tasks: [{
        id: 'T1234AB',
        project: 'demo-app',
        client: 'pi',
        model: 'zhipu/glm-5.4',
        state: 'running',
        request: '检查表单校验逻辑',
        createdAt: 1_010_000,
        startedAt: 1_010_000,
        finishedAt: null,
      }],
    },
    capabilities: {
      clients: [
        { id: 'agy', installed: true, version: '1.5.18', models: ['default', 'gemini-2.5-pro'], isRouter: true, isWorkerDefault: true },
        { id: 'pi', installed: true, version: '0.5.0', models: ['default', 'zhipu/glm-5.4'], isRouter: false, isWorkerDefault: false },
      ],
    },
    error: null,
    focus: 'workers',
    workerIdx: 0,
    taskIdx: 0,
    clientIdx: 0,
    modal: null,
    confirm: null,
    toast: null,
  };

  const wide = stripAnsi(renderPanelFrame(sampleState, { cols: 112, rows: 28, now: 1_030_000 }));
  assert.ok(wide.includes('Light Space 轻空间'));
  assert.ok(wide.includes('Router & Workers'));
  assert.ok(wide.includes('可用 CLI 与模型'));
  assert.ok(wide.includes('T1234AB'));
  assert.ok(wide.includes('zhipu/glm-5.4'));

  const narrow = stripAnsi(renderPanelFrame(sampleState, { cols: 76, rows: 28, now: 1_030_000 }));
  assert.ok(narrow.includes('Router & Workers'));
  assert.ok(narrow.includes('任务列表'));

  const modal = stripAnsi(renderPanelFrame({
    ...sampleState,
    modal: { title: '任务详情 T1234AB', body: '请求内容：检查表单校验逻辑', scroll: 0 },
  }, { cols: 100, rows: 24, now: 1_030_000 }));
  assert.ok(modal.includes('任务详情 T1234AB'));
  assert.ok(modal.includes('检查表单校验逻辑'));

  // SGR mouse parsing & layout hit-testing
  assert.deepEqual(parseSgrMouse('\x1b[<0;12;6M'), { type: 'press', button: 'left', x: 12, y: 6, code: 0 });
  assert.deepEqual(parseSgrMouse('\x1b[<0;12;6m'), { type: 'release', button: 'left', x: 12, y: 6, code: 0 });
  assert.deepEqual(parseSgrMouse('\x1b[<64;20;10M'), { type: 'wheelUp', x: 20, y: 10, code: 64 });
  assert.deepEqual(parseSgrMouse('\x1b[<65;20;10M'), { type: 'wheelDown', x: 20, y: 10, code: 65 });
  assert.equal(parseSgrMouse('a'), null);

  const dims = { cols: 112, rows: 28 };
  // 宽屏：笔记占左半屏，Workers 在右半屏顶部
  const wb = hitTestPanel(sampleState, 1, 1, dims).layout.workersBox;
  assert.equal(wb.x, 57);
  const hitRouter = hitTestPanel(sampleState, wb.x + 6, wb.listStartY, dims);
  assert.equal(hitRouter.zone, 'workers');
  assert.equal(hitRouter.itemIdx, 0);
  assert.match(hitTestPanel(sampleState, 8, 6, dims).zone, /^note/);

  const hitDemo = hitTestPanel(sampleState, wb.x + 6, wb.listStartY + 1, dims);
  assert.equal(hitDemo.zone, 'workers');
  assert.equal(hitDemo.itemIdx, 1);

  // 单屏布局：右列为 笔记 + CLI
  assert.ok(wide.includes('笔记 (0/0)'));
  const cb = hitRouter.layout.clientsBox;
  const hitCli = hitTestPanel(sampleState, cb.x + 4, cb.listStartY, dims);
  assert.equal(hitCli.zone, 'clients');
  assert.equal(hitCli.itemIdx, 0);
  assert.equal(hitTestPanel(sampleState, hitRouter.layout.notesBox.x + 4, hitRouter.layout.notesBox.listStartY, dims).zone, 'notesList');

  const hitTask = hitTestPanel(sampleState, wb.x + 6, hitRouter.layout.tasksBox.listStartY, dims);
  assert.equal(hitTask.zone, 'tasks');
  assert.equal(hitTask.itemIdx, 0);

  const hitModalOut = hitTestPanel({ ...sampleState, modal: { title: 'x', body: 'y', scroll: 0 } }, 1, 1, dims);
  assert.equal(hitModalOut.zone, 'modalOutside');
});

const FULL_MODELS_POLICY_FIXTURE = {
  "disabledClients": [],
  "pacing": {
    "baseTarget": 0.15,
    "curveExponent": 1.35,
    "expiringThreshold": 0.6,
    "expiringMaxBonus": 26,
    "warmAffinityBonus": 28,
    "warmMinFit": 70,
    "avoidPenalty": -80,
    "routerTurnUnits": 0.5
  },
  "complexityCost": {
    "low": 1,
    "medium": 2,
    "high": 4
  },
  "pools": {
    "agy": {
      "label": "AGY (Gemini 4 Neon)",
      "share": 25,
      "costScale": 1,
      "unitName": "u",
      "windows": {
        "5h": {
          "durationHours": 5,
          "budget": 30,
          "mode": "rolling"
        },
        "7d": {
          "durationDays": 7,
          "budget": 180,
          "mode": "rolling"
        }
      }
    },
    "claude": {
      "label": "Claude (Opus 5.5 / Sonnet 5.5)",
      "share": 20,
      "costScale": 1,
      "unitName": "u",
      "windows": {
        "5h": {
          "durationHours": 5,
          "budget": 20,
          "mode": "rolling"
        },
        "7d": {
          "durationDays": 7,
          "budget": 120,
          "mode": "rolling"
        }
      }
    },
    "codebuddy": {
      "label": "CodeBuddy (hunyuan-std / MiniMax M4)",
      "share": 8,
      "costScale": 5,
      "unitName": "积分",
      "windows": {
        "1d": {
          "durationDays": 1,
          "budget": 100,
          "mode": "calendar_day"
        }
      }
    },
    "zhipu": {
      "label": "Zhipu (glm-5.4)",
      "share": 8,
      "costScale": 1,
      "unitName": "u",
      "windows": {
        "5h": {
          "durationHours": 5,
          "budget": 15,
          "mode": "rolling"
        }
      }
    },
    "relay": {
      "label": "Relay (GPT-6.3 Astra)",
      "share": 25,
      "costScale": 1,
      "unitName": "u",
      "windows": {
        "5h": {
          "durationHours": 5,
          "budget": 30,
          "mode": "rolling"
        },
        "7d": {
          "durationDays": 7,
          "budget": 180,
          "mode": "rolling"
        }
      }
    },
    "opencode": {
      "label": "OpenCode (Kimi K3.1 Pro)",
      "share": 8,
      "costScale": 1,
      "unitName": "u",
      "windows": {
        "5h": {
          "durationHours": 5,
          "budget": 12,
          "mode": "rolling"
        },
        "7d": {
          "durationDays": 7,
          "budget": 60,
          "mode": "rolling"
        },
        "30d": {
          "durationDays": 30,
          "budget": 180,
          "mode": "rolling"
        }
      }
    },
    "sensenova": {
      "label": "SenseNova (6.8 Flash Lite)",
      "share": 6,
      "costScale": 1,
      "unitName": "u",
      "windows": {
        "5h": {
          "durationHours": 5,
          "budget": 15,
          "mode": "rolling"
        }
      }
    }
  },
  "profiles": [
    {
      "id": "agy/default",
      "client": "agy",
      "model": null,
      "pool": "agy",
      "enabled": true,
      "label": "Gemini 4 Neon (Medium)",
      "notes": "综合能力强，擅长文案处理写作，路由与主力模型，优先用于重要任务",
      "avoid": [],
      "fit": {
        "important": 95,
        "writing": 95,
        "backend": 92,
        "frontend": 92,
        "frontend_small": 62,
        "light": 45,
        "chore": 40,
        "general": 90
      }
    },
    {
      "id": "claude/claude-opus-5-5",
      "client": "claude",
      "model": "claude-opus-5-5",
      "pool": "claude",
      "enabled": false,
      "label": "Claude Opus 5.5",
      "notes": "顶级主力模型，擅长复杂架构、核心重构、疑难排查与高质量全栈开发，有 5 小时与 7 天限额（与 Sonnet 5.5 共享 claude 额度）",
      "avoid": [],
      "fit": {
        "important": 97,
        "writing": 92,
        "backend": 93,
        "frontend": 91,
        "frontend_small": 58,
        "light": 40,
        "chore": 35,
        "general": 86
      }
    },
    {
      "id": "claude/claude-sonnet-5-5",
      "client": "claude",
      "model": "claude-sonnet-5-5",
      "pool": "claude",
      "enabled": false,
      "label": "Claude Sonnet 5.5",
      "notes": "均衡高效主力模型，擅长日常全栈开发、代码实现与综合分析，有 5 小时与 7 天限额（与 Opus 5.5 共享 claude 额度）",
      "avoid": [],
      "fit": {
        "important": 88,
        "writing": 88,
        "backend": 90,
        "frontend": 90,
        "frontend_small": 72,
        "light": 62,
        "chore": 58,
        "general": 90
      }
    },
    {
      "id": "codebuddy/minimax-m4",
      "client": "codebuddy",
      "model": "minimax-m4",
      "pool": "codebuddy",
      "enabled": true,
      "label": "CodeBuddy MiniMax M4",
      "notes": "CodeBuddy 优先主力，MiniMax M4 综合能力均衡，适合前后端开发、轻量与常规任务，与 hunyuan-std 共享 CodeBuddy 每日 100 积分",
      "avoid": [],
      "fit": {
        "important": 76,
        "writing": 78,
        "backend": 78,
        "frontend": 80,
        "frontend_small": 80,
        "light": 93,
        "chore": 82,
        "general": 82
      }
    },
    {
      "id": "codebuddy/hunyuan-std",
      "client": "codebuddy",
      "model": "hunyuan-std",
      "pool": "codebuddy",
      "enabled": true,
      "label": "CodeBuddy hunyuan-std",
      "notes": "CodeBuddy 备选（优先使用 MiniMax M4），每天 100 积分",
      "avoid": [
        "important"
      ],
      "fit": {
        "important": 35,
        "writing": 45,
        "backend": 55,
        "frontend": 48,
        "frontend_small": 62,
        "light": 75,
        "chore": 68,
        "general": 66
      }
    },
    {
      "id": "pi/zhipu/glm-5.4",
      "client": "pi",
      "model": "zhipu/glm-5.4",
      "pool": "zhipu",
      "enabled": true,
      "label": "GLM-5.4",
      "notes": "智谱最新模型，适合轻量任务，仅 5 小时限额",
      "avoid": [],
      "fit": {
        "important": 45,
        "writing": 55,
        "backend": 58,
        "frontend": 50,
        "frontend_small": 68,
        "light": 90,
        "chore": 70,
        "general": 70
      }
    },
    {
      "id": "pi/relay/gpt-6.3-astra",
      "client": "pi",
      "model": "relay/gpt-6.3-astra",
      "pool": "relay",
      "enabled": true,
      "label": "GPT-6.3 Astra",
      "notes": "中转模型，擅长后端逻辑与脚本杂活，不用于前端 UI",
      "avoid": [
        "frontend",
        "frontend_small"
      ],
      "fit": {
        "important": 86,
        "writing": 58,
        "backend": 88,
        "frontend": 25,
        "frontend_small": 25,
        "light": 65,
        "chore": 95,
        "general": 80
      }
    },
    {
      "id": "pi/opencode/kimi-k3.1-pro",
      "client": "pi",
      "model": "opencode/kimi-k3.1-pro",
      "pool": "opencode",
      "enabled": false,
      "label": "Kimi K3.1 Pro",
      "notes": "综合能力均衡，有 5 小时/7 天/月限额",
      "avoid": [],
      "fit": {
        "important": 78,
        "writing": 78,
        "backend": 78,
        "frontend": 78,
        "frontend_small": 72,
        "light": 72,
        "chore": 68,
        "general": 82
      }
    },
    {
      "id": "pi/sensenova/sensenova-6.8-flash-lite",
      "client": "pi",
      "model": "sensenova/sensenova-6.8-flash-lite",
      "pool": "sensenova",
      "enabled": false,
      "label": "SenseNova 6.8 Flash Lite",
      "notes": "仅适合做前端小任务，仅 5 小时限额",
      "avoid": [
        "important",
        "writing",
        "backend"
      ],
      "fit": {
        "important": 10,
        "writing": 10,
        "backend": 10,
        "frontend": 40,
        "frontend_small": 92,
        "light": 50,
        "chore": 40,
        "general": 30
      }
    }
  ]
};
function createFullModelsPolicyFixture(name = 'models-full-fixture.json') {
  const fixturePath = join(tmpRoot, name);
  const policy = structuredClone(FULL_MODELS_POLICY_FIXTURE);
  for (const p of policy.profiles || []) {
    if (p.id === 'pi/sensenova/sensenova-6.8-flash-lite' || p.id === 'codebuddy/minimax-m4') {
      p.enabled = false;
    } else {
      p.enabled = true;
    }
  }
  writeFileSync(fixturePath, JSON.stringify(policy, null, 2));
  return fixturePath;
}

test('model scheduler classifies tasks and routes to appropriate CLI/model including claude opus/sonnet 5.5', () => {
  const fullPolicyPath = createFullModelsPolicyFixture('models-classify.json');
  let fakeNow = Date.parse('2026-11-27T10:00:00+09:00');
  const scheduler = createModelScheduler({
    policyPath: fullPolicyPath,
    now: () => fakeNow,
    disablePersist: true,
  });

  // Classification accuracy
  assert.equal(classifyTask({ text: '写一篇产品推广文案并润色' }).taskType, 'writing');
  assert.equal(classifyTask({ text: '重构核心权限架构并做安全审计' }).taskType, 'important');
  assert.equal(classifyTask({ text: '优化 PHP 后端 API 接口和 MySQL 慢查询' }).taskType, 'backend');
  assert.equal(classifyTask({ text: '微调按钮颜色和间距' }).taskType, 'frontend_small');
  assert.equal(classifyTask({ text: '重构 admin_ui 整个前端页面交互、响应式布局、组件拆分和复杂表格状态管理，需要兼容移动端与暗黑模式' }).taskType, 'frontend');
  assert.equal(classifyTask({ text: '整理格式化并批量重命名旧脚本杂活' }).taskType, 'chore');
  assert.equal(classifyTask({ text: '查一下 git status' }).taskType, 'light');

  // Dynamic routing matches user's model strengths
  const important = scheduler.selectModel({ text: '重构核心权限架构并做安全审计' });
  assert.equal(important.client, 'claude');
  assert.equal(important.model, 'claude-opus-5-5');
  assert.equal(important.pool, 'claude');

  const general = scheduler.selectModel({ taskType: 'general', text: '综合分析多个模块并制定落地计划' });
  assert.equal(general.client, 'claude');
  assert.equal(general.model, 'claude-sonnet-5-5');
  assert.equal(general.pool, 'claude');

  const writing = scheduler.selectModel({ text: '起草一篇公众号推广文案' });
  assert.equal(writing.client, 'agy');
  assert.equal(writing.model, null);

  const backend = scheduler.selectModel({ text: '实现订单超时取消后端接口与数据库事务' });
  assert.equal(backend.client, 'claude');
  assert.equal(backend.model, 'claude-opus-5-5');

  const feSmall = scheduler.selectModel({ text: '改个按钮颜色和间距' });
  assert.equal(feSmall.client, 'claude');
  assert.equal(feSmall.model, 'claude-sonnet-5-5');

  const feLarge = scheduler.selectModel({ taskType: 'frontend', text: '重构前端复杂页面' });
  assert.equal(feLarge.client, 'agy'); // Never routed to gpt-6.3-astra

  const chore = scheduler.selectModel({ text: '整理仓库里的杂活文件' });
  assert.equal(chore.client, 'pi');
  assert.equal(chore.model, 'relay/gpt-6.3-astra');

  // Data-pulling/checking on marketing project routes to chore -> pi/relay/gpt-6.3-astra (not writing/agy)
  const promoProj = { id: 'marketing', description: '各项目推广材料、渠道效果与官网访问数据统计' };
  const promoPull1 = scheduler.selectModel({ text: '帮我看看推广项目, 取一下最新数据', project: promoProj });
  assert.equal(promoPull1.taskType, 'chore');
  assert.equal(promoPull1.profileId, 'pi/relay/gpt-6.3-astra');

  const promoPull2 = scheduler.selectModel({
    text: '请查看一下推广项目（marketing）当前状态，执行/获取最新数据，并把最新的关键数据和情况汇总反馈给我。',
    project: promoProj,
  });
  assert.equal(promoPull2.taskType, 'chore');
  assert.equal(promoPull2.profileId, 'pi/relay/gpt-6.3-astra');

  const light = scheduler.selectModel({ text: '查一下状态' });
  assert.ok(['codebuddy', 'pi'].includes(light.client));
  assert.notEqual(light.client, 'agy'); // Saves agy for important tasks

  // Explicit claude selection works for both default and specific models
  const explicitClaude = scheduler.selectModel({ text: 'hi', explicitClient: 'claude' });
  assert.equal(explicitClaude.client, 'claude');
  assert.equal(explicitClaude.model, 'claude-opus-5-5');
  const explicitSonnet = scheduler.selectModel({ text: 'hi', explicitClient: 'claude', explicitModel: 'claude-sonnet-5-5' });
  assert.equal(explicitSonnet.client, 'claude');
  assert.equal(explicitSonnet.model, 'claude-sonnet-5-5');

  // disabledClients mechanism still rejects explicitly requested disabled client
  const restricted = createModelScheduler({
    now: () => fakeNow,
    disablePersist: true,
    getConfig: () => ({ modelPolicy: { disabledClients: ['codebuddy'] } }),
  });
  assert.throws(() => restricted.selectModel({ text: 'hi', explicitClient: 'codebuddy' }), /已禁用|不可用/);
});

test('claude worker launch matches alias c proxy and env isolation', () => {
  const polluted = {
    ANTHROPIC_AUTH_TOKEN: 'sk-leak-test',
    ANTHROPIC_BASE_URL: 'https://relay.example.com',
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'sess-parent',
    CLAUDE_PID: '99999',
    CLAUDE_CODE_MESSAGING_SOCKET: '/run/user/0/cc-socks/99999.sock',
    AI_AGENT: 'claude-code_2-1-332_agent',
  };
  const saved = {};
  for (const [k, v] of Object.entries(polluted)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const launch = buildWorkerLaunch('claude', '/tmp', 'claude/claude-opus-5-5', 'http://127.0.0.1:7890', {
      LIGHTSPACE_ROLE: 'worker',
    });
    assert.equal(launch.env.http_proxy, 'http://127.0.0.1:7890');
    assert.equal(launch.env.https_proxy, 'http://127.0.0.1:7890');
    assert.equal(launch.env.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(launch.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.ok(launch.env.NO_PROXY.includes('localhost'));
    assert.ok(launch.env.NO_PROXY.includes('127.0.0.1'));
    assert.equal(launch.env.no_proxy, launch.env.NO_PROXY);
    assert.equal(launch.env.IS_SANDBOX, '1');
    assert.equal(launch.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
    for (const k of Object.keys(polluted)) {
      assert.equal(k in launch.env, false, `${k} should be stripped from launch.env`);
    }
    assert.equal(launch.cmd[0], 'env');
    assert.ok(launch.cmd.includes('ANTHROPIC_AUTH_TOKEN'));
    assert.ok(launch.cmd.includes('CLAUDE_CODE_CHILD_SESSION'));
    assert.ok(launch.cmd.includes('CLAUDECODE'));
    assert.deepEqual(launch.cmd.slice(-5, -1), ['--model', 'claude-opus-5-5', '--dangerously-skip-permissions', '--settings']);
    assert.match(JSON.parse(launch.cmd.at(-1)).hooks.Stop[0].hooks[0].command, /claude-worker-hook\.mjs/);

    // When proxy arg is omitted and no ambient proxy env is set, claude launches direct
    const savedProxy = { HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY, http_proxy: process.env.http_proxy, https_proxy: process.env.https_proxy };
    delete process.env.HTTP_PROXY; delete process.env.HTTPS_PROXY; delete process.env.http_proxy; delete process.env.https_proxy;
    try {
      const directLaunch = buildWorkerLaunch('claude', '/tmp', 'claude-sonnet', '', {});
      assert.equal(directLaunch.env.https_proxy, undefined);
      assert.equal(directLaunch.env.HTTPS_PROXY, undefined);
    } finally {
      for (const [k, v] of Object.entries(savedProxy)) {
        if (v !== undefined) process.env[k] = v;
      }
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('model scheduler applies convex pacing curve, expiring-surplus boost, multi-window throttle, and rate-limit failover', () => {
  // Convex curve: conservative early, ramps up near reset
  assert.ok(targetUsageForProgress(0.25) < 0.35);
  assert.ok(targetUsageForProgress(0.5) < 0.52);
  assert.ok(targetUsageForProgress(0.9) > 0.85);

  const HOUR = 3_600_000;
  const fullPolicyPath = createFullModelsPolicyFixture('models-pacing.json');
  let fakeNow = Date.parse('2026-11-27T09:00:00+09:00');
  const scheduler = createModelScheduler({
    policyPath: fullPolicyPath,
    now: () => fakeNow,
    disablePersist: true,
  });

  // 1. Early in window: burning 80% of agy 5h quota & claude 7d quota throttles both -> shifts general task to opencode/kimi-k3.1-pro
  scheduler.setPoolWindowUsage('agy', '5h', 24, { resetInMs: 4.5 * HOUR, now: fakeNow });
  scheduler.setPoolWindowUsage('claude', '7d', 110, { resetInMs: 6 * 24 * HOUR, now: fakeNow });
  const agyEval = scheduler.evaluatePoolPacing('agy', fakeNow);
  const claudeEval = scheduler.evaluatePoolPacing('claude', fakeNow);
  assert.equal(agyEval.status, 'hot');
  assert.equal(claudeEval.status, 'hot');
  assert.ok(agyEval.pacingScore < -20);
  assert.ok(claudeEval.pacingScore < -20);
  const shiftedGeneral = scheduler.selectModel({ taskType: 'general', text: '综合分析需求', now: fakeNow });
  assert.equal(shiftedGeneral.model, 'opencode/kimi-k3.1-pro');

  // 2. Expiring surplus ("快要重置了多用"): zhipu (5h only) at 88% elapsed with low usage gets strong boost over codebuddy
  scheduler.setPoolWindowUsage('zhipu', '5h', 1, { resetInMs: 0.6 * HOUR, now: fakeNow });
  const zhipuEval = scheduler.evaluatePoolPacing('zhipu', fakeNow);
  assert.equal(zhipuEval.status, 'expiring_surplus');
  assert.ok(zhipuEval.pacingScore > 10);
  const lightPick = scheduler.selectModel({ taskType: 'light', text: '跑个简单检查', now: fakeNow });
  assert.equal(lightPick.model, 'zhipu/glm-5.4');

  // 3. Multi-window constraint & shared pool: relay 7d at 92% early in week throttles gpt-6.3-astra
  scheduler.setPoolWindowUsage('relay', '7d', 166, { resetInMs: 6 * 24 * HOUR, now: fakeNow });
  const subEval = scheduler.evaluatePoolPacing('relay', fakeNow);
  assert.equal(subEval.status, 'hot');
  scheduler.resetPool('agy', fakeNow); // agy healthy again
  const choreShifted = scheduler.selectModel({ taskType: 'chore', text: '整理仓库里的杂活文件', now: fakeNow });
  assert.notEqual(choreShifted.pool, 'relay');

  // 4. Rate-limit detection & failover + automatic window rollover
  assert.equal(detectRateLimitError('Error 429: rate limit exceeded'), true);
  assert.equal(detectRateLimitError('任务已完成'), false);
  scheduler.resetPool('all', fakeNow);
  scheduler.markRateLimited({ pool: 'relay', cooldownMs: 2 * HOUR, now: fakeNow });
  const choreFallback = scheduler.selectModel({ taskType: 'chore', text: '整理仓库里的杂活文件', now: fakeNow });
  assert.notEqual(choreFallback.pool, 'relay');

  // Advance past cooldown & 5h window reset -> relay recovers automatically
  fakeNow += 6 * HOUR;
  const choreRecovered = scheduler.selectModel({ taskType: 'chore', text: '整理仓库里的杂活文件', now: fakeNow });
  assert.equal(choreRecovered.model, 'relay/gpt-6.3-astra');
});

test('service RPC supports model_recommend, quota_status, quota_set, quota_reset and dynamic worker_send', async () => {
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'service-quota.sock');

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    disableTmuxFallback: true,
    workerStartupTimeoutMs: 1000,
    pollMs: 20,
    probeCapabilities: async () => ({ checkedAt: Date.now(), clients: [] }),
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-quota-test',
      maxWorkers: 2,
      modelPolicyFile: createFullModelsPolicyFixture('models-quota-rpc.json'),
      router: { client: 'agy', windowName: 'router' },
      workerDefaults: { client: 'auto', model: null },
      projects: [{ id: 'demo-app', cwd: tmpRoot, description: 'Demo' }],
    },
  });

  try {
    const rec = await rpcCall('model_recommend', { text: '整理仓库里的杂活文件' }, { socketPath: sock });
    assert.equal(rec.client, 'pi');
    assert.equal(rec.model, 'relay/gpt-6.3-astra');

    // Keep codebuddy 1d window on-pace so wall-clock afternoon expiring_surplus doesn't skew frontend_small routing.
    await rpcCall('quota_set', { pool: 'codebuddy', window: '1d', used: 80 }, { socketPath: sock });

    const dispatched = await rpcCall('worker_send', { project: 'demo-app', text: '微调弹窗按钮颜色' }, { socketPath: sock });
    assert.match(dispatched.taskId, /^T\d{3,}$/);
    assert.equal(dispatched.client, 'claude');
    assert.equal(dispatched.model, 'claude-sonnet-5-5');
    assert.equal(dispatched.taskType, 'frontend_small');
    await new Promise(r => setTimeout(r, 80));

    await rpcCall('quota_set', { pool: 'codebuddy', window: '1d', used: 40 }, { socketPath: sock });
    const q = await rpcCall('quota_status', {}, { socketPath: sock });
    const cb = q.pools.find(p => p.poolId === 'codebuddy');
    assert.equal(cb.windows[0].used, 40);

    await rpcCall('quota_reset', { pool: 'codebuddy' }, { socketPath: sock });
    const q2 = await rpcCall('quota_status', {}, { socketPath: sock });
    assert.equal(q2.pools.find(p => p.poolId === 'codebuddy').windows[0].used, 0);
  } finally {
    await svc.close();
  }
});

test('model scheduler loads rules from config/models.json and hot-reloads on file edits', async () => {
  const policyFile = createFullModelsPolicyFixture('models-hot.json');
  const initialPolicy = JSON.parse(readFileSync(policyFile, 'utf8'));

  const fakeNow = Date.parse('2026-11-27T10:00:00+09:00');
  const scheduler = createModelScheduler({
    policyPath: policyFile,
    now: () => fakeNow,
    disablePersist: true,
  });

  // Initial config: codebuddy has 100 pts/day and chore routes to relay/gpt-6.3-astra
  assert.equal(scheduler.getQuotaSummary(fakeNow).pools.find(p => p.poolId === 'codebuddy').windows[0].budget, 100);
  assert.equal(scheduler.selectModel({ taskType: 'chore', text: '整理杂活', now: fakeNow }).model, 'relay/gpt-6.3-astra');

  // Edit policy file on disk: bump codebuddy daily points to 200 & prefer opencode/kimi-k3.1-pro for backend
  await new Promise(r => setTimeout(r, 20));
  const updatedPolicy = structuredClone(initialPolicy);
  updatedPolicy.pools.codebuddy.windows['1d'].budget = 200;
  updatedPolicy.profiles.find(p => p.id === 'pi/opencode/kimi-k3.1-pro').fit.backend = 99;
  writeFileSync(policyFile, JSON.stringify(updatedPolicy, null, 2));

  // Picks up new budget & routing immediately without restarting
  assert.equal(scheduler.getQuotaSummary(fakeNow).pools.find(p => p.poolId === 'codebuddy').windows[0].budget, 200);
  assert.equal(scheduler.selectModel({ taskType: 'backend', text: '写接口', now: fakeNow }).model, 'opencode/kimi-k3.1-pro');

  // Also verify loadConfig() does not shadow hot-reloaded enabled=false changes via cfg.modelPolicy
  const cfgDir = join(tmpRoot, 'hot-reload-cfg');
  mkdirSync(cfgDir, { recursive: true });
  const cfgPath = join(cfgDir, 'lightspace.json');
  const hotModelsPath = join(cfgDir, 'models.json');
  writeFileSync(hotModelsPath, JSON.stringify(initialPolicy, null, 2));
  writeFileSync(cfgPath, JSON.stringify({ modelPolicyFile: 'models.json' }, null, 2));
  const loadedCfg = loadConfig({ LIGHTSPACE_CONFIG: cfgPath, LIGHTSPACE_STATE: join(cfgDir, 'state') });
  const cfgScheduler = createModelScheduler({
    getConfig: () => loadedCfg,
    policyPath: hotModelsPath,
    now: () => fakeNow,
    disablePersist: true,
  });
  assert.equal(cfgScheduler.selectModel({ taskType: 'chore', text: '整理杂活', now: fakeNow }).model, 'relay/gpt-6.3-astra');
  await new Promise(r => setTimeout(r, 20));
  const disabledPolicy = structuredClone(initialPolicy);
  disabledPolicy.profiles.find(p => p.id === 'pi/relay/gpt-6.3-astra').enabled = false;
  writeFileSync(hotModelsPath, JSON.stringify(disabledPolicy, null, 2));
  assert.notEqual(cfgScheduler.selectModel({ taskType: 'chore', text: '整理杂活', now: fakeNow }).model, 'relay/gpt-6.3-astra');
});

test('recordUsage falls back to the pool named after the client when no profile matches (router model=null)', () => {
  const dir = join(tmpRoot, 'record-usage-fallback');
  mkdirSync(dir, { recursive: true });
  const policyPath = join(dir, 'models.json');
  writeFileSync(policyPath, JSON.stringify({
    pools: {
      claude: { windows: { '5h': { budget: 10, durationHours: 5 } } },
      agy: { windows: { '5h': { budget: 10, durationHours: 5 } } },
    },
    profiles: [{ id: 'agy/default', client: 'agy', model: null, pool: 'agy', fit: {} }],
  }));
  const fakeNow = Date.parse('2026-11-27T10:00:00+09:00');
  const scheduler = createModelScheduler({ policyPath, now: () => fakeNow, disablePersist: true, watchPolicyFile: false });
  const res = scheduler.recordUsage({ client: 'claude', model: null, units: 0.5 });
  assert.ok(res, 'claude usage should be recorded via client-named pool');
  const claudePool = scheduler.getQuotaSummary(fakeNow).pools.find(p => p.poolId === 'claude');
  assert.equal(claudePool.windows[0].used, 0.5);
  // 没有同名池也没有 profile 的客户端仍然不计入
  assert.equal(scheduler.recordUsage({ client: 'unknown-cli', model: null, units: 1 }), null);
});

test('Weixin reply automatically appends context k-tokens, G quotas (excluding C), and >200K maintenance hint', async () => {
  const barScreen = [
    '──────────────────────────────',
    '>',
    '──────────────────────────────',
    'Gemini 4 Neon (Medium) │ Ctx:2% │ G:2h39m 21%/5d22h 21% │ C:0m 0%/0m 0%',
  ].join('\n');
  const parsed = parseAgyStatusBar(barScreen);
  assert.deepEqual(parsed, { ctxPct: 2, geminiQuotas: ['2h39m 21%', '5d22h 21%'], tokenSpeed: null });

  assert.equal(
    formatWeixinStatusFooter({ contextTokens: 16202, statusBar: parsed }),
    '上下文16k | 2h39m 21% | 5d22h 21%',
  );
  assert.equal(
    formatWeixinStatusFooter({ contextTokens: 205400, statusBar: parsed }),
    '上下文205k | 2h39m 21% | 5d22h 21%\n提示：上下文已超200K，可发 /compact 压缩，或发 /new 重开对话',
  );
  assert.equal(
    formatWeixinStatusFooter({ contextTokens: null, statusBar: parsed }),
    '上下文2% | 2h39m 21% | 5d22h 21%',
  );
  assert.equal(
    formatWeixinStatusFooter({ contextTokens: null, statusBar: { ctxPct: null, geminiQuotas: [] } }),
    '',
  );

  // End-to-end: Stop hook reads token usage -> router_turn_done appends footer to Weixin reply
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'service-footer.sock');
  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    disableTmuxFallback: true,
    pollMs: 20,
    flushIntervalMs: 50,
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-footer-test',
      maxWorkers: 1,
      router: { client: 'agy', windowName: 'router' },
      projects: [],
    },
  });

  const routerWin = fakeTmux.windows.get(svc.router.windowId);
  routerWin.screen = barScreen;

  await rpcCall('weixin_inject_test', { userId: 'wx-u1', text: '测试' }, { socketPath: sock });
  await new Promise(r => setTimeout(r, 100));

  const hookOpts = { env: { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: sock }, socketPath: sock };
  const t1 = join(tmpRoot, 'footer-under.jsonl');
  writeFileSync(t1, JSON.stringify({
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    input_tokens: 2254,
    cache_read_tokens: 13865,
    output_tokens: 83,
    content: '正常回复',
  }) + '\n');
  await handleHookEvent({
    hookEventName: 'Stop',
    terminationReason: 'NO_TOOL_CALL',
    conversationId: 'conv-footer',
    transcriptPath: t1,
  }, hookOpts);
  assert.equal(fakeWx.sentTexts.length, 1);
  assert.equal(fakeWx.sentTexts[0].text, '正常回复\n\n上下文16k | 2h39m 21% | 5d22h 21%');

  const t2 = join(tmpRoot, 'footer-over.jsonl');
  writeFileSync(t2, JSON.stringify({
    step_index: 4,
    type: 'PLANNER_RESPONSE',
    input_tokens: 15000,
    cache_read_tokens: 195000,
    output_tokens: 400,
    content: '长对话回复',
  }) + '\n');
  await handleHookEvent({
    hookEventName: 'Stop',
    terminationReason: 'NO_TOOL_CALL',
    conversationId: 'conv-footer',
    transcriptPath: t2,
  }, hookOpts);
  assert.equal(fakeWx.sentTexts.length, 2);
  assert.equal(
    fakeWx.sentTexts[1].text,
    '长对话回复\n\n上下文210k | 2h39m 21% | 5d22h 21%\n提示：上下文已超200K，可发 /compact 压缩，或发 /new 重开对话',
  );

  await svc.close();
});

test('Status bar token speed and clipped 7d quota pct restored from agy usage cache', async () => {
  // Wide Router pane: the full status line fits.
  const wide = 'Gemini 4 Neon (Medium) │ Ctx:6% │ 65t/s │ G:4h16m 2%/16h41m 84% │ C:0%/0%';
  assert.deepEqual(parseAgyStatusBar(wide), {
    ctxPct: 6, geminiQuotas: ['4h16m 2%', '16h41m 84%'], tokenSpeed: '65t/s',
  });

  // Narrow Router pane: the newly added token speed pushes the 7d pct off-screen.
  const narrow = 'Gemini 4 Neon (Medium) │ Ctx:9% │ 50t/s │ G:3h07m 4%/15h32m';
  assert.deepEqual(parseAgyStatusBar(narrow), {
    ctxPct: 9, geminiQuotas: ['3h07m 4%', '15h32m'], tokenSpeed: '50t/s',
  });
  assert.deepEqual(parseAgyStatusBar('Gemini 4 Neon (Medium) │ Ctx:9% │ 50t/s'), {
    ctxPct: 9, geminiQuotas: [], tokenSpeed: '50t/s',
  });

  const now = 1797067362000;
  const cachePath = join(tmpRoot, 'usage-cache.json');
  writeFileSync(cachePath, JSON.stringify({
    ts: now / 1000,
    gemini: {
      five_hour: { pct: 4.02, reset_at: now / 1000 + 11220 },
      seven_day: { pct: 83.93, reset_at: now / 1000 + 55920 },
    },
    claude: { five_hour: { pct: 0, reset_at: null }, seven_day: { pct: 0, reset_at: null } },
  }));
  assert.deepEqual(loadAgyQuotaCache(cachePath, now), {
    fiveHour: { pct: 4, resetAt: now / 1000 + 11220 },
    sevenDay: { pct: 84, resetAt: now / 1000 + 55920 },
  });
  assert.equal(loadAgyQuotaCache(cachePath, now + 31 * 60_000), null);
  assert.equal(loadAgyQuotaCache(join(tmpRoot, 'missing-usage-cache.json'), now), null);

  const cache = loadAgyQuotaCache(cachePath, now);
  const footer = (statusBar, quotaCache = cache) => formatWeixinStatusFooter({
    contextTokens: 88308, statusBar, quotaCache, now,
  });
  assert.equal(footer(parseAgyStatusBar(wide)), '上下文88k | 65t/s | 4h16m 2% | 16h41m 84%');
  assert.equal(footer(parseAgyStatusBar(narrow)), '上下文88k | 50t/s | 3h07m 4% | 15h32m 84%');
  // Even when the G: block is clipped entirely, both windows come from the cache.
  assert.equal(
    footer(parseAgyStatusBar('Gemini 4 Neon (Medium) │ Ctx:9% │ 50t/s')),
    '上下文88k | 50t/s | 3h07m 4% | 15h32m 84%',
  );
  // No cache: drop the %-less bucket instead of showing a bare countdown.
  assert.equal(footer(parseAgyStatusBar(narrow), null), '上下文88k | 50t/s | 3h07m 4%');
  assert.equal(
    formatWeixinStatusFooter({ contextTokens: 205400, statusBar: parseAgyStatusBar(narrow), quotaCache: cache, now }),
    '上下文205k | 50t/s | 3h07m 4% | 15h32m 84%\n提示：上下文已超200K，可发 /compact 压缩，或发 /new 重开对话',
  );
  assert.equal(
    formatWeixinStatusFooter({ contextTokens: null, statusBar: parseAgyStatusBar(narrow), quotaCache: cache, now }),
    '上下文9% | 50t/s | 3h07m 4% | 15h32m 84%',
  );

  // End-to-end: Stop hook -> router_turn_done reads the live cache and appends the footer.
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const liveCachePath = join(tmpRoot, 'usage-cache-live.json');
  const ts = Date.now() / 1000;
  writeFileSync(liveCachePath, JSON.stringify({
    ts,
    gemini: {
      five_hour: { pct: 4.02, reset_at: ts + 11220 },
      seven_day: { pct: 83.93, reset_at: ts + 55920 },
    },
  }));
  const sock = join(tmpRoot, 'service-footer-speed.sock');
  const svc = await startLightspaceService({
    socketPath: sock,
    agyQuotaCachePath: liveCachePath,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    disableTmuxFallback: true,
    pollMs: 20,
    flushIntervalMs: 50,
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-footer-speed-test',
      maxWorkers: 1,
      router: { client: 'agy', windowName: 'router' },
      projects: [],
    },
  });
  fakeTmux.windows.get(svc.router.windowId).screen = narrow;
  await rpcCall('weixin_inject_test', { userId: 'wx-u1', text: '测试' }, { socketPath: sock });
  await new Promise(r => setTimeout(r, 100));
  const hookOpts = { env: { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: sock }, socketPath: sock };
  const transcript = join(tmpRoot, 'footer-speed.jsonl');
  writeFileSync(transcript, JSON.stringify({
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    input_tokens: 2254,
    cache_read_tokens: 13865,
    output_tokens: 83,
    content: '正常回复',
  }) + '\n');
  await handleHookEvent({
    hookEventName: 'Stop',
    terminationReason: 'NO_TOOL_CALL',
    conversationId: 'conv-footer-speed',
    transcriptPath: transcript,
  }, hookOpts);
  assert.equal(fakeWx.sentTexts.length, 1);
  assert.equal(fakeWx.sentTexts[0].text, '正常回复\n\n上下文16k | 50t/s | 3h07m 4% | 15h32m 84%');
  await svc.close();
});

test('Weixin reply includes dispatched worker model and avoids duplication when already mentioned', async () => {
  assert.equal(
    formatDispatchSummary([{ project: 'marketing', client: 'pi', model: 'relay/gpt-6.3-astra', profileId: 'pi/relay/gpt-6.3-astra' }], '已派发给推广项目 Worker'),
    '派发模型：marketing → pi/relay/gpt-6.3-astra',
  );
  assert.equal(
    formatDispatchSummary([{ project: 'marketing', client: 'pi', model: 'relay/gpt-6.3-astra', profileId: 'pi/relay/gpt-6.3-astra' }], '已派发给 marketing（pi/relay/gpt-6.3-astra）'),
    '',
  );

  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'service-dispatch-model.sock');
  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    disableTmuxFallback: true,
    pollMs: 20,
    flushIntervalMs: 50,
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-dispatch-model-test',
      maxWorkers: 2,
      modelPolicyFile: createFullModelsPolicyFixture('models-dispatch.json'),
      router: { client: 'agy', windowName: 'router' },
      workerDefaults: { client: 'auto', model: null },
      projects: [{ id: 'marketing', cwd: tmpRoot, description: '推广项目数据统计', aliases: ['推广'] }],
    },
  });

  try {
    const routerWin = fakeTmux.windows.get(svc.router.windowId);
    routerWin.screen = 'Gemini 4 Neon (Medium) │ Ctx:2% │ G:2h27m 24%/5d22h 22%\n';

    await rpcCall('weixin_inject_test', { userId: 'wx-u1', text: '帮我看看推广项目, 取一下最新数据' }, { socketPath: sock });
    await new Promise(r => setTimeout(r, 80));

    // Dispatch worker -> should pick pi/relay/gpt-6.3-astra
    const dispatched = await rpcCall('worker_send', {
      project: 'marketing',
      text: '请查看一下推广项目（marketing）当前状态，执行/获取最新数据，并把最新的关键数据和情况汇总反馈给我。',
    }, { socketPath: sock });
    assert.equal(dispatched.profileId, 'pi/relay/gpt-6.3-astra');

    // Case 1: Router reply omits model -> service automatically includes 派发模型 line above status footer
    await rpcCall('router_turn_done', {
      text: '已派发给推广项目（`marketing`）Worker 去检查当前状态并拉取最新数据。',
      conversationId: 'conv-disp',
      stepIndex: 1,
      contextTokens: 14200,
    }, { socketPath: sock });
    assert.equal(fakeWx.sentTexts.length, 1);
    assert.equal(
      fakeWx.sentTexts[0].text,
      '已派发给推广项目（marketing）Worker 去检查当前状态并拉取最新数据。\n\n派发模型：marketing → pi/relay/gpt-6.3-astra\n上下文14k | 2h27m 24% | 5d22h 22%',
    );

    // Case 2: Router reply already mentions the model -> no duplicate 派发模型 line
    await rpcCall('worker_send', {
      project: 'marketing',
      text: '再取一下最新数据',
    }, { socketPath: sock });
    await rpcCall('router_turn_done', {
      text: '已使用 pi/relay/gpt-6.3-astra 派发给推广项目 Worker。',
      conversationId: 'conv-disp',
      stepIndex: 2,
      contextTokens: 15000,
    }, { socketPath: sock });
    assert.equal(fakeWx.sentTexts.length, 2);
    assert.equal(
      fakeWx.sentTexts[1].text,
      '已使用 pi/relay/gpt-6.3-astra 派发给推广项目 Worker。\n\n上下文15k | 2h27m 24% | 5d22h 22%',
    );
  } finally {
    await svc.close();
  }
});


test('notes store supports CRUD, persistence, category/tag normalization, and search', () => {
  const notesFile = join(tmpRoot, 'notes-unit.json');
  let clock = 1_700_000_000_000;
  const store = createNotesStore({ filePath: notesFile, now: () => (clock += 1000) });

  assert.equal(normalizeCategory('想法'), 'idea');
  assert.equal(normalizeCategory('待办'), 'todo');
  assert.equal(normalizeCategory('感悟'), 'thought');
  assert.equal(normalizeCategory('碎碎念'), 'memo');
  assert.equal(categoryLabel('idea'), '想法');
  assert.deepEqual(normalizeTags('lightspace, #灵感，lightspace'), ['lightspace', '灵感']);

  const n1 = store.add({ content: '想给轻空间做一个语音转文字的插件\n后续再看要不要接', category: '想法', tags: ['lightspace', '语音'], source: 'router' });
  assert.equal(n1.id, 'N001');
  assert.equal(n1.category, 'idea');
  assert.equal(n1.title, '想给轻空间做一个语音转文字的插件');

  const n2 = store.add({ title: '今日感悟', content: '先把零碎想法收集起来，不急着马上做', category: 'thought', tags: ['节奏'], source: 'panel' });
  assert.equal(n2.id, 'N002');
  assert.equal(store.count(), 2);
  assert.equal(store.list()[0].id, n2.id); // newest first

  const updated = store.update(n1.id, { title: '语音转文字插件想法', category: 'todo', tags: ['lightspace'] });
  assert.equal(updated.category, 'todo');
  assert.equal(store.list()[0].id, n1.id); // updatedAt bumped -> now newest
  assert.equal(store.list({ category: 'todo' }).length, 1);
  assert.equal(store.list({ query: '节奏' }).length, 1);

  // Reload from disk verifies persistence & next sequential ID
  const reloaded = createNotesStore({ filePath: notesFile });
  assert.equal(reloaded.count(), 2);
  assert.equal(reloaded.get(n1.id).title, '语音转文字插件想法');
  const n3 = reloaded.add({ content: '第三条笔记' });
  assert.equal(n3.id, 'N003');

  reloaded.remove(n2.id);
  reloaded.remove(n3.id);
  assert.equal(reloaded.count(), 1);

  // Legacy hex IDs auto-migrate to N001, N002...
  const legacyFile = join(tmpRoot, 'notes-legacy.json');
  writeFileSync(legacyFile, JSON.stringify([
    { id: 'N98AAF7B', title: '旧笔记', content: '旧内容', category: 'idea', tags: [], source: 'router', createdAt: 1000, updatedAt: 1000 },
  ]));
  const migrated = createNotesStore({ filePath: legacyFile });
  assert.equal(migrated.list()[0].id, 'N001');
  assert.equal(migrated.add({ content: '新笔记' }).id, 'N002');
  // 旧数据无 updates/status：兼容为 open + 空 updates，原字段不丢
  assert.equal(migrated.get('N001').status, 'open');
  assert.deepEqual(migrated.get('N001').updates, []);
  assert.equal(migrated.get('N001').content, '旧内容');
});

test('note updates: add/edit/remove with taskId, auto done status, persistence and legacy compat', () => {
  const f = join(tmpRoot, 'notes-updates.json');
  let clock = 5000;
  const store = createNotesStore({ filePath: f, now: () => (clock += 1000) });
  const n = store.add({ content: '整理周报模板' });
  assert.equal(n.status, 'open');
  const { update } = store.addUpdate(n.id, { summary: '  已完成模板 ', taskId: 'T123' });
  assert.equal(update.id, 'U1');
  assert.equal(update.taskId, 'T123');
  assert.equal(store.get(n.id).status, 'done');
  assert.throws(() => store.addUpdate(n.id, { summary: '  ' }), /不能为空/);
  store.addUpdate(n.id, { summary: '补充说明', status: 'open' });
  assert.equal(store.get(n.id).status, 'open');
  assert.equal(store.list({ status: 'done' }).length, 0);
  store.editUpdate(n.id, 'U2', { summary: '改写', taskId: 'T9', status: 'done' });
  assert.equal(store.get(n.id).updates[1].taskId, 'T9');
  assert.equal(store.list({ status: 'done' }).length, 1);
  assert.equal(store.list({ query: 'T9' }).length, 1);
  const reloaded = createNotesStore({ filePath: f });
  assert.equal(reloaded.get(n.id).updates.length, 2);
  reloaded.removeUpdate(n.id, 'U1');
  reloaded.removeUpdate(n.id, 'U2');
  assert.equal(reloaded.get(n.id).status, 'open');
  // 仅有 updates 无 status 的数据视为 done
  const g = join(tmpRoot, 'notes-updates-nostatus.json');
  writeFileSync(g, JSON.stringify([{ id: 'N001', title: 't', content: 'c', createdAt: 1, updates: [{ summary: 'x', taskId: 'T1', createdAt: 2 }] }]));
  assert.equal(createNotesStore({ filePath: g }).get('N001').status, 'done');
});

test('archived notes are hidden from default list and panel home, visible under archived filter', () => {
  const f = join(tmpRoot, 'notes-archived.json');
  const store = createNotesStore({ filePath: f });
  const a = store.add({ content: '保留的笔记', category: 'idea' });
  const b = store.add({ content: '要归档的笔记', category: 'idea' });
  store.update(b.id, { status: '归档' });
  assert.equal(store.get(b.id).status, 'archived');
  assert.deepEqual(store.list().map(n => n.id), [a.id]);
  assert.deepEqual(store.list({ status: 'archived' }).map(n => n.id), [b.id]);
  assert.equal(store.list({ status: 'all' }).length, 2);
  assert.equal(store.archivedCount(), 1);
  assert.equal(createNotesStore({ filePath: f }).get(b.id).status, 'archived');
  const status = { notes: [...store.list(), ...store.list({ status: 'archived' })] };
  assert.deepEqual(buildNoteEntries(status, 'all').map(n => n.id), [a.id]);
  assert.deepEqual(buildNoteEntries(status, 'idea').map(n => n.id), [a.id]);
  assert.deepEqual(buildNoteEntries(status, 'archived').map(n => n.id), [b.id]);
  assert.ok(NOTE_FILTER_ORDER.includes('archived'));
});

test('note mode end-to-end: /note & /笔记 tag Router inbox, space_note MCP CRUD works without dispatching workers', async () => {
  assert.deepEqual(parseNoteCommand('/note 随手记个点子'), { content: '随手记个点子' });
  assert.deepEqual(parseNoteCommand('[微信消息] /笔记：想做一个自动周报'), { content: '想做一个自动周报' });
  assert.deepEqual(parseNoteCommand('#笔记 今天有点感悟'), { content: '今天有点感悟' });
  assert.deepEqual(parseNoteCommand('/note'), { content: '' });
  assert.equal(parseNoteCommand('帮我修一个 bug'), null);

  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'service-notes.sock');
  writeFileSync(join(process.env.LIGHTSPACE_STATE, 'inbox.json'), '[]');
  writeFileSync(join(process.env.LIGHTSPACE_STATE, 'tasks.json'), '[]');
  writeFileSync(join(process.env.LIGHTSPACE_STATE, 'notes.json'), '[]');

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    disableTmuxFallback: true,
    pollMs: 20,
    flushIntervalMs: 40,
    probeCapabilities: async () => ({ checkedAt: Date.now(), clients: [] }),
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-notes-test',
      maxWorkers: 2,
      router: { client: 'agy', windowName: 'router' },
      projects: [{ id: 'demo', cwd: tmpRoot, description: 'Demo' }],
    },
  });

  try {
    // SessionStart guideline includes 笔记模式 & space_note instructions
    const ss = await handleHookEvent(
      { hookEventName: 'SessionStart' },
      { env: { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: sock }, socketPath: sock },
    );
    assert.match(ss.injectSteps[0].systemMessage.systemMessage, /笔记模式/);
    assert.match(ss.injectSteps[0].systemMessage.systemMessage, /space_note/);

    // Weixin /note injects [微信消息] [笔记模式] into Router
    const inj = await rpcCall('weixin_inject_test', { userId: 'wx-u1', text: '/笔记 想做一个每日复盘模板' }, { socketPath: sock });
    assert.equal(inj.noteMode, true);
    await new Promise(r => setTimeout(r, 100));
    const routerWin = fakeTmux.windows.get(svc.router.windowId);
    assert.ok(routerWin.sentText.join('').includes('[微信消息] [笔记模式] 想做一个每日复盘模板'));

    // Router calls space_note MCP tool (add -> list -> update -> delete)
    const addRes = await handleMcpRequest({
      id: 10,
      method: 'tools/call',
      params: {
        name: 'space_note',
        arguments: {
          action: 'add',
          title: '每日复盘模板',
          content: '整理一个轻量每日复盘模板，记录收获与卡点',
          category: 'idea',
          tags: ['复盘', '模板'],
        },
      },
    }, { role: 'router', socketPath: sock });
    assert.equal(addRes.result.isError, undefined);
    const added = JSON.parse(addRes.result.content[0].text);
    assert.equal(added.note.title, '每日复盘模板');
    assert.equal(added.note.source, 'router');

    // Worker role cannot call space_note
    const workerDeny = await handleMcpRequest({
      id: 11,
      method: 'tools/call',
      params: { name: 'space_note', arguments: { action: 'list' } },
    }, { role: 'worker', socketPath: sock });
    assert.equal(workerDeny.result.isError, true);

    // Overview exposes notes & notesCount, and zero worker tasks were dispatched
    const st = await rpcCall('status', {}, { socketPath: sock });
    assert.equal(st.notesCount, 1);
    assert.equal(st.notes[0].id, added.note.id);
    assert.equal(st.tasks.length, 0);

    // Update & delete via RPC
    const upd = await rpcCall('notes_update', { id: added.note.id, title: '每日复盘模板 v2', category: 'todo' }, { socketPath: sock });
    assert.equal(upd.note.title, '每日复盘模板 v2');
    assert.equal(upd.note.category, 'todo');

    const withUpd = await rpcCall('notes_update', { id: added.note.id, result: '模板已落地', taskId: 'T77' }, { socketPath: sock });
    assert.equal(withUpd.note.status, 'done');
    assert.equal(withUpd.note.updates[0].taskId, 'T77');
    const got = await rpcCall('notes_get', { id: added.note.id }, { socketPath: sock });
    assert.equal(got.updates.length, 1);
    const rm = await rpcCall('notes_update_delete', { id: added.note.id, updateId: 'U1' }, { socketPath: sock });
    assert.equal(rm.note.status, 'open');

    const del = await rpcCall('notes_delete', { id: added.note.id }, { socketPath: sock });
    assert.equal(del.deleted, true);
    assert.equal(del.total, 0);
  } finally {
    await svc.close();
  }
});

test('panel unified view with notes box, filter chips, built-in editor modal, and $EDITOR format roundtrip work', () => {
  const sampleNotes = [
    {
      id: 'N1111111',
      title: '给面板加上笔记模式',
      content: '零碎想法先记下来，不需要立即派发任务。',
      category: 'idea',
      tags: ['lightspace', '笔记'],
      source: 'router',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_100_000,
    },
    {
      id: 'N2222222',
      title: '周末买咖啡豆',
      content: '埃塞俄比亚耶加雪菲浅烘',
      category: 'todo',
      tags: ['生活'],
      source: 'panel',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_050_000,
    },
  ];

  const baseState = {
    focus: 'notes',
    workerIdx: 0,
    taskIdx: 0,
    clientIdx: 0,
    noteIdx: 0,
    noteCategory: 'all',
    notePreviewScroll: 0,
    noteEditor: null,
    modal: null,
    confirm: null,
    toast: null,
    capabilities: { clients: [] },
    status: {
      service: { pid: 123, tmuxSession: 'lightspace', startedAt: 1_000_000, maxWorkers: 3 },
      router: { client: 'agy', model: null, alive: true, ready: true, busy: false },
      weixin: { connected: true, accountId: 'wx-1' },
      inboxPending: 0,
      projects: [],
      workers: [],
      tasks: [],
      notes: sampleNotes,
      notesCount: 2,
    },
  };

  // Wide & narrow unified rendering: notes live alongside workers/tasks
  const wideFrame = stripAnsi(renderPanelFrame(baseState, { cols: 112, rows: 28, now: 1_030_000 }));
  assert.ok(!wideFrame.includes('[1]总览'));
  assert.ok(wideFrame.includes('Router & Workers'));
  assert.ok(wideFrame.includes('任务列表'));
  assert.ok(wideFrame.includes('笔记 (2/2)'));
  assert.ok(wideFrame.includes('全部 2'));
  assert.ok(wideFrame.includes('给面板加上笔记模式'));
  assert.ok(wideFrame.includes('零碎想法先记下来'));
  assert.ok(wideFrame.includes('[f]筛选'));

  const narrowFrame = stripAnsi(renderPanelFrame(baseState, { cols: 76, rows: 30, now: 1_030_000 }));
  assert.ok(narrowFrame.includes('笔记 (2/2)'));
  assert.ok(narrowFrame.includes('Router & Workers'));
  assert.ok(narrowFrame.includes('零碎想法先记下来'));

  // Frame lines all keep exact terminal width
  for (const line of wideFrame.split('\n')) assert.equal(displayWidth(line), 112);

  const dims = { cols: 112, rows: 28 };
  const probe = hitTestPanel(baseState, 1, 1, dims);
  const nb = probe.layout.notesBox;
  const hitFirstNote = hitTestPanel(baseState, nb.x + 4, nb.listStartY, dims);
  assert.equal(hitFirstNote.zone, 'notesList');
  assert.equal(hitFirstNote.itemIdx, 0);
  assert.equal(hitTestPanel(baseState, nb.x + 4, nb.previewStartY, dims).zone, 'notesPreview');

  // Filter chips are clickable and positioned where rendered
  const todoChip = probe.layout.noteChipBoxes.find(c => c.id === 'todo');
  const chipHit = hitTestPanel(baseState, todoChip.x + 1, todoChip.y, dims);
  assert.equal(chipHit.zone, 'noteFilter');
  assert.equal(chipHit.category, 'todo');
  const wideLines = wideFrame.split('\n');
  const chipLine = wideLines[todoChip.y - 1];
  const chipText = ` ${'待办'} 1 `;
  assert.equal(displayWidth(chipLine.slice(0, chipLine.indexOf(chipText))) + 1, todoChip.x);
  const filtered = stripAnsi(renderPanelFrame({ ...baseState, noteCategory: 'todo' }, { cols: 112, rows: 28 }));
  assert.ok(filtered.includes('笔记 (1/2)'));
  assert.ok(filtered.includes('周末买咖啡豆'));

  // Header has no add button; the notes-title [+新增] is the click target
  assert.ok(!wideLines[1].includes('记一笔'));
  const lab = probe.layout.listAddNoteBox;
  assert.equal(hitTestPanel(baseState, lab.x + 1, lab.y, dims).zone, 'addNote');
  const listTitleLine = wideLines[lab.y - 1];
  const before = listTitleLine.slice(0, listTitleLine.indexOf('[+新增]'));
  assert.equal(displayWidth(before) + 1, lab.x);

  // Built-in editor: content-first, title/tags/category optional
  const ed = createNoteEditorState(null);
  assert.equal(ed.mode, 'add');
  assert.equal(ed.field, 'content');
  applyNoteEditorKey(ed, '第一行', {});
  applyNoteEditorKey(ed, 'A', {});
  applyNoteEditorKey(ed, '', { name: 'backspace' });
  applyNoteEditorKey(ed, '', { name: 'return' });
  applyNoteEditorKey(ed, '第二行', {});
  assert.equal(ed.content, '第一行\n第二行');

  applyNoteEditorKey(ed, '', { name: 'tab' }); // -> title
  assert.equal(ed.field, 'title');
  applyNoteEditorKey(ed, '灵感', {});
  assert.equal(ed.title, '灵感');
  applyNoteEditorKey(ed, '', { name: 'return' }); // -> tags
  assert.equal(ed.field, 'tags');
  applyNoteEditorKey(ed, 'lightspace, 想法', {});
  applyNoteEditorKey(ed, '', { name: 'tab' }); // -> category
  assert.equal(ed.field, 'category');
  applyNoteEditorKey(ed, '', { name: 'right' }); // memo -> idea
  assert.equal(ed.category, 'idea');
  applyNoteEditorKey(ed, '', { name: 'tab', shift: true }); // -> tags
  assert.equal(ed.field, 'tags');
  applyNoteEditorKey(ed, '', { name: 'tab', shift: true });
  applyNoteEditorKey(ed, '', { name: 'tab', shift: true }); // -> content
  assert.equal(ed.field, 'content');
  assert.equal(applyNoteEditorKey(ed, '', { name: 's', ctrl: true }).action, 'save');
  assert.equal(applyNoteEditorKey(ed, '', { name: 'escape' }).action, 'cancel');

  // Editor mouse hit-testing matches rendered positions
  const edDims = { cols: 100, rows: 24 };
  const edState = { ...baseState, noteEditor: ed };
  const edLines = stripAnsi(renderPanelFrame(edState, edDims)).split('\n');
  const findPos = text => {
    const row = edLines.findIndex(l => l.includes(text));
    assert.ok(row >= 0, `rendered editor should contain ${text}`);
    return { x: displayWidth(edLines[row].slice(0, edLines[row].indexOf(text))) + 1, y: row + 1 };
  };
  const savePos = findPos('[ 保存 Ctrl+S ]');
  assert.equal(hitTestPanel(edState, savePos.x + 2, savePos.y, edDims).target, 'save');
  const cancelPos = findPos('[ 取消 Esc ]');
  assert.equal(hitTestPanel(edState, cancelPos.x + 1, cancelPos.y, edDims).target, 'cancel');
  const todoPos = findPos(' 待办 ');
  const hitTodo = hitTestPanel(edState, todoPos.x + 1, todoPos.y, edDims);
  assert.equal(hitTodo.target, 'category');
  assert.equal(hitTodo.category, 'todo');
  const titlePos = findPos('标题:');
  assert.equal(hitTestPanel(edState, titlePos.x, titlePos.y, edDims).field, 'title');
  const tagsPos = findPos('标签:');
  assert.equal(hitTestPanel(edState, tagsPos.x, tagsPos.y, edDims).field, 'tags');
  const contentPos = findPos('第二行');
  assert.equal(hitTestPanel(edState, contentPos.x, contentPos.y, edDims).field, 'content');
  assert.equal(hitTestPanel(edState, 1, 1, edDims).zone, 'modalOutside');

  // Cursor: arrow keys move within content, insert/delete happen at cursor
  const cur = createNoteEditorState(null);
  applyNoteEditorKey(cur, '你好世界', {});
  applyNoteEditorKey(cur, '', { name: 'left' });
  applyNoteEditorKey(cur, '', { name: 'left' });
  applyNoteEditorKey(cur, 'X', {});
  assert.equal(cur.content, '你好X世界');
  applyNoteEditorKey(cur, '', { name: 'backspace' });
  applyNoteEditorKey(cur, '', { name: 'delete' });
  assert.equal(cur.content, '你好界');
  applyNoteEditorKey(cur, '', { name: 'home' });
  applyNoteEditorKey(cur, '', { name: 'return' });
  assert.equal(cur.content, '\n你好界');
  assert.equal(cur.cursor.content, 1);
  applyNoteEditorKey(cur, '', { name: 'up' });
  assert.equal(cur.cursor.content, 0);
  applyNoteEditorKey(cur, '', { name: 'down' });
  applyNoteEditorKey(cur, '', { name: 'end' });
  assert.equal(cur.cursor.content, 4);
  applyNoteEditorKey(cur, '', { name: 'down' }); // last line -> title field
  assert.equal(cur.field, 'title');
  applyNoteEditorKey(cur, 'abc', {});
  applyNoteEditorKey(cur, '', { name: 'home' });
  applyNoteEditorKey(cur, 'Z', {});
  assert.equal(cur.title, 'Zabc');
  // Up/down follow display columns across soft-wrapped lines
  const wrapEd = createNoteEditorState({ id: 'N1', title: '', content: 'abcdefghij', category: 'memo', tags: [] });
  applyNoteEditorKey(wrapEd, '', { name: 'up' }, { contentWidth: 4 }); // abcd|efgh|ij, cursor 10 col 2 -> line1 col2
  assert.equal(wrapEd.cursor.content, 6);

  // Mouse click places the cursor exactly where clicked
  const clickEd = createNoteEditorState({ id: 'N9', title: '标题文本', content: '第一行内容\n第二行', category: 'memo', tags: ['a'] });
  const clickState = { ...baseState, noteEditor: clickEd };
  const clickLines = stripAnsi(renderPanelFrame(clickState, edDims)).split('\n');
  const rowOf = text => clickLines.findIndex(l => l.includes(text));
  const r1 = rowOf('第一行内容');
  const colOf = (row, text) => displayWidth(clickLines[row].slice(0, clickLines[row].indexOf(text))) + 1;
  const hitMid = hitTestPanel(clickState, colOf(r1, '行内容'), r1 + 1, edDims);
  assert.equal(hitMid.field, 'content');
  assert.equal(hitMid.cursor, 2);
  const hitEnd = hitTestPanel(clickState, colOf(r1, '第一行内容') + 40, r1 + 1, edDims);
  assert.equal(hitEnd.cursor, 5);
  const rt = rowOf('标题文本');
  const hitTitle = hitTestPanel(clickState, colOf(rt, '文本'), rt + 1, edDims);
  assert.equal(hitTitle.field, 'title');
  assert.equal(hitTitle.cursor, 2);

  const editorFrame = stripAnsi(renderPanelFrame({ ...baseState, noteEditor: ed }, { cols: 100, rows: 24 }));
  assert.ok(editorFrame.includes('新增笔记'));
  assert.ok(editorFrame.includes('第一行'));

  // External $EDITOR format/parse roundtrip
  const md = formatNoteFile(sampleNotes[0]);
  const parsed = parseNoteFile(md);
  assert.equal(parsed.title, '给面板加上笔记模式');
  assert.equal(parsed.category, 'idea');
  assert.deepEqual(parsed.tags, ['lightspace', '笔记']);
  assert.equal(parsed.content, '零碎想法先记下来，不需要立即派发任务。');
});

test('multi-instance: registry resolution, CLI global arg parsing, isolated weixin store, and dual services', async () => {
  // 1. CLI global arg parsing
  const p1 = parseGlobalArgs(['-i', 'personal', 'status', '--json']);
  assert.equal(p1.instance, 'personal');
  assert.deepEqual(p1.rest, ['status', '--json']);
  const p2 = parseGlobalArgs(['send', '-i', 'keep-in-text']);
  assert.equal(p2.instance, null);
  assert.deepEqual(p2.rest, ['send', '-i', 'keep-in-text']);
  const p3 = parseGlobalArgs(['--home', '/tmp/inst-x', 'up']);
  assert.equal(p3.home, '/tmp/inst-x');
  assert.deepEqual(p3.rest, ['up']);

  // 2. Registry & paths() resolution
  const multiRoot = join(tmpRoot, 'multi');
  const workDir = join(multiRoot, 'work');
  const personalDir = join(multiRoot, 'personal');
  const promoDir = join(multiRoot, 'marketing');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(personalDir, { recursive: true });
  mkdirSync(promoDir, { recursive: true });

  const regFile = join(multiRoot, 'instances.json');
  registerInstance('work', workDir, { setDefault: true, registryPath: regFile });
  registerInstance('personal', personalDir, { registryPath: regFile });
  const reg = loadInstancesRegistry(regFile);
  assert.equal(reg.default, 'work');
  assert.equal(reg.instances.work, workDir);
  assert.equal(reg.instances.personal, personalDir);

  writeFileSync(join(workDir, 'lightspace.json'), JSON.stringify({
    instanceName: 'work',
    workspace: multiRoot,
    tmuxSession: 'lightspace-work',
    projects: [{ id: 'marketing', cwd: promoDir }],
  }));
  writeFileSync(join(personalDir, 'lightspace.json'), JSON.stringify({
    instanceName: 'personal',
    workspace: personalDir,
    tmuxSession: 'lightspace-personal',
    projects: [{ id: 'marketing', cwd: promoDir }],
  }));

  const workEnv = { LIGHTSPACE_INSTANCES_FILE: regFile, LIGHTSPACE_INSTANCE: 'work' };
  const personalEnv = { LIGHTSPACE_INSTANCES_FILE: regFile, LIGHTSPACE_INSTANCE: 'personal' };
  const defaultEnv = { LIGHTSPACE_INSTANCES_FILE: regFile };

  const pWork = paths(workEnv);
  const pPersonal = paths(personalEnv);
  const pDef = paths(defaultEnv);
  assert.equal(pWork.instance, 'work');
  assert.equal(pDef.instance, 'work');
  assert.equal(pPersonal.instance, 'personal');
  assert.notEqual(pWork.socket, pPersonal.socket);
  assert.equal(pWork.state, join(workDir, 'state'));
  assert.equal(pPersonal.state, join(personalDir, 'state'));

  const cfgWork = loadConfig(workEnv);
  const cfgPersonal = loadConfig(personalEnv);
  assert.equal(cfgWork.tmuxSession, 'lightspace-work');
  assert.equal(cfgPersonal.tmuxSession, 'lightspace-personal');
  assert.equal(cfgWork.weixin.stateDir, join(workDir, 'state', 'weixin'));
  assert.equal(cfgPersonal.weixin.stateDir, join(personalDir, 'state', 'weixin'));

  // 3. Isolated per-instance Weixin stores do not collide on session.lock
  const storeA = createLocalWeixinStore(cfgWork.weixin.stateDir);
  const storeB = createLocalWeixinStore(cfgPersonal.weixin.stateDir);
  storeA.saveAccount('wx-work@im.bot', { token: 'tok-work', baseUrl: 'https://example.invalid' });
  storeA.registerAccountId('wx-work@im.bot');
  storeB.saveAccount('wx-personal@im.bot', { token: 'tok-personal', baseUrl: 'https://example.invalid' });
  storeB.registerAccountId('wx-personal@im.bot');

  const lockA = await storeA.acquireLock('sess-a', 'wx-work@im.bot');
  const lockB = await storeB.acquireLock('sess-b', 'wx-personal@im.bot');
  assert.equal(lockA.success, true);
  assert.equal(lockB.success, true);
  // Same store rejects a second concurrent session
  const lockA2 = await storeA.acquireLock('sess-a-conflict', 'wx-work@im.bot');
  assert.equal(lockA2.success, false);
  await storeA.releaseLock('sess-a');
  await storeB.releaseLock('sess-b');

  // 4. Two concurrent Light Space services sharing a project & isolated Weixin/tmux/sockets
  const fakeTmux = createFakeTmux();
  const fakeWxA = createFakeWeixinModules();
  const fakeWxB = createFakeWeixinModules();
  const sockA = join(multiRoot, 'work.sock');
  const sockB = join(multiRoot, 'personal.sock');

  const svcA = await startLightspaceService({
    socketPath: sockA,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWxA.modules,
    configureAgy: false,
    allowTestInject: true,
    pollMs: 10,
    fallbackReadyMs: 50,
    flushIntervalMs: 30,
    config: {
      instanceName: 'work',
      workspace: multiRoot,
      tmuxSession: 'lightspace-work',
      weixin: { enabled: true, stateDir: cfgWork.weixin.stateDir },
      panel: { enabled: false },
      projects: [{ id: 'marketing', cwd: promoDir }],
    },
  });

  const svcB = await startLightspaceService({
    socketPath: sockB,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWxB.modules,
    configureAgy: false,
    allowTestInject: true,
    pollMs: 10,
    fallbackReadyMs: 50,
    flushIntervalMs: 30,
    config: {
      instanceName: 'personal',
      workspace: personalDir,
      tmuxSession: 'lightspace-personal',
      weixin: { enabled: true, stateDir: cfgPersonal.weixin.stateDir },
      panel: { enabled: false },
      projects: [{ id: 'marketing', cwd: promoDir }],
    },
  });

  try {
    const stA = await rpcCall('status', {}, { socketPath: sockA });
    const stB = await rpcCall('status', {}, { socketPath: sockB });
    assert.equal(stA.service.instance, 'work');
    assert.equal(stA.service.tmuxSession, 'lightspace-work');
    assert.equal(stA.weixin.connected, true);
    assert.equal(stA.weixin.accountId, 'wx-work@im.bot');

    assert.equal(stB.service.instance, 'personal');
    assert.equal(stB.service.tmuxSession, 'lightspace-personal');
    assert.equal(stB.weixin.connected, true);
    assert.equal(stB.weixin.accountId, 'wx-personal@im.bot');

    assert.equal(stA.projects[0].cwd, promoDir);
    assert.equal(stB.projects[0].cwd, promoDir);
  } finally {
    await svcA.close();
    await svcB.close();
  }
});

test('panel Weixin header click target, QR modal rendering, and abortable QR login work', async () => {
  const baseState = {
    view: 'overview',
    focus: 'workers',
    workerIdx: 0,
    taskIdx: 0,
    clientIdx: 0,
    noteIdx: 0,
    noteCategory: 'all',
    notePreviewScroll: 0,
    noteEditor: null,
    modal: null,
    confirm: null,
    toast: null,
    status: {
      service: { pid: 1234, instance: 'personal', tmuxSession: 'lightspace-personal', startedAt: Date.now() - 5000, maxWorkers: 3 },
      router: { alive: true, ready: true, busy: false, client: 'agy', model: 'default' },
      weixin: { connected: false, accountId: null },
      inboxPending: 0,
      projects: [],
      workers: [],
      tasks: [],
      notes: [],
      notesCount: 0,
    },
    capabilities: { clients: [] },
  };

  const frame = stripAnsi(renderPanelFrame(baseState, { cols: 110, rows: 30 }));
  assert.match(frame, /Weixin: ○ 未连接 \[扫码\]/);
  assert.match(frame, /\[w\]微信扫码/);

  const probeHit = hitTestPanel(baseState, 1, 1, { cols: 110, rows: 30 });
  const wxBox = probeHit.layout.weixinBox;
  assert.ok(wxBox && wxBox.y === 3 && wxBox.width > 10);
  const wxHit = hitTestPanel(baseState, wxBox.x + 2, wxBox.y, { cols: 110, rows: 30 });
  assert.equal(wxHit.zone, 'weixin');

  const qrAscii = renderQrTerminal('https://ilinkai.weixin.qq.com/qr/panel-test') || '██\n██';
  const qrModalFrame = stripAnsi(renderPanelFrame({
    ...baseState,
    modal: {
      kind: 'weixin_qr',
      title: '微信扫码登录 [personal]',
      phase: 'qr_ready',
      statusText: '请使用微信扫描上方二维码并确认登录...',
      qrAscii,
      qrUrl: 'https://ilinkai.weixin.qq.com/qr/panel-test',
      scroll: 0,
    },
  }, { cols: 110, rows: 30 }));
  assert.match(qrModalFrame, /微信扫码登录 \[personal\]/);
  assert.match(qrModalFrame, /请使用微信扫描上方二维码并确认登录/);
  assert.match(qrModalFrame, /https:\/\/ilinkai\.weixin\.qq\.com\/qr\/panel-test/);
  assert.match(qrModalFrame, /\[r\]刷新二维码/);

  // Abortable QR login exits promptly when AbortController aborts
  const ac = new AbortController();
  let qrSeen = '';
  const fakeWxModules = {
    api: {
      DEFAULT_BASE_URL: 'https://ilinkai.weixin.qq.com',
      async getQRCode() {
        return { qrcode: 'qr-tok', qrcode_img_content: 'https://ilinkai.weixin.qq.com/qr/abort-test' };
      },
      async getQRCodeStatus() {
        setTimeout(() => ac.abort(), 10);
        return { status: 'wait' };
      },
    },
    auth: createLocalWeixinStore(join(tmpRoot, 'qr-abort-wx')),
  };
  const res = await runWeixinQRLogin({
    weixinModules: fakeWxModules,
    stateDir: join(tmpRoot, 'qr-abort-wx'),
    signal: ac.signal,
    timeoutMs: 30000,
    onQRCode: url => { qrSeen = url; },
  });
  assert.equal(qrSeen, 'https://ilinkai.weixin.qq.com/qr/abort-test');
  assert.equal(res.connected, false);
  assert.equal(res.aborted, true);
});

test('已拍板决定 store: scope cap, supersedes retire, prompt format, persistence', () => {
  const file = join(tmpRoot, 'decisions-unit.json');
  rmSync(file, { force: true });
  const store = createDecisionsStore({ filePath: file, maxPerScope: 2 });
  const a = store.add({ rule: 'demo-app 测试环境可直接上线', quote: '测试环境随便发', scope: 'demo-app' });
  const b = store.add({ rule: '不做 Windows 兼容', kind: '不做', scope: 'demo-app' });
  assert.equal(a.decision.id, 'D001');
  assert.equal(b.decision.kind, 'dont');
  assert.throws(() => store.add({ rule: '第三条', scope: 'demo-app' }), /上限 2/);
  const c = store.add({ rule: 'demo-app 测试/预发环境都可直接上线', scope: 'demo-app', supersedes: ['D001'] });
  assert.deepEqual(c.replaced, ['D001']);
  assert.equal(store.get('D001'), null);
  store.add({ rule: '回复用简体中文' });
  const prompt = store.formatForPrompt({ scopes: ['global', 'demo-app'] });
  assert.match(prompt, /已拍板决定/);
  assert.match(prompt, /D002·不做·demo-app/);
  assert.match(prompt, /回复用简体中文/);
  assert.equal(store.formatForPrompt({ scopes: ['other'] }), '');
  const reloaded = createDecisionsStore({ filePath: file, maxPerScope: 2 });
  assert.equal(reloaded.count(), 3);
  assert.equal(reloaded.add({ rule: 'x', scope: 'p2' }).decision.id, 'D005');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.retired[0].retiredBy, 'D003');
});

test('detectWorkerAsk only flags replies waiting for a decision', () => {
  assert.equal(detectWorkerAsk('已修复并通过测试。'), false);
  assert.equal(detectWorkerAsk('迁移脚本已写好，是否需要我直接在生产执行？'), true);
  assert.equal(detectWorkerAsk('两种方案：A 加缓存 B 改索引，你希望用哪种'), true);
  assert.equal(detectWorkerAsk('用户问“为什么慢？”我已经排查完，原因是缺索引，已补上并验证。'), false);
  assert.equal(detectWorkerAsk('完成\n```lightspace\n{"ask":{"q":"发哪个渠道","options":["A","B"]}}\n```'), true);
});

test('route priors penalize corrected/failed auto picks and scheduler applies learned adj', () => {
  const now = Date.now();
  const ev = [];
  for (let i = 0; i < 5; i++) {
    ev.push({ ts: now - 1000, type: 'task.created', taskId: `A${i}`, taskType: 'chore', profileId: 'pi/relay/gpt-6.3-astra', explicit: false });
    ev.push({ ts: now - 900, type: 'task.finished', taskId: `A${i}`, state: i < 3 ? 'succeeded' : 'failed' });
  }
  ev.push({ ts: now - 800, type: 'task.corrected', taskId: 'X', correctedTaskId: 'A0' });
  ev.push({ ts: now - 700, type: 'task.created', taskId: 'E1', taskType: 'chore', profileId: 'claude/claude-opus-5-5', explicit: true });
  ev.push({ ts: now - 600, type: 'task.finished', taskId: 'E1', state: 'succeeded' });
  const priors = computeRoutePriors(ev, { now });
  const p = priors['chore|pi/relay/gpt-6.3-astra'];
  assert.equal(p.n, 5);
  assert.equal(p.bad, 3);
  assert.equal(p.adj, -24);
  assert.equal(priors['chore|claude/claude-opus-5-5'], undefined);

  const statePath = join(tmpRoot, 'quota-priors.json');
  const fullPolicyPath = createFullModelsPolicyFixture('models-priors.json');
  rmSync(statePath, { force: true });
  const base = createModelScheduler({ statePath, policyPath: fullPolicyPath, watchPolicyFile: false });
  const plain = base.selectModel({ text: '整理仓库里的杂活文件', taskType: 'chore' });
  assert.equal(plain.profileId, 'pi/relay/gpt-6.3-astra');
  const learned = createModelScheduler({ statePath, policyPath: fullPolicyPath, watchPolicyFile: false, getPriors: () => ({ 'chore|pi/relay/gpt-6.3-astra': { adj: -60 } }) });
  const sel = learned.selectModel({ text: '整理仓库里的杂活文件', taskType: 'chore' });
  assert.notEqual(sel.profileId, 'pi/relay/gpt-6.3-astra');
  const mild = createModelScheduler({ statePath, policyPath: fullPolicyPath, watchPolicyFile: false, getPriors: () => ({ 'chore|pi/relay/gpt-6.3-astra': { adj: 5 } }) });
  const sel2 = mild.selectModel({ text: '整理仓库里的杂活文件', taskType: 'chore' });
  assert.equal(sel2.profileId, 'pi/relay/gpt-6.3-astra');
  assert.match(sel2.reason, /learned\+5/);
});

test('default config/models.json provides clean open-source profiles and fails over on rate-limit', () => {
  const defaultPolicyPath = join(process.cwd(), 'config', 'models.json');
  const defaultPolicy = JSON.parse(readFileSync(defaultPolicyPath, 'utf8'));
  assert.deepEqual(defaultPolicy.profiles.map(p => p.id), [
    'agy/default',
    'claude/default',
    'codex/default',
    'codebuddy/default',
    'pi/default',
  ]);
  const fakeNow = Date.parse('2026-12-12T10:00:00+09:00');
  const scheduler = createModelScheduler({
    statePath: join(tmpRoot, 'quota-default-oss.json'),
    policyPath: defaultPolicyPath,
    now: () => fakeNow,
    disablePersist: true,
  });
  assert.equal(scheduler.selectModel({ taskType: 'important', text: '测试', now: fakeNow }).profileId, 'agy/default');
  scheduler.markRateLimited({ pool: 'agy', cooldownMs: 2 * 3600 * 1000, now: fakeNow });
  assert.equal(scheduler.selectModel({ taskType: 'backend', text: '写接口', now: fakeNow }).profileId, 'claude/default');
});

test('decisions inject into Router/Worker, worker asks tagged, events + correction recorded', async () => {
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'service-decisions.sock');
  for (const f of ['decisions.json', 'events.jsonl', 'quota.json']) rmSync(join(process.env.LIGHTSPACE_STATE, f), { force: true });
  writeFileSync(join(process.env.LIGHTSPACE_STATE, 'inbox.json'), '[]');
  writeFileSync(join(process.env.LIGHTSPACE_STATE, 'tasks.json'), '[]');

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    disableTmuxFallback: true,
    workerStartupTimeoutMs: 1000,
    pollMs: 20,
    flushIntervalMs: 40,
    probeCapabilities: async () => ({ checkedAt: Date.now(), clients: [] }),
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-decisions-test',
      maxWorkers: 2,
      router: { client: 'agy', windowName: 'router' },
      workerDefaults: { client: 'auto', model: null },
      projects: [{ id: 'demo', cwd: tmpRoot, description: 'Demo' }, { id: 'other', cwd: tmpRoot }],
    },
  });

  try {
    const addRes = await handleMcpRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'space_decision', arguments: { rule: 'demo 的测试环境改动可以直接发布', quote: '测试环境直接发', scope: 'demo' } },
    }, { role: 'router', socketPath: sock });
    assert.equal(addRes.result.isError, undefined);
    await rpcCall('decisions_add', { rule: '不接入付费第三方服务', kind: 'dont' }, { socketPath: sock });

    const ss = await handleHookEvent({ hookEventName: 'SessionStart' }, { env: { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: sock }, socketPath: sock });
    const sys = ss.injectSteps[0].systemMessage.systemMessage;
    assert.match(sys, /space_decision/);
    assert.match(sys, /提问/);
    assert.match(sys, /D001·定·demo/);

    // fresh worker gets natural decisions reminder (global + own project) without robotic tags
    const t1 = await rpcCall('worker_send', { project: 'demo', text: '微调弹窗按钮颜色' }, { socketPath: sock });
    await new Promise(r => setTimeout(r, 80));
    const win = [...fakeTmux.windows.values()].find(w => w.name === 'w-demo');
    const first = win.sentText.join('');
    assert.match(first, /微调弹窗按钮颜色/);
    assert.match(first, /平时约定好的习惯/);
    assert.match(first, /不接入付费第三方服务/);
    assert.doesNotMatch(first, /【已拍板决定】|\[D00\d/);

    // worker asks -> Router gets [Worker:demo 提问]
    await rpcCall('worker_turn_done', { project: 'demo', text: '改好了，是否需要顺便把旧样式删掉？' }, { socketPath: sock });
    await new Promise(r => setTimeout(r, 150));
    const routerWin = fakeTmux.windows.get(svc.router.windowId);
    assert.ok(routerWin.sentText.join('').includes('[Worker:demo 提问]'));

    // warm reuse without decision change: no re-injection
    win.sentText.length = 0;
    const t2 = await rpcCall('worker_send', { project: 'demo', text: '再微调一下按钮边框颜色' }, { socketPath: sock });
    assert.equal(t2.profileId, t1.profileId);
    await new Promise(r => setTimeout(r, 80));
    assert.equal([...fakeTmux.windows.values()].filter(w => w.name === 'w-demo').length, 1);
    assert.match(win.sentText.join(''), /按钮边框/);
    assert.doesNotMatch(win.sentText.join(''), /平时约定好的习惯|已拍板决定/);
    await rpcCall('worker_turn_done', { project: 'demo', text: '已调整。' }, { socketPath: sock });

    // explicit model override right after an auto pick -> correction event
    const overrideClient = t1.client === 'claude' ? 'pi' : 'claude';
    const t3 = await rpcCall('worker_send', { project: 'demo', text: '再把字号调小一点', client: overrideClient }, { socketPath: sock });
    const why = await rpcCall('task_why', { taskId: t1.taskId }, { socketPath: sock });
    assert.equal(why.task.id, t1.taskId);
    assert.ok(why.events.some(e => e.type === 'task.created'));
    assert.ok(why.events.some(e => e.type === 'task.asked'));
    const lines = readFileSync(join(process.env.LIGHTSPACE_STATE, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const corr = lines.find(e => e.type === 'task.corrected');
    assert.equal(corr.taskId, t3.taskId);
    assert.equal(corr.to, `${overrideClient}/default`);
    const pri = await rpcCall('route_priors', {}, { socketPath: sock });
    assert.equal(typeof pri.priors, 'object');
  } finally {
    await svc.close();
    for (const f of ['decisions.json', 'events.jsonl', 'quota.json']) rmSync(join(process.env.LIGHTSPACE_STATE, f), { force: true });
  }
});

test('panel note preview shows done mark, updates with taskId tags and click-map', async () => {
  const { buildNotePreviewLines, noteIsDone, applyUpdatePromptKey } = await import('../src/panel.mjs');
  const note = { id: 'N001', title: 't', content: '内容', tags: [], source: 'router', createdAt: 1, updatedAt: 2, status: 'done', updates: [{ id: 'U1', summary: '已完成', taskId: 'T5', createdAt: 3 }] };
  assert.equal(noteIsDone(note), true);
  assert.equal(noteIsDone({ content: 'legacy' }), false);
  const lines = buildNotePreviewLines(note, 40);
  assert.ok(lines.join('\n').includes('T5'));
  assert.ok(Object.values(lines.taskIds).includes('T5'));
  const p = { field: 'summary', summary: '', taskId: '' };
  applyUpdatePromptKey(p, '好', {});
  assert.equal(p.summary, '好');
  assert.equal(applyUpdatePromptKey(p, '', { name: 'return' }), 'update');
  assert.equal(p.field, 'taskId');
  assert.equal(applyUpdatePromptKey(p, '', { name: 'return' }), 'save');
});

test('panel notes list and preview show note ids (N001) on wide and narrow screens without overflow', async () => {
  const { buildNotePreviewLines } = await import('../src/panel.mjs');
  const now = Date.parse('2026-12-09T10:00:00+09:00');
  const notes = [
    { id: 'N001', title: '给面板笔记列表补上编号显示', content: '列表行与详情预览都要能看到 N001 这类编号。', category: 'idea', tags: ['lightspace'], source: 'panel', createdAt: now - 300_000, updatedAt: now - 60_000 },
    { id: 'N002', title: '周末买咖啡豆', content: '埃塞俄比亚耶加雪菲浅烘', category: 'todo', tags: [], source: 'weixin', createdAt: now - 600_000, updatedAt: now - 120_000 },
  ];
  const baseState = {
    focus: 'notes',
    workerIdx: 0,
    taskIdx: 0,
    clientIdx: 0,
    noteIdx: 0,
    noteCategory: 'all',
    notePreviewScroll: 0,
    noteEditor: null,
    modal: null,
    confirm: null,
    toast: null,
    capabilities: { clients: [] },
    status: {
      service: { pid: 123, tmuxSession: 'lightspace', startedAt: now - 1800_000, maxWorkers: 3 },
      router: { client: 'agy', model: null, alive: true, ready: true, busy: false },
      weixin: { connected: true, accountId: 'wx-1' },
      inboxPending: 0,
      projects: [],
      workers: [],
      tasks: [],
      notes,
      notesCount: notes.length,
    },
  };

  // 详情预览元信息包含编号
  const preview = buildNotePreviewLines(notes[0], 40);
  assert.ok(stripAnsi(preview[0]).includes('N001'), 'preview meta should include note id');

  for (const cols of [112, 76, 48, 40, 38]) {
    const rows = 32;
    const frame = renderPanelFrame(baseState, { cols, rows, now });
    const plain = stripAnsi(frame);
    // 列表行显示编号
    assert.ok(plain.includes('N001'), `note id N001 should be visible at ${cols} cols`);
    assert.ok(plain.includes('N002'), `note id N002 should be visible at ${cols} cols`);
    // 宽度不溢出、不因编号错位
    frame.split('\n').forEach((line, i) => {
      const w = displayWidth(stripAnsi(line));
      assert.ok(w <= cols, `line ${i + 1} width ${w} > cols ${cols}: ${stripAnsi(line)}`);
    });
  }

  // 窄屏下编号优先保留，尾部时间被丢弃而非截断错位
  const narrow = stripAnsi(renderPanelFrame(baseState, { cols: 38, rows: 32, now }));
  const idLine = narrow.split('\n').find(l => l.includes('N001'));
  assert.ok(idLine, 'narrow frame should still render the N001 row');
  assert.ok(idLine.includes('给面板'), 'narrow row should keep title text after the id');
});

test('hot reload preserves tmux windows, adopts router/panel/workers, and keeps native callbacks working', async () => {
  const hotState = join(tmpRoot, 'hot-reload-state');
  mkdirSync(hotState, { recursive: true });
  const prevState = process.env.LIGHTSPACE_STATE;
  process.env.LIGHTSPACE_STATE = hotState;

  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'hot-reload.sock');
  const demoDir = join(tmpRoot, 'hot-demo');
  mkdirSync(demoDir, { recursive: true });

  const commonOpts = {
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    pollMs: 10,
    flushIntervalMs: 30,
    fallbackReadyMs: 30,
    routerStartupTimeoutMs: 2000,
    workerStartupTimeoutMs: 2000,
    disableTmuxFallback: true,
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-hot-reload',
      maxWorkers: 2,
      router: { client: 'agy', windowName: 'router' },
      panel: { enabled: true, windowName: 'panel' },
      weixin: { enabled: true },
      projects: [{ id: 'demo', cwd: demoDir, description: 'demo' }],
    },
  };

  let svc1 = null;
  let svc2 = null;
  try {
    svc1 = await startLightspaceService(commonOpts);
    const panelWinId = svc1.panel.windowId;
    const routerWinId = svc1.router.windowId;
    assert.ok(panelWinId);
    assert.ok(routerWinId);

    // Dispatch a task to pi worker so it is actively running during hot reload
    const dispatched = await rpcCall('worker_send', {
      project: 'demo',
      text: '热重启期间继续跑的任务',
      client: 'pi',
      model: 'zhipu/glm-5.4',
    }, { socketPath: sock });
    await new Promise(r => setTimeout(r, 80));

    const workerWin = [...fakeTmux.windows.entries()].find(([, w]) => w.name === 'w-demo');
    assert.ok(workerWin, 'worker window should exist before hot reload');
    const [workerWinId, workerMeta] = workerWin;
    const sessionArg = workerMeta.launchArgs.find(a => String(a).startsWith('LIGHTSPACE_WORKER_SESSION='));
    assert.ok(sessionArg, 'worker launch should include LIGHTSPACE_WORKER_SESSION');
    const workerSession = sessionArg.slice('LIGHTSPACE_WORKER_SESSION='.length);

    // Hot close control plane (keepTmux = true)
    await svc1.close({ keepTmux: true });
    svc1 = null;

    // All tmux windows remain alive after hot close
    assert.ok(fakeTmux.windows.has(panelWinId), 'panel window preserved');
    assert.ok(fakeTmux.windows.has(routerWinId), 'router window preserved');
    assert.ok(fakeTmux.windows.has(workerWinId), 'worker window preserved');

    // Start new control plane and verify window adoption
    svc2 = await startLightspaceService(commonOpts);
    assert.equal(svc2.adopted.panel, true);
    assert.equal(svc2.adopted.router, true);
    assert.deepEqual(svc2.adopted.workers, ['demo']);
    assert.equal(svc2.panel.windowId, panelWinId);
    assert.equal(svc2.router.windowId, routerWinId);

    // Adopted running worker still accepts native callback with original workerSession
    const cb = await rpcCall('worker_turn_done', {
      project: 'demo',
      status: 'succeeded',
      text: '热重启后原生回调成功',
      source: 'pi-ext',
      workerSession,
      turnId: 'turn-after-reload-1',
      replyAt: Date.now() + 50,
    }, { socketPath: sock });
    assert.equal(cb.ok, true);
    assert.equal(cb.taskId, dispatched.taskId);
    assert.equal(cb.state, 'succeeded');

    await new Promise(r => setTimeout(r, 120));
    const routerWin = fakeTmux.windows.get(routerWinId);
    assert.ok(routerWin.sentText.join('').includes('热重启后原生回调成功'));
  } finally {
    if (svc1) await svc1.close();
    if (svc2) await svc2.close();
    process.env.LIGHTSPACE_STATE = prevState;
    rmSync(hotState, { recursive: true, force: true });
  }
});

test('rpcCall retries briefly on ENOENT/ECONNREFUSED to survive hot-reload handover', async () => {
  const net = await import('node:net');
  const sock = join(tmpRoot, 'retry-handover.sock');
  let server = null;
  try {
    // Delay server start by 120ms while rpcCall is already trying to connect
    setTimeout(() => {
      server = net.default.createServer(socket => {
        socket.setEncoding('utf8');
        socket.on('data', chunk => {
          const req = JSON.parse(chunk.trim());
          socket.write(JSON.stringify({ id: req.id, ok: true, result: { alive: true, echo: req.method } }) + '\n');
        });
      });
      server.listen(sock);
    }, 120);

    const res = await rpcCall('status', {}, { socketPath: sock, retries: 6, retryDelayMs: 50, timeoutMs: 3000 });
    assert.deepEqual(res, { alive: true, echo: 'status' });
  } finally {
    if (server) await new Promise(r => server.close(r));
    rmSync(sock, { force: true });
  }
});

test('verifyBoot validates syntax and isolated sandbox startup cleanly', () => {
  const res = verifyBoot({ timeoutMs: 15000 });
  assert.equal(res.ok, true);
  assert.ok(res.checkedFiles >= 10);
});

test('supervisor handles hot-reload exit code 75 immediately and recovers from crashes with backoff', async () => {
  const supDir = join(tmpRoot, 'sup-test');
  mkdirSync(supDir, { recursive: true });
  const counterFile = join(supDir, 'runs.jsonl');
  const fakeService = join(supDir, 'fake-service.mjs');
  writeFileSync(fakeService, `
    import { appendFileSync, existsSync, readFileSync } from 'node:fs';
    const file = ${JSON.stringify(counterFile)};
    const prev = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\\n').filter(Boolean).length : 0;
    const run = prev + 1;
    appendFileSync(file, JSON.stringify({ run, supervised: process.env.LIGHTSPACE_SUPERVISED }) + '\\n');
    if (run === 1) process.exit(75); // hot reload
    if (run === 2) process.exit(1);  // unexpected crash
    process.exit(0);                 // clean shutdown
  `);

  await runSupervisor({
    serviceScript: fakeService,
    env: { ...process.env, LIGHTSPACE_STATE: join(supDir, 'state') },
    backoffMs: [30, 60],
    maxFastCrashes: 5,
  });

  const runs = readFileSync(counterFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(runs.length, 3);
  assert.deepEqual(runs.map(r => r.supervised), ['1', '1', '1']);
});

test('startup reconciles orphaned running tasks whose worker window is gone (cold restart)', async t => {
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'service-orphan.sock');
  writeFileSync(join(process.env.LIGHTSPACE_STATE, 'inbox.json'), '[]');
  writeFileSync(join(process.env.LIGHTSPACE_STATE, 'tasks.json'), JSON.stringify([
    { id: 'T900', project: 'demo', request: 'old', state: 'running', windowName: 'w-demo', createdAt: 1, startedAt: 1, finishedAt: null },
    { id: 'T901', project: 'demo', request: 'done', state: 'succeeded', createdAt: 1, startedAt: 1, finishedAt: 2 },
  ]));

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    disableTmuxFallback: true,
    pollMs: 20,
    flushIntervalMs: 40,
    probeCapabilities: async () => ({ checkedAt: Date.now(), clients: [] }),
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-orphan-test',
      maxWorkers: 2,
      router: { client: 'agy', windowName: 'router' },
      projects: [{ id: 'demo', cwd: tmpRoot, description: 'Demo' }],
    },
  });
  t.after(() => svc.close());

  const { tasks } = await rpcCall('task_list', {}, { socketPath: sock });
  const orphan = tasks.find(x => x.id === 'T900');
  assert.equal(orphan.state, 'failed');
  assert.equal(orphan.interrupted, true);
  assert.ok(orphan.finishedAt > 0);
  assert.equal(tasks.find(x => x.id === 'T901').state, 'succeeded');
  const saved = JSON.parse(readFileSync(join(process.env.LIGHTSPACE_STATE, 'tasks.json'), 'utf8'));
  assert.equal(saved.find(x => x.id === 'T900').state, 'failed');
});

test('panel narrow portrait layout (38/40/48 cols) never overflows cols and preserves wide layout + mouse hit targets', () => {
  const now = Date.parse('2026-11-30T14:00:00+09:00');
  const status = {
    service: { pid: 778082, instance: 'work', tmuxSession: 'lightspace-work', maxWorkers: 3, startedAt: now - 1800_000 },
    router: { alive: true, ready: true, busy: false, client: 'agy', model: 'default', windowId: '@1' },
    weixin: { connected: true, accountId: 'wx-demo@im.bot' },
    inboxPending: 2,
    projects: [
      { id: 'demo-app', description: '示例站点' },
      { id: 'lightspace', description: 'Light Space 轻空间' },
      { id: 'demoapp', description: 'Demoapp' },
    ],
    workers: [
      { project: 'demo-app', windowId: '@2', client: 'claude', model: 'claude-opus-5-5', busy: true, taskId: 'T022' },
      { project: 'lightspace', windowId: '@3', client: 'agy', model: 'default', busy: false, taskId: null },
    ],
    tasks: [
      { id: 'T022', project: 'demo-app', client: 'claude', model: 'claude-opus-5-5', state: 'running', request: '为示例网站新增收藏与分类筛选功能并适配移动端', startedAt: now - 125_000 },
      { id: 'T021', project: 'lightspace', client: 'agy', model: 'default', state: 'succeeded', request: '优化 Light Space 窄屏终端布局与鼠标命中测试', startedAt: now - 600_000, finishedAt: now - 420_000 },
    ],
    notesCount: 5,
    notes: [
      { id: 'N011', title: '优化示例网站详情页与移动端交互', content: '需要在竖屏手机端确保不出现横向滚动条，并且支持快速筛选。', category: 'todo', tags: ['mobile', 'ui'], source: 'weixin', updatedAt: now - 60_000, status: 'done', updates: [{ summary: '已完成响应式改造', taskId: 'T022', createdAt: now - 30_000 }] },
      { id: 'N012', title: '记录一个关于轻空间窄屏适配的想法', content: '在终端里 40 列也能顺畅浏览。', category: 'idea', tags: ['panel'], source: 'panel', updatedAt: now - 120_000 },
      { id: 'N013', title: '备忘：定期检查模型额度', content: '重点观察 claude 与 agy 的 5 小时窗口节奏。', category: 'memo', tags: [], source: 'panel', updatedAt: now - 180_000 },
      { id: 'N014', title: '思考：窄屏弹窗操作体验', content: '保证保存与取消按钮可直接点按。', category: 'thought', tags: [], source: 'panel', updatedAt: now - 240_000 },
    ],
  };
  const capabilities = {
    clients: [
      { id: 'agy', installed: true, version: '1.5.18', isRouter: true, models: ['Gemini 4 Neon'] },
      { id: 'claude', installed: true, version: '2.1.33', models: ['claude-opus-5-5', 'claude-sonnet-5-5'] },
    ],
  };

  const assertFrameFits = (frame, cols, label) => {
    const lines = frame.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const w = displayWidth(stripAnsi(lines[i]));
      assert.ok(w <= cols, `${label} line ${i + 1} width ${w} > cols ${cols}: ${stripAnsi(lines[i])}`);
    }
  };

  for (const cols of [38, 40, 48]) {
    const rows = 32;
    const baseState = { status, capabilities, focus: 'notes', noteCategory: 'all', noteIdx: 0, workerIdx: 0, taskIdx: 0, clientIdx: 0 };
    const layout = computeLayout(baseState, { cols, rows });
    assert.equal(layout.width, cols);
    assert.equal(layout.wide, false);
    assert.equal(layout.compact, true);
    assert.equal(layout.headerH, 5);
    assert.equal(layout.noteChipBoxes.length, NOTE_FILTER_ORDER.length, `all ${NOTE_FILTER_ORDER.length} filter chips should fit at ${cols} cols`);

    // 1. Main frame
    const mainFrame = renderPanelFrame(baseState, { cols, rows, now });
    assertFrameFits(mainFrame, cols, `main@${cols}`);

    // 2. Hit testing on narrow screen matches layout coordinates
    const wxHit = hitTestPanel(baseState, layout.weixinBox.x, layout.weixinBox.y, { cols, rows });
    assert.equal(wxHit.zone, 'weixin');
    const addHit = hitTestPanel(baseState, layout.listAddNoteBox.x, layout.listAddNoteBox.y, { cols, rows });
    assert.equal(addHit.zone, 'addNote');
    for (const chip of layout.noteChipBoxes) {
      const chipHit = hitTestPanel(baseState, chip.x, chip.y, { cols, rows });
      assert.equal(chipHit.zone, 'noteFilter');
      assert.equal(chipHit.category, chip.id);
    }

    // 3. Detail modal
    const detailState = { ...baseState, modal: { title: '任务详情 T022 - 很长的中文标题测试边界截断', body: '这是一段很长的中文详情内容，用于验证在竖屏手机窄终端下自动折行并且不会超出终端列宽。https://example.com/very/long/url/path/for/testing', scroll: 0 } };
    assertFrameFits(renderPanelFrame(detailState, { cols, rows, now }), cols, `modal@${cols}`);

    // 4. Weixin QR modal
    const qrState = { ...baseState, modal: { kind: 'weixin_qr', title: '微信扫码登录 [main]', phase: 'qr_ready', statusText: '请使用微信扫描下方二维码确认登录', detailLines: ['凭证目录: /home/user/.lightspace/instances/main/state/weixin'], qrUrl: 'https://ilinkai.weixin.qq.com/qr/abcdef1234567890', scroll: 0 } };
    assertFrameFits(renderPanelFrame(qrState, { cols, rows, now }), cols, `qr@${cols}`);

    // 5. Note editor modal + mouse hit targets
    const editor = createNoteEditorState(status.notes[0]);
    const edState = { ...baseState, noteEditor: editor };
    const edLayout = computeNoteEditorLayout(editor, cols, rows);
    assert.ok(edLayout.modalW <= cols, `editor modalW ${edLayout.modalW} <= ${cols}`);
    assertFrameFits(renderPanelFrame(edState, { cols, rows, now }), cols, `editor@${cols}`);
    assert.equal(hitTestPanel(edState, edLayout.saveBox.x, edLayout.saveBox.y, { cols, rows }).target, 'save');
    assert.equal(hitTestPanel(edState, edLayout.cancelBox.x, edLayout.cancelBox.y, { cols, rows }).target, 'cancel');
    assert.equal(edLayout.categoryBoxes.length, 4);
    assert.equal(hitTestPanel(edState, edLayout.categoryBoxes[3].x, edLayout.categoryBoxes[3].y, { cols, rows }).category, edLayout.categoryBoxes[3].id);

    // 6. Update prompt modal
    const updState = { ...baseState, updatePrompt: { noteId: 'N011', field: 'summary', summary: '已修复移动端溢出问题', taskId: 'T022' } };
    assertFrameFits(renderPanelFrame(updState, { cols, rows, now }), cols, `updatePrompt@${cols}`);
  }

  // Wide-screen regression (110 cols)
  const wideState = { status, capabilities, focus: 'workers', noteCategory: 'all', noteIdx: 0, workerIdx: 0, taskIdx: 0, clientIdx: 0 };
  const wideLayout = computeLayout(wideState, { cols: 110, rows: 30 });
  assert.equal(wideLayout.wide, true);
  assert.equal(wideLayout.compact, false);
  assert.equal(wideLayout.headerH, 4);
  assert.equal(wideLayout.notesBox.x, 1);
  assert.ok(wideLayout.workersBox.x > wideLayout.notesBox.width);
  assertFrameFits(renderPanelFrame(wideState, { cols: 110, rows: 30, now }), 110, 'wide@110');
});
async function startMockSubmissions(respond) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch {}
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const out = respond({ req, body, raw }) || {};
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body ?? {}));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    endpoint: 'http://127.0.0.1:' + server.address().port + '/api/submissions',
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

test('入站插件注册表：配置归一化、启停、优先级排序与异常隔离', async () => {
  assert.deepEqual(normalizePluginsConfig(undefined), { entries: [], dirs: [] });
  assert.deepEqual(normalizePluginsConfig(null), { entries: [], dirs: [] });
  assert.deepEqual(normalizePluginsConfig({}), { entries: [], dirs: [] });
  assert.deepEqual(normalizePluginsConfig(['a', { id: 'b', x: 1 }]).entries.map(e => e.id), ['a', 'b']);
  assert.deepEqual(normalizePluginsConfig({ enabled: ['a'], dir: '/tmp/p', config: { a: { k: 1 } } }).entries, [
    { id: 'a', enabled: true, options: { k: 1 } },
  ]);
  assert.deepEqual(normalizePluginsConfig({ a: { enabled: false }, b: true }).entries, [
    { id: 'a', enabled: false, options: {} },
    { id: 'b', enabled: true, options: {} },
  ]);

  const dir = mkdtempSync(join(tmpRoot, 'plugins-'));
  const write = (name, lines) => writeFileSync(join(dir, name), lines.join('\n') + '\n');
  write('alpha.mjs', [
    'export default {',
    "  id: 'alpha', name: 'Alpha', description: 'alpha 插件', usage: '/alpha <x>', priority: 1,",
    "  match: ctx => String(ctx.text || '').startsWith('/alpha'),",
    "  handle: async ctx => ({ handled: true, reply: 'alpha:' + ctx.text }),",
    '};',
  ]);
  write('beta.mjs', [
    'export default (options) => ({',
    "  id: 'beta', name: 'Beta', description: 'beta 插件', usage: '/beta', priority: 5,",
    "  match: ctx => String(ctx.text || '').startsWith('/beta'),",
    "  handle: async () => ({ handled: true, reply: 'beta:' + (options.tag || '') }),",
    '});',
  ]);
  write('passthrough.mjs', [
    'export default {',
    "  id: 'passthrough', name: 'Pass', description: '匹配但不处理', priority: 10,",
    '  match: () => true,',
    '  handle: async () => ({ handled: false }),',
    '};',
  ]);
  write('handler-throws.mjs', [
    'export default {',
    "  id: 'handler-throws', name: 'Throws', description: '执行抛错', priority: 20,",
    "  match: ctx => String(ctx.text || '').startsWith('/boom'),",
    "  handle: async () => { throw new Error('执行失败'); },",
    '};',
  ]);
  write('match-throws.mjs', [
    'export default {',
    "  id: 'match-throws', name: 'MatchThrows', description: '匹配抛错', priority: 30,",
    "  match: () => { throw new Error('匹配失败'); },",
    "  handle: async () => ({ handled: true, reply: 'never' }),",
    '};',
  ]);
  write('boom.mjs', ["throw new Error('加载即爆炸');"]);
  write('invalid.mjs', ["export default { id: 'invalid', name: 'Invalid' };"]);
  write('off.mjs', [
    'export default {',
    "  id: 'off', name: 'Off', description: '已停用',",
    '  match: () => true,',
    "  handle: async () => ({ handled: true, reply: 'off' }),",
    '};',
  ]);

  const logs = [];
  const registry = await createPluginRegistry({
    plugins: {
      enabled: ['alpha', { id: 'beta', tag: 'B' }, 'passthrough', 'boom', 'invalid', 'handler-throws', 'match-throws', 'off'],
      dir,
      disabled: ['off'],
    },
    builtinDir: dir,
    log: msg => logs.push(msg),
  });

  // 优先级数值大的先执行；加载失败与停用的插件不影响其余插件
  assert.deepEqual(registry.plugins.map(p => p.id), ['match-throws', 'handler-throws', 'passthrough', 'beta', 'alpha']);
  assert.deepEqual(registry.errors.map(e => e.id).sort(), ['boom', 'invalid']);
  assert.ok(logs.some(l => l.includes('boom')));
  assert.ok(logs.some(l => l.includes('invalid')));

  // match 抛错跳过、匹配但未处理继续、命中即拦截
  assert.deepEqual(await registry.dispatch({ text: '普通消息' }), { handled: false });
  const beta = await registry.dispatch({ text: '/beta x' });
  assert.equal(beta.plugin, 'beta');
  assert.equal(beta.reply, 'beta:B');
  const alpha = await registry.dispatch({ text: '/alpha x' });
  assert.equal(alpha.plugin, 'alpha');
  assert.equal(alpha.reply, 'alpha:/alpha x');

  // handle 抛错：回复友好错误且仍算已处理，不会穿透到 Router
  const boom = await registry.dispatch({ text: '/boom' });
  assert.equal(boom.handled, true);
  assert.equal(boom.plugin, 'handler-throws');
  assert.equal(boom.ok, false);
  assert.match(boom.reply, /执行失败/);

  assert.deepEqual(registry.helpLines(), [
    'MatchThrows：匹配抛错',
    'Throws：执行抛错',
    'Pass：匹配但不处理',
    '/beta：beta 插件',
    '/alpha <x>：alpha 插件',
  ]);
  assert.equal(buildWeixinHelp([]).includes('插件指令'), false);
  assert.match(buildWeixinHelp(['日报投稿 <内容>：记录到 dailybrief']), /插件指令[\s\S]*- 日报投稿 <内容>：记录到 dailybrief/);
});

test("echo-example 内置示例插件：经插件注册表加载后拦截前缀消息直接回复，不进 Router", async () => {
  const registry = await createPluginRegistry({ plugins: { enabled: ["echo-example"], config: { "echo-example": { prefix: "ping" } } } });
  assert.deepEqual(registry.errors, []);
  assert.equal(registry.plugins[0].id, "echo-example");
  assert.deepEqual(await registry.dispatch({ text: "hello", source: "weixin" }), { handled: false });
  const res = await registry.dispatch({ text: "ping lightspace", source: "weixin" });
  assert.equal(res.handled, true);
  assert.equal(res.plugin, "echo-example");
  assert.equal(res.reply, "pong: lightspace");
  assert.deepEqual(registry.helpLines(), ["ping <内容>：示例插件：拦截以指定前缀开头的微信消息并直接回复，不消耗 Router 上下文"]);

  const custom = await createPluginRegistry({ plugins: [{ id: "echo-example", prefix: "嗨" }] });
  assert.equal((await custom.dispatch({ text: "嗨" })).reply, "pong (Light Space is running)");
});

test('tmux paneDead uses list-panes and treats missing window, empty stdout, or dead pane as dead', async () => {
  const calls = [];
  const tmux = createTmux({
    tmuxExec: async args => {
      calls.push(args);
      const target = args[args.indexOf('-t') + 1];
      if (target === '@live') return { stdout: '0\n' };
      if (target === '@dead') return { stdout: '1\n' };
      if (target === '@empty') return { stdout: '\n' };
      throw new Error(`can't find window: ${target}`);
    },
  });
  assert.equal(await tmux.paneDead('@live'), false);
  assert.equal(await tmux.paneDead('@dead'), true);
  assert.equal(await tmux.paneDead('@empty'), true);
  assert.equal(await tmux.paneDead('@missing'), true);
  assert.equal(await tmux.paneDead(''), true);
  assert.ok(calls.every(c => c[0] === 'list-panes'));
});

test('Router closed: idle monitor keeps it offline, Weixin message auto-starts Router, and router_start RPC wakes Router', async () => {
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const sock = join(tmpRoot, 'router-autowake.sock');
  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    disableTmuxFallback: true,
    pollMs: 20,
    flushIntervalMs: 40,
    log: () => {},
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-autowake-test',
      panel: { enabled: false },
      router: { client: 'agy', windowName: 'router' },
      projects: [],
    },
  });

  // 1. Kill router window (simulating manual close before CLI upgrade)
  const firstWinId = svc.router.windowId;
  fakeTmux.windows.delete(firstWinId);

  const stOffline = await rpcCall('status', {}, { socketPath: sock });
  assert.equal(stOffline.router.alive, false);
  assert.equal(stOffline.router.ready, false);
  assert.equal(stOffline.router.starting, false);

  // Idle monitor should NOT auto-respawn router while inbox is empty
  await svc.flushInbox({ monitor: true });
  await new Promise(r => setTimeout(r, 80));
  assert.equal((await rpcCall('status', {}, { socketPath: sock })).router.alive, false);

  // 2. Incoming Weixin message auto-starts Router and delivers the message
  await rpcCall('weixin_inject_test', { userId: 'wx-wake', text: '唤醒一下router' }, { socketPath: sock });
  await waitFor(() => svc.router.windowId && svc.router.windowId !== firstWinId && fakeTmux.windows.has(svc.router.windowId));
  const secondWinId = svc.router.windowId;
  const secondWin = fakeTmux.windows.get(secondWinId);
  await waitFor(() => secondWin.sentText.join('').includes('唤醒一下router'));
  const stAfterWx = await rpcCall('status', {}, { socketPath: sock });
  assert.equal(stAfterWx.router.alive, true);
  assert.equal(stAfterWx.router.ready, true);

  // 3. Kill router window again, then wake via panel RPC `router_start`
  fakeTmux.windows.delete(secondWinId);
  assert.equal((await rpcCall('status', {}, { socketPath: sock })).router.alive, false);

  const startRes = await rpcCall('router_start', {}, { socketPath: sock });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.started, true);
  assert.notEqual(startRes.windowId, secondWinId);
  assert.ok(fakeTmux.windows.has(startRes.windowId));
  const stAfterRpc = await rpcCall('status', {}, { socketPath: sock });
  assert.equal(stAfterRpc.router.alive, true);
  assert.equal(stAfterRpc.router.ready, true);
});

test('panel renders [启动] when router is offline and hitTestPanel hits routerStart on wide and compact screens', () => {
  const baseStatus = {
    service: { pid: 100, startedAt: Date.now() - 5000, tmuxSession: 'lh', maxWorkers: 3 },
    router: { client: 'agy', model: null, windowName: 'router', windowId: '@1', alive: false, ready: false, starting: false, busy: false },
    weixin: { connected: true, accountId: 'wx-1' },
    inboxPending: 0,
    projects: [],
    workers: [],
    tasks: [],
    notes: [],
    notesCount: 0,
    notesArchivedCount: 0,
    schedules: [],
    schedulesCount: 0,
  };
  const state = { status: baseStatus, focus: 'workers', workerIdx: 0, taskIdx: 0, noteIdx: 0, clientIdx: 0, noteCategory: 'all' };

  for (const dims of [{ cols: 110, rows: 30 }, { cols: 48, rows: 28 }]) {
    const frame = stripAnsi(renderPanelFrame(state, dims));
    assert.ok(frame.includes('[启动]'), `dims ${dims.cols}x${dims.rows} should render [启动]`);
    const layout = computeLayout(state, dims);
    assert.ok(layout.routerBox, `dims ${dims.cols}x${dims.rows} should have routerBox when offline`);
    const hit = hitTestPanel(state, layout.routerBox.x + 1, layout.routerBox.y, dims);
    assert.equal(hit.zone, 'routerStart');
  }

  // When starting, shows 启动中 and does not expose routerStart click target
  const startingState = {
    ...state,
    status: { ...baseStatus, router: { ...baseStatus.router, starting: true } },
  };
  const startingFrame = stripAnsi(renderPanelFrame(startingState, { cols: 110, rows: 30 }));
  assert.ok(startingFrame.includes('启动中'));
  assert.equal(computeLayout(startingState, { cols: 110, rows: 30 }).routerBox, null);

  // When alive, does not expose routerStart click target
  const aliveState = {
    ...state,
    status: { ...baseStatus, router: { ...baseStatus.router, alive: true, ready: true } },
  };
  assert.equal(computeLayout(aliveState, { cols: 110, rows: 30 }).routerBox, null);
});

test('panel renders [重载] button on top border and hitTestPanel hits reload across layouts', () => {
  const baseState = {
    status: {
      service: { pid: 100, startedAt: Date.now() - 5000, tmuxSession: 'lh', maxWorkers: 3 },
      router: { client: 'agy', model: null, windowName: 'router', windowId: '@1', alive: true, ready: true, starting: false, busy: false },
      weixin: { connected: true, accountId: 'wx-1' },
      inboxPending: 0,
      projects: [],
      workers: [],
      tasks: [],
      notes: [],
      notesCount: 0,
      notesArchivedCount: 0,
      schedules: [],
      schedulesCount: 0,
    },
    focus: 'workers',
    workerIdx: 0,
    taskIdx: 0,
    noteIdx: 0,
    clientIdx: 0,
    noteCategory: 'all',
  };

  for (const state of [baseState, { ...baseState, focus: 'schedules' }, { ...baseState, status: null, error: '连接断开' }]) {
    for (const dims of [{ cols: 110, rows: 30 }, { cols: 48, rows: 28 }, { cols: 32, rows: 24 }]) {
      const frame = stripAnsi(renderPanelFrame(state, dims));
      const firstLine = frame.split('\n')[0];
      assert.ok(firstLine.includes('[重载]'), `dims ${dims.cols}x${dims.rows} focus=${state.focus} should render [重载]`);
      const layout = computeLayout(state, dims);
      assert.ok(layout.reloadBox, `dims ${dims.cols}x${dims.rows} should have reloadBox`);
      assert.equal(layout.reloadBox.y, 1);
      assert.equal(hitTestPanel(state, layout.reloadBox.x, 1, dims).zone, 'reload');
      assert.equal(hitTestPanel(state, layout.reloadBox.x + layout.reloadBox.width - 1, 1, dims).zone, 'reload');
      assert.notEqual(hitTestPanel(state, layout.reloadBox.x - 1, 1, dims).zone, 'reload');
    }
  }

  // Ultra-narrow terminal hides reload button cleanly without breaking top border
  const ultraNarrow = { cols: 28, rows: 20 };
  assert.equal(computeLayout(baseState, ultraNarrow).reloadBox, null);
  const narrowFirstLine = stripAnsi(renderPanelFrame(baseState, ultraNarrow)).split('\n')[0];
  assert.ok(!narrowFirstLine.includes('[重载]'));
});

test('reloadAllInstances reloads all running registered instances, refreshes their panels, and skips stopped ones', async () => {
  const regDir = mkdtempSync(join(tmpRoot, 'reload-all-'));
  const regPath = join(regDir, 'instances.json');
  const instA = join(regDir, 'inst-a');
  const instB = join(regDir, 'inst-b');
  const instStopped = join(regDir, 'inst-stopped');
  for (const [name, dir] of [['alpha', instA], ['beta', instB], ['gamma', instStopped]]) {
    mkdirSync(join(dir, 'state'), { recursive: true });
    writeFileSync(join(dir, 'lightspace.json'), JSON.stringify({ instanceName: name, workspace: dir, tmuxSession: `lh-${name}`, panel: { enabled: true } }));
    registerInstance(name, dir, { registryPath: regPath });
  }

  const startMockRpc = async (name, dir, initialPid) => {
    const env = { LIGHTSPACE_INSTANCE: name, LIGHTSPACE_HOME: dir, LIGHTSPACE_INSTANCES_FILE: regPath };
    const p = paths(env);
    mkdirSync(p.run, { recursive: true });
    let pid = initialPid;
    const calls = [];
    const srv = net.createServer(sock => {
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', chunk => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          calls.push(req);
          let result = { ok: true };
          if (req.method === 'ping') {
            result = { ok: true, pid, supervised: true, instance: name };
          } else if (req.method === 'reload') {
            const prevPid = pid;
            setTimeout(() => { pid = prevPid + 100; }, 30);
            result = { reloading: true, pid: prevPid, supervised: true };
          } else if (req.method === 'panel_ensure') {
            result = { ok: true, windowName: 'panel', windowId: '@9' };
          } else if (req.method === 'status') {
            result = { service: { pid, instance: name, workspace: dir, tmuxSession: `lh-${name}` }, router: {}, weixin: {}, projects: [], workers: [], tasks: [] };
          }
          sock.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
        }
      });
    });
    await new Promise(resolve => srv.listen(p.socket, resolve));
    return { srv, calls, close: () => new Promise(resolve => srv.close(resolve)) };
  };

  const mockA = await startMockRpc('alpha', instA, 1001);
  const mockB = await startMockRpc('beta', instB, 2001);
  try {
    const out = await reloadAllInstances({ skipVerify: true, refreshPanel: true, registryPath: regPath, waitMs: 5000 });
    assert.equal(out.multi, true);
    assert.deepEqual(out.skipped, ['gamma']);
    assert.equal(out.results.length, 2);
    const byName = Object.fromEntries(out.results.map(r => [r.instance, r]));
    assert.equal(byName.alpha.ok, true);
    assert.equal(byName.alpha.prevPid, 1001);
    assert.equal(byName.alpha.pid, 1101);
    assert.equal(byName.beta.ok, true);
    assert.equal(byName.beta.prevPid, 2001);
    assert.equal(byName.beta.pid, 2101);
    assert.ok(mockA.calls.some(c => c.method === 'panel_ensure' && c.params?.forceRestart === true));
    assert.ok(mockB.calls.some(c => c.method === 'panel_ensure' && c.params?.forceRestart === true));
  } finally {
    await mockA.close();
    await mockB.close();
  }
});

test('tmux: detects active CLI feedback/rating prompt without false positives on chat history', async () => {
  const activeStandalone = [
    '  你好！我在呢，有什么需要帮忙的直接说～',
    '',
    "How's the CLI experience so far? Help us improve:",
    ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
  ].join('\n');

  assert.equal(isFeedbackPrompt(activeStandalone), true);
  assert.equal(isIdleScreen(activeStandalone, 'agy'), false);
  assert.equal(isReadyScreen(activeStandalone, 'agy'), false);
  assert.equal(compactPromptIdle(activeStandalone, 'agy'), false);
  assert.deepEqual(resolveFeedbackPromptKeys(activeStandalone, 0), ['0']);
  assert.deepEqual(resolveFeedbackPromptKeys(activeStandalone, 1), ['Escape']);

  const activeAbovePromptBox = [
    "How's the CLI experience so far? Help us improve:",
    ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    'Gemini 4 Neon (Medium) │ Ctx:2% │ G:3h40m 13%/2d21h 56% │ C:0%/0%',
  ].join('\n');

  assert.equal(isFeedbackPrompt(activeAbovePromptBox), true);
  assert.equal(isIdleScreen(activeAbovePromptBox, 'agy'), false);
  assert.equal(compactPromptIdle(activeAbovePromptBox, 'agy'), false);

  const activeBoxed = [
    '╭──────────────────────────────────────────────────────╮',
    "│ How's the CLI experience so far? Help us improve:    │",
    '│  [1] Good  [2] Fine  [3] Bad  [0] Skip               │',
    '╰──────────────────────────────────────────────────────╯',
  ].join('\n');
  assert.equal(isFeedbackPrompt(activeBoxed), true);

  const historicalQuote = [
    '> cli偶尔会弹出评分',
    "How's the CLI experience so far? Help us improve:",
    ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
    '  好的，我来加上自动跳过评分提示的功能。',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    'Gemini 4 Neon (Medium) │ Ctx:5% │ G:3h40m 13%',
  ].join('\n');
  assert.equal(isFeedbackPrompt(historicalQuote), false);
  assert.equal(isIdleScreen(historicalQuote, 'agy'), true);

  const busyScreen = [
    "How's the CLI experience so far? Help us improve:",
    ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
    '⠋ Thinking... (esc to cancel)',
  ].join('\n');
  assert.equal(isFeedbackPrompt(busyScreen), false);

  // waitUntilReady auto-dismisses feedback prompt with '0'
  let dismissed = false;
  const sentKeys = [];
  const tmux = createTmux({
    tmuxExec: async args => {
      if (args[0] === 'capture-pane') {
        return {
          stdout: dismissed
            ? [
                'Antigravity CLI 1.5.27',
                '────────────────────────────────────────────────────────────',
                '>',
                '────────────────────────────────────────────────────────────',
                'Gemini 4 Neon (Medium) │ Ctx:0% │ ? for shortcuts',
              ].join('\n')
            : activeStandalone,
        };
      }
      if (args[0] === 'send-keys') {
        sentKeys.push(args[3]);
        if (args[3] === '0') dismissed = true;
        return { stdout: '' };
      }
      if (args[0] === 'list-panes') return { stdout: '0\n' };
      return { stdout: '' };
    },
  });
  const ready = await tmux.waitUntilReady('@1', 'agy', { pollMs: 10, timeoutMs: 2000, feedbackRetryMs: 20 });
  assert.equal(ready.ready, true);
  assert.deepEqual(sentKeys, ['0']);
});

test('service: Router auto-skips CLI feedback prompt before delivering queued WeChat message', async () => {
  const dir = mkdtempSync(join('/tmp', 'lightspace-feedback-router-'));
  const stateDir = join(dir, 'state');
  const configPath = join(dir, 'lightspace.json');
  const socketPath = join(dir, 'lightspace.sock');
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const svc = await startLightspaceService({
    configPath,
    stateDir,
    socketPath,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    flushIntervalMs: 30,
    feedbackRetryMs: 50,
    config: {
      tmuxSession: 'lightspace-feedback-test',
      router: { client: 'agy', cwd: dir, windowName: 'router' },
      projects: [],
    },
  });

  const routerWin = fakeTmux.windows.get(svc.router.windowId);
  assert.ok(routerWin);
  const idleScreen = routerWin.screen;
  const feedbackScreen = [
    '  上条回复已完成',
    "How's the CLI experience so far? Help us improve:",
    ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
  ].join('\n');
  routerWin.screen = feedbackScreen;

  // Intercept sendKey('0') to clear the feedback prompt back to idle
  const origSendKey = fakeTmux.tmux.sendKey;
  fakeTmux.tmux.sendKey = async (target, key) => {
    await origSendKey(target, key);
    if (key === '0' && routerWin.screen === feedbackScreen) {
      routerWin.screen = idleScreen;
    }
  };

  fakeWx.deliver({
    userId: 'u1',
    contextToken: 'ctx-fb',
    content: [{ type: 'text', text: '测试评分跳过' }],
  });

  // Wait until '0' was sent to dismiss the prompt AND the WeChat message was delivered afterwards
  await waitFor(() => routerWin.sentKeys.includes('0') && routerWin.sentText.join('').includes('测试评分跳过'));
  assert.equal(routerWin.sentKeys[0], '0');
  assert.ok(routerWin.sentText.join('').includes('测试评分跳过'));
});

test('tmux: CodeBuddy/Claude spinners, waiting for model, streaming & running REPL are busy even with bottom prompt box', () => {
  const promptFooter = [
    '────────────────────────────────────────────────────────────',
    '> ',
    '────────────────────────────────────────────────────────────',
    'minimax-m4 high · ← for agents   ⏵⏵ bypass permissions on (⇧tab to cycle)',
  ];
  const busySamples = [
    '✷ Ticking… (7s · waiting for model)',
    '✶ Cooking… (7s · waiting for model)',
    '✹ Guiding…',
    '✺ Rotating…',
    '✸ Beeping…',
    '✶ Repairing…',
    '✹ Spinning…',
    '✹ Flashing…',
    '✹ Notifying…',
    '· Deliberating…',
    '  ⎿  Running REPL…',
    'Streaming...',
    '\x1b[33m✷ Ticking… (12s · streaming)\x1b[0m',
    '  ⠋ Thinking...',
  ];
  for (const line of busySamples) {
    const screen = ['正在处理任务', line, ...promptFooter].join('\n');
    assert.equal(isBusyScreen(screen), true, `expected busy for: ${line}`);
    assert.equal(isIdleScreen(screen, 'codebuddy'), false, `expected not idle (codebuddy) for: ${line}`);
    assert.equal(isIdleScreen(screen, 'claude'), false, `expected not idle (claude) for: ${line}`);
  }

  const completedIdle = [
    '已修复 CodeBuddy 的 waiting for model / streaming / running REPL 状态检测。',
    '· 这是一条普通中文说明，即使以省略号结尾也不应误判为运行中...',
    '✔ Worked for 35m 11s',
    '────────────────────────────────────────────────────────────',
    '> 重新生成今日摘要并发布                                ↵ send',
    '────────────────────────────────────────────────────────────',
    'minimax-m4 high · ← for agents   ⏵⏵ bypass permissions on (⇧tab to cycle)',
  ].join('\n');
  assert.equal(isBusyScreen(completedIdle), false);
  assert.equal(isIdleScreen(completedIdle, 'codebuddy'), true);
  assert.equal(isIdleScreen(completedIdle, 'claude'), true);
});

test('worker-manager: CodeBuddy task stays running during spinners and streaming changes, finishes only after stable idle', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'codebuddy-busy-'));
  const projDir = join(dir, 'proj');
  mkdirSync(projDir, { recursive: true });
  const sock = join(dir, 'svc.sock');
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const svc = await startLightspaceService({
    stateDir: join(dir, 'state'),
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    pollMs: 10,
    noBusyMinMs: 40,
    watchIntervalMs: 15,
    fallbackGraceMs: 60,
    config: {
      workspace: dir,
      tmuxSession: 'lightspace-cb-busy-test',
      router: { client: 'agy', windowName: 'router' },
      projects: [{ id: 'demo', cwd: projDir, client: 'codebuddy', model: 'minimax-m4' }],
      weixin: { enabled: false },
      panel: { enabled: false },
    },
  });

  const footer = [
    '────────────────────────────────────────────────────────────',
    '> ',
    '────────────────────────────────────────────────────────────',
    'minimax-m4 high · ← for agents   ⏵⏵ bypass permissions on (⇧tab to cycle)',
  ];
  const origSendText = fakeTmux.tmux.sendText;
  fakeTmux.tmux.sendText = async (target, text, opts) => {
    await origSendText(target, text, opts);
    const w = fakeTmux.windows.get(target);
    if (w && w.name === 'w-demo') {
      w.screen = ['✷ Ticking… (7s · waiting for model)', ...footer].join('\n');
    }
  };

  const sent = await rpcCall('worker_send', { project: 'demo', text: '修复摘要逻辑' }, { socketPath: sock });
  await waitFor(() => [...fakeTmux.windows.values()].some(w => w.name === 'w-demo'));
  const workerWin = [...fakeTmux.windows.values()].find(w => w.name === 'w-demo');

  // Keep spinner active well past noBusyMinMs + fallbackGraceMs
  await new Promise(r => setTimeout(r, 150));
  let task = await rpcCall('task_get', { taskId: sent.taskId }, { socketPath: sock });
  assert.equal(task.state, 'running');
  let inspected = await rpcCall('worker_inspect', { project: 'demo' }, { socketPath: sock });
  assert.equal(inspected.idle, false);

  // Simulate streaming output changing every poll even without spinner glyph
  for (let i = 1; i <= 4; i++) {
    workerWin.screen = [`流式输出第 ${i} 段`, ...footer].join('\n');
    await new Promise(r => setTimeout(r, 25));
  }
  task = await rpcCall('task_get', { taskId: sent.taskId }, { socketPath: sock });
  assert.equal(task.state, 'running');

  // Now settle into final completed idle screen
  workerWin.screen = [
    '全部修改已完成并通过校验。',
    '✔ Worked for 1m 12s',
    ...footer,
  ].join('\n');

  await waitFor(() => svc.workerManager.getTask(sent.taskId)?.state === 'succeeded');
  task = await rpcCall('task_get', { taskId: sent.taskId }, { socketPath: sock });
  assert.equal(task.state, 'succeeded');
  assert.match(task.summary, /全部修改已完成并通过校验/);
  assert.doesNotMatch(task.summary, /bypass permissions on/);
  await svc.close();
});

test('service & router-hook: silent router reply ([NO_REPLY]) skips Weixin push and is documented in SessionStart', async () => {
  assert.equal(isSilentRouterReply(''), true);
  assert.equal(isSilentRouterReply('   '), true);
  assert.equal(isSilentRouterReply('[NO_REPLY]'), true);
  assert.equal(isSilentRouterReply('[no_reply]'), true);
  assert.equal(isSilentRouterReply('`[NO_REPLY]`'), true);
  assert.equal(isSilentRouterReply('NO_REPLY'), true);
  assert.equal(isSilentRouterReply('[SILENT]'), true);
  assert.equal(isSilentRouterReply('[NO_REPLY] 巡检正常，暂不打扰'), true);
  assert.equal(isSilentRouterReply('[NO_REPLY]\n仍在执行中'), true);
  assert.equal(isSilentRouterReply('无需回复微信时请输出 [NO_REPLY]'), false);
  assert.equal(isSilentRouterReply('任务已完成，线上地址已更新'), false);

  const hookOut = await handleHookEvent(
    { hookEventName: 'SessionStart' },
    {
      env: { LIGHTSPACE_ROLE: 'router' },
      rpcCall: async method => (method === 'status' ? { projects: [] } : { text: '' }),
    },
  );
  const sysMsg = hookOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(sysMsg, /\[NO_REPLY\]/);

  const dir = mkdtempSync(join(tmpRoot, 'silent-reply-'));
  const sock = join(dir, 'svc.sock');
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const svc = await startLightspaceService({
    stateDir: join(dir, 'state'),
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    config: {
      workspace: dir,
      tmuxSession: 'lightspace-silent-test',
      router: { client: 'agy', windowName: 'router' },
      projects: [],
      panel: { enabled: false },
    },
  });

  // Establish a Weixin reply target and finish that initial user turn
  await rpcCall('weixin_inject_test', { text: '你好' }, { socketPath: sock });
  await new Promise(r => setTimeout(r, 80));
  const greetRes = await rpcCall('router_turn_done', {
    text: '你好，在的',
    conversationId: 'c1',
    stepIndex: 0,
  }, { socketPath: sock });
  assert.equal(greetRes.weixin.sent, true);
  assert.equal(fakeWx.sentTexts.length, 1);

  // Pure system/worker turn: [NO_REPLY] skips Weixin push
  await rpcCall('send', { source: 'system', text: '定时巡检：一切正常' }, { socketPath: sock });
  await new Promise(r => setTimeout(r, 80));

  const silentRes = await rpcCall('router_turn_done', {
    text: '[NO_REPLY] 后台巡检正常，任务仍在运行中',
    conversationId: 'c1',
    stepIndex: 1,
  }, { socketPath: sock });
  assert.equal(silentRes.ok, true);
  assert.equal(silentRes.weixin.sent, false);
  assert.equal(silentRes.weixin.reason, 'silent');
  assert.equal(fakeWx.sentTexts.length, 1);
  assert.equal(svc.router.busy, false);

  const normalRes = await rpcCall('router_turn_done', {
    text: '任务已完成，测试指引如下',
    conversationId: 'c1',
    stepIndex: 2,
  }, { socketPath: sock });
  assert.equal(normalRes.ok, true);
  assert.equal(normalRes.weixin.sent, true);
  assert.equal(fakeWx.sentTexts.length, 2);
  assert.match(fakeWx.sentTexts[1].text, /任务已完成，测试指引如下/);
  await svc.close();
});

test('reply policy: direct Weixin user turns are never silently swallowed, and Weixin sendText retries transient failures without poisoning dedup', async () => {
  assert.equal(stripSilentRouterPrefix('[NO_REPLY] 收到，已记为全局规则'), '收到，已记为全局规则');
  assert.equal(stripSilentRouterPrefix('[NO_REPLY]：已处理'), '已处理');
  assert.equal(stripSilentRouterPrefix('[NO_REPLY]'), '');
  assert.equal(stripSilentRouterPrefix('正常回复'), '正常回复');

  const dir = mkdtempSync(join(tmpRoot, 'lh-reply-policy-'));
  const sock = join(dir, 'service.sock');
  const fakeTmux = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const logs = [];

  // Wrap sendTextMessage to inject controlled transient / hard failures
  let failRemaining = 0;
  const origCreateMessaging = fakeWx.modules.messaging.createMessaging;
  fakeWx.modules.messaging.createMessaging = state => {
    const base = origCreateMessaging(state);
    return {
      ...base,
      async sendTextMessage(to, text, ctx) {
        if (failRemaining > 0) {
          failRemaining--;
          throw new Error('simulated transient network error');
        }
        return base.sendTextMessage(to, text, ctx);
      },
    };
  };

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: fakeWx.modules,
    weixinSendRetryDelaysMs: [5, 5],
    configureAgy: false,
    allowTestInject: true,
    log: msg => logs.push(msg),
    config: {
      workspace: dir,
      tmuxSession: 'lightspace-reply-policy-test',
      router: { client: 'agy', windowName: 'router' },
      projects: [],
      panel: { enabled: false },
    },
  });

  try {
    // 1. Direct Weixin user turn: even if Router mistakenly prefixes [NO_REPLY], strip prefix and deliver!
    await rpcCall('weixin_inject_test', { text: 'worker 优先还是用 agy 处理' }, { socketPath: sock });
    await waitFor(() => svc.router.busy);
    const recoveredRes = await rpcCall('router_turn_done', {
      text: '[NO_REPLY] 收到，已记为全局规则（D032）',
      conversationId: 'c-user',
      stepIndex: 10,
    }, { socketPath: sock });
    assert.equal(recoveredRes.weixin.sent, true);
    assert.equal(fakeWx.sentTexts.length, 1);
    assert.equal(fakeWx.sentTexts[0].text, '收到，已记为全局规则（D032）');

    // 2. Direct Weixin user turn with bare [NO_REPLY] -> does not send literal [NO_REPLY], logs warning
    await rpcCall('weixin_inject_test', { text: '确认一下' }, { socketPath: sock });
    await waitFor(() => svc.router.busy);
    const bareRes = await rpcCall('router_turn_done', {
      text: '[NO_REPLY]',
      conversationId: 'c-user',
      stepIndex: 11,
    }, { socketPath: sock });
    assert.equal(bareRes.weixin.sent, false);
    assert.equal(bareRes.weixin.reason, 'silent_empty_user_turn');
    assert.equal(fakeWx.sentTexts.length, 1);
    assert.ok(logs.some(l => l.includes('仅输出了 [NO_REPLY]')));

    // 3. Transient network error on first attempt -> retries automatically and succeeds on 2nd attempt
    failRemaining = 1;
    await rpcCall('weixin_inject_test', { text: '测试自动重试' }, { socketPath: sock });
    await waitFor(() => svc.router.busy);
    const retryOkRes = await rpcCall('router_turn_done', {
      text: '重试成功送达',
      conversationId: 'c-user',
      stepIndex: 12,
    }, { socketPath: sock });
    assert.equal(retryOkRes.weixin.sent, true);
    assert.equal(retryOkRes.weixin.attempts, 2);
    assert.equal(fakeWx.sentTexts.length, 2);
    assert.equal(fakeWx.sentTexts[1].text, '重试成功送达');

    // Duplicate stepIndex 12 after success is still deduplicated
    const dupRes = await rpcCall('router_turn_done', {
      text: '重试成功送达',
      conversationId: 'c-user',
      stepIndex: 12,
    }, { socketPath: sock });
    assert.equal(dupRes.weixin.sent, false);
    assert.equal(dupRes.weixin.reason, 'duplicate');

    // 4. Hard failure across all retries -> logs error and does NOT poison sentSteps for stepIndex 13
    failRemaining = 3;
    await rpcCall('weixin_inject_test', { text: '测试失败不污染去重' }, { socketPath: sock });
    await waitFor(() => svc.router.busy);
    const failRes = await rpcCall('router_turn_done', {
      text: '第一次全部失败',
      conversationId: 'c-user',
      stepIndex: 13,
    }, { socketPath: sock });
    assert.equal(failRes.weixin.sent, false);
    assert.match(failRes.weixin.error, /simulated transient network error/);
    assert.ok(logs.some(l => l.includes('Router 回复推送微信失败')));

    // Subsequent delivery of the SAME stepIndex 13 must succeed (not marked duplicate!)
    const afterFailRes = await rpcCall('router_turn_done', {
      text: '补发成功',
      conversationId: 'c-user',
      stepIndex: 13,
    }, { socketPath: sock });
    assert.equal(afterFailRes.weixin.sent, true);
    assert.equal(fakeWx.sentTexts.length, 3);
    assert.equal(fakeWx.sentTexts[2].text, '补发成功');

    // 5. Concurrent worker + weixin messages queued while Router is busy:
    //    worker turn in progress finishes with [NO_REPLY] (silenced), then mixed/user turn delivers reliably.
    await rpcCall('send', { source: 'worker', text: '[Worker:demo] 中间进度' }, { socketPath: sock });
    await waitFor(() => svc.router.busy);
    // While worker turn is running, enqueue both another worker event and a direct Weixin user message
    await rpcCall('send', { source: 'worker', text: '[Worker:demo] 仍在跑' }, { socketPath: sock });
    await rpcCall('weixin_inject_test', { text: '顺便查下状态' }, { socketPath: sock });
    // Finish the pure worker turn with [NO_REPLY] -> silenced!
    const workerSilentRes = await rpcCall('router_turn_done', {
      text: '[NO_REPLY] 中间进度暂不打扰',
      conversationId: 'c-user',
      stepIndex: 14,
    }, { socketPath: sock });
    assert.equal(workerSilentRes.weixin.sent, false);
    assert.equal(workerSilentRes.weixin.reason, 'silent');
    assert.equal(fakeWx.sentTexts.length, 3);

    // Wait for queued mixed batch (contains Weixin user message) to flush into Router
    await waitFor(() => svc.router.busy);
    const mixedRes = await rpcCall('router_turn_done', {
      text: '一切正常，demo 仍在运行中',
      conversationId: 'c-user',
      stepIndex: 15,
    }, { socketPath: sock });
    assert.equal(mixedRes.weixin.sent, true);
    assert.equal(fakeWx.sentTexts.length, 4);
    assert.equal(fakeWx.sentTexts[3].text, '一切正常，demo 仍在运行中');
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('router-hook: Stop hook retries reading transcript_full.jsonl when flush is slightly delayed', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'lh-hook-retry-'));
  const transcriptPath = join(dir, 'transcript.jsonl');
  const fullPath = join(dir, 'transcript_full.jsonl');
  writeFileSync(fullPath, JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: 'hi' }) + '\n', 'utf8');

  const calls = [];
  // Simulate delayed transcript flush after 25ms
  const timer = setTimeout(() => {
    writeFileSync(
      fullPath,
      JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: 'hi' }) + '\n' +
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', content: '延迟落盘的回复' }) + '\n',
      'utf8',
    );
  }, 25);

  try {
    await handleHookEvent({
      hookEventName: 'Stop',
      conversationId: 'conv-delayed',
      transcriptPath,
    }, {
      env: { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: '/tmp/unused.sock' },
      retryDelaysMs: [10, 30, 50],
      rpcCall: async (method, params) => {
        calls.push({ method, params });
        return { ok: true };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'router_turn_done');
    assert.equal(calls[0].params.text, '延迟落盘的回复');
    assert.equal(calls[0].params.stepIndex, 2);
  } finally {
    clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('panel usage: reads agy/claude statusline caches and shows used % under each CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ls-usage-'));
  const now = 1_800_000_000_000;
  const nowSec = now / 1000;
  const paths = { claude: join(dir, 'claude.json'), agy: join(dir, 'agy.json'), };
  writeFileSync(paths.claude, JSON.stringify({ ts: nowSec - 60, five_hour: { pct: 12.4, reset_at: nowSec + 7200 }, seven_day: { pct: 50, reset_at: nowSec - 1 } }));
  writeFileSync(paths.agy, JSON.stringify({ ts: nowSec - 8 * 3600, gemini: { five_hour: { pct: 90, reset_at: null } }, claude: { seven_day: { pct: 3, reset_at: nowSec + 86400 * 2 } } }));
  try {
    const usage = readUsage({ now, paths });
    assert.equal(usage.claude[0].windows[0].pct, 12.4);
    // 重置时间已过视为清零
    assert.deepEqual(usage.claude[0].windows[1], { key: 'seven_day', label: '7d', pct: 0, resetAt: null });
    assert.deepEqual(usage.agy.map(g => g.label), ['Gemini', 'Claude']);
    assert.deepEqual(readUsage({ now, paths: { claude: join(dir, 'nope'), agy: join(dir, 'nope2') } }), {});

    const caps = { clients: [
      { id: 'agy', installed: true, version: '1', models: ['m1'] },
      { id: 'claude', installed: true, version: '2' },
      { id: 'pi', installed: true, version: '3', enabled: false },
    ] };
    const rows = buildClientFlatRows(caps, usage, now).map(r => ({ text: stripAnsi(r.text).trim(), cliIdx: r.cliIdx }));
    assert.deepEqual(rows.slice(1, 4), [
      { text: 'm1', cliIdx: 0 },
      { text: 'Gemini 5h 90% (8h前)', cliIdx: 0 },
      { text: 'Claude 7d 3% 2d (8h前)', cliIdx: 0 },
    ]);
    assert.deepEqual(rows[5], { text: '已用 5h 12% 2h · 7d 0%', cliIdx: 1 });
    assert.equal(rows.length, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tmux sendText chunks large bracketedPaste payloads with set-buffer -a and cleans up on error', async () => {
  const calls = [];
  const tmux = createTmux({
    tmuxExec: async args => {
      calls.push(args);
      return { stdout: '' };
    },
  });
  // ~10KB UTF-8 containing CJK, Chinese quotes, inequality symbols, and 4-byte emoji
  const payload = '“测试”≤15°C ≥3A 🚀\n'.repeat(420);
  assert.ok(Buffer.byteLength(payload, 'utf8') > 8192);
  await tmux.sendText('%1', payload, { submit: true, bracketedPaste: true, submitDelayMs: 0 });

  const setCalls = calls.filter(a => a[0] === 'set-buffer');
  assert.ok(setCalls.length >= 3, `expected >=3 set-buffer chunks, got ${setCalls.length}`);
  const buf = setCalls[0][setCalls[0].indexOf('-b') + 1];
  assert.equal(setCalls[0].includes('-a'), false);
  let rebuilt = '';
  for (let i = 0; i < setCalls.length; i++) {
    const a = setCalls[i];
    if (i > 0) assert.equal(a.includes('-a'), true);
    assert.equal(a[a.indexOf('-b') + 1], buf);
    const chunk = a[a.length - 1];
    assert.ok(Buffer.byteLength(chunk, 'utf8') <= 4096);
    // Must not split surrogate pairs
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk) && !/^[\uDC00-\uDFFF]/.test(chunk));
    rebuilt += chunk;
  }
  assert.equal(rebuilt, payload);
  assert.deepEqual(calls[setCalls.length], ['paste-buffer', '-p', '-d', '-b', buf, '-t', '%1']);
  assert.deepEqual(calls[setCalls.length + 1], ['send-keys', '-t', '%1', 'Enter']);

  // Failure during mid-chunk append cleans up partial buffer
  const failCalls = [];
  const failTmux = createTmux({
    tmuxExec: async args => {
      failCalls.push(args);
      if (args[0] === 'set-buffer' && args.includes('-a')) throw new Error('boom');
      return { stdout: '' };
    },
  });
  await assert.rejects(() => failTmux.sendText('%1', payload, { submit: true, bracketedPaste: true, submitDelayMs: 0 }), /boom/);
  assert.ok(failCalls.some(a => a[0] === 'delete-buffer'));
});

test('hasUnsubmittedDraft recognizes agy [Pasted text #1 +N lines] paste chip', () => {
  const pastedScreen = [
    '────────────────────────────────────────────────────────────',
    '> [Pasted text #1 +702 lines]',
    '────────────────────────────────────────────────────────────',
    'Gemini Neon (High) │ Ctx:7%',
  ].join('\n');
  assert.equal(hasUnsubmittedDraft(pastedScreen, 'agy', '第一行\n第二行'), true);
});

test('isAgyAgentView / resolveAgyAgentViewKeys / dismissAgyAgentView handle both focus states', async () => {
  const focusRightScreen = [
    ' ◆ Agent View                                │ ◆ Sample Conversation',
    '› ▾ Unread  8                                │   [NO_REPLY] 跳过',
    '    Show more (29) · enter to expand         │ ────────────────────────────────────────────',
    '                                             │ >',
    '                                             │ ────────────────────────────────────────────',
    ' ? all keys · alt+[ list                     │ Gemini Neon (High) │ Ctx:7%',
  ].join('\n');
  const focusLeftScreen = focusRightScreen.replace('alt+[ list', 'alt+] chat');
  const normalScreen = [
    '────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────',
    'Gemini Neon (High) │ Ctx:7%',
  ].join('\n');

  assert.equal(isAgyAgentView(focusRightScreen), true);
  assert.equal(isIdleScreen(focusRightScreen, 'agy'), false);
  assert.deepEqual(resolveAgyAgentViewKeys(focusRightScreen), ['M-]']);

  assert.equal(isAgyAgentView(focusLeftScreen), true);
  assert.equal(isIdleScreen(focusLeftScreen, 'agy'), false);
  assert.deepEqual(resolveAgyAgentViewKeys(focusLeftScreen), ['M-]', 'M-]']);

  assert.equal(isAgyAgentView(normalScreen), false);
  assert.equal(resolveAgyAgentViewKeys(normalScreen), null);

  const busyAgentView = focusRightScreen.replace('   [NO_REPLY] 跳过', '  Thinking… (esc to cancel)');
  const sentBusy = [];
  assert.equal(await dismissAgyAgentView({ sendKey: async (_t, k) => sentBusy.push(k) }, '%1', busyAgentView, {}, { keyDelayMs: 0 }), false);
  assert.deepEqual(sentBusy, []);

  const sentKeys = [];
  const state = {};
  let now = 10_000;
  const ok1 = await dismissAgyAgentView({ sendKey: async (_t, k) => sentKeys.push(k) }, '%1', focusLeftScreen, state, { now: () => now, retryMs: 1500, keyDelayMs: 0 });
  assert.equal(ok1, true);
  assert.deepEqual(sentKeys, ['M-]', 'M-]']);
  // Throttled within retryMs
  now += 500;
  assert.equal(await dismissAgyAgentView({ sendKey: async (_t, k) => sentKeys.push(k) }, '%1', focusRightScreen, state, { now: () => now, retryMs: 1500, keyDelayMs: 0 }), false);
  // Retries after retryMs
  now += 1500;
  assert.equal(await dismissAgyAgentView({ sendKey: async (_t, k) => sentKeys.push(k) }, '%1', focusRightScreen, state, { now: () => now, retryMs: 1500, keyDelayMs: 0 }), true);
  assert.deepEqual(sentKeys, ['M-]', 'M-]', 'M-]']);
  // Resets when back to normal screen
  assert.equal(await dismissAgyAgentView({ sendKey: async (_t, k) => sentKeys.push(k) }, '%1', normalScreen, state, { now: () => now, retryMs: 1500, keyDelayMs: 0 }), false);
  assert.equal(state.attempts, 0);
});

test('service: agy Router uses bracketedPaste and auto-exits Agent View when inbox has queued Weixin message', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'ls-agy-av-'));
  const sock = join(dir, 'service.sock');
  const fake = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const agentViewScreen = [
    ' ◆ Agent View                                │ ◆ Some Conversation',
    '› ▾ Unread  1                                │ ────────────────────────────────────────────',
    '                                             │ >',
    '                                             │ ────────────────────────────────────────────',
    ' ? all keys · alt+[ list                     │ Gemini Neon (High) │ Ctx:7%',
  ].join('\n');
  const normalIdleScreen = [
    '────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────',
    'Gemini Neon (High) │ Ctx:7%',
  ].join('\n');

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fake.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    allowTestInject: true,
    feedbackRetryMs: 50,
    config: {
      workspace: dir,
      tmuxSession: 'ls-agy-av',
      router: { client: 'agy', windowName: 'router' },
      panel: { enabled: false },
      weixin: { enabled: true },
      projects: [],
    },
  });

  try {
    await svc.ensureRouterStarted();
    const routerWin = [...fake.windows.values()].find(w => w.name === 'router');
    assert.ok(routerWin);

    // Put Router into Agent View while inbox is empty: service must NOT disturb user browsing.
    routerWin.screen = agentViewScreen;
    await new Promise(r => setTimeout(r, 80));
    assert.equal(routerWin.sentKeys.includes('M-]'), false);

    // Simulate closing Agent View on M-]
    const origSendKey = fake.tmux.sendKey;
    fake.tmux.sendKey = async (target, key) => {
      await origSendKey(target, key);
      if (key === 'M-]') routerWin.screen = normalIdleScreen;
    };

    // Enqueue a Weixin message containing Chinese quotes & inequality signs
    const msg = '测试“引号”和 ≤15°C ≥3A 是否走粘贴模式';
    await rpcCall('weixin_inject_test', { text: msg }, { socketPath: sock });

    await waitFor(() => routerWin.pastedText.length > 0);
    assert.ok(routerWin.sentKeys.includes('M-]'), 'expected M-] to close Agent View before injecting');
    assert.ok(routerWin.pastedText[0].includes(msg), 'expected agy Router to inject via bracketedPaste');
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service: Claude Worker gets English standing preferences while agy keeps Chinese, and missing summaryEn is skipped until backfilled', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'ls-worker-en-'));
  const sock = join(dir, 'service.sock');
  const fake = createFakeTmux();
  const fakeWx = createFakeWeixinModules();
  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fake.tmux,
    weixinModules: fakeWx.modules,
    configureAgy: false,
    disableTmuxFallback: true,
    pollMs: 20,
    config: {
      workspace: dir,
      tmuxSession: 'ls-worker-en',
      maxWorkers: 2,
      router: { client: 'agy', windowName: 'router' },
      panel: { enabled: false },
      weixin: { enabled: false },
      workerLanguage: { claude: 'en', codex: 'en' },
      projects: [
        { id: 'proj-claude', cwd: dir, description: 'Claude project' },
        { id: 'proj-agy', cwd: dir, description: 'Agy project' },
      ],
    },
  });

  try {
    // D001 has summaryEn; D002 does not yet.
    await rpcCall('decisions_add', {
      rule: '修改完成后可直接构建、提交并上线，无需额外二次确认',
      summaryEn: 'Build, commit, and deploy directly after making changes without extra confirmation.',
      scope: 'global',
      appliesTo: 'both',
    }, { socketPath: sock });
    await rpcCall('decisions_add', {
      rule: '每个开发任务修改完成后，汇报时附上简明的测试指引',
      scope: 'global',
      appliesTo: 'both',
    }, { socketPath: sock });

    // 1. Claude Worker receives English header + D001 summaryEn ONLY (no Chinese D002 leaked)
    await rpcCall('worker_send', {
      project: 'proj-claude',
      client: 'claude',
      text: 'Fix the header layout and deploy the site.',
    }, { socketPath: sock });
    await waitFor(() => [...fake.windows.values()].some(w => w.name === 'w-proj-claude' && w.sentText.length > 0));
    const claudeWin = [...fake.windows.values()].find(w => w.name === 'w-proj-claude');
    const firstClaude = claudeWin.sentText.join('');
    assert.match(firstClaude, /A few standing preferences to keep in mind:/);
    assert.match(firstClaude, /Build, commit, and deploy directly/);
    assert.doesNotMatch(firstClaude, /平时约定好的习惯|测试指引|二次确认/);
    await rpcCall('worker_turn_done', { project: 'proj-claude', text: 'Done.' }, { socketPath: sock });

    // 2. Backfill D002 summaryEn -> next task in SAME warm Claude window injects D002 without repeating D001
    claudeWin.sentText.length = 0;
    await rpcCall('decisions_update', {
      id: 'D002',
      summaryEn: 'Include concise test instructions when reporting completed dev tasks.',
    }, { socketPath: sock });
    await rpcCall('worker_send', {
      project: 'proj-claude',
      client: 'claude',
      text: 'Update footer styling and deploy again.',
    }, { socketPath: sock });
    await waitFor(() => claudeWin.sentText.length > 0);
    const secondClaude = claudeWin.sentText.join('');
    assert.match(secondClaude, /A few standing preferences to keep in mind:/);
    assert.match(secondClaude, /Include concise test instructions/);
    assert.doesNotMatch(secondClaude, /Build, commit, and deploy directly/);
    assert.doesNotMatch(secondClaude, /[\u4e00-\u9fff]/);
    await rpcCall('worker_turn_done', { project: 'proj-claude', text: 'Done.' }, { socketPath: sock });

    // 3. Non-English Worker (agy) keeps Chinese header and Chinese rule text unchanged
    await rpcCall('worker_send', {
      project: 'proj-agy',
      client: 'agy',
      text: '调整按钮样式并上线，顺便附测试指引',
    }, { socketPath: sock });
    await waitFor(() => [...fake.windows.values()].some(w => w.name === 'w-proj-agy' && w.sentText.length > 0));
    const agyWin = [...fake.windows.values()].find(w => w.name === 'w-proj-agy');
    const agySent = agyWin.sentText.join('');
    assert.match(agySent, /另外补充几条相关的平时约定好的习惯：/);
    assert.match(agySent, /修改完成后可直接构建、提交并上线/);
    assert.doesNotMatch(agySent, /A few standing preferences to keep in mind:/);
    await rpcCall('worker_turn_done', { project: 'proj-agy', text: '完成。' }, { socketPath: sock });

    // 4. decisions_preview honors configured workerLanguage (codex overridden to 'en')
    const codexPreview = await rpcCall('decisions_preview', {
      project: 'proj-agy',
      client: 'codex',
      text: 'Update the service and deploy',
    }, { socketPath: sock });
    assert.equal(codexPreview.lang, 'en');
    assert.match(codexPreview.text, /^A few standing preferences to keep in mind:/);
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('machine-level shared models.json applies across instances, hot-reloads on edit, and preserves explicit overrides', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lightspace-shared-policy-'));
  const userHome = join(dir, 'home');
  const instA = join(dir, 'alpha');
  const instB = join(dir, 'beta');
  const stateA = join(instA, 'state');
  const stateB = join(instB, 'state');
  mkdirSync(stateA, { recursive: true });
  mkdirSync(stateB, { recursive: true });

  const basePolicy = {
    disabledClients: ['codebuddy'],
    pacing: { baseTarget: 0.15, curveExponent: 1.35, warmAffinityBonus: 28, warmMinFit: 70, avoidPenalty: -80, routerTurnUnits: 0.5 },
    complexityCost: { low: 1, medium: 2, high: 4 },
    pools: {
      agy: { label: 'AGY', share: 30, costScale: 1, unitName: 'u', windows: { '5h': { durationHours: 5, budget: 30 } } },
      claude: { label: 'Claude', share: 70, costScale: 1, unitName: 'u', windows: { '5h': { durationHours: 5, budget: 20 } } },
    },
    profiles: [
      { id: 'agy/gemini-helium-high', client: 'agy', model: 'gemini-helium-high', pool: 'agy', enabled: true, fit: { backend: 88, general: 90 } },
      { id: 'claude/claude-opus-5-6', client: 'claude', model: 'claude-opus-5-6', pool: 'claude', enabled: true, fit: { backend: 96, general: 92 } },
    ],
  };
  const stalePolicyB = structuredClone(basePolicy);
  stalePolicyB.disabledClients = [];
  stalePolicyB.pools.agy.share = 99;

  writeFileSync(join(instA, 'lightspace.json'), JSON.stringify({ instanceName: 'alpha', modelPolicyFile: 'models.json' }, null, 2));
  writeFileSync(join(instB, 'lightspace.json'), JSON.stringify({ instanceName: 'beta', modelPolicyFile: 'models.json' }, null, 2));
  writeFileSync(join(instA, 'models.json'), JSON.stringify(basePolicy, null, 2));
  writeFileSync(join(instB, 'models.json'), JSON.stringify(stalePolicyB, null, 2));

  const envA = { LIGHTSPACE_USER_HOME: userHome, LIGHTSPACE_HOME: instA, LIGHTSPACE_STATE: stateA, LIGHTSPACE_CONFIG: join(instA, 'lightspace.json') };
  const envB = { LIGHTSPACE_USER_HOME: userHome, LIGHTSPACE_HOME: instB, LIGHTSPACE_STATE: stateB, LIGHTSPACE_CONFIG: join(instB, 'lightspace.json') };
  const sharedPath = sharedModelPolicyPath(envA);
  assert.equal(sharedPath, join(userHome, 'models.json'));
  assert.equal(sharedPath, sharedModelPolicyPath(envB));

  try {
    // 1. Before shared file exists, legacy instances fall back to their own models.json
    assert.equal(resolveModelPolicyPath(loadConfig(envA), envA), join(instA, 'models.json'));
    assert.equal(resolveModelPolicyPath(loadConfig(envB), envB), join(instB, 'models.json'));
    assert.deepEqual(loadConfig(envB).modelPolicy.disabledClients, []);

    // 2. Once shared file exists, both legacy "models.json" instances resolve to the same shared file
    saveModelPolicyFile(basePolicy, sharedPath);
    const cfgA = loadConfig(envA);
    const cfgB = loadConfig(envB);
    assert.equal(resolveModelPolicyPath(cfgA, envA), sharedPath);
    assert.equal(resolveModelPolicyPath(cfgB, envB), sharedPath);
    assert.deepEqual(cfgA.modelPolicy.disabledClients, ['codebuddy']);
    assert.deepEqual(cfgB.modelPolicy.disabledClients, ['codebuddy']);
    assert.equal(cfgB.modelPolicy.pools.agy.share, 30);

    // 3. Editing the shared file propagates immediately to both schedulers
    const prevUserHome = process.env.LIGHTSPACE_USER_HOME;
    process.env.LIGHTSPACE_USER_HOME = userHome;
    try {
      const fakeNow = Date.parse('2026-12-24T10:00:00+09:00');
      const schedA = createModelScheduler({ getConfig: () => cfgA, now: () => fakeNow, disablePersist: true });
      const schedB = createModelScheduler({ getConfig: () => cfgB, now: () => fakeNow, disablePersist: true });
      assert.equal(schedA.getQuotaSummary(fakeNow).policyPath, sharedPath);
      assert.equal(schedB.getQuotaSummary(fakeNow).policyPath, sharedPath);
      assert.deepEqual(schedA.getPolicy(), schedB.getPolicy());
      assert.equal(schedA.selectModel({ taskType: 'backend', text: '写接口', now: fakeNow }).profileId, 'claude/claude-opus-5-6');
      assert.equal(schedB.selectModel({ taskType: 'backend', text: '写接口', now: fakeNow }).profileId, 'claude/claude-opus-5-6');

      await new Promise(r => setTimeout(r, 20));
      const updated = structuredClone(basePolicy);
      updated.disabledClients = ['codebuddy', 'pi'];
      updated.pools.claude.share = 80;
      updated.profiles.find(p => p.id === 'agy/gemini-helium-high').fit.backend = 99;
      updated.profiles.find(p => p.id === 'claude/claude-opus-5-6').fit.backend = 60;
      saveModelPolicyFile(updated, sharedPath);

      assert.deepEqual(schedA.getPolicy().disabledClients, ['codebuddy', 'pi']);
      assert.deepEqual(schedB.getPolicy().disabledClients, ['codebuddy', 'pi']);
      assert.equal(schedA.getQuotaSummary(fakeNow).pools.find(p => p.poolId === 'claude').share, 80);
      assert.equal(schedB.getQuotaSummary(fakeNow).pools.find(p => p.poolId === 'claude').share, 80);
      assert.equal(schedA.selectModel({ taskType: 'backend', text: '写接口', now: fakeNow }).profileId, 'agy/gemini-helium-high');
      assert.equal(schedB.selectModel({ taskType: 'backend', text: '写接口', now: fakeNow }).profileId, 'agy/gemini-helium-high');
    } finally {
      if (prevUserHome === undefined) delete process.env.LIGHTSPACE_USER_HOME;
      else process.env.LIGHTSPACE_USER_HOME = prevUserHome;
    }

    // 4. Explicit overrides still work (env, explicit relative "./models.json", absolute path, inline modelPolicy)
    const customAbs = join(dir, 'override.json');
    writeFileSync(customAbs, JSON.stringify({ disabledClients: ['agy'] }, null, 2));
    assert.equal(resolveModelPolicyPath(cfgA, { ...envA, LIGHTSPACE_MODEL_POLICY: customAbs }), customAbs);
    assert.equal(resolveModelPolicyPath({ modelPolicyFile: './models.json' }, envB), join(instB, 'models.json'));
    assert.equal(resolveModelPolicyPath({ modelPolicyFile: 'models.local.json' }, envB), join(instB, 'models.local.json'));
    assert.equal(resolveModelPolicyPath({ modelPolicyFile: customAbs }, envB), customAbs);
    assert.equal(resolveModelPolicyPath({ modelPolicyFile: 'shared' }, envB), sharedPath);

    writeFileSync(join(instB, 'lightspace.json'), JSON.stringify({
      instanceName: 'beta',
      modelPolicyFile: 'shared',
      modelPolicy: { disabledClients: ['pi'] },
    }, null, 2));
    const overriddenB = loadConfig(envB);
    assert.deepEqual(overriddenB.modelPolicy.disabledClients, ['pi']);
    assert.equal(overriddenB.modelPolicy.pools.agy.share, 30);

    // 5. Running service hot-reloads config.modelPolicy and invalidates capabilities cache on shared file edit
    const prevKeys = {
      LIGHTSPACE_USER_HOME: process.env.LIGHTSPACE_USER_HOME,
      LIGHTSPACE_HOME: process.env.LIGHTSPACE_HOME,
      LIGHTSPACE_STATE: process.env.LIGHTSPACE_STATE,
      LIGHTSPACE_CONFIG: process.env.LIGHTSPACE_CONFIG,
    };
    process.env.LIGHTSPACE_USER_HOME = userHome;
    process.env.LIGHTSPACE_HOME = instA;
    process.env.LIGHTSPACE_STATE = stateA;
    process.env.LIGHTSPACE_CONFIG = join(instA, 'lightspace.json');
    const fakeTmux = createFakeTmux();
    const fakeWx = createFakeWeixinModules();
    const sock = join(dir, 'shared-policy-svc.sock');
    let svc;
    try {
      svc = await startLightspaceService({
        socketPath: sock,
        tmux: fakeTmux.tmux,
        weixinModules: fakeWx.modules,
        configureAgy: false,
        disableTmuxFallback: true,
        flushIntervalMs: 30,
        probeCapabilities: async cfg => ({ disabledClients: [...(cfg.modelPolicy?.disabledClients || [])] }),
      });
      const cap1 = await rpcCall('capabilities', {}, { socketPath: sock });
      assert.deepEqual(cap1.disabledClients, ['codebuddy', 'pi']);
      await new Promise(r => setTimeout(r, 20));
      const updated2 = structuredClone(basePolicy);
      updated2.disabledClients = ['codex'];
      saveModelPolicyFile(updated2, sharedPath);
      await waitFor(async () => {
        const cap = await rpcCall('capabilities', {}, { socketPath: sock });
        return cap.disabledClients.length === 1 && cap.disabledClients[0] === 'codex';
      }, 2000);
    } finally {
      if (svc) await svc.close();
      for (const [k, v] of Object.entries(prevKeys)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
