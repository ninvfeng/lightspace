// Light Space Notes store: lightweight persistent scratchpad for ideas, todos, thoughts, and memos.
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync, paths, privateDir } from './runtime.mjs';

export const NOTE_CATEGORIES = [
  { id: 'memo', label: '随记' },
  { id: 'idea', label: '想法' },
  { id: 'todo', label: '待办' },
  { id: 'thought', label: '感悟' },
];

const CATEGORY_ALIASES = new Map([
  ['memo', 'memo'],
  ['随记', 'memo'],
  ['碎碎念', 'memo'],
  ['杂记', 'memo'],
  ['笔记', 'memo'],
  ['idea', 'idea'],
  ['想法', 'idea'],
  ['灵感', 'idea'],
  ['点子', 'idea'],
  ['todo', 'todo'],
  ['待办', 'todo'],
  ['想做的事', 'todo'],
  ['计划', 'todo'],
  ['thought', 'thought'],
  ['感悟', 'thought'],
  ['思考', 'thought'],
  ['心得', 'thought'],
]);

export function normalizeCategory(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key) return 'memo';
  return CATEGORY_ALIASES.get(key) || 'memo';
}

export function categoryLabel(category) {
  const norm = normalizeCategory(category);
  return NOTE_CATEGORIES.find(c => c.id === norm)?.label || '随记';
}

export function normalizeTags(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw)
    ? raw
    : String(raw).split(/[,，、\s]+/);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const t = String(item ?? '').trim().replace(/^#+/, '');
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out.slice(0, 12);
}

export function deriveNoteTitle(title, content) {
  const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (cleanTitle) return cleanTitle.slice(0, 60);
  const firstLine = String(content ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(Boolean) || '未命名笔记';
  const stripped = firstLine.replace(/^[#\-*>\s]+/, '').trim() || firstLine;
  return stripped.length > 36 ? `${stripped.slice(0, 36)}…` : stripped;
}

export const NOTE_STATUSES = ['open', 'done', 'archived'];

export function normalizeNoteStatus(status, fallback = 'open') {
  const s = String(status ?? '').trim().toLowerCase();
  if (['archived', 'archive', '归档', '已归档'].includes(s)) return 'archived';
  if (['done', 'processed', 'closed', '已处理', '完成'].includes(s)) return 'done';
  if (['open', 'todo', 'pending', '未处理'].includes(s)) return 'open';
  return fallback;
}

export function normalizeNoteUpdates(updates, now = () => Date.now()) {
  if (!Array.isArray(updates)) return [];
  const seen = new Set();
  const out = [];
  for (const u of updates) {
    if (!u || typeof u !== 'object') continue;
    const summary = String(u.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!summary) continue;
    let id = String(u.id || '').trim();
    if (!id || seen.has(id)) id = `U${out.length + 1}`;
    while (seen.has(id)) id = `${id}_`;
    seen.add(id);
    const taskId = String(u.taskId ?? '').trim();
    out.push({
      id,
      summary,
      ...(taskId ? { taskId } : {}),
      createdAt: Number(u.createdAt) || now(),
    });
  }
  return out;
}

export function formatNoteId(num) {
  return `N${String(num).padStart(3, '0')}`;
}

export function createNotesStore({ filePath = paths().notes, now = () => Date.now() } = {}) {
  let notes = [];
  let nextSeq = 1;

  function syncSequenceAndMigrate() {
    let maxNum = 0;
    let needsMigrate = false;
    for (const n of notes) {
      const m = /^N(\d+)$/.exec(String(n.id || ''));
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
      else needsMigrate = true;
    }
    if (needsMigrate) {
      const byTime = [...notes].sort((a, b) => (a.createdAt - b.createdAt));
      for (const n of byTime) {
        if (!/^N(\d+)$/.test(String(n.id || ''))) {
          maxNum += 1;
          n.id = formatNoteId(maxNum);
        }
      }
      persist();
    }
    nextSeq = Math.max(nextSeq, maxNum + 1);
  }

  // 兼容旧数据：无 updates/status 字段时视为 open；有 updates 但没 status 时按已处理处理
  function loadUpdateFields(n) {
    const updates = normalizeNoteUpdates(n.updates, now);
    const status = normalizeNoteStatus(n.status, updates.length ? 'done' : 'open');
    return { status, updates };
  }

  function load() {
    if (!filePath || !existsSync(filePath)) {
      notes = [];
      nextSeq = 1;
      return notes;
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) {
        notes = parsed
          .filter(n => n && typeof n === 'object' && n.id)
          .map(n => ({
            id: String(n.id),
            title: deriveNoteTitle(n.title, n.content),
            content: String(n.content ?? ''),
            category: normalizeCategory(n.category),
            tags: normalizeTags(n.tags),
            source: String(n.source || 'panel'),
            createdAt: Number(n.createdAt) || now(),
            updatedAt: Number(n.updatedAt) || Number(n.createdAt) || now(),
            ...loadUpdateFields(n),
          }));
      }
    } catch {
      notes = [];
    }
    syncSequenceAndMigrate();
    return notes;
  }

  function persist() {
    if (!filePath) return;
    privateDir(dirname(filePath));
    atomicWriteFileSync(filePath, JSON.stringify(notes, null, 2), { mode: 0o600 });
  }

  load();

  // status 为空时默认排除已归档；'all' 包含全部；'archived' 只看归档
  function list({ category = '', tag = '', query = '', status = '', limit = 100 } = {}) {
    const statusFilter = status && status !== 'all' ? normalizeNoteStatus(status, '') : '';
    const hideArchived = !status;
    const catFilter = category && category !== 'all' ? normalizeCategory(category) : '';
    const tagFilter = String(tag ?? '').trim().toLowerCase();
    const q = String(query ?? '').trim().toLowerCase();
    const filtered = notes.filter(n => {
      if (catFilter && n.category !== catFilter) return false;
      if (statusFilter && n.status !== statusFilter) return false;
      if (hideArchived && n.status === 'archived') return false;
      if (tagFilter && !n.tags.some(t => t.toLowerCase() === tagFilter)) return false;
      if (q) {
        const hay = `${n.title}\n${n.content}\n${n.tags.join(' ')}\n${n.updates.map(u => `${u.summary} ${u.taskId || ''}`).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    filtered.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
    const max = Math.max(1, Math.min(500, Number(limit) || 100));
    return filtered.slice(0, max);
  }

  function get(id) {
    const target = String(id ?? '').trim();
    if (!target) return null;
    return notes.find(n => n.id === target) || null;
  }

  function add({ title = '', content = '', category = 'memo', tags = [], source = 'router' } = {}) {
    const cleanContent = String(content ?? '').trim();
    const cleanTitle = String(title ?? '').trim();
    if (!cleanContent && !cleanTitle) {
      throw new Error('笔记标题和内容不能同时为空');
    }
    const ts = now();
    const note = {
      id: formatNoteId(nextSeq++),
      title: deriveNoteTitle(cleanTitle, cleanContent),
      content: cleanContent || cleanTitle,
      category: normalizeCategory(category),
      tags: normalizeTags(tags),
      source: String(source || 'router'),
      createdAt: ts,
      updatedAt: ts,
      status: 'open',
      updates: [],
    };
    notes.push(note);
    persist();
    return note;
  }

  function update(id, patch = {}) {
    const note = get(id);
    if (!note) throw new Error(`未找到笔记：${id}`);
    const nextContent = patch.content !== undefined ? String(patch.content).trim() : note.content;
    const nextTitle = patch.title !== undefined
      ? deriveNoteTitle(patch.title, nextContent)
      : (patch.content !== undefined && !note.title ? deriveNoteTitle('', nextContent) : note.title);
    if (!nextContent && !nextTitle) {
      throw new Error('笔记标题和内容不能同时为空');
    }
    note.title = nextTitle;
    note.content = nextContent || nextTitle;
    if (patch.category !== undefined) note.category = normalizeCategory(patch.category);
    if (patch.tags !== undefined) note.tags = normalizeTags(patch.tags);
    if (patch.status !== undefined) note.status = normalizeNoteStatus(patch.status, note.status);
    note.updatedAt = now();
    persist();
    return note;
  }

  function nextUpdateId(note) {
    let max = 0;
    for (const u of note.updates) {
      const m = /^U(\d+)$/.exec(u.id);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return `U${max + 1}`;
  }

  // 追加处理结果；默认把笔记标记为 done，可传 status='open' 保持未处理
  function addUpdate(id, { summary = '', taskId = '', status } = {}) {
    const note = get(id);
    if (!note) throw new Error(`未找到笔记：${id}`);
    const clean = normalizeNoteUpdates([{ id: 'tmp', summary, taskId }], now)[0];
    if (!clean) throw new Error('处理结果摘要不能为空');
    const upd = { ...clean, id: nextUpdateId(note), createdAt: now() };
    note.updates.push(upd);
    note.status = normalizeNoteStatus(status, 'done');
    note.updatedAt = upd.createdAt;
    persist();
    return { note, update: upd };
  }

  function editUpdate(id, updateId, patch = {}) {
    const note = get(id);
    if (!note) throw new Error(`未找到笔记：${id}`);
    const upd = note.updates.find(u => u.id === String(updateId ?? '').trim());
    if (!upd) throw new Error(`未找到处理记录：${updateId}`);
    if (patch.summary !== undefined) {
      const clean = normalizeNoteUpdates([{ id: 'tmp', summary: patch.summary }], now)[0];
      if (!clean) throw new Error('处理结果摘要不能为空');
      upd.summary = clean.summary;
    }
    if (patch.taskId !== undefined) {
      const t = String(patch.taskId ?? '').trim();
      if (t) upd.taskId = t;
      else delete upd.taskId;
    }
    if (patch.status !== undefined) note.status = normalizeNoteStatus(patch.status, note.status);
    note.updatedAt = now();
    persist();
    return { note, update: upd };
  }

  function removeUpdate(id, updateId) {
    const note = get(id);
    if (!note) throw new Error(`未找到笔记：${id}`);
    const idx = note.updates.findIndex(u => u.id === String(updateId ?? '').trim());
    if (idx < 0) throw new Error(`未找到处理记录：${updateId}`);
    const [removed] = note.updates.splice(idx, 1);
    if (!note.updates.length && note.status === 'done') note.status = 'open';
    note.updatedAt = now();
    persist();
    return { note, update: removed };
  }

  function remove(id) {
    const target = String(id ?? '').trim();
    const idx = notes.findIndex(n => n.id === target);
    if (idx < 0) throw new Error(`未找到笔记：${id}`);
    const [removed] = notes.splice(idx, 1);
    persist();
    return removed;
  }

  return {
    filePath,
    load,
    list,
    get,
    add,
    update,
    addUpdate,
    editUpdate,
    removeUpdate,
    remove,
    count: () => notes.length,
    archivedCount: () => notes.filter(n => n.status === 'archived').length,
  };
}
