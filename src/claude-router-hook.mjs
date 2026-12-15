// Router-only Claude hooks; settings are scoped to the launched tmux pane.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rpcCall as defaultRpcCall } from './client.mjs';
import { contextTokensFromUsage } from './router-context.mjs';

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

export async function handleClaudeRouterHook(input, { env = process.env, rpcCall = defaultRpcCall } = {}) {
  if (env.LIGHTSPACE_ROLE !== 'router') return;
  const opts = { socketPath: env.LIGHTSPACE_SOCKET, timeoutMs: 2000 };
  if (input?.hook_event_name === 'UserPromptSubmit') {
    await rpcCall('router_busy', { busy: true }, opts).catch(() => {});
  } else if (input?.hook_event_name === 'PostCompact') {
    await rpcCall('router_context_compacted', {}, opts).catch(() => {});
  } else if (input?.hook_event_name === 'Stop') {
    let contextTokens = null;
    try { contextTokens = parseClaudeContext(readFileSync(input.transcript_path, 'utf8')); } catch {}
    // Only report context/lifecycle. Claude Router's existing reply behavior is unchanged.
    await rpcCall('router_turn_done', { contextTokens }, opts).catch(() => {});
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.env.LIGHTSPACE_ROLE === 'router') {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  try { await handleClaudeRouterHook(JSON.parse(raw)); } catch {}
}
