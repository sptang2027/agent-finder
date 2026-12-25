/**
 * macOS DeepSeek Harness Desktop (/Applications/DeepSeek Harness.app, com.deepseek.dsh)
 * process discovery, bundle verification, and DevToolsActivePort / loopback CDP probing.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findPidsListeningOnPort,
  isPidDescendantOf,
  listProcessListeningPorts,
  readProcessTable,
} from '../antigravity/apps.mjs';
import { validateCdpWsUrl } from '../antigravity/targets.mjs';
import { readDevToolsActivePort } from '../codex/app.mjs';

const HTTP_TIMEOUT_MS = 1500;

export const APP_DSH = Object.freeze({
  id: 'dsh',
  name: 'DeepSeek Harness',
  bundleName: 'DeepSeek Harness.app',
  bundleId: 'com.deepseek.dsh',
  exeRelPath: 'Contents/MacOS/DeepSeek Harness',
  allowForceKill: false,
});

export function getDshDevToolsActivePortPath(home = os.homedir()) {
  return path.join(home, 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop', 'DevToolsActivePort');
}

function readBundleIdentifierFromPlist(plistPath) {
  try {
    const stat = fs.lstatSync(plistPath);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return '';
    const buf = fs.readFileSync(plistPath);
    if (buf.subarray(0, 6).toString('ascii') === 'bplist') {
      try {
        return execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plistPath], {
          encoding: 'utf8',
          timeout: 2000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        return '';
      }
    }
    const xml = buf.toString('utf8');
    const match = xml.match(/<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/i);
    return match ? match[1].trim() : '';
  } catch {
    return '';
  }
}

export function isDshAppBundle(appPath, options = {}) {
  if (typeof appPath !== 'string' || !appPath) return false;
  try {
    const stat = fs.statSync(appPath);
    if (!stat.isDirectory()) return false;
  } catch {
    return false;
  }

  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  const bundleId =
    typeof options.readBundleId === 'function'
      ? String(options.readBundleId(plistPath) || '').trim()
      : readBundleIdentifierFromPlist(plistPath);
  return bundleId === APP_DSH.bundleId;
}

export function findDshAppBundle(envOverride = null, options = {}) {
  const home = options.homedir ?? os.homedir();
  const candidates = [];
  if (envOverride) candidates.push(envOverride);
  candidates.push(
    path.join('/Applications', APP_DSH.bundleName),
    path.join(home, 'Applications', APP_DSH.bundleName)
  );
  for (const candidate of candidates) {
    if (isDshAppBundle(candidate, options)) return candidate;
  }
  return null;
}

export function isDshMainProcessCommand(command) {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (
    trimmed.includes('--type=') ||
    trimmed.includes('Helper') ||
    trimmed.includes('deepseek-harness-sdk-runtime') ||
    trimmed.includes('agent-finder') ||
    trimmed.includes('agent-mark') ||
    trimmed.includes('antigravity-zh-patch') ||
    trimmed.includes(' -e ')
  ) {
    return false;
  }

  const marker = `${APP_DSH.bundleName}/${APP_DSH.exeRelPath}`;
  const idx = trimmed.indexOf(marker);
  if (idx < 0) return false;

  const afterIdx = idx + marker.length;
  if (afterIdx < trimmed.length && !/\s/.test(trimmed[afterIdx])) {
    return false;
  }

  const prefix = trimmed.slice(0, idx);
  if (prefix !== '') {
    if (!prefix.startsWith('/') || !prefix.endsWith('/')) return false;
    if (/\s[/-]/.test(prefix)) return false;
    if (/^\/(?:usr|bin|sbin|opt|System)\//.test(prefix)) return false;
  }

  return true;
}

export function extractDshAppBundlePath(command) {
  if (!isDshMainProcessCommand(command)) return null;
  const trimmed = String(command).trim();
  const marker = `/${APP_DSH.bundleName}/${APP_DSH.exeRelPath}`;
  const idx = trimmed.indexOf(marker);
  if (idx < 0) return null;
  return trimmed.slice(0, idx + 1 + APP_DSH.bundleName.length);
}

export function isAllowedDshInstallPath(appPath, options = {}) {
  if (typeof appPath !== 'string' || !appPath || !path.isAbsolute(appPath)) return false;
  const home = options.homedir ?? os.homedir();
  const allowedDirs = [path.resolve('/Applications'), path.resolve(home, 'Applications')];
  const normalized = path.resolve(appPath);
  if (path.basename(normalized) !== APP_DSH.bundleName) return false;
  if (!allowedDirs.includes(path.dirname(normalized))) return false;

  const allowedRealDirs = new Set(allowedDirs);
  for (const dir of allowedDirs) {
    try {
      allowedRealDirs.add(fs.realpathSync(dir));
    } catch {}
  }

  try {
    const stat = fs.lstatSync(normalized);
    if (stat.isSymbolicLink()) {
      const real = fs.realpathSync(normalized);
      if (!allowedRealDirs.has(path.dirname(real))) return false;
    }
  } catch {}

  return true;
}

export function isVerifiedDshProcess(proc, options = {}) {
  if (!proc || !isDshMainProcessCommand(proc.command)) return false;
  const procBundle = extractDshAppBundlePath(proc.command);
  if (!procBundle) return false;
  if (!isAllowedDshInstallPath(procBundle, options)) return false;
  const verifyFn = typeof options.verifyBundle === 'function' ? options.verifyBundle : isDshAppBundle;
  return Boolean(verifyFn(procBundle, options));
}

export function findDshMainProcess(processTable = null, options = {}) {
  const table = processTable ?? readProcessTable();
  const requireVerified = options?.verify === true;
  for (const proc of table) {
    if (!isDshMainProcessCommand(proc?.command)) continue;
    if (requireVerified && !isVerifiedDshProcess(proc, options)) continue;
    return proc;
  }
  return null;
}

export { readDevToolsActivePort };

async function defaultFetchLoopbackJson(port, endpoint) {
  const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function probeDshCdpPort(pid, options = {}) {
  if (!pid) return null;
  const portFilePath = options.portFilePath ?? getDshDevToolsActivePortPath();
  const findPidsFn = options.findPidsListeningOnPortFn ?? findPidsListeningOnPort;
  const isDescendantFn = options.isPidDescendantOfFn ?? isPidDescendantOf;
  const listPortsFn = options.listProcessListeningPortsFn ?? listProcessListeningPorts;
  const fetchJsonFn = options.fetchLoopbackJsonFn ?? defaultFetchLoopbackJson;
  const processTable = options.processTable ?? null;

  const isPortOwnedByPid = (port) => {
    const listeningPids = findPidsFn(port);
    if (!Array.isArray(listeningPids) || listeningPids.length === 0) return false;
    return listeningPids.some((lp) => isDescendantFn(lp, pid, processTable));
  };

  // Priority 1: ~/Library/Application Support/@deepseek-ai/dsh-desktop/DevToolsActivePort + PID ownership check
  const active = readDevToolsActivePort(portFilePath);
  if (active && isPortOwnedByPid(active.port)) {
    try {
      const info = await fetchJsonFn(active.port, '/json/version');
      const wsUrl = validateCdpWsUrl(info?.webSocketDebuggerUrl, active.port, '/devtools/browser/');
      if (wsUrl) return { port: active.port, browserWsUrl: wsUrl, source: 'devtools-active-port' };
    } catch {}
    const fallbackWs = validateCdpWsUrl(
      `ws://127.0.0.1:${active.port}${active.browserPath}`,
      active.port,
      '/devtools/browser/'
    );
    if (fallbackWs) {
      try {
        const list = await fetchJsonFn(active.port, '/json/list');
        if (Array.isArray(list)) {
          return { port: active.port, browserWsUrl: fallbackWs, source: 'devtools-active-port' };
        }
      } catch {}
    }
  }

  // Priority 2: lsof loopback listening ports owned by the verified DeepSeek Harness main process
  const ports = listPortsFn(pid);
  for (const port of ports) {
    if (active && port === active.port) continue;
    try {
      const info = await fetchJsonFn(port, '/json/version');
      const wsUrl = validateCdpWsUrl(info?.webSocketDebuggerUrl, port, '/devtools/browser/');
      if (wsUrl) return { port, browserWsUrl: wsUrl, source: 'lsof' };
    } catch {}
  }

  return null;
}
