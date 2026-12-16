// Progressive onboarding wizard (`lightspace setup`) and diagnostics (`lightspace doctor`).
// Zero external dependencies: uses Node.js built-in readline/promises and child_process.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as defaultInput, stdout as defaultOutput } from 'node:process';
import {
  findBin,
  loadConfig,
  loadInstancesRegistry,
  paths,
  privateDir,
  registerInstance,
  ROOT,
} from './runtime.mjs';
import { DEFAULT_WEIXIN_BRIDGE_SRC } from './weixin.mjs';

export const SUPPORTED_CLIS = [
  {
    id: 'agy',
    name: 'Antigravity (agy)',
    routerCapable: true,
    workerCapable: true,
    hint: '原生 Hook + MCP 支持，推荐作为 Router 或全能 Worker',
  },
  {
    id: 'claude',
    name: 'Claude Code (claude)',
    routerCapable: true,
    workerCapable: true,
    hint: '原生 Stop Hook 支持，适合复杂研发与架构任务',
  },
  {
    id: 'pi',
    name: 'Pi Agent (pi)',
    routerCapable: true,
    workerCapable: true,
    hint: '多模型扩展生态，适合聚合第三方/自建模型订阅',
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy (codebuddy)',
    routerCapable: false,
    workerCapable: true,
    hint: '轻量高性价比 Worker，适合常规改动与小任务',
  },
];

function checkCommand(binName, args = ['--version']) {
  const resolved = findBin(binName);
  const res = spawnSync(resolved, args, { encoding: 'utf8', timeout: 4000 });
  if (res.error) {
    // Fallback to `which` when version flag is unsupported
    const which = spawnSync('which', [binName], { encoding: 'utf8', timeout: 2000 });
    if (which.status === 0 && which.stdout.trim()) {
      return { installed: true, path: which.stdout.trim(), version: null };
    }
    return { installed: false, path: null, version: null };
  }
  const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const firstLine = out.split(/\r?\n/).map(s => s.trim()).find(Boolean) || null;
  return {
    installed: true,
    path: resolved,
    version: firstLine ? firstLine.slice(0, 80) : null,
  };
}

export function detectEnvironment({ env = process.env, probeCommand = checkCommand } = {}) {
  const nodeVersion = process.versions.node;
  const nodeMajor = Number(nodeVersion.split('.')[0] || 0);
  const tmux = probeCommand('tmux', ['-V']);

  const clis = SUPPORTED_CLIS.map(meta => {
    const info = probeCommand(meta.id, ['--version']);
    return { ...meta, ...info };
  });

  const p = paths(env);
  const cfg = loadConfig(env);
  const registry = loadInstancesRegistry();
  const bridgeSrc = cfg.weixin?.bridgeSrc || DEFAULT_WEIXIN_BRIDGE_SRC || '';
  const bridgeAvailable = Boolean(bridgeSrc && existsSync(bridgeSrc));

  const agyMcpPath = join(homedir(), '.gemini', 'config', 'mcp_config.json');
  const agyHooksPath = join(homedir(), '.gemini', 'config', 'hooks.json');
  let agyMcpConfigured = false;
  let agyHooksConfigured = false;
  try {
    const mcp = JSON.parse(readFileSync(agyMcpPath, 'utf8'));
    agyMcpConfigured = Boolean(mcp?.mcpServers?.lightspace);
  } catch {}
  try {
    const hooks = JSON.parse(readFileSync(agyHooksPath, 'utf8'));
    agyHooksConfigured = Boolean(hooks?.['lightspace-router']);
  } catch {}

  return {
    node: { version: nodeVersion, ok: nodeMajor >= 24 },
    tmux,
    clis,
    installedClis: clis.filter(c => c.installed).map(c => c.id),
    routerCandidates: clis.filter(c => c.installed && c.routerCapable).map(c => c.id),
    configPath: p.config,
    configExists: existsSync(p.config),
    instance: p.instance,
    instancesCount: Object.keys(registry.instances || {}).length,
    weixin: {
      enabled: Boolean(cfg.weixin?.enabled),
      bridgeSrc,
      bridgeAvailable,
    },
    agyIntegration: {
      mcpConfigured: agyMcpConfigured,
      hooksConfigured: agyHooksConfigured,
    },
  };
}

export function buildSetupConfig({
  instanceName = 'main',
  workspace,
  tmuxSession,
  routerClient = 'agy',
  workerClients = null,
  weixinEnabled = false,
  weixinBridgeSrc = '',
  proxy = '',
  projects = [],
  stateDir = null,
} = {}) {
  const cleanInst = String(instanceName || 'main').trim() || 'main';
  const ws = resolve(workspace || process.cwd());
  const session = tmuxSession || `lightspace-${cleanInst}`;
  const enabledWorkers = Array.isArray(workerClients) && workerClients.length
    ? [...new Set(workerClients)]
    : [routerClient];

  const allKnownClients = SUPPORTED_CLIS.map(c => c.id);
  const disabledClients = allKnownClients.filter(id => !enabledWorkers.includes(id));

  const config = {
    instanceName: cleanInst,
    workspace: ws,
    tmuxSession: session,
    maxWorkers: 3,
    proxy: proxy || '',
    router: {
      client: routerClient,
      windowName: 'router',
      model: null,
      extraArgs: [],
      autoCompactEnabled: true,
      autoCompactTokens: 120000,
      autoCompactCooldownMs: 600000,
      autoCompactTimeoutMs: 120000,
    },
    panel: {
      enabled: true,
      windowName: 'panel',
      refreshMs: 1000,
    },
    weixin: {
      enabled: Boolean(weixinEnabled),
      bridgeSrc: weixinBridgeSrc || '',
      ...(stateDir ? { stateDir: join(stateDir, 'weixin') } : {}),
    },
    workerDefaults: {
      client: enabledWorkers.length > 1 ? 'auto' : enabledWorkers[0],
      model: null,
    },
    modelPolicyFile: 'models.json',
    projects: Array.isArray(projects) ? projects : [],
  };

  let baseModels = {};
  try {
    baseModels = JSON.parse(readFileSync(join(ROOT, 'config', 'models.json'), 'utf8'));
  } catch {
    baseModels = { disabledClients: [], pools: {}, profiles: [] };
  }
  const modelsPolicy = {
    ...baseModels,
    disabledClients,
    profiles: Array.isArray(baseModels.profiles)
      ? baseModels.profiles.map(p => ({
          ...p,
          enabled: enabledWorkers.includes(p.client) ? (p.enabled !== false) : false,
        }))
      : [],
  };

  return { config, modelsPolicy };
}

export function formatDoctorReport(report) {
  const ok = v => (v ? '✓' : '✗');
  const lines = [
    'Light Space 环境体检 (doctor)',
    '────────────────────────────────────────────────────',
    `  ${ok(report.node.ok)} Node.js     : v${report.node.version}${report.node.ok ? '' : ' (需要 >= 24.0.0)'}`,
    `  ${ok(report.tmux.installed)} tmux        : ${report.tmux.installed ? (report.tmux.version || report.tmux.path) : '未安装（请先安装 tmux）'}`,
    '',
    '已探测到的 AI CLI 订阅:',
  ];
  for (const cli of report.clis) {
    const roleTag = cli.routerCapable ? 'Router/Worker' : 'Worker';
    const detail = cli.installed
      ? `${cli.version || cli.path}  [${roleTag}]`
      : `未安装  (${cli.hint})`;
    lines.push(`  ${ok(cli.installed)} ${cli.id.padEnd(10)} : ${detail}`);
  }
  lines.push(
    '',
    '工作台配置:',
    `  实例       : ${report.instance || '(默认单实例)'}  (已注册实例数: ${report.instancesCount})`,
    `  配置文件   : ${report.configPath}${report.configExists ? '' : ' (尚未生成，可运行 lightspace setup)'}`,
    `  微信接入   : ${report.weixin.enabled ? (report.weixin.bridgeAvailable ? `已启用 (${report.weixin.bridgeSrc})` : '已启用但未找到 bridgeSrc') : '未启用（可选，随时可通过 lightspace setup 或 login 开启）'}`,
    `  AGY 集成   : MCP=${report.agyIntegration.mcpConfigured ? '已注册' : '待首次启动自动注册'}  Hook=${report.agyIntegration.hooksConfigured ? '已注册' : '待首次启动自动注册'}`,
  );

  const tips = [];
  if (!report.node.ok) tips.push('请升级 Node.js 至 24.0.0 或更高版本。');
  if (!report.tmux.installed) tips.push('请安装 tmux（例如 apt install tmux 或 brew install tmux）。');
  if (!report.routerCandidates.length) tips.push('未检测到可用的 Router CLI，请先安装并登录 agy、claude 或 pi 中的至少一个。');
  if (!report.configExists || report.instancesCount === 0) {
    tips.push('运行 `lightspace setup` 通过交互式引导完成个性化初始化并注册实例。');
  }
  if (report.weixin.enabled && !report.weixin.bridgeAvailable) {
    tips.push('已开启微信但未找到 bridgeSrc，请在 lightspace.json 设置 weixin.bridgeSrc 或环境变量 LIGHTSPACE_WEIXIN_BRIDGE。');
  }
  if (tips.length) {
    lines.push('', '建议:');
    for (const t of tips) lines.push(`  • ${t}`);
  }
  return lines.join('\n');
}

function createPromptReader(input, output) {
  const rl = createInterface({ input, output, terminal: Boolean(input.isTTY) });
  const bufferedLines = [];
  const waiters = [];
  let closed = false;

  rl.on('line', line => {
    if (waiters.length) {
      waiters.shift()(line);
    } else {
      bufferedLines.push(line);
    }
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length) waiters.shift()(null);
  });

  return {
    async ask(prompt, defVal = '') {
      const suffix = defVal ? ` [${defVal}]` : '';
      output.write(`${prompt}${suffix}: `);
      let line;
      if (bufferedLines.length) {
        line = bufferedLines.shift();
      } else if (closed) {
        line = '';
      } else {
        line = await new Promise(resolve => waiters.push(resolve));
      }
      if (!input.isTTY && line !== null) output.write('\n');
      const trimmed = String(line ?? '').trim();
      return trimmed || defVal;
    },
    close() {
      rl.close();
    },
  };
}

export async function runSetupWizard({
  yes = false,
  instanceName = null,
  dir = null,
  workspace = null,
  routerClient = null,
  setDefault = true,
  env = process.env,
  input = defaultInput,
  output = defaultOutput,
  probeCommand = checkCommand,
} = {}) {
  const write = s => output.write(`${s}\n`);
  const report = detectEnvironment({ env, probeCommand });

  write('');
  write('╔══════════════════════════════════════════════════════════╗');
  write('║   Light Space（轻空间）· 渐进式轻量 AI 工作台初始化向导   ║');
  write('╚══════════════════════════════════════════════════════════╝');
  write('');
  write('Step 1/4 · 探测本机环境与已安装 CLI 订阅');
  write(`  ${report.node.ok ? '✓' : '✗'} Node.js v${report.node.version}`);
  write(`  ${report.tmux.installed ? '✓' : '✗'} tmux ${report.tmux.installed ? (report.tmux.version || '已安装') : '未安装（启动前请先安装）'}`);
  for (const cli of report.clis) {
    const mark = cli.installed ? '✓' : '·';
    const role = cli.routerCapable ? 'Router/Worker' : 'Worker';
    write(`  ${mark} ${cli.name.padEnd(24)} ${cli.installed ? `已安装 [${role}]` : '未检测到'}`);
  }
  write('');

  const defaultRouter = routerClient
    || report.routerCandidates[0]
    || 'agy';
  const defaultWorkers = report.installedClis.length
    ? report.installedClis
    : [defaultRouter];

  let chosenInstance = instanceName || 'main';
  let chosenDir = dir ? resolve(dir) : join(homedir(), '.lightspace', 'instances', chosenInstance);
  let chosenWorkspace = workspace ? resolve(workspace) : process.cwd();
  let chosenRouter = defaultRouter;
  let chosenWorkers = defaultWorkers;
  let weixinEnabled = false;
  let weixinBridgeSrc = report.weixin.bridgeSrc || DEFAULT_WEIXIN_BRIDGE_SRC || '';
  const projects = [];

  if (!yes) {
    const reader = createPromptReader(input, output);
    try {
      const ask = (prompt, defVal = '') => reader.ask(prompt, defVal);

      write('Step 2/4 · 指定 Router（主控 CLI）与工作台位置');
      const routerOptions = SUPPORTED_CLIS.filter(c => c.routerCapable).map(c => c.id);
      chosenRouter = await ask(
        `  选择 Router CLI (${routerOptions.join('/')})`,
        defaultRouter,
      );
      if (!routerOptions.includes(chosenRouter)) {
        write(`  ! 未知 Router "${chosenRouter}"，将回退为 ${defaultRouter}`);
        chosenRouter = defaultRouter;
      }
      chosenInstance = await ask('  实例名称（支持多实例隔离）', chosenInstance);
      chosenDir = dir
        ? resolve(dir)
        : resolve(await ask('  实例配置与状态目录', join(homedir(), '.lightspace', 'instances', chosenInstance)));
      chosenWorkspace = workspace
        ? resolve(workspace)
        : resolve(await ask('  默认工作目录', chosenWorkspace));

      write('');
      write('Step 3/4 · 复用现有订阅作为 Worker & 添加首个项目（可跳过）');
      const workerAns = await ask(
        '  启用的 Worker CLI（逗号分隔，自动按能力与额度调度）',
        defaultWorkers.join(','),
      );
      chosenWorkers = workerAns
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (!chosenWorkers.includes(chosenRouter)) chosenWorkers.unshift(chosenRouter);

      const addProj = (await ask('  现在添加第一个项目吗？(y/N)', 'N')).toLowerCase();
      if (addProj === 'y' || addProj === 'yes') {
        const projId = await ask('  项目 ID（如 app / web）', 'demo');
        const projCwd = resolve(await ask('  项目绝对路径', chosenWorkspace));
        const projDesc = await ask('  一句话描述（帮助 Router 自动路由）', `${projId} 项目`);
        projects.push({ id: projId, cwd: projCwd, description: projDesc, aliases: [] });
      }

      write('');
      write('Step 4/4 · 按需接入微信遥控（可选，跳过即可纯终端使用）');
      const wxAns = (await ask('  现在启用微信接入吗？(y/N)', 'N')).toLowerCase();
      if (wxAns === 'y' || wxAns === 'yes') {
        weixinEnabled = true;
        weixinBridgeSrc = await ask(
          '  微信 Bridge 源码路径（pi-weixin-bridge/src，可留空稍后填）',
          weixinBridgeSrc,
        );
      }
    } finally {
      reader.close();
    }
  }

  mkdirSync(chosenDir, { recursive: true });
  const stateDir = privateDir(join(chosenDir, 'state'));
  const { config, modelsPolicy } = buildSetupConfig({
    instanceName: chosenInstance,
    workspace: chosenWorkspace,
    routerClient: chosenRouter,
    workerClients: chosenWorkers,
    weixinEnabled,
    weixinBridgeSrc,
    proxy: env.HTTPS_PROXY || env.HTTP_PROXY || '',
    projects,
    stateDir,
  });

  const cfgPath = join(chosenDir, 'lightspace.json');
  const modelsPath = join(chosenDir, 'models.json');
  writeFileSync(cfgPath, JSON.stringify(config, null, 2) + '\n');
  writeFileSync(modelsPath, JSON.stringify(modelsPolicy, null, 2) + '\n');
  registerInstance(chosenInstance, chosenDir, { setDefault });

  write('');
  write('✓ Light Space 初始化完成！');
  write(`  实例名   : ${chosenInstance}${setDefault ? ' (默认)' : ''}`);
  write(`  Router   : ${chosenRouter}`);
  write(`  Workers  : ${chosenWorkers.join(', ')}`);
  write(`  微信接入 : ${weixinEnabled ? '已开启' : '未开启（随时可运行 lightspace login 接入）'}`);
  write(`  配置文件 : ${cfgPath}`);
  write(`  模型策略 : ${modelsPath}`);
  write('');
  write('下一步：');
  if (weixinEnabled) {
    write(`  1. 扫码绑定微信 : lightspace -i ${chosenInstance} login`);
    write(`  2. 启动并进入   : lightspace -i ${chosenInstance}`);
  } else {
    write(`  1. 启动并进入   : lightspace -i ${chosenInstance}`);
    write(`  2. 查看状态     : lightspace -i ${chosenInstance} status`);
    write(`  3. 后续接微信   : lightspace -i ${chosenInstance} login`);
  }
  write('');

  return {
    instance: chosenInstance,
    dir: chosenDir,
    configPath: cfgPath,
    modelsPath,
    config,
    modelsPolicy,
  };
}
