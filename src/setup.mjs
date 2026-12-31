// Onboarding (`lightspace setup` / `lightspace init`) and diagnostics (`lightspace doctor`).
//
// Flow: 检查环境 → 选主 Agent(Router) 与 Worker → 扫码绑定微信 ClawBot → 启动并发第一条消息.
// Zero external dependencies (node:readline + child_process). All CLI knowledge comes from
// the client adapter registry in ./clients.mjs.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as defaultInput, stdout as defaultOutput } from 'node:process';
import {
  CLIENT_ADAPTERS,
  CLIENT_IDS,
  clientGuide,
  detectClientAuth,
  getClientAdapter,
  recommendRouter,
  resolveClientBin,
  ROUTER_SUPPORT_LABELS,
} from './clients.mjs';
import {
  defaultInstanceDir,
  loadConfig,
  loadInstancesRegistry,
  paths,
  privateDir,
  registerInstance,
  ROOT,
  saveModelPolicyFile,
  sharedModelPolicyPath,
} from './runtime.mjs';
import {
  createLocalWeixinStore,
  describeWeixinBridge,
  renderQrTerminal,
  resolveWeixinStateDir,
  runWeixinQRLogin,
} from './weixin.mjs';

export const MIN_NODE_MAJOR = 24;

// Backward-compatible view of the adapter registry (older imports used SUPPORTED_CLIS).
export const SUPPORTED_CLIS = CLIENT_ADAPTERS.map(a => ({
  id: a.id,
  name: a.name,
  routerCapable: a.router !== 'none',
  routerSupport: a.router,
  workerCapable: a.worker,
  hint: a.hint,
}));

function checkCommand(binName, args = ['--version']) {
  const resolved = CLIENT_IDS.includes(binName) ? resolveClientBin(binName) : binName;
  const res = spawnSync(resolved, args, { encoding: 'utf8', timeout: 5000 });
  if (res.error) {
    const which = spawnSync('which', [binName], { encoding: 'utf8', timeout: 2000 });
    if (which.status === 0 && which.stdout.trim()) {
      return { installed: true, path: which.stdout.trim(), version: null };
    }
    return { installed: false, path: null, version: null };
  }
  const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const firstLine = out.split(/\r?\n/).map(s => s.trim()).find(Boolean) || null;
  return { installed: true, path: resolved, version: firstLine ? firstLine.slice(0, 80) : null };
}

/** Platform-aware install hint for system packages. */
export function systemInstallHint(pkg, platform = process.platform) {
  if (platform === 'darwin') return `brew install ${pkg}`;
  if (pkg === 'node') return '推荐使用 nvm / fnm 安装：fnm install 24 && fnm use 24（或从 https://nodejs.org 下载 LTS 24+）';
  return `sudo apt install -y ${pkg}   # 或 dnf / pacman / apk 等系统包管理器`;
}

export function detectEnvironment({
  env = process.env,
  probeCommand = checkCommand,
  detectAuth = detectClientAuth,
  home = homedir(),
} = {}) {
  const nodeVersion = process.versions.node;
  const nodeMajor = Number(nodeVersion.split('.')[0] || 0);
  const tmux = probeCommand('tmux', ['-V']);

  const clis = CLIENT_ADAPTERS.map(adapter => {
    const info = probeCommand(adapter.id, ['--version']);
    const auth = info.installed ? detectAuth(adapter.id, { env, home }) : 'missing';
    return {
      id: adapter.id,
      name: adapter.name,
      hint: adapter.hint,
      routerSupport: adapter.router,
      routerCapable: adapter.router !== 'none',
      workerCapable: adapter.worker,
      ...info,
      auth,
      usable: Boolean(info.installed && auth !== 'missing'),
      guide: clientGuide(adapter.id),
    };
  });

  const p = paths(env);
  const cfg = loadConfig(env);
  const registry = loadInstancesRegistry();
  const bridge = describeWeixinBridge(cfg.weixin?.bridgeSrc || '');
  const weixinStateDir = resolveWeixinStateDir(cfg, p);
  let weixinAccounts = 0;
  try {
    weixinAccounts = weixinStateDir ? createLocalWeixinStore(weixinStateDir).getLoggedInAccounts().length : 0;
  } catch {}

  let agyMcpConfigured = false;
  let agyHooksConfigured = false;
  let codexHooksConfigured = false;
  try {
    const mcp = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    agyMcpConfigured = Boolean(mcp?.mcpServers?.lightspace);
  } catch {}
  try {
    const hooks = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'hooks.json'), 'utf8'));
    agyHooksConfigured = Boolean(hooks?.['lightspace-router']);
  } catch {}
  try {
    const hooks = JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8'));
    codexHooksConfigured = Object.values(hooks?.hooks || {})
      .flatMap(g => (Array.isArray(g) ? g : []))
      .flatMap(g => (Array.isArray(g?.hooks) ? g.hooks : []))
      .some(h => typeof h?.command === 'string' && h.command.includes('codex-hook.mjs'));
  } catch {}

  return {
    node: { version: nodeVersion, ok: nodeMajor >= MIN_NODE_MAJOR, hint: systemInstallHint('node') },
    tmux: { ...tmux, hint: systemInstallHint('tmux') },
    clis,
    installedClis: clis.filter(c => c.installed).map(c => c.id),
    usableClis: clis.filter(c => c.usable).map(c => c.id),
    routerCandidates: clis.filter(c => c.installed && c.routerCapable).map(c => c.id),
    recommendedRouter: recommendRouter(clis),
    configPath: p.config,
    configExists: existsSync(p.config),
    instance: p.instance,
    instancesCount: Object.keys(registry.instances || {}).length,
    routerClient: cfg.router?.client || null,
    weixin: {
      enabled: Boolean(cfg.weixin?.enabled),
      bridge: bridge.kind,
      bridgeSrc: bridge.bridgeSrc,
      bridgeAvailable: bridge.kind !== 'external-missing',
      stateDir: weixinStateDir,
      loggedInAccounts: weixinAccounts,
    },
    agyIntegration: { mcpConfigured: agyMcpConfigured, hooksConfigured: agyHooksConfigured },
    codexIntegration: { hooksConfigured: codexHooksConfigured },
  };
}

/** Blocking problems that prevent Light Space from starting at all. */
export function blockingIssues(report) {
  const issues = [];
  if (!report.node.ok) issues.push(`Node.js 版本过低（当前 v${report.node.version}，需要 >= ${MIN_NODE_MAJOR}）`);
  if (!report.tmux.installed) issues.push('未安装 tmux');
  if (!report.installedClis.length) issues.push('未检测到任何 AI Agent CLI（至少需要一个）');
  return issues;
}

const AUTH_LABEL = { ok: '已登录', missing: '未登录', unknown: '登录状态未知' };

function formatCliLine(cli) {
  const role = ROUTER_SUPPORT_LABELS[cli.routerSupport] || 'Worker';
  if (!cli.installed) return `  · ${cli.id.padEnd(10)} 未安装  ${cli.hint}`;
  const mark = cli.auth === 'missing' ? '!' : '✓';
  const ver = cli.version ? ` ${cli.version}` : '';
  return `  ${mark} ${cli.id.padEnd(10)} ${AUTH_LABEL[cli.auth] || ''}  [${role}]${ver}`;
}

/** Actionable install/login instructions for CLIs that are missing or not logged in. */
export function formatCliGuidance(report, { onlyWhenNeeded = true } = {}) {
  const lines = [];
  const notLoggedIn = report.clis.filter(c => c.installed && c.auth === 'missing');
  const notInstalled = report.clis.filter(c => !c.installed);
  for (const c of notLoggedIn) {
    lines.push(`  ${c.name} 已安装但未登录：`);
    for (const step of c.guide.login) lines.push(`    - ${step}`);
  }
  if (!onlyWhenNeeded || !report.usableClis.length) {
    for (const c of notInstalled) {
      lines.push(`  安装 ${c.name}（${c.hint}）：`);
      for (const cmd of c.guide.install) lines.push(`    $ ${cmd}`);
      lines.push(`    登录：${c.guide.login[0]}`);
    }
  }
  return lines;
}

export function formatDoctorReport(report) {
  const ok = v => (v ? '✓' : '✗');
  const lines = [
    'Light Space 环境体检 (doctor)',
    '────────────────────────────────────────────────────',
    '运行依赖：',
    `  ${ok(report.node.ok)} Node.js     v${report.node.version}${report.node.ok ? '' : `  (需要 >= ${MIN_NODE_MAJOR})`}`,
    `  ${ok(report.tmux.installed)} tmux        ${report.tmux.installed ? (report.tmux.version || report.tmux.path) : '未安装'}`,
    '',
    'AI Agent CLI（复用你已有的订阅，至少需要一个）：',
    ...report.clis.map(formatCliLine),
    '',
    '工作台：',
    `  实例       ${report.instance || '(未注册实例)'}  已注册实例数=${report.instancesCount}`,
    `  配置文件   ${report.configPath}${report.configExists ? '' : '（尚未生成）'}`,
    `  主 Agent   ${report.routerClient || '-'}`,
    `  微信接入   ${formatWeixinLine(report.weixin)}`,
  ];
  if (report.routerClient === 'agy') {
    lines.push(`  agy 集成   MCP=${report.agyIntegration.mcpConfigured ? '已注册' : '首次启动时自动注册'}  Hook=${report.agyIntegration.hooksConfigured ? '已注册' : '首次启动时自动注册'}`);
  }
  if (report.routerClient === 'codex') {
    lines.push(`  codex 集成 MCP=启动参数动态注入  Hook=${report.codexIntegration.hooksConfigured ? '已注册' : '首次启动时自动注册'}`);
  }

  const tips = [];
  if (!report.node.ok) tips.push(`升级 Node.js 到 ${MIN_NODE_MAJOR}+：${report.node.hint}`);
  if (!report.tmux.installed) tips.push(`安装 tmux：${report.tmux.hint}`);
  const guidance = formatCliGuidance(report);
  if (!report.instancesCount) tips.push('运行 `lightspace setup` 一步完成初始化（选主 Agent → 扫码绑微信 → 启动）');
  else if (report.weixin.enabled && !report.weixin.loggedInAccounts && report.weixin.stateDir) {
    tips.push('微信已启用但尚未绑定：运行 `lightspace weixin bind` 扫码绑定');
  }
  if (report.weixin.bridge === 'external-missing') {
    tips.push(`weixin.bridgeSrc 指向的目录无效（${report.weixin.bridgeSrc}），删除该配置即可使用内置微信桥接`);
  }
  const routerCli = report.clis.find(c => c.id === report.routerClient);
  if (routerCli && !routerCli.installed) tips.push(`当前主 Agent「${routerCli.id}」未安装，请安装或运行 \`lightspace setup\` 改选`);

  if (guidance.length || tips.length) {
    lines.push('', '建议：');
    for (const t of tips) lines.push(`  • ${t}`);
    lines.push(...guidance);
  } else {
    lines.push('', '✓ 一切就绪：运行 `lightspace` 启动并进入工作台。');
  }
  return lines.join('\n');
}

function formatWeixinLine(wx) {
  if (!wx.enabled) return '未启用（可选，运行 `lightspace weixin bind` 扫码即可开启）';
  const bridge = wx.bridge === 'builtin' ? '内置桥接' : wx.bridge === 'external' ? `外部桥接 ${wx.bridgeSrc}` : `外部桥接目录无效 ${wx.bridgeSrc}`;
  const bound = wx.loggedInAccounts ? `已绑定 ${wx.loggedInAccounts} 个账号` : '未绑定';
  return `已启用 · ${bound} · ${bridge}`;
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
  const disabledClients = CLIENT_IDS.filter(id => !enabledWorkers.includes(id));

  const config = {
    instanceName: cleanInst,
    workspace: ws,
    tmuxSession: session,
    maxWorkers: 3,
    workerIdleTimeoutMs: 3600000,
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
    panel: { enabled: true, windowName: 'panel', refreshMs: 1000 },
    weixin: {
      enabled: Boolean(weixinEnabled),
      bridgeSrc: weixinBridgeSrc || '',
      ...(stateDir ? { stateDir: join(stateDir, 'weixin') } : {}),
    },
    workerDefaults: {
      client: enabledWorkers.length > 1 ? 'auto' : enabledWorkers[0],
      model: null,
    },
    modelPolicyFile: 'shared',
    plugins: { enabled: [], dir: [] },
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

function createPromptReader(input, output) {
  const rl = createInterface({ input, output, terminal: Boolean(input.isTTY) });
  const bufferedLines = [];
  const waiters = [];
  let closed = false;

  rl.on('line', line => {
    if (waiters.length) waiters.shift()(line);
    else bufferedLines.push(line);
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
      if (bufferedLines.length) line = bufferedLines.shift();
      else if (closed) line = '';
      else line = await new Promise(r => waiters.push(r));
      if (!input.isTTY && line !== null) output.write('\n');
      const trimmed = String(line ?? '').trim();
      return trimmed || defVal;
    },
    close() {
      rl.close();
    },
  };
}

const isYes = (ans, def = false) => {
  const a = String(ans || '').trim().toLowerCase();
  if (!a) return def;
  return a === 'y' || a === 'yes' || a === '是' || a === '好';
};

function looksLikeProject(dir) {
  return ['.git', 'package.json', 'go.mod', 'pyproject.toml', 'Cargo.toml', 'composer.json', 'pom.xml']
    .some(f => existsSync(join(dir, f)));
}

function sanitizeProjectId(name) {
  const id = String(name || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return id || 'project';
}

/** Default interactive Weixin binder: renders the QR in the terminal and waits for confirmation. */
export async function defaultWeixinBind({ stateDir, write }) {
  return runWeixinQRLogin({
    stateDir,
    onStatus: (_phase, message) => { if (message) write(`  ${message}`); },
    onQRCode: url => {
      const qr = renderQrTerminal(url);
      if (qr) write(`\n${qr}\n`);
      write(`  二维码链接（扫不出时可在浏览器打开）：${url}`);
    },
  });
}

/** Mark Weixin as enabled in an instance config file (used after a successful bind). */
export function enableWeixinInConfig(configPath) {
  if (!configPath || !existsSync(configPath)) return false;
  try {
    const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
    if (cfg.weixin?.enabled === true) return false;
    cfg.weixin = { ...(cfg.weixin || {}), enabled: true };
    writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n');
    return true;
  } catch {
    return false;
  }
}

export function formatFirstSteps({ instance, weixinBound, isDefault = true }) {
  const i = isDefault ? '' : `-i ${instance} `;
  const lines = ['开始使用（一个入口完成大部分工作）：'];
  if (weixinBound) {
    lines.push('  • 微信：打开与「ClawBot」的对话，直接发一句话，例如：');
    lines.push('      「你好，介绍一下你能帮我做什么」');
    lines.push('      「把 ~/code/my-app 注册为项目 app，然后帮我看看测试为什么挂了」');
  }
  lines.push(`  • 终端：lightspace ${i}send "你好，介绍一下你能帮我做什么"`);
  lines.push(`  • 进入工作台：lightspace ${i}attach   （panel 面板 / router 主 Agent / w-<项目> Worker 窗口）`);
  if (!weixinBound) lines.push(`  • 随时绑定微信：lightspace ${i}weixin bind`);
  lines.push(`  • 体检排错：lightspace ${i}doctor   查看日志：lightspace ${i}logs`);
  return lines;
}

/**
 * Interactive (or `--yes` non-interactive) onboarding wizard.
 * Writes `<dir>/lightspace.json` and initializes the machine-level shared `models.json`
 * (if not already present), registers the instance and optionally binds Weixin.
 * Starting the service is left to the caller (returns `start: boolean`).
 */
export async function runSetupWizard({
  yes = false,
  instanceName = null,
  dir = null,
  workspace = null,
  routerClient = null,
  workers = null,
  setDefault = true,
  weixin = null, // null = ask (interactive) / skip (--yes); true = bind; false = skip
  start = null, // null = ask (interactive) / no (--yes)
  force = false,
  env = process.env,
  input = defaultInput,
  output = defaultOutput,
  probeCommand = checkCommand,
  detectAuth = detectClientAuth,
  weixinBind = defaultWeixinBind,
} = {}) {
  const write = s => output.write(`${s}\n`);
  const reader = yes ? null : createPromptReader(input, output);
  const ask = (prompt, defVal = '') => (reader ? reader.ask(prompt, defVal) : Promise.resolve(defVal));

  try {
    write('');
    write('Light Space（轻空间）· 一个入口，让你已有的 AI CLI 替你干活');
    write('────────────────────────────────────────────────────');
    write('Step 1/4 · 检查环境');

    let report = detectEnvironment({ env, probeCommand, detectAuth });
    for (;;) {
      write(`  ${report.node.ok ? '✓' : '✗'} Node.js v${report.node.version}`);
      write(`  ${report.tmux.installed ? '✓' : '✗'} tmux ${report.tmux.installed ? (report.tmux.version || '已安装') : `未安装 → ${report.tmux.hint}`}`);
      for (const cli of report.clis) write(formatCliLine(cli));
      if (!report.node.ok) {
        throw new Error(`需要 Node.js >= ${MIN_NODE_MAJOR}（当前 v${report.node.version}）：${report.node.hint}`);
      }
      const guidance = formatCliGuidance(report);
      if (guidance.length) {
        write('');
        write(report.installedClis.length ? '  提示：' : '  还没有可用的 AI Agent CLI，任选一个安装并登录：');
        for (const l of guidance) write(l);
      }
      if (report.installedClis.length || force) break;
      if (!reader) {
        throw new Error('未检测到任何 AI Agent CLI，请按上面的提示安装并登录至少一个后重试（或加 --force 跳过检查）');
      }
      const again = await ask('\n  安装并登录好后按回车重新检测（输入 q 退出）', '');
      if (String(again).toLowerCase() === 'q') throw new Error('已取消初始化');
      write('');
      report = detectEnvironment({ env, probeCommand, detectAuth });
    }

    // ── Step 2: Router + Workers ──────────────────────────────────────────
    write('');
    write('Step 2/4 · 选择主 Agent（Router，统一任务入口）与 Worker');
    const routerOptions = report.clis.filter(c => c.installed && c.routerCapable).map(c => c.id);
    const fallbackRouter = report.recommendedRouter || routerOptions[0] || 'claude';
    let chosenRouter = routerClient || fallbackRouter;
    if (!routerClient && reader) {
      if (!routerOptions.length) {
        write('  ! 已安装的 CLI 都不能担任主 Agent，请安装 claude、agy 或 codex（Worker 仍可使用已安装的 CLI）');
      }
      const ans = await ask(`  主 Agent 使用哪个 CLI（${routerOptions.join(' / ') || '无可用'}）`, fallbackRouter);
      if (getClientAdapter(ans)?.router && getClientAdapter(ans).router !== 'none') chosenRouter = ans;
      else write(`  ! 「${ans}」不能担任主 Agent，已使用 ${fallbackRouter}`);
    }
    const routerAdapter = getClientAdapter(chosenRouter);
    if (!routerAdapter || routerAdapter.router === 'none') {
      throw new Error(`「${chosenRouter}」不能担任主 Agent（可选：${CLIENT_ADAPTERS.filter(a => a.router !== 'none').map(a => a.id).join(' / ')}）`);
    }
    if (routerAdapter.router === 'basic') {
      write(`  ! ${routerAdapter.name} 作为主 Agent 仅支持终端对话，暂不支持派发 Worker 与微信回传；推荐 claude、agy 或 codex`);
    }

    const defaultWorkers = report.usableClis.length ? report.usableClis : report.installedClis;
    let chosenWorkers = Array.isArray(workers) && workers.length ? workers : defaultWorkers;
    if (!workers && reader) {
      const ans = await ask('  Worker 可用的 CLI（逗号分隔，任务会按能力与额度自动分配）', defaultWorkers.join(','));
      chosenWorkers = ans.split(/[,\s]+/).map(s => s.trim()).filter(id => CLIENT_IDS.includes(id));
    }
    chosenWorkers = [...new Set([chosenRouter, ...chosenWorkers].filter(id => getClientAdapter(id)?.worker))];

    const chosenInstance = instanceName || 'main';
    const chosenDir = dir ? resolve(dir) : defaultInstanceDir(chosenInstance, env);
    let chosenWorkspace = workspace ? resolve(workspace) : process.cwd();
    if (!workspace && reader) chosenWorkspace = resolve(await ask('  默认工作目录（Router 在这里启动）', chosenWorkspace));

    const projects = [];
    if (reader && looksLikeProject(chosenWorkspace)) {
      const id = sanitizeProjectId(basename(chosenWorkspace));
      if (isYes(await ask(`  把 ${chosenWorkspace} 注册为第一个项目「${id}」？(Y/n)`, 'Y'), true)) {
        projects.push({ id, cwd: chosenWorkspace, description: `${id} 项目`, aliases: [] });
      }
    }

    // Write config before binding Weixin so credentials land in the instance state dir.
    mkdirSync(chosenDir, { recursive: true });
    const stateDir = privateDir(join(chosenDir, 'state'));
    const cfgPath = join(chosenDir, 'lightspace.json');
    const modelsPath = sharedModelPolicyPath(env);
    if (existsSync(cfgPath) && !force && reader) {
      if (!isYes(await ask(`  ${cfgPath} 已存在，覆盖吗？(y/N)`, 'N'))) throw new Error('已取消：保留现有配置（可加 --force 覆盖）');
    }
    const { config, modelsPolicy } = buildSetupConfig({
      instanceName: chosenInstance,
      workspace: chosenWorkspace,
      routerClient: chosenRouter,
      workerClients: chosenWorkers,
      weixinEnabled: false,
      proxy: env.HTTPS_PROXY || env.HTTP_PROXY || '',
      projects,
      stateDir,
    });
    const writeConfig = () => writeFileSync(cfgPath, JSON.stringify(config, null, 2) + '\n');
    writeConfig();
    const reusedSharedModels = existsSync(modelsPath);
    if (!reusedSharedModels) saveModelPolicyFile(modelsPolicy, modelsPath);
    const registry = registerInstance(chosenInstance, chosenDir, { setDefault });
    write(`  ✓ 已生成配置 ${cfgPath}`);

    // ── Step 3: Weixin ClawBot ───────────────────────────────────────────
    write('');
    write('Step 3/4 · 绑定微信 ClawBot（可选：手机随时给主 Agent 派活）');
    let wantWeixin = weixin;
    if (wantWeixin === null) {
      wantWeixin = reader
        ? isYes(await ask('  现在扫码绑定微信吗？需要手机微信扫一扫 (Y/n)', 'Y'), true)
        : false;
    }
    let weixinBound = false;
    let weixinAccountId = null;
    if (wantWeixin) {
      // weixin.enabled stays false until the scan is confirmed, so a failed/cancelled bind never
      // leaves the instance in an "enabled but not bound" state.
      write('  请用手机微信「扫一扫」扫描下方二维码，并在手机上确认：');
      try {
        const res = await weixinBind({ stateDir: config.weixin.stateDir, write });
        weixinBound = Boolean(res?.connected);
        weixinAccountId = res?.accountId || null;
        if (weixinBound) {
          config.weixin.enabled = true;
          writeConfig();
        }
        if (weixinBound) write(`  ✓ 微信绑定成功（${weixinAccountId}）。之后在微信「ClawBot」对话里发消息即可。`);
        else write(`  ! 微信未绑定：${res?.message || '未完成扫码'}。稍后可运行 lightspace weixin bind 重试`);
      } catch (err) {
        write(`  ! 微信绑定失败：${err.message}。稍后可运行 lightspace weixin bind 重试`);
      }
    } else {
      write('  已跳过，随时可运行 lightspace weixin bind 绑定');
    }

    // ── Step 4: start ────────────────────────────────────────────────────
    write('');
    write('Step 4/4 · 启动');
    let wantStart = start;
    if (wantStart === null) {
      wantStart = reader && report.tmux.installed
        ? isYes(await ask('  现在启动 Light Space 吗？(Y/n)', 'Y'), true)
        : false;
    }
    if (wantStart && !report.tmux.installed) {
      write(`  ! 未安装 tmux，暂不能启动：${report.tmux.hint}`);
      wantStart = false;
    }

    write('');
    write(`✓ 初始化完成  实例=${chosenInstance}${registry.default === chosenInstance ? '（默认）' : ''}  主 Agent=${chosenRouter}  Worker=${chosenWorkers.join(',')}`);
    write(`  配置：${cfgPath}`);
    write(`  模型策略：${modelsPath}${reusedSharedModels ? '（已复用本机共享配置）' : ''}`);
    if (!wantStart) {
      const i = registry.default === chosenInstance ? '' : ` -i ${chosenInstance}`;
      write(`  启动：lightspace${i}        （启动并进入工作台）`);
    }
    write('');
    for (const l of formatFirstSteps({ instance: chosenInstance, weixinBound, isDefault: registry.default === chosenInstance })) write(l);
    write('');

    return {
      instance: chosenInstance,
      dir: chosenDir,
      configPath: cfgPath,
      modelsPath,
      config,
      modelsPolicy,
      weixinBound,
      weixinAccountId,
      start: Boolean(wantStart),
      isDefault: registry.default === chosenInstance,
    };
  } finally {
    reader?.close();
  }
}

/**
 * True when this machine has never been initialized: no explicit instance env, no registered
 * instance, and no legacy in-repo `state/` (pre-registry single-instance installs).
 */
export function isFirstRun(env = process.env, { legacyStateDir = join(ROOT, 'state') } = {}) {
  if (env.LIGHTSPACE_HOME || env.LIGHTSPACE_STATE || env.LIGHTSPACE_CONFIG || env.LIGHTSPACE_INSTANCE) return false;
  const reg = loadInstancesRegistry();
  if (Object.keys(reg.instances).length) return false;
  return !existsSync(legacyStateDir);
}
