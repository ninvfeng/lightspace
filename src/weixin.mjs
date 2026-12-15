import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWriteFileSync, privateDir, uid } from './runtime.mjs';

export const DEFAULT_WEIXIN_BRIDGE_SRC = process.env.LIGHTSPACE_WEIXIN_BRIDGE || '';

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

export async function loadWeixinModules(srcDir = DEFAULT_WEIXIN_BRIDGE_SRC) {
  if (!srcDir || !existsSync(join(srcDir, 'weixin-auth.ts'))) return null;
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

export function renderQrTerminal(url, bridgeSrc = DEFAULT_WEIXIN_BRIDGE_SRC) {
  if (!url) return null;
  const candidates = [
    join(dirname(bridgeSrc), 'node_modules', 'qrcode-terminal', 'lib', 'main.js'),
    join(dirname(bridgeSrc), 'node_modules', 'qrcode-terminal'),
  ];
  const req = createRequire(import.meta.url);
  for (const modPath of candidates) {
    if (!existsSync(modPath)) continue;
    try {
      const qrcodeTerminal = req(modPath);
      let rendered = '';
      qrcodeTerminal.generate(url, { small: true }, qr => { rendered = qr; });
      if (rendered) return rendered;
    } catch {}
  }
  return null;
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
    throw new Error(`未找到 pi-weixin-bridge 模块：${bridgeSrc}`);
  }
  const store = stateDir ? createLocalWeixinStore(stateDir) : wxModules.auth;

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
  if (!store) throw new Error(`未找到微信认证存储：${stateDir || bridgeSrc}`);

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
  const stateDir = options.stateDir ? resolve(options.stateDir) : null;
  const replyTargetFile = options.replyTargetFile ? resolve(options.replyTargetFile) : null;
  const preferredAccountId = options.accountId || null;
  const loginCmdHint = options.instanceName
    ? `lightspace -i ${options.instanceName} login`
    : 'lightspace login';

  const wxModules = options.weixinModules !== undefined
    ? options.weixinModules
    : await loadWeixinModules(options.bridgeSrc || DEFAULT_WEIXIN_BRIDGE_SRC).catch(err => {
        log(`加载 pi-weixin-bridge 失败：${err.message}`);
        return null;
      });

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
      state.lastConnectError = '未找到 pi-weixin-bridge 模块';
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
      connected: state.isConnected,
      accountId: state.currentAccount?.accountId || null,
      accountIds: accounts.map(a => a.accountId),
      loggedInAccounts: accounts.length,
      stateDir: stateDir || (wxModules?.auth?.getStateDir?.() ?? null),
      hasReplyTarget: !!target.userId,
      lock,
      lastError: state.lastConnectError,
    };
  }

  async function sendText(text, { conversationId, stepIndex, replyTarget } = {}) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) return { sent: false, reason: 'empty' };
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
          await messaging.sendTextMessage(target.userId, trimmed, target.contextToken);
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
