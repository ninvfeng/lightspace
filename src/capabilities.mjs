import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { CLIENT_IDS, getClientAdapter } from './clients.mjs';
import { findBin } from './runtime.mjs';

const execFileAsync = promisify(execFile);

// Derived from the client adapter registry (src/clients.mjs).
export const SUPPORTED_CLIENTS = CLIENT_IDS;

function isExecutable(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutable(name, env = process.env) {
  const adapter = getClientAdapter(name);
  const override = adapter?.binEnv ? env[adapter.binEnv] : null;
  if (override) {
    if (isAbsolute(override)) return isExecutable(override) ? override : null;
  }

  const candidate = findBin(name, adapter ? adapter.binCandidates(homedir()) : []);
  if (isAbsolute(candidate) && isExecutable(candidate)) return candidate;

  const pathDirs = String(env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = join(dir, name);
    if (isExecutable(full)) return full;
  }
  return null;
}

export function parseVersionString(raw) {
  const firstLine = String(raw || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(Boolean) || '';
  if (!firstLine) return null;
  const match = firstLine.match(/\bv?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?\b/);
  return match ? match[0] : firstLine.slice(0, 28);
}

async function defaultProbeVersion(binPath, timeoutMs = 2000) {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, ['--version'], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
    });
    return parseVersionString(stdout || stderr);
  } catch {
    return null;
  }
}

export async function probeCapabilities(config = {}, options = {}) {
  const resolveBin = options.resolveBin || (name => resolveExecutable(name));
  const probeVer = options.probeVersion || defaultProbeVersion;
  const timeoutMs = options.timeoutMs ?? 2000;
  const staticModels = config.models || {};
  const routerClient = config.router?.client || 'agy';
  const workerDefaultClient = config.workerDefaults?.client || 'auto';
  const disabledClients = new Set(config.modelPolicy?.disabledClients || []);

  const clients = await Promise.all(
    SUPPORTED_CLIENTS.map(async id => {
      const binPath = resolveBin(id);
      const installed = Boolean(binPath);
      const enabled = !disabledClients.has(id);
      const version = installed ? await probeVer(binPath, timeoutMs) : null;
      const models = Array.isArray(staticModels[id])
        ? staticModels[id].map(m => String(m).trim()).filter(Boolean)
        : [];
      return {
        id,
        installed,
        enabled,
        path: binPath,
        version,
        models,
        isRouter: routerClient === id,
        isWorkerDefault: workerDefaultClient === id,
      };
    }),
  );

  return {
    checkedAt: Date.now(),
    routerClient,
    routerModel: config.router?.model || null,
    workerDefaultClient,
    workerDefaultModel: config.workerDefaults?.model || null,
    clients,
  };
}
