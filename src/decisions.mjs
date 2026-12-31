// 「已拍板决定」：只记用户明确拍板的决定（定的事 / 不做的事），带原话与日期。
// 克制原则：只收决策不收过程；每个作用域有硬上限，满了必须替换/合并；新决定通过 supersedes 顶替旧决定。
// Worker 注入采用按任务定向筛选 + 条数/字数预算；同时内置可审计的整理（tidy）引擎，安全边界内自动归类/去重并提示冲突与冗余。
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync, paths, privateDir } from './runtime.mjs';

export const DECISION_KINDS = [
  { id: 'do', label: '定的事' },
  { id: 'dont', label: '不做的事' },
];

export const DECISION_TARGETS = [
  { id: 'router', label: '仅Router' },
  { id: 'worker', label: '仅Worker' },
  { id: 'both', label: '双侧' },
];

export const MAX_PER_SCOPE = 15;
const MAX_RETIRED = 50;
const MAX_TIDY_LOG = 30;
const MAX_TAGS = 8;

export const DEFAULT_WORKER_PROMPT_LIMITS = {
  maxItems: 4,
  maxChars: 320,
  maxItemChars: 96,
};

// 英文表达同样的内容需要约 2.5 倍字符，沿用中文预算会把条目截得过碎
export const ENGLISH_WORKER_PROMPT_LIMITS = {
  maxItems: 4,
  maxChars: 800,
  maxItemChars: 240,
};

export const DEFAULT_WORKER_LANGUAGE = { claude: 'en' };

const WORKER_PROMPT_HEADERS = {
  zh: '另外补充几条相关的平时约定好的习惯：',
  en: 'A few standing preferences to keep in mind:',
};

const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

const cjkCount = text => String(text || '').match(CJK_RE)?.length || 0;

// summaryEn 允许引用少量中文专名/界面原文（如产品名），但整段中文视为缺失
function usableSummaryEn(decision) {
  const text = normalizeSummaryEn(decision?.summaryEn);
  return text && cjkCount(text) <= text.length * 0.25 ? text : '';
}

// 发给英文 Worker 的文案：summaryEn → 本身就是英文的 summary/rule → 空串（宁缺勿漏中文）
export function englishDecisionText(decision = {}) {
  return usableSummaryEn(decision)
    || [decision.summary, decision.rule]
      .map(t => String(t || '').replace(/\s+/g, ' ').trim())
      .find(t => t && !cjkCount(t))
    || '';
}

export function resolveWorkerLang(client, workerLanguage) {
  const map = { ...DEFAULT_WORKER_LANGUAGE, ...(workerLanguage || {}) };
  const lang = map[String(client || '').trim().toLowerCase()] ?? map.default;
  return String(lang || '').trim().toLowerCase().startsWith('en') ? 'en' : 'zh';
}

function formatWorkerBlock(selected, lang) {
  if (!selected.length) return '';
  return [WORKER_PROMPT_HEADERS[lang], ...selected.map(item => `- ${item.text}`)].join('\n');
}

export function normalizeKind(raw) {
  const k = String(raw ?? '').trim().toLowerCase();
  if (['dont', "don't", 'no', 'reject', '不做', '不做的事', '拒绝'].includes(k)) return 'dont';
  return 'do';
}

export function kindLabel(kind) {
  return DECISION_KINDS.find(k => k.id === normalizeKind(kind))?.label || '定的事';
}

export function normalizeAppliesTo(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'auto') return null;
  if (['router', 'route', 'dispatch', '调度', '仅调度', '对话', '路由', '仅router'].includes(s)) return 'router';
  if (['worker', 'exec', 'dev', '执行', '仅执行', '干活', '仅worker'].includes(s)) return 'worker';
  if (['both', 'all', '双侧', '通用', '全部'].includes(s)) return 'both';
  return null;
}

export function appliesToLabel(appliesTo) {
  const norm = normalizeAppliesTo(appliesTo) || 'both';
  return DECISION_TARGETS.find(t => t.id === norm)?.label || '双侧';
}

export function normalizeScope(raw) {
  const s = String(raw ?? '').trim();
  return !s || s === '*' || s.toLowerCase() === 'global' || s === '全局' ? 'global' : s;
}

export function normalizeTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[,，\s]+/) : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item ?? '').trim().replace(/^#/, '').toLowerCase().slice(0, 24);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function normalizeSummary(raw) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, 100) : '';
}

export function normalizeSummaryEn(raw) {
  return trimAtWord(String(raw ?? '').replace(/\s+/g, ' ').trim(), ENGLISH_WORKER_PROMPT_LIMITS.maxItemChars);
}

function trimAtWord(text, maxChars) {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars - 1);
  const cut = slice.lastIndexOf(' ');
  return `${(cut > maxChars * 0.55 ? slice.slice(0, cut) : slice).trim()}…`;
}

function fmtDate(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 仅在 Router / 调度 / 对话侧生效的规则特征（绝不注入给干活的 Worker）
const WORKER_EXEC_EXCEPTION_RE = /(Claude\s*Code\s*内|调用\s*Sonnet\s*子代理|子代理|subagent|执行任务时.{0,18}调用|浏览器操作.{0,24}子代理)/i;

const ROUTER_ONLY_UNIVERSAL_PATTERNS = [
  // 笔记工作流（Worker 无 space_note 工具）
  /((?:已处理|处理过)的?笔记.{0,20}(?:update|处理结果|taskId)|space_note|笔记模式)/i,
  // Router 定时任务/检查策略
  /(Router\s*的?.{0,16}(?:定时|检查|提醒|schedule)|持久化定时任务|(?:hub_schedule|space_schedule)|易失性.{0,10}schedule)/i,
  // 通知频率 / 微信打扰控制
  /((?:中间进度|执行任务期间).{0,24}(?:不用|不要|不)(?:推送|通知|打扰)|全部完成.{0,18}(?:再通知|后通知))/i,
  // 多阶段 Router 编排 / Review 闭环
  /((?:双阶段|两阶段).{0,10}review|先由.{0,18}完成.{0,18}再由.{0,18}review|review\s*结果反馈给.{0,18}优化)/i,
];

const ROUTER_SCHEDULING_PATTERNS = [
  /(暂停|禁用|停用|启用|恢复|不再调用|disable).{0,24}(模型|渠道|claude|opus|sonnet|gpt|astra|codex|codebuddy|minimax|opencode|sensenova|sub2api|glm|hy4std)/i,
  /(worker|派单|调度器?).{0,20}(优先使用|不再调用|不要切换|切换|限额|额度刷新|模型)/i,
  /(models\.json|显式传入\s*model|Router\s*固定|5\s*小时限额|手工派单|动态调度|额度用完.{0,16}等待)/i,
];

const WORKER_SPECIFIC_PATTERNS = [
  /(docker\s*build|Go\s*二进制|Go\s*站点部署|固定\s*Docker|固件|续航|排版规范|table\s*布局|封面图|二维码|信源拉取|入池预处理|子代理|subagent|静态产物|可执行文件)/i,
];

export function inferAppliesTo(decision = {}) {
  const explicit = normalizeAppliesTo(decision.appliesTo);
  if (explicit) return explicit;
  const rule = String(decision.rule || '');
  const scope = normalizeScope(decision.scope);
  if (WORKER_EXEC_EXCEPTION_RE.test(rule)) return 'worker';
  if (ROUTER_ONLY_UNIVERSAL_PATTERNS.some(re => re.test(rule))) return 'router';
  if (scope === 'global' || /(调度器|派单|Router|Light\s*Space|LightHub|models\.json)/i.test(rule)) {
    if (ROUTER_SCHEDULING_PATTERNS.some(re => re.test(rule))) return 'router';
  }
  if (WORKER_SPECIFIC_PATTERNS.some(re => re.test(rule))) return 'worker';
  return 'both';
}

// 语义主题表：既用于给决定自动打标签，也用于按任务内容相关性筛选
const DOMAIN_TOPICS = [
  { tag: 'deploy', narrow: false, re: /(上线|部署|发布|发版|容器|docker|重启|构建|编译|二进制|release|tag|deploy|build|publish)/i },
  { tag: 'go', narrow: true, re: /(\bgo\b|golang|go\s*站点|go\s*二进制|go\s*bin|go\s*后端)/i },
  { tag: 'docker', narrow: true, re: /(docker|容器|镜像|dockerfile|compose)/i },
  { tag: 'testing', narrow: false, re: /(测试|单测|测试指引|验证|回归|check|test|url|线上链接|线上\s*url)/i },
  { tag: 'browser', narrow: true, re: /(浏览器|网页表单|选品|核价|嘉立创|playwright|puppeteer|cdp|chrome|抓取页面|打开网页|淘宝)/i },
  { tag: 'wechat', narrow: true, re: /(公众号|微信公众号|图文|草稿|draft|封面图|微信排版|社群配文|转发社群|扫码)/i },
  { tag: 'web', narrow: true, re: /(网页版|网页|首页|详情页|往期|索引|archive|html|前端|页面|按钮|弹窗|组件|ui\b|css\b|域名)/i },
  { tag: 'poster', narrow: true, re: /(海报|长图|二维码|渲染|配图|首图|竖屏|图片)/i },
  { tag: 'news', narrow: true, re: /(早报|晨报|新闻|信源|热搜|海选|终选|权重|去重|榜单|少数派|hacker\s*news|时事|灾害|出稿)/i },
  { tag: 'firmware', narrow: true, re: /(固件|续航|sleep|wi-fi|wifi|电量|外设|esp|嵌入式|note4)/i },
  { tag: 'plugin', narrow: true, re: /(插件|plugin|运维插件)/i },
  { tag: 'prompt', narrow: true, re: /(提示词|prompt)/i },
  { tag: 'security', narrow: false, re: /(密钥|秘钥|token|凭据|密码|权限|安全|付费|第三方服务|\.env)/i },
  { tag: 'git', narrow: false, re: /(提交|commit|push|合并分支|发版|\bpr\b)/i },
  { tag: 'scheduling', narrow: false, re: /(模型|渠道|调度|限额|额度|派单|review\s*闭环|models\.json)/i },
  { tag: 'notes', narrow: false, re: /(笔记|space_note|update|taskid)/i },
  { tag: 'cron', narrow: false, re: /(定时|cron|schedule|hub_schedule|space_schedule|延迟提醒)/i },
];

const NARROW_TOPIC_SET = new Set(DOMAIN_TOPICS.filter(t => t.narrow).map(t => t.tag));
const PRIMARY_NARROW_SET = new Set(['go', 'docker', 'browser', 'wechat', 'poster', 'firmware']);
const BUILTIN_TOPIC_SET = new Set(DOMAIN_TOPICS.map(t => t.tag));

export function inferDecisionTags(decision = {}) {
  const text = String(decision.rule || '');
  const tags = [];
  for (const topic of DOMAIN_TOPICS) {
    if (topic.re.test(text)) tags.push(topic.tag);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

export function effectiveAppliesTo(decision = {}) {
  return normalizeAppliesTo(decision.appliesTo) || inferAppliesTo(decision);
}

export function effectiveTags(decision = {}) {
  const explicit = normalizeTags(decision.tags);
  return explicit.length ? explicit : inferDecisionTags(decision);
}

export function inferRequiredClient(decision = {}) {
  const rule = String(decision.rule || '');
  if (/(Claude\s*Code\s*内|Opus\s*[\d.]*\s*执行任务时|调用\s*Sonnet\s*子代理)/i.test(rule)) return 'claude';
  if (/(Codex\s*执行任务时|Codex\s*内)/i.test(rule)) return 'codex';
  return null;
}

export function decisionVersionKey(decision = {}) {
  return `${decision.id || ''}:${decision.updatedAt || decision.createdAt || 0}`;
}

// 将过长规则精炼为适合附给 Worker 的单行紧凑文案（不修改原 rule）
export function compactRuleText(rule, maxChars = DEFAULT_WORKER_PROMPT_LIMITS.maxItemChars) {
  let text = String(rule || '')
    .replace(/\s+/g, ' ')
    .replace(/[（(]\s*(?:合并原|原)\s*D\d+[^)）]*[)）]/gi, '')
    .trim();
  if (text.length <= maxChars) return text;

  // 过长时先去掉较长的举例/解释括号（保留简短标识如域名/参数名）
  const stripped = text.replace(/[（(]([^)）]{12,})[)）]/g, '').replace(/\s+/g, ' ').replace(/([，,；;。])\1+/g, '$1').trim();
  if (stripped.length <= maxChars && stripped.length >= 16) return stripped;
  const candidate = stripped.length < text.length && stripped.length >= 16 ? stripped : text;
  if (candidate.length <= maxChars) return candidate;

  // 尽量在句末/分号/逗号处自然截断，避免生硬腰斩
  const slice = candidate.slice(0, maxChars - 1);
  const cut = Math.max(slice.lastIndexOf('；'), slice.lastIndexOf('。'), slice.lastIndexOf('，'), slice.lastIndexOf(';'), slice.lastIndexOf(','));
  if (cut >= Math.floor(maxChars * 0.55)) {
    return `${slice.slice(0, cut).trim()}…`;
  }
  return `${slice.trim()}…`;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'only', 'use', 'using', 'all', 'not',
  '一个', '一下', '这个', '那个', '我们', '你们', '他们', '可以', '需要', '应该', '直接', '以及',
  '进行', '使用', '处理', '修改', '完成', '之后', '时候', '问题', '内容', '功能', '相关', '方式',
  '模式', '默认', '所有', '每个', '部分', '不要', '不用', '不再', '必须', '优先', '保持', '保留',
  '任务', '项目', '规则', '决定', '习惯', '顺手', '遵循', '注意',
]);

// 仅用于匹配英文任务正文；不参与决定自动打标签，避免改变既有中文行为
const EN_TASK_CUES = {
  deploy: /\b(deploy(ed|ment|ing)?|ship(ping)?|release[sd]?|publish(ed|ing)?|rebuild|restart|roll ?out|go[- ]live)\b/i,
  docker: /\b(containers?|docker ?files?)\b/i,
  testing: /\b(tests?|testing|verify|verification|regression|urls?)\b/i,
  browser: /\b(browsers?|web ?forms?|scrap(e|ing)|taobao|jlcpcb)\b/i,
  wechat: /\b(we ?chat|weixin|official account)\b/i,
  web: /\b(web ?(site|page)s?|home ?page|detail page|archive|front[- ]?end|pages?|buttons?|modals?|pop-?ups?|components?|domain)\b/i,
  poster: /\b(posters?|qr ?codes?|cover image|long image)\b/i,
  news: /\b(news|morning (report|brief)|daily (brief|digest)|trending)\b/i,
  firmware: /\b(battery|embedded|power consumption)\b/i,
  security: /\b(secrets?|credentials?|passwords?|permissions?|api keys?|paid services?)\b/i,
  git: /\b(commit(ted|s)?|push(ed)?|merge[sd]?|pull request)\b/i,
  cron: /\b(scheduled?|cron|reminders?)\b/i,
};

const EN_STOPWORDS = new Set((
  'an to of in on or is are be it as at by do no when then after before without keep always never prefer ' +
  'task tasks project projects change changes code new add update fix make run most any each every can may ' +
  'should must you your their its also still than more less other via per file files done finished report ' +
  'work directly need needed first one please we our let go check show look if so up out'
).split(' '));

const EN_READ_ONLY_CUE_RE = /\b(check|show|list|look (at|up|into)|status|logs?|investigate|search|summari[sz]e|confirm|what|why|which)\b/i;
const EN_WRITE_ACTION_CUE_RE = /\b(fix|add|implement|update|change|modify|edit|refactor|remove|delete|deploy|release|publish|create|write|build|improve|adjust|rename|migrate|replace|merge|commit|push|design|configure|upgrade|redesign|tweak|polish)\b/i;
// "go ahead" / "go-live" 之类的口语不是 Go 语言
const EN_GO_IDIOM_RE = /\b(go[ -](ahead|live|back|through|over|to|on)|let'?s go)\b/gi;

function isEnglishText(text) {
  return /[a-z]{2}/i.test(text) && cjkCount(text) <= String(text).length * 0.1;
}

function extractKeywords(text) {
  const clean = String(text || '').toLowerCase();
  const tokens = new Set();
  // 英文/数字标识（>=2 字符）
  for (const m of clean.matchAll(/[a-z][a-z0-9_.-]{1,24}/g)) {
    const t = m[0].replace(/^[._-]+|[._-]+$/g, '');
    if (t.length >= 2 && !STOPWORDS.has(t)) tokens.add(t);
  }
  // 中文连续片段切 2-gram 与 3-gram（轻量零依赖相关性匹配）
  for (const m of clean.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const seg = m[0];
    if (seg.length <= 4 && !STOPWORDS.has(seg)) tokens.add(seg);
    for (let i = 0; i <= seg.length - 2; i++) {
      const bi = seg.slice(i, i + 2);
      if (!STOPWORDS.has(bi)) tokens.add(bi);
    }
    for (let i = 0; i <= seg.length - 3; i++) {
      const tri = seg.slice(i, i + 3);
      if (!STOPWORDS.has(tri)) tokens.add(tri);
    }
  }
  return tokens;
}

const READ_ONLY_CUE_RE = /(查一下|看看|列出|统计|状态|日志|git\s+status|git\s+log|git\s+diff|grep|搜索|问一下|确认一下|检查一下|盘点)/i;
const WRITE_ACTION_CUE_RE = /(改|修|加|新增|优化|重构|实现|开发|写|删|去掉|部署|上线|发布|发版|提交|构建|调整|微调|升级|迁移|替换|合并|整理|生成|推送|编译|补齐|接入|设计|配置)/i;
const BROAD_DEV_RULE_RE = /(修改完成|开发任务|改动|构建|提交|上线|发布|测试指引|汇报|线上\s*url|回复用|代码|单测)/i;

/**
 * 为指定 Worker 任务定向筛选少量高相关决定，并受条数与总字数预算约束。
 */
export function selectDecisionsForTask(decisions, task = {}, options = {}) {
  const project = task?.project ? normalizeScope(task.project) : null;
  const taskText = String(task?.text || task?.request || '').trim();
  const taskType = String(task?.taskType || '').trim().toLowerCase();
  const client = String(task?.client || '').trim().toLowerCase();
  const projectDesc = String(task?.projectDescription || '').trim();
  const lang = options.lang || task?.lang || resolveWorkerLang(client);
  const limits = lang === 'en' ? ENGLISH_WORKER_PROMPT_LIMITS : DEFAULT_WORKER_PROMPT_LIMITS;
  const englishTask = isEnglishText(taskText);
  const matchEnglish = lang === 'en' || englishTask;

  const maxItems = Math.max(1, Number(options.maxItems ?? limits.maxItems));
  const maxChars = Math.max(80, Number(options.maxChars ?? limits.maxChars));
  const maxItemChars = Math.max(36, Number(options.maxItemChars ?? limits.maxItemChars));
  const excludeKeys = options.excludeKeys instanceof Set
    ? options.excludeKeys
    : new Set(Array.isArray(options.excludeKeys) ? options.excludeKeys : []);

  const hasTaskText = taskText.length > 0;
  const isReadOnlyQuery = hasTaskText
    && (taskType === 'light' || READ_ONLY_CUE_RE.test(taskText) || (englishTask && EN_READ_ONLY_CUE_RE.test(taskText)))
    && !WRITE_ACTION_CUE_RE.test(taskText)
    && !(englishTask && EN_WRITE_ACTION_CUE_RE.test(taskText));

  const goTopicText = englishTask ? taskText.replace(EN_GO_IDIOM_RE, ' ') : taskText;
  const taskTags = new Set();
  for (const topic of DOMAIN_TOPICS) {
    const textForTopic = topic.tag === 'go' ? goTopicText : taskText;
    if (topic.re.test(textForTopic) || (englishTask && EN_TASK_CUES[topic.tag]?.test(taskText))) taskTags.add(topic.tag);
  }
  // 仅当任务本身涉及部署/构建/后端开发时，才借助项目简介补全技术栈标签（如 Go/Docker），避免只读查询被项目简介误命中
  const stackContext = `${project || ''} ${projectDesc}`.trim();
  if (!isReadOnlyQuery && (taskTags.has('deploy') || /(部署|构建|上线|容器|镜像|后端|接口|服务)/i.test(taskText) || (englishTask && /\b(back-?end|api|server|service)\b/i.test(taskText)))) {
    for (const stackTag of ['go', 'docker']) {
      const topic = DOMAIN_TOPICS.find(t => t.tag === stackTag);
      if (topic && topic.re.test(stackContext)) taskTags.add(stackTag);
    }
  }
  const taskKeywords = extractKeywords(taskText);
  const projectKeywords = extractKeywords(stackContext);

  const scored = [];
  for (const d of (decisions || [])) {
    if (!d?.id || !d?.rule) continue;
    const target = effectiveAppliesTo(d);
    if (target === 'router') continue;
    if (project && d.scope !== 'global' && d.scope !== project) continue;
    if (!project && options.scopes?.length) {
      const wanted = new Set(options.scopes.map(normalizeScope));
      if (!wanted.has(d.scope)) continue;
    }

    const reqClient = inferRequiredClient(d);
    if (reqClient && client && reqClient !== client) continue;
    if (reqClient && !client && hasTaskText && !taskText.toLowerCase().includes(reqClient)) continue;

    const dTags = effectiveTags(d);
    const dNarrowTags = dTags.filter(t => NARROW_TOPIC_SET.has(t));
    const matchedNarrowTags = dNarrowTags.filter(t => taskTags.has(t));
    const matchedBroadTags = dTags.filter(t => !NARROW_TOPIC_SET.has(t) && taskTags.has(t));

    // 规则与任务文本的直接关键词重合（仅把非内置自定义标签并入关键词，避免内置标签名如 git/web 误撞）
    const customTags = dTags.filter(t => !BUILTIN_TOPIC_SET.has(t));
    const dKeywords = extractKeywords(`${d.summary || ''} ${d.rule} ${customTags.join(' ')}`);
    if (matchEnglish) {
      for (const kw of extractKeywords(`${d.summaryEn || ''}`)) {
        if (!EN_STOPWORDS.has(kw)) dKeywords.add(kw);
      }
    }
    let directHits = 0;
    for (const kw of dKeywords) {
      if (taskKeywords.has(kw)) directHits++;
    }
    let projectDescHits = 0;
    for (const kw of dKeywords) {
      if (projectKeywords.has(kw) && !taskKeywords.has(kw)) projectDescHits++;
    }

    // 窄领域规则门控：如 Go/Docker/浏览器/公众号/海报/信源/固件等，
    // 当提供了具体任务文本时，必须命中至少一个窄领域标签或足够的直接关键词重合
    if (hasTaskText && dNarrowTags.length > 0) {
      if (matchedNarrowTags.length === 0 && directHits < 2) continue;
      // 特殊组合：同时标记了 go（如 Go 站点部署），任务或（部署时的）项目上下文必须确实涉及 go
      if (dNarrowTags.includes('go') && !taskTags.has('go') && !/\bgo\b|golang/i.test(goTopicText)) continue;
      // 含强产物/渠道主标签（如海报/公众号/固件/浏览器）且未命中该主标签，同时无任何直接关键词重合时，跳过附带提及误命中
      const unmatchedPrimary = dNarrowTags.filter(t => PRIMARY_NARROW_SET.has(t) && !taskTags.has(t));
      if (unmatchedPrimary.length > 0 && directHits === 0) continue;
    }

    let score = 0;
    score += Math.min(30, directHits * 6);
    if (!isReadOnlyQuery && (directHits > 0 || matchedNarrowTags.length > 0)) {
      score += Math.min(6, projectDescHits * 2);
    }
    score += matchedNarrowTags.length * 10;
    score += matchedBroadTags.length * 5;

    if (project && d.scope === project && !isReadOnlyQuery) {
      // 项目专属规则在匹配或广义适用时享有更高优先级
      if (!hasTaskText || dNarrowTags.length === 0 || matchedNarrowTags.length > 0 || directHits > 0) {
        score += 8;
      }
    }

    // 全局规则显式点名当前项目（如「包括 demoapp 在内...」）；只读查询不注入
    if (!isReadOnlyQuery && project && d.scope === 'global' && d.rule.toLowerCase().includes(project.toLowerCase())) {
      score += 6;
    }

    // 通用研发/护栏类规则（无未命中的窄领域限制）在非只读查询任务上给予基础分
    const isBroadRule = dNarrowTags.length === 0;
    if (!isReadOnlyQuery && isBroadRule) {
      if (d.kind === 'dont') score += 6;
      else if (target === 'worker' && d.scope === 'global') score += 6;
      else if (BROAD_DEV_RULE_RE.test(d.rule)) score += 6;
      else if (project && d.scope === project) score += 6;
    }

    // 无任务文本时（兼容旧调用），允许无窄领域或同项目规则通过
    if (!hasTaskText && score === 0) score = d.scope === project ? 8 : 6;

    const minScore = hasTaskText ? 6 : 1;
    if (score < minScore) continue;

    const versionKey = decisionVersionKey(d);
    scored.push({
      decision: d,
      id: d.id,
      scope: d.scope,
      appliesTo: target,
      tags: dTags,
      score,
      versionKey,
      alreadyInjected: excludeKeys.has(versionKey),
      text: lang === 'en'
        ? trimAtWord(englishDecisionText(d), maxItemChars)
        : normalizeSummary(d.summary) || compactRuleText(d.rule, maxItemChars),
    });
  }

  scored.sort((a, b) =>
    b.score - a.score ||
    ((b.scope === project ? 1 : 0) - (a.scope === project ? 1 : 0)) ||
    ((b.decision.pinned ? 1 : 0) - (a.decision.pinned ? 1 : 0)) ||
    ((b.decision.createdAt || 0) - (a.decision.createdAt || 0)),
  );

  // 先在完整 Top-K 内做预算筛选，再跳过本热窗口已注入过的同版本条目
  const selected = [];
  let usedChars = 0;
  const missingSummaryEn = [];
  for (const item of scored) {
    if (selected.length >= maxItems) break;
    if (item.alreadyInjected) continue;
    // 缺英文文案：不占预算、不记为已注入，补齐后即可正常附带
    if (!item.text) {
      missingSummaryEn.push(item.id);
      continue;
    }
    const lineLen = item.text.length + 3; // "- " + "\n"
    if (selected.length > 0 && usedChars + lineLen > maxChars) continue;
    selected.push(item);
    usedChars += lineLen;
  }

  return {
    selected,
    matchedCount: scored.length,
    skippedAlreadyInjected: scored.filter(s => s.alreadyInjected).map(s => s.id),
    totalChars: usedChars,
    lang,
    missingSummaryEn,
  };
}

// --- 每日整理（tidy）引擎：确定性安全整理 + 冲突/冗余/过时巡检 ---

function normalizeForCompare(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function charBigrams(text) {
  const s = normalizeForCompare(text);
  const set = new Set();
  if (s.length < 2) {
    if (s) set.add(s);
    return set;
  }
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

export function textSimilarity(a, b) {
  const sa = charBigrams(a);
  const sb = charBigrams(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const g of sa) if (sb.has(g)) inter++;
  const union = sa.size + sb.size - inter;
  return union ? inter / union : 0;
}

const CHANNEL_ENTITIES = [
  { id: 'claude-opus', re: /(claude-opus|opus\s*[\d.]+|claude\s*渠道|不再调用\s*claude|claude\/)/i },
  { id: 'claude-sonnet', re: /(claude-sonnet|sonnet\s*[\d.]+|claude\s*渠道|不再调用\s*claude)/i },
  { id: 'astra', re: /(gpt-6\.3-astra|\bastra\b)/i },
  { id: 'codebuddy', re: /(codebuddy|minimax-m4|hy4std)/i },
  { id: 'opencode', re: /(opencode|kimi-k)/i },
  { id: 'sensenova', re: /(sensenova)/i },
  { id: 'codex', re: /(\bcodex\b)/i },
];

const POSITIVE_POLARITY_RE = /(优先使用|保留启用|重新启用|仅保留启用|已恢复|使用\s*(?:claude|opus|sonnet|astra|codebuddy|codex))/i;
const NEGATIVE_POLARITY_RE = /(暂停|禁用|停用|不再调用|disable|下线)/i;
const TEMPORARY_RULE_RE = /(暂时|暂先|先暂停|待.*恢复|待用户通知|待后续明确恢复|临时)/i;
const RENAME_RULE_RE = /(?:由|把)[「"' ]*([\u4e00-\u9fa5A-Za-z0-9_-]{2,16})[」"' ]*(?:更名为|改为|修改为|改名为)[「"' ]*([\u4e00-\u9fa5A-Za-z0-9_-]{2,16})[」"' ]*/;
const EXPLICIT_MERGE_REF_RE = /(?:合并原|替代|取代|supersedes)\s*([D\d/,\s]+)/gi;

function extractEntityPolarities(rule) {
  const out = new Map();
  const clauses = String(rule || '').split(/[；;。，,\n]+/).map(c => c.trim()).filter(Boolean);
  for (const clause of clauses) {
    const pos = POSITIVE_POLARITY_RE.test(clause);
    const neg = NEGATIVE_POLARITY_RE.test(clause);
    if (!pos && !neg) continue;
    for (const ent of CHANNEL_ENTITIES) {
      if (!ent.re.test(clause)) continue;
      const pol = neg && !pos ? 'neg' : (pos && !neg ? 'pos' : (clause.indexOf('暂停') >= 0 || clause.indexOf('禁用') >= 0 ? 'neg' : 'pos'));
      if (!out.has(ent.id)) out.set(ent.id, pol);
    }
  }
  return out;
}

export function formatTidyReport(report) {
  if (!report) return '暂无整理记录。';
  const lines = [
    `已拍板决定整理报告（${report.dryRun ? '预演 dry-run' : '已执行'} · ${fmtDate(report.at)}）`,
    `活跃条目：${report.beforeCount} → ${report.afterCount}（变更 ${report.changes.length} 项，待关注 ${report.findings.length} 项）`,
  ];
  if (report.changes.length) {
    lines.push('自动整理变更：');
    for (const c of report.changes.slice(0, 20)) {
      if (c.type === 'classify') lines.push(`- [${c.id}] 归类适用侧：${appliesToLabel(c.after)} (${c.after})`);
      else if (c.type === 'tag') lines.push(`- [${c.id}] 补充标签：${(c.after || []).join(', ')}`);
      else if (c.type === 'summarize') lines.push(`- [${c.id}] 生成精简文案（${c.beforeLen}→${String(c.after || '').length}字）：${c.after}`);
      else if (c.type === 'retire_duplicate') lines.push(`- [${c.id}] 归档完全重复项（由 ${c.retiredBy} 覆盖）`);
      else if (c.type === 'retire_superseded') lines.push(`- [${c.id}] 归档已声明被 ${c.retiredBy} 合并的旧项`);
    }
    if (report.changes.length > 20) lines.push(`- ... 其余 ${report.changes.length - 20} 项见日志`);
  } else {
    lines.push('自动整理变更：无');
  }
  if (report.findings.length) {
    lines.push('待人工/Router 复核项（未自动删除）：');
    for (const f of report.findings) {
      lines.push(`- [${f.type}] (${(f.ids || []).join(', ')}) ${f.message}`);
    }
  } else {
    lines.push('待复核项：无（整体健康）');
  }
  return lines.join('\n');
}

export function createDecisionsStore({ filePath = paths().decisions, now = () => Date.now(), maxPerScope = MAX_PER_SCOPE } = {}) {
  let active = [];
  let retired = [];
  let tidyLog = [];
  let nextSeq = 1;
  let rev = 0;

  function load() {
    active = [];
    retired = [];
    tidyLog = [];
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed?.active)) active = parsed.active.filter(d => d?.id && d?.rule);
        if (Array.isArray(parsed?.retired)) retired = parsed.retired.filter(d => d?.id);
        if (Array.isArray(parsed?.tidyLog)) tidyLog = parsed.tidyLog.filter(e => e?.at);
      } catch {}
    }
    let maxNum = 0;
    for (const d of [...active, ...retired]) {
      const m = /^D(\d+)$/.exec(String(d.id));
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    nextSeq = maxNum + 1;
    rev++;
  }

  function persist({ bumpRev = true } = {}) {
    if (bumpRev) rev++;
    if (!filePath) return;
    privateDir(dirname(filePath));
    const payload = {
      active,
      retired: retired.slice(-MAX_RETIRED),
      ...(tidyLog.length ? { tidyLog: tidyLog.slice(-MAX_TIDY_LOG) } : {}),
    };
    atomicWriteFileSync(filePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  load();

  function get(id) {
    return active.find(d => d.id === String(id ?? '').trim()) || null;
  }

  function getRetired(id) {
    return retired.find(d => d.id === String(id ?? '').trim()) || null;
  }

  function list({ scope, kind, appliesTo } = {}) {
    const scopeFilter = scope === undefined || scope === '' ? null : normalizeScope(scope);
    const kindFilter = kind ? normalizeKind(kind) : null;
    const targetFilter = appliesTo ? normalizeAppliesTo(appliesTo) : null;
    return active.filter(d =>
      (!scopeFilter || d.scope === scopeFilter) &&
      (!kindFilter || d.kind === kindFilter) &&
      (!targetFilter || effectiveAppliesTo(d) === targetFilter),
    );
  }

  function listRetired(limit = 30) {
    return retired.slice(-Math.max(1, Number(limit) || 30));
  }

  function getTidyLog(limit = 10) {
    return tidyLog.slice(-Math.max(1, Number(limit) || 10)).reverse();
  }

  function retire(d, reason, byId) {
    active = active.filter(x => x.id !== d.id);
    retired.push({ ...d, retiredAt: now(), retiredReason: reason, ...(byId ? { retiredBy: byId } : {}) });
  }

  // supersedes：被顶替的旧决定 ID（可为数组）。作用域已满且未指定 supersedes 时拒绝写入。
  function add({ rule, quote = '', kind = 'do', scope = 'global', supersedes, source = 'router', appliesTo, tags, summary, summaryEn, pinned } = {}) {
    const cleanRule = String(rule ?? '').replace(/\s+/g, ' ').trim();
    if (!cleanRule) throw new Error('决定内容(rule)不能为空');
    const cleanScope = normalizeScope(scope);
    const replaced = (Array.isArray(supersedes) ? supersedes : (supersedes ? [supersedes] : []))
      .map(id => {
        const d = get(id);
        if (!d) throw new Error(`要替换的决定不存在：${id}`);
        return d;
      });
    const remaining = list({ scope: cleanScope }).filter(d => !replaced.includes(d));
    if (remaining.length >= maxPerScope) {
      throw new Error(`「${cleanScope === 'global' ? '全局' : cleanScope}」已有 ${remaining.length} 条决定（上限 ${maxPerScope}），请用 supersedes 替换或先合并/删除旧决定`);
    }
    const ts = now();
    const cleanKind = normalizeKind(kind);
    const resolvedAppliesTo = normalizeAppliesTo(appliesTo) || inferAppliesTo({ rule: cleanRule, scope: cleanScope, kind: cleanKind });
    const resolvedTags = normalizeTags(tags);
    const finalTags = resolvedTags.length ? resolvedTags : inferDecisionTags({ rule: cleanRule });
    const cleanSummary = normalizeSummary(summary);
    const cleanSummaryEn = normalizeSummaryEn(summaryEn);
    const decision = {
      id: `D${String(nextSeq++).padStart(3, '0')}`,
      kind: cleanKind,
      scope: cleanScope,
      appliesTo: resolvedAppliesTo,
      ...(finalTags.length ? { tags: finalTags } : {}),
      rule: cleanRule.slice(0, 200),
      ...(cleanSummary ? { summary: cleanSummary } : {}),
      ...(cleanSummaryEn ? { summaryEn: cleanSummaryEn } : {}),
      quote: String(quote ?? '').trim().slice(0, 300),
      ...(pinned ? { pinned: true } : {}),
      source: String(source || 'router'),
      createdAt: ts,
      ...(replaced.length ? { supersedes: replaced.map(d => d.id) } : {}),
    };
    for (const d of replaced) retire(d, 'superseded', decision.id);
    active.push(decision);
    persist();
    return { decision, replaced: replaced.map(d => d.id) };
  }

  function update(id, patch = {}) {
    const d = get(id);
    if (!d) throw new Error(`未找到决定：${id}`);
    const nextScope = patch.scope !== undefined ? normalizeScope(patch.scope) : d.scope;
    if (nextScope !== d.scope) {
      const targetCount = list({ scope: nextScope }).length;
      if (targetCount >= maxPerScope) {
        throw new Error(`目标作用域「${nextScope === 'global' ? '全局' : nextScope}」已达上限 ${maxPerScope}`);
      }
    }
    let changed = false;
    if (patch.rule !== undefined) {
      const cleanRule = String(patch.rule ?? '').replace(/\s+/g, ' ').trim();
      if (!cleanRule) throw new Error('决定内容(rule)不能为空');
      if (cleanRule.slice(0, 200) !== d.rule) {
        d.rule = cleanRule.slice(0, 200);
        // 规则变了旧译文即过时；本次未给新 summaryEn 就清掉，交由 tidy 提示补齐
        if (patch.summaryEn === undefined) delete d.summaryEn;
        changed = true;
      }
    }
    if (patch.quote !== undefined) {
      const cleanQuote = String(patch.quote ?? '').trim().slice(0, 300);
      if (cleanQuote !== (d.quote || '')) {
        d.quote = cleanQuote;
        changed = true;
      }
    }
    if (patch.kind !== undefined) {
      const cleanKind = normalizeKind(patch.kind);
      if (cleanKind !== d.kind) {
        d.kind = cleanKind;
        changed = true;
      }
    }
    if (nextScope !== d.scope) {
      d.scope = nextScope;
      changed = true;
    }
    if (patch.appliesTo !== undefined) {
      const nextTarget = normalizeAppliesTo(patch.appliesTo) || inferAppliesTo(d);
      if (nextTarget !== d.appliesTo) {
        d.appliesTo = nextTarget;
        changed = true;
      }
    }
    if (patch.tags !== undefined) {
      const nextTags = normalizeTags(patch.tags);
      const prev = JSON.stringify(d.tags || []);
      if (JSON.stringify(nextTags) !== prev) {
        if (nextTags.length) d.tags = nextTags;
        else delete d.tags;
        changed = true;
      }
    }
    if (patch.summary !== undefined) {
      const nextSummary = normalizeSummary(patch.summary);
      if (nextSummary !== (d.summary || '')) {
        if (nextSummary) d.summary = nextSummary;
        else delete d.summary;
        changed = true;
      }
    }
    if (patch.summaryEn !== undefined) {
      const nextSummaryEn = normalizeSummaryEn(patch.summaryEn);
      if (nextSummaryEn !== (d.summaryEn || '')) {
        if (nextSummaryEn) d.summaryEn = nextSummaryEn;
        else delete d.summaryEn;
        changed = true;
      }
    }
    if (patch.pinned !== undefined) {
      const nextPinned = Boolean(patch.pinned);
      if (nextPinned !== Boolean(d.pinned)) {
        if (nextPinned) d.pinned = true;
        else delete d.pinned;
        changed = true;
      }
    }
    if (changed) {
      d.updatedAt = now();
      persist();
    }
    return { decision: d, changed };
  }

  function remove(id, reason = 'revoked') {
    const d = get(id);
    if (!d) throw new Error(`未找到决定：${id}`);
    retire(d, reason);
    persist();
    return d;
  }

  function restore(id) {
    const cleanId = String(id ?? '').trim();
    const idx = retired.findIndex(d => d.id === cleanId);
    if (idx < 0) throw new Error(`归档列表中未找到决定：${cleanId}`);
    const entry = retired[idx];
    if (get(cleanId)) throw new Error(`决定 ${cleanId} 已在活跃列表中`);
    const targetScope = normalizeScope(entry.scope);
    if (list({ scope: targetScope }).length >= maxPerScope) {
      throw new Error(`「${targetScope === 'global' ? '全局' : targetScope}」已达上限 ${maxPerScope}，请先腾出空间再恢复 ${cleanId}`);
    }
    retired.splice(idx, 1);
    const restored = { ...entry };
    delete restored.retiredAt;
    delete restored.retiredReason;
    delete restored.retiredBy;
    restored.restoredAt = now();
    restored.updatedAt = restored.restoredAt;
    active.push(restored);
    persist();
    return restored;
  }

  // 安全整理引擎：
  // 1. 仅自动执行无损/确定性变更（补全 appliesTo/tags、为长 Worker 规则生成 summary、归档完全重复或已显式声明合并的旧条目）
  // 2. 对相似待合并、潜在冲突、旧品牌名残留、长期临时禁用、临近上限等仅输出 findings，绝不静默误删长期规则
  // 3. 完整记录 tidyLog 方便回溯；归档项均可通过 restore(id) 一键还原
  function tidy({ dryRun = false, trigger = 'manual', staleTempDays = 14, nowMs = now() } = {}) {
    const beforeCount = active.length;
    const changes = [];
    const findings = [];
    const working = active.map(d => ({ ...d, ...(d.tags ? { tags: [...d.tags] } : {}) }));
    const toRetire = new Map(); // id -> { reason, byId, type }

    // 1. 补全适用侧、标签、长文案精简摘要
    for (const d of working) {
      const inferredTarget = inferAppliesTo(d);
      if (!normalizeAppliesTo(d.appliesTo)) {
        d.appliesTo = inferredTarget;
        d.updatedAt = nowMs;
        changes.push({ type: 'classify', id: d.id, after: inferredTarget });
      }
      const existingTags = normalizeTags(d.tags);
      if (!existingTags.length) {
        const inferred = inferDecisionTags(d);
        if (inferred.length) {
          d.tags = inferred;
          d.updatedAt = nowMs;
          changes.push({ type: 'tag', id: d.id, after: inferred });
        }
      }
      if (effectiveAppliesTo(d) !== 'router' && !normalizeSummary(d.summary) && (d.rule.length > 68 || /[（(]\s*(?:合并原|原)\s*D\d+/i.test(d.rule))) {
        const compact = compactRuleText(d.rule, 84);
        if (compact && compact.length <= d.rule.length - 6) {
          d.summary = compact;
          d.updatedAt = nowMs;
          changes.push({ type: 'summarize', id: d.id, beforeLen: d.rule.length, after: compact });
        }
      }
    }

    // 2. 同作用域完全重复项归档（保留 pinned 或最新条）
    const byNormKey = new Map();
    for (const d of working) {
      const norm = normalizeForCompare(d.rule);
      if (!norm) continue;
      const key = `${d.scope}::${d.kind}::${norm}`;
      const listForKey = byNormKey.get(key) || [];
      listForKey.push(d);
      byNormKey.set(key, listForKey);
    }
    for (const group of byNormKey.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || ((b.createdAt || 0) - (a.createdAt || 0)));
      const keeper = group[0];
      for (const dup of group.slice(1)) {
        if (dup.pinned) continue;
        toRetire.set(dup.id, { reason: 'tidy_duplicate', byId: keeper.id, type: 'retire_duplicate' });
      }
    }

    // 3. 检查新条目中显式声明「合并原 Dxxx / 替代 Dxxx」但旧条目仍在 active 中的情况
    const byId = new Map(working.map(d => [d.id, d]));
    for (const d of working) {
      if (toRetire.has(d.id)) continue;
      const hay = `${d.rule} ${d.quote || ''}`;
      for (const m of hay.matchAll(EXPLICIT_MERGE_REF_RE)) {
        for (const idMatch of m[1].matchAll(/D\d{3,}/g)) {
          const refId = idMatch[0];
          const old = byId.get(refId);
          if (!old || old.id === d.id || old.scope !== d.scope || old.pinned || toRetire.has(old.id)) continue;
          if ((d.createdAt || 0) >= (old.createdAt || 0)) {
            toRetire.set(old.id, { reason: 'tidy_superseded', byId: d.id, type: 'retire_superseded' });
          }
        }
      }
    }

    for (const [id, info] of toRetire.entries()) {
      changes.push({ type: info.type, id, retiredBy: info.byId, reason: info.reason });
    }

    const remaining = working.filter(d => !toRetire.has(d.id));

    // 4. 巡检待复核项（绝不自动删改，只产出清晰建议）
    const byScope = new Map();
    for (const d of remaining) {
      const arr = byScope.get(d.scope) || [];
      arr.push(d);
      byScope.set(d.scope, arr);
    }

    const staleMs = Math.max(1, Number(staleTempDays) || 14) * 86_400_000;

    const untranslated = remaining.filter(d => effectiveAppliesTo(d) !== 'router' && !englishDecisionText(d)).map(d => d.id);
    if (untranslated.length) {
      findings.push({
        type: 'missing_summary_en',
        ids: untranslated,
        message: `${untranslated.join('/')} 缺少 summaryEn，英文 Worker（Claude）不会收到；请用 space_decision(action=update) 补充`,
      });
    }
    for (const [scope, items] of byScope.entries()) {
      const scopeLabel = scope === 'global' ? '全局' : scope;

      // 4a. 作用域临近上限
      if (items.length >= Math.max(3, maxPerScope - 2)) {
        findings.push({
          type: 'near_cap',
          scope,
          ids: items.map(d => d.id),
          message: `作用域「${scopeLabel}」已有 ${items.length}/${maxPerScope} 条决定，建议合并精简避免触达上限`,
        });
      }

      // 4b. 更名残留检测（如 D029 将「旧名」更名为「新名」，其余旧条仍含旧称）
      const renames = [];
      for (const d of items) {
        const m = RENAME_RULE_RE.exec(d.rule);
        if (m && m[1] !== m[2]) renames.push({ by: d, oldTerm: m[1], newTerm: m[2] });
      }
      for (const rn of renames) {
        const staleRefs = items.filter(d => d.id !== rn.by.id && d.rule.includes(rn.oldTerm));
        if (staleRefs.length) {
          findings.push({
            type: 'outdated_term',
            scope,
            ids: [rn.by.id, ...staleRefs.map(d => d.id)],
            message: `${rn.by.id} 已将「${rn.oldTerm}」更名为「${rn.newTerm}」，但 ${staleRefs.map(d => d.id).join('/')} 仍沿用旧称`,
          });
        }
      }

      // 4c. 同作用域两两对比：渠道/模型冲突 & 高度相似待合并
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i];
          const b = items[j];
          const polA = extractEntityPolarities(a.rule);
          const polB = extractEntityPolarities(b.rule);
          const conflictedEntities = [];
          for (const [ent, pa] of polA.entries()) {
            const pb = polB.get(ent);
            if (pb && pa !== pb) conflictedEntities.push(ent);
          }
          if (conflictedEntities.length) {
            findings.push({
              type: 'conflict',
              scope,
              ids: [a.id, b.id],
              message: `${a.id} 与 ${b.id} 对 ${conflictedEntities.join('/')} 的启停或优先级存在潜在冲突，请确认是否合并或由新决定取代旧决定`,
            });
            continue;
          }

          const sim = textSimilarity(a.rule, b.rule);
          const tagsA = new Set(effectiveTags(a));
          const tagsB = new Set(effectiveTags(b));
          let narrowShared = 0;
          for (const t of tagsA) if (NARROW_TOPIC_SET.has(t) && tagsB.has(t)) narrowShared++;
          if (sim >= 0.42 || (narrowShared >= 2 && sim >= 0.16)) {
            findings.push({
              type: 'similar',
              scope,
              ids: [a.id, b.id],
              similarity: Number(sim.toFixed(2)),
              message: `${a.id} 与 ${b.id} 主题高度重叠（相似度 ${Math.round(sim * 100)}%），可考虑合并为一条更精炼的规则`,
            });
          }
        }
      }

      // 4d. 过期临时规则 & 过长 Worker 规则
      for (const d of items) {
        if (TEMPORARY_RULE_RE.test(d.rule) && d.createdAt && (nowMs - d.createdAt) >= staleMs) {
          const days = Math.floor((nowMs - d.createdAt) / 86_400_000);
          findings.push({
            type: 'stale_temporary',
            scope,
            ids: [d.id],
            message: `${d.id} 属于临时性规则（已存在 ${days} 天），建议确认是否仍需保留或已恢复`,
          });
        }
        if (effectiveAppliesTo(d) !== 'router' && d.rule.length > 120) {
          findings.push({
            type: 'verbose',
            scope,
            ids: [d.id],
            message: `${d.id} 原文较长（${d.rule.length} 字），已自动生成精简摘要用于 Worker 注入，也可酌情精炼原文`,
          });
        }
      }
    }

    const report = {
      at: nowMs,
      dryRun: Boolean(dryRun),
      trigger: String(trigger || 'manual'),
      beforeCount,
      afterCount: remaining.length,
      changes,
      findings,
    };

    if (!dryRun) {
      const hadMutation = changes.length > 0;
      if (hadMutation) {
        const retiredSnapshot = [];
        for (const orig of active) {
          const info = toRetire.get(orig.id);
          if (info) {
            retiredSnapshot.push({ ...orig, retiredAt: nowMs, retiredReason: info.reason, retiredBy: info.byId });
          }
        }
        active = remaining;
        retired.push(...retiredSnapshot);
      }
      tidyLog.push({
        at: report.at,
        trigger: report.trigger,
        beforeCount: report.beforeCount,
        afterCount: report.afterCount,
        changesCount: changes.length,
        findingsCount: findings.length,
        changes: changes.slice(0, 30),
        findings: findings.slice(0, 20),
      });
      persist({ bumpRev: hadMutation });
    }

    return report;
  }

  // 生成注入给 Agent 的紧凑文本；scopes 为空数组时表示全部。
  // natural=true 用于发给 Worker：按任务定向筛选高相关条目 + 限制条数与字数；无相关条目时返回空串。
  function formatForPrompt({ scopes = [], natural = false, task = null, lang, maxItems, maxChars, maxItemChars, excludeKeys } = {}) {
    if (natural) {
      const targetTask = task || (scopes.length ? { project: scopes.find(s => normalizeScope(s) !== 'global') || null } : {});
      const { selected, lang: usedLang } = selectDecisionsForTask(active, targetTask, {
        scopes,
        lang,
        maxItems,
        maxChars,
        maxItemChars,
        excludeKeys,
      });
      return formatWorkerBlock(selected, usedLang);
    }

    const wanted = scopes.length ? new Set(scopes.map(normalizeScope)) : null;
    const items = active.filter(d => !wanted || wanted.has(d.scope));
    if (!items.length) return '';
    const lines = ['【已拍板决定】以下是用户明确拍板的决定，遇到同类问题直接照办，不要再问第二遍：'];
    for (const d of items) {
      const where = d.scope === 'global' ? '全局' : d.scope;
      const tag = d.kind === 'dont' ? '不做' : '定';
      const side = effectiveAppliesTo(d);
      const sideTag = side === 'router' ? '·仅Router' : (side === 'worker' ? '·仅Worker' : '');
      const quote = d.quote ? `（原话：「${d.quote}」）` : '';
      lines.push(`- [${d.id}·${tag}·${where}·${fmtDate(d.createdAt)}${sideTag}] ${d.rule}${quote}`);
    }
    return lines.join('\n');
  }

  function selectForTask(task = {}, options = {}) {
    const result = selectDecisionsForTask(active, task, options);
    const text = formatWorkerBlock(result.selected, result.lang);
    return {
      rev,
      text,
      items: result.selected,
      ids: result.selected.map(item => item.id),
      versionKeys: result.selected.map(item => item.versionKey),
      matchedCount: result.matchedCount,
      skippedAlreadyInjected: result.skippedAlreadyInjected,
      lang: result.lang,
      missingSummaryEn: result.missingSummaryEn,
    };
  }

  return {
    filePath,
    load,
    get,
    getRetired,
    list,
    listRetired,
    getTidyLog,
    add,
    update,
    remove,
    restore,
    tidy,
    selectForTask,
    formatForPrompt,
    count: () => active.length,
    rev: () => rev,
  };
}

// Worker 回复是否在「等用户拍板」：只看末尾一段，避免正文里引用的问句误判
const ASK_KEYWORDS = /(请确认|请决定|请选择|请指示|是否需要|是否要|是否继续|要不要|需不需要|你希望|您希望|你想要|您想要|选哪|哪种方案|哪个方案|等你确认|等待确认|待确认|需要你|需要您|拍板|how should i|should i|do you want|would you like|please confirm)/i;
export function detectWorkerAsk(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  if (/```lightspace[\s\S]*"ask"/.test(raw)) return true;
  const tail = raw.slice(-300);
  if (/[?？]\s*[)）」』"'`*]*\s*$/.test(tail)) return true;
  return ASK_KEYWORDS.test(tail);
}
