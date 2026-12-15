#!/usr/bin/env node
// Light Space minimal stable supervisor kernel:
// Holds the instance flock and supervises `src/service.mjs`, providing
// zero-downtime hot-reload (exit code 75) and crash recovery with backoff.
import { spawn } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync, paths, privateDir, ROOT } from './runtime.mjs';

export const RELOAD_EXIT_CODE = 75;
const BACKOFF_MS = [1000, 2000, 5000, 10000];
const STABLE_UPTIME_MS = 30_000;
const CRASH_WINDOW_MS = 60_000;
const MAX_FAST_CRASHES = 8;

const sleep = ms => new Promise(r => setTimeout(r, ms));

function log(msg) {
  process.stderr.write(`[${new Date().toISOString()}] [Supervisor] ${msg}\n`);
}

export async function runSupervisor({
  serviceScript = join(ROOT, 'src', 'service.mjs'),
  env = process.env,
  backoffMs = BACKOFF_MS,
  maxFastCrashes = MAX_FAST_CRASHES,
} = {}) {
  const p = paths(env);
  privateDir(p.run);
  try {
    atomicWriteFileSync(p.supervisorPid, `${process.pid}\n`, { mode: 0o600 });
  } catch {}

  let shuttingDown = false;
  let child = null;
  let fastCrashTimes = [];

  const cleanupPidFile = () => {
    try { unlinkSync(p.supervisorPid); } catch {}
  };

  const forwardShutdown = sig => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`收到 ${sig}，正在优雅停止控制面...`);
    if (child && !child.killed) {
      try { child.kill(sig); } catch {}
    }
  };

  const forwardReload = () => {
    if (shuttingDown) return;
    log('收到 SIGUSR2，转发热重启信号至控制面...');
    if (child && !child.killed) {
      try { child.kill('SIGUSR2'); } catch {}
    }
  };

  process.on('SIGTERM', () => forwardShutdown('SIGTERM'));
  process.on('SIGINT', () => forwardShutdown('SIGINT'));
  process.on('SIGHUP', () => forwardShutdown('SIGHUP'));
  process.on('SIGUSR2', forwardReload);

  try {
    while (!shuttingDown) {
      const startedAt = Date.now();
      const childEnv = {
        ...env,
        LIGHTSPACE_SUPERVISED: '1',
        LIGHTSPACE_SUPERVISOR_PID: String(process.pid),
      };

      const exit = await new Promise(resolve => {
        child = spawn(process.execPath, [serviceScript], {
          stdio: 'inherit',
          env: childEnv,
        });
        child.once('error', err => resolve({ code: 1, signal: null, error: err }));
        child.once('exit', (code, signal) => resolve({ code, signal, error: null }));
      });
      child = null;

      if (shuttingDown) break;

      if (exit.code === 0) {
        log('控制面正常退出，Supervisor 结束。');
        break;
      }

      if (exit.code === RELOAD_EXIT_CODE) {
        fastCrashTimes = [];
        log('控制面热退出完成，正在立即拉起新控制面...');
        continue;
      }

      const uptime = Date.now() - startedAt;
      const now = Date.now();
      if (uptime >= STABLE_UPTIME_MS) {
        fastCrashTimes = [];
      } else {
        fastCrashTimes = fastCrashTimes.filter(ts => now - ts <= CRASH_WINDOW_MS);
        fastCrashTimes.push(now);
      }

      const reason = exit.error
        ? exit.error.message
        : `code=${exit.code ?? 'null'} signal=${exit.signal ?? 'null'}`;

      if (fastCrashTimes.length >= maxFastCrashes) {
        log(`控制面在 ${CRASH_WINDOW_MS / 1000}s 内连续异常退出 ${fastCrashTimes.length} 次（最后原因：${reason}），触发熔断停止拉起（保留现有 tmux 会话）。`);
        process.exitCode = 1;
        break;
      }

      const delay = backoffMs[Math.min(Math.max(0, fastCrashTimes.length - 1), backoffMs.length - 1)] || 1000;
      log(`控制面异常退出（${reason}），${delay}ms 后自动拉起并认领窗口...`);
      await sleep(delay);
    }
  } finally {
    cleanupPidFile();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runSupervisor();
}
