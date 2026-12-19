// Codex CLI lifecycle hook (SessionStart / UserPromptSubmit / Stop).
// Registered idempotently in ~/.codex/hooks.json; exits immediately for non-Light Space sessions.
// - LIGHTSPACE_ROLE=router : SessionStart injects Router context, UserPromptSubmit marks busy,
//                            Stop relays final reply (→ Weixin) + context usage.
// - LIGHTSPACE_ROLE=worker : SessionStart / UserPromptSubmit are no-ops (zero prompt injection);
//                            Stop relays final reply via worker_turn_done.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rpcCall as defaultRpcCall } from './client.mjs';
import { buildRouterSessionContext } from './router-hook.mjs';

const number = n => Number.isSafeInteger(n) && n >= 0;

function extractAssistantText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter(c => (c?.type === 'output_text' || c?.type === 'text') && typeof c.text === 'string')
    .map(c => c.text)
    .join('\n')
    .trim();
}

function normalizeTimestampMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
  }
  if (typeof ts === 'string' && ts) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

// Read the final assistant reply of the latest turn from a Codex rollout JSONL file.
export function readCodexFinalReply(transcriptPath) {
  if (!transcriptPath) return null;
  let lines;
  try { lines = readFileSync(transcriptPath, 'utf8').trimEnd().split('\n'); }
  catch { return null; }

  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    const payload = entry?.payload;
    if (entry?.type === 'response_item' && payload?.type === 'message' && payload?.role === 'user') {
      break;
    }
    if (entry?.type === 'event_msg' && payload?.type === 'task_complete') {
      const text = typeof payload.last_agent_message === 'string' ? payload.last_agent_message.trim() : '';
      if (text) {
        return {
          turnId: payload.turn_id || payload.root_turn_id || `codex-line-${i}`,
          replyAt: normalizeTimestampMs(payload.completed_at ?? entry.timestamp),
          lineIndex: i,
          text,
        };
      }
    }
    if (entry?.type === 'response_item' && payload?.type === 'message' && payload?.role === 'assistant') {
      const text = extractAssistantText(payload.content);
      if (text) {
        return {
          turnId: payload.id || `codex-line-${i}`,
          replyAt: normalizeTimestampMs(entry.timestamp),
          lineIndex: i,
          text,
        };
      }
    }
  }
  return null;
}

// Extract the latest per-request context token count from a Codex rollout JSONL string.
export function parseCodexContext(raw) {
  const lines = String(raw || '').trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    const payload = entry?.payload;
    if (entry?.type === 'event_msg' && payload?.type === 'token_count') {
      const last = payload.info?.last_token_usage;
      if (last) {
        if (number(last.total_tokens)) return last.total_tokens;
        if (number(last.input_tokens)) {
          return last.input_tokens + (number(last.output_tokens) ? last.output_tokens : 0);
        }
      }
    }
    if (entry?.type === 'token_usage_record') {
      const usage = payload?.usage;
      if (usage) {
        if (number(usage.total_tokens)) return usage.total_tokens;
        if (number(usage.input_tokens)) {
          return usage.input_tokens + (number(usage.output_tokens) ? usage.output_tokens : 0);
        }
      }
    }
  }
  return null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function readReplyWithRetry(transcriptPath, delays) {
  let reply = readCodexFinalReply(transcriptPath);
  for (const ms of delays) {
    if (reply?.text) break;
    await sleep(ms);
    reply = readCodexFinalReply(transcriptPath);
  }
  return reply;
}

/**
 * @returns {Promise<object|undefined>} JSON to print on stdout (only for Router SessionStart).
 */
export async function handleCodexHook(input, {
  env = process.env,
  rpcCall = defaultRpcCall,
  retryDelaysMs = [100, 250, 500, 1000],
} = {}) {
  const role = env.LIGHTSPACE_ROLE;
  if (role !== 'router' && role !== 'worker') return undefined;

  const socketPath = env.LIGHTSPACE_SOCKET;
  const event = input?.hook_event_name;

  if (role === 'worker') {
    if (event !== 'Stop' || !env.LIGHTSPACE_WORKER_SESSION) return undefined;
    const directText = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : '';
    const reply = directText
      ? {
        turnId: input.turn_id || readCodexFinalReply(input.transcript_path)?.turnId || `codex-${Date.now()}`,
        replyAt: Date.now(),
        text: directText,
      }
      : await readReplyWithRetry(input.transcript_path, retryDelaysMs);
    if (!reply?.text) return undefined;
    const { lineIndex: _lineIndex, ...rest } = reply;
    await rpcCall('worker_turn_done', {
      project: env.LIGHTSPACE_PROJECT,
      workerSession: env.LIGHTSPACE_WORKER_SESSION,
      source: 'codex-hook',
      ...rest,
    }, { socketPath, timeoutMs: 8000 }).catch(() => {});
    return undefined;
  }

  // Router role
  const opts = { socketPath, timeoutMs: 2000 };
  if (event === 'SessionStart') {
    const additionalContext = await buildRouterSessionContext({ rpcCall, socketPath });
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } };
  }
  if (event === 'UserPromptSubmit') {
    await rpcCall('router_busy', { busy: true }, opts).catch(() => {});
    return undefined;
  }
  if (event === 'Stop') {
    const directText = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : '';
    const reply = await readReplyWithRetry(input.transcript_path, directText ? [100] : retryDelaysMs);
    let contextTokens = null;
    try { contextTokens = parseCodexContext(readFileSync(input.transcript_path, 'utf8')); } catch {}
    const params = { contextTokens };
    const text = reply?.text || directText;
    if (text) {
      params.text = text;
      if (Number.isInteger(reply?.lineIndex)) {
        params.conversationId = input.session_id || input.transcript_path || 'codex';
        params.stepIndex = reply.lineIndex;
      }
    }
    await rpcCall('router_turn_done', params, { socketPath, timeoutMs: 14000 }).catch(() => {});
  }
  return undefined;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const role = process.env.LIGHTSPACE_ROLE;
  if (role === 'router' || role === 'worker') {
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
    try {
      const out = await handleCodexHook(JSON.parse(raw));
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    } catch {}
  }
}
