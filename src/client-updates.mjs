import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { CLIENT_IDS } from './clients.mjs';
import {
  atomicWriteFileSync,
  cleanEnv,
  DEFAULT_NO_PROXY,
  mergeNoProxy,
  paths,
  privateDir,
} from './runtime.mjs';

export const DEFAULT_UPDATE_TIMEOUT_MS = 300_000;
const MAX_CAPTURE_CHARS = 4000;
const MAX_PERSIST_OUTPUT_CHARS = 1000;

function appendTail(current, chunk, maxChars = MAX_CAPTURE_CHARS) {
  const next = `${current}${chunk}`;
  return next.length > maxChars ? next.slice(-maxChars) : next;
}

export function normalizeClientUpdateConfig(raw) {
  if (typeof raw === 'string') {
    const command = raw.trim();
    return {
      enabled: Boolean(command),
      command,
      timeoutMs: DEFAULT_UPDATE_TIMEOUT_MS,
      fallback: 'skip',
    };
  }
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: false,
      command: '',
      timeoutMs: DEFAULT_UPDATE_TIMEOUT_MS,
      fallback: 'skip',
    };
  }
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  const enabled = raw.enabled === undefined ? Boolean(command) : Boolean(raw.enabled);
  const parsedTimeout = Number(raw.timeoutMs);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.round(parsedTimeout)
    : DEFAULT_UPDATE_TIMEOUT_MS;
  const fallback = raw.fallback === 'fail' ? 'fail' : 'skip';
  return { enabled, command, timeoutMs, fallback };
}

export function resolveClientUpdateConfig(cfg, clientId) {
  const map = cfg?.clientUpdates && typeof cfg.clientUpdates === 'object' ? cfg.clientUpdates : {};
  return normalizeClientUpdateConfig(map[clientId]);
}

export function listClientUpdateConfigs(cfg) {
  const map = cfg?.clientUpdates && typeof cfg.clientUpdates === 'object' ? cfg.clientUpdates : {};
  const ids = Array.from(new Set([...CLIENT_IDS, ...Object.keys(map)]));
  return ids.map(client => ({
    client,
    ...resolveClientUpdateConfig(cfg, client),
  }));
}

export function defaultExecUpdateCommand({ command, env, timeoutMs }) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let killTimer = null;

    let child;
    try {
      // Use bash (not /bin/sh) so process substitution like `bash <(curl -sS ...) codex` works.
      child = spawn('bash', ['-c', command], {
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, exitCode: null, signal: null, stdout: '', stderr: '', error: err.message });
      return;
    }

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    const killGroup = signal => {
      if (!child?.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try { child.kill(signal); } catch {}
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 3000);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => { stdout = appendTail(stdout, chunk); });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => { stderr = appendTail(stderr, chunk); });

    child.on('error', err => {
      finish({ ok: false, exitCode: null, signal: null, stdout, stderr, error: err.message });
    });

    child.on('close', (code, signal) => {
      if (timedOut) {
        finish({
          ok: false,
          exitCode: code,
          signal,
          stdout,
          stderr,
          timedOut: true,
          error: `更新命令超时（${Math.round(timeoutMs / 1000)}s）`,
        });
        return;
      }
      if (code === 0) {
        finish({ ok: true, exitCode: 0, signal, stdout, stderr, error: null });
        return;
      }
      const tail = (stderr || stdout).trim().split('\n').slice(-2).join(' | ');
      const baseErr = signal ? `更新进程被信号终止（${signal}）` : `更新命令退出码 ${code}`;
      finish({
        ok: false,
        exitCode: code,
        signal,
        stdout,
        stderr,
        error: tail ? `${baseErr}：${tail.slice(0, 240)}` : baseErr,
      });
    });
  });
}

function combinedOutputTail(stdout, stderr) {
  const parts = [];
  if (stdout && stdout.trim()) parts.push(stdout.trim());
  if (stderr && stderr.trim()) parts.push(stderr.trim());
  const text = parts.join('\n').trim();
  return text.length > MAX_PERSIST_OUTPUT_CHARS ? text.slice(-MAX_PERSIST_OUTPUT_CHARS) : text;
}

export function createClientUpdateManager(options = {}) {
  const getConfig = options.getConfig || (() => ({}));
  const log = options.log || (() => {});
  const execCommand = options.execCommand || defaultExecUpdateCommand;
  const now = options.now || (() => Date.now());
  const stateFile = options.stateFile === null ? null : (options.stateFile || paths().clientUpdates);

  let records = {};
  if (stateFile && existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) records = parsed;
    } catch {}
  }

  // clientId -> { promise, startedAt, trigger, fromVersion, toVersion, command }
  const activeUpdates = new Map();

  function persist() {
    if (!stateFile) return;
    try {
      privateDir(paths().state);
      atomicWriteFileSync(stateFile, JSON.stringify(records, null, 2), { mode: 0o600 });
    } catch {}
  }

  function resolveConfig(clientId) {
    return resolveClientUpdateConfig(getConfig(), clientId);
  }

  function isUpdating(clientId) {
    return activeUpdates.has(clientId);
  }

  function buildExecEnv(cfg) {
    const effectiveProxy = cfg?.proxy || '';
    const effectiveNoProxy = mergeNoProxy(process.env.NO_PROXY, process.env.no_proxy, cfg?.noProxy, DEFAULT_NO_PROXY);
    return cleanEnv(effectiveProxy ? {
      http_proxy: effectiveProxy,
      https_proxy: effectiveProxy,
      HTTP_PROXY: effectiveProxy,
      HTTPS_PROXY: effectiveProxy,
      no_proxy: effectiveNoProxy,
      NO_PROXY: effectiveNoProxy,
    } : {});
  }

  async function runUpdate(clientId, meta = {}) {
    const client = String(clientId || '').trim();
    if (!client) throw new Error('client 不能为空');
    const trigger = meta.trigger === 'manual' ? 'manual' : 'auto';
    const fromVersion = meta.fromVersion || null;
    const toVersion = meta.toVersion || null;

    const existing = activeUpdates.get(client);
    if (existing) {
      log(`客户端 ${client} 正在执行更新（已运行 ${Math.max(0, Math.round((now() - existing.startedAt) / 1000))}s），复用本次更新结果`);
      const res = await existing.promise;
      return { ...res, deduplicated: true };
    }

    const cfg = getConfig();
    const updateCfg = resolveClientUpdateConfig(cfg, client);
    if (!updateCfg.command) {
      if (trigger === 'manual') {
        throw new Error(`客户端 ${client} 未配置自定义更新命令（请在 lightspace.json 的 clientUpdates.${client}.command 中配置）`);
      }
      return {
        ok: false,
        skipped: true,
        deduplicated: false,
        reason: 'unconfigured',
        client,
        fallback: updateCfg.fallback,
        fromVersion,
        toVersion,
        durationMs: 0,
        exitCode: null,
        error: null,
        output: '',
      };
    }
    if (trigger === 'auto' && !updateCfg.enabled) {
      return {
        ok: false,
        skipped: true,
        deduplicated: false,
        reason: 'disabled',
        client,
        fallback: updateCfg.fallback,
        fromVersion,
        toVersion,
        durationMs: 0,
        exitCode: null,
        error: null,
        output: '',
      };
    }

    const startedAt = now();
    const versionHint = fromVersion && toVersion
      ? ` (${fromVersion} → ${toVersion})`
      : (toVersion ? ` (→ ${toVersion})` : '');
    const triggerHint = trigger === 'manual' ? '手动' : '自动';
    log(`开始${triggerHint}更新 CLI 客户端 ${client}${versionHint}：${updateCfg.command}`);

    records[client] = {
      ...(records[client] || {}),
      lastStatus: 'running',
      lastTrigger: trigger,
      lastStartedAt: startedAt,
      lastFromVersion: fromVersion,
      lastToVersion: toVersion,
      lastCommand: updateCfg.command,
      lastError: null,
    };
    persist();

    const env = buildExecEnv(cfg);
    const promise = (async () => {
      try {
        const execRes = await execCommand({
          client,
          command: updateCfg.command,
          env,
          timeoutMs: updateCfg.timeoutMs,
        });
        const finishedAt = now();
        const durationMs = Math.max(0, finishedAt - startedAt);
        const output = combinedOutputTail(execRes.stdout, execRes.stderr);
        const ok = Boolean(execRes.ok);
        const error = ok ? null : (execRes.error || `更新命令失败（exit ${execRes.exitCode}）`);

        records[client] = {
          lastStatus: ok ? 'succeeded' : 'failed',
          lastTrigger: trigger,
          lastStartedAt: startedAt,
          lastFinishedAt: finishedAt,
          lastDurationMs: durationMs,
          lastFromVersion: fromVersion,
          lastToVersion: toVersion,
          lastExitCode: execRes.exitCode ?? null,
          lastOutput: output,
          lastError: error,
          lastCommand: updateCfg.command,
        };
        persist();

        if (ok) {
          log(`CLI 客户端 ${client}${versionHint} 更新成功（${(durationMs / 1000).toFixed(1)}s）`);
        } else {
          log(`CLI 客户端 ${client}${versionHint} 更新失败（${(durationMs / 1000).toFixed(1)}s）：${error}`);
        }

        return {
          ok,
          skipped: false,
          deduplicated: false,
          client,
          trigger,
          fromVersion,
          toVersion,
          durationMs,
          exitCode: execRes.exitCode ?? null,
          output,
          error,
        };
      } catch (err) {
        const finishedAt = now();
        const durationMs = Math.max(0, finishedAt - startedAt);
        const error = err?.message || String(err);
        records[client] = {
          lastStatus: 'failed',
          lastTrigger: trigger,
          lastStartedAt: startedAt,
          lastFinishedAt: finishedAt,
          lastDurationMs: durationMs,
          lastFromVersion: fromVersion,
          lastToVersion: toVersion,
          lastExitCode: null,
          lastOutput: '',
          lastError: error,
          lastCommand: updateCfg.command,
        };
        persist();
        log(`CLI 客户端 ${client}${versionHint} 更新异常（${(durationMs / 1000).toFixed(1)}s）：${error}`);
        return {
          ok: false,
          skipped: false,
          deduplicated: false,
          client,
          trigger,
          fromVersion,
          toVersion,
          durationMs,
          exitCode: null,
          output: '',
          error,
        };
      } finally {
        activeUpdates.delete(client);
      }
    })();

    activeUpdates.set(client, { promise, startedAt, trigger, fromVersion, toVersion, command: updateCfg.command });
    return promise;
  }

  function getStatus() {
    const configs = listClientUpdateConfigs(getConfig());
    const extraClients = Object.keys(records).filter(id => !configs.some(c => c.client === id));
    const all = [
      ...configs,
      ...extraClients.map(client => ({ client, ...resolveConfig(client) })),
    ];
    return all.map(entry => {
      const rec = records[entry.client] || {};
      const active = activeUpdates.get(entry.client);
      const lastStatus = active
        ? 'running'
        : (rec.lastStatus === 'running' ? 'interrupted' : (rec.lastStatus || 'idle'));
      return {
        client: entry.client,
        enabled: entry.enabled,
        command: entry.command,
        timeoutMs: entry.timeoutMs,
        fallback: entry.fallback,
        updating: Boolean(active),
        lastStatus,
        lastTrigger: active?.trigger || rec.lastTrigger || null,
        lastStartedAt: active?.startedAt || rec.lastStartedAt || null,
        lastFinishedAt: rec.lastFinishedAt || null,
        lastDurationMs: rec.lastDurationMs ?? null,
        lastFromVersion: active?.fromVersion ?? rec.lastFromVersion ?? null,
        lastToVersion: active?.toVersion ?? rec.lastToVersion ?? null,
        lastExitCode: rec.lastExitCode ?? null,
        lastError: rec.lastError || null,
        lastOutput: rec.lastOutput || '',
      };
    });
  }

  return {
    resolveConfig,
    isUpdating,
    runUpdate,
    getStatus,
  };
}
