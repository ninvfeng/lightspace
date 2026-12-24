import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { encodeQr, renderQrHalfBlocks } from '../src/qrcode.mjs';
import {
  aesEcbDecrypt,
  aesEcbEncrypt,
  createBuiltinWeixinModules,
  createInboundQueue,
  extractTextBody,
  prepareInbound,
  sanitizeFileName,
} from '../src/weixin-ilink.mjs';
import {
  createLocalWeixinStore,
  createWeixinAdapter,
  describeWeixinBridge,
  loadWeixinModules,
  renderQrTerminal,
  resolveWeixinStateDir,
  stripMarkdownForWeixin,
} from '../src/weixin.mjs';
import { buildRouterSessionContext } from '../src/router-hook.mjs';
import { handleClaudeRouterHook } from '../src/claude-router-hook.mjs';

let tmpRoot;
before(() => { tmpRoot = mkdtempSync(join(tmpdir(), 'lightspace-wx-builtin-')); });
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Minimal fetch double: routes by URL substring, records every call. */
function createFakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    for (const [needle, handler] of routes) {
      if (url.includes(needle)) return handler(url, init, calls);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetchImpl, calls };
}
const json = (obj, { status = 200, headers = {} } = {}) => new Response(JSON.stringify(obj), { status, headers });

// Reference hash of the module matrix (ECC M, mask 3) produced by the reference qrcode.js implementation.
const GOLDEN_HASH = '6c70cbdbca13c0094ea110b24f64b74bb9032feb1257b6dcdd0bbbf3845cc942';

// ── QR ────────────────────────────────────────────────────────────────────

function readFormatBits(modules) {
  const pos = i => (i <= 5 ? [i, 8] : i === 6 ? [7, 8] : i === 7 ? [8, 8] : i === 8 ? [8, 7] : [8, 14 - i]); // [y, x]
  let bits = 0;
  for (let i = 0; i < 15; i++) {
    const [y, x] = pos(i);
    if (modules[y][x]) bits |= 1 << i;
  }
  return bits ^ 0x5412;
}

test('qrcode: matrix has finder/timing/dark-module structure, valid BCH format info and stable output', () => {
  const url = 'https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=0123456789abcdef&bot_type=3';
  const qr = encodeQr(url, { ecc: 'M', mask: 3 });
  assert.equal(qr.size, qr.version * 4 + 17);
  const m = qr.modules;
  // finder pattern centre + separator
  for (const [y, x] of [[3, 3], [3, qr.size - 4], [qr.size - 4, 3]]) assert.equal(m[y][x], true);
  assert.equal(m[7][7], false);
  // timing pattern alternates
  for (let i = 8; i < qr.size - 8; i++) assert.equal(m[6][i], i % 2 === 0);
  // dark module
  assert.equal(m[qr.size - 8][8], true);
  // format info decodes to ECC M (00) + mask 3 and is a valid BCH(15,5) codeword
  const fmt = readFormatBits(m);
  assert.equal(fmt >> 10, (0 << 3) | 3);
  let rem = fmt >> 10;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  assert.equal(fmt & 0x3ff, rem & 0x3ff);
  // Golden hash, cross-checked against the reference qrcode.js implementation for all masks.
  const bitsHash = crypto.createHash('sha256').update(m.map(r => r.map(Number).join('')).join('\n')).digest('hex');
  assert.equal(bitsHash, GOLDEN_HASH);
  // Version grows with payload; auto mask picks one deterministically
  assert.ok(encodeQr('x'.repeat(300)).version > qr.version);
  assert.deepEqual(encodeQr(url).modules, encodeQr(url).modules);
  assert.throws(() => encodeQr('x'.repeat(5000)), /过长/);
});

test('qrcode: terminal rendering uses half blocks with a quiet zone (no npm dependency)', () => {
  const art = renderQrHalfBlocks('hello', { margin: 2 });
  const lines = art.split('\n');
  const { size } = encodeQr('hello');
  assert.equal(lines.length, Math.ceil((size + 4) / 2));
  assert.ok(lines.every(l => [...l].length === size + 4));
  assert.match(lines[0], /^█+$/, 'top quiet zone is solid light');
  assert.equal(renderQrTerminal('hello'), renderQrHalfBlocks('hello', { ecc: 'M', margin: 2 }));
  assert.equal(renderQrTerminal(''), null);
});

// ── iLink API ─────────────────────────────────────────────────────────────

test('weixin-ilink: QR login endpoints are unauthenticated GETs, bot calls carry the bearer token', async () => {
  const { fetchImpl, calls } = createFakeFetch([
    ['get_bot_qrcode', () => json({ qrcode: 'q1', qrcode_img_content: 'https://qr/1' })],
    ['get_qrcode_status', () => json({ status: 'confirmed', bot_token: 't', ilink_bot_id: 'bot' })],
    ['sendmessage', () => json({ ret: 0 })],
    ['getconfig', () => json({ ret: -1, errmsg: 'bad' }, { status: 500 })],
  ]);
  const { api } = createBuiltinWeixinModules({ fetchImpl });
  assert.deepEqual(await api.getQRCode(), { qrcode: 'q1', qrcode_img_content: 'https://qr/1' });
  assert.equal(calls[0].init.method, 'GET');
  assert.match(calls[0].url, /^https:\/\/ilinkai\.weixin\.qq\.com\/ilink\/bot\/get_bot_qrcode\?bot_type=3$/);
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal((await api.getQRCodeStatus('q 1', 'https://redirect.example')).status, 'confirmed');
  assert.match(calls[1].url, /^https:\/\/redirect\.example\/ilink\/bot\/get_qrcode_status\?qrcode=q%201$/);

  await api.sendMessage({ baseUrl: 'https://ilinkai.weixin.qq.com', token: ' tok ', to: 'u1', text: 'hi', clientId: 'c1', contextToken: 'ctx' });
  const send = calls[2];
  assert.equal(send.init.headers.Authorization, 'Bearer tok');
  assert.equal(send.init.headers.AuthorizationType, 'ilink_bot_token');
  const body = JSON.parse(send.init.body);
  assert.deepEqual(body.msg.item_list, [{ type: 1, text_item: { text: 'hi' } }]);
  assert.equal(body.msg.to_user_id, 'u1');
  assert.equal(body.msg.context_token, 'ctx');
  assert.equal(body.base_info.channel_version, '1.0.0');

  await assert.rejects(api.getConfig({ baseUrl: 'https://x', token: 't', ilinkUserId: 'u' }), err => err.name === 'ApiError' && err.code === '-1' && err.message === 'bad');
});

test('weixin-ilink: long-poll timeout yields an empty batch instead of an error', async () => {
  const fetchImpl = (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const { api } = createBuiltinWeixinModules({ fetchImpl });
  const res = await api.getUpdates({ baseUrl: 'https://x', token: 't', get_updates_buf: 'cur', timeoutMs: 20 });
  assert.deepEqual(res, { ret: 0, msgs: [], get_updates_buf: 'cur' });
});

test('weixin-ilink: file upload encrypts with AES-128-ECB and inbound media decrypts with a sanitized filename', async () => {
  const file = join(tmpRoot, 'report.png');
  const content = Buffer.concat([Buffer.from('89504E470D0A1A0A', 'hex'), crypto.randomBytes(100)]);
  writeFileSync(file, content);
  let uploadReq;
  let uploaded;
  let sent;
  const { fetchImpl } = createFakeFetch([
    ['getuploadurl', (_u, init) => { uploadReq = JSON.parse(init.body); return json({ upload_full_url: 'https://cdn.example/upload?x=1' }); }],
    ['cdn.example/upload', (_u, init) => { uploaded = Buffer.from(init.body); return new Response('', { headers: { 'x-encrypted-param': 'enc-param' } }); }],
    ['sendmessage', (_u, init) => { sent = JSON.parse(init.body); return json({ ret: 0 }); }],
  ]);
  const wx = createBuiltinWeixinModules({ fetchImpl });
  const messaging = wx.messaging.createMessaging({ currentAccount: { token: 't', baseUrl: 'https://ilinkai.weixin.qq.com' } });
  assert.match(await messaging.sendFileMessage(file, 'u1', 'ctx'), /已发送 report\.png/);
  assert.equal(uploadReq.media_type, 1);
  assert.equal(uploadReq.rawsize, content.length);
  const key = Buffer.from(uploadReq.aeskey, 'hex');
  assert.deepEqual(aesEcbDecrypt(uploaded, key), content);
  const item = sent.msg.item_list[0];
  assert.equal(item.type, 2);
  assert.equal(item.image_item.media.encrypt_query_param, 'enc-param');
  assert.equal(Buffer.from(item.image_item.media.aes_key, 'base64').toString(), uploadReq.aeskey);
  await assert.rejects(messaging.sendFileMessage(join(tmpRoot, 'missing.txt'), 'u1'), /文件不存在/);
  await assert.rejects(wx.messaging.createMessaging({}).sendTextMessage('u', 'x'), /未登录微信/);

  // Inbound: decrypt, detect extension, never escape the download dir
  const dlDir = join(tmpRoot, 'inbound');
  const aesKey = crypto.randomBytes(16);
  const enc = aesEcbEncrypt(content, aesKey);
  const media = createBuiltinWeixinModules({
    fetchImpl: async () => new Response(enc),
    downloadDir: dlDir,
  }).media;
  const saved = await media.downloadInboundMedia({ type: 4, file_item: { file_name: '../../evil.bin', aeskey: aesKey.toString('hex'), media: { encrypt_query_param: 'p' } } });
  assert.equal(dirname(saved), dlDir);
  assert.match(basename(saved), /^\d+-[0-9a-f]{8}-evil\.bin$/);
  assert.deepEqual(readFileSync(saved), content);
  // Same file name twice → two distinct files, nothing overwritten
  const again = await media.downloadInboundMedia({ type: 4, file_item: { file_name: '../../evil.bin', aeskey: aesKey.toString('hex'), media: { encrypt_query_param: 'p' } } });
  assert.notEqual(again, saved);
  assert.ok(existsSync(saved) && existsSync(again));
  // Windows separators / dot-only names cannot escape either
  const win = await media.downloadInboundMedia({ type: 4, file_item: { file_name: '..\\..\\x.txt', aeskey: aesKey.toString('hex'), media: { encrypt_query_param: 'p' } } });
  assert.equal(dirname(win), dlDir);
  assert.match(basename(win), /-x\.txt$/);
  const dots = await media.downloadInboundMedia({ type: 4, file_item: { file_name: '..', aeskey: aesKey.toString('hex'), media: { encrypt_query_param: 'p' } } });
  assert.equal(dirname(dots), dlDir);
  assert.match(basename(dots), /^\d+-[0-9a-f]{8}-file$/);
  const img = await media.downloadInboundMedia({ type: 2, image_item: { media: { encrypt_query_param: 'p', aes_key: aesKey.toString('base64') } } });
  assert.match(img, /\.png$/);
  assert.equal(await media.downloadInboundMedia({ type: 9 }), null);
});

test('weixin-ilink: sanitizeFileName strips paths, control chars, reserved chars and dot-only names', () => {
  assert.equal(sanitizeFileName('../../evil.bin'), 'evil.bin');
  assert.equal(sanitizeFileName('..\\evil.bin'), 'evil.bin');
  assert.equal(sanitizeFileName('C:\\Users\\a\\report.pdf'), 'report.pdf');
  for (const bad of ['..', '.', ' .. ', '..\\..\\', '../', '', null, undefined]) {
    assert.equal(sanitizeFileName(bad), '', `rejects ${JSON.stringify(bad)}`);
  }
  assert.equal(sanitizeFileName('a\u0001b\u007f.txt'), 'ab.txt');
  assert.equal(sanitizeFileName('x:y?<z>|"*.txt'), 'x_y__z____.txt');
  assert.equal(sanitizeFileName('.hidden'), 'hidden');
  assert.ok(sanitizeFileName('a'.repeat(300) + '.txt').length <= 120);
});

test('weixin-ilink: inbound queue batches same-sender text + attachments and ignores bot echoes', async () => {
  assert.equal(extractTextBody([{ type: 1, text_item: { text: 'new' }, ref_msg: { message_item: { type: 1, text_item: { text: 'old' } } } }]), '[引用: old]\nnew');
  assert.equal(extractTextBody([{ type: 3, voice_item: { text: '语音转文字' } }]), '语音转文字');
  const delivered = [];
  const q = createInboundQueue({
    prepare: msg => prepareInbound(msg, { downloadMedia: async item => (item.type === 2 ? '/tmp/a.png' : null) }),
    deliver: m => delivered.push(m),
    debounceMs: 20,
    maxWaitMs: 200,
  });
  q.enqueue({ from_user_id: 'u1', context_token: 'c1', item_list: [{ type: 1, text_item: { text: '看下这张图' } }] });
  q.enqueue({ from_user_id: 'u1', context_token: 'c2', item_list: [{ type: 2, image_item: {} }] });
  q.enqueue({ from_user_id: 'bot', message_type: 2, item_list: [{ type: 1, text_item: { text: 'echo' } }] });
  q.enqueue({ from_user_id: 'u2', item_list: [{ type: 4, file_item: {} }] });
  await sleep(120);
  q.dispose();
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0].userId, 'u1');
  assert.equal(delivered[0].contextToken, 'c2');
  assert.deepEqual(delivered[0].content.map(c => c.text), ['看下这张图', '[图片：/tmp/a.png]']);
  assert.deepEqual(delivered[1].content.map(c => c.text), ['[收到文件，但附件下载失败，请用户重新发送]']);
});

// ── Loader & adapter on top of the built-in bridge ─────────────────────────

test('weixin: no bridgeSrc → built-in bridge; credentials stay in the instance state dir', async () => {
  const mods = await loadWeixinModules('');
  assert.equal(mods.builtin, true);
  assert.equal(await loadWeixinModules('', { builtinFallback: false }), null);
  assert.equal((await loadWeixinModules(join(tmpRoot, 'nope'))).builtin, true);
  assert.deepEqual(describeWeixinBridge(''), { kind: 'builtin', bridgeSrc: '' });
  assert.equal(describeWeixinBridge(join(tmpRoot, 'nope')).kind, 'external-missing');
  assert.equal((await loadWeixinModules('', { downloadDir: '/inst/state/weixin/inbound' })).media.downloadDir, '/inst/state/weixin/inbound');
  // Adapter without injected modules: inbound attachments live under the instance state dir
  const instState = join(tmpRoot, 'inst-a', 'weixin');
  const adapter = await createWeixinAdapter({ fallbackStateDir: instState });
  try {
    assert.equal((await adapter.status()).inboundDir, join(instState, 'inbound'));
  } finally {
    await adapter.close();
  }
  const p = { weixinState: '/inst/state/weixin' };
  assert.equal(resolveWeixinStateDir({ weixin: {} }, p), '/inst/state/weixin');
  assert.equal(resolveWeixinStateDir({ weixin: { stateDir: '/explicit' } }, p), '/explicit');
});

test('weixin: adapter over the built-in bridge connects, receives a message and replies (fake iLink)', async () => {
  const stateDir = join(tmpRoot, 'wx-state');
  const store = createLocalWeixinStore(stateDir);
  store.saveAccount('bot@im', { token: 'tok', baseUrl: 'https://ilink.example', userId: 'owner' });
  store.registerAccountId('bot@im');

  let polls = 0;
  const sent = [];
  const { fetchImpl } = createFakeFetch([
    ['getupdates', async (_u, init) => {
      polls++;
      if (polls === 1) {
        return json({ ret: 0, get_updates_buf: 'c1', msgs: [{ from_user_id: 'owner', context_token: 'ctx1', item_list: [{ type: 1, text_item: { text: '你好' } }] }] });
      }
      await sleep(30);
      if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return json({ ret: 0, msgs: [], get_updates_buf: 'c1' });
    }],
    ['sendmessage', (_u, init) => { sent.push(JSON.parse(init.body)); return json({ ret: 0 }); }],
    ['getconfig', () => json({ ret: 0, typing_ticket: '' })],
  ]);
  const received = [];
  const adapter = await createWeixinAdapter({
    weixinModules: createBuiltinWeixinModules({ fetchImpl }),
    fallbackStateDir: stateDir,
    onMessage: m => received.push(m),
    sendRetryDelaysMs: [],
  });
  try {
    assert.deepEqual(await adapter.connect(), { connected: true, accountId: 'bot@im' });
    const status = await adapter.status();
    assert.equal(status.bridge, 'builtin');
    assert.equal(status.stateDir, stateDir);
    for (let i = 0; i < 60 && !received.length; i++) await sleep(50);
    assert.equal(received.length, 1);
    assert.equal(received[0].text, '你好');
    const res = await adapter.sendText('收到');
    assert.equal(res.sent, true);
    assert.equal(sent[0].msg.to_user_id, 'owner');
    assert.equal(sent[0].msg.context_token, 'ctx1');
    assert.ok(existsSync(join(stateDir, 'session.lock')));
  } finally {
    await adapter.close();
  }
  assert.equal(existsSync(join(stateDir, 'session.lock')), false, 'lock released on close');
  assert.ok(readdirSync(join(stateDir, 'accounts')).includes('bot@im.json'));
});

// ── Claude as a first-class Router ─────────────────────────────────────────

test('claude-router-hook: SessionStart injects Router guidelines; Stop relays the final reply with a dedupe key', async () => {
  const calls = [];
  const rpcCall = async (method, params) => {
    calls.push([method, params]);
    if (method === 'status') return { projects: [{ id: 'app', cwd: '/code/app' }] };
    if (method === 'decisions_prompt') return { text: '【已拍板决定】D001' };
    return {};
  };
  const env = { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: '/tmp/x.sock' };
  const start = await handleClaudeRouterHook({ hook_event_name: 'SessionStart' }, { env, rpcCall });
  assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(start.hookSpecificOutput.additionalContext, /Light Space（轻空间）Router/);
  assert.match(start.hookSpecificOutput.additionalContext, /app\(\/code\/app\)/);
  assert.match(start.hookSpecificOutput.additionalContext, /D001/);

  const transcript = join(tmpRoot, 'claude-router.jsonl');
  writeFileSync(transcript, [
    { type: 'user', message: { role: 'user', content: '帮我看下 app' } },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-12-16T00:00:00Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', name: 'mcp__lightspace__space_send' }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: '2026-12-16T00:00:05Z', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '已派发给 app Worker' }], usage: { input_tokens: 10, output_tokens: 5 } } },
  ].map(e => JSON.stringify(e)).join('\n'));
  calls.length = 0;
  assert.equal(await handleClaudeRouterHook({ hook_event_name: 'Stop', session_id: 's1', transcript_path: transcript }, { env, rpcCall }), undefined);
  assert.equal(calls[0][0], 'router_turn_done');
  assert.equal(calls[0][1].text, '已派发给 app Worker');
  assert.equal(calls[0][1].conversationId, 's1');
  assert.equal(calls[0][1].stepIndex, 3);

  calls.length = 0;
  assert.equal(await handleClaudeRouterHook({ hook_event_name: 'SessionStart' }, { env: { LIGHTSPACE_ROLE: 'worker' }, rpcCall }), undefined);
  assert.deepEqual(calls, []);
});

// ── Weixin Markdown → plain text fallback & Router style guideline ─────────

test('weixin: stripMarkdownForWeixin cleans Markdown without harming URLs, paths, snake_case, math, globs or paragraphs', () => {
  const cases = [
    // headings & blockquotes
    ['### 标题', '标题'],
    ['## 标题 ##', '标题'],
    ['#tag 保留 #123', '#tag 保留 #123'],
    ['> 引用内容\n> > 嵌套引用\n>\n>10ms 保持不变', '引用内容\n嵌套引用\n\n>10ms 保持不变'],
    ['> ### 引用里的标题', '引用里的标题'],
    // bold / italic / inline code
    ['这是**加粗**和__下划线粗体__以及*斜体*和_下划线斜体_', '这是加粗和下划线粗体以及斜体和下划线斜体'],
    ['***重要***', '重要'],
    ['**foo *bar* baz**', 'foo bar baz'],
    ['`foo_bar_baz` 已修复', 'foo_bar_baz 已修复'],
    ['``code`` 和单反引号 `x`', 'code 和单反引号 x'],
    ['``a `b` c``', 'a `b` c'],
    ['**`service.mjs`**', 'service.mjs'],
    // links & file URLs
    ['详见 [官网](https://space.lighttools.net)', '详见 官网 https://space.lighttools.net'],
    ['[https://space.lighttools.net](https://space.lighttools.net)', 'https://space.lighttools.net'],
    ['[**官网**](https://space.lighttools.net)', '官网 https://space.lighttools.net'],
    ['**[官网](https://space.lighttools.net)**', '官网 https://space.lighttools.net'],
    ['[notes.md](file:///data/docker/my%20notes.md#L10-L20)', '/data/docker/my notes.md#L10-L20'],
    ['[维基](https://en.wikipedia.org/wiki/Foo_(bar))', '维基 https://en.wikipedia.org/wiki/Foo_(bar)'],
    ['[doc](https://example.com/a__b__/index.html)', 'doc https://example.com/a__b__/index.html'],
    // tables
    ['| 项目 | 状态 |\n| --- | --- |\n| **pinmark** | 已上线 |\n| lightspace | __进行中__ |', '项目 | 状态\npinmark | 已上线\nlightspace | 进行中'],
    ['项目 | 状态\n--- | ---\nA | B', '项目 | 状态\nA | B'],
    ['| :--- | :---: | ---: |', ''],
    ['| - | - |', '- | -'],
    // fenced code blocks preserve internals
    ['说明：\n```js\nconst x = a * b;\n# keep comment\nfoo_bar_baz\n```', '说明：\nconst x = a * b;\n# keep comment\nfoo_bar_baz'],
    ['说明：\n```\nconst y = 2**3;\n```', '说明：\nconst y = 2**3;'],
    // non-corruption guards
    ['普通 URL：https://example.com/a__b__/c?x=1&y=2，还有 **https://example.com/z_1**', '普通 URL：https://example.com/a__b__/c?x=1&y=2，还有 https://example.com/z_1'],
    ['变量 foo_bar_baz、foo__bar__baz、__init__.py、/data/my_dir/file_name.mjs', '变量 foo_bar_baz、foo__bar__baz、__init__.py、/data/my_dir/file_name.mjs'],
    ['数学：2 * 3 = 6，2*3 + 4*5 = 26，2**3 + 4**5', '数学：2 * 3 = 6，2*3 + 4*5 = 26，2**3 + 4**5'],
    ['通配符：*.mjs 和 *.cjs，以及 src/*.js', '通配符：*.mjs 和 *.cjs，以及 src/*.js'],
    ['派发模型：app → agy/gemini-pro | web → codex/gpt-5\n\n上下文16k | 2h39m 21% | 5d22h 21%', '派发模型：app → agy/gemini-pro | web → codex/gpt-5\n\n上下文16k | 2h39m 21% | 5d22h 21%'],
    ['第一段\n\n第二段\n\n第三段', '第一段\n\n第二段\n\n第三段'],
    ['arr[i](x) 不是链接', 'arr[i](x) 不是链接'],
    ['```', ''],
  ];

  for (const [input, expected] of cases) {
    const once = stripMarkdownForWeixin(input);
    assert.equal(once, expected, `input: ${JSON.stringify(input)}`);
    // Idempotency check (skip inputs that embed Markdown inside stripped code fences/double backticks).
    if (!input.includes('# keep comment') && input !== '``a `b` c``') {
      assert.equal(stripMarkdownForWeixin(once), once, `idempotent: ${JSON.stringify(input)}`);
    }
  }
});

test('weixin: sendText applies stripMarkdownForWeixin and skips markdown-only empty output', async () => {
  const sent = [];
  const stateDir = join(tmpRoot, 'wx-strip-state');
  const store = createLocalWeixinStore(stateDir);
  store.saveAccount('bot@im', { token: 'tok', baseUrl: 'https://ilink.example', userId: 'owner' });
  store.registerAccountId('bot@im');
  const { fetchImpl } = createFakeFetch([
    ['getupdates', async (_u, init) => {
      await sleep(30);
      if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return json({ ret: 0, msgs: [], get_updates_buf: '' });
    }],
    ['sendmessage', (_u, init) => { sent.push(JSON.parse(init.body)); return json({ ret: 0 }); }],
  ]);
  const adapter = await createWeixinAdapter({
    weixinModules: createBuiltinWeixinModules({ fetchImpl }),
    fallbackStateDir: stateDir,
    sendRetryDelaysMs: [],
  });
  try {
    await adapter.connect();
    adapter.setReplyTargetForTest('owner', 'ctx1');
    assert.deepEqual(await adapter.sendText('| --- | --- |'), { sent: false, reason: 'empty' });
    const res = await adapter.sendText('### 完成\n\n已修复 `foo_bar_baz`，见 [详情](https://example.com)');
    assert.equal(res.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].msg.item_list[0].text_item.text, '完成\n\n已修复 foo_bar_baz，见 详情 https://example.com');
  } finally {
    await adapter.close();
  }
});

test('router-hook: ROUTER_GUIDELINES includes concise plain-text Weixin reply style', async () => {
  const ctx = await buildRouterSessionContext({ rpcCall: async () => null });
  assert.match(ctx, /微信回复风格/);
  assert.match(ctx, /纯文本/);
  assert.match(ctx, /不使用 Markdown/);
});
