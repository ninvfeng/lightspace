import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function visibleScreen(screen, maxLines = 25) {
  return String(screen || '').split('\n').filter(l => l.trim()).slice(-maxLines).join('\n');
}

export function statusLine(screen) {
  const lines = String(screen || '').split('\n').filter(l => l.trim());
  return lines[lines.length - 1] || '';
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;

export function parseAgyStatusBar(screen) {
  const lines = String(screen || '')
    .split('\n')
    .map(l => l.replace(ANSI_ESCAPE_RE, '').trim())
    .filter(Boolean);
  const candidates = lines.slice(-5).reverse();
  for (const line of candidates) {
    if (!/(?:^|[│|])\s*(?:Ctx:|G:)/.test(line)) continue;
    let ctxPct = null;
    let tokenSpeed = null;
    const geminiQuotas = [];
    for (const rawPart of line.split(/[│|]/)) {
      const part = rawPart.trim();
      if (!part) continue;
      const ctxMatch = part.match(/^Ctx:\s*(\d+(?:\.\d+)?)%$/i);
      if (ctxMatch) {
        ctxPct = Number(ctxMatch[1]);
        continue;
      }
      // statusline.py inserts the output token speed between Ctx: and G:.
      const speedMatch = part.match(/^(\d+(?:\.\d+)?)t\/s$/i);
      if (speedMatch) {
        tokenSpeed = `${speedMatch[1]}t/s`;
        continue;
      }
      const gMatch = part.match(/^G:\s*(.+)$/);
      if (gMatch) {
        for (const bucket of gMatch[1].split('/')) {
          const clean = bucket.trim();
          if (clean) geminiQuotas.push(clean);
        }
      }
    }
    if (ctxPct !== null || geminiQuotas.length || tokenSpeed) {
      return { ctxPct, geminiQuotas, tokenSpeed };
    }
  }
  return { ctxPct: null, geminiQuotas: [], tokenSpeed: null };
}

export function hasPromptBox(screen) {
  const nonEmpty = String(screen || '').split('\n').map(l => l.replace(ANSI_ESCAPE_RE, '').trim()).filter(Boolean);
  const tail = nonEmpty.slice(-10);
  for (let i = 1; i < tail.length - 1; i++) {
    if (/^[─-]{10,}$/.test(tail[i - 1]) && /^[>❯›](\s|$)/.test(tail[i]) && /^[─-]{10,}$/.test(tail[i + 1])) {
      return true;
    }
  }
  return false;
}

const PROMPT_BOX_RULE_RE = /^(?:[╭╰][─-]{10,}[╮╯]|[─-]{10,})$/;

export function getPromptBoxInfo(screen) {
  const lines = String(screen || '')
    .split('\n')
    .map(l => l.replace(ANSI_ESCAPE_RE, '').trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const searchStart = Math.max(0, lines.length - 30);
  const tail = lines.slice(searchStart);
  const bottom = tail.findLastIndex(line => PROMPT_BOX_RULE_RE.test(line));
  if (bottom < 1) return null;
  const top = tail.slice(0, bottom).findLastIndex(line => PROMPT_BOX_RULE_RE.test(line));
  if (top < 0 || bottom - top > 24) return null;
  const body = tail.slice(top + 1, bottom).filter(Boolean);
  const absTop = searchStart + top;
  const absBottom = searchStart + bottom;
  return {
    body,
    aboveLines: lines.slice(0, absTop),
    footerLines: lines.slice(absBottom + 1),
  };
}

export function hasUnsubmittedDraft(screen, client = 'agy', sentText = '') {
  if (!screen || isBusyScreen(screen)) return false;
  const box = getPromptBoxInfo(screen);
  if (!box || !box.body.length) return false;
  const { body } = box;
  if (client === 'pi') {
    if (body.length === 0) return false;
  } else if (client === 'codex') {
    if (body.length === 1 && (/^[>❯›]\s*$/.test(body[0]) || /^›\s+Ask Codex to do anything$/i.test(body[0]))) {
      return false;
    }
    if (!/^[>❯›](?:\s|$)/.test(body[0])) return false;
  } else {
    if (body.length === 1 && /^[>❯›]\s*(?:↵\s*send)?$/.test(body[0])) return false;
    if (!/^[>❯›](?:\s|$)/.test(body[0])) return false;
  }
  const normalizedBody = body.map((line, idx) => (idx === 0 ? line.replace(/^[>❯›]\s*/, '') : line)).join('\n').trim();
  if (!normalizedBody) return false;
  if (!sentText) return true;
  if (/\[Pasted\s+(?:Content|text)\b|\[pasted\s+#?\d+/i.test(normalizedBody)) return true;
  const firstLine = String(sentText).trim().split('\n').map(l => l.trim()).find(Boolean) || '';
  const anchor = firstLine.slice(0, Math.min(firstLine.length, 16));
  return anchor.length >= 2 && normalizedBody.includes(anchor);
}

export function hasCodexSessionChrome(screen) {
  const visible = visibleScreen(screen, 25).replace(ANSI_ESCAPE_RE, '');
  if (/^\s*permissions:\s+\S/im.test(visible)) return true;
  if (/←\s*for agents\b/i.test(visible)) return true;
  const tail = visible.split('\n').map(l => l.trim()).filter(Boolean).slice(-6);
  return tail.some(line =>
    /·/.test(line) &&
    !/^\s*\?\s*for shortcuts\s*$/i.test(line) &&
    (/\b(?:gpt|o[134]|codex|claude|gemini|astra|sol|default|low|medium|high|xhigh)\b/i.test(line) ||
      /\b\d+%\s*(?:left|context)\b/i.test(line) ||
      /·\s*(?:\/|~|[A-Za-z]:\\)/.test(line)),
  );
}

export function hasPiPromptBox(screen) {
  const raw = String(screen || '').split('\n');
  while (raw.length && !raw[raw.length - 1].trim()) raw.pop();
  const tail = raw.slice(-14).map(l => l.trim());
  let lastRule = -1;
  for (let i = 0; i < tail.length; i++) {
    if (/^[─-]{10,}$/.test(tail[i])) {
      if (lastRule >= 0 && i - lastRule >= 1 && i - lastRule <= 6) return true;
      lastRule = i;
    }
  }
  const status = statusLine(screen);
  return /\d+(?:\.\d+)?%\/\d+k\b/.test(status) || /\([a-z0-9_-]+\)\s+\S+/.test(status);
}

const SPINNER_DINGBAT_CLASS = '✶✷✸✹✺✻✼✽✳✴✵✢✣✤✥✦✧✱✲❂❃❄❅❆❇❈❉❊❋◐◓◑◒⏳⌛⟳↻';
const BRAILLE_SPINNER_RE = /^\s*[⠁-⣿]\s+\S/m;
const DINGBAT_SPINNER_ELLIPSIS_RE = new RegExp(
  `^\\s*[${SPINNER_DINGBAT_CLASS}]\\s+\\S[^\\n]{0,48}(?:…|\\.{3})(?:\\s*\\([^)]*\\))?\\s*$`,
  'm',
);
const MIDDLE_DOT_SPINNER_ELLIPSIS_RE = /^\s*·\s+[A-Za-z\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff_-]{1,20}(?:…|\.{3})(?:\s*\([^)]*\))?\s*$/m;
const SPINNER_TIMER_RE = new RegExp(
  `^\\s*[${SPINNER_DINGBAT_CLASS}·]\\s+\\S[^\\n]{0,48}\\(\\s*(?:\\d+\\s*[hms]\\s*)+(?:\\s*[·•|]\\s*[^)]*)?\\)\\s*$`,
  'm',
);
const LIVE_TIMER_STATUS_RE = /\(\s*(?:\d+\s*[hms]\s*)+[·•|]\s*(?:waiting for model|streaming|thinking|working|running|calling|tokens|↓|↑)[^)]*\)/i;
const STANDALONE_BUSY_LINE_RE = new RegExp(
  `^\\s*(?:[⠁-⣿${SPINNER_DINGBAT_CLASS}●•·⎿]\\s*)?(?:Generating|Thinking|Working|Streaming|Compacting|Auto-compacting|Waiting for model|Running\\s+(?:REPL|tool|command|bash|shell)|Calling\\s+(?:MCP\\s+)?tool)(?:\\s*…|\\s*\\.{3}|\\s*\\([^)]*\\))?\\s*$`,
  'im',
);

export function isBusyScreen(screen) {
  const tail = visibleScreen(screen, 12).replace(ANSI_ESCAPE_RE, '');
  return (
    tail.includes('esc to cancel') ||
    tail.includes('esc to interrupt') ||
    tail.includes('ctrl+c to cancel') ||
    tail.includes('ctrl+c to interrupt') ||
    tail.includes('Queued follow-up inputs') ||
    tail.includes('edit last queued message') ||
    BRAILLE_SPINNER_RE.test(tail) ||
    DINGBAT_SPINNER_ELLIPSIS_RE.test(tail) ||
    MIDDLE_DOT_SPINNER_ELLIPSIS_RE.test(tail) ||
    SPINNER_TIMER_RE.test(tail) ||
    LIVE_TIMER_STATUS_RE.test(tail) ||
    STANDALONE_BUSY_LINE_RE.test(tail)
  );
}

export function isIdleScreen(screen, client = 'agy') {
  const status = statusLine(screen);
  if (!status || isBusyScreen(screen) || isFeedbackPrompt(screen) || isUpdatePrompt(screen, client)) return false;
  if (client === 'agy') return status.includes('? for shortcuts') || hasPromptBox(screen);
  if (client === 'pi') return hasPiPromptBox(screen) || hasPromptBox(screen);
  if (client === 'codebuddy') return status.includes('? for shortcuts') || hasPromptBox(screen) || /[❯>]\s*$/.test(status);
  if (client === 'claude') return status.includes('? for shortcuts') || hasPromptBox(screen) || /[❯>]\s*$/.test(status);
  if (client === 'codex') return status.includes('? for shortcuts') || hasPromptBox(screen) || /[›❯>]\s*$/.test(status);
  return /[›❯>$]\s*$/.test(status) || status.includes('? for shortcuts') || hasPromptBox(screen);
}

const FEEDBACK_QUESTION_RE = /^(?:[│┃]\s*)?(?:How's the CLI experience so far\?|How is Claude doing this session\?)/i;
const FEEDBACK_OPTIONS_RE = /^(?:[│┃]\s*)?(?:\[1\]\s*Good\b.*\[2\]\s*Fine\b.*\[3\]\s*Bad\b.*\[0\]\s*Skip\b|1:\s*Bad\b.*2:\s*Fine\b.*3:\s*Good\b.*0:\s*Dismiss\b)/i;
const FEEDBACK_TRAILING_UI_RE = /^(?:[╭╰─━═-]{4,}[╮╯]?|[>❯]\s*|\? for shortcuts\b|.*(?:[│|]\s*(?:Ctx:|G:)|\? for shortcuts\b|\besc to (?:dismiss|skip|close)\b).*)$/i;

export function isFeedbackPrompt(screen) {
  if (!screen || isBusyScreen(screen)) return false;
  const lines = visibleScreen(screen, 14)
    .replace(ANSI_ESCAPE_RE, '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (!lines.length) return false;

  const tailStart = Math.max(0, lines.length - 8);
  let optIdx = -1;
  for (let i = lines.length - 1; i >= tailStart; i--) {
    if (FEEDBACK_OPTIONS_RE.test(lines[i])) {
      optIdx = i;
      break;
    }
  }
  if (optIdx === -1) return false;

  const hasQuestion =
    (optIdx >= 1 && FEEDBACK_QUESTION_RE.test(lines[optIdx - 1])) ||
    (optIdx >= 2 && FEEDBACK_QUESTION_RE.test(lines[optIdx - 2]));
  if (!hasQuestion) return false;

  for (let i = optIdx + 1; i < lines.length; i++) {
    if (!FEEDBACK_TRAILING_UI_RE.test(lines[i])) return false;
  }
  return true;
}

export function resolveFeedbackPromptKeys(screen, attempt = 0) {
  if (!isFeedbackPrompt(screen)) return null;
  // First attempt presses '0' ([0] Skip / 0: Dismiss); if still present on retry, try Escape.
  return attempt % 2 === 1 ? ['Escape'] : ['0'];
}

export async function dismissFeedbackPrompt(tmux, target, screen, state = {}, options = {}) {
  if (!isFeedbackPrompt(screen)) {
    state.attempts = 0;
    state.lastSentAt = 0;
    return false;
  }
  const now = options.now ? options.now() : Date.now();
  const retryMs = options.retryMs ?? 1500;
  const maxAttempts = options.maxAttempts ?? 4;
  if ((state.attempts || 0) >= maxAttempts) return false;
  if (state.lastSentAt && now - state.lastSentAt < retryMs) return false;
  const keys = resolveFeedbackPromptKeys(screen, state.attempts || 0);
  if (!keys?.length) return false;
  state.lastSentAt = now;
  state.attempts = (state.attempts || 0) + 1;
  for (const key of keys) {
    await tmux.sendKey(target, key).catch(() => {});
  }
  return true;
}

const AGY_AGENT_VIEW_FOOTER_RE = /\?\s*all keys\s*·\s*alt\+(\[\s*list|\]\s*chat)/i;

export function isAgyAgentView(screen) {
  if (!screen) return false;
  const lines = visibleScreen(screen, 25)
    .replace(ANSI_ESCAPE_RE, '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (!lines.length) return false;
  if (lines.slice(-4).some(line => AGY_AGENT_VIEW_FOOTER_RE.test(line))) return true;
  const visible = lines.join('\n');
  return /◆\s*Agent View\b/.test(visible) && /\balt\+\[\s*list|\balt\+\]\s*chat/i.test(visible);
}

export function resolveAgyAgentViewKeys(screen) {
  if (!isAgyAgentView(screen)) return null;
  const lines = visibleScreen(screen, 8)
    .replace(ANSI_ESCAPE_RE, '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const footer = lines.slice(-4).find(line => AGY_AGENT_VIEW_FOOTER_RE.test(line)) || '';
  if (/alt\+\]\s*chat/i.test(footer)) {
    // Focus is on the left list (or list-only): first M-] focuses chat, second M-] closes the list.
    return ['M-]', 'M-]'];
  }
  // Focus is on the right chat pane (`alt+[ list`): single M-] closes the list and returns to chat-only.
  return ['M-]'];
}

export async function dismissAgyAgentView(tmux, target, screen, state = {}, options = {}) {
  if (!isAgyAgentView(screen) || isBusyScreen(screen)) {
    state.attempts = 0;
    state.lastSentAt = 0;
    return false;
  }
  const now = options.now ? options.now() : Date.now();
  const retryMs = options.retryMs ?? 1500;
  const maxAttempts = options.maxAttempts ?? 4;
  const keyDelayMs = options.keyDelayMs ?? 80;
  if ((state.attempts || 0) >= maxAttempts) return false;
  if (state.lastSentAt && now - state.lastSentAt < retryMs) return false;
  const keys = resolveAgyAgentViewKeys(screen);
  if (!keys?.length) return false;
  state.lastSentAt = now;
  state.attempts = (state.attempts || 0) + 1;
  for (let i = 0; i < keys.length; i++) {
    await tmux.sendKey(target, keys[i]).catch(() => {});
    if (i < keys.length - 1 && keyDelayMs > 0) await sleep(keyDelayMs);
  }
  return true;
}

const TRUST_YES_LINE_RE = /^(?:[❯>›]\s*)?(?:\d+\.\s*)?(?:Yes,\s*(?:I trust this folder|proceed|continue)|Trust and continue)\b/i;
const TRUST_NO_LINE_RE = /^(?:[❯>›]\s*)?(?:\d+\.\s*)?(?:No,\s*(?:exit|quit)|Back to Agent Command Center)\b/i;
const TRUST_CURSOR_RE = /^[❯>›]\s*/;

export function isTrustPrompt(screen) {
  const visible = visibleScreen(screen, 40).replace(ANSI_ESCAPE_RE, '');
  if (/Do you trust (?:the files in this folder|the contents of this (?:project|directory))\?/i.test(visible)) {
    return true;
  }
  if (/Quick safety check:|Is this a project you created or one you trust\?/i.test(visible)) {
    return true;
  }
  if (/Trust this folder\?/i.test(visible) &&
    /(?:Trust and continue|Folder access|Your trust decision will be saved|Back to Agent Command Center|enter continue)/i.test(visible)) {
    return true;
  }
  if (/\bTrust and continue\b/i.test(visible) &&
    /(?:Folder access|Back to Agent Command Center|enter continue)/i.test(visible)) {
    return true;
  }
  return /Yes,\s*I trust this folder/i.test(visible) &&
    /(?:No,\s*exit|Enter to confirm|Trusting this folder|Security guide)/i.test(visible);
}

export function resolveTrustPromptKeys(screen) {
  if (!isTrustPrompt(screen)) return null;
  const lines = visibleScreen(screen, 40)
    .replace(ANSI_ESCAPE_RE, '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);

  let yesIdx = -1;
  let noIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (TRUST_YES_LINE_RE.test(lines[i])) yesIdx = i;
    else if (TRUST_NO_LINE_RE.test(lines[i])) noIdx = i;
  }

  if (yesIdx >= 0 && TRUST_CURSOR_RE.test(lines[yesIdx])) {
    return ['Enter'];
  }
  if (noIdx >= 0 && TRUST_CURSOR_RE.test(lines[noIdx])) {
    if (yesIdx > noIdx) return ['Down', 'Enter'];
    if (yesIdx >= 0 && yesIdx < noIdx) return ['Up', 'Enter'];
    return null;
  }
  if (yesIdx === -1 && noIdx === -1 && /Do you trust (?:the files in this folder|the contents of this (?:project|directory))\?/i.test(lines.join('\n'))) {
    return ['Enter'];
  }
  return null;
}

const CODEX_UPDATE_HEADER_RE = /Update available(?:\s*[·•:\-]\s*v?([0-9][0-9A-Za-z._-]*)\s*(?:→|->|to)\s*v?([0-9][0-9A-Za-z._-]*))?/i;

function detectCodexUpdatePrompt(screen) {
  if (!screen || isBusyScreen(screen) || isTrustPrompt(screen) || hasPromptBox(screen)) return null;
  const visible = visibleScreen(screen, 40).replace(ANSI_ESCAPE_RE, '');
  const header = CODEX_UPDATE_HEADER_RE.exec(visible);
  if (!header) return null;
  const hasUpdateOption = /\b1\.\s*Update now\b/i.test(visible);
  const hasSkipOption = /\bSkip until next version\b/i.test(visible) ||
    (/\b\d+\.\s*Skip\b/i.test(visible) && /\besc\s+skip\b/i.test(visible));
  if (!hasUpdateOption || !hasSkipOption) return null;
  const currentVersion = header[1] || null;
  const latestVersion = header[2] || null;
  const summary = currentVersion && latestVersion
    ? `Update available · ${currentVersion} → ${latestVersion}`
    : 'Update available';
  return {
    client: 'codex',
    currentVersion,
    latestVersion,
    dismissKeys: ['Escape'],
    summary,
  };
}

// Per-CLI interactive update prompt detectors (add new entries here to extend support).
const UPDATE_PROMPT_DETECTORS = {
  codex: detectCodexUpdatePrompt,
};

export function detectUpdatePrompt(screen, client = 'codex') {
  if (!screen) return null;
  const detector = UPDATE_PROMPT_DETECTORS[client];
  if (!detector) return null;
  return detector(screen);
}

export function isUpdatePrompt(screen, client = 'codex') {
  return Boolean(detectUpdatePrompt(screen, client));
}

export function resolveUpdatePromptKeys(screen, client = 'codex') {
  const info = detectUpdatePrompt(screen, client);
  return info?.dismissKeys?.length ? [...info.dismissKeys] : null;
}

export function isReadyScreen(screen, client = 'agy') {
  if (!screen || isTrustPrompt(screen) || isFeedbackPrompt(screen) || isUpdatePrompt(screen, client) || !isIdleScreen(screen, client)) return false;
  const visible = visibleScreen(screen, 25).replace(ANSI_ESCAPE_RE, '');
  if (client === 'agy') {
    if (hasPromptBox(screen)) return true;
    const right = statusLine(screen).replace('? for shortcuts', '').trim();
    return /Antigravity/.test(visible) && (right.length > 0 || /Gemini|Claude|GPT/i.test(visible));
  }
  if (client === 'codex') {
    if (visible.includes('Select login method:')) return false;
    // Codex v0.179+ briefly paints a pre-init skeleton prompt box + bare "? for shortcuts"
    // before checking folder trust and finishing thread/start. Require session chrome
    // (permissions / model footer / "← for agents") so we never dispatch before init settles.
    return hasPromptBox(screen) && hasCodexSessionChrome(screen);
  }
  return !visible.includes('Select login method:');
}

const TMUX_SET_BUFFER_MAX_BYTES = 4096;

function splitUtf8Chunks(text, maxBytes = TMUX_SET_BUFFER_MAX_BYTES) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const chunks = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes > 0 && bytes + cpBytes > maxBytes) {
      chunks.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += cpBytes;
    i += step;
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

export function createTmux(options = {}) {
  const tmuxExec = options.tmuxExec || (args => execFileAsync('tmux', args, { maxBuffer: 16 * 1024 * 1024 }));

  async function run(...args) {
    try {
      return await tmuxExec(args);
    } catch (err) {
      throw new Error(`tmux ${args[0]} 失败：${err.stderr?.trim() || err.message}`);
    }
  }

  async function hasSession(sessionName) {
    try {
      await run('has-session', '-t', sessionName);
      return true;
    } catch {
      return false;
    }
  }

  async function ensureSession(sessionName, cwd) {
    if (await hasSession(sessionName)) return sessionName;
    await run('new-session', '-d', '-s', sessionName, '-n', '_space', '-c', cwd);
    await run('set-option', '-t', sessionName, 'mouse', 'on').catch(() => {});
    return sessionName;
  }

  async function listWindows(sessionName) {
    if (!(await hasSession(sessionName))) return [];
    const { stdout } = await run(
      'list-windows', '-t', sessionName,
      '-F', '#{window_id}\t#{window_name}\t#{pane_id}\t#{pane_dead}\t#{pane_current_command}\t#{pane_pid}',
    );
    return (stdout || '').trim().split('\n').filter(Boolean).map(line => {
      const [windowId, name, paneId, dead, command, pid] = line.split('\t');
      return { windowId, name, paneId, dead: dead === '1', command, pid: Number(pid) || null };
    });
  }

  async function findWindow(sessionName, windowName) {
    const wins = await listWindows(sessionName);
    return wins.find(w => w.name === windowName) || null;
  }

  async function paneDead(target) {
    if (!target) return true;
    try {
      const { stdout } = await run('list-panes', '-t', target, '-F', '#{pane_dead}');
      const lines = (stdout || '').trim().split('\n').map(l => l.trim()).filter(Boolean);
      return !lines.includes('0');
    } catch {
      return true;
    }
  }

  async function createWindow(sessionName, windowName, cwd, commandArgs = [], env = {}) {
    await ensureSession(sessionName, cwd);
    const existing = await findWindow(sessionName, windowName);
    const envPairs = Object.entries(env)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k}=${String(v)}`);
    const args = [
      'new-window', '-d', '-P', '-F', '#{window_id}\t#{pane_id}',
      '-t', `${sessionName}:`, '-n', windowName, '-c', cwd,
    ];
    if (commandArgs.length) {
      args.push('env', ...envPairs, ...commandArgs);
    }
    const { stdout } = await run(...args);
    const [windowId, paneId] = (stdout || '').trim().split('\t');
    // Kill the replaced window after creating the new one so the tmux session stays alive
    if (existing && existing.windowId !== windowId) {
      await killWindow(existing.windowId).catch(() => {});
    }
    // Clean up initial placeholder window `_space` once a real window exists
    const placeholder = await findWindow(sessionName, '_space').catch(() => null);
    if (placeholder && placeholder.windowId !== windowId) {
      await killWindow(placeholder.windowId).catch(() => {});
    }
    return {
      windowId: windowId || null,
      paneId: paneId || null,
      target: windowId || `${sessionName}:${windowName}`,
      name: windowName,
    };
  }

  async function killWindow(target) {
    if (!target) return;
    await run('kill-window', '-t', target).catch(() => {});
  }

  async function selectWindow(target) {
    if (!target) return;
    await run('select-window', '-t', target);
  }

  async function killSession(sessionName) {
    if (!(await hasSession(sessionName))) return;
    await run('kill-session', '-t', sessionName).catch(() => {});
  }

  async function capturePane(target, historyLines = 300) {
    if (!target) return '';
    try {
      const { stdout } = await run('capture-pane', '-p', '-S', `-${historyLines}`, '-t', target);
      return stdout || '';
    } catch {
      return '';
    }
  }

  async function sendKey(target, key) {
    await run('send-keys', '-t', target, key);
  }

  async function sendText(target, text, { submit = true, bracketedPaste = false, submitDelayMs, jitterMs = 0 } = {}) {
    const normalized = String(text ?? '').replace(/\r\n/g, '\n');
    if (bracketedPaste && normalized) {
      const bufName = `ls-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const chunks = splitUtf8Chunks(normalized);
      try {
        for (let i = 0; i < chunks.length; i++) {
          if (i === 0) await run('set-buffer', '-b', bufName, '--', chunks[i]);
          else await run('set-buffer', '-a', '-b', bufName, '--', chunks[i]);
        }
        await run('paste-buffer', '-p', '-d', '-b', bufName, '-t', target);
      } catch (err) {
        await run('delete-buffer', '-b', bufName).catch(() => {});
        throw err;
      }
    } else {
      const lines = normalized.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Chunk long lines so tmux send-keys never hits argv/pty buffer limits
        for (let off = 0; off < line.length; off += 400) {
          const chunk = line.slice(off, off + 400);
          if (chunk) await run('send-keys', '-t', target, '-l', '--', chunk);
        }
        if (i < lines.length - 1) {
          await run('send-keys', '-t', target, 'C-j');
        }
      }
    }
    if (submit) {
      const baseDelay = submitDelayMs ?? (bracketedPaste ? 200 : 40);
      const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
      await sleep(baseDelay + jitter);
      await run('send-keys', '-t', target, 'Enter');
    }
  }

  async function waitUntilReady(target, client = 'agy', options = {}) {
    const timeoutMs = options.timeoutMs ?? 60000;
    const pollMs = options.pollMs ?? 400;
    const fallbackReadyMs = options.fallbackReadyMs ?? 12000;
    const trustRetryMs = options.trustRetryMs ?? 3000;
    const maxTrustAttempts = options.maxTrustAttempts ?? 3;
    const trustKeyDelayMs = options.trustKeyDelayMs ?? Math.min(80, pollMs);
    const feedbackRetryMs = options.feedbackRetryMs ?? 1500;
    const maxFeedbackAttempts = options.maxFeedbackAttempts ?? 4;
    const updatePromptRetryMs = options.updatePromptRetryMs ?? 1500;
    const maxUpdatePromptAttempts = options.maxUpdatePromptAttempts ?? 4;
    const onUpdatePrompt = typeof options.onUpdatePrompt === 'function' ? options.onUpdatePrompt : null;
    const deadline = Date.now() + timeoutMs;
    let lastTrustSentAt = 0;
    let trustAttempts = 0;
    const feedbackState = { attempts: 0, lastSentAt: 0 };
    const agentViewState = { attempts: 0, lastSentAt: 0 };
    const updatePromptState = { attempts: 0, lastSentAt: 0 };
    let fallbackIdleSince = 0;
    while (Date.now() < deadline) {
      const screen = await capturePane(target, 120);
      if (screen) {
        const visible = visibleScreen(screen, 25).replace(ANSI_ESCAPE_RE, '');
        const updatePrompt = detectUpdatePrompt(screen, client);
        if (updatePrompt) {
          fallbackIdleSince = 0;
          if (onUpdatePrompt) {
            const action = await onUpdatePrompt(updatePrompt, { screen, target, client });
            if (action === 'abort') {
              const err = new Error(`${client} 检测到更新提示：${updatePrompt.summary}`);
              err.code = 'CLI_UPDATE_PROMPT';
              err.updatePrompt = updatePrompt;
              throw err;
            }
            if (action === 'wait') {
              await sleep(pollMs);
              continue;
            }
          }
          const now = Date.now();
          if (updatePromptState.attempts < maxUpdatePromptAttempts && (!updatePromptState.lastSentAt || now - updatePromptState.lastSentAt >= updatePromptRetryMs)) {
            const keys = updatePrompt.dismissKeys || ['Escape'];
            updatePromptState.lastSentAt = now;
            updatePromptState.attempts += 1;
            for (let i = 0; i < keys.length; i++) {
              await sendKey(target, keys[i]).catch(() => {});
              if (i < keys.length - 1 && trustKeyDelayMs > 0) await sleep(trustKeyDelayMs);
            }
          }
          await sleep(pollMs);
          continue;
        }
        if (updatePromptState.attempts) {
          updatePromptState.attempts = 0;
          updatePromptState.lastSentAt = 0;
        }
        if (isTrustPrompt(screen) && !isIdleScreen(screen, client)) {
          fallbackIdleSince = 0;
          const now = Date.now();
          if (trustAttempts < maxTrustAttempts && (!lastTrustSentAt || now - lastTrustSentAt >= trustRetryMs)) {
            const keys = resolveTrustPromptKeys(screen);
            if (keys?.length) {
              lastTrustSentAt = now;
              trustAttempts += 1;
              for (let i = 0; i < keys.length; i++) {
                await sendKey(target, keys[i]).catch(() => {});
                if (i < keys.length - 1 && trustKeyDelayMs > 0) await sleep(trustKeyDelayMs);
              }
            }
          }
          await sleep(pollMs);
          continue;
        }
        if (isFeedbackPrompt(screen)) {
          fallbackIdleSince = 0;
          await dismissFeedbackPrompt({ sendKey }, target, screen, feedbackState, {
            retryMs: feedbackRetryMs,
            maxAttempts: maxFeedbackAttempts,
          });
          await sleep(pollMs);
          continue;
        }
        if (feedbackState.attempts) {
          feedbackState.attempts = 0;
          feedbackState.lastSentAt = 0;
        }
        if (client === 'agy' && isAgyAgentView(screen)) {
          fallbackIdleSince = 0;
          await dismissAgyAgentView({ sendKey }, target, screen, agentViewState, {
            retryMs: feedbackRetryMs,
            maxAttempts: maxFeedbackAttempts,
          });
          await sleep(pollMs);
          continue;
        }
        if (agentViewState.attempts) {
          agentViewState.attempts = 0;
          agentViewState.lastSentAt = 0;
        }
        if (isReadyScreen(screen, client)) return { ready: true, screen };
        const canFallbackIdle =
          (client === 'agy' && isIdleScreen(screen, client) && /Antigravity/.test(visible)) ||
          (client === 'codex' && isIdleScreen(screen, client) && !isTrustPrompt(screen) && !visible.includes('Select login method:'));
        if (canFallbackIdle) {
          if (!fallbackIdleSince) fallbackIdleSince = Date.now();
          else if (Date.now() - fallbackIdleSince >= fallbackReadyMs) return { ready: true, screen };
        } else {
          fallbackIdleSince = 0;
        }
      }
      if (await paneDead(target)) throw new Error(`${client} tmux 窗口已意外退出`);
      await sleep(pollMs);
    }
    throw new Error(`${client} tmux 窗口在 ${Math.round(timeoutMs / 1000)} 秒内未进入就绪状态`);
  }

  return {
    run,
    hasSession,
    ensureSession,
    listWindows,
    findWindow,
    paneDead,
    createWindow,
    killWindow,
    selectWindow,
    killSession,
    capturePane,
    sendKey,
    sendText,
    waitUntilReady,
  };
}
