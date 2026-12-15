// Minimal Pi extension for Light Space Workers.
// Loaded via `pi --no-extensions -e <this-file>` so Workers avoid global extension conflicts
// (e.g. pi-weixin-bridge) and automatically relay their final reply back to Light Space on turn_end
// with zero extra MCP tools or model turns.
import { createHash } from 'node:crypto';
import { rpcCall } from './client.mjs';

export default function lightspacePiWorker(pi) {
  if (process.env.LIGHTSPACE_ROLE !== 'worker') return;
  const socketPath = process.env.LIGHTSPACE_SOCKET;
  const project = process.env.LIGHTSPACE_PROJECT;
  const workerSession = process.env.LIGHTSPACE_WORKER_SESSION;
  if (!socketPath || !project) return;

  pi.on('turn_end', async (event) => {
    const msg = event?.message;
    if (!msg || msg.role !== 'assistant') return;
    const reason = msg.stopReason;
    if (reason === 'toolUse' || msg.content?.some(c => c?.type === 'toolCall')) return;

    let text = '';
    for (const c of (msg.content || [])) {
      if (c?.type === 'text' && typeof c.text === 'string') text += c.text;
    }
    const failed = reason === 'error' || reason === 'aborted';
    if (!text.trim() && failed) {
      text = `[错误] ${msg.errorMessage || reason}`;
    }
    if (!text.trim()) return;

    // Older Pi versions do not expose messageEntryId. Their message timestamp is stable across retries.
    const turnId = event.messageEntryId || (Number.isSafeInteger(msg.timestamp)
      ? createHash('sha256').update(JSON.stringify([msg.timestamp, text])).digest('hex') : undefined);
    await rpcCall('worker_turn_done', {
      project,
      workerSession,
      turnId,
      replyAt: msg.timestamp,
      status: failed ? 'failed' : 'succeeded',
      text: text.trim(),
      source: 'pi-ext',
    }, { socketPath, timeoutMs: 8000 }).catch(() => {});
  });
}
