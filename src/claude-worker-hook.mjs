// Claude Code Stop hook, installed only in the settings of Light Space Worker windows.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rpcCall as defaultRpcCall } from './client.mjs';

function readFinalReply(transcriptPath) {
  if (!transcriptPath) return null;
  let lines;
  try { lines = readFileSync(transcriptPath, 'utf8').trimEnd().split('\n'); }
  catch { return null; }

  let reply = null;
  const parts = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (entry?.isSidechain) continue;
    if (entry?.type === 'user') break;
    if (entry?.type !== 'assistant') continue;
    const msg = entry.message;
    if (msg?.role !== 'assistant' || entry.isApiErrorMessage || !Array.isArray(msg.content)) break;
    if (reply && msg.id !== reply.messageId) break;
    if (msg.stop_reason === 'tool_use' || msg.content.some(c => c?.type === 'tool_use')) break;
    const text = msg.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n');
    if (!text.trim()) {
      if (!reply) break;
      continue;
    }
    reply ??= { turnId: entry.uuid, replyAt: Date.parse(entry.timestamp), messageId: msg.id };
    parts.unshift(text);
    if (!msg.id) break;
  }
  return reply?.turnId ? { turnId: reply.turnId, replyAt: reply.replyAt, text: parts.join('\n').trim() } : null;
}

export async function handleClaudeWorkerStop(input, { env = process.env, rpcCall = defaultRpcCall } = {}) {
  if (env.LIGHTSPACE_ROLE !== 'worker' || !env.LIGHTSPACE_WORKER_SESSION || input?.hook_event_name !== 'Stop') return;
  const reply = readFinalReply(input.transcript_path);
  if (!reply) return;
  await rpcCall('worker_turn_done', {
    project: env.LIGHTSPACE_PROJECT,
    workerSession: env.LIGHTSPACE_WORKER_SESSION,
    source: 'claude-hook',
    ...reply,
  }, { socketPath: env.LIGHTSPACE_SOCKET, timeoutMs: 8000 }).catch(() => {});
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.env.LIGHTSPACE_ROLE === 'worker') {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  try { await handleClaudeWorkerStop(JSON.parse(raw)); } catch {}
}
