// 「已拍板决定」：只记用户明确拍板的决定（定的事 / 不做的事），带原话与日期。
// 克制原则：只收决策不收过程；每个作用域有硬上限，满了必须替换/合并；新决定通过 supersedes 顶替旧决定。
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync, paths, privateDir } from './runtime.mjs';

export const DECISION_KINDS = [
  { id: 'do', label: '定的事' },
  { id: 'dont', label: '不做的事' },
];
export const MAX_PER_SCOPE = 15;
const MAX_RETIRED = 50;

export function normalizeKind(raw) {
  const k = String(raw ?? '').trim().toLowerCase();
  if (['dont', "don't", 'no', 'reject', '不做', '不做的事', '拒绝'].includes(k)) return 'dont';
  return 'do';
}

export function kindLabel(kind) {
  return DECISION_KINDS.find(k => k.id === normalizeKind(kind))?.label || '定的事';
}

export function normalizeScope(raw) {
  const s = String(raw ?? '').trim();
  return !s || s === '*' || s.toLowerCase() === 'global' || s === '全局' ? 'global' : s;
}

function fmtDate(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function createDecisionsStore({ filePath = paths().decisions, now = () => Date.now(), maxPerScope = MAX_PER_SCOPE } = {}) {
  let active = [];
  let retired = [];
  let nextSeq = 1;
  let rev = 0;

  function load() {
    active = [];
    retired = [];
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed?.active)) active = parsed.active.filter(d => d?.id && d?.rule);
        if (Array.isArray(parsed?.retired)) retired = parsed.retired.filter(d => d?.id);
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

  function persist() {
    rev++;
    if (!filePath) return;
    privateDir(dirname(filePath));
    atomicWriteFileSync(filePath, JSON.stringify({ active, retired: retired.slice(-MAX_RETIRED) }, null, 2), { mode: 0o600 });
  }

  load();

  function get(id) {
    return active.find(d => d.id === String(id ?? '').trim()) || null;
  }

  function list({ scope, kind } = {}) {
    const scopeFilter = scope === undefined || scope === '' ? null : normalizeScope(scope);
    const kindFilter = kind ? normalizeKind(kind) : null;
    return active.filter(d =>
      (!scopeFilter || d.scope === scopeFilter) &&
      (!kindFilter || d.kind === kindFilter),
    );
  }

  function retire(d, reason, byId) {
    active = active.filter(x => x.id !== d.id);
    retired.push({ ...d, retiredAt: now(), retiredReason: reason, ...(byId ? { retiredBy: byId } : {}) });
  }

  // supersedes：被顶替的旧决定 ID（可为数组）。作用域已满且未指定 supersedes 时拒绝写入。
  function add({ rule, quote = '', kind = 'do', scope = 'global', supersedes, source = 'router' } = {}) {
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
    const decision = {
      id: `D${String(nextSeq++).padStart(3, '0')}`,
      kind: normalizeKind(kind),
      scope: cleanScope,
      rule: cleanRule.slice(0, 200),
      quote: String(quote ?? '').trim().slice(0, 300),
      source: String(source || 'router'),
      createdAt: ts,
      ...(replaced.length ? { supersedes: replaced.map(d => d.id) } : {}),
    };
    for (const d of replaced) retire(d, 'superseded', decision.id);
    active.push(decision);
    persist();
    return { decision, replaced: replaced.map(d => d.id) };
  }

  function remove(id, reason = 'revoked') {
    const d = get(id);
    if (!d) throw new Error(`未找到决定：${id}`);
    retire(d, reason);
    persist();
    return d;
  }

  // 生成注入给 Agent 的紧凑文本；scopes 为空数组时表示全部
  function formatForPrompt({ scopes = [] } = {}) {
    const wanted = scopes.length ? new Set(scopes.map(normalizeScope)) : null;
    const items = active.filter(d => !wanted || wanted.has(d.scope));
    if (!items.length) return '';
    const lines = ['【已拍板决定】以下是用户明确拍板的决定，遇到同类问题直接照办，不要再问第二遍：'];
    for (const d of items) {
      const where = d.scope === 'global' ? '全局' : d.scope;
      const tag = d.kind === 'dont' ? '不做' : '定';
      const quote = d.quote ? `（原话：「${d.quote}」）` : '';
      lines.push(`- [${d.id}·${tag}·${where}·${fmtDate(d.createdAt)}] ${d.rule}${quote}`);
    }
    return lines.join('\n');
  }

  return {
    filePath,
    load,
    get,
    list,
    add,
    remove,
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
