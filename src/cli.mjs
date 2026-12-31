#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanEnv,
  defaultInstanceDir,
  loadConfig,
  loadInstancesRegistry,
  paths,
  privateDir,
  registerInstance,
  ROOT,
} from './runtime.mjs';
import { rpcCall } from './client.mjs';
import { categoryLabel, createNotesStore } from './notes.mjs';
import { createClientUpdateManager } from './client-updates.mjs';
import { appliesToLabel, createDecisionsStore, effectiveAppliesTo, effectiveTags, formatTidyReport, kindLabel, resolveWorkerLang } from './decisions.mjs';
import { computeRoutePriors, createEventLog, formatPriors } from './events.mjs';
import {
  createLocalWeixinStore,
  DEFAULT_WEIXIN_BRIDGE_SRC,
  logoutWeixinAccount,
  renderQrTerminal,
  resolveWeixinStateDir,
  runWeixinQRLogin,
} from './weixin.mjs';
import {
  blockingIssues,
  detectEnvironment,
  enableWeixinInConfig,
  formatDoctorReport,
  isFirstRun,
  runSetupWizard,
} from './setup.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function parseGlobalArgs(argv) {
  let instance = null;
  let home = null;
  const rest = [];
  let seenCmd = false;
  let stopParsingFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!stopParsingFlags) {
      if ((a === '-i' || a === '--instance') && argv[i + 1] !== undefined) {
        instance = argv[++i];
        continue;
      }
      if (a.startsWith('--instance=')) {
        instance = a.slice('--instance='.length);
        continue;
      }
      if ((a === '--home' || a === '--dir') && !seenCmd && argv[i + 1] !== undefined) {
        home = argv[++i];
        continue;
      }
      if (a.startsWith('--home=')) {
        home = a.slice('--home='.length);
        continue;
      }
    }
    if (!seenCmd && !a.startsWith('-')) {
      seenCmd = true;
      if (a === 'send') stopParsingFlags = true;
    }
    rest.push(a);
  }
  return { instance, home, rest };
}

export async function isRunning(socketPath) {
  try {
    return await rpcCall('ping', {}, { socketPath, timeoutMs: 1500 });
  } catch {
    return null;
  }
}

export function verifyBoot({ rootDir = ROOT, timeoutMs = 15000 } = {}) {
  const srcDir = join(rootDir, 'src');
  const files = readdirSync(srcDir).filter(f => f.endsWith('.mjs')).sort();
  for (const f of files) {
    const full = join(srcDir, f);
    const r = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8', timeout: 10000 });
    if (r.status !== 0) {
      throw new Error(`语法预检失败 (${f})：${(r.stderr || r.stdout || '').trim() || `exit ${r.status}`}`);
    }
  }
  const boot = spawnSync(process.execPath, [join(srcDir, 'service.mjs'), '--verify-boot'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: cleanEnv(),
  });
  if (boot.status !== 0) {
    throw new Error(`启动自检失败：${(boot.stderr || boot.stdout || '').trim() || `exit ${boot.status}`}`);
  }
  return { ok: true, checkedFiles: files.length };
}

export async function startService({ waitMs = 30000, env = process.env } = {}) {
  const p = paths(env);
  const existing = await isRunning(p.socket);
  if (existing) return { alreadyRunning: true, ...existing };

  privateDir(p.state);
  privateDir(p.run);
  const logFd = openSync(p.log, 'a', 0o600);
  const child = spawn(
    'flock',
    ['-n', p.lock, process.execPath, join(ROOT, 'src', 'supervisor.mjs')],
    {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: cleanEnv({
        LIGHTSPACE_STATE: p.state,
        LIGHTSPACE_CONFIG: p.config,
        ...(p.instance ? { LIGHTSPACE_INSTANCE: p.instance } : {}),
        ...(p.home ? { LIGHTSPACE_HOME: p.home } : {}),
      }),
    },
  );
  closeSync(logFd);
  child.unref();

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(200);
    const info = await isRunning(p.socket);
    if (info) return { alreadyRunning: false, ...info };
  }
  throw new Error(`Light Space 服务启动超时，请查看日志：${p.log}`);
}

export async function stopService({ timeoutMs = 8000, keepTmux = false, env = process.env } = {}) {
  const p = paths(env);
  const info = await isRunning(p.socket);
  if (!info) return { stopped: false, reason: 'not_running' };
  await rpcCall('shutdown', { keepTmux }, { socketPath: p.socket, timeoutMs: 3000, retries: 0 }).catch(() => {});
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let alive = false;
    try { process.kill(info.pid, 0); alive = true; } catch {}
    if (!alive) return { stopped: true, pid: info.pid };
    await sleep(100);
  }
  try { process.kill(info.pid, 'SIGTERM'); } catch {}
  return { stopped: true, pid: info.pid, forced: true };
}

export async function reloadService({ waitMs = 30000, skipVerify = false, refreshPanel = false, env = process.env } = {}) {
  if (!skipVerify) {
    verifyBoot();
  }
  const p = paths(env);
  const maybeRefreshPanel = async () => {
    if (!refreshPanel) return;
    const cfg = loadConfig(env);
    if (cfg.panel?.enabled !== false) {
      await rpcCall('panel_ensure', { forceRestart: true }, { socketPath: p.socket, timeoutMs: 8000 }).catch(() => {});
    }
  };
  const prev = await isRunning(p.socket);
  if (!prev) {
    const started = await startService({ waitMs, env });
    return { reloaded: false, started: true, ...started };
  }

  if (prev.supervised) {
    await rpcCall('reload', {}, { socketPath: p.socket, timeoutMs: 5000, retries: 0 });
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await sleep(150);
      const next = await isRunning(p.socket);
      if (next && next.pid !== prev.pid) {
        await maybeRefreshPanel();
        return { reloaded: true, hot: true, prevPid: prev.pid, ...next };
      }
    }
    throw new Error(`Light Space 热重启超时，请查看日志：${p.log}`);
  }

  // Upgrade path from legacy unsupervised daemon to supervised kernel without killing tmux.
  await stopService({ keepTmux: true, env });
  const started = await startService({ waitMs, env });
  await maybeRefreshPanel();
  return { reloaded: true, hot: true, upgradedToSupervisor: true, prevPid: prev.pid, ...started };
}

export async function reloadAllInstances({
  waitMs = 30000,
  skipVerify = false,
  refreshPanel = true,
  registryPath,
} = {}) {
  if (!skipVerify) {
    verifyBoot();
  }
  const reg = loadInstancesRegistry(registryPath);
  const names = Object.keys(reg.instances);
  if (!names.length) {
    const res = await reloadService({ waitMs, skipVerify: true, refreshPanel });
    const st = await rpcCall('status', {}, { timeoutMs: 5000 }).catch(() => null);
    return { multi: false, results: [{ instance: res.instance || paths().instance || null, ok: true, ...res, status: st }], skipped: [] };
  }

  const entries = names.map(name => {
    const env = { ...process.env, LIGHTSPACE_INSTANCE: name, LIGHTSPACE_HOME: reg.instances[name] };
    delete env.LIGHTSPACE_STATE;
    delete env.LIGHTSPACE_CONFIG;
    delete env.LIGHTSPACE_SOCKET;
    const p = paths(env);
    return { name, home: reg.instances[name], env, p };
  });

  const probed = await Promise.all(entries.map(async e => ({ ...e, running: await isRunning(e.p.socket) })));
  const targets = probed.filter(e => e.running);
  const skipped = probed.filter(e => !e.running).map(e => e.name);

  if (!targets.length) {
    const res = await reloadService({ waitMs, skipVerify: true, refreshPanel });
    const st = await rpcCall('status', {}, { timeoutMs: 5000 }).catch(() => null);
    return { multi: false, results: [{ instance: res.instance || paths().instance || null, ok: true, ...res, status: st }], skipped };
  }

  const results = await Promise.all(targets.map(async t => {
    try {
      const res = await reloadService({ waitMs, skipVerify: true, refreshPanel, env: t.env });
      const st = await rpcCall('status', {}, { socketPath: t.p.socket, timeoutMs: 5000 }).catch(() => null);
      return { instance: t.name, ok: true, ...res, status: st };
    } catch (err) {
      return { instance: t.name, ok: false, error: err.message };
    }
  }));
  return { multi: true, results, skipped };
}

function attachTmux(sessionName, targetWindow = null) {
  if (targetWindow) {
    spawnSync('tmux', ['select-window', '-t', `${sessionName}:${targetWindow}`], { stdio: 'ignore' });
  }
  const inTmux = !!process.env.TMUX;
  const args = inTmux
    ? ['switch-client', '-t', sessionName]
    : ['attach-session', '-t', sessionName];
  const res = spawnSync('tmux', args, { stdio: 'inherit' });
  process.exitCode = res.status ?? 0;
}

function formatQuotaStatusLabel(status) {
  if (status === 'expiring_surplus') return '临近重置·多用';
  if (status === 'hot') return '偏快·节制';
  if (status === 'warm') return '略快';
  if (status === 'exhausted') return '已耗尽/冷却';
  if (status === 'healthy') return '健康';
  return '空闲';
}

function printQuotaSummary(quota) {
  if (!quota?.pools?.length) return;
  const src = quota.policyPath ? ` (${quota.policyPath})` : '';
  console.log(`模型额度与调度节奏${src}:`);
  for (const p of quota.pools) {
    const winStr = (p.windows || []).map(w => {
      const pct = Math.round(w.usageRatio * 100);
      const prog = Math.round(w.progress * 100);
      return `${w.key}:${w.used}/${w.budget}${p.unitName || 'u'}(用${pct}%/时${prog}%)`;
    }).join('  ');
    const pace = p.pacingScore > 0 ? `+${p.pacingScore}` : `${p.pacingScore}`;
    console.log(`  - ${p.poolId.padEnd(10)} [${String(p.share).padStart(2)}%] ${formatQuotaStatusLabel(p.status).padEnd(8)} (分:${pace.padStart(5)})  ${winStr}`);
  }
}

function printHumanStatus(st) {
  const instTag = st.service.instance ? ` [${st.service.instance}]` : '';
  const lines = [
    `Light Space 轻空间${instTag}  PID=${st.service.pid}  tmux=${st.service.tmuxSession}`,
    `工作目录: ${st.service.workspace}${st.service.home ? `  (实例目录: ${st.service.home})` : ''}`,
    `Panel   : ${st.panel?.enabled ? (st.panel.alive ? '运行中' : '未启动') : '已禁用'}  窗口=${st.panel?.windowName || 'panel'}`,
    `Router  : ${st.router.client} (${st.router.ready ? '就绪' : (st.router.starting || st.router.alive) ? '启动中' : '离线'}${st.router.alive ? (st.router.busy ? ' / 忙碌中' : ' / 空闲') : ''})  窗口=${st.router.windowName}`,
    `微信    : ${st.weixin.connected ? `已连接 (${st.weixin.accountId})` : `未连接${st.weixin.lastError ? `：${st.weixin.lastError}` : ''}`}  待投递队列=${st.inboxPending}`,
    `项目数  : ${st.projects.length}  活跃 Worker: ${st.workers.filter(w => w.busy).length}/${st.workers.length}  笔记数: ${st.notesCount ?? (st.notes?.length || 0)}  定时任务: ${st.schedulesCount ?? (st.schedules?.length || 0)}`,
  ];
  const { context, autoCompact } = st.router;
  if (autoCompact) {
    const usage = context ? `${context.estimated ? '约 ' : ''}${context.tokens} tokens (${context.source})` : '待采样';
    const mode = autoCompact.inProgress ? '压缩维护中' : !autoCompact.enabled ? '已关闭' : !autoCompact.supported ? '客户端不支持' : '已开启';
    const labels = { running: '进行中', succeeded: '成功', failed: '失败', timeout: '超时' };
    const last = autoCompact.last;
    lines.splice(4, 0, `上下文  : ${usage}  阈值=${autoCompact.thresholdTokens} tokens  自动压缩=${mode}  最近=${last ? `${labels[last.result]}${last.completedAfterTimeout ? '（随后完成）' : ''} ${new Date(last.at).toLocaleString()}` : '未执行'}`);
  }
  if (st.tasks.length) {
    lines.push('近期任务:');
    for (const t of st.tasks.slice(-5)) {
      lines.push(`  - [${t.state}] ${t.id} (${t.project}/${t.client}${t.model ? ':' + t.model : ''}): ${t.request.slice(0, 60)}`);
    }
  }
  console.log(lines.join('\n'));
  if (st.quota?.pools?.length) printQuotaSummary(st.quota);
}

async function handleWeixinLogin() {
  const p = paths();
  const cfg = loadConfig();
  const bridgeSrc = cfg.weixin?.bridgeSrc || DEFAULT_WEIXIN_BRIDGE_SRC;
  const stateDir = resolveWeixinStateDir(cfg, p);
  const instLabel = cfg.instanceName || p.instance || 'default';

  console.log(`正在为实例 [${instLabel}] 发起微信扫码登录...`);
  if (stateDir) console.log(`微信凭证目录：${stateDir}`);

  const res = await runWeixinQRLogin({
    bridgeSrc,
    stateDir,
    onStatus: (_status, message) => {
      if (message) console.log(message);
    },
    onQRCode: url => {
      const qr = renderQrTerminal(url, bridgeSrc);
      if (qr) {
        console.log('\n' + qr);
      }
      console.log(`二维码链接：${url}\n`);
    },
  });

  if (!res.connected) {
    throw new Error(res.message || '微信登录未完成');
  }
  if (enableWeixinInConfig(p.config)) {
    console.log(`已在 ${p.config} 中开启微信接入（weixin.enabled = true）。`);
  }

  const running = await isRunning();
  if (running) {
    await rpcCall('reload_config').catch(() => {});
    const wx = await rpcCall('weixin_status', { action: 'reconnect' }).catch(err => ({ connected: false, lastError: err.message }));
    if (wx.connected) {
      console.log(`已自动连接运行中的服务 (${wx.accountId})。现在就去微信「ClawBot」对话里发一句「你好」试试吧。`);
    } else {
      console.log(`登录已保存，但服务暂未连接微信：${wx.lastError || '请检查日志'}`);
    }
  } else {
    const hint = p.instance ? `lightspace -i ${p.instance} up` : 'lightspace up';
    console.log(`微信凭证已保存，运行 \`${hint}\` 即可启动服务并连接微信。`);
  }
}

function parseSetupArgs(rest, parsed) {
  const opts = {
    yes: false,
    instanceName: parsed.instance || null,
    dir: parsed.home || null,
    workspace: null,
    routerClient: null,
    workers: null,
    setDefault: true,
    weixin: null,
    start: null,
    force: false,
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--yes' || a === '-y') { opts.yes = true; continue; }
    if ((a === '--name' || a === '--instance') && rest[i + 1]) { opts.instanceName = rest[++i]; continue; }
    if ((a === '--dir' || a === '--home') && rest[i + 1]) { opts.dir = rest[++i]; continue; }
    if (a === '--workspace' && rest[i + 1]) { opts.workspace = rest[++i]; continue; }
    if (a === '--router' && rest[i + 1]) { opts.routerClient = rest[++i]; continue; }
    if (a === '--workers' && rest[i + 1]) { opts.workers = rest[++i].split(',').map(x => x.trim()).filter(Boolean); continue; }
    if (a === '--no-default') { opts.setDefault = false; continue; }
    if (a === '--weixin') { opts.weixin = true; continue; }
    if (a === '--no-weixin') { opts.weixin = false; continue; }
    if (a === '--start') { opts.start = true; continue; }
    if (a === '--no-start') { opts.start = false; continue; }
    if (a === '--force') { opts.force = true; continue; }
  }
  return opts;
}

async function runSetupCommand(rest, parsed, { attachAfterStart = true } = {}) {
  const opts = parseSetupArgs(rest, parsed);
  const res = await runSetupWizard(opts);
  if (!res.start) return res;
  // Point this process at the new instance, then start (and attach when interactive).
  process.env.LIGHTSPACE_INSTANCE = res.instance;
  process.env.LIGHTSPACE_HOME = res.dir;
  delete process.env.LIGHTSPACE_STATE;
  delete process.env.LIGHTSPACE_CONFIG;
  delete process.env.LIGHTSPACE_SOCKET;
  console.log('正在启动 Light Space（首次启动主 Agent 可能需要几十秒）...');
  await startService();
  const st = await rpcCall('status');
  printHumanStatus(st);
  if (attachAfterStart && process.stdin.isTTY && process.stdout.isTTY) {
    const targetWin = st.panel?.enabled ? st.panel.windowName : st.router?.windowName;
    attachTmux(st.service.tmuxSession, targetWin);
  }
  return res;
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseGlobalArgs(argv);
  if (parsed.instance) {
    process.env.LIGHTSPACE_INSTANCE = parsed.instance;
    if (!parsed.home) delete process.env.LIGHTSPACE_HOME;
    delete process.env.LIGHTSPACE_STATE;
    delete process.env.LIGHTSPACE_CONFIG;
    delete process.env.LIGHTSPACE_SOCKET;
  }
  if (parsed.home) {
    process.env.LIGHTSPACE_HOME = resolve(parsed.home);
    delete process.env.LIGHTSPACE_STATE;
    delete process.env.LIGHTSPACE_CONFIG;
    delete process.env.LIGHTSPACE_SOCKET;
  }

  const [cmd = 'tui', ...rest] = parsed.rest;

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log([
      'Light Space 轻空间 —— 一个入口（主 Agent + 微信 ClawBot）驱动你已有的 AI CLI 完成大部分工作',
      '',
      '快速开始：',
      '  lightspace setup           一步初始化：检查环境 → 选主 Agent → 扫码绑微信 → 启动（等同 lightspace init）',
      '  lightspace                 启动并进入工作台（首次运行会自动进入 setup）',
      '  lightspace doctor [--json] 环境体检：Node / tmux / 已装 CLI 与登录状态 / 微信，给出可执行的修复命令',
      '',
      '日常使用：',
      '  lightspace send <文本>     给主 Agent 发消息（与微信消息同一入口；/note <内容> 仅做笔记）',
      '  lightspace attach          进入 tmux 工作台（panel 面板 / router 主 Agent / w-<项目> Worker）',
      '  lightspace status [--json] 查看服务、主 Agent、微信、项目与任务状态',
      '  lightspace weixin bind     扫码绑定微信 ClawBot（也可用 lightspace login）',
      '  lightspace weixin [sub]    微信管理：status / bind / logout / connect / disconnect',
      '  lightspace projects        查看已注册项目（也可直接让主 Agent 帮你注册）',
      '  lightspace logs            查看服务日志末尾',
      '',
      '服务管理：',
      '  lightspace up [--attach]   后台启动常驻服务        lightspace down     停止服务并释放微信锁',
      '  lightspace reload          安全热重启控制面（保留 tmux 会话、Router 上下文与运行中的 Worker）',
      '  lightspace restart [--cold] 重启服务（默认热重启；--cold 重建 tmux 会话）',
      '  lightspace reload-config   热加载 lightspace.json',
      '  lightspace panel           确保面板运行并切入 panel 窗口',
      '',
      '进阶：',
      '  lightspace instances       查看本机所有实例          lightspace init <名称> [--dir --workspace --tmux --default] 快速创建额外实例',
      '  lightspace quota [sub]     模型额度节奏（quota / set / reset / test）',
      '  lightspace schedules [sub] 定时任务（list / add-decisions-tidy / run / enable / disable / delete <id>）',
      '  lightspace clients [sub]   CLI 客户端更新管理（status / update <client>）',
      '  lightspace notes [sub]     轻量笔记（add / edit / delete / archive / unarchive）',
      '  lightspace decisions [sub] 已拍板决定（list / add / update / delete / restore / tidy / log / preview）',
      '  lightspace why [任务ID]    溯源一次派发为何选这个模型；不带参数看已学到的路由先验',
      '',
      '全局选项：',
      '  -i, --instance <名称>      指定实例（默认使用注册表中的 default 实例）',
      '  --home <目录>              直接指定实例目录（包含 lightspace.json 与 state/）',
      '',
      '文档：docs/getting-started.md · docs/architecture.md · docs/extending.md',
    ].join('\n'));
    return;
  }

  if (cmd === 'doctor') {
    const report = detectEnvironment();
    if (rest.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else console.log(formatDoctorReport(report));
    if (blockingIssues(report).length) process.exitCode = 1;
    return;
  }

  const wantsWizard = cmd === 'setup'
    || (cmd === 'init' && (!rest[0] || rest[0].startsWith('-')) && !rest.includes('--dir') && !rest.includes('--home'));
  if (wantsWizard) {
    await runSetupCommand(rest, parsed);
    return;
  }

  // First run: no instance registered anywhere → guide through setup instead of silently
  // starting an unconfigured default instance.
  if ((cmd === 'tui' || cmd === 'attach' || cmd === 'up' || cmd === 'start') && isFirstRun()) {
    if (!process.stdin.isTTY) {
      throw new Error('尚未初始化 Light Space：请先运行 `lightspace setup`（非交互环境可用 `lightspace setup --yes`）');
    }
    console.log('首次使用 Light Space，先花 1 分钟完成初始化：');
    await runSetupCommand([], parsed, { attachAfterStart: cmd !== 'up' && cmd !== 'start' });
    return;
  }

  if (cmd === 'instances') {
    const reg = loadInstancesRegistry();
    const names = Object.keys(reg.instances);
    const items = await Promise.all(names.map(async name => {
      const dir = reg.instances[name];
      const env = { ...process.env, LIGHTSPACE_INSTANCE: name, LIGHTSPACE_HOME: dir };
      delete env.LIGHTSPACE_STATE;
      delete env.LIGHTSPACE_CONFIG;
      const p = paths(env);
      const cfg = loadConfig(env);
      let status = null;
      try {
        status = await rpcCall('status', {}, { socketPath: p.socket, timeoutMs: 800 });
      } catch {}
      return {
        name,
        isDefault: reg.default === name,
        home: dir,
        workspace: status?.service?.workspace || cfg.workspace,
        tmuxSession: status?.service?.tmuxSession || cfg.tmuxSession,
        running: !!status,
        pid: status?.service?.pid || null,
        weixinConnected: !!status?.weixin?.connected,
        weixinAccountId: status?.weixin?.accountId || null,
        weixinError: status?.weixin?.lastError || null,
        projectsCount: status?.projects?.length ?? (cfg.projects?.length || 0),
      };
    }));

    if (rest.includes('--json')) {
      console.log(JSON.stringify({ default: reg.default, instances: items }, null, 2));
      return;
    }
    if (!items.length) {
      console.log('尚未注册多实例（使用 `lightspace init <name> --dir <目录>` 创建实例）');
      return;
    }
    console.log('Light Space 实例列表:');
    for (const it of items) {
      const def = it.isDefault ? ' (默认)' : '';
      const runStr = it.running ? `运行中 PID=${it.pid}` : '未运行';
      const wxStr = it.running
        ? (it.weixinConnected ? `微信:${it.weixinAccountId}` : `微信:未连接`)
        : '微信:-';
      console.log(`  - ${it.name}${def}  [${runStr}]  tmux=${it.tmuxSession}  ${wxStr}`);
      console.log(`    目录=${it.home}  工作目录=${it.workspace}  项目=${it.projectsCount}`);
    }
    return;
  }

  if (cmd === 'init') {
    const name = rest[0];
    if (!name || name.startsWith('-')) {
      throw new Error('用法：lightspace init <实例名> [--dir <实例目录>] [--workspace <工作目录>] [--tmux <会话名>] [--default]（交互式初始化请用 lightspace setup）');
    }
    let dir = null;
    let workspace = null;
    let tmuxSession = null;
    let setDefault = false;
    let force = false;
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if ((a === '--dir' || a === '--home') && rest[i + 1]) { dir = rest[++i]; continue; }
      if (a === '--workspace' && rest[i + 1]) { workspace = rest[++i]; continue; }
      if (a === '--tmux' && rest[i + 1]) { tmuxSession = rest[++i]; continue; }
      if (a === '--default') { setDefault = true; continue; }
      if (a === '--force') { force = true; continue; }
    }
    const instDir = resolve(dir || defaultInstanceDir(name));
    const wsDir = resolve(workspace || instDir);
    const session = tmuxSession || `lightspace-${name}`;
    mkdirSync(instDir, { recursive: true });
    privateDir(join(instDir, 'state'));
    const cfgPath = join(instDir, 'lightspace.json');
    if (!existsSync(cfgPath) || force) {
      const template = {
        instanceName: name,
        workspace: wsDir,
        tmuxSession: session,
        maxWorkers: 3,
        workerIdleTimeoutMs: 3600000,
        proxy: process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '',
        router: { client: 'agy', windowName: 'router', model: null, extraArgs: [] },
        panel: { enabled: true, windowName: 'panel', refreshMs: 1000 },
        weixin: {
          enabled: false,
          bridgeSrc: DEFAULT_WEIXIN_BRIDGE_SRC,
          stateDir: join(instDir, 'state', 'weixin'),
        },
        plugins: { enabled: [], dir: [] },
        workerDefaults: { client: 'auto', model: null },
        projects: [],
      };
      writeFileSync(cfgPath, JSON.stringify(template, null, 2) + '\n');
    }
    registerInstance(name, instDir, { setDefault });
    console.log(`已初始化并注册实例 [${name}]：`);
    console.log(`  实例目录 : ${instDir}`);
    console.log(`  配置文件 : ${cfgPath}`);
    console.log(`  工作目录 : ${wsDir}`);
    console.log(`  tmux会话 : ${session}`);
    console.log(`\n下一步：运行 \`lightspace -i ${name}\` 启动并进入工作台；接入微信运行 \`lightspace -i ${name} weixin bind\`。`);
    return;
  }

  if (cmd === 'login') {
    await handleWeixinLogin();
    return;
  }

  if (cmd === 'weixin') {
    const sub = rest[0] || 'status';
    if (sub === 'login' || sub === 'bind') {
      await handleWeixinLogin();
      return;
    }
    if (sub === 'logout') {
      const running = await isRunning();
      if (running) {
        await rpcCall('weixin_status', { action: 'disconnect' }).catch(() => {});
      }
      const cfg = loadConfig();
      const res = await logoutWeixinAccount({
        bridgeSrc: cfg.weixin?.bridgeSrc || DEFAULT_WEIXIN_BRIDGE_SRC,
        stateDir: resolveWeixinStateDir(cfg, paths()),
        accountId: rest[1] || null,
      });
      console.log(res.removed.length ? `已退出微信账号：${res.removed.join(', ')}` : '当前实例没有已登录的微信账号');
      return;
    }
    if (sub === 'connect' || sub === 'disconnect' || sub === 'reconnect') {
      await startService();
      const res = await rpcCall('weixin_status', { action: sub });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const running = await isRunning();
    if (running) {
      const res = await rpcCall('weixin_status');
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const cfg = loadConfig();
    const stateDir = resolveWeixinStateDir(cfg, paths());
    const accounts = stateDir ? createLocalWeixinStore(stateDir).getLoggedInAccounts() : [];
    console.log(JSON.stringify({
      running: false,
      stateDir,
      loggedInAccounts: accounts.length,
      accountIds: accounts.map(a => a.accountId),
    }, null, 2));
    return;
  }

  if (cmd === 'up' || cmd === 'start') {
    const res = await startService();
    const st = await rpcCall('status');
    printHumanStatus(st);
    if (rest.includes('--attach') || rest.includes('-a')) {
      const targetWin = st.panel?.enabled ? st.panel.windowName : st.router?.windowName;
      attachTmux(st.service.tmuxSession, targetWin);
    } else if (!res.alreadyRunning) {
      const hint = st.service.instance ? `lightspace -i ${st.service.instance} attach` : 'lightspace attach';
      console.log(`\n提示：随时运行 \`${hint}\` 进入 tmux 查看或接管 TUI。`);
    }
    return;
  }

  if (cmd === 'down' || cmd === 'stop') {
    const res = await stopService();
    const p = paths();
    const tag = p.instance ? ` [${p.instance}]` : '';
    console.log(res.stopped ? `Light Space${tag} 已停止 (PID=${res.pid})` : `Light Space${tag} 当前未运行`);
    return;
  }

  if (cmd === 'reload') {
    const skipVerify = rest.includes('--skip-verify');
    const explicitSingle = Boolean(parsed.instance || parsed.home || rest.includes('--current'));
    if (explicitSingle) {
      const res = await reloadService({ skipVerify, refreshPanel: true });
      const st = await rpcCall('status');
      const tag = st.service.instance ? ` [${st.service.instance}]` : '';
      if (res.reloaded) {
        console.log(`Light Space${tag} 已完成安全热重启（PID ${res.prevPid} -> ${res.pid}，保留 tmux 执行面）`);
      }
      printHumanStatus(st);
      return;
    }

    const { results, skipped } = await reloadAllInstances({ skipVerify, refreshPanel: true });
    const failures = [];
    for (const r of results) {
      const tag = r.instance ? ` [${r.instance}]` : '';
      if (!r.ok) {
        failures.push(`${r.instance || 'default'}: ${r.error}`);
        console.error(`Light Space${tag} 热重启失败：${r.error}`);
        continue;
      }
      if (r.reloaded) {
        console.log(`Light Space${tag} 已完成安全热重启（PID ${r.prevPid} -> ${r.pid}，保留 tmux 执行面）`);
      } else if (r.started) {
        console.log(`Light Space${tag} 已启动（PID ${r.pid}）`);
      }
      if (r.status) printHumanStatus(r.status);
    }
    if (skipped.length) {
      console.log(`跳过未运行实例：${skipped.join(', ')}`);
    }
    if (failures.length) {
      throw new Error(`部分实例热重启失败：${failures.join('；')}`);
    }
    return;
  }

  if (cmd === 'reload-config') {
    const res = await rpcCall('reload_config');
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'restart') {
    const cold = rest.includes('--cold');
    const skipVerify = rest.includes('--skip-verify');
    if (cold) {
      if (!skipVerify) verifyBoot();
      await stopService();
      await startService();
    } else {
      const res = await reloadService({ skipVerify });
      if (res.reloaded) {
        const p = paths();
        const tag = p.instance ? ` [${p.instance}]` : '';
        console.log(`Light Space${tag} 已完成安全热重启（PID ${res.prevPid} -> ${res.pid}，保留 tmux 执行面）`);
      }
    }
    const st = await rpcCall('status');
    printHumanStatus(st);
    return;
  }

  if (cmd === 'tui' || cmd === 'attach' || cmd === 'panel') {
    await startService();
    const cfg = loadConfig();
    if (cfg.panel?.enabled !== false) {
      await rpcCall('panel_ensure').catch(() => {});
    }
    const targetWin = cfg.panel?.enabled !== false
      ? (cfg.panel?.windowName || 'panel')
      : (cfg.router?.windowName || 'router');
    attachTmux(cfg.tmuxSession, targetWin);
    return;
  }

  if (cmd === 'status') {
    const running = await isRunning();
    const p = paths();
    const tag = p.instance ? ` [${p.instance}]` : '';
    const hint = p.instance ? `lightspace -i ${p.instance} up` : 'lightspace up';
    if (!running) {
      if (rest.includes('--json')) console.log(JSON.stringify({ running: false, instance: p.instance || null }, null, 2));
      else console.log(`Light Space${tag} 当前未运行（执行 \`${hint}\` 启动）`);
      return;
    }
    const st = await rpcCall('status');
    if (rest.includes('--json')) console.log(JSON.stringify(st, null, 2));
    else printHumanStatus(st);
    return;
  }

  if (cmd === 'send') {
    const text = rest.join(' ').trim();
    if (!text) throw new Error('用法：lightspace send <消息内容>');
    await startService();
    const res = await rpcCall('send', { text, source: 'cli' });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'quota') {
    const sub = rest[0];
    await startService();
    if (sub === 'set') {
      const [, pool, win, usedStr] = rest;
      if (!pool || !win || usedStr === undefined) {
        throw new Error('用法：lightspace quota set <pool> <window> <used>');
      }
      const res = await rpcCall('quota_set', { pool, window: win, used: Number(usedStr) });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === 'reset') {
      const res = await rpcCall('quota_reset', { pool: rest[1] || 'all' });
      printQuotaSummary(res);
      return;
    }
    if (sub === 'test') {
      const text = rest.slice(1).join(' ').trim();
      if (!text) throw new Error('用法：lightspace quota test <任务描述>');
      const res = await rpcCall('model_recommend', { text });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const q = await rpcCall('quota_status');
    if (rest.includes('--json')) console.log(JSON.stringify(q, null, 2));
    else printQuotaSummary(q);
    return;
  }

  if (cmd === 'notes') {
    const sub = rest[0] || 'list';
    const running = await isRunning();
    const parseFlags = args => {
      const opts = {};
      const pos = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--json') { opts.json = true; continue; }
        if (a === '--archived') { opts.status = 'archived'; continue; }
        if (a === '--all') { opts.status = 'all'; continue; }
        if ((a === '--title' || a === '-t') && args[i + 1] !== undefined) { opts.title = args[++i]; continue; }
        if ((a === '--category' || a === '-c') && args[i + 1] !== undefined) { opts.category = args[++i]; continue; }
        if (a === '--tags' && args[i + 1] !== undefined) { opts.tags = args[++i]; continue; }
        if ((a === '--content' || a === '-m') && args[i + 1] !== undefined) { opts.content = args[++i]; continue; }
        if ((a === '--query' || a === '-q') && args[i + 1] !== undefined) { opts.query = args[++i]; continue; }
        pos.push(a);
      }
      return { opts, pos };
    };

    if (sub === 'add') {
      const { opts, pos } = parseFlags(rest.slice(1));
      const content = opts.content ?? pos.join(' ').trim();
      if (!content && !opts.title) throw new Error('用法：lightspace notes add <内容> [--title <标题>] [--category memo|idea|todo|thought] [--tags a,b]');
      const payload = { title: opts.title, content, category: opts.category, tags: opts.tags, source: 'cli' };
      const res = running
        ? await rpcCall('notes_add', payload)
        : { note: createNotesStore().add(payload) };
      console.log(JSON.stringify(res.note, null, 2));
      return;
    }

    if (sub === 'edit' || sub === 'update') {
      const id = rest[1];
      if (!id) throw new Error('用法：lightspace notes edit <id> [--title <标题>] [--content <内容>] [--category <分类>] [--tags a,b]');
      const { opts, pos } = parseFlags(rest.slice(2));
      const patch = {};
      if (opts.title !== undefined) patch.title = opts.title;
      if (opts.content !== undefined) patch.content = opts.content;
      else if (pos.length) patch.content = pos.join(' ').trim();
      if (opts.category !== undefined) patch.category = opts.category;
      if (opts.tags !== undefined) patch.tags = opts.tags;
      const res = running
        ? await rpcCall('notes_update', { id, ...patch })
        : { note: createNotesStore().update(id, patch) };
      console.log(JSON.stringify(res.note, null, 2));
      return;
    }

    if (sub === 'delete' || sub === 'rm') {
      const id = rest[1];
      if (!id) throw new Error('用法：lightspace notes delete <id>');
      const res = running
        ? await rpcCall('notes_delete', { id })
        : { deleted: true, id: createNotesStore().remove(id).id };
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (sub === 'archive' || sub === 'unarchive') {
      const id = rest[1];
      if (!id) throw new Error(`用法：lightspace notes ${sub} <id>`);
      const store = running ? null : createNotesStore();
      const cur = running ? await rpcCall('notes_get', { id }) : store.get(id);
      if (!cur) throw new Error(`未找到笔记：${id}`);
      const status = sub === 'archive' ? 'archived' : (cur.updates?.length ? 'done' : 'open');
      const res = running
        ? await rpcCall('notes_update', { id, status })
        : { note: store.update(id, { status }) };
      console.log(`${sub === 'archive' ? '已归档' : '已取消归档'} ${res.note.id} (${res.note.status})`);
      return;
    }

    const { opts } = parseFlags(sub === 'list' ? rest.slice(1) : rest);
    const listQuery = { category: opts.category, query: opts.query, status: opts.status, limit: 100 };
    const res = running
      ? await rpcCall('notes_list', listQuery)
      : { notes: createNotesStore().list(listQuery) };
    if (opts.json) {
      console.log(JSON.stringify(res.notes, null, 2));
      return;
    }
    if (!res.notes.length) {
      console.log('暂无笔记（可用 `lightspace notes add <内容>` 或微信发送 `/note <内容>` 记录）');
      return;
    }
    for (const n of res.notes) {
      const tags = n.tags?.length ? ` (${n.tags.map(t => `#${t}`).join(' ')})` : '';
      const archived = n.status === 'archived' ? ' [已归档]' : '';
      console.log(`- [${n.id}] [${categoryLabel(n.category)}]${archived} ${n.title}${tags}`);
    }
    return;
  }

  if (cmd === 'decisions') {
    const knownSubs = new Set(['list', 'add', 'update', 'edit', 'delete', 'rm', 'restore', 'tidy', 'log', 'preview']);
    const hasSub = rest[0] && knownSubs.has(rest[0]);
    const sub = hasSub ? rest[0] : 'list';
    const argStart = hasSub ? 1 : 0;
    const running = await isRunning();
    const store = running ? null : createDecisionsStore();
    const opts = { pos: [] };
    for (let i = argStart; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--quote' && rest[i + 1] !== undefined) opts.quote = rest[++i];
      else if (a === '--scope' && rest[i + 1] !== undefined) opts.scope = rest[++i];
      else if (a === '--replace' && rest[i + 1] !== undefined) opts.supersedes = rest[++i].split(',');
      else if (a === '--rule' && rest[i + 1] !== undefined) opts.rule = rest[++i];
      else if (a === '--summary' && rest[i + 1] !== undefined) opts.summary = rest[++i];
      else if (a === '--summary-en' && rest[i + 1] !== undefined) opts.summaryEn = rest[++i];
      else if ((a === '--applies-to' || a === '--target') && rest[i + 1] !== undefined) opts.appliesTo = rest[++i];
      else if (a === '--tags' && rest[i + 1] !== undefined) opts.tags = rest[++i].split(',').map(s => s.trim()).filter(Boolean);
      else if (a === '--project' && rest[i + 1] !== undefined) opts.project = rest[++i];
      else if (a === '--text' && rest[i + 1] !== undefined) opts.text = rest[++i];
      else if (a === '--type' && rest[i + 1] !== undefined) opts.taskType = rest[++i];
      else if (a === '--client' && rest[i + 1] !== undefined) opts.client = rest[++i];
      else if (a === '--limit' && rest[i + 1] !== undefined) opts.limit = Number(rest[++i]);
      else if (a === '--stale-days' && rest[i + 1] !== undefined) opts.staleTempDays = Number(rest[++i]);
      else if (a === '--dont') opts.kind = 'dont';
      else if (a === '--do') opts.kind = 'do';
      else if (a === '--pin') opts.pinned = true;
      else if (a === '--unpin') opts.pinned = false;
      else if (a === '--dry-run') opts.dryRun = true;
      else if (a === '--notify-router') opts.notifyRouter = true;
      else if (a === '--retired') opts.includeRetired = true;
      else if (a === '--json') opts.json = true;
      else opts.pos.push(a);
    }
    if (sub === 'add') {
      const rule = (opts.rule ?? opts.pos.join(' ')).trim();
      if (!rule) throw new Error('用法：lightspace decisions add <规则> [--quote 原话] [--dont] [--scope 项目ID] [--applies-to router|worker|both] [--tags a,b] [--summary 短文案] [--summary-en 英文文案] [--pin] [--replace D001,D002]');
      const payload = {
        rule,
        quote: opts.quote,
        kind: opts.kind,
        scope: opts.scope,
        supersedes: opts.supersedes,
        appliesTo: opts.appliesTo,
        tags: opts.tags,
        summary: opts.summary,
        summaryEn: opts.summaryEn,
        pinned: opts.pinned,
        source: 'cli',
      };
      const res = running ? await rpcCall('decisions_add', payload) : store.add(payload);
      console.log(JSON.stringify(res.decision, null, 2));
      return;
    }
    if (sub === 'update' || sub === 'edit') {
      const id = opts.pos[0];
      if (!id) throw new Error('用法：lightspace decisions update <id> [--rule 规则] [--summary 短文案] [--summary-en 英文文案] [--applies-to router|worker|both] [--tags a,b] [--scope 项目ID] [--pin|--unpin]');
      const payload = {
        id,
        ...(opts.rule !== undefined ? { rule: opts.rule } : {}),
        ...(opts.quote !== undefined ? { quote: opts.quote } : {}),
        ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
        ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
        ...(opts.appliesTo !== undefined ? { appliesTo: opts.appliesTo } : {}),
        ...(opts.tags !== undefined ? { tags: opts.tags } : {}),
        ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
        ...(opts.summaryEn !== undefined ? { summaryEn: opts.summaryEn } : {}),
        ...(opts.pinned !== undefined ? { pinned: opts.pinned } : {}),
      };
      const res = running ? await rpcCall('decisions_update', payload) : store.update(id, payload);
      console.log(JSON.stringify(res.decision, null, 2));
      return;
    }
    if (sub === 'delete' || sub === 'rm') {
      const id = opts.pos[0];
      if (!id) throw new Error('用法：lightspace decisions delete <id>');
      const res = running ? await rpcCall('decisions_delete', { id }) : { deleted: true, id: store.remove(id).id };
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === 'restore') {
      const id = opts.pos[0];
      if (!id) throw new Error('用法：lightspace decisions restore <id>');
      const res = running ? await rpcCall('decisions_restore', { id }) : { restored: true, decision: store.restore(id) };
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === 'tidy') {
      const payload = {
        dryRun: Boolean(opts.dryRun),
        notifyRouter: Boolean(opts.notifyRouter),
        ...(opts.staleTempDays ? { staleTempDays: opts.staleTempDays } : {}),
        trigger: 'cli',
      };
      const res = running
        ? await rpcCall('decisions_tidy', payload)
        : (() => {
            const report = store.tidy(payload);
            return { ok: true, report, formatted: formatTidyReport(report) };
          })();
      if (opts.json) {
        console.log(JSON.stringify(res.report || res, null, 2));
        return;
      }
      console.log(res.formatted || formatTidyReport(res.report));
      if (res.notifiedRouter) console.log('\n已将待复核建议投递至 Router。');
      return;
    }
    if (sub === 'log') {
      const limit = opts.limit || 10;
      const logs = running ? (await rpcCall('decisions_tidy_log', { limit })).logs : store.getTidyLog(limit);
      if (opts.json) {
        console.log(JSON.stringify(logs, null, 2));
        return;
      }
      if (!logs.length) {
        console.log('暂无整理日志（可运行 `lightspace decisions tidy --dry-run` 预览整理）');
        return;
      }
      for (const entry of logs) {
        const ts = new Date(entry.at).toLocaleString('zh-CN', { hour12: false });
        console.log(`- [${ts}] trigger=${entry.trigger}  活跃=${entry.beforeCount}→${entry.afterCount}  变更=${entry.changesCount}  待复核=${entry.findingsCount}`);
      }
      return;
    }
    if (sub === 'preview') {
      const text = (opts.text ?? opts.pos.join(' ')).trim();
      const project = opts.project || opts.scope || null;
      const payload = {
        project,
        text,
        ...(opts.taskType ? { taskType: opts.taskType } : {}),
        ...(opts.client ? { client: opts.client } : {}),
      };
      const res = running
        ? await rpcCall('decisions_preview', payload)
        : store.selectForTask(payload, { lang: resolveWorkerLang(payload.client, loadConfig().workerLanguage) });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const missingNote = res.missingSummaryEn?.length ? `  缺summaryEn=${res.missingSummaryEn.join(',')}` : '';
      console.log(`项目=${project || '(global)'}  语言=${res.lang || '-'}  匹配=${res.matchedCount}  选中=${res.ids.length}${res.ids.length ? ` (${res.ids.join(', ')})` : ''}${missingNote}`);
      console.log(res.text || '（无相关决定，本次任务不会附带补充提示）');
      return;
    }

    const res = running
      ? await rpcCall('decisions_list', { scope: opts.scope, kind: opts.kind, appliesTo: opts.appliesTo, includeRetired: opts.includeRetired })
      : { decisions: store.list({ scope: opts.scope, kind: opts.kind, appliesTo: opts.appliesTo }), ...(opts.includeRetired ? { retired: store.listRetired(30) } : {}) };
    const list = res.decisions || [];
    if (opts.json) {
      console.log(JSON.stringify(opts.includeRetired ? res : list, null, 2));
      return;
    }
    if (!list.length) {
      console.log('暂无「已拍板决定」（用户明确拍板时 Router 会自动记录，也可用 `lightspace decisions add <规则>`）');
      return;
    }
    for (const d of list) {
      const date = new Date(d.createdAt).toISOString().slice(0, 10);
      const side = appliesToLabel(effectiveAppliesTo(d));
      const tags = effectiveTags(d);
      const tagStr = tags.length ? ` {${tags.slice(0, 4).join(',')}}` : '';
      const pinStr = d.pinned ? ' [固定]' : '';
      const quote = d.quote ? `  「${d.quote}」` : '';
      console.log(`- [${d.id}] [${kindLabel(d.kind)}] [${d.scope === 'global' ? '全局' : d.scope}] [${side}]${pinStr} ${d.rule}${tagStr}  (${date})${quote}`);
    }
    if (opts.includeRetired && res.retired?.length) {
      console.log('\n已归档决定（可用 `lightspace decisions restore <id>` 还原）：');
      for (const d of res.retired) {
        const why = d.retiredReason ? `${d.retiredReason}${d.retiredBy ? `→${d.retiredBy}` : ''}` : 'retired';
        console.log(`- [${d.id}] [${d.scope === 'global' ? '全局' : d.scope}] (${why}) ${d.rule}`);
      }
    }
    return;
  }

  if (cmd === 'why') {
    const taskId = rest[0];
    const running = await isRunning();
    if (!taskId) {
      const priors = running
        ? (await rpcCall('route_priors', {})).priors
        : computeRoutePriors(createEventLog().all(), { now: Date.now() });
      console.log('已学到的路由先验（近 30 天自动选型任务；不良=失败/取消/被换模型重派）：');
      console.log(formatPriors(priors));
      return;
    }
    let data;
    if (running) data = await rpcCall('task_why', { taskId });
    else {
      const events = createEventLog().forTask(taskId);
      if (!events.length) throw new Error(`未找到任务：${taskId}`);
      data = { task: null, events };
    }
    const t = data.task;
    if (t) {
      console.log(`${t.id} · ${t.project} · ${t.taskType || '-'}/${t.complexity || '-'} · ${t.profileId || `${t.client}/${t.model || 'default'}`} · ${t.state}`);
      console.log(`请求：${String(t.request || '').slice(0, 120)}`);
      const decNote = t.decisionsInjected
        ? `（已附已拍板决定${t.injectedDecisionIds?.length ? `: ${t.injectedDecisionIds.join(',')}` : ''}）`
        : '';
      console.log(`选型理由：${t.routeReason || '-'}${decNote}`);
      if (t.candidates?.length) {
        console.log('候选：' + t.candidates.map(c => `${c.id}=${c.score}${c.learned ? `(learned${c.learned > 0 ? '+' : ''}${c.learned})` : ''}`).join('  '));
      }
    }
    for (const e of data.events) {
      const ts = new Date(e.ts).toLocaleString('zh-CN', { hour12: false });
      const extra = e.type === 'task.corrected'
        ? (e.correctedTaskId === taskId ? `被 ${e.taskId} 纠正：${e.from} → ${e.to}` : `纠正了 ${e.correctedTaskId}：${e.from} → ${e.to}`)
        : e.type === 'task.finished' ? `${e.state}${e.durationMs ? ` · ${Math.round(e.durationMs / 1000)}s` : ''} · ${e.source || ''}`
        : e.type === 'task.created' ? `${e.profileId}${e.explicit ? '（显式指定）' : ''}` : '';
      console.log(`  ${ts}  ${e.type}  ${extra}`);
    }
    return;
  }

  if (cmd === 'schedules' || cmd === 'schedule' || cmd === 'cron') {
    const sub = rest[0] || 'list';
    const running = await isRunning();
    if (!running) {
      throw new Error('Light Space 服务未运行，请先执行 `lightspace up`');
    }
    if (sub === 'add-decisions-tidy') {
      let name = '每日整理已拍板决定';
      let cron = '30 3 * * *';
      let timezone = 'Asia/Shanghai';
      let dryRun = false;
      let notifyRouter = true;
      let staleTempDays = 14;
      for (let i = 1; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--name' && rest[i + 1] !== undefined) name = rest[++i];
        else if (a === '--cron' && rest[i + 1] !== undefined) cron = rest[++i];
        else if (a === '--timezone' && rest[i + 1] !== undefined) timezone = rest[++i];
        else if (a === '--stale-days' && rest[i + 1] !== undefined) staleTempDays = Number(rest[++i]);
        else if (a === '--dry-run') dryRun = true;
        else if (a === '--no-router') notifyRouter = false;
      }
      const res = await rpcCall('schedules_add', {
        name,
        cron,
        timezone,
        enabled: true,
        action: { type: 'decisions_tidy', dryRun, notifyRouter, staleTempDays },
      });
      console.log(JSON.stringify(res.schedule, null, 2));
      return;
    }
    if (sub === 'run') {
      const id = rest[1];
      if (!id) throw new Error('用法：lightspace schedules run <id>');
      const res = await rpcCall('schedules_run', { id, trigger: 'cli' }, { timeoutMs: 180_000 });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (sub === 'enable' || sub === 'disable') {
      const id = rest[1];
      if (!id) throw new Error(`用法：lightspace schedules ${sub} <id>`);
      const res = await rpcCall('schedules_toggle', { id, enabled: sub === 'enable' });
      console.log(JSON.stringify(res.schedule, null, 2));
      return;
    }
    if (sub === 'delete' || sub === 'rm') {
      const id = rest[1];
      if (!id) throw new Error('用法：lightspace schedules delete <id>');
      const res = await rpcCall('schedules_delete', { id });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const { schedules } = await rpcCall('schedules_list', {});
    if (rest.includes('--json')) {
      console.log(JSON.stringify(schedules, null, 2));
      return;
    }
    if (!schedules.length) {
      console.log('暂无定时任务');
      return;
    }
    for (const s of schedules) {
      const flag = s.enabled ? '启用' : '暂停';
      const spec = s.kind === 'once' ? `[单次] ${new Date(s.runAt).toLocaleString('zh-CN', { timeZone: s.timezone, hour12: false })}${s.autoDelete ? ' 执行后删除' : ''}` : s.cron;
      const nextStr = s.nextRunAt ? new Date(s.nextRunAt).toLocaleString('zh-CN', { timeZone: s.timezone, hour12: false }) : '—';
      const lastStr = s.lastStatus ? `${s.lastStatus}${s.lastError ? `: ${s.lastError}` : ''}` : '未执行';
      console.log(`- [${s.id}] [${flag}] ${s.name}  (${spec} ${s.timezone})  type=${s.action?.type}  下次=${nextStr}  上次=${lastStr}`);
    }
    return;
  }

  if (cmd === 'clients') {
    const sub = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'status';
    const asJson = rest.includes('--json');
    const running = await isRunning();
    if (sub === 'update') {
      const client = rest[1];
      if (!client || client.startsWith('-')) {
        throw new Error('用法：lightspace clients update <client> [--json]');
      }
      const res = running
        ? await rpcCall('client_update_run', { client })
        : await createClientUpdateManager({
            getConfig: () => loadConfig(),
            log: msg => { if (!asJson) console.log(msg); },
          }).runUpdate(client, { trigger: 'manual' });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else if (res.ok) {
        const dedup = res.deduplicated ? '（复用进行中的更新）' : '';
        console.log(`客户端 ${client} 更新成功${dedup}（${((res.durationMs || 0) / 1000).toFixed(1)}s）`);
        if (res.output) console.log(res.output);
      } else {
        console.error(`客户端 ${client} 更新失败：${res.error || `exit ${res.exitCode}`}`);
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (sub !== 'status') {
      throw new Error(`未知 clients 子命令：${sub}（可选 status / update <client>）`);
    }
    const items = running
      ? (await rpcCall('client_updates_status')).clients
      : createClientUpdateManager({ getConfig: () => loadConfig() }).getStatus();
    if (asJson) {
      console.log(JSON.stringify({ clients: items }, null, 2));
      return;
    }
    console.log('CLI 客户端更新配置与状态：');
    for (const c of items) {
      const toggle = c.command ? (c.enabled ? '自动更新:开' : '自动更新:关') : '未配置';
      const cmdLabel = c.command ? `  cmd=${c.command}` : '';
      const lastTime = c.lastFinishedAt ? new Date(c.lastFinishedAt).toLocaleString('zh-CN', { hour12: false }) : null;
      const versionPart = c.lastFromVersion && c.lastToVersion ? ` ${c.lastFromVersion}→${c.lastToVersion}` : '';
      const statusPart = c.updating
        ? '更新中'
        : `${c.lastStatus || 'idle'}${versionPart}${lastTime ? ` (${lastTime})` : ''}`;
      const errPart = c.lastError ? `  错误=${c.lastError}` : '';
      console.log(`- ${c.client}: [${toggle}]  状态=${statusPart}  timeout=${Math.round((c.timeoutMs || 0) / 1000)}s  fallback=${c.fallback}${cmdLabel}${errPart}`);
    }
    return;
  }

  if (cmd === 'projects') {
    const running = await isRunning();
    const projects = running ? (await rpcCall('projects_list')).projects : loadConfig().projects;
    console.log(JSON.stringify(projects, null, 2));
    return;
  }

  if (cmd === 'logs') {
    const p = paths();
    if (!existsSync(p.log)) {
      console.log(`暂无日志文件：${p.log}`);
      return;
    }
    const content = readFileSync(p.log, 'utf8');
    const lines = content.trim().split('\n').slice(-60);
    console.log(lines.join('\n'));
    return;
  }

  throw new Error(`未知子命令：${cmd}（运行 \`lightspace --help\` 查看帮助）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
