// Router-only Claude Code hooks; settings are scoped to the launched tmux pane (never global).
// - SessionStart     : inject Light Space Router guidelines + projects + 已拍板决定 (additionalContext)
// - UserPromptSubmit : mark Router busy
// - Stop             : relay the final reply (→ Weixin) + context usage
// - PostCompact      : notify compaction finished
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rpcCall as defaultRpcCall } from './client.mjs';
import { readClaudeFinalReply } from './claude-worker-hook.mjs';
import { contextTokensFromUsage } from './router-context.mjs';
import { buildRouterSessionContext } from './router-hook.mjs';

export function parseClaudeContext(raw) {
  const lines = String(raw).trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (entry?.isSidechain) continue;
    if (entry?.type === 'system' && entry.subtype === 'compact_boundary') break;
    if (entry?.type !== 'assistant' || entry.isApiErrorMessage) continue;
    const tokens = contextTokensFromUsage(entry.message?.usage, 'claude');
    if (tokens !== null) return tokens;
  }
  return null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// The final assistant line can land in the transcript slightly after Stop fires: retry briefly.
async function readReplyWithRetry(transcriptPath, delays) {
  let reply = readClaudeFinalReply(transcriptPath);
  for (const ms of delays) {
    if (reply?.text) break;
    await sleep(ms);
    reply = readClaudeFinalReply(transcriptPath);
  }
  return reply;
}

/**
 * @returns {Promise<object|undefined>} JSON to print on stdout (only for SessionStart).
 */
export async function handleClaudeRouterHook(input, {
  env = process.env,
  rpcCall = defaultRpcCall,
  retryDelaysMs = [100, 250, 500, 1000],
} = {}) {
  if (env.LIGHTSPACE_ROLE !== 'router') return undefined;
  const socketPath = env.LIGHTSPACE_SOCKET;
  const opts = { socketPath, timeoutMs: 2000 };
  const event = input?.hook_event_name;
  if (event === 'SessionStart') {
    const additionalContext = await buildRouterSessionContext({ rpcCall, socketPath });
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } };
  }
  if (event === 'UserPromptSubmit') {
    await rpcCall('router_busy', { busy: true }, opts).catch(() => {});
  } else if (event === 'PostCompact') {
    await rpcCall('router_context_compacted', {}, opts).catch(() => {});
  } else if (event === 'Stop') {
    const reply = await readReplyWithRetry(input.transcript_path, retryDelaysMs);
    let contextTokens = null;
    try { contextTokens = parseClaudeContext(readFileSync(input.transcript_path, 'utf8')); } catch {}
    const params = { contextTokens };
    const lastMessage = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : '';
    const text = reply?.text || lastMessage;
    if (text) {
      params.text = text;
      if (Number.isInteger(reply?.lineIndex)) {
        // Dedupe key: same session + same transcript line is never relayed twice.
        params.conversationId = input.session_id || input.transcript_path || 'claude';
        params.stepIndex = reply.lineIndex;
      }
    }
    await rpcCall('router_turn_done', params, { socketPath, timeoutMs: 14000 }).catch(() => {});
  }
  return undefined;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.env.LIGHTSPACE_ROLE === 'router') {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  try {
    const out = await handleClaudeRouterHook(JSON.parse(raw));
    if (out) process.stdout.write(JSON.stringify(out) + '\n');
  } catch {}
}
