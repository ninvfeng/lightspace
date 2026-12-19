import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleCodexHook, parseCodexContext, readCodexFinalReply } from '../src/codex-hook.mjs';
import { ensureCodexHooksConfig } from '../src/runtime.mjs';
import {
  createTmux,
  hasCodexSessionChrome,
  hasPromptBox,
  hasUnsubmittedDraft,
  isBusyScreen,
  isIdleScreen,
  isReadyScreen,
  isTrustPrompt,
  resolveTrustPromptKeys,
} from '../src/tmux.mjs';
import {
  createWorkerManager,
  extractFallbackReplyDetails,
  hasSubmittedPromptEcho,
} from '../src/worker-manager.mjs';
import { autoCompactPolicy, compactPromptIdle } from '../src/router-context.mjs';

let tmpRoot;
before(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'lightspace-codex-test-'));
});
after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

test('codex-hook: Router SessionStart/UserPromptSubmit/Stop and Worker Stop with strict role isolation', async () => {
  const calls = [];
  const rpcCall = async (method, params) => {
    calls.push([method, params]);
    if (method === 'status') return { projects: [{ id: 'app', cwd: '/code/app', description: 'App' }] };
    if (method === 'decisions_prompt') return { text: '【已拍板决定】D001 中文回复' };
    return { ok: true };
  };

  const routerEnv = { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: '/tmp/ls.sock' };
  const start = await handleCodexHook({ hook_event_name: 'SessionStart' }, { env: routerEnv, rpcCall });
  assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(start.hookSpecificOutput.additionalContext, /Light Space（轻空间）Router/);
  assert.match(start.hookSpecificOutput.additionalContext, /app\(\/code\/app\)/);
  assert.match(start.hookSpecificOutput.additionalContext, /D001/);

  calls.length = 0;
  assert.equal(await handleCodexHook({ hook_event_name: 'UserPromptSubmit' }, { env: routerEnv, rpcCall }), undefined);
  assert.deepEqual(calls, [['router_busy', { busy: true }]]);

  const transcript = join(tmpRoot, 'rollout-codex.jsonl');
  const lines = [
    { type: 'session_meta', payload: { id: 'sess-1' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '帮我看下 app' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'msg-1', content: [{ type: 'output_text', text: '已派发给 app Worker' }] } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 13775, cached_input_tokens: 8832, output_tokens: 13, total_tokens: 13788 } } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: '已派发给 app Worker', completed_at: 1797564666 } },
  ];
  writeFileSync(transcript, lines.map(e => JSON.stringify(e)).join('\n') + '\n');

  assert.equal(parseCodexContext(readFileSync(transcript, 'utf8')), 13788);
  const parsed = readCodexFinalReply(transcript);
  assert.equal(parsed.text, '已派发给 app Worker');
  assert.equal(parsed.turnId, 'turn-1');
  assert.equal(parsed.lineIndex, 4);

  calls.length = 0;
  await handleCodexHook({
    hook_event_name: 'Stop',
    session_id: 'sess-1',
    turn_id: 'turn-1',
    transcript_path: transcript,
    last_assistant_message: '已派发给 app Worker',
  }, { env: routerEnv, rpcCall, retryDelaysMs: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'router_turn_done');
  assert.equal(calls[0][1].text, '已派发给 app Worker');
  assert.equal(calls[0][1].conversationId, 'sess-1');
  assert.equal(calls[0][1].stepIndex, 4);
  assert.equal(calls[0][1].contextTokens, 13788);

  // Worker role: SessionStart/UserPromptSubmit are no-ops; Stop emits worker_turn_done
  const workerEnv = {
    LIGHTSPACE_ROLE: 'worker',
    LIGHTSPACE_PROJECT: 'app',
    LIGHTSPACE_WORKER_SESSION: 'ws-1',
    LIGHTSPACE_SOCKET: '/tmp/ls.sock',
  };
  calls.length = 0;
  assert.equal(await handleCodexHook({ hook_event_name: 'SessionStart' }, { env: workerEnv, rpcCall }), undefined);
  assert.equal(await handleCodexHook({ hook_event_name: 'UserPromptSubmit' }, { env: workerEnv, rpcCall }), undefined);
  assert.deepEqual(calls, []);

  await handleCodexHook({
    hook_event_name: 'Stop',
    turn_id: 'turn-w1',
    transcript_path: transcript,
    last_assistant_message: 'Worker 完成修改',
  }, { env: workerEnv, rpcCall, retryDelaysMs: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'worker_turn_done');
  assert.equal(calls[0][1].project, 'app');
  assert.equal(calls[0][1].workerSession, 'ws-1');
  assert.equal(calls[0][1].source, 'codex-hook');
  assert.equal(calls[0][1].turnId, 'turn-w1');
  assert.equal(calls[0][1].text, 'Worker 完成修改');

  // Normal Codex session (no LIGHTSPACE_ROLE): completely ignored
  calls.length = 0;
  assert.equal(await handleCodexHook({ hook_event_name: 'SessionStart' }, { env: {}, rpcCall }), undefined);
  assert.equal(await handleCodexHook({ hook_event_name: 'Stop', last_assistant_message: 'hi' }, { env: {}, rpcCall }), undefined);
  assert.deepEqual(calls, []);
});

test('runtime: ensureCodexHooksConfig upserts idempotently and preserves existing herdr hooks', () => {
  const hooksFile = join(tmpRoot, 'codex-hooks.json');
  writeFileSync(hooksFile, JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: "bash '/root/.codex/herdr-agent-state.sh' session", timeout: 10 }] }],
    },
  }, null, 2));

  ensureCodexHooksConfig(hooksFile);
  ensureCodexHooksConfig(hooksFile);

  const saved = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.equal(saved.hooks.SessionStart.length, 2);
  assert.match(saved.hooks.SessionStart[0].hooks[0].command, /herdr-agent-state\.sh/);
  assert.match(saved.hooks.SessionStart[1].hooks[0].command, /codex-hook\.mjs/);
  assert.equal(saved.hooks.UserPromptSubmit.length, 1);
  assert.equal(saved.hooks.Stop.length, 1);
});

test('tmux & router-context: Codex TUI prompt box, idle/ready detection and compactPromptIdle', () => {
  const codexIdle = [
    '  >_ OpenAI Codex (v0.179.0)',
    '     /data/docker',
    '  permissions: YOLO mode',
    '',
    '────────────────────────────────────────────────────',
    '› Ask Codex to do anything',
    '────────────────────────────────────────────────────',
    '  GPT-6.3-Astra medium · /data/docker',
    '  ← for agents · ? for shortcuts',
  ].join('\n');

  assert.equal(hasPromptBox(codexIdle), true);
  assert.equal(isIdleScreen(codexIdle, 'codex'), true);
  assert.equal(isReadyScreen(codexIdle, 'codex'), true);
  assert.equal(autoCompactPolicy({}, 'codex').supported, true);
  assert.equal(compactPromptIdle(codexIdle, 'codex'), true);

  const codexDraft = codexIdle.replace('› Ask Codex to do anything', '› half typed prompt');
  assert.equal(compactPromptIdle(codexDraft, 'codex'), false);
});

test('tmux: sendText with bracketedPaste uses set-buffer + paste-buffer -p -d before Enter', async () => {
  const calls = [];
  const tmux = createTmux({
    tmuxExec: async args => {
      calls.push(args);
      return { stdout: '', stderr: '' };
    },
  });
  await tmux.sendText('%1', 'line1\r\nline2', { submit: true, bracketedPaste: true, submitDelayMs: 0 });
  assert.equal(calls.length, 3);
  assert.equal(calls[0][0], 'set-buffer');
  assert.equal(calls[0][1], '-b');
  const buf = calls[0][2];
  assert.deepEqual(calls[0].slice(3), ['--', 'line1\nline2']);
  assert.deepEqual(calls[1], ['paste-buffer', '-p', '-d', '-b', buf, '-t', '%1']);
  assert.deepEqual(calls[2], ['send-keys', '-t', '%1', 'Enter']);
});

const CODEX_SKELETON = [
  '  >_ OpenAI Codex (v0.179.0)',
  '     /data/docker/aisite/prompt',
  '               ⢀⣀⣀⣀⣀',
  '            ⣠⣴⣾⣿⣿⣿⣿⣿⣿⣷⣦',
  '────────────────────────────────────────────────────',
  '› Ask Codex to do anything',
  '────────────────────────────────────────────────────',
  '  ? for shortcuts',
].join('\n');

const CODEX_TRUST_PROMPT = [
  '  Folder access',
  '  /data/docker/aisite/prompt',
  '',
  '  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Continue',
  '  only if you trust these files. Your trust decision will be saved.',
  '',
  '› 1. Trust and continue',
  '  2. Back to Agent Command Center',
  '',
  '  enter continue · esc back · ^c quit',
].join('\n');

const CODEX_READY = [
  '  >_ OpenAI Codex (v0.179.0)',
  '     /data/docker/aisite/prompt',
  '  permissions: YOLO mode',
  '               ⢀⣀⣀⣀⣀',
  '            ⣠⣴⣾⣿⣿⣿⣿⣿⣿⣷⣦',
  '────────────────────────────────────────────────────',
  '› Ask Codex to do anything',
  '────────────────────────────────────────────────────',
  '  GPT-6.3-Astra medium · /data/docker/aisite/prompt',
  '  ← for agents · ? for shortcuts                                  ⚠ 2 warnings · f2 to view',
].join('\n');

test('tmux: Codex v0.179 pre-init skeleton is rejected until Folder access trust prompt settles into ready chrome', async () => {
  assert.equal(hasPromptBox(CODEX_SKELETON), true);
  assert.equal(hasCodexSessionChrome(CODEX_SKELETON), false);
  assert.equal(isReadyScreen(CODEX_SKELETON, 'codex'), false);

  assert.equal(isTrustPrompt(CODEX_TRUST_PROMPT), true);
  assert.equal(isReadyScreen(CODEX_TRUST_PROMPT, 'codex'), false);
  assert.deepEqual(resolveTrustPromptKeys(CODEX_TRUST_PROMPT), ['Enter']);

  const trustCursorSecond = CODEX_TRUST_PROMPT
    .replace('› 1. Trust and continue', '  1. Trust and continue')
    .replace('  2. Back to Agent Command Center', '› 2. Back to Agent Command Center');
  assert.equal(isTrustPrompt(trustCursorSecond), true);
  assert.deepEqual(resolveTrustPromptKeys(trustCursorSecond), ['Up', 'Enter']);

  assert.equal(hasCodexSessionChrome(CODEX_READY), true);
  assert.equal(isReadyScreen(CODEX_READY, 'codex'), true);

  // Reproduce T283 timing: skeleton frame appears first, then Folder access trust modal, then real ready frame
  let captures = 0;
  let screen = CODEX_SKELETON;
  const sentKeys = [];
  const tmux = createTmux({
    tmuxExec: async args => {
      const cmd = args[0];
      if (cmd === 'capture-pane') {
        captures += 1;
        if (captures === 2 && !sentKeys.includes('Enter')) screen = CODEX_TRUST_PROMPT;
        return { stdout: screen };
      }
      if (cmd === 'send-keys') {
        const key = args[args.length - 1];
        sentKeys.push(key);
        if (key === 'Enter' && screen === CODEX_TRUST_PROMPT) screen = CODEX_READY;
        return { stdout: '' };
      }
      if (cmd === 'list-panes') return { stdout: '0\n' };
      return { stdout: '' };
    },
  });

  const res = await tmux.waitUntilReady('@1', 'codex', {
    timeoutMs: 2000,
    pollMs: 10,
    fallbackReadyMs: 1000,
    trustRetryMs: 500,
  });
  assert.equal(res.ready, true);
  assert.deepEqual(sentKeys, ['Enter']);
  assert.equal(res.screen, CODEX_READY);
});

test('worker-manager helpers: filter Codex startup banner, detect prompt echo, and detect multi-line unsubmitted draft', () => {
  const prompt = '帮我研究一下这篇公众号文章：https://mp.weixin.qq.com/s/test\n\n并新增一条提示词';

  // Diff between skeleton and ready banner contains zero meaningful reply content
  const bannerOnly = extractFallbackReplyDetails(CODEX_SKELETON, CODEX_READY, prompt, {
    cwd: '/data/docker/aisite/prompt',
  });
  assert.equal(bannerOnly.hasContent, false);
  assert.equal(hasSubmittedPromptEcho(CODEX_SKELETON, CODEX_READY, prompt, 'codex'), false);
  assert.equal(hasUnsubmittedDraft(CODEX_READY, 'codex', prompt), false);

  // Multi-line pasted draft still sitting inside prompt box (shortcuts hint hidden)
  const multiLineDraft = [
    '  >_ OpenAI Codex (v0.179.0)',
    '     /data/docker/aisite/prompt',
    '  permissions: YOLO mode',
    '────────────────────────────────────────────────────',
    '› 帮我研究一下这篇公众号文章：https://mp.weixin.qq.com/s/test',
    '  并新增一条提示词',
    '────────────────────────────────────────────────────',
    '  GPT-6.3-Astra medium · /data/docker/aisite/prompt',
  ].join('\n');
  assert.equal(hasUnsubmittedDraft(multiLineDraft, 'codex', prompt), true);
  assert.equal(hasSubmittedPromptEcho(CODEX_READY, multiLineDraft, prompt, 'codex'), false);

  // Collapsed paste placeholder in prompt box
  const pastedDraft = CODEX_READY.replace('› Ask Codex to do anything', '› [Pasted Content 640 chars]');
  assert.equal(hasUnsubmittedDraft(pastedDraft, 'codex', prompt), true);

  // Queued follow-up inputs while Codex thread is starting/busy must be treated as busy, never idle/succeeded
  const queuedScreen = [
    '• Queued follow-up inputs',
    '  ↳ 帮我研究一下这篇公众号文章',
    '    shift+← edit last queued message',
    '────────────────────────────────────────────────────',
    '› Ask Codex to do anything',
    '────────────────────────────────────────────────────',
    '  GPT-6.3-Astra default · /data/docker/aisite/prompt',
    '  ← for agents · ? for shortcuts',
  ].join('\n');
  assert.equal(isBusyScreen(queuedScreen), true);
  assert.equal(isIdleScreen(queuedScreen, 'codex'), false);

  // Submitted prompt echoed above prompt box + reply
  const completedScreen = [
    '  >_ OpenAI Codex (v0.179.0)',
    '     /data/docker/aisite/prompt',
    '  permissions: YOLO mode',
    '› 帮我研究一下这篇公众号文章：https://mp.weixin.qq.com/s/test',
    '• 已新增提示词并上线：https://prompt.example/1',
    '────────────────────────────────────────────────────',
    '› Ask Codex to do anything',
    '────────────────────────────────────────────────────',
    '  GPT-6.3-Astra medium · /data/docker/aisite/prompt · 帮我研究一下这篇公众号文章…',
    '  ← for agents · ? for shortcuts',
  ].join('\n');
  assert.equal(hasSubmittedPromptEcho(CODEX_READY, completedScreen, prompt, 'codex'), true);
  const reply = extractFallbackReplyDetails(CODEX_READY, completedScreen, prompt, {
    cwd: '/data/docker/aisite/prompt',
  });
  assert.equal(reply.hasContent, true);
  assert.match(reply.text, /已新增提示词并上线/);
  assert.doesNotMatch(reply.text, /permissions: YOLO mode|GPT-6\.3-Astra/);
});

async function waitFor(pred, timeoutMs = 2000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error('waitFor timed out');
}

function makeCodexWorkerHarness({ onSendText, onSendKey, initialScreen = CODEX_READY, onNewWindow, startupTimeoutMs } = {}) {
  const stateDir = mkdtempSync(join(tmpRoot, 'codex-wm-'));
  const prevState = process.env.LIGHTSPACE_STATE;
  process.env.LIGHTSPACE_STATE = stateDir;

  let nextWin = 1;
  const windows = new Map();
  const events = [];
  const logs = [];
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
        screen: typeof initialScreen === 'function' ? initialScreen(nextWin - 1) : initialScreen,
        sendCount: 0,
        keys: [],
      };
      windows.set(id, win);
      onNewWindow?.(win, nextWin - 1);
      return { windowId: id, paneId: `%${nextWin}`, target: id, name: windowName };
    },
    async waitUntilReady(target, client, opts) {
      const real = createTmux({
        tmuxExec: async args => {
          const cmd = args[0];
          const win = windows.get(target);
          if (cmd === 'capture-pane') return { stdout: win?.screen || '' };
          if (cmd === 'list-panes') return { stdout: win ? '0\n' : '' };
          if (cmd === 'send-keys') {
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
      onSendText?.(win, text, opts, win.sendCount);
    },
    async sendKey(target, key) {
      const win = windows.get(target);
      if (!win) return;
      win.keys.push(key);
      onSendKey?.(win, key);
    },
    async killWindow(target) {
      windows.delete(target);
    },
  };

  const wm = createWorkerManager({
    tmux,
    socketPath: join(stateDir, 'svc.sock'),
    configureCodex: false,
    humanPacing: false,
    ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
    pollMs: 10,
    watchIntervalMs: 15,
    noBusyMinMs: 30,
    nativeHookGraceMs: 40,
    fallbackGraceMs: 40,
    submitConfirmMs: 45,
    maxSubmitRetries: 2,
    fallbackReadyMs: 200,
    getConfig: () => ({
      tmuxSession: 'ls-codex-test',
      maxWorkers: 2,
      projects: [{ id: 'prompt', cwd: '/data/docker/aisite/prompt', client: 'codex', model: 'gpt-6.3-astra' }],
      modelPolicy: { disabledClients: [] },
    }),
    onWorkerReply: ev => events.push(ev),
    log: msg => logs.push(msg),
  });

  return {
    wm,
    windows,
    events,
    logs,
    cleanup() {
      wm.detachAll();
      if (prevState === undefined) delete process.env.LIGHTSPACE_STATE;
      else process.env.LIGHTSPACE_STATE = prevState;
    },
  };
}

test('worker-manager: swallowed Codex cold-start send retries instead of falsely succeeding on startup banner', async () => {
  const promptText = '研究文章并新增一条高质量提示词';
  const harness = makeCodexWorkerHarness({
    onSendText(win, _text, _opts, count) {
      if (count === 1) {
        // First send swallowed: screen stays at empty ready banner
        win.screen = CODEX_READY;
        return;
      }
      // Second send accepted: enters busy state then finishes with real reply
      win.screen = [
        '  >_ OpenAI Codex (v0.179.0)',
        `› ${promptText}`,
        '• Working (1s • esc to interrupt)',
        '────────────────────────────────────────────────────',
        '› Ask Codex to do anything',
        '────────────────────────────────────────────────────',
        '  GPT-6.3-Astra medium · /data/docker/aisite/prompt',
      ].join('\n');
      setTimeout(() => {
        win.screen = [
          '  >_ OpenAI Codex (v0.179.0)',
          `› ${promptText}`,
          '• 已完成提示词新增并发布上线',
          '────────────────────────────────────────────────────',
          '› Ask Codex to do anything',
          '────────────────────────────────────────────────────',
          '  GPT-6.3-Astra medium · /data/docker/aisite/prompt',
          '  ← for agents · ? for shortcuts',
        ].join('\n');
      }, 35);
    },
  });

  try {
    const res = await harness.wm.send({ project: 'prompt', text: promptText, client: 'codex', model: 'gpt-6.3-astra' });
    const done = await waitFor(() => harness.events.find(e => e.task?.id === res.taskId));
    assert.equal(done.status, 'succeeded');
    assert.match(done.text, /已完成提示词新增并发布上线/);
    assert.doesNotMatch(done.text, /permissions: YOLO mode/);
    const win = [...harness.windows.values()][0];
    assert.equal(win.sendCount, 2);
  } finally {
    harness.cleanup();
  }
});

test('worker-manager: permanently swallowed Codex input fails cleanly instead of reporting banner as succeeded', async () => {
  const harness = makeCodexWorkerHarness({
    onSendText(win) {
      // Every send is swallowed; screen never leaves empty startup banner
      win.screen = CODEX_READY;
    },
  });

  try {
    const res = await harness.wm.send({ project: 'prompt', text: '测试吞输入兜底', client: 'codex', model: 'gpt-6.3-astra' });
    const done = await waitFor(() => harness.events.find(e => e.task?.id === res.taskId));
    assert.equal(done.status, 'failed');
    assert.match(done.text, /未检测到任务开始执行|避免误判成功/);
    const win = [...harness.windows.values()][0];
    assert.equal(win.sendCount, 3); // 1 initial + 2 retries
  } finally {
    harness.cleanup();
  }
});

test('worker-manager: unsubmitted draft stuck in Codex prompt box triggers Enter retry and completes', async () => {
  const promptText = '帮我检查一下 9:16 分享卡片排版\n\n并提交上线';
  const harness = makeCodexWorkerHarness({
    onSendText(win) {
      // Paste landed inside prompt box, Enter was swallowed
      win.screen = [
        '  >_ OpenAI Codex (v0.179.0)',
        '     /data/docker/aisite/prompt',
        '  permissions: YOLO mode',
        '────────────────────────────────────────────────────',
        '› 帮我检查一下 9:16 分享卡片排版',
        '  并提交上线',
        '────────────────────────────────────────────────────',
        '  GPT-6.3-Astra medium · /data/docker/aisite/prompt',
      ].join('\n');
    },
    onSendKey(win, key) {
      if (key === 'Enter') {
        win.screen = [
          '  >_ OpenAI Codex (v0.179.0)',
          '› 帮我检查一下 9:16 分享卡片排版',
          '• Working (1s • esc to interrupt)',
          '────────────────────────────────────────────────────',
          '› Ask Codex to do anything',
          '────────────────────────────────────────────────────',
          '  GPT-6.3-Astra medium · /data/docker/aisite/prompt',
        ].join('\n');
        setTimeout(() => {
          win.screen = [
            '  >_ OpenAI Codex (v0.179.0)',
            '› 帮我检查一下 9:16 分享卡片排版',
            '• 排版已确认并提交上线',
            '────────────────────────────────────────────────────',
            '› Ask Codex to do anything',
            '────────────────────────────────────────────────────',
            '  GPT-6.3-Astra medium · /data/docker/aisite/prompt',
            '  ← for agents · ? for shortcuts',
          ].join('\n');
        }, 35);
      }
    },
  });

  try {
    const res = await harness.wm.send({ project: 'prompt', text: promptText, client: 'codex', model: 'gpt-6.3-astra' });
    const done = await waitFor(() => harness.events.find(e => e.task?.id === res.taskId));
    assert.equal(done.status, 'succeeded');
    assert.match(done.text, /排版已确认并提交上线/);
    const win = [...harness.windows.values()][0];
    assert.equal(win.sendCount, 1); // Did NOT re-paste; only re-sent Enter
    assert.deepEqual(win.keys, ['Enter']);
  } finally {
    harness.cleanup();
  }
});

test('worker-manager: failed waitUntilReady marks worker unready so next task creates a fresh window', async () => {
  let createdCount = 0;
  const harness = makeCodexWorkerHarness({
    startupTimeoutMs: 60,
    initialScreen(idx) {
      // Window 1 never reaches ready; Window 2 starts ready
      return idx === 1 ? 'Loading...' : CODEX_READY;
    },
    onNewWindow() {
      createdCount += 1;
    },
    onSendText(win) {
      win.screen = [
        '  >_ OpenAI Codex (v0.179.0)',
        '› 第二次任务',
        '• 已全部处理完毕并通过校验',
        '────────────────────────────────────────────────────',
        '› Ask Codex to do anything',
        '────────────────────────────────────────────────────',
        '  GPT-6.3-Astra medium · /data/docker/aisite/prompt',
        '  ← for agents · ? for shortcuts',
      ].join('\n');
    },
  });

  try {
    const t1 = await harness.wm.send({ project: 'prompt', text: '第一次任务', client: 'codex', model: 'gpt-6.3-astra' });
    const ev1 = await waitFor(() => harness.events.find(e => e.task?.id === t1.taskId));
    assert.equal(ev1.status, 'failed');
    assert.equal(createdCount, 1);

    const t2 = await harness.wm.send({ project: 'prompt', text: '第二次任务', client: 'codex', model: 'gpt-6.3-astra' });
    const ev2 = await waitFor(() => harness.events.find(e => e.task?.id === t2.taskId));
    assert.equal(ev2.status, 'succeeded');
    assert.equal(createdCount, 2);
    assert.match(ev2.text, /已全部处理完毕并通过校验/);
  } finally {
    harness.cleanup();
  }
});
