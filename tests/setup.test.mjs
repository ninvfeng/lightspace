import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  blockingIssues,
  buildSetupConfig,
  detectEnvironment,
  enableWeixinInConfig,
  formatDoctorReport,
  isFirstRun,
  runSetupWizard,
} from '../src/setup.mjs';
import {
  CLIENT_IDS,
  detectClientAuth,
  getClientAdapter,
  recommendRouter,
  requireClientAdapter,
} from '../src/clients.mjs';
import { instancesRegistryPath, loadInstancesRegistry, sharedModelPolicyPath } from '../src/runtime.mjs';

// Never touch the real registry / ~/.lightspace / instance configs.
let tmpRoot;
const ISOLATED = ['LIGHTSPACE_INSTANCES_FILE', 'LIGHTSPACE_USER_HOME', 'LIGHTSPACE_HOME', 'LIGHTSPACE_INSTANCE', 'LIGHTSPACE_STATE', 'LIGHTSPACE_CONFIG'];
const saved = {};
before(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'lightspace-setup-test-'));
  for (const k of ISOLATED) saved[k] = process.env[k];
  for (const k of ISOLATED) delete process.env[k];
  process.env.LIGHTSPACE_INSTANCES_FILE = join(tmpRoot, 'instances.json');
  process.env.LIGHTSPACE_USER_HOME = join(tmpRoot, 'user-home');
  process.env.LIGHTSPACE_STATE = join(tmpRoot, 'default-state');
  process.env.LIGHTSPACE_CONFIG = join(tmpRoot, 'default-lightspace.json');
});
after(() => {
  for (const k of ISOLATED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

const probeWith = installed => bin => {
  if (bin === 'tmux') return { installed: true, path: '/usr/bin/tmux', version: 'tmux 3.4' };
  if (installed.includes(bin)) return { installed: true, path: `/usr/bin/${bin}`, version: `${bin} 1.0.0` };
  return { installed: false, path: null, version: null };
};
const authWith = map => id => map[id] || 'unknown';

function pipedIo(lines) {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', c => chunks.push(c.toString('utf8')));
  input.end(lines.join('\n') + '\n');
  return { input, output, text: () => chunks.join('') };
}

test('setup: buildSetupConfig enables only selected subscriptions and disables the rest', () => {
  const { config, modelsPolicy } = buildSetupConfig({
    instanceName: 'dev',
    workspace: '/tmp/ws',
    routerClient: 'claude',
    workerClients: ['claude', 'pi'],
    projects: [{ id: 'web', cwd: '/tmp/ws/web', description: 'Web app', aliases: [] }],
  });
  assert.equal(config.instanceName, 'dev');
  assert.equal(config.tmuxSession, 'lightspace-dev');
  assert.equal(config.router.client, 'claude');
  assert.equal(config.workerDefaults.client, 'auto');
  assert.equal(config.weixin.enabled, false);
  assert.equal(config.weixin.bridgeSrc, '');
  assert.deepEqual(config.plugins, { enabled: [], dir: [] });
  assert.equal(config.projects.length, 1);
  assert.deepEqual(modelsPolicy.disabledClients.sort(), ['agy', 'codebuddy', 'codex']);
  assert.equal(modelsPolicy.profiles.find(p => p.client === 'claude')?.enabled, true);
  assert.equal(modelsPolicy.profiles.find(p => p.client === 'agy')?.enabled, false);
});

test('setup: detectEnvironment reports install + login state and recommends a full Router', () => {
  const report = detectEnvironment({
    probeCommand: probeWith(['claude', 'agy', 'codebuddy']),
    detectAuth: authWith({ claude: 'missing', agy: 'ok', codebuddy: 'unknown' }),
  });
  assert.deepEqual(report.installedClis, ['agy', 'claude', 'codebuddy']);
  assert.deepEqual(report.usableClis, ['agy', 'codebuddy']);
  assert.deepEqual(report.routerCandidates, ['agy', 'claude']);
  assert.equal(report.recommendedRouter, 'agy', 'logged-in full Router wins over a not-logged-in one');
  assert.equal(report.clis.find(c => c.id === 'pi').auth, 'missing');
  assert.equal(report.weixin.bridge, 'builtin');
  assert.deepEqual(blockingIssues(report), []);

  const text = formatDoctorReport(report);
  assert.match(text, /Light Space 环境体检/);
  assert.match(text, /tmux 3\.4/);
  assert.match(text, /Claude Code 已安装但未登录/);
  assert.match(text, /lightspace setup/);
  // Something is usable → do not spam install commands for every missing CLI
  assert.doesNotMatch(text, /npm install -g @earendil-works\/pi-coding-agent/);
});

test('setup: doctor prints concrete install commands when no CLI is usable', () => {
  const report = detectEnvironment({ probeCommand: probeWith([]), detectAuth: authWith({}) });
  assert.equal(report.recommendedRouter, null);
  assert.deepEqual(blockingIssues(report), ['未检测到任何 AI Agent CLI（至少需要一个）']);
  const text = formatDoctorReport(report);
  assert.match(text, /npm install -g @anthropic-ai\/claude-code/);
  assert.match(text, /npm install -g @openai\/codex/);
  assert.match(text, /npm install -g @tencent-ai\/codebuddy-code/);
  assert.match(text, /npm install -g @earendil-works\/pi-coding-agent/);
});

test('setup: wizard (piped) picks Router/Workers, registers project, binds Weixin inline, writes config', async () => {
  const ws = join(tmpRoot, 'my-app');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'package.json'), '{}');
  const instDir = join(tmpRoot, 'inst-piped');
  const io = pipedIo(['claude', 'claude,pi,nope', ws, 'y', 'y', 'n']);
  const binds = [];
  const res = await runSetupWizard({
    instanceName: 'piped',
    dir: instDir,
    input: io.input,
    output: io.output,
    probeCommand: probeWith(['claude', 'pi']),
    detectAuth: authWith({ claude: 'ok', pi: 'ok' }),
    weixinBind: async ({ stateDir, write }) => {
      binds.push(stateDir);
      write('  [fake qr]');
      return { connected: true, accountId: 'bot@im.wechat' };
    },
  });
  assert.equal(res.instance, 'piped');
  assert.equal(res.config.router.client, 'claude');
  assert.deepEqual(res.config.workerDefaults, { client: 'auto', model: null });
  assert.deepEqual(res.modelsPolicy.disabledClients.sort(), ['agy', 'codebuddy', 'codex']);
  assert.deepEqual(res.config.projects, [{ id: 'my-app', cwd: ws, description: 'my-app 项目', aliases: [] }]);
  assert.equal(res.weixinBound, true);
  assert.equal(res.start, false);
  assert.deepEqual(binds, [join(instDir, 'state', 'weixin')]);

  const saved = JSON.parse(readFileSync(res.configPath, 'utf8'));
  assert.equal(saved.weixin.enabled, true);
  assert.equal(saved.weixin.stateDir, join(instDir, 'state', 'weixin'));
  assert.equal(saved.tmuxSession, 'lightspace-piped');
  assert.equal(saved.modelPolicyFile, 'shared');
  assert.equal(res.modelsPath, sharedModelPolicyPath());
  assert.equal(existsSync(res.modelsPath), true);
  assert.equal(loadInstancesRegistry(instancesRegistryPath()).instances.piped, instDir);

  const out = io.text();
  assert.match(out, /Step 1\/4 · 检查环境/);
  assert.match(out, /微信绑定成功/);
  assert.match(out, /ClawBot/);
  assert.match(out, /lightspace send/);
});

test('setup: failed or cancelled Weixin bind leaves weixin.enabled=false on disk (also during the scan)', async () => {
  for (const [name, bind] of [
    ['fail', async () => ({ connected: false, error: 'qr expired' })],
    ['throw', async () => { throw new Error('cancelled'); }],
  ]) {
    const ws = join(tmpRoot, `ws-${name}`);
    mkdirSync(ws, { recursive: true });
    const instDir = join(tmpRoot, `inst-${name}`);
    const io = pipedIo(['claude', 'claude', ws, 'y', 'y', 'n']);
    let enabledDuringScan;
    const res = await runSetupWizard({
      instanceName: `bind-${name}`,
      dir: instDir,
      input: io.input,
      output: io.output,
      probeCommand: probeWith(['claude']),
      detectAuth: authWith({ claude: 'ok' }),
      weixinBind: async args => {
        const cfgFile = join(instDir, 'lightspace.json');
        enabledDuringScan = existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')).weixin?.enabled : undefined;
        return bind(args);
      },
    });
    assert.equal(res.configPath, join(instDir, 'lightspace.json'));
    assert.equal(res.weixinBound, false, name);
    assert.notEqual(enabledDuringScan, true, `${name}: must not enable before scan succeeds`);
    assert.equal(JSON.parse(readFileSync(res.configPath, 'utf8')).weixin.enabled, false, name);
  }
});

test('setup: wizard --yes uses recommended defaults, skips Weixin and refuses to run without any CLI', async () => {
  const res = await runSetupWizard({
    yes: true,
    instanceName: 'auto',
    dir: join(tmpRoot, 'inst-auto'),
    workspace: tmpRoot,
    output: new PassThrough(),
    probeCommand: probeWith(['agy', 'codebuddy']),
    detectAuth: authWith({ agy: 'ok', codebuddy: 'ok' }),
    weixinBind: async () => { throw new Error('must not bind in --yes mode'); },
  });
  assert.equal(res.config.router.client, 'agy');
  assert.equal(res.config.weixin.enabled, false);
  assert.equal(res.weixinBound, false);
  assert.deepEqual(res.modelsPolicy.disabledClients.sort(), ['claude', 'codex', 'pi']);

  await assert.rejects(runSetupWizard({
    yes: true,
    instanceName: 'none',
    dir: join(tmpRoot, 'inst-none'),
    output: new PassThrough(),
    probeCommand: probeWith([]),
    detectAuth: authWith({}),
  }), /未检测到任何 AI Agent CLI/);

  await assert.rejects(runSetupWizard({
    yes: true,
    instanceName: 'cb',
    dir: join(tmpRoot, 'inst-cb'),
    routerClient: 'codebuddy',
    output: new PassThrough(),
    probeCommand: probeWith(['codebuddy']),
    detectAuth: authWith({ codebuddy: 'ok' }),
  }), /不能担任主 Agent/);
});

test('setup: interactive wizard re-detects after the user installs a CLI', async () => {
  let installed = [];
  const probe = bin => probeWith(installed)(bin);
  const io = pipedIo(['', '', '', tmpRoot, 'n', 'n']);
  const wizard = runSetupWizard({
    instanceName: 'redetect',
    dir: join(tmpRoot, 'inst-redetect'),
    input: io.input,
    output: io.output,
    probeCommand: (...args) => {
      const r = probe(...args);
      if (args[0] === 'pi') installed = ['claude']; // "installed" while the user was reading the guide
      return r;
    },
    detectAuth: authWith({ claude: 'ok' }),
  });
  const res = await wizard;
  assert.equal(res.config.router.client, 'claude');
  assert.match(io.text(), /还没有可用的 AI Agent CLI/);
  assert.match(io.text(), /按回车重新检测/);
});

test('setup: enableWeixinInConfig flips weixin.enabled once and isFirstRun honours the registry', () => {
  const cfgPath = join(tmpRoot, 'enable-wx.json');
  writeFileSync(cfgPath, JSON.stringify({ weixin: { enabled: false, stateDir: '/x' } }));
  assert.equal(enableWeixinInConfig(cfgPath), true);
  assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')).weixin, { enabled: true, stateDir: '/x' });
  assert.equal(enableWeixinInConfig(cfgPath), false);
  assert.equal(enableWeixinInConfig(join(tmpRoot, 'missing.json')), false);

  const env = { LIGHTSPACE_INSTANCES_FILE: join(tmpRoot, 'empty-registry.json') };
  const prev = process.env.LIGHTSPACE_INSTANCES_FILE;
  process.env.LIGHTSPACE_INSTANCES_FILE = env.LIGHTSPACE_INSTANCES_FILE;
  try {
    const noLegacy = { legacyStateDir: join(tmpRoot, 'no-such-state') };
    assert.equal(isFirstRun({}, noLegacy), true);
    assert.equal(isFirstRun({ LIGHTSPACE_HOME: '/x' }, noLegacy), false);
    assert.equal(isFirstRun({}, { legacyStateDir: tmpRoot }), false);
    process.env.LIGHTSPACE_INSTANCES_FILE = prev; // registry with instances from earlier tests
    assert.equal(isFirstRun({}, noLegacy), false);
  } finally {
    process.env.LIGHTSPACE_INSTANCES_FILE = prev;
  }
});

test('clients: adapter registry covers every client with onboarding guidance', () => {
  assert.deepEqual(CLIENT_IDS, ['agy', 'claude', 'codex', 'codebuddy', 'pi']);
  for (const id of CLIENT_IDS) {
    const a = getClientAdapter(id);
    assert.ok(a.name && a.hint && a.install.length && a.login.length && a.docs, id);
    assert.equal(typeof a.routerLaunch, 'function');
    assert.equal(typeof a.workerLaunch, 'function');
  }
  assert.throws(() => requireClientAdapter('nope', 'router'), /不支持的 Router 客户端：nope/);
  assert.equal(recommendRouter([
    { id: 'pi', installed: true, auth: 'ok' },
    { id: 'claude', installed: true, auth: 'unknown' },
  ]), 'claude');
  assert.equal(recommendRouter([{ id: 'pi', installed: true, auth: 'ok' }]), 'pi');
  assert.equal(recommendRouter([{ id: 'codebuddy', installed: true, auth: 'ok' }]), null);
});

test('clients: auth detection only looks at credential presence', () => {
  const home = join(tmpRoot, 'fake-home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  assert.equal(detectClientAuth('claude', { home, env: {} }), process.platform === 'darwin' ? 'unknown' : 'missing');
  assert.equal(detectClientAuth('claude', { home, env: { ANTHROPIC_API_KEY: 'x' } }), 'ok');
  writeFileSync(join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{}}');
  assert.equal(detectClientAuth('claude', { home, env: {} }), 'ok');
  assert.equal(detectClientAuth('agy', { home, env: {} }), 'missing');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'token-value');
  assert.equal(detectClientAuth('agy', { home, env: {} }), 'ok');
  assert.equal(detectClientAuth('codex', { home, env: {} }), process.platform === 'darwin' ? 'unknown' : 'missing');
  assert.equal(detectClientAuth('codex', { home, env: { OPENAI_API_KEY: 'sk-test' } }), 'ok');
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'auth.json'), '{"tokens":{}}');
  assert.equal(detectClientAuth('codex', { home, env: {} }), 'ok');
  assert.equal(detectClientAuth('pi', { home, env: {} }), 'unknown');
  assert.equal(detectClientAuth('nope', { home, env: {} }), 'unknown');
});

test('clients: Claude Router launch is self-contained (pane-scoped MCP + SessionStart/Stop hooks)', () => {
  const env = { ANTHROPIC_BASE_URL: 'http://relay', CLAUDECODE: '1' };
  const { cmd } = getClientAdapter('claude').routerLaunch({
    cfg: {}, model: 'claude/claude-opus-5-5', extraArgs: ['--foo'], socketPath: '/tmp/s.sock', stateDir: '/tmp/state', env,
  });
  assert.equal(cmd[0], 'env');
  assert.equal('ANTHROPIC_BASE_URL' in env, false);
  assert.equal(env.IS_SANDBOX, '1');
  const at = flag => cmd[cmd.indexOf(flag) + 1];
  assert.equal(at('--model'), 'claude-opus-5-5');
  const settings = JSON.parse(at('--settings'));
  assert.deepEqual(Object.keys(settings.hooks).sort(), ['PostCompact', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.match(settings.hooks.SessionStart[0].hooks[0].command, /claude-router-hook\.mjs/);
  const mcp = JSON.parse(at('--mcp-config'));
  assert.match(mcp.mcpServers.lightspace.args[0], /mcp-server\.mjs$/);
  assert.deepEqual(mcp.mcpServers.lightspace.env, { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: '/tmp/s.sock', LIGHTSPACE_STATE: '/tmp/state' });
  assert.equal(cmd.at(-1), '--foo');

  const agy = getClientAdapter('agy').routerLaunch({ cfg: { workspace: '/w', projects: [{ cwd: '/p' }, { cwd: '/w' }] }, model: 'agy/fast', extraArgs: [], env: {} });
  assert.deepEqual(JSON.parse(agy.cmd[agy.cmd.indexOf('--settings') + 1]), { trustedWorkspaces: ['/w', '/p'] });
  assert.equal(agy.cmd[agy.cmd.indexOf('--model') + 1], 'fast');

  const pi = getClientAdapter('pi').workerLaunch({ cwd: '/w', model: null, env: {} });
  assert.deepEqual(pi.cmd.slice(1, 3), ['--no-extensions', '-e']);
  assert.match(pi.cmd[3], /pi-worker-ext\.mjs$/);

  const codexEnv = { CODEX_THREAD_ID: 'parent-thread' };
  const codexRouter = getClientAdapter('codex').routerLaunch({
    cfg: {}, model: 'codex/gpt-6.3-astra', extraArgs: ['--search'], socketPath: '/tmp/s.sock', stateDir: '/tmp/state', env: codexEnv,
  });
  assert.equal('CODEX_THREAD_ID' in codexEnv, false);
  assert.equal(codexRouter.cmd[0], 'env');
  assert.equal(codexRouter.cmd[codexRouter.cmd.indexOf('--model') + 1], 'gpt-6.3-astra');
  assert.ok(codexRouter.cmd.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(codexRouter.cmd.includes('--dangerously-bypass-hook-trust'));
  assert.ok(!codexRouter.cmd.includes('--no-alt-screen'));
  const codexMcp = codexRouter.cmd[codexRouter.cmd.indexOf('-c') + 1];
  assert.match(codexMcp, /^mcp_servers\.lightspace=\{/);
  assert.match(codexMcp, /mcp-server\.mjs/);
  assert.match(codexMcp, /LIGHTSPACE_ROLE="router"/);
  assert.equal(codexRouter.cmd.at(-1), '--search');

  const codexWorker = getClientAdapter('codex').workerLaunch({ cwd: '/w', model: 'gpt-6.3-astra', env: {} });
  assert.equal(codexWorker.cmd[codexWorker.cmd.indexOf('--model') + 1], 'gpt-6.3-astra');
  assert.ok(codexWorker.cmd.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!codexWorker.cmd.includes('-c'));
});

test('setup: second instance on the same machine reuses existing shared models.json without overwriting', async () => {
  const sharedPath = sharedModelPolicyPath();
  const sentinel = { disabledClients: ['codebuddy'], pools: { agy: { share: 42, windows: { '5h': { durationHours: 5, budget: 30 } } } }, profiles: [] };
  mkdirSync(join(tmpRoot, 'user-home'), { recursive: true });
  writeFileSync(sharedPath, JSON.stringify(sentinel, null, 2));

  const out = new PassThrough();
  const chunks = [];
  out.on('data', c => chunks.push(c.toString('utf8')));
  const res = await runSetupWizard({
    yes: true,
    instanceName: 'second',
    dir: join(tmpRoot, 'inst-second'),
    workspace: tmpRoot,
    output: out,
    probeCommand: probeWith(['agy']),
    detectAuth: authWith({ agy: 'ok' }),
  });

  assert.equal(res.modelsPath, sharedPath);
  assert.equal(res.config.modelPolicyFile, 'shared');
  assert.deepEqual(JSON.parse(readFileSync(sharedPath, 'utf8')), sentinel);
  assert.match(chunks.join(''), /已复用本机共享配置/);
});
