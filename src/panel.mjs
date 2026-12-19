#!/usr/bin/env node
// Light Space zero-dependency lightweight TUI management panel.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { reloadService } from './cli.mjs';
import { rpcCall } from './client.mjs';
import { categoryLabel, NOTE_CATEGORIES, normalizeCategory, normalizeTags } from './notes.mjs';
import { loadConfig, paths } from './runtime.mjs';
import { readUsage } from './usage.mjs';
import { renderQrTerminal, resolveWeixinStateDir, runWeixinQRLogin } from './weixin.mjs';

const ANSI_RE = /\x1b\[[0-9;]*m/g;

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inv: '\x1b[7m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

export function stripAnsi(str) {
  return String(str ?? '').replace(ANSI_RE, '');
}

function isWideCodePoint(cp) {
  return (
    cp >= 0x1100 && (
      cp <= 0x115f ||
      cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
      (cp >= 0x3250 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0xa4c6) ||
      (cp >= 0xa960 && cp <= 0xa97c) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6b) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    )
  );
}

export function displayWidth(str) {
  let w = 0;
  for (const ch of stripAnsi(str)) {
    const cp = ch.codePointAt(0);
    if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) continue;
    w += isWideCodePoint(cp) ? 2 : 1;
  }
  return w;
}

export function fitWidth(str, width) {
  const target = Math.max(0, width);
  if (target === 0) return '';
  const raw = String(str ?? '');
  if (displayWidth(raw) <= target) {
    return raw + ' '.repeat(target - displayWidth(raw));
  }
  let out = '';
  let w = 0;
  const maxW = Math.max(0, target - 1);
  let i = 0;
  let hadAnsi = false;
  while (i < raw.length) {
    if (raw[i] === '\x1b' && raw[i + 1] === '[') {
      const m = raw.slice(i).match(/^\x1b\[[0-9;]*m/);
      if (m) {
        out += m[0];
        hadAnsi = true;
        i += m[0].length;
        continue;
      }
    }
    const cp = raw.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const cw = (cp < 32 || (cp >= 0x7f && cp < 0xa0)) ? 0 : (isWideCodePoint(cp) ? 2 : 1);
    if (w + cw > maxW) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  const ellipsis = target >= 1 ? '…' : '';
  const pad = Math.max(0, target - w - (ellipsis ? 1 : 0));
  return out + (hadAnsi ? C.reset : '') + ellipsis + ' '.repeat(pad);
}

export function formatDuration(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remS = sec % 60;
  if (min < 60) return `${min}m${remS > 0 ? `${remS}s` : ''}`;
  const hr = Math.floor(min / 60);
  const remM = min % 60;
  if (hr < 24) return `${hr}h${remM > 0 ? `${remM}m` : ''}`;
  const day = Math.floor(hr / 24);
  const remH = hr % 24;
  return `${day}d${remH > 0 ? `${remH}h` : ''}`;
}

export function buildWorkerEntries(status) {
  if (!status) return [];
  const entries = [
    {
      kind: 'router',
      id: 'router',
      label: 'router',
      windowName: status.router?.windowName || 'router',
      windowId: status.router?.windowId || null,
      client: status.router?.client || 'agy',
      model: status.router?.model || 'default',
      alive: Boolean(status.router?.alive),
      ready: Boolean(status.router?.ready),
      starting: Boolean(status.router?.starting),
      busy: Boolean(status.router?.busy),
      busySince: status.router?.busySince || 0,
      taskId: null,
    },
  ];

  const workerMap = new Map((status.workers || []).map(w => [w.project, w]));
  const taskMap = new Map((status.tasks || []).map(t => [t.id, t]));
  const seen = new Set();

  for (const proj of status.projects || []) {
    seen.add(proj.id);
    const w = workerMap.get(proj.id);
    const task = w?.taskId ? taskMap.get(w.taskId) : null;
    entries.push({
      kind: 'worker',
      id: proj.id,
      label: proj.id,
      windowName: `w-${proj.id}`.slice(0, 32),
      windowId: w?.windowId || null,
      client: w?.client || proj.client || status.workerDefaults?.client || 'agy',
      model: w?.model || proj.model || status.workerDefaults?.model || 'default',
      alive: Boolean(w?.windowId),
      ready: Boolean(w?.windowId),
      busy: Boolean(w?.busy),
      busySince: task?.startedAt || 0,
      taskId: w?.taskId || null,
    });
  }

  for (const w of status.workers || []) {
    if (seen.has(w.project)) continue;
    const task = w.taskId ? taskMap.get(w.taskId) : null;
    entries.push({
      kind: 'worker',
      id: w.project,
      label: w.project,
      windowName: `w-${w.project}`.slice(0, 32),
      windowId: w.windowId || null,
      client: w.client || 'agy',
      model: w.model || 'default',
      alive: Boolean(w.windowId),
      ready: Boolean(w.windowId),
      busy: Boolean(w.busy),
      busySince: task?.startedAt || 0,
      taskId: w.taskId || null,
    });
  }

  return entries;
}

export function buildTaskEntries(status) {
  return [...(status?.tasks || [])].reverse();
}

export const NOTE_FILTER_ORDER = ['all', 'memo', 'idea', 'todo', 'thought', 'archived'];
export const LIST_ADD_NOTE_LABEL = '[+新增]';
export const HEADER_RELOAD_LABEL = '[重载]';

export const FOCUS_ORDER = ['notes', 'workers', 'tasks', 'clients', 'schedules'];
const PANEL_TABS = [
  { label: '[1 概览]', focus: 'workers' },
  { label: '[3 定时任务]', focus: 'schedules' },
];

export function nextPanelFocus(focus, backwards = false) {
  return FOCUS_ORDER[(FOCUS_ORDER.indexOf(focus) + (backwards ? -1 : 1) + FOCUS_ORDER.length) % FOCUS_ORDER.length];
}

function notesTotalFor(status, category) {
  if (category === 'archived') return status?.notesArchivedCount ?? buildNoteEntries(status, 'archived').length;
  return status?.notesCount ?? buildNoteEntries(status, 'all').length;
}

function notesListTitle(count, totalCount) {
  return `笔记 (${count}/${totalCount})`;
}

function filterLabel(cat, compact = false) {
  if (!compact) return cat === 'all' ? '全部' : cat === 'archived' ? '归档' : categoryLabel(cat);
  const shortMap = { all: '全', memo: '备', idea: '想', todo: '办', thought: '思', archived: '档' };
  return shortMap[cat] || categoryLabel(cat).slice(0, 1);
}

function noteFilterCounts(status) {
  const all = Array.isArray(status?.notes) ? status.notes : [];
  const counts = { all: 0, archived: 0 };
  for (const n of all) {
    if (noteIsArchived(n)) { counts.archived += 1; continue; }
    counts.all += 1;
    const c = normalizeCategory(n.category);
    counts[c] = (counts[c] || 0) + 1;
  }
  return counts;
}

function noteChipText(cat, counts, mode = 'full') {
  const cnt = counts[cat] || 0;
  if (mode === 'short') return `${filterLabel(cat, true)}${cnt}`;
  if (mode === 'tight') return `${filterLabel(cat, false)}${cnt}`;
  return ` ${filterLabel(cat, false)} ${cnt} `;
}

export function noteIsArchived(note) {
  return note?.status === 'archived';
}

// 主页默认不显示已归档笔记；只有切到「归档」筛选时才列出
export function buildNoteEntries(status, category = 'all') {
  const all = Array.isArray(status?.notes) ? status.notes : [];
  if (category === 'archived') return all.filter(noteIsArchived);
  const active = all.filter(n => !noteIsArchived(n));
  if (!category || category === 'all') return active;
  const norm = normalizeCategory(category);
  return active.filter(n => normalizeCategory(n.category) === norm);
}

export function createNoteEditorState(note = null) {
  const ed = note
    ? {
      mode: 'edit',
      id: note.id,
      field: 'content',
      title: String(note.title || ''),
      category: normalizeCategory(note.category),
      tags: Array.isArray(note.tags) ? note.tags.join(', ') : '',
      content: String(note.content || ''),
    }
    : {
      mode: 'add',
      id: null,
      field: 'content',
      title: '',
      category: 'memo',
      tags: '',
      content: '',
    };
  // 各文本字段的光标位置（按 Unicode 字符计），默认在末尾
  ed.cursor = {
    content: Array.from(ed.content).length,
    title: Array.from(ed.title).length,
    tags: Array.from(ed.tags).length,
  };
  ed.scroll = 0;
  return ed;
}

// 内容优先：新增时只需填写内容，标题/标签/分类均可留空
export const EDITOR_FIELDS = ['content', 'title', 'tags', 'category'];
const TEXT_FIELDS = ['content', 'title', 'tags'];

function charCellWidth(ch) {
  const cp = ch.codePointAt(0);
  return (cp < 32 || (cp >= 0x7f && cp < 0xa0)) ? 0 : (isWideCodePoint(cp) ? 2 : 1);
}

// 将多行文本按显示宽度折行，返回字符数组与每个可视行的 [start, end) 字符区间（不含换行符）
export function layoutEditorText(text, width) {
  const chars = Array.from(String(text ?? ''));
  const W = Math.max(4, width);
  const lines = [];
  let start = 0;
  let w = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\n') {
      lines.push({ start, end: i, soft: false });
      start = i + 1;
      w = 0;
      continue;
    }
    const cw = charCellWidth(ch);
    if (w + cw > W && i > start) {
      lines.push({ start, end: i, soft: true });
      start = i;
      w = 0;
    }
    w += cw;
  }
  lines.push({ start, end: chars.length, soft: false });
  return { chars, lines };
}

export function cursorLineOf(lines, idx) {
  let k = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].start <= idx) k = i;
    else break;
  }
  return k;
}

function colOfIndex(chars, from, idx) {
  let w = 0;
  for (let i = from; i < idx; i++) w += charCellWidth(chars[i]);
  return w;
}

// 显示列 → 字符下标（点击/上下移动用）
function indexAtCol(chars, line, col) {
  let w = 0;
  for (let i = line.start; i < line.end; i++) {
    const cw = charCellWidth(chars[i]);
    if (col < w + cw) return i;
    w += cw;
  }
  // 软折行行尾的位置会显示在下一行行首，因此停在最后一个字符前
  return line.soft && line.end > line.start ? line.end - 1 : line.end;
}

// 单行字段的水平视窗：保证光标可见，渲染与点击共用
export function singleLineViewStart(chars, cursor, avail) {
  let s = 0;
  while (s < cursor && colOfIndex(chars, s, cursor) + 1 > avail) s++;
  return s;
}

function editorCursor(editor, field) {
  if (!editor.cursor) editor.cursor = {};
  const len = Array.from(editor[field] || '').length;
  const cur = editor.cursor[field];
  editor.cursor[field] = Number.isInteger(cur) ? Math.max(0, Math.min(cur, len)) : len;
  return editor.cursor[field];
}

function insertAtCursor(editor, field, text) {
  const chars = Array.from(editor[field] || '');
  const cur = editorCursor(editor, field);
  const ins = Array.from(text);
  chars.splice(cur, 0, ...ins);
  editor[field] = chars.join('');
  editor.cursor[field] = cur + ins.length;
}

function deleteAtCursor(editor, field, before) {
  const chars = Array.from(editor[field] || '');
  const cur = editorCursor(editor, field);
  if (before) {
    if (cur === 0) return false;
    chars.splice(cur - 1, 1);
    editor.cursor[field] = cur - 1;
  } else {
    if (cur >= chars.length) return false;
    chars.splice(cur, 1);
  }
  editor[field] = chars.join('');
  return true;
}

function moveEditorField(editor, delta) {
  const idx = Math.max(0, EDITOR_FIELDS.indexOf(editor.field));
  editor.field = EDITOR_FIELDS[Math.max(0, Math.min(EDITOR_FIELDS.length - 1, idx + delta))];
}

// opts.contentWidth: 内容区折行宽度（与渲染一致），用于上下键按可视行移动
export function applyNoteEditorKey(editor, str, key = {}, opts = {}) {
  if (!editor) return { action: 'noop' };
  if (key.name === 'escape') return { action: 'cancel' };
  if ((key.ctrl && key.name === 's') || key.name === 'f2') return { action: 'save' };

  if (key.name === 'tab') {
    const idx = EDITOR_FIELDS.indexOf(editor.field);
    const next = (idx + (key.shift ? -1 : 1) + EDITOR_FIELDS.length) % EDITOR_FIELDS.length;
    editor.field = EDITOR_FIELDS[next];
    return { action: 'update' };
  }

  if (editor.field === 'category') {
    const cats = NOTE_CATEGORIES.map(c => c.id);
    const curIdx = Math.max(0, cats.indexOf(editor.category));
    if (key.name === 'left' || key.name === 'h') {
      editor.category = cats[(curIdx - 1 + cats.length) % cats.length];
      return { action: 'update' };
    }
    if (key.name === 'right' || key.name === 'l' || key.name === 'space' || str === ' ') {
      editor.category = cats[(curIdx + 1) % cats.length];
      return { action: 'update' };
    }
    if (key.name === 'up') {
      moveEditorField(editor, -1);
      return { action: 'update' };
    }
    return { action: 'noop' };
  }

  const field = editor.field;
  if (!TEXT_FIELDS.includes(field)) return { action: 'noop' };
  const cur = editorCursor(editor, field);
  const len = Array.from(editor[field] || '').length;

  if (key.name === 'left') {
    editor.cursor[field] = Math.max(0, cur - 1);
    return { action: 'update' };
  }
  if (key.name === 'right') {
    editor.cursor[field] = Math.min(len, cur + 1);
    return { action: 'update' };
  }

  if (field === 'content') {
    const { chars, lines } = layoutEditorText(editor.content, opts.contentWidth || 60);
    const li = cursorLineOf(lines, cur);
    const line = lines[li];
    if (key.name === 'up' || key.name === 'down') {
      const target = li + (key.name === 'up' ? -1 : 1);
      if (target < 0) {
        editor.cursor.content = 0;
        return { action: 'update' };
      }
      if (target >= lines.length) {
        // 已在最后一行：下移到标题字段
        moveEditorField(editor, 1);
        return { action: 'update' };
      }
      editor.cursor.content = indexAtCol(chars, lines[target], colOfIndex(chars, line.start, cur));
      return { action: 'update' };
    }
    if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
      editor.cursor.content = line.start;
      return { action: 'update' };
    }
    if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
      editor.cursor.content = line.soft && line.end > line.start ? line.end - 1 : line.end;
      return { action: 'update' };
    }
    if (key.name === 'pageup') {
      editor.cursor.content = 0;
      return { action: 'update' };
    }
    if (key.name === 'pagedown') {
      editor.cursor.content = len;
      return { action: 'update' };
    }
  } else {
    if (key.name === 'up') {
      moveEditorField(editor, -1);
      return { action: 'update' };
    }
    if (key.name === 'down') {
      moveEditorField(editor, 1);
      return { action: 'update' };
    }
    if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
      editor.cursor[field] = 0;
      return { action: 'update' };
    }
    if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
      editor.cursor[field] = len;
      return { action: 'update' };
    }
  }

  if (key.name === 'return') {
    if (field === 'content') insertAtCursor(editor, 'content', '\n');
    else moveEditorField(editor, 1);
    return { action: 'update' };
  }

  if (key.name === 'backspace') {
    deleteAtCursor(editor, field, true);
    return { action: 'update' };
  }
  if (key.name === 'delete') {
    deleteAtCursor(editor, field, false);
    return { action: 'update' };
  }

  if (key.ctrl && key.name === 'u') {
    editor[field] = '';
    editor.cursor[field] = 0;
    return { action: 'update' };
  }

  if (!key.ctrl && !key.meta && typeof str === 'string' && str.length > 0 && !str.startsWith('\x1b')) {
    let printable = str.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    if (field !== 'content') printable = printable.replace(/\n/g, ' ');
    if (printable) {
      insertAtCursor(editor, field, printable);
      return { action: 'update' };
    }
  }
  return { action: 'noop' };
}

export function formatNoteFile(note) {
  const cat = normalizeCategory(note?.category);
  const tags = normalizeTags(note?.tags).join(', ');
  return [
    `# 标题: ${note?.title || ''}`,
    `# 分类: ${cat} (可选: memo/idea/todo/thought)`,
    `# 标签: ${tags}`,
    '---',
    String(note?.content || ''),
    '',
  ].join('\n');
}

export function parseNoteFile(raw, fallback = {}) {
  const lines = String(raw ?? '').split(/\r?\n/);
  let title = fallback.title || '';
  let category = fallback.category || 'memo';
  let tags = fallback.tags || [];
  let bodyStart = 0;

  for (let i = 0; i < Math.min(lines.length, 10); i++) {
    const line = lines[i].trim();
    if (line === '---') {
      bodyStart = i + 1;
      break;
    }
    const mTitle = line.match(/^#\s*标题[:：]\s*(.*)$/);
    if (mTitle) { title = mTitle[1].trim(); bodyStart = i + 1; continue; }
    const mCat = line.match(/^#\s*分类[:：]\s*([^\s(（]+)/);
    if (mCat) { category = normalizeCategory(mCat[1]); bodyStart = i + 1; continue; }
    const mTags = line.match(/^#\s*标签[:：]\s*(.*)$/);
    if (mTags) { tags = normalizeTags(mTags[1]); bodyStart = i + 1; continue; }
    if (!line.startsWith('#')) break;
  }

  const content = lines.slice(bodyStart).join('\n').trim();
  return { title, category, tags, content };
}

const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;

export function parseSgrMouse(seq) {
  const m = SGR_MOUSE_RE.exec(String(seq ?? ''));
  if (!m) return null;
  const code = Number(m[1]);
  const x = Number(m[2]);
  const y = Number(m[3]);
  const release = m[4] === 'm';
  const isWheel = (code & 64) !== 0;
  const isMotion = (code & 32) !== 0;
  if (isWheel) {
    return { type: (code & 1) === 0 ? 'wheelUp' : 'wheelDown', x, y, code };
  }
  if (isMotion) {
    return { type: 'move', x, y, code };
  }
  const btn = code & 3;
  const button = btn === 0 ? 'left' : btn === 1 ? 'middle' : btn === 2 ? 'right' : 'other';
  return { type: release ? 'release' : 'press', button, x, y, code };
}

function listScrollStart(selectedIdx, total, visibleRows) {
  return Math.max(0, Math.min(selectedIdx - Math.floor(visibleRows / 2), Math.max(0, total - visibleRows)));
}

function shortDuration(ms) {
  return formatDuration(ms).replace(/(\d+m)\d+s$/, '$1');
}

function usageColor(pct) {
  return pct < 60 ? C.gray : pct < 85 ? C.yellow : C.red + C.bold;
}

// 套餐已用量一行：「Gemini 5h 14% 3h2m · 7d 37% 3d21h」，缓存超过 6 小时未更新时附带更新时间
export function formatUsageLine(group, now = Date.now()) {
  const parts = group.windows.map(w => {
    const num = Number.isInteger(w.pct) ? `${w.pct}` : w.pct.toFixed(w.pct < 10 ? 1 : 0);
    const reset = w.resetAt ? ` ${C.dim}${shortDuration(w.resetAt * 1000 - now)}${C.reset}` : '';
    return `${w.label} ${usageColor(w.pct)}${num}%${C.reset}${reset}`;
  });
  const age = group.ts ? now - group.ts * 1000 : 0;
  const stale = age > 6 * 3600_000 ? ` ${C.dim}(${shortDuration(age)}前)${C.reset}` : '';
  const label = group.label ? `${group.label} ` : '已用 ';
  return `    ${C.dim}${label}${C.reset}${parts.join(`${C.dim} · ${C.reset}`)}${stale}`;
}

export function buildClientFlatRows(capabilities, usage = null, now = Date.now()) {
  const clients = capabilities?.clients || [];
  const flatRows = [];
  if (!clients.length) {
    flatRows.push({ text: `${C.dim}正在探测本机 CLI…${C.reset}`, cliIdx: -1 });
    return flatRows;
  }
  clients.forEach((cli, idx) => {
    const disabled = cli.enabled === false;
    const icon = disabled ? `${C.gray}⊘${C.reset}` : (cli.installed ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`);
    const ver = disabled ? '已禁用' : (cli.installed ? (cli.version || 'installed') : '未安装');
    const tags = [];
    if (cli.isRouter) tags.push('Router');
    if (cli.isWorkerDefault) tags.push('默认Worker');
    const tagStr = tags.length ? ` ${C.cyan}(${tags.join('/')})${C.reset}` : '';
    flatRows.push({
      text: `${icon} ${C.bold}${fitWidth(cli.id, 10)}${C.reset} ${C.dim}${fitWidth(ver, 11)}${C.reset}${tagStr}`,
      cliIdx: idx,
    });
    if (!disabled && cli.models?.length) {
      flatRows.push({
        text: `    ${C.gray}${cli.models.join(', ')}${C.reset}`,
        cliIdx: idx,
      });
    }
    if (!disabled) {
      for (const group of usage?.[cli.id] || []) {
        flatRows.push({ text: formatUsageLine(group, now), cliIdx: idx });
      }
    }
  });
  return flatRows;
}

// 选中 CLI 的首行在扁平行中的位置（每个 CLI 占的行数随模型/用量行变化）
function clientRowAnchor(flatRows, cliIdx) {
  const i = flatRows.findIndex(r => r.cliIdx === cliIdx);
  return i >= 0 ? i : 0;
}

function panelBrandLabel(status, compact = false) {
  const inst = status?.service?.instance;
  if (compact) return inst ? `Light Space [${inst}]` : 'Light Space';
  return inst ? `Light Space 轻空间 [${inst}]` : 'Light Space 轻空间';
}

function buildHeaderSummary(st, width = 110) {
  const compact = width < 60;
  if (!st) return { lines: [], text: '', weixinBox: null, routerBox: null };
  const notesCount = st?.notesCount ?? (st?.notes?.length || 0);
  const activeW = (st.workers || []).filter(w => w.busy).length;
  const totalW = (st.workers || []).length;
  const maxW = st.service?.maxWorkers ?? 3;
  const routerOffline = !st.router?.alive && !st.router?.starting;

  if (compact) {
    const rShort = st.router?.starting
      ? `${C.yellow}◔启动${C.reset}`
      : !st.router?.alive
        ? `${C.red}●离线${C.reset} ${C.cyan}[启动]${C.reset}`
        : !st.router?.ready
          ? `${C.yellow}◔启动${C.reset}`
          : st.router?.busy
            ? `${C.yellow}◐忙${C.reset}`
            : `${C.green}●就绪${C.reset}`;
    const routerPart = `R:${rShort}`;
    const line1 = ` ${routerPart}  W:${activeW}/${maxW}  N:${notesCount}  Q:${st.inboxPending ?? 0}`;
    const innerW = Math.max(1, width - 2);
    let wxLine;
    if (st.weixin?.connected) {
      const acc = st.weixin.accountId ? ` (${st.weixin.accountId})` : '';
      wxLine = ` WX:${C.green}●已连${C.reset}${acc}`;
    } else {
      wxLine = ` WX:${C.red}○未连${C.reset} ${C.cyan}[扫码]${C.reset}`;
    }
    const routerBox = routerOffline
      ? {
        x: 3,
        y: 3,
        width: Math.min(innerW, Math.max(1, displayWidth(routerPart))),
        height: 1,
      }
      : null;
    const weixinBox = {
      x: 2,
      y: 4,
      width: Math.min(innerW, Math.max(1, displayWidth(wxLine))),
      height: 1,
    };
    return { lines: [line1, wxLine], text: line1, weixinBox, routerBox };
  }

  const rStatus = st.router?.starting
    ? `${C.yellow}◔ 启动中${C.reset}`
    : !st.router?.alive
      ? `${C.red}● 离线${C.reset} ${C.cyan}[启动]${C.reset}`
      : !st.router?.ready
        ? `${C.yellow}◔ 启动中${C.reset}`
        : st.router?.busy
          ? `${C.yellow}◐ 忙碌${C.reset}`
          : `${C.green}● 就绪/空闲${C.reset}`;
  const wxStatus = st.weixin?.connected
    ? `${C.green}● 已连接${C.reset}${st.weixin.accountId ? ` (${st.weixin.accountId})` : ''}`
    : `${C.red}○ 未连接${C.reset} ${C.cyan}[扫码]${C.reset}`;
  const routerPart = `Router: ${rStatus} (${st.router?.client || 'agy'}·${st.router?.model || 'default'})`;
  const prefix = ` ${routerPart}  `;
  const weixinPart = `Weixin: ${wxStatus}`;
  const suffix = `  Inbox: ${st.inboxPending ?? 0}  Workers: ${activeW}/${totalW} (max ${maxW})  Notes: ${notesCount}`;
  const routerBox = routerOffline
    ? {
      x: 3, // +1 for left border, +1 for leading space, +1 for 1-based column
      y: 3,
      width: displayWidth(routerPart),
      height: 1,
    }
    : null;
  const weixinBox = {
    x: 1 + displayWidth(prefix) + 1, // +1 for left border, +1 for 1-based column
    y: 3,
    width: displayWidth(weixinPart),
    height: 1,
  };
  const text = `${prefix}${weixinPart}${suffix}`;
  return { lines: [text], text, weixinBox, routerBox };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function computeModalSize(width, height, isQrModal = false) {
  const marginX = isQrModal || width < 60 ? 2 : 4;
  const targetW = isQrModal
    ? Math.max(54, Math.floor(width * 0.88))
    : Math.max(50, Math.floor(width * 0.84));
  const modalW = Math.max(20, Math.min(width - marginX, targetW));
  const marginY = isQrModal || height < 24 ? 2 : 4;
  const modalH = isQrModal
    ? Math.min(height - 2, Math.max(12, height - 2))
    : Math.min(height - marginY, Math.max(10, Math.floor(height * 0.8)));
  return { modalW, modalH };
}

// 单屏布局：渲染与鼠标命中共用（坐标均为 1-based 终端坐标）
// 宽屏 (>=96)：左半屏 笔记（筛选条/列表/详情），右半屏 Workers / 任务 / CLI
// 窄屏 (<96，含 36~55 列竖屏手机终端)：笔记 / Workers / 任务 / CLI 纵向堆叠
export function computeLayout(state, { cols = 110, rows = 30 } = {}) {
  const width = Math.max(24, Math.floor(Number(cols) || 110));
  const height = Math.max(18, Math.floor(Number(rows) || 30));
  const compact = width < 60;
  const headerH = compact ? 5 : 4;
  const remaining = Math.max(12, height - headerH - 1);
  const wide = width >= 96;
  const top = headerH + 1;

  const { weixinBox, routerBox } = buildHeaderSummary(state?.status, width);
  const { modalW, modalH } = computeModalSize(width, height, state?.modal?.kind === 'weixin_qr');
  const modalBox = {
    x: Math.max(1, Math.floor((width - modalW) / 2) + 1),
    y: Math.max(1, Math.floor((height - modalH) / 2) + 1),
    width: modalW,
    height: modalH,
  };
  let tabX = 3;
  const tabs = PANEL_TABS.map(tab => {
    const box = { ...tab, x: tabX, y: 1, width: displayWidth(tab.label), height: 1 };
    tabX += box.width + 1;
    return box;
  });
  const reloadW = displayWidth(HEADER_RELOAD_LABEL);
  const reloadX = width - 1 - reloadW;
  const reloadBox = reloadX >= tabX
    ? { label: HEADER_RELOAD_LABEL, x: reloadX, y: 1, width: reloadW, height: 1 }
    : null;
  const layout = { width, height, wide, compact, headerH, tabs, reloadBox, weixinBox, routerBox, modalBox, footerY: height };
  if (state?.focus === 'schedules') {
    const rowH = width < 72 ? 5 : 3;
    const bodyH = Math.floor((remaining - 2) / rowH);
    const total = state.status?.schedules?.length || 0;
    return { ...layout, schedulesBox: {
      x: 1, y: top, width, height: remaining, rowH, bodyH, listStartY: top + 1,
      scrollStart: listScrollStart(state.scheduleIdx || 0, total, bodyH),
    } };
  }

  const workers = buildWorkerEntries(state?.status);
  const tasks = buildTaskEntries(state?.status);
  const notes = buildNoteEntries(state?.status, state?.noteCategory || 'all');
  const clientFlatRows = buildClientFlatRows(state?.capabilities, state?.usage);
  const notesCount = state?.status?.notesCount ?? (state?.status?.notes?.length || 0);
  let workersBox;
  let tasksBox;
  let notesBox;
  let clientsBox;

  if (wide) {
    // 左半屏：笔记；右半屏：Workers / 任务 / CLI
    const leftW = Math.floor(width / 2);
    const rightW = width - leftW;
    const workersH = clamp(workers.length + 2, 4, Math.max(4, Math.floor(remaining * 0.35)));
    const clientsH = clamp(clientFlatRows.length + 2, 3, Math.max(3, Math.floor(remaining * 0.4)));
    const tasksH = Math.max(4, remaining - workersH - clientsH);
    notesBox = { x: 1, y: top, width: leftW, height: remaining };
    workersBox = { x: leftW + 1, y: top, width: rightW, height: workersH };
    tasksBox = { x: leftW + 1, y: top + workersH, width: rightW, height: tasksH };
    clientsBox = { x: leftW + 1, y: top + workersH + tasksH, width: rightW, height: remaining - workersH - tasksH };
  } else {
    let workersH = clamp(workers.length + 2, 3, Math.max(3, Math.floor(remaining * 0.26)));
    let clientsH = clamp(clientFlatRows.length + 2, 3, Math.max(3, Math.floor(remaining * 0.22)));
    let notesH = Math.max(5, Math.floor(remaining * 0.36));
    let tasksH = remaining - workersH - clientsH - notesH;
    if (tasksH < 4) {
      let need = 4 - tasksH;
      const takeNotes = Math.min(need, Math.max(0, notesH - 5));
      notesH -= takeNotes; need -= takeNotes;
      const takeWorkers = Math.min(need, Math.max(0, workersH - 3));
      workersH -= takeWorkers; need -= takeWorkers;
      const takeClients = Math.min(need, Math.max(0, clientsH - 3));
      clientsH -= takeClients; need -= takeClients;
      tasksH = Math.max(3, remaining - workersH - clientsH - notesH);
    }
    notesBox = { x: 1, y: top, width, height: notesH };
    workersBox = { x: 1, y: top + notesH, width, height: workersH };
    tasksBox = { x: 1, y: workersBox.y + workersH, width, height: tasksH };
    clientsBox = { x: 1, y: tasksBox.y + tasksH, width, height: Math.max(3, remaining - notesH - workersH - tasksH) };
  }

  workersBox.listStartY = workersBox.y + 1;
  workersBox.bodyH = Math.max(1, workersBox.height - 2);
  workersBox.scrollStart = listScrollStart(state?.workerIdx || 0, workers.length, workersBox.bodyH);

  clientsBox.listStartY = clientsBox.y + 1;
  clientsBox.bodyH = Math.max(1, clientsBox.height - 2);
  clientsBox.scrollStart = listScrollStart(clientRowAnchor(clientFlatRows, state?.clientIdx || 0), clientFlatRows.length, clientsBox.bodyH);

  tasksBox.listStartY = tasksBox.y + 2; // 1 边框 + 1 表头
  tasksBox.bodyH = Math.max(1, tasksBox.height - 3);
  tasksBox.scrollStart = listScrollStart(state?.taskIdx || 0, tasks.length, tasksBox.bodyH);

  // 笔记区：筛选条 1 行 + 列表 + (分隔线 + 详情预览)
  const notesInnerH = Math.max(1, notesBox.height - 2);
  const listAreaH = Math.max(1, notesInnerH - 1);
  notesBox.chipsY = notesBox.y + 1;
  notesBox.listStartY = notesBox.y + 2;
  if (listAreaH >= 6) {
    // 列表按条数自适应（3 行起，最多占 60%），余下空间留给详情预览
    const maxList = Math.max(3, Math.ceil((listAreaH - 1) * 0.6));
    notesBox.bodyH = clamp(notes.length, 3, maxList);
    notesBox.dividerY = notesBox.listStartY + notesBox.bodyH;
    notesBox.previewStartY = notesBox.dividerY + 1;
    notesBox.previewH = listAreaH - 1 - notesBox.bodyH;
  } else {
    notesBox.bodyH = listAreaH;
    notesBox.dividerY = null;
    notesBox.previewStartY = null;
    notesBox.previewH = 0;
  }
  notesBox.scrollStart = listScrollStart(state?.noteIdx || 0, notes.length, notesBox.bodyH);

  const counts = noteFilterCounts(state?.status);
  const maxChipsW = Math.max(0, notesBox.width - 3);
  const chipsTotalW = mode =>
    NOTE_FILTER_ORDER.reduce((sum, cat, i) => sum + displayWidth(noteChipText(cat, counts, mode)) + (i > 0 ? 1 : 0), 0);
  const chipMode = chipsTotalW('full') <= maxChipsW
    ? 'full'
    : chipsTotalW('tight') <= maxChipsW
      ? 'tight'
      : 'short';
  const noteChipBoxes = [];
  let cx = notesBox.x + 2; // 左边框 + 前导空格
  for (const cat of NOTE_FILTER_ORDER) {
    const label = noteChipText(cat, counts, chipMode);
    const w = displayWidth(label);
    if (cx + w > notesBox.x + notesBox.width - 1) break;
    noteChipBoxes.push({ id: cat, label, x: cx, y: notesBox.chipsY, width: w, height: 1 });
    cx += w + 1;
  }

  // 标题栏 [+新增]：sectionBorder 为 "┌── 标题 [+新增] ──┐"
  const listTitle = notesListTitle(notes.length, notesTotalFor(state?.status, state?.noteCategory || 'all'));
  const addW = displayWidth(LIST_ADD_NOTE_LABEL);
  const listAddNoteBox = {
    x: Math.min(notesBox.x + Math.max(1, notesBox.width - 1 - addW), notesBox.x + 4 + displayWidth(listTitle) + 1),
    y: notesBox.y,
    width: addW,
    height: 1,
  };

  return { ...layout, listAddNoteBox, workersBox, clientsBox, tasksBox, notesBox, noteChipBoxes };
}

function pointInBox(x, y, box) {
  return Boolean(box) && x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;
}

function listHit(box, y, total) {
  const rel = y - box.listStartY;
  const idx = rel >= 0 && rel < box.bodyH ? box.scrollStart + rel : -1;
  return idx >= 0 && idx < total ? idx : -1;
}

export function hitTestPanel(state, x, y, dims) {
  if (state?.noteEditor) {
    return hitTestNoteEditor(state.noteEditor, x, y, dims);
  }
  const layout = computeLayout(state, dims);
  if (state?.modal) {
    return {
      zone: pointInBox(x, y, layout.modalBox) ? 'modal' : 'modalOutside',
      layout,
    };
  }
  const tab = layout.tabs.find(box => pointInBox(x, y, box));
  if (tab) return { zone: 'tab', focus: tab.focus, layout };
  if (pointInBox(x, y, layout.reloadBox)) return { zone: 'reload', itemIdx: -1, layout };
  if (pointInBox(x, y, layout.routerBox)) return { zone: 'routerStart', itemIdx: -1, layout };
  if (pointInBox(x, y, layout.weixinBox)) return { zone: 'weixin', itemIdx: -1, layout };
  const sb = layout.schedulesBox;
  if (sb) {
    const row = Math.floor((y - sb.listStartY) / sb.rowH);
    const idx = sb.scrollStart + row;
    const valid = pointInBox(x, y, sb) && row >= 0 && row < sb.bodyH && idx < (state.status?.schedules?.length || 0);
    return { zone: valid ? 'schedules' : 'other', itemIdx: valid ? idx : -1, layout };
  }
  if (pointInBox(x, y, layout.listAddNoteBox)) {
    return { zone: 'addNote', itemIdx: -1, layout };
  }
  if (pointInBox(x, y, layout.notesBox)) {
    const chip = layout.noteChipBoxes.find(b => pointInBox(x, y, b));
    if (chip) return { zone: 'noteFilter', category: chip.id, itemIdx: -1, layout };
    const nb = layout.notesBox;
    if (y >= nb.listStartY && y < nb.listStartY + nb.bodyH) {
      const notes = buildNoteEntries(state?.status, state?.noteCategory || 'all');
      return { zone: 'notesList', itemIdx: listHit(nb, y, notes.length), layout };
    }
    if (nb.previewH && y >= nb.previewStartY && y < nb.previewStartY + nb.previewH) {
      return { zone: 'notesPreview', itemIdx: -1, layout };
    }
    return { zone: 'notes', itemIdx: -1, layout };
  }
  if (pointInBox(x, y, layout.workersBox)) {
    const workers = buildWorkerEntries(state?.status);
    return { zone: 'workers', itemIdx: listHit(layout.workersBox, y, workers.length), layout };
  }
  if (pointInBox(x, y, layout.clientsBox)) {
    const flatRows = buildClientFlatRows(state?.capabilities, state?.usage);
    const rowIdx = listHit(layout.clientsBox, y, flatRows.length);
    return { zone: 'clients', itemIdx: rowIdx >= 0 ? flatRows[rowIdx].cliIdx : -1, layout };
  }
  if (pointInBox(x, y, layout.tasksBox)) {
    const tasks = buildTaskEntries(state?.status);
    return { zone: 'tasks', itemIdx: listHit(layout.tasksBox, y, tasks.length), layout };
  }
  return { zone: 'other', itemIdx: -1, layout };
}

function sectionBorder(title, width, focused) {
  const color = focused ? C.cyan + C.bold : C.gray;
  const maxTagW = Math.max(0, width - 2);
  let tag = ` ${title} `;
  if (displayWidth(tag) > maxTagW) {
    tag = maxTagW >= 2 ? fitWidth(title, maxTagW) : fitWidth('', maxTagW);
  }
  const tagW = displayWidth(tag);
  const rest = Math.max(0, width - 2 - tagW);
  const left = Math.min(2, rest);
  const right = Math.max(0, rest - left);
  return `${color}┌${'─'.repeat(left)}${tag}${color}${'─'.repeat(right)}┐${C.reset}`;
}

function boxRow(content, width, focused) {
  const bc = focused ? C.cyan : C.gray;
  return `${bc}│${C.reset}${fitWidth(content, Math.max(0, width - 2))}${bc}│${C.reset}`;
}

function boxBottom(width, focused) {
  const bc = focused ? C.cyan : C.gray;
  return `${bc}└${'─'.repeat(Math.max(0, width - 2))}┘${C.reset}`;
}

function formatTaskState(state, { compact = false } = {}) {
  if (compact) {
    if (state === 'running') return `${C.yellow}◐${C.reset}`;
    if (state === 'queued') return `${C.blue}◔${C.reset}`;
    if (state === 'succeeded') return `${C.green}✓${C.reset}`;
    if (state === 'failed') return `${C.red}✗${C.reset}`;
    if (state === 'cancelled') return `${C.gray}⊘${C.reset}`;
    return `${C.magenta}•${C.reset}`;
  }
  if (state === 'running') return `${C.yellow}◐ 运行中${C.reset}`;
  if (state === 'queued') return `${C.blue}◔ 排队中${C.reset}`;
  if (state === 'succeeded') return `${C.green}✓ 完成  ${C.reset}`;
  if (state === 'failed') return `${C.red}✗ 失败  ${C.reset}`;
  if (state === 'cancelled') return `${C.gray}⊘ 已取消${C.reset}`;
  return `${C.magenta}• ${state}${C.reset}`;
}

function formatWorkerState(entry, now, { showTaskId = true, compact = false } = {}) {
  if (entry.kind === 'router') {
    if (entry.starting) return `${C.yellow}◔ 启动${compact ? '' : '中'}${C.reset}`;
    if (!entry.alive) return `${C.red}✗ 离线${C.reset} ${C.cyan}[启动]${C.reset}`;
    if (!entry.ready) return `${C.yellow}◔ 启动${compact ? '' : '中'}${C.reset}`;
    if (entry.busy) {
      const elapsed = entry.busySince ? ` ${formatDuration(now - entry.busySince)}` : '';
      return `${C.yellow}◐ ${compact ? '忙' : '忙碌'}${elapsed}${C.reset}`;
    }
    return `${C.green}● 空闲${C.reset}`;
  }
  if (!entry.alive) return `${C.gray}○ ${compact ? '未启' : '未启动'}${C.reset}`;
  if (entry.busy) {
    const elapsed = entry.busySince ? ` ${formatDuration(now - entry.busySince)}` : '';
    const tid = showTaskId && entry.taskId ? ` ${entry.taskId}` : '';
    return `${C.yellow}◐ ${compact ? '忙' : '忙碌'}${tid}${elapsed}${C.reset}`;
  }
  return compact ? `${C.green}● 空闲${C.reset}` : `${C.green}● 空闲 (热窗口)${C.reset}`;
}

function renderWorkersBox(entries, width, height, { focused, selectedIdx, now }) {
  const lines = [sectionBorder('Router & Workers', width, focused)];
  const innerW = Math.max(0, width - 2);
  const bodyH = Math.max(1, height - 2);
  const start = Math.max(0, Math.min(selectedIdx - Math.floor(bodyH / 2), Math.max(0, entries.length - bodyH)));

  for (let i = 0; i < bodyH; i++) {
    const idx = start + i;
    const item = entries[idx];
    if (!item) {
      lines.push(boxRow('', width, focused));
      continue;
    }
    const isSel = focused && idx === selectedIdx;
    const cursor = isSel ? `${C.cyan}▶${C.reset}` : ' ';
    let row;
    if (innerW < 54) {
      // 窄屏紧凑单列：始终优先展示 [项目] + cli + 状态，空间够时再附模型名
      const nameW = clamp(Math.floor(innerW * 0.32), 8, 12);
      const cliW = innerW < 42 ? 6 : 7;
      const stateStr = formatWorkerState(item, now, { showTaskId: false, compact: true });
      const stateW = Math.max(8, displayWidth(stripAnsi(stateStr)));
      const modelAvail = innerW - 2 - nameW - 1 - cliW - 1 - stateW - 1;
      const nameCol = fitWidth(`[${item.label}]`, nameW);
      const cliCol = fitWidth(item.client || '-', cliW);
      row = modelAvail >= 7
        ? `${cursor} ${nameCol} ${C.dim}${cliCol}${C.reset} ${fitWidth(item.model || 'default', Math.min(14, modelAvail))} ${stateStr}`
        : `${cursor} ${nameCol} ${C.dim}${cliCol}${C.reset} ${stateStr}`;
    } else {
      // 窄列时收紧列宽并省略任务 ID（任务列表里可见），把宽度留给模型列
      const showTaskId = innerW >= 72;
      const nameW = showTaskId ? 13 : 12;
      const cliW = showTaskId ? 10 : 9;
      const stateW = showTaskId ? 24 : 15;
      const nameCol = fitWidth(`[${item.label}]`, nameW);
      const cliCol = fitWidth(item.client || '-', cliW);
      const modelCol = fitWidth(item.model || 'default', clamp(innerW - 2 - nameW - 1 - cliW - 1 - 1 - stateW, 8, 18));
      const stateStr = formatWorkerState(item, now, { showTaskId });
      row = `${cursor} ${nameCol} ${C.dim}${cliCol}${C.reset} ${modelCol} ${stateStr}`;
    }
    lines.push(boxRow(isSel ? `${C.inv}${stripAnsi(row)}${C.reset}` : row, width, focused));
  }
  lines.push(boxBottom(width, focused));
  return lines;
}

function renderClientsBox(capabilities, width, height, { focused, selectedIdx, usage = null, now = Date.now() }) {
  const lines = [sectionBorder('可用 CLI 与模型', width, focused)];
  const innerW = Math.max(0, width - 2);
  const bodyH = Math.max(1, height - 2);
  const flatRows = buildClientFlatRows(capabilities, usage, now);

  const start = listScrollStart(clientRowAnchor(flatRows, selectedIdx), flatRows.length, bodyH);
  for (let i = 0; i < bodyH; i++) {
    const row = flatRows[start + i];
    if (!row) {
      lines.push(boxRow('', width, focused));
      continue;
    }
    const isSel = focused && row.cliIdx === selectedIdx;
    const prefix = isSel ? `${C.cyan}│${C.reset}` : ' ';
    const content = fitWidth(`${prefix}${row.text}`, innerW);
    lines.push(boxRow(content, width, focused));
  }
  lines.push(boxBottom(width, focused));
  return lines;
}

function renderTasksBox(tasks, width, height, { focused, selectedIdx, now }) {
  const lines = [sectionBorder(`任务列表 (${tasks.length})`, width, focused)];
  const innerW = Math.max(0, width - 2);
  const compact = innerW < 54;
  // 列宽自适应：宽屏带 CLI/Model，中等宽度隐藏 CLI/Model，窄屏压缩列宽与状态图标把宽度留给摘要
  const showCli = !compact && innerW >= 84;
  const cliW = showCli ? 18 : 0;
  const idW = compact ? 5 : 9;
  const projW = compact ? clamp(Math.floor(innerW * 0.22), 6, 9) : 11;
  const stateW = compact ? 2 : 9;
  const showDur = !compact || innerW >= 44;
  const durW = showDur ? (compact ? 6 : 7) : 0;
  const fixedW = 2 + idW + 1 + projW + 1 + (showCli ? cliW + 1 : 0) + stateW + 1 + (showDur ? durW + 1 : 0);
  const summaryW = Math.max(4, innerW - fixedW);
  const cliHead = showCli ? ` ${fitWidth('CLI/Model', cliW)}` : '';
  const durHead = showDur ? ` ${fitWidth('耗时', durW)}` : '';
  const header = `  ${fitWidth('ID', idW)} ${fitWidth('项目', projW)}${cliHead} ${fitWidth(compact ? '状' : '状态', stateW)}${durHead} 摘要`;
  lines.push(boxRow(`${C.dim}${header}${C.reset}`, width, focused));

  const bodyH = Math.max(1, height - 3);
  if (!tasks.length) {
    lines.push(boxRow(`  ${C.dim}暂无任务记录${C.reset}`, width, focused));
    for (let i = 1; i < bodyH; i++) lines.push(boxRow('', width, focused));
    lines.push(boxBottom(width, focused));
    return lines;
  }

  const start = listScrollStart(selectedIdx, tasks.length, bodyH);
  for (let i = 0; i < bodyH; i++) {
    const idx = start + i;
    const t = tasks[idx];
    if (!t) {
      lines.push(boxRow('', width, focused));
      continue;
    }
    const isSel = focused && idx === selectedIdx;
    const cursor = isSel ? `${C.cyan}▶${C.reset}` : ' ';
    const durMs = t.startedAt
      ? ((t.finishedAt || now) - t.startedAt)
      : (t.createdAt ? now - t.createdAt : 0);
    const cliCol = showCli ? ` ${fitWidth(`${t.client || '-'}/${t.model || 'default'}`, cliW)}` : '';
    const durCol = showDur ? ` ${fitWidth(formatDuration(durMs), durW)}` : '';
    const summaryText = String(t.request || '').replace(/\s+/g, ' ').trim();
    const row = `${cursor} ${fitWidth(t.id, idW)} ${fitWidth(t.project, projW)}${cliCol} ${fitWidth(formatTaskState(t.state, { compact }), stateW)}${durCol} ${fitWidth(summaryText, summaryW)}`;
    lines.push(boxRow(isSel ? `${C.inv}${stripAnsi(row)}${C.reset}` : row, width, focused));
  }
  lines.push(boxBottom(width, focused));
  return lines;
}

// Schedule names, prompts and results come from RPC; don't let them emit terminal controls.
const scheduleText = text => String(text ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

function scheduleTime(ts, timezone, full = false) {
  if (!Number.isFinite(ts) || !ts) return '—';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone || 'Asia/Shanghai', ...(full ? { year: 'numeric' } : {}),
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(ts);
    const { year, month, day, hour, minute } = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${year ? `${year}-` : ''}${month}-${day} ${hour}:${minute}`;
  } catch { return '—'; }
}

function scheduleResult(status) {
  return ({ running: '执行中', succeeded: '成功', failed: '失败', missed: '错过' })[status] || '未执行';
}

function scheduleAction(action = {}) {
  if (action.type === 'weixin_image') return `微信图片 · ${scheduleText(action.url)}`;
  if (action.type === 'router') return `Router · ${scheduleText(action.text)}`;
  if (action.type === 'worker') return `Worker:${scheduleText(action.project)} · ${scheduleText(action.text)}`;
  if (action.type === 'decisions_tidy') return `整理决定 · ${action.dryRun ? '预演' : '自动归类/去重'}${action.notifyRouter !== false ? ' + 复核提醒' : ''}`;
  return scheduleText(action.type || '—');
}

export function buildScheduleDetail(s) {
  const tz = s.timezone;
  const action = s.action || {};
  const history = (s.history || []).map(run => [
    `${scheduleTime(run.startedAt, tz, true)} · ${scheduleResult(run.status)} (${scheduleText(run.trigger)})`,
    scheduleText(run.error || run.result),
  ].filter(Boolean).join('\n'));
  return {
    title: `定时任务详情 ${scheduleText(s.id)}`,
    body: [
      scheduleText(s.name),
      `${s.enabled ? '已启用' : '已停用'} · ${s.kind === 'once' ? `[单次] 触发时间 ${scheduleTime(s.runAt, tz, true)}${s.autoDelete ? ' · 成功后自动删除' : ''}` : `cron ${scheduleText(s.cron)}`}`,
      `时区: ${scheduleText(tz)}`,
      `下次触发: ${s.enabled && s.nextRunAt ? scheduleTime(s.nextRunAt, tz, true) : (s.kind === 'once' ? '已结束' : '已停用')}`,
      `上次执行: ${scheduleTime(s.lastRunAt, tz, true)} · ${scheduleResult(s.running ? 'running' : s.lastStatus)}`,
      `累计执行: ${s.runCount || 0} 次`,
      scheduleText(s.lastError || s.lastResult),
      '', '── 动作 ──', scheduleAction(action),
      ...(action.type === 'weixin_image' ? [
        `超时: ${formatDuration(action.timeoutMs)} · 重试: ${action.retries ?? 0} 次 · 间隔: ${formatDuration(action.retryDelayMs)}`,
        ...(action.caption ? [`附言: ${scheduleText(action.caption)}`] : []),
        ...(action.detailUrl ? [`详情链接: ${scheduleText(action.detailUrl)}`] : []),
      ] : []),
      ...(action.type === 'decisions_tidy' ? [
        `模式: ${action.dryRun ? '预演 (dry-run)' : '自动整理'} · 提醒 Router 复核: ${action.notifyRouter !== false ? '是' : '否'} · 临时规则提醒天数: ${action.staleTempDays ?? 14} 天`,
      ] : []),
      ...(action.client || action.model ? [`CLI/模型: ${scheduleText(action.client || 'auto')} / ${scheduleText(action.model || 'default')}`] : []),
      '', '── 执行记录 ──', ...(history.length ? history : ['暂无记录']),
    ].join('\n'),
    scroll: 0,
  };
}

function renderSchedulesBox(state, box) {
  const schedules = state.status?.schedules || [];
  const selected = state.scheduleIdx || 0;
  const lines = [sectionBorder(`定时任务 ${schedules.length ? `${selected + 1}/${schedules.length}` : '(0)'}`, box.width, true)];
  const narrow = box.rowH === 5;
  for (const [i, s] of schedules.slice(box.scrollStart, box.scrollStart + box.bodyH).entries()) {
    const active = i + box.scrollStart === selected;
    const runStatus = s.running || state.schedulePending?.get(s.id) === 'run' ? 'running' : s.lastStatus;
    const last = `上次${scheduleResult(runStatus)} ${scheduleTime(s.lastRunAt, s.timezone)}`;
    const next = `下次 ${s.enabled ? scheduleTime(s.nextRunAt, s.timezone) : '—'}`;
    const status = s.enabled ? `${C.green}启用${C.reset}` : `${C.gray}停用${C.reset}`;
    const add = text => lines.push(boxRow(text, box.width, true));
    const head = `${active ? `${C.cyan}${C.bold}›` : ' '} ${scheduleText(s.id)} ${C.reset}${status}  ${scheduleText(s.name)}`;
    const spec = `${s.kind === 'once' ? `[单次] ${scheduleTime(s.runAt, s.timezone, true)}` : scheduleText(s.cron)} · ${scheduleText(s.timezone)}`;
    const action = scheduleAction(s.action);
    add(head);
    add(`   ${narrow ? spec : `${fitWidth(spec, Math.min(38, Math.floor(box.width * 0.43)))}  ${action}`}`);
    if (narrow) add(`   ${action}`);
    add(`   ${narrow ? next : `${next}   ${last}`}`);
    if (narrow) add(` ${last}`);
  }
  if (!schedules.length) lines.push(boxRow(state.status ? ' 暂无定时任务' : ' 正在读取定时任务…', box.width, true));
  while (lines.length < box.height - 1) lines.push(boxRow('', box.width, true));
  lines.push(boxBottom(box.width, true));
  return lines;
}

export function schedulePanelCommand(schedule, key, pending = false) {
  if (!schedule || pending || key.ctrl || key.meta || key.shift) return null;
  const id = schedule.id;
  if (key.name === 't') return { method: 'schedules_toggle', params: { id, enabled: !schedule.enabled } };
  if (schedule.running || schedule.lastStatus === 'running') return null;
  if (key.name === 'r') return { method: 'schedules_run', params: { id, trigger: 'panel' }, confirm: `执行 ${id}？` };
  if (key.name === 'x' || key.name === 'delete') return { method: 'schedules_delete', params: { id }, confirm: `删除 ${id}？` };
  return null;
}

function wrapText(text, maxWidth) {
  const out = [];
  const rawLines = String(text || '').split(/\r?\n/);
  const w = Math.max(4, maxWidth);
  for (const line of rawLines) {
    if (!line) { out.push(''); continue; }
    let cur = '';
    let curW = 0;
    for (const ch of line) {
      const cp = ch.codePointAt(0);
      const cw = (cp < 32 || (cp >= 0x7f && cp < 0xa0)) ? 0 : (isWideCodePoint(cp) ? 2 : 1);
      if (curW + cw > w) {
        out.push(cur);
        cur = ch;
        curW = cw;
      } else {
        cur += ch;
        curW += cw;
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

function renderWeixinQrModal(modal, cols, rows) {
  const { modalW, modalH } = computeModalSize(cols, rows, true);
  const innerW = Math.max(16, modalW - 4);
  const phaseColor = modal.phase === 'confirmed' || modal.phase === 'connected'
    ? C.green
    : modal.phase === 'error' || modal.phase === 'expired' || modal.phase === 'timeout'
      ? C.red
      : modal.phase === 'qr_ready' || modal.phase === 'refreshed'
        ? C.cyan
        : C.yellow;

  const contentLines = [];
  if (modal.statusText) {
    for (const l of wrapText(modal.statusText, innerW)) {
      contentLines.push(`${phaseColor}${C.bold}${l}${C.reset}`);
    }
  }
  if (Array.isArray(modal.detailLines) && modal.detailLines.length) {
    contentLines.push('');
    for (const dl of modal.detailLines) {
      for (const l of wrapText(dl, innerW)) {
        contentLines.push(l);
      }
    }
  }
  if (modal.qrAscii) {
    const qrLines = String(modal.qrAscii).replace(/\r/g, '').split('\n').filter(l => l.length > 0);
    const maxQrW = qrLines.reduce((m, l) => Math.max(m, displayWidth(l)), 0);
    const padLeft = ' '.repeat(Math.max(0, Math.floor((innerW - maxQrW) / 2)));
    contentLines.push('');
    for (const ql of qrLines) {
      contentLines.push(padLeft + ql);
    }
    contentLines.push('');
  }
  if (modal.qrUrl) {
    for (const l of wrapText(`二维码链接: ${modal.qrUrl}`, innerW)) {
      contentLines.push(`${C.dim}${l}${C.reset}`);
    }
  }

  const viewH = Math.max(3, modalH - 4);
  const maxScroll = Math.max(0, contentLines.length - viewH);
  const scroll = Math.max(0, Math.min(modal.scroll || 0, maxScroll));

  const lines = [];
  lines.push(sectionBorder(modal.title || '微信扫码登录', modalW, true));
  for (let i = 0; i < viewH; i++) {
    const line = contentLines[scroll + i] ?? '';
    lines.push(boxRow(` ${line}`, modalW, true));
  }
  const actionHint = modal.phase === 'connected'
    ? (modalW < 46 ? '[r]换绑' : '[r]重新扫码换绑')
    : (modalW < 46 ? '[r]刷新' : '[r]刷新二维码');
  const scrollHint = maxScroll > 0 ? ` [↑↓]${scroll + 1}/${contentLines.length}` : '';
  const hint = modalW < 46
    ? ` ${actionHint}${scrollHint} [Esc/q]关`
    : ` ${actionHint}${scrollHint}  [Esc/q/点击外部]关闭`;
  lines.push(boxRow(`${C.dim}${hint}${C.reset}`, modalW, true));
  lines.push(boxBottom(modalW, true));

  const topPad = Math.max(0, Math.floor((rows - lines.length) / 2));
  const leftPad = ' '.repeat(Math.max(0, Math.floor((cols - modalW) / 2)));
  const frame = [];
  for (let i = 0; i < topPad; i++) frame.push('');
  for (const l of lines) frame.push(leftPad + l);
  while (frame.length < rows) frame.push('');
  return frame.slice(0, rows);
}

function renderModalOverlay(modal, cols, rows) {
  if (modal?.kind === 'weixin_qr') {
    return renderWeixinQrModal(modal, cols, rows);
  }
  const { modalW, modalH } = computeModalSize(cols, rows, false);
  const innerW = Math.max(12, modalW - 4);
  const wrapped = wrapText(modal.body, innerW);
  const viewH = Math.max(3, modalH - 4);
  const maxScroll = Math.max(0, wrapped.length - viewH);
  const scroll = Math.max(0, Math.min(modal.scroll || 0, maxScroll));

  const lines = [];
  lines.push(sectionBorder(modal.title, modalW, true));
  for (let i = 0; i < viewH; i++) {
    const line = wrapped[scroll + i] ?? '';
    lines.push(boxRow(` ${line}`, modalW, true));
  }
  const hint = modalW < 46
    ? ` [↑↓]${scroll + 1}/${Math.max(1, wrapped.length)} [Esc/q]关`
    : ` [↑↓/jk]滚动 (${scroll + 1}/${Math.max(1, wrapped.length)})  [Esc/Enter/q]关闭`;
  lines.push(boxRow(`${C.dim}${hint}${C.reset}`, modalW, true));
  lines.push(boxBottom(modalW, true));

  const topPad = Math.max(0, Math.floor((rows - lines.length) / 2));
  const leftPad = ' '.repeat(Math.max(0, Math.floor((cols - modalW) / 2)));
  const frame = [];
  for (let i = 0; i < topPad; i++) frame.push('');
  for (const l of lines) frame.push(leftPad + l);
  while (frame.length < rows) frame.push('');
  return frame.slice(0, rows);
}

function formatNoteCategoryBadge(cat) {
  const norm = normalizeCategory(cat);
  const label = categoryLabel(norm);
  if (norm === 'todo') return `${C.yellow}[${label}]${C.reset}`;
  if (norm === 'idea') return `${C.cyan}[${label}]${C.reset}`;
  if (norm === 'thought') return `${C.magenta}[${label}]${C.reset}`;
  return `${C.green}[${label}]${C.reset}`;
}

function formatShortTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function sectionDivider(title, width, focused) {
  const color = focused ? C.cyan : C.gray;
  const maxTagW = Math.max(0, width - 2);
  let tag = title ? ` ${title} ` : '';
  if (displayWidth(tag) > maxTagW) {
    tag = maxTagW >= 2 ? fitWidth(title, maxTagW) : fitWidth('', maxTagW);
  }
  const rest = Math.max(0, width - 2 - displayWidth(tag));
  const left = Math.min(1, rest);
  return `${color}├${'─'.repeat(left)}${C.reset}${tag}${color}${'─'.repeat(Math.max(0, rest - left))}┤${C.reset}`;
}

export function noteIsDone(note) {
  return note?.status === 'done' || (Array.isArray(note?.updates) && note.updates.length > 0 && !['open', 'archived'].includes(note?.status));
}

function noteDoneMark(note) {
  if (!noteIsDone(note)) return '';
  const cnt = Array.isArray(note.updates) ? note.updates.length : 0;
  return `${C.green}✓${cnt > 1 ? cnt : ''}${C.reset} `;
}

// 返回的数组带 taskIds 属性：行号 -> 该行关联的 taskId（供鼠标点击跳转任务详情）
export function buildNotePreviewLines(note, innerW) {
  if (!note) return Object.assign([`${C.dim}未选中笔记${C.reset}`], { taskIds: {} });
  const tagsStr = Array.isArray(note.tags) && note.tags.length ? note.tags.map(t => `#${t}`).join(' ') : '';
  const updates = Array.isArray(note.updates) ? note.updates : [];
  const meta = [
    note.id ? `${C.cyan}${C.bold}${note.id}${C.reset}` : '',
    noteIsArchived(note) ? `${C.dim}▣ 已归档${C.reset}` : noteIsDone(note) ? `${C.green}✓ 已处理${C.reset}` : '',
    tagsStr ? `${C.cyan}${tagsStr}${C.reset}` : '',
    `${C.dim}${note.source || '-'} · ${formatShortTime(note.updatedAt || note.createdAt)}${C.reset}`,
  ].filter(Boolean).join('  ');
  const lines = [meta, ...wrapText(note.content || '(空)', innerW)];
  const taskIds = {};
  if (updates.length) {
    lines.push(`${C.dim}── 处理记录 (${updates.length}) ──${C.reset}`);
    for (const u of updates) {
      const tag = u.taskId ? ` ${C.inv}${C.cyan}[${u.taskId}]${C.reset}` : '';
      const head = `${C.dim}${formatShortTime(u.createdAt)}${C.reset} `;
      const wrapped = wrapText(u.summary || '', Math.max(8, innerW - 12 - (u.taskId ? displayWidth(u.taskId) + 3 : 0)));
      wrapped.forEach((w, i) => {
        if (u.taskId) taskIds[lines.length] = u.taskId;
        lines.push(i === 0 ? `${head}${w}${i === wrapped.length - 1 ? tag : ''}` : `${' '.repeat(12)}${w}${i === wrapped.length - 1 ? tag : ''}`);
      });
    }
  }
  return Object.assign(lines, { taskIds });
}

// 笔记区：标题栏 [+新增] / 分类筛选条 / 列表 / 详情预览
function renderNotesBox(state, layout, { focused }) {
  const nb = layout.notesBox;
  const { width, height } = nb;
  const st = state.status;
  const category = state.noteCategory || 'all';
  const notes = buildNoteEntries(st, category);
  const totalCount = st?.notesCount ?? (st?.notes?.length || 0);
  const selectedIdx = state.noteIdx || 0;
  const innerW = Math.max(0, width - 2);

  const titleColor = focused ? C.cyan + C.bold : C.gray;
  const title = `${notesListTitle(notes.length, notesTotalFor(st, category))} ${C.reset}${C.inv}${C.green}${LIST_ADD_NOTE_LABEL}${C.reset}${titleColor}`;
  const lines = [sectionBorder(title, width, focused)];

  // 分类筛选条
  const chips = layout.noteChipBoxes.map(b => {
    const text = b.label;
    return b.id === category ? `${C.inv}${C.cyan}${text}${C.reset}` : `${C.dim}${text}${C.reset}`;
  }).join(' ');
  lines.push(boxRow(` ${chips}`, width, focused));

  // 列表
  const bodyH = nb.bodyH;
  if (!notes.length) {
    const hint = totalCount
      ? (innerW < 42 ? '该分类暂无笔记，[f]切换' : '该分类下暂无笔记，按 [f] 或点击上方切换筛选')
      : (innerW < 42 ? '暂无笔记，按 [a] 记一笔' : '暂无笔记，点这里或按 [a] 记一笔');
    lines.push(boxRow(`  ${C.dim}${hint}${C.reset}`, width, focused));
    for (let i = 1; i < bodyH; i++) lines.push(boxRow('', width, focused));
  } else {
    const start = listScrollStart(selectedIdx, notes.length, bodyH);
    const timeMode = innerW >= 46 ? 'full' : innerW >= 38 ? 'short' : 'none';
    for (let i = 0; i < bodyH; i++) {
      const idx = start + i;
      const n = notes[idx];
      if (!n) {
        lines.push(boxRow('', width, focused));
        continue;
      }
      const isSel = idx === selectedIdx;
      const cursor = isSel ? (focused ? `${C.cyan}▶${C.reset}` : `${C.gray}▸${C.reset}`) : ' ';
      const badge = formatNoteCategoryBadge(n.category);
      const idText = n.id ? String(n.id) : '';
      const idPart = idText ? `${C.cyan}${idText}${C.reset} ` : '';
      const idCols = idText ? displayWidth(idText) + 1 : 0;
      const rawTime = formatShortTime(n.updatedAt || n.createdAt);
      let timePart = timeMode === 'full' ? rawTime : timeMode === 'short' ? rawTime.slice(0, 5) : '';
      const doneMark = noteDoneMark(n);
      const fixedCols = 2 + idCols + displayWidth(stripAnsi(badge)) + 1 + displayWidth(stripAnsi(doneMark));
      // 窄屏下若编号挤占过多导致标题不足，则先丢弃尾部时间，避免整行被裁切错位
      if (timePart && innerW - fixedCols - (displayWidth(timePart) + 1) < 8) timePart = '';
      const timeCols = timePart ? displayWidth(timePart) + 1 : 0;
      const titleW = Math.max(6, innerW - fixedCols - timeCols);
      const tail = timePart ? ` ${C.dim}${timePart}${C.reset}` : '';
      const row = `${cursor} ${idPart}${badge} ${doneMark}${fitWidth(n.title || '未命名笔记', titleW)}${tail}`;
      lines.push(boxRow(isSel && focused ? `${C.inv}${stripAnsi(row)}${C.reset}` : row, width, focused));
    }
  }

  // 详情预览
  if (nb.previewH) {
    const sel = notes[selectedIdx] || null;
    const selId = sel?.id ? String(sel.id) : '';
    const divTitle = sel
      ? `${C.bold}${selId ? `${C.cyan}${selId}${C.reset} ` : ''}${fitWidth(sel.title || '未命名笔记', Math.max(4, innerW - 8 - (selId ? displayWidth(selId) + 1 : 0))).trimEnd()}${C.reset}`
      : `${C.dim}详情${C.reset}`;
    lines.push(sectionDivider(divTitle, width, focused));
    const pLines = buildNotePreviewLines(sel, Math.max(10, innerW - 2));
    const maxScroll = Math.max(0, pLines.length - nb.previewH);
    const s = clamp(state.notePreviewScroll || 0, 0, maxScroll);
    for (let i = 0; i < nb.previewH; i++) {
      lines.push(boxRow(` ${pLines[s + i] ?? ''}`, width, focused));
    }
  }

  while (lines.length < height - 1) lines.push(boxRow('', width, focused));
  lines.length = height - 1;
  lines.push(boxBottom(width, focused));
  return lines;
}

// 编辑器布局：渲染与鼠标命中共用，保证点击坐标与画面一致（坐标均为 1-based 终端坐标）
export function computeNoteEditorLayout(editor, cols, rows) {
  const width = Math.max(24, Math.floor(Number(cols) || 110));
  const height = Math.max(18, Math.floor(Number(rows) || 30));
  const marginX = width < 60 ? 2 : 4;
  const marginY = height < 24 ? 2 : 4;
  const modalW = Math.max(22, Math.min(width - marginX, Math.max(54, Math.floor(width * 0.84))));
  const modalH = Math.min(height - marginY, Math.max(12, Math.floor(height * 0.82)));
  const contentAreaH = Math.max(3, modalH - 7);
  const totalLines = contentAreaH + 7;
  const topPad = Math.max(0, Math.floor((height - totalLines) / 2));
  const leftPad = Math.max(0, Math.floor((width - modalW) / 2));
  const y0 = topPad + 1; // 弹窗顶边所在行
  const innerX = leftPad + 2; // 边框内第一列

  const contentLabelY = y0 + 1;
  const contentStartY = y0 + 2;
  const titleY = contentStartY + contentAreaH;
  const tagsY = titleY + 1;
  const categoryY = tagsY + 1;
  const buttonsY = categoryY + 1;

  // 内容行为 "   文本"（3 空格缩进），预留 1 列给行尾光标
  const contentTextX = innerX + 3;
  const contentWrapW = Math.max(8, modalW - 2 - 3 - 1);
  // 标题/标签行为 " ▶ 标题: 值"
  const lineValX = innerX + 3 + displayWidth('标题:') + 1;
  const lineAvail = Math.max(6, modalW - 2 - (lineValX - innerX) - 1);

  // 分类行：" ▶ 分类: " + 选项以空格分隔；窄屏自动去外侧空格以免裁切
  const catPrefixW = 3 + displayWidth('分类: ');
  const fullCatW = NOTE_CATEGORIES.reduce((s, c, i) => s + displayWidth(` ${c.label} `) + (i > 0 ? 1 : 0), 0);
  const compactCats = catPrefixW + fullCatW > modalW - 2;
  const categoryBoxes = [];
  let cx = innerX + catPrefixW;
  for (const c of NOTE_CATEGORIES) {
    const chipText = compactCats ? c.label : ` ${c.label} `;
    const w = displayWidth(chipText);
    if (cx + w > leftPad + modalW) break;
    categoryBoxes.push({ id: c.id, label: c.label, chipText, x: cx, y: categoryY, width: w, height: 1 });
    cx += w + 1;
  }

  const compactBtns = modalW < 34;
  const saveLabel = compactBtns ? '[保存 ^S]' : '[ 保存 Ctrl+S ]';
  const cancelLabel = compactBtns ? '[取消 Esc]' : '[ 取消 Esc ]';
  const saveBox = { x: innerX + 1, y: buttonsY, width: displayWidth(saveLabel), height: 1 };
  const cancelBox = { x: saveBox.x + saveBox.width + (compactBtns ? 1 : 2), y: buttonsY, width: displayWidth(cancelLabel), height: 1 };

  const rowBox = (y, h = 1) => ({ x: leftPad + 1, y, width: modalW, height: h });
  return {
    width,
    height,
    modalW,
    modalH,
    contentAreaH,
    contentStartY,
    contentTextX,
    contentWrapW,
    lineValX,
    lineAvail,
    topPad,
    leftPad,
    modalBox: { x: leftPad + 1, y: y0, width: modalW, height: totalLines },
    fieldBoxes: {
      content: rowBox(contentLabelY, contentAreaH + 1),
      title: rowBox(titleY),
      tags: rowBox(tagsY),
      category: rowBox(categoryY),
    },
    categoryBoxes,
    saveLabel,
    cancelLabel,
    compactBtns,
    saveBox,
    cancelBox,
  };
}

// 内容区滚动：保证光标所在可视行可见（渲染时回写 editor.scroll，点击时复用）
function editorContentView(editor, lay) {
  const { chars, lines } = layoutEditorText(editor.content, lay.contentWrapW);
  const cur = editorCursor(editor, 'content');
  const curLine = cursorLineOf(lines, cur);
  const h = lay.contentAreaH;
  const maxScroll = Math.max(0, lines.length - h);
  let scroll = Math.max(0, Math.min(editor.scroll || 0, maxScroll));
  if (curLine < scroll) scroll = curLine;
  if (curLine >= scroll + h) scroll = curLine - h + 1;
  return { chars, lines, cur, curLine, scroll };
}

function colToIndexFrom(chars, from, to, col) {
  let w = 0;
  for (let i = from; i < to; i++) {
    const cw = charCellWidth(chars[i]);
    if (col < w + cw) return i;
    w += cw;
  }
  return to;
}

export function hitTestNoteEditor(editor, x, y, dims = {}) {
  const lay = computeNoteEditorLayout(editor, dims.cols || 110, dims.rows || 30);
  if (!pointInBox(x, y, lay.modalBox)) return { zone: 'modalOutside', layout: lay };
  if (pointInBox(x, y, lay.saveBox)) return { zone: 'noteEditor', target: 'save', layout: lay };
  if (pointInBox(x, y, lay.cancelBox)) return { zone: 'noteEditor', target: 'cancel', layout: lay };
  const cat = lay.categoryBoxes.find(b => pointInBox(x, y, b));
  if (cat) return { zone: 'noteEditor', target: 'category', category: cat.id, field: 'category', layout: lay };
  for (const [field, box] of Object.entries(lay.fieldBoxes)) {
    if (!pointInBox(x, y, box)) continue;
    let cursor = null;
    if (field === 'content') {
      const row = y - lay.contentStartY;
      if (row >= 0 && row < lay.contentAreaH) {
        const view = editorContentView(editor, lay);
        const li = view.scroll + row;
        if (li >= view.lines.length) {
          cursor = view.chars.length;
        } else {
          const line = view.lines[li];
          cursor = colToIndexFrom(view.chars, line.start, line.end, Math.max(0, x - lay.contentTextX));
          if (cursor === line.end && line.soft && line.end > line.start) cursor = line.end - 1;
        }
      }
    } else if (field === 'title' || field === 'tags') {
      const chars = Array.from(editor[field] || '');
      const cur = editor.field === field ? editorCursor(editor, field) : chars.length;
      const start = editor.field === field ? singleLineViewStart(chars, cur, lay.lineAvail) : 0;
      cursor = x < lay.lineValX ? start : colToIndexFrom(chars, start, chars.length, x - lay.lineValX);
    }
    return { zone: 'noteEditor', target: 'field', field, cursor, layout: lay };
  }
  return { zone: 'noteEditor', target: 'none', layout: lay };
}

function renderCursorSpan(chars, start, end, cursorIdx, maxW = Infinity) {
  let out = '';
  let w = 0;
  for (let i = start; i < end; i++) {
    const cw = charCellWidth(chars[i]);
    if (w + cw > maxW) break;
    out += i === cursorIdx ? `${C.inv}${chars[i]}${C.reset}` : chars[i];
    w += cw;
  }
  if (cursorIdx === end && w < maxW) out += `${C.inv} ${C.reset}`;
  return out;
}

function renderNoteEditorOverlay(editor, cols, rows) {
  const lay = computeNoteEditorLayout(editor, cols, rows);
  const { modalW, contentAreaH } = lay;
  const title = editor.mode === 'edit' ? `编辑笔记 ${editor.id}` : '新增笔记';
  const mark = f => (editor.field === f ? `${C.cyan}▶${C.reset}` : ' ');
  const label = (f, text) => (editor.field === f ? `${C.bold}${C.cyan}${text}${C.reset}` : `${C.bold}${text}${C.reset}`);

  const catOptions = lay.categoryBoxes.map(c => {
    const active = c.id === editor.category;
    return active ? `${C.inv}${c.chipText}${C.reset}` : `${C.dim}${c.chipText}${C.reset}`;
  }).join(' ');

  const lineVal = (f, placeholder) => {
    const chars = Array.from(editor[f] || '');
    const focused = editor.field === f;
    if (!chars.length) {
      return `${focused ? `${C.inv} ${C.reset}` : ''}${C.dim}${placeholder}${C.reset}`;
    }
    if (!focused) return fitWidth(chars.join(''), lay.lineAvail).trimEnd();
    const cur = editorCursor(editor, f);
    const start = singleLineViewStart(chars, cur, lay.lineAvail);
    return renderCursorSpan(chars, start, chars.length, cur, lay.lineAvail);
  };

  const lines = [];
  lines.push(sectionBorder(title, modalW, true));
  const contentHint = modalW < 52
    ? 'Enter换行 Tab切栏'
    : '直接输入，Enter 换行，方向键/鼠标点击移动光标；下方各项均可不填';
  lines.push(boxRow(` ${mark('content')} ${label('content', '内容:')} ${C.dim}${contentHint}${C.reset}`, modalW, true));

  const focusedContent = editor.field === 'content';
  const view = editorContentView(editor, lay);
  editor.scroll = view.scroll;
  if (!view.chars.length) {
    const ph = `${C.dim}(点击此处输入内容)${C.reset}`;
    lines.push(boxRow(`   ${focusedContent ? `${C.inv} ${C.reset}` : ''}${ph}`, modalW, true));
    for (let i = 1; i < contentAreaH; i++) lines.push(boxRow('', modalW, true));
  } else {
    for (let i = 0; i < contentAreaH; i++) {
      const li = view.scroll + i;
      const line = view.lines[li];
      if (!line) {
        lines.push(boxRow('', modalW, true));
        continue;
      }
      const cursorIdx = focusedContent && li === view.curLine ? view.cur : -1;
      lines.push(boxRow(`   ${renderCursorSpan(view.chars, line.start, line.end, cursorIdx)}`, modalW, true));
    }
  }

  lines.push(boxRow(` ${mark('title')} ${label('title', '标题:')} ${lineVal('title', '(可选，留空自动取内容首行)')}`, modalW, true));
  lines.push(boxRow(` ${mark('tags')} ${label('tags', '标签:')} ${lineVal('tags', '(可选，逗号分隔)')}`, modalW, true));
  lines.push(boxRow(` ${mark('category')} ${label('category', '分类:')} ${catOptions}`, modalW, true));

  const btnGap = lay.compactBtns ? ' ' : '  ';
  const btnExtra = modalW >= 54 ? `  ${C.dim}[点击]定位光标/切换 [Tab]切字段 [Home/End]行首尾${C.reset}` : '';
  const buttons = ` ${C.inv}${C.green}${lay.saveLabel}${C.reset}${btnGap}${C.inv}${lay.cancelLabel}${C.reset}${btnExtra}`;
  lines.push(boxRow(buttons, modalW, true));
  lines.push(boxBottom(modalW, true));

  const leftPad = ' '.repeat(lay.leftPad);
  const frame = [];
  for (let i = 0; i < lay.topPad; i++) frame.push('');
  for (const l of lines) frame.push(leftPad + l);
  while (frame.length < rows) frame.push('');
  return frame.slice(0, rows);
}

function renderUpdatePromptOverlay(prompt, cols, rows) {
  const modalW = Math.max(20, Math.min(cols - (cols < 60 ? 2 : 4), 90));
  const leftPad = ' '.repeat(Math.max(0, Math.floor((cols - modalW) / 2)));
  const avail = Math.max(6, modalW - 14);
  const field = (f, label, ph) => {
    const focused = prompt.field === f;
    const chars = Array.from(prompt[f] || '');
    let val;
    if (!chars.length) val = `${focused ? `${C.inv} ${C.reset}` : ''}${C.dim}${ph}${C.reset}`;
    else {
      let start = 0;
      while (start < chars.length && displayWidth(chars.slice(start).join('')) > avail - 1) start++;
      val = `${chars.slice(start).join('')}${focused ? `${C.inv} ${C.reset}` : ''}`;
    }
    return boxRow(` ${focused ? `${C.cyan}▶${C.reset}` : ' '} ${focused ? C.bold + C.cyan : C.bold}${label}${C.reset} ${val}`, modalW, true);
  };
  const hint = modalW < 46
    ? '[Enter]下项/存 [Ctrl+S]存 [Esc]关'
    : '[Enter]下一项/保存 [Tab]切换 [Ctrl+S]保存 [Esc]取消';
  const lines = [
    sectionBorder(`记录处理结果 ${prompt.noteId}`, modalW, true),
    field('summary', '结果:', modalW < 44 ? '处理结果（必填）' : '一句话处理结果（必填）'),
    field('taskId', '任务:', modalW < 44 ? 'taskId（可选）' : '关联 taskId（可选）'),
    boxRow(` ${C.dim}${hint}${C.reset}`, modalW, true),
    boxBottom(modalW, true),
  ];
  const frame = [];
  for (let i = 0; i < Math.max(0, Math.floor((rows - lines.length) / 3)); i++) frame.push('');
  for (const l of lines) frame.push(leftPad + l);
  while (frame.length < rows) frame.push('');
  return frame.slice(0, rows);
}

export function applyUpdatePromptKey(prompt, str, key = {}) {
  if (key.name === 'escape') return 'cancel';
  if ((key.ctrl && key.name === 's') || key.name === 'f2') return 'save';
  if (key.name === 'tab') {
    prompt.field = prompt.field === 'summary' ? 'taskId' : 'summary';
    return 'update';
  }
  if (key.name === 'return') {
    if (prompt.field === 'summary') { prompt.field = 'taskId'; return 'update'; }
    return 'save';
  }
  if (key.name === 'backspace') {
    prompt[prompt.field] = Array.from(prompt[prompt.field]).slice(0, -1).join('');
    return 'update';
  }
  if (key.ctrl && key.name === 'u') {
    prompt[prompt.field] = '';
    return 'update';
  }
  if (!key.ctrl && !key.meta && typeof str === 'string' && str.length > 0 && !str.startsWith('\x1b')) {
    const printable = str.replace(/[\x00-\x1f\x7f]/g, ' ');
    if (printable.trim() || printable) {
      prompt[prompt.field] += printable;
      return 'update';
    }
  }
  return 'noop';
}

function footerHint(state, width = 110) {
  if (state.focus === 'schedules') return width < 60
    ? '↵详情 t启停 r执行 x删'
    : '[↑↓/jk]选择 [Enter/双击]详情 [t]启停 [r]立即执行 [x]删除 [Tab]切区 [1]概览 [R]刷新';
  if (width < 60) {
    if (state.focus === 'notes') return '[a]增 [u]结果 [Enter]编 [f]筛 [Tab]切 [d]退';
    if (state.focus === 'tasks') return '[Enter]详情 [x]取消 [Tab]切 [R]刷 [d]退';
    if (state.focus === 'clients') return '[R]探测 [Tab]切 [w]微信 [d]退';
    return '[Enter]进窗 [i]看屏 [a]笔记 [w]微信 [Tab]切';
  }
  if (state.focus === 'notes') {
    return '[a]新增 [u]记处理结果 [t]看关联任务 [Enter/双击]编辑 [E]$EDITOR [z]归档/取消 [x]删除 [f]筛选 [PgUp/PgDn]滚动详情 [Tab]切区 [R]刷新 [d]Detach';
  }
  const ctx = state.focus === 'tasks'
    ? '[Enter]详情 [x]取消任务'
    : state.focus === 'clients'
      ? '[R]重新探测'
      : '[Enter]跳转 [i]看屏 [r]重启/关窗';
  return `[a]记笔记 [w]微信扫码 [Tab]切区 [点击/滚轮]选择 ${ctx} [R]刷新 [d]Detach`;
}

export function renderPanelFrame(state, { cols = 110, rows = 30, now = Date.now() } = {}) {
  const width = Math.max(24, Math.floor(Number(cols) || 110));
  const height = Math.max(18, Math.floor(Number(rows) || 30));

  if (state.updatePrompt) {
    return renderUpdatePromptOverlay(state.updatePrompt, width, height).join('\n');
  }
  if (state.noteEditor) {
    return renderNoteEditorOverlay(state.noteEditor, width, height).join('\n');
  }
  if (state.modal) {
    return renderModalOverlay(state.modal, width, height).join('\n');
  }

  const st = state.status;
  const layout = computeLayout(state, { cols: width, rows: height });
  const grid = Array.from({ length: height }, () => []);
  const place = (box, boxLines) => {
    for (let i = 0; i < Math.min(box.height, boxLines.length); i++) {
      const y = box.y - 1 + i;
      if (y >= 0 && y < height) grid[y].push({ x: box.x, text: boxLines[i] });
    }
  };

  // Header (宽屏 4 行，窄屏 5 行避免状态栏折行错位)
  const pid = st?.service?.pid ?? '-';
  const sess = st?.service?.tmuxSession ?? '-';
  const up = st?.service?.startedAt ? formatDuration(now - st.service.startedAt) : '-';
  const titleLeft = ` ${C.bold}${C.cyan}${panelBrandLabel(st, layout.compact)}${C.reset}`;
  const titleRight = layout.compact
    ? `${C.dim}up ${up}${C.reset} `
    : `${C.dim}PID:${pid}  tmux:${sess}  up ${up}${C.reset} `;
  const gap = Math.max(1, width - 2 - displayWidth(titleLeft) - displayWidth(titleRight));
  const activeTab = state.focus === 'schedules' ? 'schedules' : 'workers';
  const tabBar = layout.tabs.map(tab => `${tab.focus === activeTab ? C.bold + C.inv : C.dim}${tab.label}${C.reset}${C.cyan}`).join('─');
  let topBorder;
  if (layout.reloadBox) {
    const midLen = Math.max(0, width - 4 - displayWidth(tabBar) - layout.reloadBox.width);
    const reloadStyle = state.reloading ? `${C.yellow}${C.bold}` : `${C.bold}${C.cyan}`;
    topBorder = `${C.cyan}┌─${tabBar}${'─'.repeat(midLen)}${reloadStyle}${layout.reloadBox.label}${C.reset}${C.cyan}─┐${C.reset}`;
  } else {
    topBorder = `${C.cyan}┌─${tabBar}${'─'.repeat(Math.max(0, width - 3 - displayWidth(tabBar)))}┐${C.reset}`;
  }
  const header = [
    topBorder,
    boxRow(`${titleLeft}${' '.repeat(gap)}${titleRight}`, width, true),
  ];
  if (!st) {
    const msg = state.error ? `${C.red}● 未连接：${state.error}${C.reset}` : `${C.yellow}◔ 正在连接 Light Space 服务…${C.reset}`;
    header.push(boxRow(` ${msg}`, width, true));
    if (layout.compact) header.push(boxRow('', width, true));
  } else {
    const summary = buildHeaderSummary(st, width);
    for (const line of summary.lines) header.push(boxRow(line, width, true));
  }
  header.push(boxBottom(width, true));
  place({ x: 1, y: 1, width, height: header.length }, header);

  const { workersBox, tasksBox, notesBox, clientsBox, schedulesBox } = layout;
  if (schedulesBox) {
    place(schedulesBox, renderSchedulesBox(state, schedulesBox));
  } else {
    place(workersBox, renderWorkersBox(buildWorkerEntries(st), workersBox.width, workersBox.height, {
      focused: state.focus === 'workers', selectedIdx: state.workerIdx || 0, now,
    }));
    place(tasksBox, renderTasksBox(buildTaskEntries(st), tasksBox.width, tasksBox.height, {
      focused: state.focus === 'tasks', selectedIdx: state.taskIdx || 0, now,
    }));
    place(notesBox, renderNotesBox(state, layout, { focused: state.focus === 'notes' }));
    place(clientsBox, renderClientsBox(state.capabilities, clientsBox.width, clientsBox.height, {
      focused: state.focus === 'clients', selectedIdx: state.clientIdx || 0, usage: state.usage, now,
    }));
  }

  // Footer (1 行)
  let footer;
  if (state.confirm) {
    footer = `${C.yellow}${C.bold} ${state.confirm.message} [y/N]${C.reset}`;
  } else if (state.toast && now < state.toast.until) {
    const tc = state.toast.level === 'error' ? C.red : C.green;
    footer = `${tc} ${state.toast.text}${C.reset}`;
  } else {
    footer = `${C.dim} ${footerHint(state, width)}${C.reset}`;
  }
  grid[height - 1] = [{ x: 1, text: fitWidth(footer, width) }];

  return grid
    .map(segs => segs.sort((a, b) => a.x - b.x).map(s => s.text).join(''))
    .join('\n');
}

export async function runPanel() {
  const cfg = loadConfig();
  const refreshMs = Math.max(400, Number(cfg.panel?.refreshMs || 1000));

  const state = {
    status: null,
    capabilities: null,
    usage: null,
    error: null,
    focus: 'workers',
    workerIdx: 0,
    taskIdx: 0,
    scheduleIdx: 0,
    schedulePending: new Map(),
    clientIdx: 0,
    noteIdx: 0,
    noteCategory: 'all',
    notePreviewScroll: 0,
    noteEditor: null,
    updatePrompt: null,
    modal: null,
    confirm: null,
    toast: null,
    reloading: false,
  };

  let closed = false;
  let timer = null;
  let qrAbortController = null;

  function abortQrLogin() {
    if (qrAbortController) {
      try { qrAbortController.abort(); } catch {}
      qrAbortController = null;
    }
  }

  function closeModal() {
    abortQrLogin();
    state.modal = null;
  }

  async function startWeixinQrLogin({ forceQr = false } = {}) {
    const instLabel = state.status?.service?.instance || cfg.instanceName || 'default';
    const wx = state.status?.weixin;
    if (!forceQr && wx?.connected) {
      abortQrLogin();
      state.modal = {
        kind: 'weixin_qr',
        title: `微信连接 [${instLabel}]`,
        phase: 'connected',
        statusText: `● 微信已连接 (${wx.accountId || '未知账号'})`,
        detailLines: [
          `凭证目录: ${wx.stateDir || cfg.weixin?.stateDir || '-'}`,
          `回复目标: ${wx.hasReplyTarget ? '已记录' : '尚未收到首条微信消息'}`,
          '',
          '如需更换绑定微信号或重新扫码，请按 [r]。',
        ],
        qrAscii: '',
        qrUrl: '',
        scroll: 0,
      };
      render();
      return;
    }

    abortQrLogin();
    const ac = new AbortController();
    qrAbortController = ac;
    const modal = {
      kind: 'weixin_qr',
      title: `微信扫码登录 [${instLabel}]`,
      phase: 'loading',
      statusText: '正在获取微信登录二维码…',
      detailLines: [],
      qrAscii: '',
      qrUrl: '',
      scroll: 0,
    };
    state.modal = modal;
    render();

    try {
      const res = await runWeixinQRLogin({
        bridgeSrc: cfg.weixin?.bridgeSrc,
        stateDir: resolveWeixinStateDir(cfg, paths()),
        signal: ac.signal,
        onQRCode: url => {
          if (ac.signal.aborted || state.modal !== modal) return;
          modal.qrUrl = url;
          modal.qrAscii = renderQrTerminal(url, cfg.weixin?.bridgeSrc) || '';
          modal.scroll = 0;
          render();
        },
        onStatus: (phase, msg) => {
          if (ac.signal.aborted || state.modal !== modal) return;
          modal.phase = phase;
          modal.statusText = msg;
          render();
        },
      });
      if (ac.signal.aborted || state.modal !== modal) return;
      if (res?.connected) {
        modal.phase = 'confirmed';
        modal.statusText = `登录成功 (${res.accountId})，正在通知服务连接微信…`;
        render();
        try {
          const st = await rpcCall('weixin_status', { action: 'reconnect' }, { timeoutMs: 10000 });
          if (state.modal === modal) {
            modal.statusText = st?.connected
              ? `✓ 微信已连接 (${st.accountId || res.accountId})`
              : `凭证已保存，但自动连接未完成：${st?.lastError || '请检查服务日志'}`;
            modal.phase = st?.connected ? 'confirmed' : 'error';
          }
          setToast(st?.connected ? `微信已连接 (${st.accountId || res.accountId})` : '微信凭证已保存');
        } catch (err) {
          if (state.modal === modal) {
            modal.phase = 'error';
            modal.statusText = `凭证已保存，通知服务重连失败：${err.message}`;
          }
        }
        await refreshStatus();
      } else if (!res?.aborted) {
        modal.phase = 'error';
        modal.statusText = res?.message || '扫码登录未完成，请按 [r] 重试';
        render();
      }
    } catch (err) {
      if (!ac.signal.aborted && state.modal === modal) {
        modal.phase = 'error';
        modal.statusText = `获取二维码失败：${err.message}`;
        render();
      }
    } finally {
      if (qrAbortController === ac) qrAbortController = null;
    }
  }

  function setToast(text, level = 'info', ttlMs = 3000) {
    state.toast = { text, level, until: Date.now() + ttlMs };
  }

  function clampIndices() {
    const workers = buildWorkerEntries(state.status);
    const tasks = buildTaskEntries(state.status);
    const notes = buildNoteEntries(state.status, state.noteCategory);
    const clients = state.capabilities?.clients || [];
    state.workerIdx = Math.max(0, Math.min(state.workerIdx, Math.max(0, workers.length - 1)));
    state.taskIdx = Math.max(0, Math.min(state.taskIdx, Math.max(0, tasks.length - 1)));
    state.scheduleIdx = clamp(state.scheduleIdx, 0, Math.max(0, (state.status?.schedules?.length || 0) - 1));
    state.noteIdx = Math.max(0, Math.min(state.noteIdx, Math.max(0, notes.length - 1)));
    state.clientIdx = Math.max(0, Math.min(state.clientIdx, Math.max(0, clients.length - 1)));
  }

  function openNewNoteEditor() {
    state.focus = 'notes';
    state.notePreviewScroll = 0;
    state.noteEditor = createNoteEditorState(null);
    render();
  }

  async function saveNoteEditor() {
    const ed = state.noteEditor;
    if (!ed) return;
    const payload = {
      title: ed.title.trim(),
      content: ed.content.trim(),
      category: ed.category,
      tags: normalizeTags(ed.tags),
    };
    if (!payload.title && !payload.content) {
      setToast('请先输入笔记内容', 'error');
      render();
      return;
    }
    try {
      if (ed.mode === 'edit' && ed.id) {
        await rpcCall('notes_update', { id: ed.id, ...payload }, { timeoutMs: 4000 });
        setToast(`已更新笔记 ${ed.id}`);
      } else {
        const res = await rpcCall('notes_add', { ...payload, source: 'panel' }, { timeoutMs: 4000 });
        state.noteIdx = 0;
        state.notePreviewScroll = 0;
        setToast(`已添加笔记 ${res?.note?.id || ''}`);
      }
      state.noteEditor = null;
      await refreshStatus();
    } catch (err) {
      setToast(`保存笔记失败：${err.message}`, 'error');
      render();
    }
  }

  async function openExternalNoteEditor(note = null) {
    const editorBin = process.env.VISUAL || process.env.EDITOR || 'vi';
    const tmpFile = join(tmpdir(), `lightspace-note-${process.pid}-${Date.now()}.md`);
    writeFileSync(tmpFile, formatNoteFile(note), { mode: 0o600 });
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.stdout.write('\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l');
      const res = spawnSync(editorBin, [tmpFile], { stdio: 'inherit', shell: true });
      process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h');
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      if (res.status !== 0) {
        setToast(`编辑器 ${editorBin} 退出异常 (${res.status})`, 'error');
        render();
        return;
      }
      const raw = readFileSync(tmpFile, 'utf8');
      const parsed = parseNoteFile(raw, note || {});
      if (!parsed.title && !parsed.content) {
        setToast('内容为空，未保存');
        render();
        return;
      }
      if (note?.id) {
        await rpcCall('notes_update', { id: note.id, ...parsed }, { timeoutMs: 4000 });
        setToast(`已更新笔记 ${note.id}`);
      } else {
        const added = await rpcCall('notes_add', { ...parsed, source: 'panel' }, { timeoutMs: 4000 });
        state.noteIdx = 0;
        state.notePreviewScroll = 0;
        setToast(`已添加笔记 ${added?.note?.id || ''}`);
      }
      await refreshStatus();
    } catch (err) {
      process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h');
      if (process.stdin.isTTY) { try { process.stdin.setRawMode(true); } catch {} }
      setToast(`外部编辑器失败：${err.message}`, 'error');
      render();
    } finally {
      if (existsSync(tmpFile)) { try { unlinkSync(tmpFile); } catch {} }
    }
  }

  function render() {
    if (closed) return;
    clampIndices();
    const cols = process.stdout.columns || 110;
    const rows = process.stdout.rows || 30;
    const frame = renderPanelFrame(state, { cols, rows });
    process.stdout.write('\x1b[H' + frame + '\x1b[J');
  }

  let refreshing = false;
  let lastServicePid = null;
  let consecutiveErrors = 0;

  async function refreshStatus() {
    if (refreshing || closed) return;
    refreshing = true;
    try {
      state.usage = readUsage();
      const next = await rpcCall('status', {}, { timeoutMs: 3000 });
      const nextPid = next?.service?.pid || null;
      if (lastServicePid && nextPid && nextPid !== lastServicePid) {
        setToast(`控制面已热重启并自动重连 (PID=${nextPid})`);
        void refreshCapabilities(false);
      }
      lastServicePid = nextPid;
      consecutiveErrors = 0;
      const selectedId = state.status?.schedules?.[state.scheduleIdx]?.id;
      const nextIdx = next.schedules?.findIndex(s => s.id === selectedId) ?? -1;
      if (nextIdx >= 0) state.scheduleIdx = nextIdx;
      state.status = next;
      state.error = null;
    } catch (err) {
      consecutiveErrors += 1;
      // Tolerate brief handover (~300ms) during hot reload without flashing errors.
      if (consecutiveErrors >= 2 || !state.status) {
        state.error = err.message;
      }
    } finally {
      refreshing = false;
    }
    render();
  }

  async function refreshCapabilities(force = false) {
    try {
      state.capabilities = await rpcCall('capabilities', { refresh: force }, { timeoutMs: 8000 });
    } catch {}
    render();
  }

  function detachTmux() {
    if (process.env.TMUX) {
      spawnSync('tmux', ['detach-client'], { stdio: 'ignore' });
    }
  }

  function cleanup() {
    if (closed) return;
    closed = true;
    abortQrLogin();
    if (timer) clearInterval(timer);
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch {}
    process.stdout.write('\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l');
  }

  function editSelectedNote() {
    const notes = buildNoteEntries(state.status, state.noteCategory);
    state.focus = 'notes';
    state.noteEditor = createNoteEditorState(notes[state.noteIdx] || null);
    render();
  }

  function cycleNoteFilter(cat = null) {
    if (cat == null) {
      const idx = NOTE_FILTER_ORDER.indexOf(state.noteCategory);
      cat = NOTE_FILTER_ORDER[(idx + 1) % NOTE_FILTER_ORDER.length];
    }
    state.noteCategory = cat;
    state.noteIdx = 0;
    state.notePreviewScroll = 0;
    state.focus = 'notes';
  }

  function moveSelection(zone, delta) {
    if (zone === 'workers') state.workerIdx = Math.max(0, state.workerIdx + delta);
    else if (zone === 'tasks') state.taskIdx = Math.max(0, state.taskIdx + delta);
    else if (zone === 'schedules') state.scheduleIdx = Math.max(0, state.scheduleIdx + delta);
    else if (zone === 'clients') state.clientIdx = Math.max(0, state.clientIdx + delta);
    else if (zone === 'notes') {
      state.noteIdx = Math.max(0, state.noteIdx + delta);
      state.noteTaskCursor = -1;
      state.notePreviewScroll = 0;
    }
  }

  function openTaskDetail(t) {
    const fmtTime = ts => (ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-');
    const dur = t.startedAt ? formatDuration((t.finishedAt || Date.now()) - t.startedAt) : '-';
    const body = [
      `任务 ID : ${t.id}`,
      `项目    : ${t.project} (${t.cwd || '-'})`,
      `CLI/模型: ${t.client || '-'} / ${t.model || 'default'}${t.routeReason ? `  [${t.routeReason}]` : ''}`,
      `状态    : ${t.state}    耗时: ${dur}`,
      `创建时间: ${fmtTime(t.createdAt)}`,
      `开始时间: ${fmtTime(t.startedAt)}`,
      `结束时间: ${fmtTime(t.finishedAt)}`,
      '',
      '── 请求内容 ──',
      t.request || '(无)',
      '',
      '── 回复摘要 ──',
      t.summary || '(尚无回复)',
    ].join('\n');
    state.modal = { title: `任务详情 ${t.id}`, body, scroll: 0 };
    render();
  }

  async function openTaskById(taskId) {
    if (!taskId) return;
    let t = buildTaskEntries(state.status).find(x => x.id === taskId);
    if (!t) {
      try {
        t = await rpcCall('task_get', { taskId }, { timeoutMs: 3000 });
      } catch (err) {
        setToast(`未找到任务 ${taskId}：${err.message}`, 'error');
        render();
        return;
      }
    }
    openTaskDetail(t);
  }

  function openUpdatePrompt() {
    const sel = buildNoteEntries(state.status, state.noteCategory)[state.noteIdx];
    if (!sel) {
      setToast('请先选中一条笔记', 'error');
      render();
      return;
    }
    state.updatePrompt = { noteId: sel.id, field: 'summary', summary: '', taskId: '' };
    render();
  }

  async function saveUpdatePrompt() {
    const p = state.updatePrompt;
    if (!p) return;
    if (!p.summary.trim()) {
      setToast('请先填写处理结果', 'error');
      render();
      return;
    }
    try {
      await rpcCall('notes_update', { id: p.noteId, updateSummary: p.summary.trim(), ...(p.taskId.trim() ? { taskId: p.taskId.trim() } : {}) }, { timeoutMs: 4000 });
      setToast(`已记录 ${p.noteId} 的处理结果`);
      state.updatePrompt = null;
      await refreshStatus();
    } catch (err) {
      setToast(`记录失败：${err.message}`, 'error');
      render();
    }
  }

  function handleScheduleAction(key) {
    const schedule = state.status?.schedules?.[state.scheduleIdx];
    if (!schedule) return;
    const cmd = schedulePanelCommand(schedule, key, state.schedulePending.has(schedule.id));
    if (!cmd) {
      if (schedule.running || state.schedulePending.has(schedule.id)) {
        setToast(`${schedule.id} 正在处理，请稍后再试`, 'error');
        render();
      }
      return;
    }
    const run = async () => {
      const { method, params } = cmd;
      const isRun = method === 'schedules_run';
      const id = params.id;
      state.schedulePending.set(id, isRun ? 'run' : 'change');
      if (isRun) setToast(`正在执行 ${id}…`);
      render();
      try {
        // Do not replay mutations if the socket drops after the service got the request.
        // Image schedules may fetch for up to 6 × 5 minutes, plus retry delays.
        const res = await rpcCall(method, params, { retries: 0, timeoutMs: isRun ? 2_200_000 : 5000 });
        if (isRun) {
          setToast(res.ok ? `${id} 执行成功` : `${id} 执行失败：${scheduleText(res.error || '见详情')}`, res.ok ? 'info' : 'error');
        } else if (method === 'schedules_toggle') {
          setToast(`${id} ${res.schedule.enabled ? '已启用' : '已停用'}`);
        } else {
          setToast(`已删除 ${id}`);
        }
      } catch (err) {
        setToast(`${id} 操作未确认：${scheduleText(err.message)}`, 'error');
      } finally {
        state.schedulePending.delete(id);
        await refreshStatus();
        render();
      }
    };
    if (cmd.confirm) {
      state.confirm = { message: cmd.confirm, run, refresh: false };
      render();
    } else {
      void run();
    }
  }

  let routerStarting = false;
  let reloadingService = false;

  async function reloadLightspace() {
    if (reloadingService) {
      setToast('正在热重载中，请稍候…');
      render();
      return;
    }
    reloadingService = true;
    state.reloading = true;
    setToast('正在预检并热重载 Light Space…');
    render();
    await new Promise(r => setTimeout(r, 20));
    try {
      const res = await reloadService({ waitMs: 30000 });
      if (process.env.TMUX) {
        setToast('服务已重载，正在刷新面板…');
        render();
        const ensured = await rpcCall('panel_ensure', { forceRestart: true, select: true }, { timeoutMs: 8000 }).catch(() => null);
        if (ensured?.ok) return;
      }
      await Promise.all([refreshStatus(), refreshCapabilities(true)]);
      const pidInfo = res?.pid ? ` (PID=${res.pid})` : '';
      setToast(`已完成热重载${pidInfo}`);
    } catch (err) {
      setToast(`热重载失败：${err.message}`, 'error', 6000);
    } finally {
      reloadingService = false;
      state.reloading = false;
      render();
    }
  }

  async function startRouter() {
    if (routerStarting || state.status?.router?.starting) {
      setToast('Router 正在启动中，请稍候…');
      render();
      return;
    }
    routerStarting = true;
    setToast('正在启动 Router…');
    render();
    try {
      const res = await rpcCall('router_start', {}, { timeoutMs: 65000 });
      await refreshStatus();
      if (res?.ok) {
        setToast('Router 已启动');
      } else {
        setToast('Router 启动失败，请查看 lightspace logs', 'error');
      }
    } catch (err) {
      setToast(`启动 Router 失败：${err.message}`, 'error');
    } finally {
      routerStarting = false;
      render();
    }
  }

  async function handleEnter() {
    if (state.focus === 'schedules') {
      const s = state.status?.schedules?.[state.scheduleIdx];
      if (s) { state.modal = buildScheduleDetail(s); render(); }
      return;
    }
    if (state.focus === 'notes') {
      editSelectedNote();
      return;
    }
    if (state.focus === 'workers') {
      const workers = buildWorkerEntries(state.status);
      const item = workers[state.workerIdx];
      if (!item) return;
      if (!item.alive) {
        if (item.kind === 'router') {
          void startRouter();
          return;
        }
        setToast(`项目 ${item.label} 当前尚未启动 Worker 窗口`, 'error');
        render();
        return;
      }
      try {
        await rpcCall('window_select', {
          windowId: item.windowId,
          windowName: item.windowName,
        }, { timeoutMs: 3000 });
      } catch (err) {
        setToast(`切换窗口失败：${err.message}`, 'error');
        render();
      }
      return;
    }
    if (state.focus === 'tasks') {
      const tasks = buildTaskEntries(state.status);
      const t = tasks[state.taskIdx];
      if (!t) return;
      openTaskDetail(t);
    }
  }

  async function handleInspect() {
    if (state.focus !== 'workers') return;
    const workers = buildWorkerEntries(state.status);
    const item = workers[state.workerIdx];
    if (!item) return;
    if (!item.alive) {
      setToast(`${item.label} 未运行，无法预览屏幕`, 'error');
      render();
      return;
    }
    try {
      const res = item.kind === 'router'
        ? await rpcCall('router_inspect', { lines: 30 }, { timeoutMs: 4000 })
        : await rpcCall('worker_inspect', { project: item.id, lines: 30 }, { timeoutMs: 4000 });
      state.modal = {
        title: `屏幕预览 [${item.label}]`,
        body: res.screen || '(屏幕为空)',
        scroll: 0,
      };
    } catch (err) {
      setToast(`读取屏幕失败：${err.message}`, 'error');
    }
    render();
  }

  let lastClick = { zone: null, idx: -1, at: 0 };

  function handleMouse(ev) {
    const cols = process.stdout.columns || 110;
    const rows = process.stdout.rows || 30;

    if (state.confirm) {
      if (ev.type === 'press') {
        state.confirm = null;
        setToast('已取消操作');
        render();
      }
      return;
    }

    if (state.updatePrompt) return;

    const hit = hitTestPanel(state, ev.x, ev.y, { cols, rows });

    if (state.noteEditor) {
      if (ev.type !== 'press' || ev.button !== 'left' || hit.zone !== 'noteEditor') return;
      const ed = state.noteEditor;
      if (hit.target === 'save') {
        void saveNoteEditor();
        return;
      }
      if (hit.target === 'cancel') {
        state.noteEditor = null;
        setToast('已取消编辑');
      } else if (hit.target === 'category') {
        ed.field = 'category';
        ed.category = hit.category;
      } else if (hit.target === 'field') {
        ed.field = hit.field;
        if (hit.cursor != null) {
          if (!ed.cursor) ed.cursor = {};
          ed.cursor[hit.field] = hit.cursor;
        }
      } else {
        return;
      }
      render();
      return;
    }

    if (state.modal) {
      if (ev.type === 'wheelUp') {
        state.modal.scroll = Math.max(0, (state.modal.scroll || 0) - 3);
        render();
      } else if (ev.type === 'wheelDown') {
        state.modal.scroll = (state.modal.scroll || 0) + 3;
        render();
      } else if (ev.type === 'press' && ev.button === 'left' && hit.zone === 'modalOutside') {
        closeModal();
        render();
      }
      return;
    }

    if (ev.type === 'wheelUp' || ev.type === 'wheelDown') {
      const delta = ev.type === 'wheelUp' ? -1 : 1;
      if (hit.zone === 'notesPreview') {
        state.focus = 'notes';
        state.notePreviewScroll = Math.max(0, (state.notePreviewScroll || 0) + delta * 2);
        render();
        return;
      }
      const zoneMap = { notesList: 'notes', notes: 'notes', noteFilter: 'notes', workers: 'workers', tasks: 'tasks', clients: 'clients' };
      const zone = zoneMap[hit.zone] || state.focus;
      state.focus = zone;
      moveSelection(zone, delta);
      render();
      return;
    }

    if (ev.type !== 'press' || ev.button !== 'left') return;

    const now = Date.now();
    const isRepeat = (zone, idx) => lastClick.zone === zone && lastClick.idx === idx && now - lastClick.at <= 600;

    if (hit.zone === 'tab') {
      state.focus = hit.focus;
      render();
      return;
    }
    if (hit.zone === 'reload') {
      void reloadLightspace();
      return;
    }
    if (hit.zone === 'schedules') {
      const s = state.status.schedules[hit.itemIdx];
      const repeat = isRepeat('schedules', s.id);
      state.scheduleIdx = hit.itemIdx;
      lastClick = { zone: 'schedules', idx: s.id, at: now };
      render();
      if (repeat) void handleEnter();
      return;
    }
    if (hit.zone === 'routerStart') {
      void startRouter();
      return;
    }
    if (hit.zone === 'weixin') {
      void startWeixinQrLogin();
      return;
    }
    if (hit.zone === 'addNote') {
      openNewNoteEditor();
      return;
    }
    if (hit.zone === 'noteFilter') {
      cycleNoteFilter(hit.category);
      render();
      return;
    }

    if (hit.zone === 'notesList') {
      state.focus = 'notes';
      if (hit.itemIdx >= 0) {
        const repeat = isRepeat('notesList', hit.itemIdx);
        state.noteIdx = hit.itemIdx;
        state.notePreviewScroll = 0;
        lastClick = { zone: 'notesList', idx: hit.itemIdx, at: now };
        if (repeat) {
          editSelectedNote();
          return;
        }
      } else if (!buildNoteEntries(state.status, state.noteCategory).length) {
        openNewNoteEditor();
        return;
      }
      render();
      return;
    }
    if (hit.zone === 'notesPreview' || hit.zone === 'notes') {
      state.focus = 'notes';
      if (hit.zone === 'notesPreview') {
        const nb = hit.layout.notesBox;
        const sel = buildNoteEntries(state.status, state.noteCategory)[state.noteIdx] || null;
        const pLines = buildNotePreviewLines(sel, Math.max(10, nb.width - 4));
        const maxScroll = Math.max(0, pLines.length - nb.previewH);
        const li = clamp(state.notePreviewScroll || 0, 0, maxScroll) + (ev.y - nb.previewStartY);
        const tid = pLines.taskIds[li];
        if (tid) {
          void openTaskById(tid);
          return;
        }
      }
      render();
      return;
    }

    if (hit.zone === 'workers' || hit.zone === 'tasks') {
      const zone = hit.zone;
      state.focus = zone;
      if (hit.itemIdx >= 0) {
        const repeat = isRepeat(zone, hit.itemIdx);
        if (zone === 'workers') state.workerIdx = hit.itemIdx;
        else state.taskIdx = hit.itemIdx;
        lastClick = { zone, idx: hit.itemIdx, at: now };
        render();
        if (repeat) void handleEnter();
      } else {
        render();
      }
      return;
    }

    if (hit.zone === 'clients') {
      state.focus = 'clients';
      if (hit.itemIdx >= 0) state.clientIdx = hit.itemIdx;
      lastClick = { zone: 'clients', idx: hit.itemIdx, at: now };
      render();
    }
  }

  let mouseBuf = '';

  function handleKeypress(str, key = {}) {
    const seq = key.sequence || str || '';
    if (seq === '\x1b[<') {
      mouseBuf = '\x1b[<';
      return;
    }
    if (mouseBuf) {
      mouseBuf += seq;
      if (mouseBuf.endsWith('M') || mouseBuf.endsWith('m')) {
        const parsed = parseSgrMouse(mouseBuf);
        mouseBuf = '';
        if (parsed) handleMouse(parsed);
        return;
      }
      if (mouseBuf.length > 24 || !/^\x1b\[<[\d;]*$/.test(mouseBuf)) {
        mouseBuf = '';
      } else {
        return;
      }
    }
    const mouse = parseSgrMouse(seq);
    if (mouse) {
      handleMouse(mouse);
      return;
    }

    if (key.ctrl && key.name === 'c') {
      cleanup();
      process.exit(0);
    }

    if (state.confirm) {
      const pending = state.confirm;
      state.confirm = null;
      if (key.name === 'y' && !key.ctrl && !key.meta) {
        void pending.run().then(() => { if (pending.refresh !== false) return refreshStatus(); });
      } else {
        setToast('已取消操作');
      }
      render();
      return;
    }

    if (state.updatePrompt) {
      const act = applyUpdatePromptKey(state.updatePrompt, str, key);
      if (act === 'cancel') {
        state.updatePrompt = null;
        setToast('已取消');
        render();
      } else if (act === 'save') {
        void saveUpdatePrompt();
      } else if (act === 'update') {
        render();
      }
      return;
    }

    if (state.noteEditor) {
      const edLay = computeNoteEditorLayout(state.noteEditor, process.stdout.columns || 110, process.stdout.rows || 30);
      const res = applyNoteEditorKey(state.noteEditor, str, key, { contentWidth: edLay.contentWrapW });
      if (res.action === 'cancel') {
        state.noteEditor = null;
        setToast('已取消编辑');
        render();
      } else if (res.action === 'save') {
        void saveNoteEditor();
      } else if (res.action === 'update') {
        render();
      }
      return;
    }

    if (state.modal) {
      if (key.name === 'escape' || key.name === 'return' || key.name === 'q') {
        closeModal();
      } else if (state.modal.kind === 'weixin_qr' && key.name === 'r' && !key.shift) {
        void startWeixinQrLogin({ forceQr: true });
        return;
      } else if (key.name === 'up' || key.name === 'k') {
        state.modal.scroll = Math.max(0, (state.modal.scroll || 0) - 1);
      } else if (key.name === 'down' || key.name === 'j') {
        state.modal.scroll = (state.modal.scroll || 0) + 1;
      } else if (key.name === 'pageup') {
        state.modal.scroll = Math.max(0, (state.modal.scroll || 0) - 10);
      } else if (key.name === 'pagedown') {
        state.modal.scroll = (state.modal.scroll || 0) + 10;
      }
      render();
      return;
    }

    if (key.name === 'w' && !key.shift && !key.ctrl) {
      void startWeixinQrLogin();
      return;
    }
    if ((key.name === 'a' && !key.shift) || str === '+') {
      openNewNoteEditor();
      return;
    }
    if ((key.name === 'n' && !key.shift) || str === '2') {
      state.focus = 'notes';
      render();
      return;
    }
    if (key.name === 'f' && !key.shift) {
      cycleNoteFilter();
      setToast(`筛选分类：${filterLabel(state.noteCategory)}`);
      render();
      return;
    }

    if (str === '1' || str === '3') {
      state.focus = str === '3' ? 'schedules' : 'workers';
      render();
      return;
    }
    if (key.name === 'tab') {
      state.focus = nextPanelFocus(state.focus, key.shift);
      render();
      return;
    }

    if (key.name === 'up' || key.name === 'k') {
      moveSelection(state.focus, -1);
      render();
      return;
    }
    if (key.name === 'down' || key.name === 'j') {
      moveSelection(state.focus, 1);
      render();
      return;
    }

    if (state.focus === 'schedules' && !key.ctrl && !key.meta && !key.shift && ['t', 'r', 'x', 'delete'].includes(key.name)) {
      handleScheduleAction(key);
      return;
    }

    if (state.focus === 'notes') {
      const notes = buildNoteEntries(state.status, state.noteCategory);
      if (key.name === 'pageup' || key.name === 'pagedown') {
        const d = key.name === 'pageup' ? -6 : 6;
        state.notePreviewScroll = Math.max(0, (state.notePreviewScroll || 0) + d);
        render();
        return;
      }
      if (key.name === 'u' && !key.shift) {
        openUpdatePrompt();
        return;
      }
      if (key.name === 't' && !key.shift) {
        const sel = notes[state.noteIdx];
        const ids = [...new Set((sel?.updates || []).map(u => u.taskId).filter(Boolean))];
        if (!ids.length) {
          setToast('该笔记暂无关联任务', 'error');
          render();
          return;
        }
        // 多个关联任务时按 t 轮流查看，默认从最新的开始
        state.noteTaskCursor = ((state.noteTaskCursor ?? -1) + 1) % ids.length;
        void openTaskById(ids[ids.length - 1 - state.noteTaskCursor]);
        return;
      }
      if (key.name === 'e' && !key.shift) {
        editSelectedNote();
        return;
      }
      if (key.sequence === 'E') {
        void openExternalNoteEditor(notes[state.noteIdx] || null);
        return;
      }
      if (key.name === 'z' && !key.shift) {
        const sel = notes[state.noteIdx];
        if (!sel) return;
        const archiving = !noteIsArchived(sel);
        // 取消归档时按有无处理记录恢复为 done/open
        const nextStatus = archiving ? 'archived' : (sel.updates?.length ? 'done' : 'open');
        void (async () => {
          try {
            await rpcCall('notes_update', { id: sel.id, status: nextStatus }, { timeoutMs: 4000 });
            setToast(archiving ? `已归档笔记 ${sel.id}（按 f 切到「归档」查看）` : `已取消归档 ${sel.id}`);
            await refreshStatus();
            state.noteIdx = Math.max(0, Math.min(state.noteIdx, buildNoteEntries(state.status, state.noteCategory).length - 1));
          } catch (err) {
            setToast(`${archiving ? '归档' : '取消归档'}失败：${err.message}`, 'error');
          }
          render();
        })();
        return;
      }
      if (key.name === 'x' || key.name === 'delete') {
        const sel = notes[state.noteIdx];
        if (!sel) return;
        state.confirm = {
          message: `确认删除笔记 ${sel.id} (${String(sel.title || '').slice(0, 20)})？`,
          run: async () => {
            try {
              await rpcCall('notes_delete', { id: sel.id }, { timeoutMs: 4000 });
              setToast(`已删除笔记 ${sel.id}`);
            } catch (err) {
              setToast(`删除失败：${err.message}`, 'error');
            }
          },
        };
        render();
        return;
      }
    }

    if (key.name === 'return') {
      void handleEnter();
      return;
    }

    if (key.name === 'i') {
      void handleInspect();
      return;
    }

    if (key.name === 'x' && state.focus === 'tasks') {
      const tasks = buildTaskEntries(state.status);
      const t = tasks[state.taskIdx];
      if (!t) return;
      if (!['queued', 'running'].includes(t.state)) {
        setToast(`任务 ${t.id} 已处于 ${t.state} 状态`, 'error');
        render();
        return;
      }
      state.confirm = {
        message: `确认取消任务 ${t.id} (${t.project})？`,
        run: async () => {
          try {
            await rpcCall('task_cancel', { taskId: t.id }, { timeoutMs: 5000 });
            setToast(`已取消任务 ${t.id}`);
          } catch (err) {
            setToast(`取消失败：${err.message}`, 'error');
          }
        },
      };
      render();
      return;
    }

    if (key.name === 'r' && !key.shift && state.focus === 'workers') {
      const workers = buildWorkerEntries(state.status);
      const item = workers[state.workerIdx];
      if (!item) return;
      if (item.kind === 'router') {
        if (!item.alive) {
          void startRouter();
          return;
        }
        state.confirm = {
          message: '确认重启 Router 窗口（开启新对话）？',
          run: async () => {
            try {
              setToast('正在重启 Router…');
              render();
              await rpcCall('router_restart', {}, { timeoutMs: 65000 });
              setToast('Router 已重启');
            } catch (err) {
              setToast(`重启失败：${err.message}`, 'error');
            }
          },
        };
        render();
        return;
      }
      if (!item.alive) {
        setToast(`项目 ${item.label} 当前无运行中的 Worker 窗口`, 'error');
        render();
        return;
      }
      state.confirm = {
        message: `确认关闭 Worker 窗口 [${item.label}]？`,
        run: async () => {
          try {
            await rpcCall('worker_control', { project: item.id, action: 'close' }, { timeoutMs: 5000 });
            setToast(`已关闭 Worker [${item.label}]`);
          } catch (err) {
            setToast(`关闭失败：${err.message}`, 'error');
          }
        },
      };
      render();
      return;
    }

    if (key.sequence === 'R') {
      setToast('正在刷新状态与 CLI 探测…');
      render();
      void Promise.all([refreshStatus(), refreshCapabilities(true)]);
      return;
    }

    if (key.name === 'd') {
      detachTmux();
      return;
    }

    if (key.name === 'q') {
      if (process.env.TMUX) {
        detachTmux();
      } else {
        cleanup();
        process.exit(0);
      }
    }
  }

  process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h');
  readline.emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('keypress', handleKeypress);
  process.stdout.on('resize', render);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      cleanup();
      process.exit(0);
    });
  }

  render();
  await Promise.all([refreshStatus(), refreshCapabilities(false)]);
  timer = setInterval(() => { void refreshStatus(); }, refreshMs);
  timer.unref?.();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runPanel().catch(err => {
    process.stdout.write('\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l');
    console.error(err.message);
    process.exitCode = 1;
  });
}
