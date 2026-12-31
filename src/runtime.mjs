import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function uid() {
  return randomUUID();
}

export function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
  return dir;
}

export function atomicWriteFileSync(filePath, content, { mode = 0o600 } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${uid().slice(0, 8)}`;
  try {
    writeFileSync(tmpPath, content, { mode });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

// Per-user Light Space home (instances registry, shared model policy, and default instance dirs).
export function lightspaceUserHome(env = process.env) {
  return resolve(env.LIGHTSPACE_USER_HOME || join(homedir(), '.lightspace'));
}

// Machine-level shared model policy (shared across all instances on the same host).
export function sharedModelPolicyPath(env = process.env) {
  if (env.LIGHTSPACE_SHARED_MODEL_POLICY) return resolve(env.LIGHTSPACE_SHARED_MODEL_POLICY);
  return join(lightspaceUserHome(env), 'models.json');
}

// Registry lookup order: explicit env → legacy in-repo `config/instances.json` (existing installs)
// → per-user `~/.lightspace/instances.json` (default for new installs; works for read-only/global installs).
export function instancesRegistryPath(env = process.env) {
  if (env.LIGHTSPACE_INSTANCES_FILE) return resolve(env.LIGHTSPACE_INSTANCES_FILE);
  const legacy = join(ROOT, 'config', 'instances.json');
  if (existsSync(legacy)) return legacy;
  return join(lightspaceUserHome(env), 'instances.json');
}

export function defaultInstanceDir(name, env = process.env) {
  return join(lightspaceUserHome(env), 'instances', name);
}

export function loadInstancesRegistry(filePath = instancesRegistryPath()) {
  if (!filePath || !existsSync(filePath)) {
    return { default: null, instances: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const rawInstances = parsed?.instances && typeof parsed.instances === 'object' ? parsed.instances : {};
    const instances = {};
    for (const [name, dir] of Object.entries(rawInstances)) {
      if (typeof name === 'string' && name.trim() && typeof dir === 'string' && dir.trim()) {
        instances[name.trim()] = resolve(dir.trim());
      }
    }
    const def = typeof parsed?.default === 'string' && instances[parsed.default] ? parsed.default : null;
    return { default: def, instances };
  } catch {
    return { default: null, instances: {} };
  }
}

export function saveInstancesRegistry(registry, filePath = instancesRegistryPath()) {
  mkdirSync(dirname(filePath), { recursive: true });
  const normalized = {
    default: registry?.default || null,
    instances: registry?.instances || {},
  };
  writeFileSync(filePath, JSON.stringify(normalized, null, 2) + '\n');
  return normalized;
}

export function registerInstance(name, dir, { setDefault = false, registryPath = instancesRegistryPath() } = {}) {
  const cleanName = String(name || '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(cleanName)) {
    throw new Error(`非法实例名 "${name}"（仅支持字母/数字/-/_，最长 32 位）`);
  }
  const resolvedDir = resolve(String(dir || '').trim());
  const reg = loadInstancesRegistry(registryPath);
  reg.instances[cleanName] = resolvedDir;
  if (setDefault || !reg.default) reg.default = cleanName;
  return saveInstancesRegistry(reg, registryPath);
}

export function resolveInstanceContext(env = process.env) {
  const regPath = instancesRegistryPath(env);
  const reg = loadInstancesRegistry(regPath);
  const explicitHome = typeof env.LIGHTSPACE_HOME === 'string' && env.LIGHTSPACE_HOME.trim()
    ? resolve(env.LIGHTSPACE_HOME.trim())
    : null;
  const explicitName = typeof env.LIGHTSPACE_INSTANCE === 'string' && env.LIGHTSPACE_INSTANCE.trim()
    ? env.LIGHTSPACE_INSTANCE.trim()
    : null;

  if (explicitHome) {
    const matchedName = explicitName
      || Object.entries(reg.instances).find(([, d]) => resolve(d) === explicitHome)?.[0]
      || null;
    return { instance: matchedName, home: explicitHome };
  }

  if (explicitName) {
    const dir = reg.instances[explicitName];
    if (!dir) {
      throw new Error(`未找到 Light Space 实例 "${explicitName}"（请运行 \`lightspace instances\` 查看已注册实例）`);
    }
    return { instance: explicitName, home: resolve(dir) };
  }

  // Only fall back to registry default when neither LIGHTSPACE_STATE nor LIGHTSPACE_CONFIG is explicitly pinned
  if (!env.LIGHTSPACE_STATE && !env.LIGHTSPACE_CONFIG && reg.default && reg.instances[reg.default]) {
    return { instance: reg.default, home: resolve(reg.instances[reg.default]) };
  }

  return { instance: null, home: null };
}

export function paths(env = process.env) {
  const { instance, home } = resolveInstanceContext(env);
  const state = resolve(env.LIGHTSPACE_STATE || (home ? join(home, 'state') : join(ROOT, 'state')));
  const hash = createHash('sha256').update(state).digest('hex').slice(0, 12);
  const run = join(tmpdir(), `lightspace-${process.getuid?.() ?? 0}-${hash}`);
  const config = resolve(env.LIGHTSPACE_CONFIG || (home ? join(home, 'lightspace.json') : join(ROOT, 'config', 'lightspace.json')));
  const sharedModelPolicy = sharedModelPolicyPath(env);
  const modelPolicy = resolve(
    env.LIGHTSPACE_MODEL_POLICY
      || (existsSync(sharedModelPolicy) ? sharedModelPolicy : join(dirname(config), 'models.json')),
  );
  return {
    root: ROOT,
    instance,
    home,
    state,
    run,
    config,
    modelPolicy,
    sharedModelPolicy,
    weixinState: join(state, 'weixin'),
    socket: join(run, 'service.sock'),
    supervisorPid: join(run, 'supervisor.pid'),
    lock: join(state, 'service.lock'),
    log: join(state, 'service.log'),
    runtime: join(state, 'runtime.json'),
    inbox: join(state, 'inbox.json'),
    tasks: join(state, 'tasks.json'),
    quota: join(state, 'quota.json'),
    notes: join(state, 'notes.json'),
    decisions: join(state, 'decisions.json'),
    schedules: join(state, 'schedules.json'),
    clientUpdates: join(state, 'client-updates.json'),
    weixinReplyTarget: join(state, 'weixin-reply-target.json'),
    events: join(state, 'events.jsonl'),
    projectsState: join(state, 'projects.json'),
  };
}

export function resolveModelPolicyPath(cfg = null, env = process.env) {
  if (env.LIGHTSPACE_MODEL_POLICY) return resolve(env.LIGHTSPACE_MODEL_POLICY);
  const p = paths(env);
  const raw = typeof cfg?.modelPolicyFile === 'string' ? cfg.modelPolicyFile.trim() : '';
  const sharedPath = sharedModelPolicyPath(env);
  const bundled = join(ROOT, 'config', 'models.json');

  // Explicit opt-in to the machine-level shared policy file
  if (raw === 'shared') {
    if (existsSync(sharedPath)) return sharedPath;
    if (existsSync(bundled)) return bundled;
    return sharedPath;
  }
  // Explicit per-instance / custom override (absolute path or non-default relative path like "./models.json")
  if (raw && raw !== 'models.json') {
    return isAbsolute(raw) ? resolve(raw) : resolve(dirname(p.config), raw);
  }
  // Default / legacy "models.json": prefer machine-level shared file when present,
  // then fall back to instance-local file for backward compatibility, then repo default.
  if (existsSync(sharedPath)) return sharedPath;
  const instanceCandidate = join(dirname(p.config), raw || 'models.json');
  if (existsSync(instanceCandidate)) return instanceCandidate;
  if (existsSync(bundled)) return bundled;
  return sharedPath;
}

export function saveModelPolicyFile(policy, filePath = sharedModelPolicyPath()) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error('模型策略配置必须是 JSON 对象');
  }
  atomicWriteFileSync(filePath, JSON.stringify(policy, null, 2) + '\n', { mode: 0o644 });
  return filePath;
}

export function loadModelPolicyFile(filePath = paths().modelPolicy) {
  if (!filePath || !existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1';
export const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 3_600_000;

export function resolveWorkerIdleTimeoutMs(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_WORKER_IDLE_TIMEOUT_MS;
  if (value === false) return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_WORKER_IDLE_TIMEOUT_MS;
  return n > 0 ? Math.floor(n) : 0;
}

export function mergeNoProxy(...values) {
  const seen = new Set();
  const list = [];
  for (const raw of values) {
    if (!raw || typeof raw !== 'string') continue;
    for (const part of raw.split(',')) {
      const item = part.trim();
      if (!item || seen.has(item)) continue;
      seen.add(item);
      list.push(item);
    }
  }
  return list.join(',');
}

export function loadConfig(env = process.env) {
  const p = paths(env);
  let base = {
    instanceName: p.instance || null,
    workspace: p.home || process.cwd(),
    tmuxSession: p.instance ? `lightspace-${p.instance}` : 'lightspace',
    maxWorkers: 3,
    workerIdleTimeoutMs: DEFAULT_WORKER_IDLE_TIMEOUT_MS,
    proxy: process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '',
    noProxy: DEFAULT_NO_PROXY,
    router: { client: 'agy', windowName: 'router', model: null, extraArgs: [] },
    panel: { enabled: true, windowName: 'panel', refreshMs: 1000 },
    weixin: {
      enabled: false,
      bridgeSrc: process.env.LIGHTSPACE_WEIXIN_BRIDGE || '',
      stateDir: p.home ? p.weixinState : null,
      accountId: null,
    },
    workerDefaults: { client: 'auto', model: null },
    // Language of system-injected worker text, per client (others: zh)
    workerLanguage: { claude: 'en' },
    clientUpdates: {},
    modelPolicyFile: 'models.json',
    models: {
      agy: ['default'],
      claude: ['claude-sonnet', 'claude-opus'],
      codex: ['default'],
      codebuddy: ['default'],
      pi: ['default'],
    },
    modelPolicy: {},
    projects: [],
  };
  let inlineModelPolicy = null;
  if (existsSync(p.config)) {
    try {
      const parsed = JSON.parse(readFileSync(p.config, 'utf8'));
      // Ignore the retired listener settings in existing instance files.
      delete parsed.web;
      inlineModelPolicy = parsed.modelPolicy || null;
      const mergedWeixin = { ...base.weixin, ...(parsed.weixin || {}) };
      if (parsed.weixin && 'stateDir' in parsed.weixin) {
        const rawSd = parsed.weixin.stateDir;
        if (rawSd === null || rawSd === '' || rawSd === 'shared') {
          mergedWeixin.stateDir = null;
        } else if (typeof rawSd === 'string') {
          mergedWeixin.stateDir = resolve(dirname(p.config), rawSd.trim());
        }
      }
      base = {
        ...base,
        ...parsed,
        instanceName: parsed.instanceName || p.instance || base.instanceName,
        router: { ...base.router, ...(parsed.router || {}) },
        panel: { ...base.panel, ...(parsed.panel || {}) },
        weixin: mergedWeixin,
        workerDefaults: { ...base.workerDefaults, ...(parsed.workerDefaults || {}) },
        workerLanguage: { ...base.workerLanguage, ...(parsed.workerLanguage || {}) },
        clientUpdates: { ...base.clientUpdates, ...(parsed.clientUpdates && typeof parsed.clientUpdates === 'object' ? parsed.clientUpdates : {}) },
        models: { ...base.models, ...(parsed.models || {}) },
      };
    } catch {}
  }
  const filePolicy = loadModelPolicyFile(resolveModelPolicyPath(base, env));
  base.inlineModelPolicy = inlineModelPolicy || {};
  base.modelPolicy = { ...filePolicy, ...base.inlineModelPolicy };
  if (existsSync(p.projectsState)) {
    try {
      const saved = JSON.parse(readFileSync(p.projectsState, 'utf8'));
      if (Array.isArray(saved) && saved.length) base.projects = saved;
    } catch {}
  }
  return base;
}

export function saveProjects(projects) {
  const p = paths();
  privateDir(p.state);
  atomicWriteFileSync(p.projectsState, JSON.stringify(projects, null, 2), { mode: 0o600 });
}

// Internal parent-session markers injected by Claude Code into child shells.
// Stripping these ensures Light Space-spawned Claude sessions behave as clean, native top-level sessions
// (preventing "Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker" warnings).
export const CLAUDE_PARENT_SESSION_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'AI_AGENT',
];

export const CLAUDE_UNSET_ENV_KEYS = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  ...CLAUDE_PARENT_SESSION_ENV_KEYS,
];

export const CODEX_PARENT_SESSION_ENV_KEYS = [
  'CODEX_THREAD_ID',
];

export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('LIGHTSPACE_') || key.startsWith('PI_HUB_')) delete env[key];
  }
  for (const key of CLAUDE_PARENT_SESSION_ENV_KEYS) {
    delete env[key];
  }
  for (const key of CODEX_PARENT_SESSION_ENV_KEYS) {
    delete env[key];
  }
  if (!env.TERM || env.TERM === 'dumb') env.TERM = 'xterm-256color';
  return { ...env, ...extra };
}

export function findBin(name, fallbacks = []) {
  const candidates = [
    ...fallbacks,
    join(homedir(), '.local', 'bin', name),
    `/usr/local/node/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return name;
}

export function ensureAgyMcpConfig(configPath = join(homedir(), '.gemini', 'config', 'mcp_config.json')) {
  mkdirSync(dirname(configPath), { recursive: true });
  let config = {};
  try { config = JSON.parse(readFileSync(configPath, 'utf8')); } catch {}
  config.mcpServers = config.mcpServers || {};
  const entry = {
    command: process.execPath,
    args: [join(ROOT, 'src', 'mcp-server.mjs')],
    disabled: false,
  };
  if (JSON.stringify(config.mcpServers.lightspace) === JSON.stringify(entry)) return configPath;
  config.mcpServers.lightspace = entry;
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  return configPath;
}

export function ensureAgyHooksConfig(configPath = join(homedir(), '.gemini', 'config', 'hooks.json')) {
  mkdirSync(dirname(configPath), { recursive: true });
  let config = {};
  try { config = JSON.parse(readFileSync(configPath, 'utf8')); } catch {}
  const hookScript = join(ROOT, 'src', 'router-hook.mjs');
  const cmd = `'${process.execPath}' '${hookScript}'`;
  const entry = {
    SessionStart: [{ type: 'command', command: cmd, timeout: 15 }],
    PreInvocation: [{ type: 'command', command: cmd, timeout: 10 }],
    Stop: [{ type: 'command', command: cmd, timeout: 15 }],
  };
  if (JSON.stringify(config['lightspace-router']) === JSON.stringify(entry)) return configPath;
  config['lightspace-router'] = entry;
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  return configPath;
}

export function ensureCodexHooksConfig(configPath = join(homedir(), '.codex', 'hooks.json')) {
  mkdirSync(dirname(configPath), { recursive: true });
  let config = {};
  try { config = JSON.parse(readFileSync(configPath, 'utf8')); } catch {}
  if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
  const hooks = (config.hooks && typeof config.hooks === 'object' && !Array.isArray(config.hooks)) ? config.hooks : {};
  const hookScript = join(ROOT, 'src', 'codex-hook.mjs');
  const cmd = `'${process.execPath}' '${hookScript}'`;
  const isLightSpaceHook = h => typeof h?.command === 'string' && h.command.includes('codex-hook.mjs');
  const events = [
    ['SessionStart', 15],
    ['UserPromptSubmit', 10],
    ['Stop', 15],
  ];
  let changed = false;
  for (const [event, timeout] of events) {
    const desired = { type: 'command', command: cmd, timeout };
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    if (!Array.isArray(hooks[event])) {
      hooks[event] = groups;
      changed = true;
    }
    let found = false;
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) continue;
      for (let i = 0; i < group.hooks.length; i++) {
        if (isLightSpaceHook(group.hooks[i])) {
          if (!found) {
            found = true;
            if (JSON.stringify(group.hooks[i]) !== JSON.stringify(desired)) {
              group.hooks[i] = desired;
              changed = true;
            }
          } else {
            group.hooks.splice(i, 1);
            i--;
            changed = true;
          }
        }
      }
    }
    if (!found) {
      groups.push({ hooks: [desired] });
      changed = true;
    }
  }
  if (!changed && config.hooks === hooks) return configPath;
  config.hooks = hooks;
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  return configPath;
}
