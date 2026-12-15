import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, afterEach, before } from 'node:test';
import {
  computeNextRun,
  createScheduleManager,
  detectImageFormat,
  getZonedParts,
  parseCronExpression,
} from '../src/schedules.mjs';
import { rpcCall } from '../src/client.mjs';
import { buildScheduleDetail, computeLayout, displayWidth, hitTestPanel, nextPanelFocus, renderPanelFrame, schedulePanelCommand, stripAnsi } from '../src/panel.mjs';
import { handleMcpRequest, ROUTER_MCP_TOOLS } from '../src/mcp-server.mjs';
import { startLightspaceService as rawStartLightspaceService } from '../src/service.mjs';

const ISOLATED_ENV_KEYS = [
  'LIGHTSPACE_STATE',
  'LIGHTSPACE_CONFIG',
  'LIGHTSPACE_HOME',
  'LIGHTSPACE_INSTANCE',
  'LIGHTSPACE_SUPERVISED',
  'LIGHTSPACE_SUPERVISOR_PID',
];
const savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map(k => [k, process.env[k]]));
const activeServices = new Set();

async function startLightspaceService(opts = {}) {
  const svc = await rawStartLightspaceService({ warmCapabilities: false, ...opts });
  activeServices.add(svc);
  const origClose = svc.close.bind(svc);
  svc.close = async (...args) => {
    activeServices.delete(svc);
    return origClose(...args);
  };
  return svc;
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'lightspace-sched-test-'));
before(() => {
  for (const k of ISOLATED_ENV_KEYS) delete process.env[k];
  process.env.LIGHTSPACE_STATE = join(tmpRoot, 'state');
});
afterEach(async () => {
  for (const svc of [...activeServices]) {
    await svc.close().catch(() => {});
  }
});
after(() => {
  for (const k of ISOLATED_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

const VALID_JPG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
]);

test('parseCronExpression parses standard 5-field cron expressions and rejects invalid ones', () => {
  const daily7 = parseCronExpression('0 7 * * *');
  assert.deepEqual([...daily7.minute.values], [0]);
  assert.deepEqual([...daily7.hour.values], [7]);
  assert.equal(daily7.dayOfMonth.wildcard, true);
  assert.equal(daily7.dayOfWeek.wildcard, true);

  const stepRange = parseCronExpression('*/15 9-17/2 1,15 JAN-MAR MON-FRI');
  assert.deepEqual([...stepRange.minute.values], [0, 15, 30, 45]);
  assert.deepEqual([...stepRange.hour.values], [9, 11, 13, 15, 17]);
  assert.deepEqual([...stepRange.dayOfMonth.values], [1, 15]);
  assert.deepEqual([...stepRange.month.values], [1, 2, 3]);
  assert.deepEqual([...stepRange.dayOfWeek.values], [1, 2, 3, 4, 5]);

  const sun7 = parseCronExpression('30 8 * * 7');
  assert.deepEqual([...sun7.dayOfWeek.values], [0]);

  assert.throws(() => parseCronExpression('0 7 * *'), /5 位 cron/);
  assert.throws(() => parseCronExpression('60 7 * * *'), /超出范围/);
  assert.throws(() => parseCronExpression('0 24 * * *'), /超出范围/);
  assert.throws(() => parseCronExpression('*/0 * * * *'), /非法步长/);
});

test('computeNextRun accurately calculates Asia/Shanghai and UTC schedules', () => {
  // 2026-12-01 06:30:00+08:00 == 2026-11-30T22:30:00Z
  const beforeSeven = Date.parse('2026-11-30T22:30:00Z');
  const nextSameDay = computeNextRun('0 7 * * *', 'Asia/Shanghai', beforeSeven);
  assert.equal(nextSameDay, Date.parse('2026-11-30T23:00:00Z'));
  const z1 = getZonedParts(nextSameDay, 'Asia/Shanghai');
  assert.equal(z1.slotKey, '2026-12-01 07:00');

  // At exactly 07:00:00+08:00, next run must be tomorrow 07:00:00+08:00
  const atSeven = Date.parse('2026-11-30T23:00:00Z');
  const nextTomorrow = computeNextRun('0 7 * * *', 'Asia/Shanghai', atSeven);
  assert.equal(nextTomorrow, Date.parse('2026-12-01T23:00:00Z'));
  const z2 = getZonedParts(nextTomorrow, 'Asia/Shanghai');
  assert.equal(z2.slotKey, '2026-12-02 07:00');

  // Same cron in UTC should fire at 07:00 UTC
  const nextUtc = computeNextRun('0 7 * * *', 'UTC', Date.parse('2026-12-01T06:15:00Z'));
  assert.equal(nextUtc, Date.parse('2026-12-01T07:00:00Z'));

  assert.throws(() => computeNextRun('0 7 * * *', 'Invalid/Zone', beforeSeven), /无效时区/);
});

test('detectImageFormat recognizes PNG and JPEG magic bytes and rejects non-images', () => {
  assert.deepEqual(detectImageFormat(VALID_PNG), { ext: '.png', mime: 'image/png' });
  assert.deepEqual(detectImageFormat(VALID_JPG), { ext: '.jpg', mime: 'image/jpeg' });
  assert.equal(detectImageFormat(Buffer.from('<html><body>502 Bad Gateway</body></html>')), null);
  assert.equal(detectImageFormat(Buffer.from('tiny')), null);
});

test('schedule store seeds custom preset once and preserves deletion across restarts', () => {
  const file = join(tmpRoot, 'preset-schedules.json');
  const samplePresets = [
    {
      presetKey: 'morning-brief',
      name: '每日早报推送',
      cron: '0 7 * * *',
      timezone: 'Asia/Shanghai',
      enabled: true,
      action: {
        type: 'weixin_image',
        url: 'https://example.com/brief.png',
        timeoutMs: 120_000,
        retries: 1,
        retryDelayMs: 5_000,
        caption: '早安，今日简报已送达',
        detailUrl: 'https://example.com',
      },
    },
  ];
  const mgr1 = createScheduleManager({ filePath: file, presets: samplePresets });
  const list1 = mgr1.list();
  assert.equal(list1.length, 1);
  assert.equal(list1[0].name, '每日早报推送');
  assert.equal(list1[0].cron, '0 7 * * *');
  assert.equal(list1[0].timezone, 'Asia/Shanghai');
  assert.equal(list1[0].enabled, true);
  assert.equal(list1[0].action.type, 'weixin_image');
  assert.equal(list1[0].action.url, 'https://example.com/brief.png');
  assert.equal(list1[0].action.timeoutMs, 120_000);
  assert.equal(list1[0].action.retries, 1);
  assert.ok(typeof list1[0].nextRunAt === 'number');

  // Delete preset and reload: should not resurrect
  mgr1.remove(list1[0].id);
  assert.equal(mgr1.count(), 0);

  const mgr2 = createScheduleManager({ filePath: file, presets: samplePresets });
  assert.equal(mgr2.count(), 0);
});

test('weixin_image action validates image, retries once on failure, and delivers via Weixin', async () => {
  const file = join(tmpRoot, 'weixin-image-schedules.json');
  let fetchCalls = 0;
  const sentFiles = [];
  const sentTexts = [];

  const mgr = createScheduleManager({
    filePath: file,
    seedPresets: false,
    fetch: async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return {
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          headers: new Headers({ 'content-type': 'text/plain' }),
          arrayBuffer: async () => Buffer.from('busy'),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'image/png' }),
        arrayBuffer: async () => VALID_PNG,
      };
    },
    sendWeixinFile: async fp => {
      assert.equal(existsSync(fp), true);
      assert.ok(fp.endsWith('.png'));
      sentFiles.push(readFileSync(fp));
      return { sent: true, message: 'mock-sent' };
    },
    sendWeixinText: async text => {
      sentTexts.push(text);
      return { sent: true };
    },
  });

  const s = mgr.add({
    name: '测试晨报',
    cron: '0 7 * * *',
    timezone: 'Asia/Shanghai',
    action: {
      type: 'weixin_image',
      url: 'https://news.lighttools.net/today.png',
      timeoutMs: 10_000,
      retries: 1,
      retryDelayMs: 10,
      caption: '早安晨报',
      detailUrl: 'https://news.lighttools.net',
    },
  });

  const res = await mgr.runNow(s.id);
  assert.equal(res.ok, true);
  assert.equal(fetchCalls, 2);
  assert.equal(sentFiles.length, 1);
  assert.equal(Buffer.compare(sentFiles[0], VALID_PNG), 0);
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0], /早安晨报/);
  assert.match(sentTexts[0], /https:\/\/news\.lighttools\.net/);
  assert.equal(res.schedule.lastStatus, 'succeeded');
  assert.equal(res.schedule.history.length, 1);

  // Non-image HTML response should fail cleanly without calling sendWeixinFile
  const badMgr = createScheduleManager({
    filePath: join(tmpRoot, 'bad-image.json'),
    seedPresets: false,
    fetch: async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/html' }),
      arrayBuffer: async () => Buffer.from('<html>not a png</html>'),
    }),
    sendWeixinFile: async () => {
      throw new Error('should not send invalid image');
    },
  });
  const bad = badMgr.add({
    name: '坏图测试',
    cron: '0 7 * * *',
    action: { type: 'weixin_image', url: 'https://example.com/bad.png', retries: 0, retryDelayMs: 0 },
  });
  const badRes = await badMgr.runNow(bad.id);
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /不是有效的 PNG\/JPG 图片/);
  assert.equal(badRes.schedule.lastStatus, 'failed');
});

test('scheduler prevents reentrancy, deduplicates same cron minute, and supports router/worker actions', async () => {
  const file = join(tmpRoot, 'reentry-schedules.json');
  const routerInbox = [];
  const workerCalls = [];
  let releaseSlow;
  const slowGate = new Promise(r => { releaseSlow = r; });

  const mgr = createScheduleManager({
    filePath: file,
    seedPresets: false,
    enqueueRouter: item => routerInbox.push(item),
    dispatchWorker: async params => {
      workerCalls.push(params);
      await slowGate;
      return { ok: true, project: params.project, taskId: 'T999' };
    },
  });

  const sRouter = mgr.add({
    name: '每日巡检',
    cron: '0 7 * * *',
    timezone: 'Asia/Shanghai',
    action: { type: 'router', text: '汇报今日状态' },
  });
  const sWorker = mgr.add({
    name: '慢任务防重入',
    cron: '0 8 * * *',
    timezone: 'Asia/Shanghai',
    action: { type: 'worker', project: 'dailynews', text: '检查构建' },
  });

  // Trigger at 07:00:05+08:00 and again at 07:00:40+08:00 -> should fire only once
  const t1 = Date.parse('2026-11-30T23:00:05Z');
  const t2 = Date.parse('2026-11-30T23:00:40Z');
  assert.deepEqual(mgr.tick(t1), [sRouter.id]);
  assert.deepEqual(mgr.tick(t2), []);
  assert.equal(routerInbox.length, 1);
  assert.match(routerInbox[0].text, /汇报今日状态/);

  // Reentrancy guard on running worker schedule
  const p1 = mgr.runNow(sWorker.id);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(mgr.isRunning(sWorker.id), true);
  await assert.rejects(() => mgr.runNow(sWorker.id), /正在执行中/);
  releaseSlow();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(workerCalls.length, 1);
  assert.equal(mgr.isRunning(sWorker.id), false);
});

test('MCP space_schedule is exposed only to router and delegates to service RPC', async () => {
  assert.ok(ROUTER_MCP_TOOLS.some(t => t.name === 'space_schedule'));

  const workerList = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { role: 'worker' });
  assert.equal(workerList.result.tools.length, 0);

  const calls = [];
  const res = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'space_schedule',
        arguments: {
          action: 'add',
          name: 'MCP 定时任务',
          cron: '0 8 * * *',
          taskAction: { type: 'router', text: '早报检查' },
        },
      },
    },
    {
      role: 'router',
      rpcCall: async (method, params) => {
        calls.push({ method, params });
        return { schedule: { id: 'S002', name: params.name } };
      },
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'schedules_add');
  assert.equal(calls[0].params.action.type, 'router');
  assert.match(res.result.content[0].text, /S002/);
});

test('schedule tab renders and selects full-height entries on wide and narrow terminals', () => {
  const at = Date.parse('2026-12-02T23:00:00Z');
  const schedule = { id: 'S001', name: '轻兔晨报', enabled: true, cron: '0 7 * * *', timezone: 'Asia/Shanghai',
    action: { type: 'weixin_image', url: 'https://test.invalid/today.png' }, nextRunAt: at,
    lastRunAt: at - 86400000, lastStatus: 'succeeded', lastResult: '已发送' };
  const state = { status: { schedules: [schedule] }, focus: 'schedules', scheduleIdx: 0 };
  assert.equal(nextPanelFocus('clients'), 'schedules');
  assert.equal(nextPanelFocus('schedules', true), 'clients');
  assert.equal(nextPanelFocus('schedules'), 'notes');
  for (const cols of [24, 38, 72, 110]) {
    const dims = { cols, rows: 24 };
    const layout = computeLayout(state, dims);
    const tab = layout.tabs[1];
    assert.equal(hitTestPanel({ ...state, focus: 'notes' }, tab.x, tab.y, dims).focus, 'schedules');
    const { schedulesBox: b } = layout;
    assert.equal(hitTestPanel(state, 4, b.listStartY + b.rowH - 1, dims).itemIdx, 0);
    assert.equal(hitTestPanel(state, 4, b.listStartY + b.rowH, dims).itemIdx, -1);
    const lines = renderPanelFrame(state, dims).split('\n');
    assert.equal(lines.length, dims.rows);
    assert.ok(lines.every(line => displayWidth(line) <= cols));
    const frame = stripAnsi(lines.join('\n'));
    for (const text of ['定时任务', 'S001', '启用', '轻兔', '0 7 * * *', '微信图片', '下次', '12-03 07:00', '上次', '成功', '启停']) assert.ok(frame.includes(text), text);
    if (cols >= 38) assert.match(frame, /Asia\/Shanghai/);
  }
  const overlay = buildScheduleDetail({ ...schedule, name: '名称\u001b\n', enabled: false, lastStatus: 'failed', lastError: '测试失败',
    history: [{ status: 'failed', trigger: 'cron', startedAt: at, error: '执行错误' }] });
  assert.match(overlay.body, /已停用[\s\S]+测试失败[\s\S]+执行错误/);
  assert.ok(!overlay.body.includes('\u001b'));
  assert.match(stripAnsi(renderPanelFrame({ ...state, status: { schedules: [] } })), /暂无定时任务/);
  const many = { ...state, scheduleIdx: 12, status: { schedules: Array.from({ length: 15 }, (_, i) => ({ ...schedule, id: `S${i + 1}` })) } };
  const dims = { cols: 38, rows: 24 };
  const sb = computeLayout(many, dims).schedulesBox;
  assert.ok(sb.scrollStart > 0);
  assert.equal(hitTestPanel(many, 4, sb.listStartY + (12 - sb.scrollStart) * sb.rowH, dims).itemIdx, 12);
});

test('service supports schedule management via Unix RPC and preserves the preset', async () => {
  const prevState = process.env.LIGHTSPACE_STATE;
  const prevInst = process.env.LIGHTSPACE_INSTANCE;
  const prevHome = process.env.LIGHTSPACE_HOME;
  const stateDir = join(tmpRoot, 'svc-state');
  const sock = join(tmpRoot, 'svc-sched.sock');
  process.env.LIGHTSPACE_STATE = stateDir;
  delete process.env.LIGHTSPACE_INSTANCE;
  delete process.env.LIGHTSPACE_HOME;

  const svc = await startLightspaceService({
    socketPath: sock,
    config: {
      tmuxSession: 'lightspace-sched-svc-test',
      weixin: { enabled: false },
      panel: { enabled: false },
    },
    tmux: {},
    weixinModules: null,
    adoptExisting: false,
    autoStartPanel: false,
    autoStartRouter: false,
    autoConnectWeixin: false,
    configureAgy: false,
    killTmuxOnClose: false,
    disableTmuxFallback: true,
    log: () => {},
  });

  try {
    const call = (method, params = {}) => rpcCall(method, params, { socketPath: sock });
    const { schedules: initialList } = await call('schedules_list');
    assert.equal(initialList.length, 0);
    const { schedule } = await call('schedules_add', {
      name: '测试任务', cron: '30 9 * * *', timezone: 'Asia/Shanghai', action: { type: 'router', text: '测试指令' },
    });
    await call('schedules_update', { id: schedule.id, cron: '45 9 * * *' });
    const toggle = schedulePanelCommand(schedule, { name: 't' });
    const { schedule: disabled } = await call(toggle.method, toggle.params);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.nextRunAt, null);
    const run = schedulePanelCommand(disabled, { name: 'r' });
    assert.match(run.confirm, new RegExp(`执行.*${schedule.id}`));
    assert.equal(schedulePanelCommand(disabled, { name: 'r' }, true), null);
    assert.equal(schedulePanelCommand({ ...disabled, running: true }, { name: 'x' }), null);
    assert.equal(schedulePanelCommand(disabled, { name: 'x', ctrl: true }), null);
    const result = await call(run.method, run.params);
    assert.equal(result.ok, true);
    assert.equal(result.run.trigger, 'panel');
    const status = await call('status');
    assert.equal(status.schedulesCount, 1);
    assert.equal(status.inboxPending, 1);
    assert.equal(status.schedules[0].lastStatus, 'succeeded');
    assert.equal(status.schedules[0].cron, '45 9 * * *');
    const del = schedulePanelCommand(status.schedules[0], { name: 'x' });
    assert.match(del.confirm, new RegExp(`删除.*${schedule.id}`));
    assert.equal((await call('schedules_get', { id: schedule.id })).schedule.id, schedule.id);
    assert.equal((await call(del.method, del.params)).deleted, true);
    assert.deepEqual((await call('schedules_list')).schedules, []);
  } finally {
    await svc.close({ keepTmux: true });
    if (prevState === undefined) delete process.env.LIGHTSPACE_STATE;
    else process.env.LIGHTSPACE_STATE = prevState;
    if (prevInst === undefined) delete process.env.LIGHTSPACE_INSTANCE;
    else process.env.LIGHTSPACE_INSTANCE = prevInst;
    if (prevHome === undefined) delete process.env.LIGHTSPACE_HOME;
    else process.env.LIGHTSPACE_HOME = prevHome;
  }
});

test('one-shot schedules: create via runAt/delay, fire once, disable or autoDelete', async () => {
  const file = join(tmpRoot, 'once.json');
  let now = Date.parse('2026-12-06T10:00:00Z');
  const inbox = [];
  const mgr = createScheduleManager({
    filePath: file, seedPresets: false, now: () => now, log: () => {},
    enqueueRouter: m => inbox.push(m),
  });
  const action = { type: 'router', text: '检查构建' };

  const a = mgr.add({ name: '单次A', runAt: '2026-12-06T18:30:00+08:00', action });
  assert.equal(a.kind, 'once');
  assert.equal(a.runAt, Date.parse('2026-12-06T10:30:00Z'));
  assert.equal(a.autoDelete, false);
  assert.equal(a.nextRunAt, a.runAt);
  const b = mgr.add({ name: '单次B', delayMinutes: 5, delaySeconds: 30, autoDelete: true, action });
  assert.equal(b.runAt, now + 330_000);
  assert.equal(b.autoDelete, true);
  assert.throws(() => mgr.add({ name: 'x', runAt: now - 1000, action }), /晚于当前时间/);
  assert.throws(() => mgr.add({ name: 'x', action }), /cron/);

  assert.deepEqual(mgr.tick(now + 60_000), []);
  now += 400_000;
  assert.deepEqual(mgr.tick(now), [b.id]);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(inbox.length, 1);
  assert.equal(mgr.get(b.id), null); // autoDelete removed after success
  assert.deepEqual(mgr.tick(now + 1000), []);

  now = a.runAt + 1000;
  assert.deepEqual(mgr.tick(now), [a.id]);
  await new Promise(r => setTimeout(r, 20));
  const done = mgr.get(a.id);
  assert.equal(done.enabled, false);
  assert.equal(done.runCount, 1);
  assert.equal(done.lastStatus, 'succeeded');
  assert.equal(done.nextRunAt, null);
  assert.deepEqual(mgr.tick(now + 60_000), []);
  assert.equal(inbox.length, 2);
});

test('one-shot schedules: restart grace catch-up, missed beyond grace, legacy data compatible', async () => {
  const file = join(tmpRoot, 'once-restart.json');
  const base = Date.parse('2026-12-06T10:00:00Z');
  const mk = (id, runAt, extra = {}) => ({
    id, name: id, kind: 'once', cron: null, runAt, timezone: 'Asia/Shanghai', enabled: true,
    action: { type: 'router', text: 'ping' }, runCount: 0, history: [], ...extra,
  });
  writeFileSync(file, JSON.stringify({
    version: 1, nextSeq: 10, seededPresets: [],
    schedules: [
      mk('S001', base - 5 * 60_000),
      mk('S002', base - 60 * 60_000),
      mk('S003', base - 60 * 60_000, { runCount: 1, enabled: false }),
      // legacy cron entry without `kind`
      { id: 'S004', name: 'legacy', cron: '0 7 * * *', timezone: 'Asia/Shanghai', enabled: true,
        action: { type: 'router', text: 'old' }, runCount: 2, history: [] },
    ],
  }));
  const inbox = [];
  const mgr = createScheduleManager({
    filePath: file, seedPresets: false, now: () => base, log: () => {}, enqueueRouter: m => inbox.push(m),
  });
  const s2 = mgr.get('S002');
  assert.equal(s2.enabled, false);
  assert.equal(s2.lastStatus, 'missed');
  assert.match(s2.lastError, /宽容窗口/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).schedules[1].enabled, false);
  assert.equal(mgr.get('S001').enabled, true);
  assert.deepEqual(mgr.tick(base), ['S001']);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(inbox.length, 1);
  assert.equal(mgr.get('S001').enabled, false);
  assert.equal(mgr.get('S003').nextRunAt, null);
  const legacy = mgr.get('S004');
  assert.equal(legacy.kind, undefined);
  assert.equal(typeof legacy.nextRunAt, 'number');
  assert.equal(legacy.nextRunAt > base, true);
});

test('MCP space_schedule forwards one-shot params without cron; update re-arms', async () => {
  const calls = [];
  const rpc = async (method, params) => { calls.push({ method, params }); return { ok: true }; };
  await handleMcpRequest({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'space_schedule', arguments: {
      name: '过夜监测', delayMinutes: 10, autoDelete: true, taskAction: { type: 'router', text: 'x' },
    } },
  }, { role: 'router', rpcCall: rpc });
  assert.equal(calls[0].method, 'schedules_add');
  assert.equal(calls[0].params.delayMinutes, 10);
  assert.equal(calls[0].params.autoDelete, true);

  let now = Date.parse('2026-12-06T10:00:00Z');
  const mgr = createScheduleManager({ filePath: join(tmpRoot, 'rearm.json'), seedPresets: false, now: () => now, log: () => {} });
  const s = mgr.add({ name: 'r', delaySeconds: 60, action: { type: 'router', text: 'x' } });
  const u = mgr.update(s.id, { delayMinutes: 30 });
  assert.equal(u.runAt, now + 30 * 60_000);
  assert.equal(u.enabled, true);
});

test('panel renders one-shot schedules with [单次] marker', () => {
  const s = {
    id: 'S9', name: 'once', kind: 'once', cron: null, runAt: Date.parse('2026-12-06T10:30:00Z'),
    timezone: 'Asia/Shanghai', enabled: true, nextRunAt: Date.parse('2026-12-06T10:30:00Z'),
    action: { type: 'router', text: 'ping' }, history: [],
  };
  const detail = buildScheduleDetail(s);
  assert.match(detail.body, /\[单次\] 触发时间 2026-12-06 18:30/);
});
