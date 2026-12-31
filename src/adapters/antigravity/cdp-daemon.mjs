/**
 * Event-driven multi-client CDP daemon for Antigravity Desktop, Codex Desktop,
 * and DeepSeek Harness Desktop (Node.js 22+ native WebSocket / fetch).
 * Zero external dependencies, loopback-only, verifies process tree ownership before
 * pushing any local history snapshot, and coordinates cold-start relaunches
 * via per-client shared lock files so coexisting plugins never double-restart.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APP_DESKTOP,
  findAppBundle,
  findMainProcess,
  findPidsListeningOnPort,
  hasDebugPortFlag,
  isPidDescendantOf,
  listProcessListeningPorts,
} from './apps.mjs';
import { createProjectHistoryCollector } from './history-collector.mjs';
import { acquireRelaunchLock, getRelaunchLockPath, releaseRelaunchLock } from './relaunch-lock.mjs';
import {
  buildInjectionPayload,
  classifyTarget,
  IGNORED_TARGET_TYPES,
  validateCdpWsUrl,
} from './targets.mjs';
import {
  APP_CODEX,
  extractCodexAppBundlePath,
  findCodexAppBundle,
  findCodexMainProcess,
  isVerifiedCodexProcess,
  probeCodexCdpPort,
} from '../codex/app.mjs';
import { createCodexHistoryCollector } from '../codex/history-collector.mjs';
import { CODEX_APP_ID, isCodexMainTargetUrl } from '../codex/targets.mjs';
import {
  APP_DSH,
  extractDshAppBundlePath,
  findDshAppBundle,
  findDshMainProcess,
  isVerifiedDshProcess,
  probeDshCdpPort,
} from '../dsh/app.mjs';
import { createDshHistoryCollector } from '../dsh/history-collector.mjs';
import { DSH_APP_ID, isDshMainTargetUrl } from '../dsh/targets.mjs';

const HTTP_TIMEOUT_MS = 1500;
const WS_CONNECT_TIMEOUT_MS = 2500;
const CDP_CALL_TIMEOUT_MS = 3000;
const RELAUNCH_COOLDOWN_MS = 30000;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchLoopbackJson(port, endpoint) {
  const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function extractAppBundlePath(command, appCfg = APP_DESKTOP) {
  if (appCfg?.id === CODEX_APP_ID) return extractCodexAppBundlePath(command);
  if (appCfg?.id === DSH_APP_ID) return extractDshAppBundlePath(command);
  if (typeof command !== 'string' || !appCfg?.bundleName || !appCfg?.exeRelPath) return null;
  const trimmed = command.trim();
  const marker = `/${appCfg.bundleName}/${appCfg.exeRelPath}`;
  const idx = trimmed.indexOf(marker);
  if (idx < 0) return null;
  const afterIdx = idx + marker.length;
  if (afterIdx < trimmed.length && !/\s/.test(trimmed[afterIdx])) return null;
  const prefix = trimmed.slice(0, idx);
  if (prefix !== '' && !prefix.startsWith('/')) return null;
  if (prefix !== '' && (/\s[/-]/.test(prefix) || /^\/(?:usr|bin|sbin|opt|System)\//.test(prefix))) {
    return null;
  }
  return trimmed.slice(0, idx + 1 + appCfg.bundleName.length);
}

export function isAllowedAppInstallPath(appPath, appCfg = APP_DESKTOP, options = {}) {
  if (typeof appPath !== 'string' || !appPath || !path.isAbsolute(appPath) || !appCfg?.bundleName) {
    return false;
  }
  const home = options.homedir ?? os.homedir();
  const allowedDirs = [path.resolve('/Applications'), path.resolve(home, 'Applications')];
  const normalized = path.resolve(appPath);
  if (path.basename(normalized) !== appCfg.bundleName) return false;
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

export function isVerifiedAppProcess(appCfg, proc, options = {}) {
  if (!proc || typeof proc.command !== 'string') return false;
  if (appCfg?.id === CODEX_APP_ID) {
    return isVerifiedCodexProcess(proc, options);
  }
  if (appCfg?.id === DSH_APP_ID) {
    return isVerifiedDshProcess(proc, options);
  }
  const procBundle = extractAppBundlePath(proc.command, appCfg);
  if (!procBundle) return false;
  if (!isAllowedAppInstallPath(procBundle, appCfg, options)) return false;
  if (typeof options.verifyBundle === 'function') {
    return Boolean(options.verifyBundle(procBundle, options));
  }
  if (typeof appCfg?.verifyBundle === 'function') {
    return Boolean(appCfg.verifyBundle(procBundle, options));
  }
  try {
    return fs.statSync(procBundle).isDirectory();
  } catch {
    return false;
  }
}

export function resolveClientAdapter(appCfg = APP_DESKTOP, overrides = null) {
  let base;
  if (appCfg?.id === CODEX_APP_ID) {
    base = {
      findBundle: (envOverride = null) => findCodexAppBundle(envOverride),
      findMainProcess: (table = null) => findCodexMainProcess(table, { verify: true }),
      verifyProcess: (proc, options = {}) => isVerifiedAppProcess(appCfg, proc, options),
      probeCdpPort: (pid) => probeCodexCdpPort(pid),
      createHistoryCollector: () => createCodexHistoryCollector(),
    };
  } else if (appCfg?.id === DSH_APP_ID) {
    base = {
      findBundle: (envOverride = null) => findDshAppBundle(envOverride),
      findMainProcess: (table = null) => findDshMainProcess(table, { verify: true }),
      verifyProcess: (proc, options = {}) => isVerifiedAppProcess(appCfg, proc, options),
      probeCdpPort: (pid) => probeDshCdpPort(pid),
      createHistoryCollector: () => createDshHistoryCollector(),
    };
  } else {
    base = {
      findBundle: (envOverride = null) => findAppBundle(appCfg, envOverride),
      findMainProcess: (table = null) => findMainProcess(appCfg, table),
      verifyProcess: (proc, options = {}) => isVerifiedAppProcess(appCfg, proc, options),
      probeCdpPort: (pid) => probeAppCdpPort(pid),
      createHistoryCollector: () => createProjectHistoryCollector(),
    };
  }
  return overrides ? { ...base, ...overrides } : base;
}

export async function probeAppCdpPort(pid) {
  const ports = listProcessListeningPorts(pid);
  for (const port of ports) {
    try {
      const info = await fetchLoopbackJson(port, '/json/version');
      const wsUrl = validateCdpWsUrl(info?.webSocketDebuggerUrl, port, '/devtools/browser/');
      if (wsUrl) return { port, browserWsUrl: wsUrl };
    } catch {}
  }
  return null;
}

export async function listCdpTargets(port) {
  try {
    const raw = await fetchLoopbackJson(port, '/json/list');
    if (!Array.isArray(raw)) return [];
    const valid = [];
    for (const t of raw) {
      if (!t || !t.id || IGNORED_TARGET_TYPES.has(t.type)) continue;
      const wsUrl = validateCdpWsUrl(t.webSocketDebuggerUrl, port, '/devtools/page/');
      if (!wsUrl || !wsUrl.endsWith(`/${t.id}`)) continue;
      valid.push({ ...t, webSocketDebuggerUrl: wsUrl, debugPort: port });
    }
    return valid;
  } catch {
    return [];
  }
}

function openWebSocket(wsUrl, timeoutMs = WS_CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {}
      reject(new Error('WebSocket connection timeout'));
    }, timeoutMs);

    ws.addEventListener(
      'open',
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ws);
      },
      { once: true }
    );
    ws.addEventListener(
      'error',
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(err?.message || 'WebSocket connection failed'));
      },
      { once: true }
    );
  });
}

class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.onMessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
      }
    };
    this.ws.addEventListener('message', this.onMessage);
  }

  call(method, params = {}, timeoutMs = CDP_CALL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket not open'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timeout`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.ws.removeEventListener('message', this.onMessage);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Session closed'));
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {}
  }
}

async function isTargetInjectedOnSession(session, expectedFingerprint) {
  const expr =
    `window.__agentFinderInstalled === true && window.__agentFinderDocument === document && ` +
    `window.__agentFinderFingerprint === ${JSON.stringify(expectedFingerprint)}`;
  try {
    const res = await session.call('Runtime.evaluate', { expression: expr, returnByValue: true });
    return res?.result?.value === true;
  } catch {
    return false;
  }
}

export async function ensureTargetInjected(target, classification, bundle) {
  const { overlay, fingerprint } = bundle;
  const ws = await openWebSocket(target.webSocketDebuggerUrl);
  const session = new CdpSession(ws);
  try {
    if (await isTargetInjectedOnSession(session, fingerprint)) {
      return { ok: true, alreadyInjected: true };
    }
    const payload = buildInjectionPayload(classification, overlay, {
      fingerprint,
      appId: classification?.appId,
    });
    if (!payload) return { ok: false, skipped: true };

    await session.call('Page.enable').catch(() => {});
    await session.call('Page.addScriptToEvaluateOnNewDocument', { source: payload }).catch(() => {});

    const evalRes = await session.call('Runtime.evaluate', {
      expression: payload,
      awaitPromise: false,
    });
    if (evalRes?.exceptionDetails) {
      throw new Error(evalRes.exceptionDetails.text || 'Runtime.evaluate threw');
    }

    const verified = await isTargetInjectedOnSession(session, fingerprint);
    return { ok: verified, alreadyInjected: false };
  } finally {
    session.close();
  }
}

export async function waitForProcessExit(pid, timeoutMs, killFn = process.kill) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      killFn(numPid, 0);
    } catch (err) {
      if (err?.code === 'ESRCH') return true;
      if (err?.code === 'EPERM') return false;
      return true;
    }
    await sleep(400);
  }
  return false;
}

export async function relaunchAppWithDebugPort(appCfg, pid, deps = {}) {
  const adapter = resolveClientAdapter(appCfg);
  const findBundleFn = deps.findAppBundleFn ?? adapter.findBundle;
  const findMainFn = deps.findMainProcessFn ?? adapter.findMainProcess;
  const execFileSyncFn = deps.execFileSyncFn ?? execFileSync;
  const spawnFn = deps.spawnFn ?? spawn;
  const waitExitFn = deps.waitForProcessExitFn ?? waitForProcessExit;
  const acquireLockFn = deps.acquireRelaunchLockFn ?? acquireRelaunchLock;
  const releaseLockFn = deps.releaseRelaunchLockFn ?? releaseRelaunchLock;
  const logErr = deps.logErr ?? ((msg) => console.error(msg));
  const lockPath = deps.lockPath ?? getRelaunchLockPath(appCfg.id);

  const appPath = findBundleFn();
  if (!appPath) return { relaunched: false, reason: 'not-installed' };

  const lock = acquireLockFn(lockPath);
  if (!lock.acquired) {
    if (lock.error) {
      logErr(`[agent-finder] Failed to create relaunch lock: ${lock.error.message || lock.error}`);
    } else {
      logErr(`[agent-finder] Another daemon is already relaunching ${appCfg.name}; waiting for debug port…`);
    }
    return { relaunched: false, reason: 'locked' };
  }

  try {
    // Re-check process state after acquiring the lock so we never quit a newly relaunched debug-enabled app.
    const currentProc = findMainFn();
    if (!currentProc || hasDebugPortFlag(currentProc) || currentProc.pid !== pid) {
      return { relaunched: false, reason: 'state-changed' };
    }
    const currentProcBundle = extractAppBundlePath(currentProc.command, appCfg);
    if (!currentProcBundle || path.resolve(currentProcBundle) !== path.resolve(appPath)) {
      return { relaunched: false, reason: 'unverified-process' };
    }
    const verifyProcessFn =
      typeof deps.verifyProcessFn === 'function'
        ? deps.verifyProcessFn
        : deps.findAppBundleFn
          ? null
          : adapter.verifyProcess;
    if (verifyProcessFn && !verifyProcessFn(currentProc)) {
      return { relaunched: false, reason: 'unverified-process' };
    }

    logErr(`[agent-finder] ${appCfg.name} launched without debug port; restarting with --remote-debugging-port=0…`);
    let gracefulQuitFailed = false;
    try {
      execFileSyncFn('/usr/bin/osascript', ['-e', `tell application id "${appCfg.bundleId}" to quit`], {
        timeout: 8000,
        stdio: 'ignore',
      });
    } catch {
      gracefulQuitFailed = true;
    }

    const allowForceKill =
      appCfg.allowForceKill !== false && appCfg.id !== CODEX_APP_ID && appCfg.id !== DSH_APP_ID;
    let exited = false;
    if (!gracefulQuitFailed || allowForceKill) {
      exited = await waitExitFn(pid, 9000);
    }

    if (!exited) {
      if (!allowForceKill) {
        logErr(
          `[agent-finder] ${appCfg.name} graceful quit failed or timed out; aborting relaunch without SIGTERM to protect unsaved work.`
        );
        return { relaunched: false, reason: 'quit-failed' };
      }
      try {
        execFileSyncFn('/bin/kill', ['-TERM', String(pid)], { stdio: 'ignore' });
      } catch {}
      await waitExitFn(pid, 4000);
    }

    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;

    const child = spawnFn('/usr/bin/open', ['-a', appPath, '--args', '--remote-debugging-port=0'], {
      detached: true,
      stdio: 'ignore',
      env: cleanEnv,
    });
    child?.unref?.();

    return { relaunched: true, reason: 'ok' };
  } finally {
    releaseLockFn(lock);
  }
}

export function isTrustedDesktopUiOrigin(rawUrl, desktopMainPid, options = {}) {
  if (!rawUrl || !desktopMainPid) return false;
  if (options.appId === CODEX_APP_ID) {
    return isCodexMainTargetUrl(rawUrl);
  }
  if (options.appId === DSH_APP_ID) {
    return isDshMainTargetUrl(rawUrl);
  }
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') return false;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  const pids = options.listeningPids ?? findPidsListeningOnPort(port);
  if (!pids.length) return false;
  return pids.some((pid) => isPidDescendantOf(pid, desktopMainPid, options.processTable ?? null));
}

function buildPageOriginCheckExpression(targetUrl, appId) {
  if (appId === CODEX_APP_ID) {
    if (!isCodexMainTargetUrl(targetUrl)) return null;
    return '(location.protocol === "app:" && location.hostname === "-")';
  }
  if (appId === DSH_APP_ID) {
    if (!isDshMainTargetUrl(targetUrl)) return null;
    return '(location.protocol === "dsh-app:" && location.hostname === "app")';
  }
  let expectedOrigin = '';
  try {
    expectedOrigin = new URL(targetUrl).origin;
  } catch {
    return null;
  }
  if (!expectedOrigin || expectedOrigin === 'null') return null;
  return `(location.origin === ${JSON.stringify(expectedOrigin)})`;
}

async function openCachedCdpSession(wsUrl, sessionCache, isStale = null) {
  if (typeof isStale === 'function' && isStale()) {
    return { session: null, reused: false, stale: true };
  }
  if (sessionCache) {
    const existing = sessionCache.get(wsUrl);
    if (existing && !existing.closed && existing.ws.readyState === WebSocket.OPEN) {
      return { session: existing, reused: true, stale: false };
    }
    if (existing) {
      sessionCache.delete(wsUrl);
      existing.close();
    }
  }
  const ws = await openWebSocket(wsUrl);
  const session = new CdpSession(ws);
  if (typeof isStale === 'function' && isStale()) {
    session.close();
    return { session: null, reused: false, stale: true };
  }
  if (sessionCache) {
    const evict = () => {
      if (sessionCache.get(wsUrl) === session) {
        sessionCache.delete(wsUrl);
      }
      session.close();
    };
    ws.addEventListener('close', evict, { once: true });
    ws.addEventListener('error', evict, { once: true });
    sessionCache.set(wsUrl, session);
  }
  return { session, reused: false, stale: false };
}

async function runPushOnSession(session, originCheckExpr, collectHistory) {
  const ctxRes = await session.call('Runtime.evaluate', {
    expression:
      `(${originCheckExpr} && typeof window.__agentFinderReadPageContext === "function") ` +
      `? JSON.stringify(window.__agentFinderReadPageContext()) : ""`,
    returnByValue: true,
  });
  const raw = ctxRes?.result?.value;
  if (typeof raw !== 'string' || !raw) return false;
  let pageCtx;
  try {
    pageCtx = JSON.parse(raw);
  } catch {
    return false;
  }
  if (
    !pageCtx?.hasComposer ||
    pageCtx.enabled === false ||
    typeof pageCtx.docToken !== 'string' ||
    !pageCtx.docToken
  ) {
    return false;
  }
  const projectHistory = await Promise.resolve().then(() =>
    collectHistory({
      conversationId: pageCtx.conversationId ?? null,
      knownRevision: typeof pageCtx.historyRevision === 'string' ? pageCtx.historyRevision : '',
      currentKnownRevision:
        typeof pageCtx.currentHistoryRevision === 'string' ? pageCtx.currentHistoryRevision : '',
      enabled: true,
    })
  );
  const snapshot = {
    conversationId: pageCtx.conversationId ?? null,
    projectHistory,
  };
  await session.call('Runtime.evaluate', {
    expression:
      `(${originCheckExpr} && typeof window.__agentFinderUpdate === "function") ` +
      `&& window.__agentFinderUpdate(${JSON.stringify(snapshot)}, ${JSON.stringify(pageCtx.docToken)})`,
    awaitPromise: false,
  });
  return true;
}

export async function pushProjectHistoryToTarget(
  wsUrl,
  collectHistory,
  { appMainPid = null, targetUrl = '', appId = APP_DESKTOP.id, sessionCache = null, isStale = null } = {}
) {
  if (!wsUrl || typeof collectHistory !== 'function') return false;
  if (typeof isStale === 'function' && isStale()) return false;
  if (appMainPid && !isTrustedDesktopUiOrigin(targetUrl, appMainPid, { appId })) return false;
  const originCheckExpr = buildPageOriginCheckExpression(targetUrl, appId);
  if (!originCheckExpr) return false;

  if (!sessionCache) {
    const { session, stale } = await openCachedCdpSession(wsUrl, null, isStale);
    if (stale || !session) return false;
    try {
      return await runPushOnSession(session, originCheckExpr, collectHistory);
    } finally {
      session.close();
    }
  }

  const first = await openCachedCdpSession(wsUrl, sessionCache, isStale);
  if (first.stale || !first.session) return false;
  try {
    return await runPushOnSession(first.session, originCheckExpr, collectHistory);
  } catch (err) {
    if (sessionCache.get(wsUrl) === first.session) {
      sessionCache.delete(wsUrl);
    }
    first.session.close();
    if (!first.reused) throw err;
    if (typeof isStale === 'function' && isStale()) return false;
    // Cached session went stale mid-call; retry once with a fresh WebSocket connection.
    const retry = await openCachedCdpSession(wsUrl, sessionCache, isStale);
    if (retry.stale || !retry.session) return false;
    try {
      return await runPushOnSession(retry.session, originCheckExpr, collectHistory);
    } catch (retryErr) {
      if (sessionCache.get(wsUrl) === retry.session) {
        sessionCache.delete(wsUrl);
      }
      retry.session.close();
      throw retryErr;
    }
  }
}

export async function injectAppOnce(bundle, appCfg = APP_DESKTOP, adapterOverrides = null) {
  const adapter = resolveClientAdapter(appCfg, adapterOverrides);
  const proc = adapter.findMainProcess();
  if (!proc || !adapter.verifyProcess(proc)) {
    return { app: appCfg.name, appId: appCfg.id, running: false, port: null, injected: 0 };
  }

  const cdpInfo = await adapter.probeCdpPort(proc.pid);
  if (!cdpInfo) return { app: appCfg.name, appId: appCfg.id, running: true, port: null, injected: 0 };

  const targets = await listCdpTargets(cdpInfo.port);
  const collectHistory = adapter.createHistoryCollector();
  let count = 0;

  for (const target of targets) {
    const cls = classifyTarget(target, appCfg);
    if (!cls) continue;
    try {
      const res = await ensureTargetInjected(target, cls, bundle);
      if (res.ok) {
        count += 1;
        await pushProjectHistoryToTarget(target.webSocketDebuggerUrl, collectHistory, {
          appMainPid: proc.pid,
          targetUrl: target.url || '',
          appId: appCfg.id,
        }).catch(() => {});
      }
    } catch {}
  }

  return { app: appCfg.name, appId: appCfg.id, running: true, port: cdpInfo.port, injected: count };
}

export class AgentFinderWatcher {
  constructor(bundle, appCfg = APP_DESKTOP, adapterOverrides = null) {
    this.appCfg = appCfg;
    this.bundle = bundle;
    this.adapter = resolveClientAdapter(appCfg, adapterOverrides);
    this.relaunchFn = adapterOverrides?.relaunchFn ?? relaunchAppWithDebugPort;
    this.sleepFn = adapterOverrides?.sleepFn ?? sleep;
    this.nowFn = adapterOverrides?.nowFn ?? (() => Date.now());
    this.stopped = false;
    this.lastRelaunch = 0;
    this.quitFailedPid = null;
    this.inFlight = new Set();
    this.injectedFingerprints = new Map();
    this.mainTargets = new Map();
    this.targetSessions = new Map();
    this.collectHistory = this.adapter.createHistoryCollector();
    this.syncing = false;
    this.syncDebounceTimer = null;
    this.connectionEpoch = 0;
    this.activePort = null;
    this.activePid = null;
    this.browserWs = null;
    this.browserSession = null;
  }

  stop() {
    this.stopped = true;
    this.closeBrowserConnection();
  }

  closeTargetSession(targetId) {
    const entry = this.mainTargets.get(targetId);
    if (!entry?.wsUrl) return;
    const session = this.targetSessions.get(entry.wsUrl);
    if (session) {
      this.targetSessions.delete(entry.wsUrl);
      session.close();
    }
  }

  clearSyncDebounce() {
    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = null;
    }
  }

  scheduleSyncHistory(delayMs = 250) {
    if (this.stopped || this.syncDebounceTimer) return;
    this.syncDebounceTimer = setTimeout(() => {
      this.syncDebounceTimer = null;
      this.syncHistory().catch(() => {});
    }, delayMs);
  }

  closeBrowserConnection() {
    this.connectionEpoch += 1;
    this.clearSyncDebounce();
    for (const session of this.targetSessions.values()) {
      session.close();
    }
    this.targetSessions.clear();
    if (this.browserSession) {
      this.browserSession.close();
      this.browserSession = null;
    }
    this.browserWs = null;
    this.activePort = null;
    this.injectedFingerprints.clear();
    this.mainTargets.clear();
  }

  async syncHistory() {
    if (this.syncing || this.mainTargets.size === 0 || this.stopped) return;
    const epoch = this.connectionEpoch;
    const isStale = () => this.stopped || this.connectionEpoch !== epoch;
    this.syncing = true;
    try {
      for (const [targetId, entry] of Array.from(this.mainTargets.entries())) {
        if (isStale()) break;
        try {
          await pushProjectHistoryToTarget(entry.wsUrl, this.collectHistory, {
            appMainPid: this.activePid,
            targetUrl: entry.url,
            appId: this.appCfg.id,
            sessionCache: this.targetSessions,
            isStale,
          });
        } catch {
          if (!this.injectedFingerprints.has(targetId)) {
            this.closeTargetSession(targetId);
            this.mainTargets.delete(targetId);
          }
        }
      }
    } finally {
      this.syncing = false;
    }
  }

  async handleTarget(target, { skipSync = false } = {}) {
    if (!target || !target.id) return;
    const cls = classifyTarget(target, this.appCfg);
    if (!cls) {
      this.closeTargetSession(target.id);
      this.injectedFingerprints.delete(target.id);
      this.mainTargets.delete(target.id);
      return;
    }

    const expectedFp = this.bundle.fingerprint;
    const isTrusted = isTrustedDesktopUiOrigin(target.url || '', this.activePid, { appId: this.appCfg.id });

    if (this.injectedFingerprints.get(target.id) === expectedFp) {
      const wsUrl = validateCdpWsUrl(
        target.webSocketDebuggerUrl || `ws://127.0.0.1:${this.activePort}/devtools/page/${target.id}`,
        this.activePort,
        '/devtools/page/'
      );
      if (wsUrl && isTrusted) {
        const prev = this.mainTargets.get(target.id);
        if (prev && prev.wsUrl !== wsUrl) {
          this.closeTargetSession(target.id);
        }
        this.mainTargets.set(target.id, { wsUrl, url: target.url || '' });
        if (!skipSync) this.syncHistory().catch(() => {});
      } else {
        this.closeTargetSession(target.id);
        this.mainTargets.delete(target.id);
      }
      return;
    }

    if (this.inFlight.has(target.id)) return;
    this.inFlight.add(target.id);

    try {
      const wsUrl = validateCdpWsUrl(
        target.webSocketDebuggerUrl || `ws://127.0.0.1:${this.activePort}/devtools/page/${target.id}`,
        this.activePort,
        '/devtools/page/'
      );
      if (!wsUrl) return;
      const normalizedTarget = { ...target, webSocketDebuggerUrl: wsUrl, debugPort: this.activePort };

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const res = await ensureTargetInjected(normalizedTarget, cls, this.bundle);
          if (res.ok) {
            this.injectedFingerprints.set(target.id, expectedFp);
            if (isTrusted) {
              const prev = this.mainTargets.get(target.id);
              if (prev && prev.wsUrl !== wsUrl) {
                this.closeTargetSession(target.id);
              }
              this.mainTargets.set(target.id, { wsUrl, url: target.url || '' });
              if (!skipSync) this.syncHistory().catch(() => {});
            } else {
              this.closeTargetSession(target.id);
              this.mainTargets.delete(target.id);
            }
            return;
          }
          if (res.skipped) return;
        } catch {}
        if (attempt < 3) await sleep(attempt * 250);
      }
    } finally {
      this.inFlight.delete(target.id);
    }
  }

  async scanAllTargets() {
    if (!this.activePort) return;
    const targets = await listCdpTargets(this.activePort);
    const liveIds = new Set(targets.map((t) => t.id));
    for (const id of this.injectedFingerprints.keys()) {
      if (!liveIds.has(id)) {
        this.closeTargetSession(id);
        this.injectedFingerprints.delete(id);
        this.mainTargets.delete(id);
      }
    }
    await Promise.all(targets.map((t) => this.handleTarget(t, { skipSync: true })));
    await this.syncHistory();
  }

  async attachBrowser(pid, cdpInfo) {
    this.activePid = pid;
    this.activePort = cdpInfo.port;
    const ws = await openWebSocket(cdpInfo.browserWsUrl);
    const session = new CdpSession(ws);
    this.browserWs = ws;
    this.browserSession = session;

    const onEvent = (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.method === 'Target.targetDestroyed') {
        const id = msg.params?.targetId;
        if (id) {
          this.closeTargetSession(id);
          this.injectedFingerprints.delete(id);
          this.mainTargets.delete(id);
        }
        return;
      }
      if (msg.method === 'Target.targetCreated' || msg.method === 'Target.targetInfoChanged') {
        const info = msg.params?.targetInfo;
        if (!info || !info.targetId || IGNORED_TARGET_TYPES.has(info.type)) return;
        const isInfoChange = msg.method === 'Target.targetInfoChanged';
        this.handleTarget(
          {
            id: info.targetId,
            type: info.type,
            title: info.title || '',
            url: info.url || '',
          },
          { skipSync: isInfoChange }
        )
          .then(() => {
            if (isInfoChange) this.scheduleSyncHistory();
          })
          .catch(() => {});
      }
    };
    ws.addEventListener('message', onEvent);

    await session.call('Target.setDiscoverTargets', { discover: true });
    await this.scanAllTargets();

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(watchdog);
        ws.removeEventListener('message', onEvent);
        resolve();
      };
      ws.addEventListener('close', finish, { once: true });
      ws.addEventListener('error', finish, { once: true });

      const watchdog = setInterval(() => {
        if (this.stopped || ws.readyState !== WebSocket.OPEN) {
          finish();
          return;
        }
        this.scanAllTargets().catch(() => {});
      }, 4000);
    });

    this.closeBrowserConnection();
  }

  async runLoop() {
    while (!this.stopped) {
      try {
        const proc = this.adapter.findMainProcess();
        if (!proc || !this.adapter.verifyProcess(proc)) {
          this.quitFailedPid = null;
          await this.sleepFn(3000);
          continue;
        }
        if (this.quitFailedPid !== null && this.quitFailedPid !== proc.pid) {
          this.quitFailedPid = null;
        }

        // First check if a CDP port is already live (e.g. DevToolsActivePort or debug flag).
        let cdpInfo = null;
        if (hasDebugPortFlag(proc) || this.appCfg.id === CODEX_APP_ID || this.appCfg.id === DSH_APP_ID) {
          cdpInfo = await this.adapter.probeCdpPort(proc.pid);
        }

        if (!cdpInfo && !hasDebugPortFlag(proc)) {
          if (this.quitFailedPid === proc.pid) {
            await this.sleepFn(3000);
            continue;
          }
          if (this.nowFn() - this.lastRelaunch > RELAUNCH_COOLDOWN_MS) {
            const res = await this.relaunchFn(this.appCfg, proc.pid, {
              findAppBundleFn: this.adapter.findBundle,
              findMainProcessFn: this.adapter.findMainProcess,
              verifyProcessFn: this.adapter.verifyProcess,
            });
            if (res.relaunched) {
              this.lastRelaunch = this.nowFn();
              this.quitFailedPid = null;
              await this.sleepFn(7000);
            } else {
              if (res.reason === 'quit-failed') {
                this.lastRelaunch = this.nowFn();
                this.quitFailedPid = proc.pid;
              }
              await this.sleepFn(5000);
            }
            continue;
          }
          await this.sleepFn(3000);
          continue;
        }

        if (!cdpInfo) {
          await this.sleepFn(1500);
          continue;
        }

        this.quitFailedPid = null;
        await this.attachBrowser(proc.pid, cdpInfo);
      } catch (err) {
        console.error(`[agent-finder] Watcher error (${this.appCfg.name}): ${err?.message || err}`);
        this.closeBrowserConnection();
      }
      await this.sleepFn(2000);
    }
  }
}

export { APP_CODEX, APP_DSH };
