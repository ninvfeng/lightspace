import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { buildSetupConfig, detectEnvironment, formatDoctorReport, runSetupWizard } from '../src/setup.mjs';

test('setup: buildSetupConfig enables only selected subscriptions and disables uninstalled ones', () => {
  const { config, modelsPolicy } = buildSetupConfig({
    instanceName: 'dev',
    workspace: '/tmp/ws',
    routerClient: 'claude',
    workerClients: ['claude', 'pi'],
    weixinEnabled: false,
    projects: [{ id: 'web', cwd: '/tmp/ws/web', description: 'Web app', aliases: [] }],
  });

  assert.equal(config.instanceName, 'dev');
  assert.equal(config.tmuxSession, 'lightspace-dev');
  assert.equal(config.router.client, 'claude');
  assert.equal(config.workerDefaults.client, 'auto');
  assert.equal(config.weixin.enabled, false);
  assert.equal(config.projects.length, 1);

  assert.ok(modelsPolicy.disabledClients.includes('agy'));
  assert.ok(modelsPolicy.disabledClients.includes('codebuddy'));
  assert.ok(!modelsPolicy.disabledClients.includes('claude'));
  assert.ok(!modelsPolicy.disabledClients.includes('pi'));

  const claudeProfile = modelsPolicy.profiles.find(p => p.client === 'claude');
  const agyProfile = modelsPolicy.profiles.find(p => p.client === 'agy');
  assert.equal(claudeProfile?.enabled, true);
  assert.equal(agyProfile?.enabled, false);
});

test('setup: detectEnvironment & formatDoctorReport work with custom command probe', () => {
  const fakeProbe = (bin) => {
    if (bin === 'tmux') return { installed: true, path: '/usr/bin/tmux', version: 'tmux 3.4' };
    if (bin === 'agy') return { installed: true, path: '/usr/local/bin/agy', version: 'agy 1.0.0' };
    if (bin === 'claude') return { installed: true, path: '/usr/local/bin/claude', version: 'claude 2.0' };
    return { installed: false, path: null, version: null };
  };

  const report = detectEnvironment({ probeCommand: fakeProbe });
  assert.equal(report.tmux.installed, true);
  assert.deepEqual(report.installedClis, ['agy', 'claude']);
  assert.deepEqual(report.routerCandidates, ['agy', 'claude']);

  const text = formatDoctorReport(report);
  assert.match(text, /Light Space 环境体检/);
  assert.match(text, /tmux 3\.4/);
  assert.match(text, /agy/);
  assert.match(text, /claude/);
});

test('setup: runSetupWizard handles piped multi-line stdin reliably without premature close', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'lightspace-setup-test-'));
  const prevReg = process.env.LIGHTSPACE_INSTANCES_FILE;
  process.env.LIGHTSPACE_INSTANCES_FILE = join(tmp, 'instances.json');
  try {
    const input = new PassThrough();
    const outChunks = [];
    const output = new PassThrough();
    output.on('data', c => outChunks.push(c.toString('utf8')));

    input.end([
      'claude',
      'piped',
      join(tmp, 'inst-piped'),
      tmp,
      'claude,pi',
      'y',
      'demo',
      tmp,
      'Demo project',
      'n',
      '',
    ].join('\n'));

    const fakeProbe = (bin) => {
      if (bin === 'tmux') return { installed: true, path: '/usr/bin/tmux', version: 'tmux 3.6' };
      if (bin === 'claude' || bin === 'pi') return { installed: true, path: `/usr/bin/${bin}`, version: `${bin} 1.0` };
      return { installed: false, path: null, version: null };
    };

    const res = await runSetupWizard({ input, output, probeCommand: fakeProbe });
    assert.equal(res.instance, 'piped');
    assert.equal(res.config.router.client, 'claude');
    assert.equal(res.config.projects.length, 1);
    assert.equal(res.config.projects[0].id, 'demo');
    assert.equal(res.config.weixin.enabled, false);

    const savedCfg = JSON.parse(readFileSync(res.configPath, 'utf8'));
    assert.equal(savedCfg.tmuxSession, 'lightspace-piped');
    assert.match(outChunks.join(''), /Light Space 初始化完成/);
  } finally {
    if (prevReg === undefined) delete process.env.LIGHTSPACE_INSTANCES_FILE;
    else process.env.LIGHTSPACE_INSTANCES_FILE = prevReg;
    rmSync(tmp, { recursive: true, force: true });
  }
});
