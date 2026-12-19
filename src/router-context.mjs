import { isBusyScreen, isFeedbackPrompt, isTrustPrompt, parseAgyStatusBar } from './tmux.mjs';

export const DEFAULT_AUTO_COMPACT = Object.freeze({
  autoCompactEnabled: true,
  autoCompactTokens: 120_000,
  autoCompactCooldownMs: 600_000,
  autoCompactTimeoutMs: 120_000,
});

const COMMAND_CLIENTS = new Set(['agy', 'claude', 'codex', 'pi']);
const number = n => Number.isSafeInteger(n) && n >= 0;

export function autoCompactPolicy(config = {}, client) {
  const value = key => number(config[key]) && config[key] > 0 ? config[key] : DEFAULT_AUTO_COMPACT[key];
  return {
    enabled: config.autoCompactEnabled !== false,
    supported: COMMAND_CLIENTS.has(client),
    thresholdTokens: value('autoCompactTokens'),
    cooldownMs: value('autoCompactCooldownMs'),
    timeoutMs: value('autoCompactTimeoutMs'),
  };
}

// These are per-request fields, not cumulative totals. An output-only record
// (e.g. a partial stream) is not evidence of the model's input context.
export function contextTokensFromUsage(usage, client) {
  const cache = client === 'claude'
    ? ['cache_read_input_tokens', 'cache_creation_input_tokens']
    : ['cache_read_tokens', 'cache_creation_tokens'];
  if (!usage || !['input_tokens', ...cache].some(k => number(usage[k]))) return null;
  return ['input_tokens', ...cache, 'output_tokens'].reduce((sum, k) => sum + (number(usage[k]) ? usage[k] : 0), 0);
}

const terminalLines = screen => String(screen || '').replace(/\x1b\[[0-9;]*m/g, '').split('\n').map(line => line.trim());

export function contextFromScreen(screen, client, config = {}) {
  const lines = terminalLines(screen).filter(Boolean);
  if (client === 'pi') {
    // Pi's footer also contains lifetime totals (↑ ↓ R W); only use %/window.
    const m = lines.slice(-3).reverse().map(line => line.match(/(?:^|\s)(\d+(?:\.\d+)?)%\/(\d+(?:\.\d+)?)([km])?(?=\s|$)/i)).find(Boolean);
    if (!m) return null;
    const capacity = Number(m[2]) * ({ k: 1_000, m: 1_000_000 }[m[3]?.toLowerCase()] || 1);
    const pct = Number(m[1]);
    if (!Number.isSafeInteger(capacity) || capacity < 1 || pct > 100) return null;
    return { tokens: Math.round(pct * capacity / 100), source: 'pi-footer', estimated: true, pct, capacity };
  }
  if (client === 'agy' || client === 'claude' || client === 'codebuddy') {
    // Require an actual status bar, not an arbitrary match in the transcript.
    const status = lines.slice(-5).reverse().find(line => /[│|]\s*Ctx:\s*[\d.]+%\s*(?:[│|]|$)/i.test(line));
    if (!status) return null;
    const { ctxPct: pct } = parseAgyStatusBar(status);
    if (pct === null || pct > 100) return null;
    const modelKey = status.split(/[│|]/)[0].trim();
    // Observed Gemini 4 TUI: 15% with ~152k context. Never guess the window
    // for another model; use real usage or a configured capacity instead.
    const configured = config.contextWindowTokens;
    const capacity = number(configured) && configured > 0 ? configured
      : client === 'agy' && /^Gemini 4 (?:Neon|Carbon|Hydrogen)\b/i.test(modelKey) ? 1_000_000 : null;
    return { tokens: capacity === null ? null : Math.round(pct * capacity / 100), source: `${client}-status-bar`, estimated: true, pct, capacity, modelKey };
  }
  return null;
}

export function compactPromptIdle(screen, client) {
  if (!screen || isTrustPrompt(screen) || isFeedbackPrompt(screen) || isBusyScreen(screen)) return false;
  const tail = terminalLines(screen).slice(-18);
  if (tail.some(line => /(?:^(?:[⠁-⣿]\s*)?(?:Compacting\b|Auto-compacting\b|Calling MCP tool\b)|\besc to (?:cancel|interrupt)\b)/i.test(line))) return false;
  const rule = /^(?:[╭╰][─-]{10,}[╮╯]|[─-]{10,})$/;
  // The last editor, not any historical prompt. A partial draft must not be
  // appended to (or accidentally submitted together with) a maintenance command.
  const bottom = tail.findLastIndex(line => rule.test(line));
  if (bottom < 1) return false;
  const top = tail.slice(0, bottom).findLastIndex(line => rule.test(line));
  if (top < 0 || bottom - top > 7) return false;
  const body = tail.slice(top + 1, bottom).filter(Boolean);
  if (client === 'pi') return body.length === 0;
  if (client === 'codex') return body.length === 1 && (/^[>❯›]$/.test(body[0]) || /^›\s+Ask Codex to do anything$/i.test(body[0]));
  return body.length === 1 && /^[>❯]$/.test(body[0]);
}

// Use only fixed CLI notices; never store arbitrary screen text in runtime state.
export function compactNotices(screen) {
  const notices = { success: 0, failure: 0 };
  const lines = terminalLines(screen);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].replace(/^[✦✻●•✓✔!✗×]\s*/, '');
    if (/^(?:─+\s*)?Conversation compacted(?:\s*─+)?$/i.test(text)) {
      notices.success++;
      // agy 1.5.21 keeps the pre-compact Ctx% until the next model call.
      // The native completion summary is newer than that footer.
      const m = lines[i + 1]?.match(/^\d+ steps summarized\s*·\s*context [\d.,]+[km]?\s*→\s*~?([\d.,]+)([km]?)(?=\s|$)/i);
      const after = m && Math.round(Number(m[1].replaceAll(',', '')) * ({ k: 1_000, m: 1_000_000 }[m[2].toLowerCase()] || 1));
      if (number(after)) notices.reading = { tokens: after, estimated: true, source: 'agy-compact-summary' };
    } else if (/^(?:Compacted from [\d,.]+[km]? tokens\b|Compacted\s*\(ctrl\+o\b)/i.test(text)) notices.success++;
    if (/^(?:(?:Compaction failed|Compaction cancelled|Error compacting|Nothing to compact|Conversation is too short to compact)\b|Unknown command:?\s+\/?compact\b)/i.test(text)) notices.failure++;
  }
  if (notices.reading) {
    // Agy echoes each new prompt with `> `. Only use the summary for recovery
    // if the most recent submitted command is still /compact.
    notices.latestCommandIsCompact = /^>\s+\/compact$/.test(lines.findLast(line => /^>\s+\S/.test(line)) || '');
  }
  return notices;
}

export function createRouterContext({ getConfig, log, now = Date.now }) {
  let state = {};
  const policy = client => autoCompactPolicy(getConfig(), client);

  function observeUsage(tokens, client) {
    if (!number(tokens) || state.active) return;
    const next = { tokens, estimated: false, source: `${client}-transcript`, measuredAt: now() };
    update(next, client);
  }

  function update(reading, client) {
    const previous = state.context;
    if ((!previous && !reading) || (previous && reading && previous.source === reading.source &&
        previous.tokens === reading.tokens && previous.pct === reading.pct && previous.modelKey === reading.modelKey)) return;
    state.context = reading;
    if (reading?.tokens != null) {
      const { thresholdTokens } = policy(client);
      if (!previous || previous.source !== reading.source || (previous.tokens >= thresholdTokens) !== (reading.tokens >= thresholdTokens)) {
        log(`Router 上下文 ${reading.estimated ? '约 ' : ''}${reading.tokens}/${thresholdTokens} tokens（${reading.source}${reading.estimated ? '，估算' : ''}）`);
      }
      // Rearm a completed high-water episode only after seeing a lower context.
      if (reading.tokens < thresholdTokens) state.latch = null;
    }
  }

  function observeScreen(bar, client) {
    state.bar = bar;
    if (state.active) return;
    if (state.staleBar) {
      if (!bar || (bar.pct === state.staleBar.pct && bar.modelKey === state.staleBar.modelKey)) return;
      state.staleBar = null;
    }
    if (state.context?.estimated === false) {
      // Attach the current bar to the latest transcript measurement. If a later
      // idle screen shows a model change or a meaningful drop (manual/native
      // compaction), do not keep triggering from the pre-compaction transcript.
      const anchor = state.anchor;
      if (bar && anchor && (anchor.modelKey !== bar.modelKey || bar.pct < anchor.pct)) {
        update(bar.tokens == null ? null : { ...bar, measuredAt: now() }, client);
      } else {
        state.anchor = bar || anchor;
      }
    } else {
      update(bar?.tokens == null ? null : { ...bar, measuredAt: now() }, client);
    }
  }

  return {
    snapshot: () => state,
    restore: saved => { state = saved || {}; },
    get active() { return state.active; },
    observeUsage(tokens, client) {
      observeUsage(tokens, client);
      if (!state.active && number(tokens)) {
        state.anchor = null;
        state.staleBar = null;
      }
    },
    observeScreen,
    recoverTimedOutSummary(bar, notices, client) {
      if (state.last?.result !== 'timeout' || state.last.completedAfterTimeout || state.context?.estimated === false ||
          !notices.latestCommandIsCompact || !notices.reading || notices.reading.tokens >= state.last.beforeTokens ||
          (bar && state.last.afterTokens !== null && bar.tokens !== state.last.afterTokens)) return false;
      state.last = { ...state.last, completedAfterTimeout: true, afterTokens: notices.reading.tokens };
      state.staleBar = bar;
      update({ ...notices.reading, measuredAt: now() }, client);
      log(`Router ${state.last.trigger === 'manual' ? '手动' : '自动'}压缩后补确认成功：约 ${notices.reading.tokens} tokens（${notices.reading.source}，估算）`);
      return true;
    },
    compacted() {
      if (state.active) state.active.hookDone = true;
      else { state.context = null; state.anchor = null; state.staleBar = state.bar; }
    },
    sendFailed() {
      if (state.active) state.active.sendFailed = true;
    },
    status(client) {
      return {
        context: state.context || null,
        autoCompact: { ...policy(client), inProgress: Boolean(state.active), last: state.last || null, nextEligibleAt: state.nextEligibleAt || null },
      };
    },
    shouldStart(client) {
      const cfg = policy(client);
      const tokens = state.context?.tokens;
      if (!cfg.enabled || !cfg.supported || state.active || tokens == null || tokens < cfg.thresholdTokens || now() < (state.nextEligibleAt || 0)) return false;
      if (!state.latch) return true;
      // Success that stays high must not self-trigger. After a failure, a retry
      // needs new context growth in addition to the exponential backoff.
      return state.latch.retry && tokens >= state.latch.tokens + Math.max(2_000, Math.ceil(cfg.thresholdTokens * 0.05));
    },
    begin(client, screen, manualRequest) {
      const { thresholdTokens, timeoutMs } = policy(client);
      const { tokens = null, source, estimated } = state.context || {};
      const trigger = manualRequest ? 'manual' : 'auto';
      state.active = { startedAt: now(), deadline: now() + timeoutMs, tokens, estimated, source, bar: state.bar, notices: compactNotices(screen),
        ...(manualRequest ? { manual: true, replyTarget: manualRequest.replyTarget } : {}) };
      state.last = { at: state.active.startedAt, result: 'running', beforeTokens: tokens, source, trigger };
      const reading = tokens == null ? '上下文待采样' : `${estimated ? '约 ' : ''}${tokens}/${thresholdTokens} tokens（${source}）`;
      log(`Router ${manualRequest ? '手动' : '自动'}压缩开始：${reading}`);
    },
    timeout() {
      if (!state.active || state.last.result === 'timeout' || now() < state.active.deadline) return false;
      state.last = { ...state.last, result: 'timeout', finishedAt: now() };
      log(`Router ${state.last.trigger === 'manual' ? '手动' : '自动'}压缩超时；不发送取消键，等待输入框空闲后恢复投递`);
      return true;
    },
    finish(result, client, bar = null, summary = null) {
      const attempt = state.active;
      if (!attempt) return;
      const timedOut = state.last.result === 'timeout';
      state.active = null;
      state.anchor = null;
      const failed = timedOut || result !== 'succeeded';
      state.failures = failed ? Math.min(6, (state.failures || 0) + 1) : 0;
      state.nextEligibleAt = now() + policy(client).cooldownMs * 2 ** Math.max(0, state.failures - 1);
      state.latch = attempt.tokens == null ? null : { tokens: attempt.tokens, retry: failed };
      state.last = { ...state.last, result: timedOut ? 'timeout' : result, finishedAt: state.last.finishedAt || now(),
        afterTokens: summary?.tokens ?? bar?.tokens ?? null, ...(timedOut && result === 'succeeded' ? { completedAfterTimeout: true } : {}) };
      if (result === 'succeeded' || (timedOut && !bar)) state.context = null;
      if (summary) {
        state.staleBar = bar;
        update({ ...summary, measuredAt: now() }, client);
      } else if (bar?.tokens != null) {
        // On failure, a rounded estimate cannot replace an unchanged true count.
        if (result === 'succeeded' || state.context?.estimated || !state.context) observeScreen(bar, client);
      }
      const reading = state.context;
      log(`Router ${state.last.trigger === 'manual' ? '手动' : '自动'}压缩结束：${state.last.result}${state.last.completedAfterTimeout ? '（超时后确认成功）' : ''}；当前上下文 ${reading ? `${reading.estimated ? '约 ' : ''}${reading.tokens} tokens（${reading.source}）` : '待下一次采样'}`);
    },
    reset() { state = {}; },
  };
}
