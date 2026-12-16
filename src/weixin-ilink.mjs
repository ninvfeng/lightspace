// Built-in Weixin (ClawBot / iLink) bridge for Light Space — zero npm dependencies.
//
// Ported (TypeScript → plain ESM) from pi-weixin-bridge by fyc09, MIT License:
//   https://github.com/fyc09/pi-weixin-bridge  (see THIRD_PARTY_NOTICES.md)
// which in turn references huang-x-h/pi-weixinbot (MIT) for the iLink protocol/login flow,
// and uses Tencent's official ClawBot / iLink bot API.
//
// Exposes the same module shape Light Space expects from an external `weixin.bridgeSrc`:
//   { api, messaging, media, inbound, typing }
// so `weixin.bridgeSrc` becomes an optional override instead of a hard requirement.
// Credentials & the exclusive session lock live in Light Space's per-instance store
// (`createLocalWeixinStore` in weixin.mjs), never in a shared global directory.
import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35000;
const DEFAULT_API_TIMEOUT_MS = 15000;
const DEFAULT_CONFIG_TIMEOUT_MS = 10000;
const CHANNEL_VERSION = '1.0.0';
const ILINK_APP_ID = '';

export const TypingStatus = { TYPING: 1, CANCEL: 2 };

// ─── HTTP API ────────────────────────────────────────────────────────────────

export class ApiError extends Error {
  constructor({ code, message, errcode, errmsg }) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.errcode = errcode;
    this.errmsg = errmsg;
  }

  get display() {
    return `错误码 ${this.code}：${this.message}`;
  }
}

function parseApiError(response, httpStatus, rawText) {
  let errcode;
  let errmsg;
  if (response && typeof response === 'object') {
    errcode = response.errcode ?? response.ret;
    errmsg = response.errmsg;
  }
  if (errcode === undefined) {
    const m = rawText.match(/"errcode"\s*:\s*(-?\d+)/);
    if (m) errcode = parseInt(m[1], 10);
  }
  if (errmsg === undefined) {
    const m = rawText.match(/"errmsg"\s*:\s*"([^"]+)"/);
    if (m) errmsg = m[1];
  }
  return {
    code: errcode !== undefined ? String(errcode) : String(httpStatus),
    message: errmsg || rawText.slice(0, 200) || `HTTP ${httpStatus}`,
    errcode,
    errmsg,
  };
}

const baseInfo = () => ({ channel_version: CHANNEL_VERSION });
const withSlash = url => (url.endsWith('/') ? url : `${url}/`);

function randomWechatUin() {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), 'utf-8').toString('base64');
}

function commonHeaders() {
  return {
    'Content-Type': 'application/json',
    'iLink-App-Id': ILINK_APP_ID,
    'X-WECHAT-UIN': randomWechatUin(),
  };
}

/**
 * Create an iLink HTTP API bound to a `fetch` implementation (injectable for tests).
 */
export function createIlinkApi({ fetchImpl = globalThis.fetch } = {}) {
  async function request({ method, baseUrl, endpoint, body, token, timeoutMs, signal }) {
    const url = new URL(endpoint, withSlash(baseUrl));
    const headers = commonHeaders();
    if (method === 'POST') {
      headers.AuthorizationType = 'ilink_bot_token';
      if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
      headers['Content-Length'] = String(Buffer.byteLength(body, 'utf-8'));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? DEFAULT_API_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url.toString(), {
        method,
        headers,
        ...(method === 'POST' ? { body } : {}),
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        let json = {};
        try { json = JSON.parse(text); } catch {}
        throw new ApiError(parseApiError(json, res.status, text));
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  const post = (endpoint, payload, { baseUrl, token, timeoutMs, signal } = {}) => request({
    method: 'POST',
    baseUrl,
    endpoint,
    body: JSON.stringify({ ...payload, base_info: baseInfo() }),
    token,
    timeoutMs,
    signal,
  });

  async function getUpdates({ baseUrl, token, get_updates_buf, timeoutMs, signal }) {
    try {
      const raw = await post('ilink/bot/getupdates', { get_updates_buf: get_updates_buf ?? '' }, {
        baseUrl, token, timeoutMs: timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS, signal,
      });
      return JSON.parse(raw);
    } catch (err) {
      // Long-poll timeout is normal: return an empty batch so the caller simply polls again.
      if (err?.name === 'AbortError') return { ret: 0, msgs: [], get_updates_buf };
      throw err;
    }
  }

  async function sendRawMessage({ baseUrl, token, to, clientId, contextToken, itemList }) {
    await post('ilink/bot/sendmessage', {
      msg: {
        from_user_id: '',
        to_user_id: to,
        client_id: clientId,
        message_type: 2, // BOT
        message_state: 2, // FINISH
        item_list: itemList,
        context_token: contextToken ?? undefined,
      },
    }, { baseUrl, token, timeoutMs: DEFAULT_API_TIMEOUT_MS });
  }

  async function sendMessage({ text, ...rest }) {
    await sendRawMessage({ ...rest, itemList: text ? [{ type: 1, text_item: { text } }] : [] });
  }

  async function getUploadUrl({ baseUrl, token, ...params }) {
    const raw = await post('ilink/bot/getuploadurl', params, { baseUrl, token, timeoutMs: DEFAULT_API_TIMEOUT_MS });
    return JSON.parse(raw);
  }

  async function getConfig({ baseUrl, token, ilinkUserId, contextToken }) {
    const raw = await post('ilink/bot/getconfig', {
      ilink_user_id: ilinkUserId,
      context_token: contextToken,
    }, { baseUrl, token, timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS });
    return JSON.parse(raw);
  }

  async function sendTyping({ baseUrl, token, ilinkUserId, typingTicket, status }) {
    const raw = await post('ilink/bot/sendtyping', {
      ilink_user_id: ilinkUserId,
      typing_ticket: typingTicket,
      status,
    }, { baseUrl, token, timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS });
    const response = JSON.parse(raw);
    if ((typeof response.ret === 'number' && response.ret !== 0)
      || (typeof response.errcode === 'number' && response.errcode !== 0)) {
      throw new ApiError(parseApiError(response, 200, raw));
    }
  }

  async function getQRCode(botType = '3') {
    const raw = await request({
      method: 'GET',
      baseUrl: DEFAULT_BASE_URL,
      endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
      timeoutMs: 30000,
    });
    return JSON.parse(raw);
  }

  async function getQRCodeStatus(qrcode, baseUrl = DEFAULT_BASE_URL) {
    const raw = await request({
      method: 'GET',
      baseUrl,
      endpoint: `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
      timeoutMs: 35000,
    });
    return JSON.parse(raw);
  }

  return {
    DEFAULT_BASE_URL,
    CDN_BASE_URL,
    getUpdates,
    sendMessage,
    sendRawMessage,
    getUploadUrl,
    getConfig,
    sendTyping,
    getQRCode,
    getQRCodeStatus,
  };
}

// ─── Text helpers ────────────────────────────────────────────────────────────

export function generateClientId() {
  return `lightspace-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`;
}

/** Extract the text body of an inbound message (text, quoted text, or voice transcription). */
export function extractTextBody(itemList) {
  if (!itemList?.length) return '';
  for (const item of itemList) {
    if (item.type === 1 && item.text_item?.text != null) {
      let text = String(item.text_item.text);
      const ref = item.ref_msg;
      if (ref?.message_item?.type === 1 && ref.message_item.text_item?.text) {
        text = `[引用: ${ref.message_item.text_item.text}]\n${text}`;
      }
      return text;
    }
    if (item.type === 3 && item.voice_item?.text) return item.voice_item.text;
  }
  return '';
}

// ─── Media (AES-128-ECB + PKCS7 via Weixin CDN) ─────────────────────────────

export function parseAesKey(aesKeyBase64) {
  const decoded = Buffer.from(aesKeyBase64, 'base64');
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32) return Buffer.from(decoded.toString('ascii'), 'hex');
  return decoded;
}

export function detectExt(data) {
  const h = data.toString('hex', 0, Math.min(data.length, 16)).toUpperCase();
  if (h.startsWith('FFD8FF')) return '.jpg';
  if (h.startsWith('89504E47')) return '.png';
  if (h.startsWith('47494638')) return '.gif';
  if (h.startsWith('52494646') && h.includes('57454250')) return '.webp';
  if (h.startsWith('424D')) return '.bmp';
  if (h.startsWith('000000') && h.includes('66747970')) return '.mp4';
  if (h.startsWith('000000') && h.includes('6D6F6F76')) return '.mov';
  return '';
}

export function aesEcbEncrypt(buf, key) {
  const padLen = 16 - (buf.length % 16);
  const padded = Buffer.concat([buf, Buffer.alloc(padLen, padLen)]);
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

export function aesEcbDecrypt(buf, key) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  decipher.setAutoPadding(false);
  const out = Buffer.concat([decipher.update(buf), decipher.final()]);
  const padLen = out[out.length - 1];
  return padLen > 0 && padLen <= 16 ? out.subarray(0, out.length - padLen) : out;
}

/**
 * Reduce an untrusted remote filename to a single safe path segment:
 * strips directories (both `/` and `\\`), control chars and reserved characters,
 * rejects `.` / `..` / dot-only names, and caps the length. Returns '' when nothing usable remains.
 */
export function sanitizeFileName(name) {
  const last = String(name ?? '').split(/[\\/]/).pop() || '';
  const cleaned = last
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^\.+/, '');
  if (!cleaned || /^\.*$/.test(cleaned)) return '';
  return cleaned.slice(-120);
}

const MEDIA_KEYS = { 2: 'image_item', 3: 'voice_item', 4: 'file_item', 5: 'video_item' };

export function createMedia({ fetchImpl = globalThis.fetch, downloadDir = join(tmpdir(), 'weixin-inbound') } = {}) {
  /** Download & decrypt an inbound attachment into a temp dir; returns the local path or null. */
  async function downloadInboundMedia(item, signal) {
    const key = MEDIA_KEYS[item?.type];
    if (!key) return null;
    const sub = item[key];
    if (!sub?.media?.encrypt_query_param) return null;
    const url = `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(sub.media.encrypt_query_param)}`;
    const timeout = AbortSignal.timeout(30_000);
    const resp = await fetchImpl(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!resp.ok) return null;
    const encrypted = Buffer.from(await resp.arrayBuffer());
    const aesKey = sub.aeskey
      ? Buffer.from(sub.aeskey, 'hex')
      : (sub.media?.aes_key ? parseAesKey(sub.media.aes_key) : null);
    if (!aesKey) return null;
    const decrypted = aesEcbDecrypt(encrypted, aesKey);

    let ext = '';
    if (item.type === 3) ext = '.silk';
    else if (item.type === 2 || item.type === 5) ext = detectExt(decrypted);
    const safe = sanitizeFileName(sub.file_name);
    const named = safe ? (safe.includes('.') || !ext ? safe : safe + ext) : `file${ext}`;
    // Unique prefix: two attachments both called image.jpg never overwrite each other.
    const saveName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${named}`;
    mkdirSync(downloadDir, { recursive: true, mode: 0o700 });
    const savePath = join(downloadDir, saveName);
    writeFileSync(savePath, decrypted, { mode: 0o600 });
    return savePath;
  }

  return { downloadInboundMedia, detectExt, parseAesKey, downloadDir };
}

// ─── Messaging (text / file / image / video) ────────────────────────────────

const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'];
const VIDEO_EXTS = ['.mp4', '.mov', '.avi', '.mkv', '.webm', '.flv', '.wmv'];

export function createMessagingFactory(api, { fetchImpl = globalThis.fetch } = {}) {
  return function createMessaging(state) {
    const account = () => {
      if (!state.currentAccount?.token) throw new Error('未登录微信，请先登录');
      return { baseUrl: state.currentAccount.baseUrl ?? DEFAULT_BASE_URL, token: state.currentAccount.token };
    };

    async function sendTextMessage(to, text, contextToken) {
      await api.sendMessage({ ...account(), to, text, clientId: generateClientId(), contextToken });
    }

    async function sendFileMessage(filePath, to, contextToken) {
      const acc = account();
      if (!existsSync(filePath)) throw new Error(`文件不存在: ${filePath}`);
      const buf = readFileSync(filePath);
      const rawsize = buf.length;
      const rawfilemd5 = crypto.createHash('md5').update(buf).digest('hex');
      const aesKey = crypto.randomBytes(16);
      const aesKeyHex = aesKey.toString('hex');
      const name = basename(filePath);
      const ext = extname(filePath).toLowerCase();
      // item_list type: 2=image, 4=file, 5=video; upload media_type: 1=IMAGE, 2=VIDEO, 3=FILE
      const itemType = IMAGE_EXTS.includes(ext) ? 2 : VIDEO_EXTS.includes(ext) ? 5 : 4;
      const uploadMediaType = itemType === 2 ? 1 : itemType === 5 ? 2 : 3;
      const encrypted = aesEcbEncrypt(buf, aesKey);
      const filekey = crypto.randomBytes(16).toString('hex');

      const uploadResp = await api.getUploadUrl({
        ...acc,
        filekey,
        media_type: uploadMediaType,
        to_user_id: to,
        rawsize,
        rawfilemd5,
        filesize: encrypted.length,
        no_need_thumb: true,
        aeskey: aesKeyHex,
      });
      if (uploadResp?.ret !== undefined && uploadResp.ret !== 0) {
        throw new Error(`获取上传地址失败: ${JSON.stringify(uploadResp)}`);
      }
      const cdnUrl = uploadResp.upload_full_url
        || (uploadResp.upload_param
          ? `${CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadResp.upload_param)}&filekey=${encodeURIComponent(filekey)}`
          : '');
      if (!cdnUrl) throw new Error(`获取上传地址失败: ${JSON.stringify(uploadResp)}`);

      const cdnResp = await fetchImpl(cdnUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: encrypted,
      });
      if (!cdnResp.ok) {
        const errBody = await cdnResp.text().catch(() => '');
        throw new Error(`CDN 上传失败: ${cdnResp.status} ${errBody.slice(0, 200)}`);
      }
      const media = {
        encrypt_query_param: cdnResp.headers.get('x-encrypted-param') || '',
        aes_key: Buffer.from(aesKeyHex, 'utf-8').toString('base64'), // base64(hex string)
        encrypt_type: 1,
      };
      const fileMeta = { file_name: name, file_size: rawsize, file_type: ext.replace('.', ''), file_md5: rawfilemd5, media };
      const item = itemType === 2 ? { type: 2, image_item: fileMeta }
        : itemType === 5 ? { type: 5, video_item: fileMeta }
          : { type: 4, file_item: fileMeta };
      await api.sendRawMessage({ ...acc, to, clientId: generateClientId(), contextToken, itemList: [item] });
      return `已发送 ${name} (${(rawsize / 1024).toFixed(1)} KB)`;
    }

    return { sendTextMessage, sendFileMessage };
  };
}

// ─── Inbound batching ────────────────────────────────────────────────────────

const ATTACHMENT_LABELS = { 2: '图片', 3: '语音', 4: '文件', 5: '视频' };

/** Turn one raw iLink message into `{ userId, contextToken, content[] }` (attachments → local paths). */
export async function prepareInbound(msg, deps) {
  const content = [];
  const text = extractTextBody(msg.item_list);
  if (text.trim()) content.push({ type: 'text', text });
  for (const item of msg.item_list ?? []) {
    const label = ATTACHMENT_LABELS[item.type ?? 0];
    if (!label) continue;
    let path = null;
    try { path = await deps.downloadMedia(item); } catch {}
    if (!path) {
      content.push({ type: 'text', text: `[收到${label}，但附件下载失败，请用户重新发送]` });
      continue;
    }
    content.push({ type: 'text', text: `[${label}：${path}]` });
    if (item.type === 2 && deps.loadImage) {
      try {
        content.push(await deps.loadImage(path));
      } catch {
        content.push({ type: 'text', text: '[图片未能作为附件加载，可使用 read 工具读取上述本地路径]' });
      }
    }
  }
  return { userId: msg.from_user_id ?? '', contextToken: msg.context_token, content };
}

/**
 * Batch consecutive messages from the same sender (text + attachments) into one delivery.
 * Polling keeps running while media downloads; arrival order is preserved and a batch only
 * flushes after all attachments are ready AND the quiet window (debounce) has elapsed.
 */
export function createInboundQueue({ prepare, deliver, onError, debounceMs = 1500, maxWaitMs = 5000 }) {
  const batches = [];
  let timer;
  let disposed = false;

  function schedule() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const batch = batches[0];
    if (disposed || !batch || batch.pending > 0) return;
    const dueAt = Math.min(batch.lastActivity + debounceMs, batch.createdAt + maxWaitMs);
    timer = setTimeout(() => {
      timer = undefined;
      batches.shift();
      const messages = batch.messages.filter(Boolean);
      const content = messages.flatMap(m => m.content);
      if (content.length > 0) {
        try {
          deliver({ userId: batch.userId, contextToken: messages.at(-1)?.contextToken, content });
        } catch (err) { onError?.(err); }
      }
      schedule();
    }, Math.max(0, dueAt - Date.now()));
  }

  function enqueue(msg) {
    if (disposed || msg.message_type === 2 || !msg.from_user_id || !msg.item_list?.length) return;
    const now = Date.now();
    let batch = batches.at(-1);
    if (!batch || batch.userId !== msg.from_user_id) {
      batch = { userId: msg.from_user_id, createdAt: now, lastActivity: now, pending: 0, messages: [] };
      batches.push(batch);
    }
    const target = batch;
    const index = target.messages.length;
    target.messages.push(undefined);
    target.pending++;
    target.lastActivity = now;
    schedule();
    void Promise.resolve().then(() => prepare(msg)).then(prepared => {
      if (!disposed) target.messages[index] = prepared;
    }).catch(err => {
      onError?.(err);
      if (!disposed) {
        target.messages[index] = {
          userId: msg.from_user_id,
          contextToken: msg.context_token,
          content: [{ type: 'text', text: '[微信消息附件处理失败，请用户重新发送]' }],
        };
      }
    }).finally(() => {
      target.pending--;
      target.lastActivity = Date.now();
      schedule();
    });
  }

  function dispose() {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    batches.length = 0;
  }

  return { enqueue, dispose };
}

// ─── Typing indicator (best effort, never blocks chat) ──────────────────────

export function createTypingFactory(api) {
  return function createTyping(state, deps = { getConfig: api.getConfig, sendTyping: api.sendTyping }, refreshMs = 5000) {
    let running = false;
    let waiting = false;
    let active;
    let displayed;
    let timer;
    let worker;
    let dirty = false;

    const clearTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
    const available = () => state.runtimeActive && state.isConnected && !state.resettingSession
      && !!state.currentAccount?.token && !!state.replyUserId;

    async function reconcile() {
      // Always cancel with the previous account/user/ticket, even after disconnection.
      if (displayed && (displayed.activity !== active || !available())) {
        const previous = displayed;
        displayed = undefined;
        try {
          await deps.sendTyping({ ...previous.activity.target, typingTicket: previous.ticket, status: TypingStatus.CANCEL });
        } catch {}
      }
      const activity = active;
      if (!activity || !available()) return;
      try {
        if (!activity.ticket) {
          const config = await deps.getConfig(activity.target);
          if ((config.ret !== undefined && config.ret !== 0)
            || (config.errcode !== undefined && config.errcode !== 0) || !config.typing_ticket?.trim()) return;
          activity.ticket = config.typing_ticket;
        }
        if (active !== activity || !available()) return;
        displayed = { activity, ticket: activity.ticket };
        await deps.sendTyping({ ...activity.target, typingTicket: activity.ticket, status: TypingStatus.TYPING });
      } catch {
        activity.ticket = undefined; // ticket may expire; re-fetch on the next refresh
      }
    }

    function request() {
      clearTimer();
      dirty = true;
      if (worker) return;
      worker = Promise.resolve().then(async () => {
        while (dirty) {
          dirty = false;
          await reconcile();
        }
      }).finally(() => {
        worker = undefined;
        if (active && available()) {
          timer = setTimeout(request, refreshMs);
          timer.unref?.();
        }
      });
    }

    function update() {
      if (!running || waiting || !available()) {
        if (active) { active = undefined; request(); }
        return;
      }
      const target = {
        baseUrl: state.currentAccount.baseUrl ?? DEFAULT_BASE_URL,
        token: state.currentAccount.token,
        ilinkUserId: state.replyUserId,
        contextToken: state.replyContextToken,
      };
      if (active && Object.keys(target).every(k => target[k] === active.target[k])) return;
      active = { target };
      request();
    }

    return {
      refreshTarget: update,
      setRunning(value) { running = !!value; update(); },
      setWaiting(value) { waiting = !!value; update(); },
      reset() { running = false; waiting = false; active = undefined; request(); },
      async whenIdle() { while (worker) await worker; },
    };
  };
}

/**
 * Build the full built-in bridge module set.
 * `auth` / `lock` are intentionally null: Light Space always uses its per-instance local store.
 */
export function createBuiltinWeixinModules({ fetchImpl = globalThis.fetch, downloadDir } = {}) {
  const api = createIlinkApi({ fetchImpl });
  return {
    builtin: true,
    api,
    messaging: { createMessaging: createMessagingFactory(api, { fetchImpl }) },
    media: createMedia({ fetchImpl, downloadDir }),
    inbound: { prepareInbound, createInboundQueue },
    typing: { createTyping: createTypingFactory(api) },
    auth: null,
    lock: null,
  };
}
