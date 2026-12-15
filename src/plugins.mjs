// 可插拔入站消息/指令插件机制。
// 微信入站消息在内建系统指令（/help、/new、/compact）之后、投递 Router 之前依次经过插件链；
// 任一插件返回 { handled: true } 即由插件直接回复用户，消息不写入 Router 队列、不触发 Router 投递、
// 不污染 Router 上下文。插件加载与执行全程错误隔离，单个插件故障不影响 Light Space 主服务。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BUILTIN_PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'plugins');

const CONTAINER_KEYS = ['enabled', 'plugins', 'dir', 'dirs', 'config', 'disabled'];

// 归一化 plugins 配置，兼容以下写法（缺省或为空时返回空列表，零破坏）：
//   "plugins": ["echo-example"]
//   "plugins": [{ "id": "echo-example", "prefix": "ping" }]
//   "plugins": { "enabled": ["echo-example"], "dir": "/ext/plugins", "config": { "echo-example": { ... } } }
//   "plugins": { "echo-example": { "enabled": true, "prefix": "ping" } }
export function normalizePluginsConfig(raw) {
  const dirs = [];
  const sharedConfig = {};
  const entries = [];
  const disabledIds = new Set();

  const pushDirs = value => {
    for (const d of Array.isArray(value) ? value : [value]) {
      if (typeof d === 'string' && d.trim()) dirs.push(resolve(d.trim()));
    }
  };
  const pushEntries = list => {
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item === 'string' && item.trim()) {
        entries.push({ id: item.trim(), enabled: true, options: {} });
      } else if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
        const { id, enabled = true, ...options } = item;
        entries.push({ id: id.trim(), enabled: enabled !== false, options });
      }
    }
  };

  if (Array.isArray(raw)) {
    pushEntries(raw);
  } else if (raw && typeof raw === 'object') {
    pushDirs(raw.dir);
    pushDirs(raw.dirs);
    if (raw.config && typeof raw.config === 'object') {
      for (const [id, options] of Object.entries(raw.config)) {
        if (options && typeof options === 'object') sharedConfig[id] = options;
      }
    }
    if (CONTAINER_KEYS.some(key => key in raw)) {
      pushEntries(raw.enabled);
      pushEntries(raw.plugins);
      for (const id of Array.isArray(raw.disabled) ? raw.disabled : []) {
        if (typeof id === 'string' && id.trim()) disabledIds.add(id.trim());
      }
    } else {
      for (const [id, value] of Object.entries(raw)) {
        if (!id.trim()) continue;
        if (typeof value === 'boolean') entries.push({ id: id.trim(), enabled: value, options: {} });
        else if (value && typeof value === 'object') {
          const { enabled = true, ...options } = value;
          entries.push({ id: id.trim(), enabled: enabled !== false, options });
        }
      }
    }
  }

  const seen = new Set();
  const normalized = [];
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    normalized.push({
      id: entry.id,
      enabled: entry.enabled && !disabledIds.has(entry.id),
      options: { ...(sharedConfig[entry.id] || {}), ...entry.options },
    });
  }
  return { entries: normalized, dirs: [...new Set(dirs)] };
}

// 读取 KEY=VALUE 形式的 env 文件（支持 export 前缀与引号），不写回、不打印内容。
export function readEnvFile(filePath) {
  const out = {};
  if (!filePath || !existsSync(filePath)) return out;
  let raw = '';
  try { raw = readFileSync(filePath, 'utf8'); } catch { return out; }
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (value.length > 1 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

function findPluginFile(dirs, id) {
  for (const dir of dirs) {
    const file = join(dir, `${id}.mjs`);
    if (existsSync(file)) return file;
  }
  return null;
}

// 插件模块约定：默认导出插件对象 { id, name, description, usage?, priority?, match(ctx), handle(ctx) }，
// 或工厂函数 createPlugin(options, helpers) 返回上述对象。
export async function createPluginRegistry({
  plugins,
  log = () => {},
  builtinDir = BUILTIN_PLUGIN_DIR,
  helpers = {},
  importModule,
} = {}) {
  const { entries, dirs } = normalizePluginsConfig(plugins);
  const searchDirs = [builtinDir, ...dirs].filter(Boolean);
  const errors = [];
  const loaded = [];

  for (const entry of entries) {
    if (!entry.enabled) continue;
    const file = findPluginFile(searchDirs, entry.id);
    if (!file) {
      const message = `未找到插件文件 ${entry.id}.mjs（搜索目录：${searchDirs.join('、')}）`;
      errors.push({ id: entry.id, message });
      log(`插件加载失败：${message}`);
      continue;
    }
    try {
      const mod = await (importModule ? importModule(file) : import(pathToFileURL(file).href));
      const exported = mod?.default ?? mod?.plugin ?? mod?.createPlugin;
      const instance = typeof exported === 'function'
        ? await exported(entry.options, { log, ...helpers })
        : exported;
      if (!instance || typeof instance.match !== 'function' || typeof instance.handle !== 'function') {
        throw new Error('插件必须导出 { match(ctx), handle(ctx) } 或工厂函数');
      }
      const optionPriority = Number(entry.options.priority);
      const declaredPriority = Number(instance.priority);
      loaded.push({
        id: String(instance.id || entry.id),
        name: String(instance.name || entry.id),
        description: String(instance.description || ''),
        usage: String(instance.usage || ''),
        priority: Number.isFinite(optionPriority)
          ? optionPriority
          : (Number.isFinite(declaredPriority) ? declaredPriority : 0),
        match: instance.match,
        handle: instance.handle,
        file,
      });
    } catch (err) {
      const message = err?.message || String(err);
      errors.push({ id: entry.id, message });
      log(`插件 ${entry.id} 加载失败：${message}`);
    }
  }

  // 优先级数值大的先执行；同优先级按 id 字典序，保证确定性。
  loaded.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));

  async function dispatch(ctx = {}) {
    for (const plugin of loaded) {
      let matched = false;
      try {
        matched = await plugin.match(ctx);
      } catch (err) {
        log(`插件 ${plugin.id} 匹配失败：${err?.message || err}`);
        continue;
      }
      if (!matched) continue;
      try {
        const result = await plugin.handle(ctx);
        if (result && result.handled) {
          return {
            handled: true,
            plugin: plugin.id,
            reply: result.reply || '',
            forward: result.forward === true,
            text: result.text,
            ok: result.ok,
            data: result.data,
          };
        }
        log(`插件 ${plugin.id} 已匹配但未处理，继续后续插件`);
      } catch (err) {
        const message = err?.message || String(err);
        log(`插件 ${plugin.id} 执行失败：${message}`);
        return { handled: true, plugin: plugin.id, ok: false, error: message, reply: `插件「${plugin.name}」执行失败：${message}` };
      }
    }
    return { handled: false };
  }

  function helpLines() {
    return loaded.map(p => `${p.usage || p.name}：${p.description}`.trim());
  }

  function describe() {
    return {
      plugins: loaded.map(p => ({ id: p.id, name: p.name, description: p.description, usage: p.usage, priority: p.priority })),
      errors: [...errors],
    };
  }

  return { plugins: loaded, errors, dispatch, helpLines, describe };
}
