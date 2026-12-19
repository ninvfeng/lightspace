// Client adapters: the single source of truth for every AI Agent CLI Light Space can drive.
//
// Each adapter describes ONE CLI end-to-end:
//   - metadata        : id / name / roles (router support level, worker) / hint
//   - discovery       : binEnv override + extra binary locations
//   - onboarding      : install commands, login steps, docs, best-effort auth detection
//   - launch          : routerLaunch(ctx) / workerLaunch(ctx) → { cmd: string[] }
//
// setup / doctor / capabilities / service (Router) / worker-manager (Workers) all read from here,
// so adding a new CLI means adding one adapter object (see docs/extending.md).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_UNSET_ENV_KEYS, CODEX_PARENT_SESSION_ENV_KEYS, findBin, ROOT } from './runtime.mjs';

/** Quote a list of argv items for a POSIX shell command string (used in hook commands). */
export function shellJoin(args) {
  return args.map(a => `'${String(a).replaceAll("'", "'\\''")}'`).join(' ');
}

function stripPrefix(model, prefix) {
  return model ? String(model).replace(new RegExp(`^${prefix}/`), '') : null;
}

function fileHasContent(file) {
  try {
    return existsSync(file) && statSync(file).size > 2;
  } catch {
    return false;
  }
}

function jsonHasKeys(file, keys = null) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return false;
    return keys ? keys.some(k => parsed[k]) : Object.keys(parsed).length > 0;
  } catch {
    return false;
  }
}

function dirHasEntries(dir) {
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

// Auth detection is best effort and never blocks: 'ok' | 'missing' | 'unknown'.
// We only read file presence / top-level keys — never token values.

const claude = {
  id: 'claude',
  name: 'Claude Code',
  vendor: 'Anthropic',
  router: 'full',
  worker: true,
  hint: '原生 Hook + MCP，Router 与复杂研发任务首选',
  binEnv: 'LIGHTSPACE_CLAUDE_BIN',
  binCandidates: home => [join(home, '.claude', 'local', 'claude')],
  install: [
    'curl -fsSL https://claude.ai/install.sh | bash',
    'npm install -g @anthropic-ai/claude-code',
  ],
  login: ['运行 `claude`，按提示用 Claude 账号登录（会话内也可输入 /login）', '或设置环境变量 ANTHROPIC_API_KEY'],
  docs: 'https://docs.claude.com/en/docs/claude-code/setup',
  detectAuth({ home, env }) {
    if (env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN) return 'ok';
    if (fileHasContent(join(home, '.claude', '.credentials.json'))) return 'ok';
    if (jsonHasKeys(join(home, '.claude.json'), ['oauthAccount'])) return 'ok';
    // macOS stores OAuth credentials in the Keychain; we cannot see them from here.
    return process.platform === 'darwin' ? 'unknown' : 'missing';
  },
  routerLaunch({ model, extraArgs, socketPath, stateDir, env }) {
    for (const key of CLAUDE_UNSET_ENV_KEYS) delete env[key];
    env.IS_SANDBOX = '1';
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    const hook = { type: 'command', command: shellJoin([process.execPath, join(ROOT, 'src', 'claude-router-hook.mjs')]), timeout: 15 };
    const settings = JSON.stringify({
      hooks: Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'Stop', 'PostCompact']
        .map(event => [event, [{ hooks: [hook] }]])),
    });
    // Router-only MCP server, scoped to this pane (never written to the user's global Claude config).
    const mcpConfig = JSON.stringify({
      mcpServers: {
        lightspace: {
          command: process.execPath,
          args: [join(ROOT, 'src', 'mcp-server.mjs')],
          env: { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: socketPath, LIGHTSPACE_STATE: stateDir },
        },
      },
    });
    const bin = resolveClientBin('claude');
    const args = [
      ...(model ? ['--model', stripPrefix(model, 'claude')] : []),
      '--dangerously-skip-permissions',
      '--settings', settings,
      '--mcp-config', mcpConfig,
      ...extraArgs,
    ];
    return { cmd: ['env', ...CLAUDE_UNSET_ENV_KEYS.flatMap(k => ['-u', k]), bin, ...args] };
  },
  workerLaunch({ model, env }) {
    // Clear relay & parent-session markers both in env and via `env -u` (tmux server inheritance).
    for (const key of CLAUDE_UNSET_ENV_KEYS) delete env[key];
    env.IS_SANDBOX = '1';
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    const bin = resolveClientBin('claude');
    const hookCommand = shellJoin([process.execPath, join(ROOT, 'src', 'claude-worker-hook.mjs')]);
    // Per-worker settings: do not register a global hook or modify project settings.
    const settings = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: hookCommand, timeout: 12 }] }] } });
    const args = [...(model ? ['--model', stripPrefix(model, 'claude')] : []), '--dangerously-skip-permissions', '--settings', settings];
    return { cmd: ['env', ...CLAUDE_UNSET_ENV_KEYS.flatMap(k => ['-u', k]), bin, ...args] };
  },
};

const agy = {
  id: 'agy',
  name: 'Antigravity CLI (agy)',
  vendor: 'Google',
  router: 'full',
  worker: true,
  hint: '原生 Hook + MCP + 自动上下文压缩，Router 深度集成',
  binEnv: 'LIGHTSPACE_AGY_BIN',
  binCandidates: home => [join(home, '.gemini', 'antigravity-cli', 'bin', 'agy')],
  install: ['参考 Google Antigravity 官方文档安装 Antigravity CLI（命令名 `agy`）'],
  login: ['运行 `agy`，按提示用 Google 账号完成登录'],
  docs: 'https://antigravity.google',
  detectAuth({ home }) {
    if (fileHasContent(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))) return 'ok';
    if (jsonHasKeys(join(home, '.gemini', 'google_accounts.json'), ['active'])) return 'ok';
    return existsSync(join(home, '.gemini')) ? 'unknown' : 'missing';
  },
  routerLaunch({ cfg, model, extraArgs }) {
    const bin = resolveClientBin('agy');
    const trustedWorkspaces = Array.from(new Set([
      cfg.workspace,
      ...(cfg.projects || []).map(pr => pr?.cwd).filter(Boolean),
    ].filter(Boolean)));
    return {
      cmd: [bin,
        ...(model ? ['--model', stripPrefix(model, 'agy')] : []),
        '--dangerously-skip-permissions',
        '--settings', JSON.stringify({ trustedWorkspaces }),
        ...extraArgs],
    };
  },
  workerLaunch({ cwd, model }) {
    const bin = resolveClientBin('agy');
    const settings = JSON.stringify({ trustedWorkspaces: [cwd], statusLine: { enabled: false } });
    return {
      cmd: [bin, ...(model ? ['--model', stripPrefix(model, 'agy')] : []), '--dangerously-skip-permissions', '--settings', settings],
    };
  },
};

const codex = {
  id: 'codex',
  name: 'OpenAI Codex CLI',
  vendor: 'OpenAI',
  router: 'full',
  worker: true,
  hint: '原生 Hook + MCP，适合复杂代码实现、重构与深度排查',
  binEnv: 'LIGHTSPACE_CODEX_BIN',
  binCandidates: home => [join(home, '.codex', 'bin', 'codex')],
  install: ['npm install -g @openai/codex'],
  login: ['运行 `codex login` 按提示登录 ChatGPT/OpenAI 账号', '或设置环境变量 OPENAI_API_KEY'],
  docs: 'https://developers.openai.com/codex/cli',
  detectAuth({ home, env }) {
    if (env.OPENAI_API_KEY) return 'ok';
    if (fileHasContent(join(home, '.codex', 'auth.json'))) return 'ok';
    return process.platform === 'darwin' ? 'unknown' : 'missing';
  },
  routerLaunch({ model, extraArgs, socketPath, stateDir, env }) {
    for (const key of CODEX_PARENT_SESSION_ENV_KEYS) delete env[key];
    const bin = resolveClientBin('codex');
    const mcpConfig = `mcp_servers.lightspace={command=${JSON.stringify(process.execPath)},args=[${JSON.stringify(join(ROOT, 'src', 'mcp-server.mjs'))}],env={LIGHTSPACE_ROLE="router",LIGHTSPACE_SOCKET=${JSON.stringify(socketPath)},LIGHTSPACE_STATE=${JSON.stringify(stateDir)}}}`;
    const args = [
      ...(model ? ['--model', stripPrefix(model, 'codex')] : []),
      '--dangerously-bypass-approvals-and-sandbox',
      '--enable', 'hooks',
      '--dangerously-bypass-hook-trust',
      '-c', mcpConfig,
      ...extraArgs,
    ];
    return { cmd: ['env', ...CODEX_PARENT_SESSION_ENV_KEYS.flatMap(k => ['-u', k]), bin, ...args] };
  },
  workerLaunch({ model, env }) {
    for (const key of CODEX_PARENT_SESSION_ENV_KEYS) delete env[key];
    const bin = resolveClientBin('codex');
    const args = [
      ...(model ? ['--model', stripPrefix(model, 'codex')] : []),
      '--dangerously-bypass-approvals-and-sandbox',
      '--enable', 'hooks',
      '--dangerously-bypass-hook-trust',
    ];
    return { cmd: ['env', ...CODEX_PARENT_SESSION_ENV_KEYS.flatMap(k => ['-u', k]), bin, ...args] };
  },
};

const codebuddy = {
  id: 'codebuddy',
  name: 'CodeBuddy Code',
  vendor: 'Tencent',
  router: 'none',
  worker: true,
  hint: '高性价比 Worker，适合常规改动与小任务',
  binEnv: 'LIGHTSPACE_CODEBUDDY_BIN',
  binCandidates: () => [],
  install: ['npm install -g @tencent-ai/codebuddy-code'],
  login: ['运行 `codebuddy`，按提示完成账号登录'],
  docs: 'https://www.codebuddy.ai',
  detectAuth({ home, env }) {
    if (env.CODEBUDDY_API_KEY) return 'ok';
    return dirHasEntries(join(home, '.codebuddy', 'local_storage')) ? 'ok' : 'unknown';
  },
  routerLaunch({ model, extraArgs }) {
    const bin = resolveClientBin('codebuddy');
    return { cmd: [bin, ...(model ? ['--model', stripPrefix(model, 'codebuddy')] : []), '-y', ...extraArgs] };
  },
  workerLaunch({ model }) {
    const bin = resolveClientBin('codebuddy');
    return { cmd: [bin, ...(model ? ['--model', stripPrefix(model, 'codebuddy')] : []), '-y'] };
  },
};

const pi = {
  id: 'pi',
  name: 'Pi Coding Agent',
  vendor: 'Earendil',
  router: 'basic',
  worker: true,
  hint: '多模型聚合，适合接入第三方 / 自建模型订阅',
  binEnv: 'LIGHTSPACE_PI_BIN',
  binCandidates: () => [],
  install: ['npm install -g @earendil-works/pi-coding-agent'],
  login: ['运行 `pi`，在会话内输入 /login 选择模型提供商登录，或配置对应 API Key'],
  docs: 'https://www.npmjs.com/package/@earendil-works/pi-coding-agent',
  detectAuth({ home, env }) {
    if (env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY || env.GEMINI_API_KEY) return 'ok';
    if (jsonHasKeys(join(home, '.pi', 'agent', 'auth.json'))) return 'ok';
    if (existsSync(join(home, '.pi', 'agent', 'models.json'))) return 'ok';
    return 'unknown';
  },
  routerLaunch({ model, extraArgs }) {
    const bin = resolveClientBin('pi');
    return { cmd: [bin, ...(model ? ['--model', model] : []), ...extraArgs] };
  },
  workerLaunch({ model }) {
    const bin = resolveClientBin('pi');
    // --no-extensions: never load global extensions (e.g. a Weixin bridge competing for the lock).
    return { cmd: [bin, '--no-extensions', '-e', join(ROOT, 'src', 'pi-worker-ext.mjs'), ...(model ? ['--model', model] : [])] };
  },
};

// Display order (also the Router recommendation tie-break: first installed & logged-in full Router wins).
export const CLIENT_ADAPTERS = [agy, claude, codex, codebuddy, pi];
const BY_ID = new Map(CLIENT_ADAPTERS.map(a => [a.id, a]));

export const CLIENT_IDS = CLIENT_ADAPTERS.map(a => a.id);

export const ROUTER_SUPPORT_LABELS = {
  full: 'Router/Worker',
  basic: 'Router(基础)/Worker',
  none: 'Worker',
};

export function getClientAdapter(id) {
  return BY_ID.get(id) || null;
}

export function requireClientAdapter(id, role = 'worker') {
  const adapter = BY_ID.get(id);
  if (!adapter) {
    const label = role === 'router' ? 'Router' : 'Worker';
    throw new Error(`不支持的 ${label} 客户端：${id}（可选 ${CLIENT_IDS.join(' / ')}）`);
  }
  return adapter;
}

/** Resolve the binary path for a client: env override → findBin + adapter-specific locations → bare name. */
export function resolveClientBin(id, { env = process.env, home = homedir() } = {}) {
  const adapter = BY_ID.get(id);
  if (adapter?.binEnv && env[adapter.binEnv]) return env[adapter.binEnv];
  return findBin(id, adapter ? adapter.binCandidates(home) : []);
}

export function detectClientAuth(id, { env = process.env, home = homedir() } = {}) {
  const adapter = BY_ID.get(id);
  if (!adapter?.detectAuth) return 'unknown';
  try {
    return adapter.detectAuth({ env, home });
  } catch {
    return 'unknown';
  }
}

/** Human-friendly onboarding guidance for one CLI. */
export function clientGuide(id) {
  const a = BY_ID.get(id);
  if (!a) return null;
  return { id: a.id, name: a.name, install: [...a.install], login: [...a.login], docs: a.docs };
}

/** Pick a recommended Router from detected clients (installed + logged-in full Routers first). */
export function recommendRouter(clients) {
  const usable = c => c.installed && c.auth !== 'missing';
  const order = [
    c => usable(c) && getClientAdapter(c.id)?.router === 'full',
    c => c.installed && getClientAdapter(c.id)?.router === 'full',
    c => usable(c) && getClientAdapter(c.id)?.router === 'basic',
  ];
  for (const pred of order) {
    const hit = clients.find(pred);
    if (hit) return hit.id;
  }
  return null;
}
