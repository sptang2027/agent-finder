/**
 * Cross-process cold-start relaunch coordination lock.
 * Shared protocol with AGY Plus (`antigravity-cdp-relaunch-<appId>.lock`) so running
 * both daemons simultaneously never relaunches the same app twice.
 *
 * Design notes:
 * - Default TTL is 45s (> 21s max quit/exit wait + launch buffer).
 * - Stale-lock reclamation is serialized via an atomic `${lockPath}.reap` directory
 *   with double-checked staleness to eliminate unlink/create TOCTOU races.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_RELAUNCH_LOCK_TTL_MS = 45000;

export function getRelaunchLockPath(appId = 'desktop') {
  const safeId = String(appId || 'desktop').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'desktop';
  if (safeId === 'codex' || safeId === 'dsh') {
    return path.join(os.tmpdir(), `agent-cdp-relaunch-${safeId}.lock`);
  }
  return path.join(os.tmpdir(), `antigravity-cdp-relaunch-${safeId}.lock`);
}

export const DEFAULT_RELAUNCH_LOCK_PATH = getRelaunchLockPath('desktop');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readLockInfo(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    const ts = Number(parsed?.ts);
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
      ts: Number.isFinite(ts) ? ts : 0,
    };
  } catch {
    return null;
  }
}

function isLockStale(lockPath, now, ttlMs, isPidAliveFn = isPidAlive) {
  const existing = readLockInfo(lockPath);
  if (existing) {
    // Another process may write a slightly newer ts after our `now` snapshot;
    // a negative delta means the lock is fresh and must NOT be treated as expired.
    const withinTtl = now - existing.ts < ttlMs;
    return { stale: !withinTtl || !isPidAliveFn(existing.pid), holder: existing };
  }
  try {
    const stat = fs.statSync(lockPath);
    return { stale: now - stat.mtimeMs >= ttlMs, holder: null };
  } catch (err) {
    if (err?.code === 'ENOENT') return { stale: true, holder: null, missing: true };
    return { stale: false, holder: null };
  }
}

function tryCreateLock(lockPath, pid, now) {
  const fd = fs.openSync(lockPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid, ts: now }), 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return { acquired: true, lockPath, pid, ts: now };
}

export function acquireRelaunchLock(
  lockPath = DEFAULT_RELAUNCH_LOCK_PATH,
  ttlMs = DEFAULT_RELAUNCH_LOCK_TTL_MS,
  { pid = process.pid, now = Date.now(), isPidAliveFn = isPidAlive } = {}
) {
  const effectiveTtl =
    Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_RELAUNCH_LOCK_TTL_MS;
  const checkStale = () => isLockStale(lockPath, now, effectiveTtl, isPidAliveFn);

  try {
    return tryCreateLock(lockPath, pid, now);
  } catch (err) {
    if (err?.code !== 'EEXIST') {
      return { acquired: false, lockPath, error: err };
    }
  }

  const initial = checkStale();
  if (!initial.stale) {
    return { acquired: false, lockPath, holder: initial.holder };
  }

  const reaperDir = `${lockPath}.reap`;
  let reaperAcquired = false;
  try {
    fs.mkdirSync(reaperDir, { mode: 0o700 });
    reaperAcquired = true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      try {
        const stat = fs.statSync(reaperDir);
        if (now - stat.mtimeMs >= effectiveTtl) {
          fs.rmdirSync(reaperDir);
          fs.mkdirSync(reaperDir, { mode: 0o700 });
          reaperAcquired = true;
        }
      } catch {}
    }
    if (!reaperAcquired) {
      return { acquired: false, lockPath, holder: initial.holder };
    }
  }

  try {
    const recheck = checkStale();
    if (!recheck.stale) {
      return { acquired: false, lockPath, holder: recheck.holder };
    }
    if (!recheck.missing) {
      try {
        fs.unlinkSync(lockPath);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          return { acquired: false, lockPath, error: err };
        }
      }
    }
    try {
      return tryCreateLock(lockPath, pid, now);
    } catch (err) {
      return { acquired: false, lockPath, error: err };
    }
  } finally {
    try {
      fs.rmdirSync(reaperDir);
    } catch {}
  }
}

export function releaseRelaunchLock(handle) {
  if (!handle || !handle.acquired || !handle.lockPath) return false;
  try {
    const current = readLockInfo(handle.lockPath);
    if (current && current.pid === handle.pid && current.ts === handle.ts) {
      fs.unlinkSync(handle.lockPath);
      return true;
    }
  } catch {}
  return false;
}
