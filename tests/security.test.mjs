import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { APP_DESKTOP, findMainProcess, hasDebugPortFlag, isPidDescendantOf, parseListeningPorts, parsePsOutput, readProcessTable } from '../src/adapters/antigravity/apps.mjs';
import { isTrustedDesktopUiOrigin, waitForProcessExit } from '../src/adapters/antigravity/cdp-daemon.mjs';
import {
  acquireRelaunchLock,
  DEFAULT_RELAUNCH_LOCK_TTL_MS,
  getRelaunchLockPath,
  releaseRelaunchLock,
} from '../src/adapters/antigravity/relaunch-lock.mjs';
import { buildInjectionPayload, classifyTarget, isMainTargetUrl, validateCdpWsUrl } from '../src/adapters/antigravity/targets.mjs';

test('validateCdpWsUrl enforces loopback, matching port, ws protocol, and path prefix', () => {
  assert.equal(
    validateCdpWsUrl('ws://127.0.0.1:9222/devtools/page/ABC', 9222, '/devtools/page/'),
    'ws://127.0.0.1:9222/devtools/page/ABC'
  );
  assert.equal(validateCdpWsUrl('ws://evil.com:9222/devtools/page/ABC', 9222, '/devtools/page/'), null);
  assert.equal(validateCdpWsUrl('ws://127.0.0.1:9999/devtools/page/ABC', 9222, '/devtools/page/'), null);
  assert.equal(validateCdpWsUrl('wss://127.0.0.1:9222/devtools/page/ABC', 9222, '/devtools/page/'), null);
  assert.equal(validateCdpWsUrl('ws://user:pass@127.0.0.1:9222/devtools/page/ABC', 9222, '/devtools/page/'), null);
  assert.equal(validateCdpWsUrl('ws://127.0.0.1:9222/other/ABC', 9222, '/devtools/page/'), null);
});

test('classifyTarget only accepts Antigravity Desktop main pages', () => {
  assert.equal(isMainTargetUrl('data:text/html,<title>Antigravity</title>', APP_DESKTOP), true);
  assert.equal(isMainTargetUrl('http://127.0.0.1:54321/c/conv-1', APP_DESKTOP), true);
  assert.equal(isMainTargetUrl('https://localhost:54321/', APP_DESKTOP), true);
  assert.equal(isMainTargetUrl('https://example.com/', APP_DESKTOP), false);
  assert.equal(isMainTargetUrl('http://user@127.0.0.1:54321/', APP_DESKTOP), false);

  assert.deepEqual(
    classifyTarget({ id: 't1', type: 'page', url: 'http://127.0.0.1:54321/c/1' }, APP_DESKTOP),
    { kind: 'main' }
  );
  assert.equal(
    classifyTarget({ id: 't2', type: 'iframe', url: 'http://127.0.0.1:54321/' }, APP_DESKTOP),
    null
  );
  assert.equal(
    classifyTarget({ id: 't3', type: 'service_worker', url: 'http://127.0.0.1:54321/sw.js' }, APP_DESKTOP),
    null
  );
});

test('buildInjectionPayload sets isolated agent-finder fingerprint global', () => {
  const payload = buildInjectionPayload({ kind: 'main' }, 'console.log(1);', { fingerprint: 'af-ag-abc' });
  assert.match(payload, /window\.__agentFinderRequestedFingerprint = "af-ag-abc";/);
  assert.ok(!payload.includes('__agZh'));
});

test('findMainProcess ignores helper and agent-finder processes', () => {
  const table = parsePsOutput([
    '100 1 /Applications/Antigravity.app/Contents/MacOS/Antigravity --remote-debugging-port=0',
    '101 100 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --type=renderer',
    '102 1 node /Users/test/agent-finder/mac/bin/agent-finder.js --watch /Applications/Antigravity.app/Contents/MacOS/Antigravity',
    '103 1 node /Users/test/agy-plus/mac/bin/antigravity-zh-patch.js --watch',
  ].join('\n'));
  const main = findMainProcess(APP_DESKTOP, table);
  assert.equal(main?.pid, 100);
  assert.equal(hasDebugPortFlag(main), true);
  assert.equal(isPidDescendantOf(101, 100, table), true);
  assert.equal(isPidDescendantOf(102, 100, table), false);
});

test('parseListeningPorts extracts loopback IPv4 and IPv6 ports', () => {
  const ports = parseListeningPorts([
    'Antigravi 100 tang 22u IPv4 0x0 0t0 TCP 127.0.0.1:51234 (LISTEN)',
    'Antigravi 100 tang 23u IPv6 0x0 0t0 TCP [::1]:51235 (LISTEN)',
    'Antigravi 100 tang 24u IPv4 0x0 0t0 TCP 0.0.0.0:9999 (LISTEN)',
  ].join('\n'));
  assert.deepEqual(ports, [51234, 51235]);
});

test('isTrustedDesktopUiOrigin verifies process ownership of loopback UI port', () => {
  const processTable = [
    { pid: 500, ppid: 1, command: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' },
    { pid: 501, ppid: 500, command: 'agy server' },
    { pid: 999, ppid: 1, command: 'other-local-app' },
  ];
  assert.equal(
    isTrustedDesktopUiOrigin('http://127.0.0.1:5555/c/abc', 500, { listeningPids: [501], processTable }),
    true
  );
  assert.equal(
    isTrustedDesktopUiOrigin('http://127.0.0.1:5555/c/abc', 500, { listeningPids: [999], processTable }),
    false
  );
  assert.equal(
    isTrustedDesktopUiOrigin('https://evil.example/c/abc', 500, { listeningPids: [501], processTable }),
    false
  );
});

test('relaunch-lock provides mutual exclusion, covers full exit wait, serializes stale reclaim, and scopes by app', (t) => {
  assert.ok(DEFAULT_RELAUNCH_LOCK_TTL_MS >= 45000);
  assert.notEqual(getRelaunchLockPath('desktop'), getRelaunchLockPath('ide'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-lock-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'relaunch.lock');

  const first = acquireRelaunchLock(lockPath, DEFAULT_RELAUNCH_LOCK_TTL_MS, { pid: process.pid, now: 1000 });
  assert.equal(first.acquired, true);

  // Active lock blocks concurrent acquire even at 26s (> 21s max relaunch wait)
  const blocked = acquireRelaunchLock(lockPath, DEFAULT_RELAUNCH_LOCK_TTL_MS, { pid: process.pid, now: 26000 });
  assert.equal(blocked.acquired, false);

  // Negative clock delta (rival wrote newer ts after our `now`) must NOT steal the lock
  const skewBlocked = acquireRelaunchLock(lockPath, DEFAULT_RELAUNCH_LOCK_TTL_MS, { pid: process.pid, now: 500 });
  assert.equal(skewBlocked.acquired, false);

  // Concurrent stale reclaim is serialized by .reap directory mutex
  const reaperDir = `${lockPath}.reap`;
  fs.mkdirSync(reaperDir);
  const raceBlocked = acquireRelaunchLock(lockPath, 10000, { pid: process.pid, now: 20000 });
  assert.equal(raceBlocked.acquired, false);
  fs.rmdirSync(reaperDir);

  // Expired TTL recovers cleanly after reaper clears
  const recoveredTtl = acquireRelaunchLock(lockPath, 10000, { pid: process.pid, now: 20000 });
  assert.equal(recoveredTtl.acquired, true);

  // Release removes only matching holder
  assert.equal(releaseRelaunchLock(first), false);
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(releaseRelaunchLock(recoveredTtl), true);
  assert.equal(fs.existsSync(lockPath), false);

  // Dead PID lock recovers immediately
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, ts: 20000 }), 'utf8');
  const recoveredDead = acquireRelaunchLock(lockPath, DEFAULT_RELAUNCH_LOCK_TTL_MS, { pid: process.pid, now: 21000 });
  assert.equal(recoveredDead.acquired, true);
  assert.equal(releaseRelaunchLock(recoveredDead), true);
});

test('readProcessTable scopes to current UID and waitForProcessExit distinguishes EPERM from ESRCH', async () => {
  const procs = readProcessTable();
  assert.ok(Array.isArray(procs) && procs.length > 0, 'current-user process table should be readable');
  assert.ok(procs.some((p) => p.pid === process.pid), 'should include current test process');

  const esrchExited = await waitForProcessExit(12345, 500, () => {
    const err = new Error('No such process');
    err.code = 'ESRCH';
    throw err;
  });
  assert.equal(esrchExited, true, 'ESRCH must be treated as exited');

  const epermExited = await waitForProcessExit(12345, 500, () => {
    const err = new Error('Operation not permitted');
    err.code = 'EPERM';
    throw err;
  });
  assert.equal(epermExited, false, 'EPERM must NOT be mistaken for process exit');
});
