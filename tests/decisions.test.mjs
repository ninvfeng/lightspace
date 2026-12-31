import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, afterEach, before } from 'node:test';
import {
  compactRuleText,
  createDecisionsStore,
  effectiveAppliesTo,
  englishDecisionText,
  formatTidyReport,
  inferAppliesTo,
  resolveWorkerLang,
  selectDecisionsForTask,
} from '../src/decisions.mjs';
import { createScheduleManager, normalizeAction } from '../src/schedules.mjs';
import { handleMcpRequest } from '../src/mcp-server.mjs';
import { handleHookEvent } from '../src/router-hook.mjs';
import { buildScheduleDetail } from '../src/panel.mjs';
import { rpcCall } from '../src/client.mjs';
import { startLightspaceService as rawStartLightspaceService } from '../src/service.mjs';

const ISOLATED_ENV_KEYS = [
  'LIGHTSPACE_STATE',
  'LIGHTSPACE_CONFIG',
  'LIGHTSPACE_HOME',
  'LIGHTSPACE_INSTANCE',
  'LIGHTSPACE_INSTANCES_FILE',
  'LIGHTSPACE_USER_HOME',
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

const tmpRoot = mkdtempSync(join(tmpdir(), 'lightspace-decisions-test-'));
before(() => {
  for (const k of ISOLATED_ENV_KEYS) delete process.env[k];
  process.env.LIGHTSPACE_STATE = join(tmpRoot, 'state');
  process.env.LIGHTSPACE_INSTANCES_FILE = join(tmpRoot, 'instances.json');
  process.env.LIGHTSPACE_USER_HOME = join(tmpRoot, 'home');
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

function createFakeTmux() {
  let winSeq = 1;
  const windows = new Map();
  const findWin = target => windows.get(target) || [...windows.values()].find(w => w.paneId === target);
  return {
    windows,
    tmux: {
      async listWindows() {
        return [...windows.values()].map(w => ({ windowId: w.windowId, name: w.name, paneId: w.paneId, dead: w.dead }));
      },
      async createWindow(session, name) {
        const windowId = `@${winSeq++}`;
        const win = { windowId, paneId: `%${winSeq}`, name, dead: false, sentText: [], screen: 'Antigravity CLI\n? for shortcuts   Gemini 4\n' };
        windows.set(windowId, win);
        return { windowId, paneId: win.paneId, target: windowId };
      },
      async selectWindow() {},
      async killWindow(id) { windows.delete(id); },
      async killSession() { windows.clear(); },
      async paneDead(target) { const w = findWin(target); return !w || w.dead; },
      async capturePane(target) { return findWin(target)?.screen || 'Antigravity CLI\n? for shortcuts   Gemini 4\n'; },
      async waitUntilReady() { return true; },
      async sendText(target, text) { findWin(target)?.sentText.push(text); },
      async sendKey() {},
    },
  };
}

test('inferAppliesTo accurately separates router-only, worker-specific, and shared rules', () => {
  assert.equal(inferAppliesTo({ scope: 'global', rule: '已处理的笔记需要补充简短的处理结果 update，并关联对应的 taskId' }), 'router');
  assert.equal(inferAppliesTo({ scope: 'global', rule: '暂停使用模型 pi/sensenova/sensenova-6.8-flash-lite' }), 'router');
  assert.equal(inferAppliesTo({ scope: 'global', rule: 'Worker 执行任务期间的中间进度不用推送打扰用户，等任务全部完成再通知' }), 'router');
  assert.equal(inferAppliesTo({ scope: 'global', rule: 'Router 的所有定时检查统一使用持久化定时任务系统（hub_schedule），不再使用易失性 schedule 工具' }), 'router');
  assert.equal(inferAppliesTo({ scope: 'global', rule: '所有开发任务实行双阶段 Review 闭环：先由 Opus 完成开发，再由 agy 做一次 Review' }), 'router');
  assert.equal(inferAppliesTo({ scope: 'global', rule: '暂时禁用 Claude 渠道（claude-opus-5-5），调度器与手工派单均不再调用 claude' }), 'router');
  assert.equal(inferAppliesTo({ scope: 'global', rule: 'Light Space 调用模型尽量都显式传入 model 参数，Router 固定保持 Gemini Neon' }), 'router');

  // Worker-execution specific rules
  assert.equal(inferAppliesTo({ scope: 'global', rule: 'Go 站点部署优先采用「固定 Docker 运行环境 + 仅更新 Go 二进制」模式，常规更新不再重新 docker build 整镜像' }), 'worker');
  assert.equal(inferAppliesTo({ scope: 'global', rule: 'Opus 5.5 执行任务时，凡涉及浏览器操作优先在 Claude Code 内调用 Sonnet 子代理（model: sonnet）去执行' }), 'worker');

  // Shared workflow / product rules
  assert.equal(inferAppliesTo({ scope: 'global', rule: '包括 demoapp 在内的大部分项目，修改完成后可直接构建、提交并上线，无需额外二次确认' }), 'both');
  assert.equal(inferAppliesTo({ scope: 'global', rule: '每个开发任务修改完成后，汇报时附上简明的测试指引；涉及站点的直接给出对应的线上 URL 链接' }), 'both');

  // Explicit override always wins
  assert.equal(effectiveAppliesTo({ scope: 'global', rule: '暂停使用某模型', appliesTo: 'worker' }), 'worker');
  assert.equal(effectiveAppliesTo({ scope: 'global', rule: '回复用简体中文', appliesTo: 'router' }), 'router');
});

test('selectDecisionsForTask filters out router-only/irrelevant rules, enforces caps, and supports legacy JSON', () => {
  const file = join(tmpRoot, 'legacy-decisions.json');
  // Legacy format: no appliesTo, no tags, no summary, no tidyLog
  const legacyData = {
    active: [
      { id: 'D001', kind: 'do', scope: 'global', rule: '包括 demoapp 在内的大部分项目，修改完成后可直接构建、提交并上线，无需额外二次确认', quote: '直接上线', source: 'router', createdAt: 1000 },
      { id: 'D002', kind: 'do', scope: 'global', rule: '已处理的笔记需要补充简短的处理结果 update，并关联对应的 taskId', quote: '', source: 'router', createdAt: 1001 },
      { id: 'D003', kind: 'dont', scope: 'global', rule: '暂停使用模型 pi/sensenova/sensenova-6.8-flash-lite', quote: '', source: 'router', createdAt: 1002 },
      { id: 'D004', kind: 'do', scope: 'global', rule: '每个开发任务修改完成后，汇报时附上简明的测试指引；涉及站点的直接给出对应的线上 URL 链接', quote: '', source: 'router', createdAt: 1003 },
      { id: 'D010', kind: 'do', scope: 'global', rule: 'Worker 执行任务期间的中间进度不用推送打扰用户，等任务全部完成再通知', quote: '', source: 'router', createdAt: 1004 },
      { id: 'D026', kind: 'do', scope: 'global', rule: 'Go 站点部署优先采用「固定 Docker 运行环境 + 仅更新 Go 二进制」模式：本地编译 Go bin（及所需静态产物）后同步替换容器挂载的可执行文件并重启容器，常规更新不再重新 docker build 整镜像', quote: '', source: 'router', createdAt: 1005 },
      { id: 'D044', kind: 'do', scope: 'global', rule: 'Opus 5.5 执行任务时，凡涉及浏览器操作（如共享浏览器检索、淘宝选品核价、网页表单操作等），优先在 Claude Code 内调用 Sonnet 子代理（model: sonnet）去执行，节省 Opus 额度', quote: '', source: 'router', createdAt: 1006 },
      { id: 'D045', kind: 'dont', scope: 'global', rule: '暂时禁用 Claude 渠道（claude-opus-5-5 / claude-sonnet-5-5），调度器与手工派单均不再调用 claude', quote: '', source: 'router', createdAt: 1007 },
      { id: 'D008', kind: 'do', scope: 'dailybrief', rule: '示例晨报首页默认直接展示当天 HTML 文字详情和往期索引，不做内容微调和主题切换编辑功能', quote: '', source: 'router', createdAt: 1008 },
      { id: 'D009', kind: 'dont', scope: 'dailybrief', rule: '示例晨报海报中不要出现两个二维码，全图仅保留底部唯一的详情页二维码', quote: '', source: 'router', createdAt: 1009 },
      { id: 'D013', kind: 'do', scope: 'dailybrief', rule: '每日晨报去掉百度热搜信源，热榜统一使用微博热搜', quote: '', source: 'router', createdAt: 1010 },
      { id: 'D031', kind: 'do', scope: 'dailybrief', rule: '微信公众号版示例早报以微信原生全宽阅读体验为准，严禁使用 table 布局，且封面图必须强制使用独立生成的简洁文字封面', quote: '', source: 'router', createdAt: 1011 },
    ],
    retired: [],
  };
  writeFileSync(file, JSON.stringify(legacyData, null, 2));

  const store = createDecisionsStore({ filePath: file });
  assert.equal(store.count(), 12);

  // 1. Node.js / lightspace dev task: only D001 & D004; no router-only, no Go/Docker, no Claude browser, no dailybrief
  const devRes = store.selectForTask({
    project: 'lightspace',
    taskType: 'backend',
    client: 'agy',
    text: '优化 decisions.mjs 的定向筛选和每日整理机制，提交并给测试指引',
  });
  assert.deepEqual(devRes.ids.sort(), ['D001', 'D004']);
  assert.match(devRes.text, /平时约定好的习惯/);
  assert.doesNotMatch(devRes.text, /sensenova|Claude 渠道|Docker|Go 二进制|Sonnet 子代理|笔记/);

  // 2. Pure read-only query: zero relevant rules -> empty prompt
  const readOnlyRes = store.selectForTask({
    project: 'lightspace',
    taskType: 'light',
    client: 'agy',
    text: '查一下最近 5 条 git log 状态',
  });
  assert.equal(readOnlyRes.ids.length, 0);
  assert.equal(readOnlyRes.text, '');

  // 3. Go site deployment task: includes D026 (compacted!)
  const goRes = store.selectForTask({
    project: 'shopdemo',
    taskType: 'backend',
    client: 'codex',
    text: '修改 Go 后端商品接口并重新构建部署站点容器上线',
  });
  assert.ok(goRes.ids.includes('D026'));
  const d026Item = goRes.items.find(i => i.id === 'D026');
  assert.ok(d026Item.text.length <= 96, `expected compact text <= 96 chars, got ${d026Item.text.length}`);

  // 4. Browser task on Claude vs agy: D044 only fires for Claude + browser,
  //    and without summaryEn Claude safely skips Chinese text while reporting missingSummaryEn.
  const browserClaudeMissing = store.selectForTask({
    project: 'shop',
    taskType: 'general',
    client: 'claude',
    text: '用共享浏览器帮我在淘宝选品核价并填一下网页表单',
  });
  assert.ok(!browserClaudeMissing.ids.includes('D044'));
  assert.ok(browserClaudeMissing.missingSummaryEn.includes('D044'));
  assert.doesNotMatch(browserClaudeMissing.text, /[\u4e00-\u9fff]/);

  // Once D044 has summaryEn, English Claude receives it with the English header (and English task matches it).
  store.update('D044', {
    summaryEn: 'When running as Opus 5.5, delegate browser operations (search, price checks, web forms) to a Sonnet subagent to save Opus quota.',
  });
  const browserClaude = store.selectForTask({
    project: 'shop',
    taskType: 'general',
    client: 'claude',
    text: 'Use the shared browser to check prices and fill out the web form',
  });
  assert.equal(browserClaude.lang, 'en');
  assert.ok(browserClaude.ids.includes('D044'));
  assert.match(browserClaude.text, /^A few standing preferences to keep in mind:/);
  assert.match(browserClaude.text, /Sonnet subagent/);
  assert.doesNotMatch(browserClaude.text, /[\u4e00-\u9fff]/);

  const browserAgy = store.selectForTask({
    project: 'shop',
    taskType: 'general',
    client: 'agy',
    text: '用共享浏览器帮我在淘宝选品核价并填一下网页表单',
  });
  assert.ok(!browserAgy.ids.includes('D044'));

  // 5. dailybrief web archive fix: picks D008 (web), skips poster/feed/wechat noise
  const dailyWeb = store.selectForTask({
    project: 'dailybrief',
    taskType: 'frontend',
    client: 'codex',
    text: '网页版往期索引排序不对，修复一下首页往期索引列表',
  });
  assert.ok(dailyWeb.ids.includes('D008'));
  assert.ok(!dailyWeb.ids.includes('D009'));
  assert.ok(!dailyWeb.ids.includes('D013'));
  assert.ok(!dailyWeb.ids.includes('D031'));
  assert.ok(dailyWeb.ids.length <= 4);

  // 6. Strict maxItems and maxChars caps
  const capped = selectDecisionsForTask(legacyData.active, {
    project: 'dailybrief',
    taskType: 'backend',
    text: '更新每日早报微信公众号排版和网页首页往期索引并上线提交给测试指引',
  }, { maxItems: 2, maxChars: 140, maxItemChars: 60 });
  assert.ok(capped.selected.length <= 2);
  assert.ok(capped.totalChars <= 140);

  // 7. compactRuleText trims merge notes and overly long parentheticals
  const compact = compactRuleText('微信公众号版示例早报以原生白底为主（这是一段非常非常长的补充解释性括号内容不需要全部塞进去），封面图独立生成（合并原 D047/D046）', 60);
  assert.ok(compact.length <= 60);
  assert.ok(!compact.includes('合并原'));
});

test('decisions tidy engine: dry-run, safe metadata/dup cleanup, findings without silent deletion, audit log & restore', () => {
  const file = join(tmpRoot, 'tidy-unit.json');
  const dayMs = 86_400_000;
  const nowMs = Date.parse('2026-12-19T03:30:00+08:00');
  const seed = {
    active: [
      { id: 'D001', kind: 'do', scope: 'global', rule: '修改完成后可直接构建、提交并上线', quote: '直接上线', source: 'router', createdAt: nowMs - 20 * dayMs },
      { id: 'D002', kind: 'do', scope: 'global', rule: '修改完成后可直接构建、提交并上线', quote: '重复记录', source: 'router', createdAt: nowMs - 10 * dayMs },
      { id: 'D003', kind: 'do', scope: 'global', rule: 'Worker 优先使用 Claude Opus 5.5 处理任务，自建 sub2api 仅保留启用 gpt-6.3-astra', quote: '', source: 'router', createdAt: nowMs - 5 * dayMs },
      { id: 'D004', kind: 'dont', scope: 'global', rule: '暂时禁用 Claude 渠道（claude-opus-5-5），调度器不再调用 claude，待用户通知恢复', quote: '', source: 'router', createdAt: nowMs - 20 * dayMs },
      { id: 'D005', kind: 'do', scope: 'dailybrief', rule: '示例晨报首页默认展示 HTML 详情与往期索引', quote: '', source: 'router', createdAt: nowMs - 15 * dayMs },
      { id: 'D006', kind: 'do', scope: 'dailybrief', rule: '每日早报品牌名统一由「示例晨报」更名为「示例早报」', quote: '', source: 'router', createdAt: nowMs - 8 * dayMs },
      { id: 'D007', kind: 'do', scope: 'dailybrief', rule: '旧规则：公众号封面图用简洁模板', quote: '', source: 'router', createdAt: nowMs - 12 * dayMs },
      { id: 'D008', kind: 'do', scope: 'dailybrief', rule: '微信公众号封面图必须使用独立生成的简洁文字封面（合并原 D007），严禁使用正文配图且外层融入原生白底不要左右留白不要灰色表格边框今日一句放最后', quote: '', source: 'router', createdAt: nowMs - 2 * dayMs },
      { id: 'D009', kind: 'do', scope: 'global', rule: '修改完成后可直接构建、提交并上线', quote: '固定保护项', pinned: true, source: 'cli', createdAt: nowMs - 30 * dayMs },
    ],
    retired: [],
  };
  writeFileSync(file, JSON.stringify(seed, null, 2));

  const store = createDecisionsStore({ filePath: file, now: () => nowMs, maxPerScope: 10 });
  const revBefore = store.rev();

  // Dry run must NOT mutate anything or bump rev
  const dry = store.tidy({ dryRun: true, trigger: 'cli', staleTempDays: 14, nowMs });
  assert.equal(dry.dryRun, true);
  assert.equal(store.count(), 9);
  assert.equal(store.rev(), revBefore);
  assert.equal(store.getTidyLog().length, 0);
  assert.ok(dry.changes.some(c => c.type === 'classify' && c.id === 'D003' && c.after === 'router'));
  assert.ok(dry.changes.some(c => c.type === 'retire_duplicate' && c.id === 'D001'));
  assert.ok(dry.changes.some(c => c.type === 'retire_duplicate' && c.id === 'D002'));
  assert.ok(!dry.changes.some(c => c.type === 'retire_duplicate' && c.id === 'D009'), 'pinned rule must be kept');
  assert.ok(dry.changes.some(c => c.type === 'retire_superseded' && c.id === 'D007' && c.retiredBy === 'D008'));
  assert.ok(dry.changes.some(c => c.type === 'summarize' && c.id === 'D008'));

  // Findings must detect conflict (D003 vs D004), outdated_term (D006 vs D005), and stale_temporary (D004)
  assert.ok(dry.findings.some(f => f.type === 'conflict' && f.ids.includes('D003') && f.ids.includes('D004')));
  assert.ok(dry.findings.some(f => f.type === 'outdated_term' && f.ids.includes('D005') && f.ids.includes('D006')));
  assert.ok(dry.findings.some(f => f.type === 'stale_temporary' && f.ids.includes('D004')));

  // Apply tidy
  const applied = store.tidy({ dryRun: false, trigger: 'schedule', staleTempDays: 14, nowMs });
  assert.equal(applied.beforeCount, 9);
  assert.equal(applied.afterCount, 6);
  assert.equal(store.count(), 6);
  // Conflicting long-term / temporary rules are NOT silently deleted
  assert.ok(store.get('D003'));
  assert.ok(store.get('D004'));
  assert.ok(store.get('D005'));
  assert.ok(store.get('D009'));
  // Metadata backfilled without corrupting original rule
  assert.equal(store.get('D003').appliesTo, 'router');
  assert.ok(store.get('D008').summary && store.get('D008').summary.length < store.get('D008').rule.length);
  assert.match(store.get('D008').rule, /合并原 D007/);

  // Audit log persisted and formatted report readable
  const logs = store.getTidyLog(5);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].trigger, 'schedule');
  assert.equal(logs[0].changesCount, applied.changes.length);
  const textReport = formatTidyReport(applied);
  assert.match(textReport, /活跃条目：9 → 6/);
  assert.match(textReport, /待人工\/Router 复核项/);

  // Rollback: restore D007 back to active
  const restored = store.restore('D007');
  assert.equal(restored.id, 'D007');
  assert.equal(store.get('D007').rule, '旧规则：公众号封面图用简洁模板');
  assert.equal(store.getRetired('D007'), null);

  // Update API works and preserves audit persistence
  const upd = store.update('D005', { appliesTo: 'worker', tags: ['web', 'dailybrief'], summary: '首页直接展示 HTML 详情与往期索引' });
  assert.equal(upd.changed, true);
  const reloaded = createDecisionsStore({ filePath: file });
  assert.equal(reloaded.get('D005').summary, '首页直接展示 HTML 详情与往期索引');
  assert.equal(reloaded.getTidyLog().length, 1);
});

test('decisions_tidy schedule action, MCP tools, panel detail, and targeted warm-window worker injection', async () => {
  // 1. normalizeAction & panel rendering
  const act = normalizeAction({ type: 'decisions_tidy', staleTempDays: 21 });
  assert.deepEqual(act, { type: 'decisions_tidy', dryRun: false, notifyRouter: true, staleTempDays: 21 });
  const detail = buildScheduleDetail({
    id: 'S010', name: '每日整理决定', enabled: true, cron: '30 3 * * *', timezone: 'Asia/Shanghai',
    action: act, nextRunAt: Date.now() + 3600_000, lastRunAt: null, lastStatus: null, runCount: 0, history: [],
  });
  assert.match(detail.body, /整理决定/);
  assert.match(detail.body, /21 天/);

  // 2. ScheduleManager executes decisions_tidy via callback
  const tidyCalls = [];
  const mgr = createScheduleManager({
    filePath: join(tmpRoot, 'sched-tidy.json'),
    seedPresets: false,
    runDecisionsTidy: async opts => {
      tidyCalls.push(opts);
      return { summary: '整理完成：变更 2 项' };
    },
  });
  const s = mgr.add({
    name: '每日整理已拍板决定',
    cron: '30 3 * * *',
    action: { type: 'decisions_tidy', notifyRouter: true, staleTempDays: 10 },
  });
  const runRes = await mgr.runNow(s.id);
  assert.equal(runRes.ok, true);
  assert.equal(tidyCalls.length, 1);
  assert.equal(tidyCalls[0].staleTempDays, 10);
  assert.match(runRes.run.result, /整理完成/);

  // 3. Full service integration: targeted injection + cross-topic warm window + schedule tidy escalation
  const fakeTmux = createFakeTmux();
  const sock = join(tmpRoot, 'service-decisions-v2.sock');
  const stateDir = join(tmpRoot, 'svc-v2-state');
  process.env.LIGHTSPACE_STATE = stateDir;

  const svc = await startLightspaceService({
    socketPath: sock,
    tmux: fakeTmux.tmux,
    weixinModules: null,
    configureAgy: false,
    disableTmuxFallback: true,
    autoConnectWeixin: false,
    autoStartPanel: false,
    workerStartupTimeoutMs: 1000,
    pollMs: 20,
    flushIntervalMs: 40,
    config: {
      workspace: tmpRoot,
      tmuxSession: 'lightspace-decisions-v2',
      maxWorkers: 2,
      router: { client: 'agy', windowName: 'router' },
      workerDefaults: { client: 'auto', model: null },
      projects: [{ id: 'dailybrief', cwd: tmpRoot, description: '示例早报站点与公众号' }],
    },
  });

  try {
    // Add rules via MCP space_decision
    const addRouter = await handleMcpRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'space_decision', arguments: { rule: '暂时禁用 Claude 渠道，调度器不再调用 claude', scope: 'global', kind: 'dont' } },
    }, { role: 'router', socketPath: sock });
    assert.equal(addRouter.result.isError, undefined);
    const dRouter = JSON.parse(addRouter.result.content[0].text).decision;
    assert.equal(dRouter.appliesTo, 'router');

    await rpcCall('decisions_add', { rule: 'Worker 优先使用 Claude Opus 5.5 处理', scope: 'global' }, { socketPath: sock });
    await rpcCall('decisions_add', { rule: '网页版首页默认直接展示 HTML 详情和往期索引', scope: 'dailybrief' }, { socketPath: sock });
    await rpcCall('decisions_add', { rule: '微信公众号排版严禁使用 table 布局，封面图独立生成', scope: 'dailybrief' }, { socketPath: sock });

    // Router SessionStart sees all decisions with 仅Router tag
    const ss = await handleHookEvent({ hookEventName: 'SessionStart' }, { env: { LIGHTSPACE_ROLE: 'router', LIGHTSPACE_SOCKET: sock }, socketPath: sock });
    const sys = ss.injectSteps[0].systemMessage.systemMessage;
    assert.match(sys, /仅Router/);
    assert.match(sys, /暂时禁用 Claude 渠道/);

    // Task 1: pure read-only query -> NO decisions injected
    const t0 = await rpcCall('worker_send', { project: 'dailybrief', text: '查一下 git status 和最近日志' }, { socketPath: sock });
    await new Promise(r => setTimeout(r, 80));
    const win = [...fakeTmux.windows.values()].find(w => w.name === 'w-dailybrief');
    assert.doesNotMatch(win.sentText.join(''), /平时约定好的习惯|Claude/);
    await rpcCall('worker_turn_done', { project: 'dailybrief', text: '工作区干净。' }, { socketPath: sock });

    // Task 2: web archive fix in same warm window -> injects web rule ONLY (not wechat, not router-only)
    win.sentText.length = 0;
    const t1 = await rpcCall('worker_send', { project: 'dailybrief', text: '修复网页版往期索引排序问题' }, { socketPath: sock });
    await new Promise(r => setTimeout(r, 80));
    const sent1 = win.sentText.join('');
    assert.match(sent1, /网页版首页默认直接展示/);
    assert.doesNotMatch(sent1, /table 布局|暂时禁用 Claude/);
    const why1 = await rpcCall('task_why', { taskId: t1.taskId }, { socketPath: sock });
    assert.deepEqual(why1.task.injectedDecisionIds, ['D003']);
    await rpcCall('worker_turn_done', { project: 'dailybrief', text: '已修复。' }, { socketPath: sock });

    // Task 3: switch topic to WeChat layout in SAME warm window -> injects WeChat rule without repeating D003!
    win.sentText.length = 0;
    const t2 = await rpcCall('worker_send', { project: 'dailybrief', text: '调整微信公众号正文排版和封面图样式' }, { socketPath: sock });
    await new Promise(r => setTimeout(r, 80));
    const sent2 = win.sentText.join('');
    assert.match(sent2, /table 布局/);
    assert.doesNotMatch(sent2, /网页版首页默认直接展示|暂时禁用 Claude/);
    const why2 = await rpcCall('task_why', { taskId: t2.taskId }, { socketPath: sock });
    assert.deepEqual(why2.task.injectedDecisionIds, ['D004']);
    await rpcCall('worker_turn_done', { project: 'dailybrief', text: '已调整。' }, { socketPath: sock });

    // Task 4: repeat WeChat task in SAME warm window -> no duplicate injection
    win.sentText.length = 0;
    await rpcCall('worker_send', { project: 'dailybrief', text: '再微调一下微信公众号封面图字体大小' }, { socketPath: sock });
    await new Promise(r => setTimeout(r, 80));
    assert.doesNotMatch(win.sentText.join(''), /平时约定好的习惯/);
    await rpcCall('worker_turn_done', { project: 'dailybrief', text: '已微调。' }, { socketPath: sock });

    // Schedule daily decisions_tidy via MCP space_schedule & run it -> conflict D001/D002 escalates to Router!
    const schedAdd = await handleMcpRequest({
      id: 2,
      method: 'tools/call',
      params: {
        name: 'space_schedule',
        arguments: {
          action: 'add',
          name: '每日决定整理',
          cron: '30 3 * * *',
          taskAction: { type: 'decisions_tidy', notifyRouter: true },
        },
      },
    }, { role: 'router', socketPath: sock });
    assert.equal(schedAdd.result.isError, undefined);
    const schedId = JSON.parse(schedAdd.result.content[0].text).schedule.id;

    const routerWin = fakeTmux.windows.get(svc.router.windowId);
    routerWin.sentText.length = 0;
    // Clear router busy before triggering schedule
    await rpcCall('router_turn_done', { text: '[NO_REPLY]' }, { socketPath: sock });
    const schedRun = await rpcCall('schedules_run', { id: schedId, trigger: 'manual' }, { socketPath: sock });
    assert.equal(schedRun.ok, true);
    await new Promise(r => setTimeout(r, 120));
    const routerMsg = routerWin.sentText.join('');
    assert.match(routerMsg, /每日「已拍板决定」巡检/);
    assert.match(routerMsg, /conflict/);

    // Verify tidy event logged
    const events = readFileSync(join(stateDir, 'events.jsonl'), 'utf8');
    assert.match(events, /decisions\.tidied/);

    // Once conflict is resolved (delete D002) and remaining worker/both rules have summaryEn,
    // running tidy again should have 0 findings and NOT disturb Router.
    await handleMcpRequest({
      id: 4,
      method: 'tools/call',
      params: { name: 'space_decision', arguments: { action: 'delete', id: 'D002' } },
    }, { role: 'router', socketPath: sock });

    // Before adding summaryEn, tidy reports missing_summary_en for D003 and D004.
    const missingTidy = await rpcCall('decisions_tidy', { dryRun: true, trigger: 'cli' }, { socketPath: sock });
    const missingFinding = missingTidy.report.findings.find(f => f.type === 'missing_summary_en');
    assert.ok(missingFinding);
    assert.deepEqual([...missingFinding.ids].sort(), ['D003', 'D004']);

    // Infer update action when only id + summaryEn are passed to MCP space_decision
    const enD3 = await handleMcpRequest({
      id: 6,
      method: 'tools/call',
      params: {
        name: 'space_decision',
        arguments: { id: 'D003', summaryEn: 'Homepage defaults to HTML details and the archive index.' },
      },
    }, { role: 'router', socketPath: sock });
    assert.equal(enD3.result.isError, undefined);
    assert.equal(JSON.parse(enD3.result.content[0].text).decision.summaryEn, 'Homepage defaults to HTML details and the archive index.');
    await rpcCall('decisions_update', {
      id: 'D004',
      summaryEn: 'WeChat Official Account layout forbids table layouts; generate a separate cover image.',
    }, { socketPath: sock });

    await rpcCall('router_turn_done', { text: '[NO_REPLY]' }, { socketPath: sock });
    routerWin.sentText.length = 0;
    const quietRun = await rpcCall('schedules_run', { id: schedId, trigger: 'manual' }, { socketPath: sock });
    assert.equal(quietRun.ok, true);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(routerWin.sentText.join(''), '', 'clean tidy run with 0 findings must stay silent');

    // MCP space_decision update + restore
    const updRes = await handleMcpRequest({
      id: 3,
      method: 'tools/call',
      params: { name: 'space_decision', arguments: { action: 'update', id: 'D003', summary: '首页直接显示 HTML 详情和往期索引' } },
    }, { role: 'router', socketPath: sock });
    assert.equal(updRes.result.isError, undefined);
    assert.equal(JSON.parse(updRes.result.content[0].text).decision.summary, '首页直接显示 HTML 详情和往期索引');

    const restRes = await handleMcpRequest({
      id: 5,
      method: 'tools/call',
      params: { name: 'space_decision', arguments: { action: 'restore', id: 'D002' } },
    }, { role: 'router', socketPath: sock });
    assert.equal(restRes.result.isError, undefined);
    assert.equal(JSON.parse(restRes.result.content[0].text).restored, true);
  } finally {
    await svc.close();
  }
});

test('decisions English support: resolveWorkerLang, summaryEn lifecycle, safe fallback, and go-live cue', async () => {
  // 1. resolveWorkerLang defaults and overrides
  assert.equal(resolveWorkerLang('claude'), 'en');
  assert.equal(resolveWorkerLang('CLAUDE'), 'en');
  assert.equal(resolveWorkerLang('agy'), 'zh');
  assert.equal(resolveWorkerLang('codex'), 'zh');
  assert.equal(resolveWorkerLang('claude', { claude: 'zh' }), 'zh');
  assert.equal(resolveWorkerLang('codex', { codex: 'en' }), 'en');
  assert.equal(resolveWorkerLang('pi', { default: 'en' }), 'en');

  // 2. summaryEn persistence, rule-change invalidation, CJK rejection, and pure-English fallback
  const file = join(tmpRoot, 'decisions-en.json');
  const store = createDecisionsStore({ filePath: file });
  const added = store.add({
    rule: 'Go 站点部署优先仅更新 Go 二进制并重启容器，避免常规更新重新 docker build',
    scope: 'global',
    summaryEn: 'For Go site deployments, update only the Go binary and restart the container instead of running a full docker build.',
  }).decision;
  assert.ok(added.summaryEn.includes('Go binary'));

  // Mostly-Chinese summaryEn is treated as unusable (never leaked to Claude)
  const badCjk = store.add({
    rule: '所有前端弹窗必须支持 Esc 关闭',
    scope: 'global',
    summaryEn: '所有前端弹窗必须支持 Esc 关闭',
  }).decision;
  assert.equal(englishDecisionText(badCjk), '');

  // Small quoted Chinese product name is permitted (<= 25% CJK)
  const quotedName = store.add({
    rule: '统一使用品牌名 示例早报',
    scope: 'dailybrief',
    summaryEn: 'Always use the brand name "示例早报" across the site and posters.',
  }).decision;
  assert.ok(englishDecisionText(quotedName).includes('示例早报'));

  // Pure-English rule falls back cleanly without summaryEn
  const pureEn = store.add({
    rule: 'Keep API responses strictly backward-compatible across minor releases.',
    scope: 'global',
    appliesTo: 'worker',
  }).decision;
  assert.equal(englishDecisionText(pureEn), pureEn.rule);

  // Over-long summaryEn is trimmed at a word boundary within 240 chars
  const longText = 'Deploy carefully '.repeat(25).trim();
  const longDec = store.add({
    rule: '长规则测试',
    scope: 'global',
    appliesTo: 'worker',
    summaryEn: longText,
  }).decision;
  assert.ok(longDec.summaryEn.length <= 240);
  assert.ok(longDec.summaryEn.endsWith('…'));

  // "go-live" must NOT falsely trigger Go (Golang) rule, while matching deploy rules
  const deployRule = store.add({
    rule: '包括 demoapp 在内的大部分项目，修改完成后可直接构建、提交并上线，无需额外二次确认',
    scope: 'global',
    appliesTo: 'both',
    summaryEn: 'Build, commit, and deploy directly for most projects (including demoapp) without extra confirmation.',
  }).decision;
  const goLiveSel = store.selectForTask({
    project: 'demoapp',
    client: 'claude',
    text: 'Prepare the demoapp page for go-live release',
  });
  assert.ok(goLiveSel.ids.includes(deployRule.id));
  assert.ok(!goLiveSel.ids.includes(added.id), 'go-live idiom must not match Golang deploy rule');

  // English read-only query stays silent
  const enReadOnly = store.selectForTask({
    project: 'demoapp',
    client: 'claude',
    text: 'Check git status and recent logs',
  });
  assert.equal(enReadOnly.ids.length, 0);
  assert.equal(enReadOnly.text, '');

  // Rule update without new summaryEn clears stale summaryEn
  const upd = store.update(added.id, { rule: 'Go 服务部署改成蓝绿发布并保留旧容器 10 分钟' });
  assert.equal(upd.changed, true);
  assert.equal(store.get(added.id).summaryEn, undefined);
  const tidyReport = store.tidy({ dryRun: true, trigger: 'cli' });
  const missing = tidyReport.findings.find(f => f.type === 'missing_summary_en');
  assert.ok(missing);
  assert.ok(missing.ids.includes(added.id));
  assert.ok(missing.ids.includes(badCjk.id));
  assert.ok(!missing.ids.includes(pureEn.id));
  assert.ok(!missing.ids.includes(quotedName.id));

  // Verify persistence across reload
  const reloaded = createDecisionsStore({ filePath: file });
  assert.equal(reloaded.get(added.id).summaryEn, undefined);
  assert.equal(reloaded.get(deployRule.id).summaryEn, deployRule.summaryEn);
});
