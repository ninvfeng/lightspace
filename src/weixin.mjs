import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWriteFileSync, privateDir, uid } from './runtime.mjs';
import { renderQrHalfBlocks } from './qrcode.mjs';
import { createBuiltinWeixinModules } from './weixin-ilink.mjs';

// Optional override: path to an external pi-weixin-bridge `src/` directory.
// When empty (default), Light Space uses its built-in zero-dependency iLink bridge.
export const DEFAULT_WEIXIN_BRIDGE_SRC = process.env.LIGHTSPACE_WEIXIN_BRIDGE || '';

const CODE_FENCE_RE = /^\s*(?:`{3,}|~{3,})[^`~\n]*$/;
const TABLE_SEP_RE = /^\s*(?:\|(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?|\|\s*:?-{3,}:?\s*\||(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*)\s*$/;
const MARKDOWN_LINK_RE = /!?\[([^\]\n]+)\]\(\s*<?((?:https?:\/\/|file:\/\/|mailto:)[^>\n]*?(?:\([^)\n]*\)[^>\n]*?)*)>?\s*\)/gi;

function fileUrlToPathText(url) {
  let path = url.replace(/^file:\/\//i, '');
  try { path = decodeURIComponent(path); } catch {}
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  return path;
}

function formatMarkdownTableRow(line) {
  const trimmed = line.trim();
  if (!/^\|.*\|$/.test(trimmed)) return line;
  return trimmed
    .slice(1, -1)
    .split(/(?<!\\)\|/)
    .map(cell => cell.replace(/\\\|/g, '|').trim())
    .join(' | ');
}

function unwrapInlineCode(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      out += line[i++];
      continue;
    }
    let runEnd = i;
    while (runEnd < line.length && line[runEnd] === '`') runEnd++;
    const tickLen = runEnd - i;
    const ticks = line.slice(i, runEnd);
    // Find the next exact-length backtick run.
    let search = runEnd;
    let closeIdx = -1;
    while (search < line.length) {
      const idx = line.indexOf('`', search);
      if (idx === -1) break;
      let end = idx;
      while (end < line.length && line[end] === '`') end++;
      if (end - idx === tickLen) { closeIdx = idx; break; }
      search = end;
    }
    if (closeIdx === -1) {
      out += ticks;
      i = runEnd;
      continue;
    }
    let inner = line.slice(runEnd, closeIdx);
    // Per CommonMark, strip one pair of surrounding spaces when non-empty.
    if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /\S/.test(inner)) {
      inner = inner.slice(1, -1);
    }
    out += inner;
    i = closeIdx + tickLen;
  }
  return out;
}

function stripInlineMarkdown(line) {
  let out = line;

  // 1. Unwrap inline code backticks (matching exact run length so stray ` stays intact).
  out = unwrapInlineCode(out);

  // 2. Convert Markdown links / file links before protecting raw URLs.
  out = out.replace(MARKDOWN_LINK_RE, (_m, rawLabel, rawTarget) => {
    const label = rawLabel.trim();
    const target = rawTarget.trim();
    if (/^file:\/\//i.test(target)) return fileUrlToPathText(target);
    if (label === target || label === target.replace(/^mailto:/i, '')) return target;
    return `${label} ${target}`;
  });

  // 3. Protect raw URLs so emphasis markers never corrupt underscores/asterisks inside URLs.
  const placeholders = [];
  const tokenPrefix = (() => {
    let prefix = '\u0000WXURL';
    while (out.includes(prefix)) prefix += '_';
    return prefix;
  })();
  const protect = value => {
    const token = `${tokenPrefix}${placeholders.length}\u0000`;
    placeholders.push(value);
    return token;
  };
  out = out.replace(/(?:https?:\/\/|file:\/\/)[^\s<>，。；！？、“”‘’（）【】《》]+/gi, match => {
    let url = match;
    let trailing = '';
    while (url.length) {
      const last = url[url.length - 1];
      if (last === ')' && (url.match(/\(/g) || []).length >= (url.match(/\)/g) || []).length) break;
      if ('*.,;:!?)]'.includes(last)) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
      break;
    }
    if (!url || !/^(?:https?:\/\/|file:\/\/)./i.test(url)) return match;
    return `${protect(url)}${trailing}`;
  });

  // 4. Strip bold/italic delimiters without touching snake_case, math, or globs.
  out = out.replace(/(?<!\d)\*\*\*(?=\S)([^*\n]*?\S)\*\*\*(?!\d)/g, '$1');
  out = out.replace(/(?<![\d*])\*\*(?=\S)(.+?)(?<=\S)\*\*(?![\d*])/g, '$1');
  out = out.replace(/(?<![A-Za-z0-9_])__(?=\S)([^_\n]*?\S)__(?![A-Za-z0-9_])(?!\.[A-Za-z0-9])/g, '$1');
  out = out.replace(/(?<![\d*A-Za-z0-9_\/\\])\*(?=\S)(?!\.[A-Za-z0-9])([^*\n]*?\S)(?<!\\)\*(?![\d*A-Za-z0-9_\/\\])(?!\.[A-Za-z0-9])/g, '$1');
  out = out.replace(/(?<![A-Za-z0-9_\/\\])_(?=\S)([^_\n]*?\S)_(?![A-Za-z0-9_\/\\])(?!\.[A-Za-z0-9])/g, '$1');

  // 5. Restore protected URLs.
  if (placeholders.length) {
    out = out.replace(new RegExp(`${tokenPrefix}(\\d+)\\u0000`, 'g'), (_m, idx) => placeholders[Number(idx)] ?? '');
  }
  return out;
}

/**
 * Lightweight fallback sanitizer for outgoing Weixin text: strips common Markdown
 * syntax while preserving plain URLs, file paths, snake_case identifiers, math,
 * globs, status footers, and normal paragraph breaks.
 */
export function stripMarkdownForWeixin(text) {
  if (typeof text !== 'string') return '';
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';

  const lines = normalized.split('\n');
  const out = [];
  let inFence = false;
  let fenceEnd = -1;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (CODE_FENCE_RE.test(rawLine)) {
      if (inFence) {
        inFence = false;
        fenceEnd = -1;
      } else {
        let closeIdx = -1;
        for (let j = i + 1; j < lines.length; j++) {
          if (CODE_FENCE_RE.test(lines[j])) { closeIdx = j; break; }
        }
        if (closeIdx !== -1) {
          inFence = true;
          fenceEnd = closeIdx;
        }
      }
      continue;
    }

    if (inFence && i < fenceEnd) {
      out.push(rawLine);
      continue;
    }

    if (TABLE_SEP_RE.test(rawLine)) continue;

    let line = rawLine;
    // Strip blockquote prefixes (`> `, `> > `, or bare `>`), keeping `>10`.
    line = line.replace(/^\s{0,3}(?:>[ \t]+)+/, '');
    if (/^\s{0,3}>$/.test(line)) line = '';
    // Strip ATX heading markers (`# 标题`, `### 标题 ##`), keeping `#tag` / `#123`.
    line = line.replace(/^\s{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/, '$1');
    // Unwrap outer pipes on Markdown table rows while keeping normal `a | b` lines.
    line = formatMarkdownTableRow(line);
    line = stripInlineMarkdown(line);
    out.push(line);
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function isExternalBridgeDir(srcDir) {
  return Boolean(srcDir && existsSync(join(srcDir, 'weixin-auth.ts')));
}

/**
 * Credential dir for an instance: explicit `weixin.stateDir`, else the instance's `state/weixin`
 * (the built-in bridge never uses a shared global store). Only an external bridge with
 * `stateDir` unset keeps using that bridge's own shared store (returns null).
 */
export function resolveWeixinStateDir(cfg, instancePaths) {
  if (cfg?.weixin?.stateDir) return cfg.weixin.stateDir;
  if (isExternalBridgeDir(cfg?.weixin?.bridgeSrc)) return null;
  return instancePaths?.weixinState || null;
}

/**
 * Describe which Weixin bridge an instance will use (for doctor / status output).
 * @returns {{ kind: 'builtin'|'external'|'external-missing', bridgeSrc: string }}
 */
export function describeWeixinBridge(bridgeSrc = DEFAULT_WEIXIN_BRIDGE_SRC) {
  if (!bridgeSrc) return { kind: 'builtin', bridgeSrc: '' };
  return { kind: isExternalBridgeDir(bridgeSrc) ? 'external' : 'external-missing', bridgeSrc };
}

const LOCK_HEARTBEAT_INTERVAL_MS = 10000;
const LOCK_TIMEOUT_MS = 30000;
const FIXED_QR_BASE_URL = 'https://ilinkai.weixin.qq.com';
const DEFAULT_BOT_TYPE = '3';
const MAX_QR_REFRESH_COUNT = 3;

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Per-instance Weixin credential store & exclusive session lock.
 * Uses the exact same on-disk schema as pi-weixin-bridge (`accounts.json`,
 * `accounts/<accountId>.json`, `session.lock`) so credentials can be migrated
 * seamlessly and multiple Light Space instances never collide on a shared lock.
 */
export function createLocalWeixinStore(stateDir) {
  const dir = resolve(stateDir);
  const accountsDir = join(dir, 'accounts');
  const accountsIndexPath = join(dir, 'accounts.json');
  const lockFilePath = join(dir, 'session.lock');

  let heartbeatTimer = null;
  let currentSessionId = null;
  let removeProcessListeners = null;

  function ensureDir() {
    privateDir(dir);
  }

  function accountPath(accountId) {
    return join(accountsDir, `${accountId}.json`);
  }

  function listAccountIds() {
    try {
      if (!existsSync(accountsIndexPath)) return [];
      const parsed = JSON.parse(readFileSync(accountsIndexPath, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(id => typeof id === 'string' && id.trim() !== '');
    } catch {
      return [];
    }
  }

  function loadAccount(accountId) {
    try {
      const fp = accountPath(accountId);
      if (existsSync(fp)) {
        return JSON.parse(readFileSync(fp, 'utf8'));
      }
    } catch {}
    return null;
  }

  function saveAccount(accountId, data) {
    ensureDir();
    mkdirSync(accountsDir, { recursive: true, mode: 0o700 });
    const existing = loadAccount(accountId) || {};
    const merged = {
      ...existing,
      ...data,
      savedAt: new Date().toISOString(),
    };
    const fp = accountPath(accountId);
    writeFileSync(fp, JSON.stringify(merged, null, 2), 'utf8');
    try { chmodSync(fp, 0o600); } catch {}
  }

  function registerAccountId(accountId) {
    ensureDir();
    const existing = listAccountIds();
    if (existing.includes(accountId)) return;
    writeFileSync(accountsIndexPath, JSON.stringify([...existing, accountId], null, 2), 'utf8');
    try { chmodSync(accountsIndexPath, 0o600); } catch {}
  }

  function deleteAccount(accountId) {
    try {
      const fp = accountPath(accountId);
      if (existsSync(fp)) unlinkSync(fp);
    } catch {}
  }

  function unregisterAccountId(accountId) {
    const existing = listAccountIds();
    const updated = existing.filter(id => id !== accountId);
    if (updated.length !== existing.length) {
      ensureDir();
      writeFileSync(accountsIndexPath, JSON.stringify(updated, null, 2), 'utf8');
    }
    deleteAccount(accountId);
  }

  function getLoggedInAccounts() {
    const accounts = [];
    for (const id of listAccountIds()) {
      const data = loadAccount(id);
      if (data?.token) {
        accounts.push({ ...data, accountId: id });
      }
    }
    return accounts;
  }

  function logoutAccount(accountId) {
    unregisterAccountId(accountId);
  }

  function readLockFile() {
    try {
      if (!existsSync(lockFilePath)) return null;
      return JSON.parse(readFileSync(lockFilePath, 'utf8'));
    } catch {
      return null;
    }
  }

  function writeLockFile(data) {
    ensureDir();
    writeFileSync(lockFilePath, JSON.stringify(data, null, 2), 'utf8');
    try { chmodSync(lockFilePath, 0o600); } catch {}
  }

  function removeLockFile() {
    try {
      if (existsSync(lockFilePath)) unlinkSync(lockFilePath);
    } catch {}
  }

  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    removeProcessListeners?.();
    removeProcessListeners = null;
  }

  function startHeartbeat(sessionId, accountId) {
    stopHeartbeat();
    heartbeatTimer = setInterval(() => {
      try {
        const lock = readLockFile();
        if (lock && lock.sessionId === sessionId) {
          lock.lastHeartbeat = Date.now();
          if (accountId) lock.accountId = accountId;
          writeLockFile(lock);
        }
      } catch {}
    }, LOCK_HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();

    const onExit = () => { void releaseLock(sessionId); };
    process.once('exit', onExit);
    removeProcessListeners = () => {
      process.off('exit', onExit);
    };
  }

  async function acquireLock(sessionId, accountId) {
    const now = Date.now();
    const existingLock = readLockFile();
    if (existingLock) {
      const isOwner = existingLock.sessionId === sessionId;
      const pidRunning = isProcessRunning(existingLock.pid);
      const notExpired = now - existingLock.lastHeartbeat < LOCK_TIMEOUT_MS;
      if (isOwner) {
        existingLock.lastHeartbeat = now;
        existingLock.timestamp = now;
        if (accountId) existingLock.accountId = accountId;
        writeLockFile(existingLock);
        currentSessionId = sessionId;
        startHeartbeat(sessionId, accountId);
        return { success: true, message: '锁已更新（当前 session）' };
      }
      if (pidRunning && notExpired) {
        return {
          success: false,
          message: `微信已被其他 session 占用 (PID: ${existingLock.pid}, Session: ${String(existingLock.sessionId || '').slice(0, 8)}...)`,
          existingSession: existingLock,
        };
      }
    }

    const newLock = {
      pid: process.pid,
      sessionId,
      timestamp: now,
      lastHeartbeat: now,
      accountId,
    };
    writeLockFile(newLock);
    currentSessionId = sessionId;
    startHeartbeat(sessionId, accountId);
    return { success: true, message: '成功获取锁' };
  }

  async function releaseLock(sessionId) {
    const owner = sessionId ?? currentSessionId;
    if (currentSessionId === owner) {
      stopHeartbeat();
      currentSessionId = null;
    }
    const existingLock = readLockFile();
    if (owner && existingLock?.sessionId === owner && existingLock.pid === process.pid) {
      removeLockFile();
    }
  }

  async function checkLockStatus() {
    const lock = readLockFile();
    if (!lock) return { locked: false, ownedByMe: false };
    const pidRunning = isProcessRunning(lock.pid);
    const notExpired = Date.now() - lock.lastHeartbeat < LOCK_TIMEOUT_MS;
    return {
      locked: pidRunning && notExpired,
      ownedByMe: lock.sessionId === currentSessionId,
      session: lock,
    };
  }

  async function forceReleaseLock() {
    removeLockFile();
    stopHeartbeat();
    currentSessionId = null;
    return true;
  }

  return {
    stateDir: dir,
    listAccountIds,
    loadAccount,
    saveAccount,
    deleteAccount,
    registerAccountId,
    unregisterAccountId,
    getLoggedInAccounts,
    logoutAccount,
    acquireLock,
    releaseLock,
    checkLockStatus,
    forceReleaseLock,
  };
}

export async function loadWeixinModules(srcDir = DEFAULT_WEIXIN_BRIDGE_SRC, { builtinFallback = true, downloadDir } = {}) {
  if (!isExternalBridgeDir(srcDir)) {
    return builtinFallback ? createBuiltinWeixinModules({ downloadDir }) : null;
  }
  const load = name => import(pathToFileURL(join(srcDir, name)).href);
  const [auth, api, lock, messaging, media, inbound, typing] = await Promise.all([
    load('weixin-auth.ts'),
    load('weixin-api.ts'),
    load('lock-manager.ts'),
    load('messaging.ts'),
    load('media.ts'),
    load('inbound.ts'),
    load('typing.ts'),
  ]);
  return { auth, api, lock, messaging, media, inbound, typing };
}

// `bridgeSrc` is accepted for backward compatibility; rendering is always built in.
export function renderQrTerminal(url, _bridgeSrc = DEFAULT_WEIXIN_BRIDGE_SRC) {
  if (!url) return null;
  try {
    return renderQrHalfBlocks(url, { ecc: 'M', margin: 2 });
  } catch {
    return null;
  }
}

function sleepAbortable(ms, signal) {
  if (!signal) return new Promise(r => setTimeout(r, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Interactive QR code login for Light Space.
 * Saves the confirmed account to `stateDir` (per-instance isolated store) or
 * to pi-weixin-bridge's default store when `stateDir` is not set.
 */
export async function runWeixinQRLogin({
  bridgeSrc = DEFAULT_WEIXIN_BRIDGE_SRC,
  stateDir = null,
  weixinModules = null,
  timeoutMs = 480000,
  signal = null,
  onStatus = () => {},
  onQRCode = () => {},
} = {}) {
  if (signal?.aborted) {
    return { connected: false, aborted: true, message: '已取消扫码登录' };
  }
  const wxModules = weixinModules || await loadWeixinModules(bridgeSrc);
  if (!wxModules?.api) {
    throw new Error(`未找到微信桥接模块：${bridgeSrc || '(内置)'}`);
  }
  const store = stateDir ? createLocalWeixinStore(stateDir) : wxModules.auth;
  if (!store) {
    throw new Error('未配置微信凭证目录（weixin.stateDir），请先运行 `lightspace setup` 初始化实例');
  }

  onStatus('start', '正在获取微信登录二维码...');
  let qrResponse = await wxModules.api.getQRCode(DEFAULT_BOT_TYPE);
  if (signal?.aborted) {
    return { connected: false, aborted: true, message: '已取消扫码登录' };
  }
  let qrcode = qrResponse.qrcode;
  let qrcodeUrl = qrResponse.qrcode_img_content || qrResponse.qrcode || '';
  if (!qrcodeUrl) {
    return { connected: false, message: '获取二维码失败：未返回二维码内容' };
  }

  onQRCode(qrcodeUrl);
  onStatus('qr_ready', '请使用微信扫描上方二维码并确认登录...');

  let currentBaseUrl = FIXED_QR_BASE_URL;
  let scannedPrinted = false;
  let qrRefreshCount = 1;
  const deadline = Date.now() + Math.max(timeoutMs, 1000);

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      return { connected: false, aborted: true, message: '已取消扫码登录' };
    }
    const statusResponse = await wxModules.api.getQRCodeStatus(qrcode, currentBaseUrl);
    if (signal?.aborted) {
      return { connected: false, aborted: true, message: '已取消扫码登录' };
    }
    switch (statusResponse.status) {
      case 'wait':
        break;
      case 'scaned':
        if (!scannedPrinted) {
          onStatus('scaned', '已扫码，请在手机微信上点击确认登录...');
          scannedPrinted = true;
        }
        break;
      case 'scaned_but_redirect':
        if (statusResponse.redirect_host) {
          currentBaseUrl = `https://${statusResponse.redirect_host}`;
          onStatus('redirect', `正在重定向到 ${statusResponse.redirect_host}...`);
        }
        break;
      case 'expired': {
        qrRefreshCount++;
        if (qrRefreshCount > MAX_QR_REFRESH_COUNT) {
          onStatus('expired', '二维码多次过期，登录失败');
          return { connected: false, message: '登录超时：二维码多次过期，请重新执行登录。' };
        }
        onStatus('refreshing', `二维码已过期，正在刷新 (${qrRefreshCount}/${MAX_QR_REFRESH_COUNT})...`);
        qrResponse = await wxModules.api.getQRCode(DEFAULT_BOT_TYPE);
        if (signal?.aborted) {
          return { connected: false, aborted: true, message: '已取消扫码登录' };
        }
        qrcode = qrResponse.qrcode;
        qrcodeUrl = qrResponse.qrcode_img_content || qrResponse.qrcode || '';
        scannedPrinted = false;
        onQRCode(qrcodeUrl);
        onStatus('refreshed', '新二维码已生成，请重新扫描...');
        break;
      }
      case 'confirmed': {
        const accountId = statusResponse.ilink_bot_id;
        if (!accountId || !statusResponse.bot_token) {
          return { connected: false, message: '登录失败：服务器未返回有效机器人凭证' };
        }
        store.saveAccount(accountId, {
          token: statusResponse.bot_token,
          baseUrl: statusResponse.baseurl ?? wxModules.api.DEFAULT_BASE_URL,
          userId: statusResponse.ilink_user_id,
        });
        store.registerAccountId(accountId);
        onStatus('confirmed', `登录成功！账号：${accountId}`);
        return {
          connected: true,
          accountId,
          userId: statusResponse.ilink_user_id,
          baseUrl: statusResponse.baseurl ?? wxModules.api.DEFAULT_BASE_URL,
          stateDir: stateDir ? resolve(stateDir) : (wxModules.auth.getStateDir?.() || null),
          message: '与微信连接成功！',
        };
      }
    }
    await sleepAbortable(1000, signal);
  }

  onStatus('timeout', '登录超时');
  return { connected: false, message: '登录超时，请重试。' };
}

export async function logoutWeixinAccount({
  bridgeSrc = DEFAULT_WEIXIN_BRIDGE_SRC,
  stateDir = null,
  accountId = null,
  weixinModules = null,
} = {}) {
  const store = stateDir
    ? createLocalWeixinStore(stateDir)
    : (weixinModules?.auth || (await loadWeixinModules(bridgeSrc))?.auth);
  if (!store) throw new Error(`未找到微信认证存储：${stateDir || bridgeSrc || '(未配置 weixin.stateDir)'}`);

  const accounts = store.getLoggedInAccounts();
  const targets = accountId
    ? accounts.filter(a => a.accountId === accountId).map(a => a.accountId)
    : accounts.map(a => a.accountId);
  for (const id of targets) {
    store.logoutAccount(id);
  }
  return { removed: targets };
}

export async function createWeixinAdapter(options = {}) {
  const log = options.log || (() => {});
  const onMessage = options.onMessage || (() => {});
  const onSystemEvent = options.onSystemEvent || (() => {});
  let stateDir = options.stateDir ? resolve(options.stateDir) : null;
  const replyTargetFile = options.replyTargetFile ? resolve(options.replyTargetFile) : null;
  const preferredAccountId = options.accountId || null;
  const loginCmdHint = options.instanceName
    ? `lightspace -i ${options.instanceName} login`
    : 'lightspace login';

  const wxModules = options.weixinModules !== undefined
    ? options.weixinModules
    : await loadWeixinModules(options.bridgeSrc || DEFAULT_WEIXIN_BRIDGE_SRC, {
        // Per-instance inbound attachment dir: instances never share /tmp/weixin-inbound.
        downloadDir: (options.stateDir || options.fallbackStateDir)
          ? join(resolve(options.stateDir || options.fallbackStateDir), 'inbound')
          : undefined,
      }).catch(err => {
        log(`加载微信桥接模块失败：${err.message}`);
        return null;
      });
  if (options.weixinModules === undefined) {
    const bridgeInfo = describeWeixinBridge(options.bridgeSrc || DEFAULT_WEIXIN_BRIDGE_SRC);
    if (bridgeInfo.kind === 'external-missing') {
      log(`weixin.bridgeSrc 目录无效（${bridgeInfo.bridgeSrc}），已改用内置微信桥接`);
    }
  }

  // Built-in bridge has no shared store: fall back to the instance's own state dir.
  if (!stateDir && wxModules?.builtin && options.fallbackStateDir) stateDir = resolve(options.fallbackStateDir);
  const localStore = stateDir ? createLocalWeixinStore(stateDir) : null;
  const authStore = localStore || wxModules?.auth || null;
  const lockStore = localStore || wxModules?.lock || null;

  const state = {
    SESSION_ID: `lightspace-${uid()}`,
    currentAccount: null,
    isConnected: false,
    toolsEnabled: false,
    runtimeActive: true,
    resettingSession: false,
    replyUserId: null,
    replyContextToken: undefined,
    updatesCursor: '',
    monitorAbortController: null,
    lastConnectError: null,
  };

  function loadPersistedReplyTarget() {
    if (!replyTargetFile || !existsSync(replyTargetFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(replyTargetFile, 'utf8'));
      if (typeof parsed?.userId === 'string' && parsed.userId.trim()) {
        state.replyUserId = parsed.userId.trim();
        state.replyContextToken = typeof parsed.contextToken === 'string' && parsed.contextToken.trim()
          ? parsed.contextToken.trim()
          : undefined;
      }
    } catch {}
  }

  function persistReplyTarget(userId, contextToken) {
    if (!replyTargetFile || !userId) return;
    try {
      atomicWriteFileSync(replyTargetFile, JSON.stringify({
        userId,
        contextToken: contextToken || null,
        updatedAt: Date.now(),
      }, null, 2), { mode: 0o600 });
    } catch {}
  }

  loadPersistedReplyTarget();

  let messaging = null;
  let typing = null;
  let inboundQueue = null;
  let pollTimer = null;
  let closed = false;
  const sentSteps = new Map(); // conversationId -> lastSentStepIndex
  const inFlightSteps = new Set(); // `${conversationId}:${stepIndex}`
  const sendRetryDelaysMs = Array.isArray(options.sendRetryDelaysMs) ? options.sendRetryDelaysMs : [400, 1200];

  function stopMonitor() {
    typing?.reset?.();
    inboundQueue?.dispose?.();
    inboundQueue = null;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    state.monitorAbortController?.abort();
    state.monitorAbortController = null;
  }

  function startMonitor() {
    if (!wxModules || !state.currentAccount?.token || !state.currentAccount?.accountId) return;
    stopMonitor();
    const account = state.currentAccount;
    const controller = new AbortController();
    state.monitorAbortController = controller;
    const signal = controller.signal;

    inboundQueue = wxModules.inbound.createInboundQueue({
      prepare: msg => wxModules.inbound.prepareInbound(msg, {
        downloadMedia: item => wxModules.media.downloadInboundMedia(item, signal),
        // agy reads local image files directly via read_file
        loadImage: async () => ({ type: 'text', text: '' }),
      }),
      deliver: message => {
        if (signal.aborted || closed) return;
        state.replyUserId = message.userId;
        state.replyContextToken = message.contextToken;
        persistReplyTarget(message.userId, message.contextToken);
        typing?.refreshTarget?.();
        const text = (message.content || [])
          .filter(c => c && c.type === 'text' && typeof c.text === 'string' && c.text.trim())
          .map(c => c.text.trim())
          .join('\n');
        if (!text) return;
        onMessage({
          id: uid().slice(0, 8),
          userId: message.userId,
          contextToken: message.contextToken,
          text,
          receivedAt: Date.now(),
        });
      },
      onError: err => log(`微信入站消息处理异常：${err?.message || err}`),
    });

    const poll = async () => {
      if (signal.aborted || closed) return;
      try {
        const resp = await wxModules.api.getUpdates({
          baseUrl: account.baseUrl ?? wxModules.api.DEFAULT_BASE_URL,
          token: account.token,
          get_updates_buf: state.updatesCursor,
          timeoutMs: 35000,
          signal,
        });
        if (signal.aborted || closed) return;
        if (typeof resp.ret === 'number' && resp.ret !== 0 && resp.errcode === -14) {
          state.isConnected = false;
          state.toolsEnabled = false;
          state.lastConnectError = '微信 Session 已过期，请重新扫码登录';
          stopMonitor();
          onSystemEvent(`⚠️ 微信 Session 已过期，请运行 \`${loginCmdHint}\` 重新扫码登录`);
          return;
        }
        if (resp.get_updates_buf) state.updatesCursor = resp.get_updates_buf;
        for (const msg of resp.msgs ?? []) inboundQueue?.enqueue(msg);
      } catch {
        // Retry transient network errors
      }
      if (!signal.aborted && !closed) {
        pollTimer = setTimeout(poll, 150);
        pollTimer.unref?.();
      }
    };
    pollTimer = setTimeout(poll, 0);
    pollTimer.unref?.();
  }

  async function connect() {
    if (!wxModules || !authStore || !lockStore) {
      state.lastConnectError = wxModules
        ? '未配置微信凭证目录（weixin.stateDir）'
        : '未找到微信桥接模块';
      return { connected: false, error: state.lastConnectError };
    }
    if (state.isConnected) {
      return { connected: true, accountId: state.currentAccount?.accountId };
    }
    const accounts = authStore.getLoggedInAccounts();
    if (!accounts?.length) {
      state.lastConnectError = `未检测到已登录的微信账号（请运行 \`${loginCmdHint}\` 扫码绑定）`;
      return { connected: false, error: state.lastConnectError };
    }
    const account = preferredAccountId
      ? accounts.find(a => a.accountId === preferredAccountId)
      : accounts[0];
    if (!account) {
      state.lastConnectError = `未找到指定微信账号 ${preferredAccountId}（请运行 \`${loginCmdHint}\` 扫码绑定）`;
      return { connected: false, error: state.lastConnectError };
    }
    const lockRes = await lockStore.acquireLock(state.SESSION_ID, account.accountId);
    if (!lockRes.success) {
      state.lastConnectError = lockRes.message;
      return { connected: false, error: lockRes.message };
    }
    state.currentAccount = account;
    state.isConnected = true;
    state.toolsEnabled = true;
    state.lastConnectError = null;
    messaging = wxModules.messaging.createMessaging(state);
    typing = wxModules.typing.createTyping(state);
    startMonitor();
    log(`微信已连接 (${account.accountId})`);
    return { connected: true, accountId: account.accountId };
  }

  async function disconnect() {
    stopMonitor();
    state.isConnected = false;
    state.toolsEnabled = false;
    state.currentAccount = null;
    if (lockStore) await lockStore.releaseLock(state.SESSION_ID).catch(() => {});
    return { connected: false };
  }

  function resolveReplyTarget() {
    const userId = state.replyUserId || state.currentAccount?.userId || null;
    const contextToken = state.replyUserId ? state.replyContextToken : undefined;
    return { userId, contextToken };
  }

  async function status() {
    const accounts = authStore ? authStore.getLoggedInAccounts() : [];
    const lock = lockStore ? await lockStore.checkLockStatus() : { locked: false, ownedByMe: false };
    const target = resolveReplyTarget();
    return {
      available: !!wxModules,
      bridge: wxModules ? (wxModules.builtin ? 'builtin' : 'external') : null,
      connected: state.isConnected,
      accountId: state.currentAccount?.accountId || null,
      accountIds: accounts.map(a => a.accountId),
      loggedInAccounts: accounts.length,
      stateDir: stateDir || (wxModules?.auth?.getStateDir?.() ?? null),
      inboundDir: wxModules?.media?.downloadDir || null,
      hasReplyTarget: !!target.userId,
      lock,
      lastError: state.lastConnectError,
    };
  }

  async function sendText(text, { conversationId, stepIndex, replyTarget } = {}) {
    const cleaned = typeof text === 'string' ? stripMarkdownForWeixin(text) : '';
    if (!cleaned) return { sent: false, reason: 'empty' };
    if (!state.isConnected || !messaging) return { sent: false, reason: 'not_connected' };
    const initialTarget = replyTarget || resolveReplyTarget();
    if (!initialTarget.userId) return { sent: false, reason: 'no_reply_target' };
    const hasStepKey = Boolean(conversationId && Number.isInteger(stepIndex));
    const stepKey = hasStepKey ? `${conversationId}:${stepIndex}` : null;
    if (hasStepKey) {
      const last = sentSteps.get(conversationId) ?? -1;
      if (stepIndex <= last || inFlightSteps.has(stepKey)) return { sent: false, reason: 'duplicate' };
      inFlightSteps.add(stepKey);
    }
    try {
      const maxAttempts = 1 + sendRetryDelaysMs.length;
      let lastErr = null;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (!state.isConnected || !messaging) return { sent: false, reason: 'not_connected' };
        const target = replyTarget || resolveReplyTarget();
        if (!target.userId) return { sent: false, reason: 'no_reply_target' };
        try {
          await messaging.sendTextMessage(target.userId, cleaned, target.contextToken);
          if (hasStepKey) sentSteps.set(conversationId, stepIndex);
          return { sent: true, attempts: attempt + 1 };
        } catch (err) {
          lastErr = err;
          if (attempt < sendRetryDelaysMs.length) {
            const delay = Math.max(0, Number(sendRetryDelaysMs[attempt]) || 0);
            log(`微信文本发送失败（第 ${attempt + 1}/${maxAttempts} 次），${delay}ms 后重试：${err?.message || err}`);
            if (delay > 0) await new Promise(r => setTimeout(r, delay));
          }
        }
      }
      throw lastErr;
    } finally {
      if (stepKey) inFlightSteps.delete(stepKey);
    }
  }

  async function sendFile(filePath) {
    if (!state.isConnected || !messaging) throw new Error('未连接微信，请先调用 weixin_status(action="connect")');
    const target = resolveReplyTarget();
    if (!target.userId) throw new Error('无法确定微信接收者，请先让微信用户发一条消息');
    const clean = typeof filePath === 'string' ? filePath.trim() : '';
    if (!clean) throw new Error('必须提供本地文件绝对路径 path');
    const res = await messaging.sendFileMessage(clean, target.userId, target.contextToken);
    return { sent: true, message: res };
  }

  function setTyping(running) {
    typing?.setRunning?.(!!running);
  }

  function setReplyTargetForTest(userId, contextToken = 'test-ctx') {
    state.replyUserId = userId;
    state.replyContextToken = contextToken;
  }

  async function close() {
    if (closed) return;
    closed = true;
    state.runtimeActive = false;
    await disconnect();
    await typing?.whenIdle?.().catch(() => {});
  }

  return {
    connect,
    disconnect,
    status,
    sendText,
    sendFile,
    setTyping,
    setReplyTargetForTest,
    close,
  };
}
