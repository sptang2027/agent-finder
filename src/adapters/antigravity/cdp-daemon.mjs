/**
 * Event-driven CDP daemon for Antigravity Desktop (Node.js 22+ native WebSocket / fetch).
 * Zero external dependencies, loopback-only, verifies process tree ownership before
 * pushing any local SQLite history snapshot, and coordinates cold-start relaunches
 * via the shared lock file so coexisting with AGY Plus never double-restarts.
 */
import { execFileSync, spawn } from 'node:child_process';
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
      if (this.ws.readyState !== WebSocket.OPEN) {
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
    const payload = buildInjectionPayload(classification, overlay, { fingerprint });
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

async function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      execFileSync('/bin/kill', ['-0', String(pid)], { stdio: 'ignore' });
    } catch {
      return true;
    }
    await sleep(400);
  }
  return false;
}

async function relaunchAppWithDebugPort(appCfg, pid) {
  const appPath = findAppBundle(appCfg);
  if (!appPath) return false;

  const lock = acquireRelaunchLock(getRelaunchLockPath(appCfg.id));
  if (!lock.acquired) {
    if (lock.error) {
      console.error(`[agent-finder] Failed to create relaunch lock: ${lock.error.message || lock.error}`);
    } else {
      console.error(`[agent-finder] Another daemon is already relaunching ${appCfg.name}; waiting for debug port…`);
    }
    return false;
  }

  try {
    // Re-check process state after acquiring the lock so we never quit a newly relaunched debug-enabled app.
    const currentProc = findMainProcess(appCfg);
    if (!currentProc || hasDebugPortFlag(currentProc) || currentProc.pid !== pid) {
      return false;
    }

    console.error(`[agent-finder] ${appCfg.name} launched without debug port; restarting with --remote-debugging-port=0…`);
    try {
      execFileSync('/usr/bin/osascript', ['-e', `tell application id "${appCfg.bundleId}" to quit`], {
        timeout: 8000,
        stdio: 'ignore',
      });
    } catch {}

    const exited = await waitForProcessExit(pid, 9000);
    if (!exited) {
      try {
        execFileSync('/bin/kill', ['-TERM', String(pid)], { stdio: 'ignore' });
      } catch {}
      await waitForProcessExit(pid, 4000);
    }

    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;

    spawn('/usr/bin/open', ['-a', appPath, '--args', '--remote-debugging-port=0'], {
      detached: true,
      stdio: 'ignore',
      env: cleanEnv,
    }).unref();

    return true;
  } finally {
    releaseRelaunchLock(lock);
  }
}

export function isTrustedDesktopUiOrigin(rawUrl, desktopMainPid, options = {}) {
  if (!rawUrl || !desktopMainPid) return false;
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

export async function pushProjectHistoryToTarget(wsUrl, collectHistory, { appMainPid = null, targetUrl = '' } = {}) {
  if (!wsUrl || typeof collectHistory !== 'function') return false;
  if (appMainPid && !isTrustedDesktopUiOrigin(targetUrl, appMainPid)) return false;
  let expectedOrigin = '';
  try {
    expectedOrigin = new URL(targetUrl).origin;
  } catch {
    return false;
  }
  const ws = await openWebSocket(wsUrl);
  const session = new CdpSession(ws);
  try {
    const originLit = JSON.stringify(expectedOrigin);
    const ctxRes = await session.call('Runtime.evaluate', {
      expression:
        `(location.origin === ${originLit} && typeof window.__agentFinderReadPageContext === "function") ` +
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
        `(location.origin === ${originLit} && typeof window.__agentFinderUpdate === "function") ` +
        `&& window.__agentFinderUpdate(${JSON.stringify(snapshot)}, ${JSON.stringify(pageCtx.docToken)})`,
      awaitPromise: false,
    });
    return true;
  } finally {
    session.close();
  }
}

export async function injectAppOnce(bundle, appCfg = APP_DESKTOP) {
  const proc = findMainProcess(appCfg);
  if (!proc) return { app: appCfg.name, running: false, port: null, injected: 0 };

  const cdpInfo = await probeAppCdpPort(proc.pid);
  if (!cdpInfo) return { app: appCfg.name, running: true, port: null, injected: 0 };

  const targets = await listCdpTargets(cdpInfo.port);
  const collectHistory = createProjectHistoryCollector();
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
        }).catch(() => {});
      }
    } catch {}
  }

  return { app: appCfg.name, running: true, port: cdpInfo.port, injected: count };
}

export class AgentFinderWatcher {
  constructor(bundle, appCfg = APP_DESKTOP) {
    this.appCfg = appCfg;
    this.bundle = bundle;
    this.stopped = false;
    this.lastRelaunch = 0;
    this.inFlight = new Set();
    this.injectedFingerprints = new Map();
    this.mainTargets = new Map();
    this.collectHistory = createProjectHistoryCollector();
    this.syncing = false;
    this.activePort = null;
    this.activePid = null;
    this.browserWs = null;
    this.browserSession = null;
  }

  stop() {
    this.stopped = true;
    this.closeBrowserConnection();
  }

  closeBrowserConnection() {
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
    this.syncing = true;
    try {
      for (const [targetId, entry] of Array.from(this.mainTargets.entries())) {
        if (this.stopped) break;
        try {
          await pushProjectHistoryToTarget(entry.wsUrl, this.collectHistory, {
            appMainPid: this.activePid,
            targetUrl: entry.url,
          });
        } catch {
          if (!this.injectedFingerprints.has(targetId)) {
            this.mainTargets.delete(targetId);
          }
        }
      }
    } finally {
      this.syncing = false;
    }
  }

  async handleTarget(target) {
    if (!target || !target.id) return;
    const cls = classifyTarget(target, this.appCfg);
    if (!cls) {
      this.injectedFingerprints.delete(target.id);
      this.mainTargets.delete(target.id);
      return;
    }

    const expectedFp = this.bundle.fingerprint;
    if (this.injectedFingerprints.get(target.id) === expectedFp) {
      const wsUrl = validateCdpWsUrl(
        target.webSocketDebuggerUrl || `ws://127.0.0.1:${this.activePort}/devtools/page/${target.id}`,
        this.activePort,
        '/devtools/page/'
      );
      if (wsUrl && isTrustedDesktopUiOrigin(target.url || '', this.activePid)) {
        this.mainTargets.set(target.id, { wsUrl, url: target.url || '' });
        this.syncHistory().catch(() => {});
      } else {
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
            if (isTrustedDesktopUiOrigin(target.url || '', this.activePid)) {
              this.mainTargets.set(target.id, { wsUrl, url: target.url || '' });
              this.syncHistory().catch(() => {});
            } else {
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
        this.injectedFingerprints.delete(id);
        this.mainTargets.delete(id);
      }
    }
    await Promise.all(targets.map((t) => this.handleTarget(t)));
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
          this.injectedFingerprints.delete(id);
          this.mainTargets.delete(id);
        }
        return;
      }
      if (msg.method === 'Target.targetCreated' || msg.method === 'Target.targetInfoChanged') {
        const info = msg.params?.targetInfo;
        if (!info || !info.targetId || IGNORED_TARGET_TYPES.has(info.type)) return;
        this.handleTarget({
          id: info.targetId,
          type: info.type,
          title: info.title || '',
          url: info.url || '',
        }).catch(() => {});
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
        const proc = findMainProcess(this.appCfg);
        if (!proc) {
          await sleep(3000);
          continue;
        }

        if (!hasDebugPortFlag(proc)) {
          if (Date.now() - this.lastRelaunch > RELAUNCH_COOLDOWN_MS) {
            const relaunched = await relaunchAppWithDebugPort(this.appCfg, proc.pid);
            if (relaunched) {
              this.lastRelaunch = Date.now();
              await sleep(7000);
            } else {
              await sleep(5000);
            }
            continue;
          }
          await sleep(3000);
          continue;
        }

        const cdpInfo = await probeAppCdpPort(proc.pid);
        if (!cdpInfo) {
          await sleep(1500);
          continue;
        }

        await this.attachBrowser(proc.pid, cdpInfo);
      } catch (err) {
        console.error(`[agent-finder] Watcher error: ${err?.message || err}`);
        this.closeBrowserConnection();
      }
      await sleep(2000);
    }
  }
}
