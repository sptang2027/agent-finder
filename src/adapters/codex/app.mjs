/**
 * macOS Codex Desktop (/Applications/ChatGPT.app, com.openai.codex)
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

const HTTP_TIMEOUT_MS = 1500;
const MAX_PORT_FILE_BYTES = 4096;

export const APP_CODEX = Object.freeze({
  id: 'codex',
  name: 'Codex Desktop',
  bundleName: 'ChatGPT.app',
  bundleId: 'com.openai.codex',
  exeRelPath: 'Contents/MacOS/ChatGPT',
  frameworkRelPath: 'Contents/Frameworks/Codex Framework.framework',
  allowForceKill: false,
});

export function getCodexDevToolsActivePortPath(home = os.homedir()) {
  return path.join(home, 'Library', 'Application Support', 'Codex', 'DevToolsActivePort');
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

export function isCodexAppBundle(appPath, options = {}) {
  if (typeof appPath !== 'string' || !appPath) return false;
  try {
    const stat = fs.statSync(appPath);
    if (!stat.isDirectory()) return false;
  } catch {
    return false;
  }

  const frameworkPath = path.join(appPath, APP_CODEX.frameworkRelPath);
  try {
    if (fs.existsSync(frameworkPath)) return true;
  } catch {}

  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  const bundleId =
    typeof options.readBundleId === 'function'
      ? String(options.readBundleId(plistPath) || '').trim()
      : readBundleIdentifierFromPlist(plistPath);
  return bundleId === APP_CODEX.bundleId;
}

export function findCodexAppBundle(envOverride = null, options = {}) {
  const home = options.homedir ?? os.homedir();
  const candidates = [];
  if (envOverride) candidates.push(envOverride);
  candidates.push(
    path.join('/Applications', APP_CODEX.bundleName),
    path.join(home, 'Applications', APP_CODEX.bundleName)
  );
  for (const candidate of candidates) {
    if (isCodexAppBundle(candidate, options)) return candidate;
  }
  return null;
}

export function isCodexMainProcessCommand(command) {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (
    trimmed.includes('--type=') ||
    trimmed.includes('Helper') ||
    trimmed.includes('agent-finder') ||
    trimmed.includes('agent-mark') ||
    trimmed.includes('antigravity-zh-patch') ||
    trimmed.includes(' -e ')
  ) {
    return false;
  }

  const marker = `${APP_CODEX.bundleName}/${APP_CODEX.exeRelPath}`;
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

export function extractCodexAppBundlePath(command) {
  if (!isCodexMainProcessCommand(command)) return null;
  const trimmed = String(command).trim();
  const marker = `/${APP_CODEX.bundleName}/${APP_CODEX.exeRelPath}`;
  const idx = trimmed.indexOf(marker);
  if (idx < 0) return null;
  return trimmed.slice(0, idx + 1 + APP_CODEX.bundleName.length);
}

export function isAllowedCodexInstallPath(appPath, options = {}) {
  if (typeof appPath !== 'string' || !appPath || !path.isAbsolute(appPath)) return false;
  const home = options.homedir ?? os.homedir();
  const allowedDirs = [path.resolve('/Applications'), path.resolve(home, 'Applications')];
  const normalized = path.resolve(appPath);
  if (path.basename(normalized) !== APP_CODEX.bundleName) return false;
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

export function isVerifiedCodexProcess(proc, options = {}) {
  if (!proc || !isCodexMainProcessCommand(proc.command)) return false;
  const procBundle = extractCodexAppBundlePath(proc.command);
  if (!procBundle) return false;
  if (!isAllowedCodexInstallPath(procBundle, options)) return false;
  const verifyFn = typeof options.verifyBundle === 'function' ? options.verifyBundle : isCodexAppBundle;
  return Boolean(verifyFn(procBundle, options));
}

export function findCodexMainProcess(processTable = null, options = {}) {
  const table = processTable ?? readProcessTable();
  const requireVerified = options?.verify === true;
  for (const proc of table) {
    if (!isCodexMainProcessCommand(proc?.command)) continue;
    if (requireVerified && !isVerifiedCodexProcess(proc, options)) continue;
    return proc;
  }
  return null;
}

export function readDevToolsActivePort(portFilePath = getCodexDevToolsActivePortPath()) {
  try {
    const stat = fs.lstatSync(portFilePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PORT_FILE_BYTES) return null;
    const raw = fs.readFileSync(portFilePath, 'utf8');
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) return null;
    const port = Number(lines[0]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const browserPath = lines[1];
    if (!browserPath.startsWith('/devtools/browser/')) return null;
    return { port, browserPath };
  } catch {
    return null;
  }
}

async function defaultFetchLoopbackJson(port, endpoint) {
  const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function probeCodexCdpPort(pid, options = {}) {
  if (!pid) return null;
  const portFilePath = options.portFilePath ?? getCodexDevToolsActivePortPath();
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

  // Priority 1: ~/Library/Application Support/Codex/DevToolsActivePort + PID ownership check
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

  // Priority 2: lsof loopback listening ports owned by the verified Codex main process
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
