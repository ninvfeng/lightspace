import net from 'node:net';
import { paths, uid } from './runtime.mjs';

const RETRYABLE_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE']);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function singleRpcCall(socketPath, method, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.setEncoding('utf8');
    let buffer = '';
    let done = false;
    const finish = (err, res) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(res);
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => finish(new Error(`lightspace RPC 超时：${method}`)), timeoutMs)
      : null;
    socket.on('error', err => finish(err));
    socket.on('connect', () => {
      socket.write(JSON.stringify({ id: uid(), method, params }) + '\n');
    });
    socket.on('end', () => {
      const err = new Error('lightspace 服务连接已关闭');
      err.code = 'ECONNRESET';
      finish(err);
    });
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 8_000_000) return finish(new Error('lightspace RPC 响应过大'));
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      try {
        const msg = JSON.parse(buffer.slice(0, nl));
        finish(msg.ok ? null : new Error(msg.error || 'lightspace RPC 错误'), msg.result);
      } catch (err) {
        finish(err);
      }
    });
  });
}

export async function rpcCall(method, params = {}, options = {}) {
  const socketPath = options.socketPath || process.env.LIGHTSPACE_SOCKET || paths().socket;
  const timeoutMs = options.timeoutMs ?? 15000;
  // Brief retry on transient socket errors covers hot-reload handover (~300ms) without slowing down ping probes.
  const maxRetries = options.retries ?? (method === 'ping' ? 0 : 6);
  const baseDelayMs = options.retryDelayMs ?? 150;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;

  let attempt = 0;
  while (true) {
    const remaining = deadline === Infinity ? 0 : Math.max(100, deadline - Date.now());
    try {
      return await singleRpcCall(socketPath, method, params, remaining);
    } catch (err) {
      const retryable = Boolean(err && RETRYABLE_CODES.has(err.code));
      if (!retryable || attempt >= maxRetries) throw err;
      const delay = Math.min(baseDelayMs + attempt * 50, 400);
      if (deadline !== Infinity && Date.now() + delay >= deadline) throw err;
      attempt += 1;
      await sleep(delay);
    }
  }
}
