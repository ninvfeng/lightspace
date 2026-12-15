import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSetupConfig, detectEnvironment, formatDoctorReport } from '../src/setup.mjs';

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
