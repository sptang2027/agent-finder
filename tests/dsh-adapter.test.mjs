import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { buildArtifacts } from '../tools/build.mjs';
import { parsePsOutput } from '../src/adapters/antigravity/apps.mjs';
import {
  AgentFinderWatcher,
  injectAppOnce,
  isTrustedDesktopUiOrigin,
  isVerifiedAppProcess,
  pushProjectHistoryToTarget,
  relaunchAppWithDebugPort,
} from '../src/adapters/antigravity/cdp-daemon.mjs';
import { getRelaunchLockPath } from '../src/adapters/antigravity/relaunch-lock.mjs';
import { buildInjectionPayload, classifyTarget, isMainTargetUrl } from '../src/adapters/antigravity/targets.mjs';
import {
  APP_DSH,
  extractDshAppBundlePath,
  findDshAppBundle,
  findDshMainProcess,
  getDshDevToolsActivePortPath,
  isAllowedDshInstallPath,
  isDshAppBundle,
  isDshMainProcessCommand,
  isVerifiedDshProcess,
  probeDshCdpPort,
  readDevToolsActivePort,
} from '../src/adapters/dsh/app.mjs';
import { createDshHistoryCollector, splitZstdFrames } from '../src/adapters/dsh/history-collector.mjs';

const hasZstd = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';
const zstdOpt = hasZstd ? {} : { skip: 'zlib.zstdCompressSync unavailable' };

function makeTempDir(t, prefix = 'af-dsh-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeMultiFrameZstdJsonl(filePath, groups) {
  const frames = groups.map((lines) => {
    const payload = `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
    return zlib.zstdCompressSync(Buffer.from(payload, 'utf8'));
  });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat(frames));
}

test('DSH bundle detection verifies com.deepseek.dsh Bundle ID and rejects mismatched apps', (t) => {
  const dir = makeTempDir(t);
  const validApp = path.join(dir, 'DeepSeek Harness.app');
  fs.mkdirSync(path.join(validApp, 'Contents'), { recursive: true });
  fs.writeFileSync(
    path.join(validApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.deepseek.dsh</string></dict></plist>',
    'utf8'
  );
  assert.equal(isDshAppBundle(validApp), true);
  assert.equal(findDshAppBundle(validApp), validApp);

  const wrongApp = path.join(dir, 'Fake.app');
  fs.mkdirSync(path.join(wrongApp, 'Contents'), { recursive: true });
  fs.writeFileSync(
    path.join(wrongApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.other.app</string></dict></plist>',
    'utf8'
  );
  assert.equal(isDshAppBundle(wrongApp), false);
});

test('DSH main process matcher handles space-containing path and rejects sdk-runtime/lldb/vim/Helper/--type=', () => {
  assert.equal(
    isDshMainProcessCommand('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'),
    true
  );
  assert.equal(
    isDshMainProcessCommand(
      '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --remote-debugging-port=0'
    ),
    true
  );
  assert.equal(
    isDshMainProcessCommand(
      '/Users/tang/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --foo=1'
    ),
    true
  );

  const rejected = [
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/bin/deepseek-harness-sdk-runtime',
    '/Users/tang/.dsh/bin/deepseek-harness-sdk-runtime --stdio',
    'lldb /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    '/usr/bin/lldb /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    'vim /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    '/usr/bin/vim /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    '/Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper.app/Contents/MacOS/DeepSeek Harness Helper --type=renderer',
    '/Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper (GPU).app/Contents/MacOS/DeepSeek Harness Helper (GPU)',
    '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --type=utility',
    '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness-extra',
    'node /Users/tang/agent-finder/mac/bin/agent-finder.js /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    '/usr/bin/env FOO=1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
  ];
  for (const cmd of rejected) {
    assert.equal(isDshMainProcessCommand(cmd), false, `should reject: ${cmd}`);
  }

  const table = parsePsOutput(
    [
      '301 1 /Applications/DeepSeek Harness.app/Contents/Resources/bin/deepseek-harness-sdk-runtime',
      '302 1 lldb /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      '303 1 /Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper.app/Contents/MacOS/DeepSeek Harness Helper --type=renderer',
      '304 1 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --remote-debugging-port=0',
    ].join('\n')
  );
  const proc = findDshMainProcess(table);
  assert.equal(proc?.pid, 304);
});

test('probeDshCdpPort reads @deepseek-ai/dsh-desktop/DevToolsActivePort with PID check and falls back to lsof', async (t) => {
  assert.equal(
    getDshDevToolsActivePortPath('/Users/demo'),
    path.join('/Users/demo', 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop', 'DevToolsActivePort')
  );

  const dir = makeTempDir(t);
  const portFile = path.join(dir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, '61234\n/devtools/browser/dsh-uuid-1\n', 'utf8');
  assert.deepEqual(readDevToolsActivePort(portFile), {
    port: 61234,
    browserPath: '/devtools/browser/dsh-uuid-1',
  });

  const processTable = [
    {
      pid: 600,
      ppid: 1,
      command: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --remote-debugging-port=0',
    },
    { pid: 601, ppid: 600, command: 'DeepSeek Harness Helper' },
    { pid: 999, ppid: 1, command: 'unrelated-daemon' },
  ];

  const hit = await probeDshCdpPort(600, {
    portFilePath: portFile,
    processTable,
    findPidsListeningOnPortFn: (port) => (port === 61234 ? [601] : []),
    listProcessListeningPortsFn: () => [61234, 61999],
    fetchLoopbackJsonFn: async (port, endpoint) => {
      assert.equal(port, 61234);
      assert.equal(endpoint, '/json/version');
      return { webSocketDebuggerUrl: 'ws://127.0.0.1:61234/devtools/browser/dsh-uuid-1' };
    },
  });
  assert.deepEqual(hit, {
    port: 61234,
    browserWsUrl: 'ws://127.0.0.1:61234/devtools/browser/dsh-uuid-1',
    source: 'devtools-active-port',
  });

  // Unrelated PID on DevToolsActivePort -> rejected, falls back to lsof
  const fallback = await probeDshCdpPort(600, {
    portFilePath: portFile,
    processTable,
    findPidsListeningOnPortFn: (port) => (port === 61234 ? [999] : [600]),
    listProcessListeningPortsFn: () => [62444],
    fetchLoopbackJsonFn: async (port) => ({
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/lsof-dsh`,
    }),
  });
  assert.deepEqual(fallback, {
    port: 62444,
    browserWsUrl: 'ws://127.0.0.1:62444/devtools/browser/lsof-dsh',
    source: 'lsof',
  });
});

test('Shared relaunch lock agent-cdp-relaunch-dsh.lock & DSH graceful quit NEVER sends SIGTERM', async (t) => {
  assert.equal(getRelaunchLockPath('dsh'), path.join(os.tmpdir(), 'agent-cdp-relaunch-dsh.lock'));

  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'agent-cdp-relaunch-dsh.lock');

  // Case 1: AppleScript quit fails -> no SIGTERM, no relaunch, lock released
  const calls1 = [];
  let spawned1 = 0;
  const resFail = await relaunchAppWithDebugPort(APP_DSH, 700, {
    lockPath,
    findAppBundleFn: () => '/Applications/DeepSeek Harness.app',
    findMainProcessFn: () => ({
      pid: 700,
      ppid: 1,
      command: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    }),
    execFileSyncFn: (bin, args) => {
      calls1.push([bin, ...args]);
      if (bin === '/usr/bin/osascript') throw new Error('Quit cancelled');
    },
    waitForProcessExitFn: async () => false,
    spawnFn: () => {
      spawned1 += 1;
      return { unref() {} };
    },
    logErr: () => {},
  });
  assert.deepEqual(resFail, { relaunched: false, reason: 'quit-failed' });
  assert.equal(spawned1, 0);
  assert.equal(calls1.some((c) => c[0] === '/bin/kill'), false, 'DSH must never receive SIGTERM');
  assert.equal(fs.existsSync(lockPath), false, 'lock must be released on failure');

  // Case 2: AppleScript succeeds but exit times out -> still NO SIGTERM
  const calls2 = [];
  let spawned2 = 0;
  const resTimeout = await relaunchAppWithDebugPort(APP_DSH, 701, {
    lockPath,
    findAppBundleFn: () => '/Applications/DeepSeek Harness.app',
    findMainProcessFn: () => ({
      pid: 701,
      ppid: 1,
      command: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    }),
    execFileSyncFn: (bin, args) => {
      calls2.push([bin, ...args]);
    },
    waitForProcessExitFn: async () => false,
    spawnFn: () => {
      spawned2 += 1;
      return { unref() {} };
    },
    logErr: () => {},
  });
  assert.deepEqual(resTimeout, { relaunched: false, reason: 'quit-failed' });
  assert.equal(spawned2, 0);
  assert.equal(calls2.some((c) => c[0] === '/bin/kill'), false, 'DSH must never receive SIGTERM on timeout');

  // Case 3: Graceful quit succeeds -> relaunches with --remote-debugging-port=0
  let spawnedCmd = null;
  const resOk = await relaunchAppWithDebugPort(APP_DSH, 702, {
    lockPath,
    findAppBundleFn: () => '/Applications/DeepSeek Harness.app',
    findMainProcessFn: () => ({
      pid: 702,
      ppid: 1,
      command: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    }),
    execFileSyncFn: () => {},
    waitForProcessExitFn: async () => true,
    spawnFn: (bin, args, opts) => {
      spawnedCmd = { bin, args, hasElectronRunAsNode: 'ELECTRON_RUN_AS_NODE' in (opts?.env || {}) };
      return { unref() {} };
    },
    logErr: () => {},
  });
  assert.deepEqual(resOk, { relaunched: true, reason: 'ok' });
  assert.deepEqual(spawnedCmd, {
    bin: '/usr/bin/open',
    args: ['-a', '/Applications/DeepSeek Harness.app', '--args', '--remote-debugging-port=0'],
    hasElectronRunAsNode: false,
  });
});

test('DSH target allowlist & runtime origin guard strictly allow dsh-app://app/ and block external origins', async (t) => {
  assert.equal(new URL('dsh-app://app/').origin, 'null');
  assert.equal(isMainTargetUrl('dsh-app://app/', APP_DSH), true);
  assert.equal(isMainTargetUrl('dsh-app://app/session/session-123', APP_DSH), true);
  assert.equal(isMainTargetUrl('dsh-app://evil/', APP_DSH), false);
  assert.equal(isMainTargetUrl('https://deepseek.com/', APP_DSH), false);
  assert.equal(isMainTargetUrl('app://-/index.html', APP_DSH), false);
  assert.equal(isMainTargetUrl('http://127.0.0.1:61234/', APP_DSH), false);
  assert.deepEqual(classifyTarget({ id: 'dsh1', type: 'page', url: 'dsh-app://app/' }, APP_DSH), {
    kind: 'main',
    appId: 'dsh',
  });
  assert.equal(classifyTarget({ id: 'dsh2', type: 'page', url: 'https://example.com/' }, APP_DSH), null);

  assert.equal(isTrustedDesktopUiOrigin('dsh-app://app/', 600, { appId: 'dsh' }), true);
  assert.equal(isTrustedDesktopUiOrigin('https://example.com/', 600, { appId: 'dsh' }), false);

  const runGuard = (payload, locationObj) => {
    const win = { location: locationObj };
    const sandbox = { window: win, location: locationObj, __ran: false };
    vm.runInNewContext(payload, sandbox);
    return { ran: sandbox.__ran, fp: win.__agentFinderRequestedFingerprint };
  };

  const dshPayload = buildInjectionPayload({ kind: 'main', appId: 'dsh' }, '__ran = true;', {
    fingerprint: 'af-dsh-test',
  });
  assert.deepEqual(runGuard(dshPayload, { protocol: 'dsh-app:', hostname: 'app' }), {
    ran: true,
    fp: 'af-dsh-test',
  });
  for (const blockedLoc of [
    { protocol: 'dsh-app:', hostname: 'evil' },
    { protocol: 'https:', hostname: 'deepseek.com' },
    { protocol: 'https:', hostname: 'example.com' },
    { protocol: 'app:', hostname: '-' },
    { protocol: 'http:', hostname: '127.0.0.1' },
    { protocol: 'file:', hostname: '' },
  ]) {
    assert.deepEqual(runGuard(dshPayload, blockedLoc), { ran: false, fp: undefined });
  }

  // pushProjectHistoryToTarget checks protocol/hostname (not broken origin === "null")
  const originalWebSocket = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });
  const expressions = [];
  class FakeDshWs extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const { id, params } = JSON.parse(raw);
      expressions.push(params.expression);
      const result = params.expression.includes('__agentFinderReadPageContext')
        ? {
            result: {
              value: JSON.stringify({
                hasComposer: true,
                enabled: true,
                docToken: 'dsh-tok',
                conversationId: 'session-cur-1',
                historyRevision: '',
                currentHistoryRevision: '',
              }),
            },
          }
        : {};
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
    }
    close() {}
  }
  globalThis.WebSocket = FakeDshWs;

  const pushed = await pushProjectHistoryToTarget(
    'ws://127.0.0.1:61234/devtools/page/D1',
    async () => ({ status: 'ok', revision: 'r1', items: [] }),
    { appMainPid: 600, targetUrl: 'dsh-app://app/', appId: 'dsh' }
  );
  assert.equal(pushed, true);
  assert.match(expressions[0], /location\.protocol === "dsh-app:" && location\.hostname === "app"/);
  assert.match(expressions[1], /__agentFinderUpdate/);
});

test('DSH history collector reads multi-frame zstd session.v4.jsonl.zstd strictly read-only with caching and graceful degradation', zstdOpt, (t) => {
  const dir = makeTempDir(t);
  const sessionsDir = path.join(dir, 'sessions');

  // Session 1 (current) in workspace A — multi-frame concatenated zstd (real DSH format)
  const curFile = path.join(sessionsDir, '--Users-demo-projA--', 'session-cur-1', 'session.v4.jsonl.zstd');
  writeMultiFrameZstdJsonl(curFile, [
    [{ type: 'session', version: 4, id: 'session-cur-1', createdAt: 1798000001000, cwd: '/Users/demo/projA' }],
    [
      {
        type: 'user/message',
        seq: 1,
        time: 1798000002000,
        data: {
          id: 'u-sys',
          source: { kind: 'agent-instructions' },
          content: [{ type: 'text', text: 'System injected AGENTS instructions should be ignored' }],
        },
      },
      {
        type: 'user/message',
        seq: 2,
        time: 1798000003000,
        data: {
          id: 'u-1',
          source: { kind: 'user' },
          content: [
            { type: 'image', attachment: { name: 'arch-diagram.png', mediaType: 'image/png' } },
            { type: 'text', text: '压缩前的原始提问 https://dsh.local/spec' },
          ],
        },
      },
      { type: 'session/title', seq: 3, time: 1798000004000, data: { title: '草稿标题' } },
      { type: 'session/title', seq: 4, time: 1798000005000, data: { title: '最终精炼标题' } },
    ],
    [
      {
        type: 'user/message',
        seq: 5,
        time: 1798000006000,
        data: {
          id: 'u-cp',
          source: { kind: 'compact-checkpoint' },
          content: [{ type: 'text', text: 'Checkpoint summary' }],
        },
      },
      {
        type: 'assistant/message',
        seq: 6,
        time: 1798000007000,
        data: {
          id: 'a-1',
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'Internal chain of thought should be ignored' },
              { type: 'tool-call', name: 'read_file' },
              { type: 'text', text: '压缩后的最终答复，附带 report.pdf' },
            ],
          },
        },
      },
    ],
  ]);

  assert.equal(splitZstdFrames(fs.readFileSync(curFile)).length, 3);

  // Session 2 (sibling in same workspace A) — single-frame zstd with oversized text
  const sibFile = path.join(sessionsDir, '--Users-demo-projA--', 'session-sib-2', 'session.v4.jsonl.zstd');
  writeMultiFrameZstdJsonl(sibFile, [
    [
      { type: 'session', version: 4, id: 'session-sib-2', createdAt: 1797000001000, cwd: '/Users/demo/projA' },
      { type: 'session/title', seq: 1, time: 1797000002000, data: { title: '同项目历史会话' } },
      {
        type: 'user/message',
        seq: 2,
        time: 1797000003000,
        data: { id: 'u-sib', source: { kind: 'user' }, content: [{ type: 'text', text: '同项目跨对话检索关键词' }] },
      },
      {
        type: 'assistant/message',
        seq: 3,
        time: 1797000004000,
        data: {
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `超长历史回答 ${'Z'.repeat(10000)}` }],
          },
        },
      },
    ],
  ]);

  // Session 3 (different workspace B -> must be isolated when querying projA)
  const otherFile = path.join(sessionsDir, '--Users-demo-projB--', 'session-other-3', 'session.v4.jsonl.zstd');
  writeMultiFrameZstdJsonl(otherFile, [
    [
      { type: 'session', version: 4, id: 'session-other-3', createdAt: 1798500001000, cwd: '/Users/demo/projB' },
      {
        type: 'user/message',
        seq: 1,
        time: 1798500002000,
        data: { id: 'u-other', source: { kind: 'user' }, content: [{ type: 'text', text: '别的项目不该混入' }] },
      },
    ],
  ]);

  let decompressCalls = 0;
  const countingDecompress = (buf, opts) => {
    decompressCalls += 1;
    return zlib.zstdDecompressSync(buf, opts);
  };

  const collect = createDshHistoryCollector({
    dshDir: dir,
    sessionsDir,
    zstdDecompressSyncFn: countingDecompress,
  });

  const first = collect({ conversationId: 'session-cur-1' });
  assert.equal(first.status, 'ok');
  assert.equal(first.projectKey, 'dir:/Users/demo/projA');
  assert.equal(first.projectLabel, 'projA');
  assert.equal(first.conversationCount, 1);
  assert.equal(first.items.every((it) => it.conversationId === 'session-sib-2'), true);
  assert.equal(first.items[0].convTitle, '同项目历史会话');
  assert.ok(first.items.some((it) => it.text.includes('同项目跨对话检索关键词')));
  assert.ok(first.items.some((it) => it.text.startsWith('超长历史回答') && it.text.length <= 2000));

  // Current session items: system prompt & reasoning filtered out, compaction tracked
  assert.equal(first.current.status, 'ok');
  assert.equal(first.current.compactedCount, 1);
  assert.equal(first.current.itemCount, 2);
  assert.equal(first.current.items[0].role, 'user');
  assert.equal(first.current.items[0].beforeCompact, true);
  assert.deepEqual(first.current.items[0].urls, ['https://dsh.local/spec']);
  assert.deepEqual(first.current.items[0].attachments, [{ name: 'arch-diagram.png', mimeType: 'image/png' }]);
  assert.equal(first.current.items[1].role, 'assistant');
  assert.equal(first.current.items[1].beforeCompact, false);
  assert.equal(first.current.items[1].text, '压缩后的最终答复，附带 report.pdf');
  assert.deepEqual(first.current.items[1].attachments, [{ name: 'report.pdf', mimeType: 'application/pdf' }]);

  // Incremental mtimeMs + size cache -> 0 re-decompressions when unchanged
  const callsAfterFirst = decompressCalls;
  const second = collect({
    conversationId: 'session-cur-1',
    knownRevision: first.revision,
    currentKnownRevision: first.current.revision,
  });
  assert.equal(second.unchanged, true);
  assert.equal(second.current.unchanged, true);
  assert.equal(decompressCalls, callsAfterFirst, 'unchanged zstd files must hit incremental cache');

  // Empty conversationId lists recent sessions across workspaces
  const homeRes = collect({ conversationId: null });
  assert.equal(homeRes.status, 'ok');
  assert.equal(homeRes.projectKey, 'dsh:all');
  assert.equal(homeRes.conversationCount, 3);

  // Graceful degradation when Node lacks zlib.zstdDecompressSync
  const degradedCollect = createDshHistoryCollector({
    dshDir: dir,
    sessionsDir,
    zstdDecompressSyncFn: null,
  });
  const degraded = degradedCollect({ conversationId: 'session-cur-1' });
  assert.equal(degraded.status, 'unavailable');
  assert.deepEqual(degraded.items, []);
});

test('DSH built overlay sets data-text-interaction-exclude="true" on all own roots, mounts dock, parses DSH DOM, jumps sessions & links agent-mark', async (t) => {
  const built = buildArtifacts();
  assert.match(built.dshFingerprint, /^af-dsh-[0-9a-f]{12}$/);
  assert.doesNotThrow(() => new Function(built.dshOverlay));

  const storage = new Map();
  const timers = new Set();
  const copied = [];
  let sidebarClicked = false;
  let markDockNotifications = 0;

  class MiniEl {
    constructor(tag = 'div') {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.attrs = new Map();
      this.style = {};
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.listeners = new Map();
      this._text = '';
      this.value = '';
      this.cls = new Set();
      this.classList = {
        add: (...a) => a.forEach((x) => x && this.cls.add(x)),
        remove: (...a) => a.forEach((x) => this.cls.delete(x)),
        toggle: (x, f) => {
          const on = f === undefined ? !this.cls.has(x) : Boolean(f);
          if (on) this.cls.add(x);
          else this.cls.delete(x);
          return on;
        },
        contains: (x) => this.cls.has(x),
      };
    }
    get className() {
      return [...this.cls].join(' ');
    }
    set className(v) {
      this.cls = new Set(String(v || '').split(/\s+/).filter(Boolean));
    }
    get textContent() {
      if (this.children.length > 0 && !this._text) return this.children.map((c) => c.textContent).join('');
      return this._text;
    }
    set textContent(v) {
      this._text = String(v ?? '');
      if (v === '') this.children = [];
    }
    get innerText() {
      return this.textContent;
    }
    set innerHTML(v) {
      this._text = String(v ?? '');
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this.attrs.has(k);
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    appendChild(c) {
      if (c.parentElement) c.remove();
      c.parentElement = this;
      c.isConnected = true;
      this.children.push(c);
      return c;
    }
    insertBefore(c, ref) {
      if (c.parentElement) c.remove();
      c.parentElement = this;
      c.isConnected = true;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, c);
      else this.children.push(c);
      return c;
    }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.isConnected = false;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) {
      return sel.split(',').some((raw) => {
        const s = raw.trim();
        if (!s) return false;
        const tagAttr = s.match(/^([a-z0-9]+)\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/i);
        if (tagAttr) {
          if (this.tagName !== tagAttr[1].toUpperCase()) return false;
          if (tagAttr[3] === undefined) return this.attrs.has(tagAttr[2]);
          return this.getAttribute(tagAttr[2]) === tagAttr[3];
        }
        if (/^(?:\[[^\]]+\]){2,}$/.test(s)) {
          return (s.match(/\[[^\]]+\]/g) || []).every((chunk) => this.matches(chunk));
        }
        if (s.startsWith('[') && s.endsWith(']')) {
          const inner = s.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq === -1) return this.attrs.has(inner);
          const k = inner.slice(0, eq).trim();
          const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          return this.getAttribute(k) === v;
        }
        if (s.startsWith('.')) return this.classList.contains(s.slice(1));
        return this.tagName === s.toUpperCase();
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    getBoundingClientRect() {
      return { left: 100, top: 700, right: 600, bottom: 740, width: 500, height: 40 };
    }
    scrollIntoView() {}
    focus() {}
    click() {
      for (const fn of [...(this.listeners.get('click') || [])]) {
        fn({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
      }
    }
    dispatchContextMenu() {
      for (const fn of [...(this.listeners.get('contextmenu') || [])]) {
        fn({ type: 'contextmenu', target: this, preventDefault() {}, stopPropagation() {} });
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    attachShadow() {
      const sr = new MiniEl('shadow-root');
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }
  }

  const html = new MiniEl('html');
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  html.appendChild(head);
  html.appendChild(body);

  // Sidebar session button for cross-conversation jump
  const sidebarBtn = new MiniEl('button');
  sidebarBtn.setAttribute('data-session-id', 'session-target-99');
  sidebarBtn.addEventListener('click', () => {
    sidebarClicked = true;
  });
  body.appendChild(sidebarBtn);

  // DeepSeek Harness conversation DOM structure
  const scrollWrap = new MiniEl('div');
  scrollWrap.setAttribute('data-conversation-scroll', '1');
  scrollWrap.setAttribute('data-session-id', 'session-active-1');
  const contentWrap = new MiniEl('div');
  contentWrap.setAttribute('data-conversation-content', '1');
  const historyWrap = new MiniEl('div');
  historyWrap.setAttribute('data-chat-history', '1');
  const flowWrap = new MiniEl('div');
  flowWrap.setAttribute('data-chat-flow', '1');
  scrollWrap.appendChild(contentWrap);
  contentWrap.appendChild(historyWrap);
  historyWrap.appendChild(flowWrap);
  body.appendChild(scrollWrap);

  // User turn with data-chat-turn / data-chat-node-key / data-chat-flow-kind / data-text-interaction-source
  const userTurn = new MiniEl('div');
  userTurn.setAttribute('data-chat-turn', 'user');
  userTurn.setAttribute('data-chat-node-key', 'turn:1:user');
  const userFlow = new MiniEl('div');
  userFlow.setAttribute('data-chat-flow-kind', 'user');
  const userText = new MiniEl('div');
  userText.setAttribute('data-text-interaction-source', 'user');
  userText.textContent = 'DeepSeek Harness 第一条用户提问';
  userFlow.appendChild(userText);
  userTurn.appendChild(userFlow);
  flowWrap.appendChild(userTurn);

  // Hidden raw duplicate created by agent-mark -> must be skipped
  const hiddenWrap = new MiniEl('div');
  hiddenWrap.setAttribute('data-agent-mark-raw-hidden', '1');
  const hiddenSrc = new MiniEl('div');
  hiddenSrc.setAttribute('data-text-interaction-source', 'user');
  hiddenSrc.textContent = '不应重复收录的隐藏原文';
  hiddenWrap.appendChild(hiddenSrc);
  flowWrap.appendChild(hiddenWrap);

  // Assistant turn containing reasoning (must be skipped) + assistant text
  const aiTurn = new MiniEl('div');
  aiTurn.setAttribute('data-chat-turn', 'assistant');
  aiTurn.setAttribute('data-chat-node-key', 'turn:1:assistant');
  const reasoningFlow = new MiniEl('div');
  reasoningFlow.setAttribute('data-chat-flow-kind', 'reasoning');
  const reasoningSrc = new MiniEl('div');
  reasoningSrc.setAttribute('data-text-interaction-source', 'reasoning');
  reasoningSrc.textContent = '内部思考过程不应作为独立回复';
  reasoningFlow.appendChild(reasoningSrc);
  const aiFlow = new MiniEl('div');
  aiFlow.setAttribute('data-chat-flow-kind', 'assistant');
  const aiSrc = new MiniEl('div');
  aiSrc.setAttribute('data-text-interaction-source', 'assistant');
  aiSrc.textContent = 'DeepSeek Harness 助手回复正文';
  aiFlow.appendChild(aiSrc);
  aiTurn.appendChild(reasoningFlow);
  aiTurn.appendChild(aiFlow);
  flowWrap.appendChild(aiTurn);

  const win = {
    location: { protocol: 'dsh-app:', hostname: 'app', pathname: '/', search: '', hash: '' },
    navigator: {
      language: 'zh-CN',
      clipboard: { writeText: async (txt) => copied.push(txt) },
    },
    innerWidth: 1280,
    innerHeight: 800,
    __agentMarkBridge: {
      isPanelOpen: () => false,
      addExternalNote: () => true,
      notifyDockChange: () => {
        markDockNotifications += 1;
      },
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    matchMedia: () => ({ matches: false }),
  };
  win.window = win;
  win.self = win;
  win.top = win;

  const doc = {
    readyState: 'complete',
    documentElement: html,
    head,
    body,
    createElement: (tag) => new MiniEl(tag),
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };
  win.document = doc;

  const sandbox = {
    window: win,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    location: win.location,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      timers.add(id);
      return id;
    },
    clearInterval: (id) => {
      timers.delete(id);
      clearInterval(id);
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    console,
  };

  t.after(() => {
    win.__agentFinderCleanup?.();
    for (const id of timers) clearInterval(id);
  });

  vm.runInNewContext(built.dshOverlay, sandbox);
  assert.equal(win.__agentFinderInstalled, true);
  assert.equal(win.__agentFinderGetState().host, 'dsh');

  // 1) Without composer dock, trigger floats gracefully and carries data-text-interaction-exclude="true"
  const triggerFloat = body.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(triggerFloat);
  assert.equal(triggerFloat.getAttribute('data-ag-nav-floating'), '1');
  assert.equal(triggerFloat.getAttribute('data-text-interaction-exclude'), 'true');

  // 2) Rail & modal roots both carry data-text-interaction-exclude="true"
  const railHost = body.querySelector('[data-ag-nav-rail="1"]');
  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');
  assert.ok(railHost);
  assert.ok(modalHost);
  assert.equal(railHost.getAttribute('data-text-interaction-exclude'), 'true');
  assert.equal(modalHost.getAttribute('data-text-interaction-exclude'), 'true');

  // 3) Timeline has exactly 1 user tick (raw-hidden & reasoning skipped)
  const ticks = railHost.shadowRoot.querySelectorAll('.nav-tick');
  assert.equal(ticks.length, 1, 'should collect exactly 1 user turn and skip raw-hidden & reasoning');

  // 4) Right-click trigger opens context menu root with data-text-interaction-exclude="true"
  triggerFloat.dispatchContextMenu();
  const menuHost = body.querySelector('[data-ag-nav-menu="1"]');
  assert.ok(menuHost, 'right-click should mount standalone appearance menu');
  assert.equal(menuHost.getAttribute('data-text-interaction-exclude'), 'true');

  // 5) Add DSH composer dock ([data-slot="conversation.composer.dock"] + [data-composer-seat]) -> trigger snaps in
  const composerDock = new MiniEl('div');
  composerDock.setAttribute('data-slot', 'conversation.composer.dock');
  const composerSeat = new MiniEl('div');
  composerSeat.setAttribute('data-composer-seat', '1');
  const sendBtn = new MiniEl('button');
  composerSeat.appendChild(sendBtn);
  composerDock.appendChild(composerSeat);
  body.appendChild(composerDock);

  win.__agentFinderSetEnabled(true);
  const triggerDocked = composerSeat.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(triggerDocked, 'DSH trigger should dock into [data-composer-seat]');
  assert.equal(triggerDocked.parentElement, composerSeat);
  assert.equal(triggerDocked.getAttribute('data-text-interaction-exclude'), 'true');

  // 6) Cross-conversation history push -> click Open jumps via sidebar button, fallback copies when missing
  const ctx = win.__agentFinderReadPageContext();
  assert.equal(ctx.conversationId, 'session-active-1');
  assert.equal(ctx.hasComposer, true);
  assert.equal(
    win.__agentFinderUpdate(
      {
        conversationId: 'session-active-1',
        projectHistory: {
          status: 'ok',
          revision: 'dsh-rev-1',
          projectLabel: 'projA',
          itemCount: 1,
          items: [
            {
              id: 'session-target-99:u-1',
              conversationId: 'session-target-99',
              convTitle: '历史会话目标',
              role: 'user',
              text: '跨对话点击跳转目标内容',
              urls: [],
              attachments: [],
              timestampMs: Date.now(),
            },
          ],
        },
      },
      ctx.docToken
    ),
    true
  );

  // Close menu if open, then open search modal
  triggerDocked.click();
  if (!modalHost.shadowRoot.querySelector('.nav-modal-wrap')?.classList.contains('is-open')) {
    triggerDocked.click();
  }
  const tabBtns = modalHost.shadowRoot.querySelectorAll('.nav-tab-btn');
  tabBtns[1].click();
  const histCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
  assert.equal(histCards.length, 1);
  const actBtns = histCards[0].querySelectorAll('.nav-act-btn');
  assert.equal(actBtns[0].textContent, '打开');
  assert.ok(actBtns.some((b) => b.textContent === '加批注'), 'should expose Annotate via __agentMarkBridge');
  actBtns[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(sidebarClicked, true, 'clicking Open should click matching DSH sidebar session button');

  // Fallback copy when sidebar session entry is missing
  sidebarBtn.remove();
  triggerDocked.click();
  tabBtns[1].click();
  modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.ok(copied.includes('跨对话点击跳转目标内容'), 'fallback should copy text when sidebar button is absent');

  // 7) Cleanup clears all globals, timers, and notifies __agentMarkBridge
  const prevDockCount = markDockNotifications;
  win.__agentFinderCleanup();
  assert.equal(win.__agentFinderInstalled, undefined);
  assert.equal(timers.size, 0);
  assert.ok(markDockNotifications > prevDockCount);
});

test('DSH history collector preserves a single JSONL message split across 2 zstd frames (including multi-byte UTF-8 boundary)', zstdOpt, (t) => {
  const dir = makeTempDir(t, 'af-dsh-split-');
  const sessionsDir = path.join(dir, 'sessions');
  const splitFile = path.join(sessionsDir, '--Users-demo-split--', 'session-split-1', 'session.v4.jsonl.zstd');

  const metaLine = `${JSON.stringify({
    type: 'session',
    version: 4,
    id: 'session-split-1',
    createdAt: 1799000001000,
    cwd: '/Users/demo/split',
  })}\n`;
  const splitMsgJson = JSON.stringify({
    type: 'user/message',
    seq: 2,
    time: 1799000002000,
    data: {
      id: 'u-cross-frame',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '跨越两个 zstd 帧边界的完整中文消息内容，绝不能丢失！' }],
    },
  });
  const trailingNoNewlineJson = JSON.stringify({
    type: 'assistant/message',
    seq: 3,
    time: 1799000003000,
    data: {
      id: 'a-tail',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '末尾无换行符的残余消息也必须保留' }],
      },
    },
  });

  // Cut right inside a 3-byte Chinese UTF-8 character ("跨") across frame 1 and frame 2
  const rawBytes = Buffer.from(`${metaLine}${splitMsgJson}\n${trailingNoNewlineJson}`, 'utf8');
  const utf8TargetOffset = rawBytes.indexOf(Buffer.from('完整中文', 'utf8')) + 1;
  assert.ok(utf8TargetOffset > metaLine.length);

  const frame1 = zlib.zstdCompressSync(rawBytes.subarray(0, utf8TargetOffset));
  const frame2 = zlib.zstdCompressSync(rawBytes.subarray(utf8TargetOffset));
  fs.mkdirSync(path.dirname(splitFile), { recursive: true });
  fs.writeFileSync(splitFile, Buffer.concat([frame1, frame2]));

  assert.equal(splitZstdFrames(fs.readFileSync(splitFile)).length, 2);

  const collect = createDshHistoryCollector({ dshDir: dir, sessionsDir });
  const res = collect({ conversationId: 'session-split-1' });
  assert.equal(res.status, 'ok');
  assert.equal(res.current.status, 'ok');
  assert.equal(res.current.itemCount, 2);
  assert.equal(res.current.items[0].text, '跨越两个 zstd 帧边界的完整中文消息内容，绝不能丢失！');
  assert.equal(res.current.items[1].text, '末尾无换行符的残余消息也必须保留');
});

test('DSH process bundle verification strictly rejects ~/Downloads/DeepSeek Harness.app without fallback', async (t) => {
  const fakeHome = makeTempDir(t, 'af-dsh-home-');

  const validUserApp = path.join(fakeHome, 'Applications', 'DeepSeek Harness.app');
  fs.mkdirSync(path.join(validUserApp, 'Contents'), { recursive: true });
  fs.writeFileSync(
    path.join(validUserApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.deepseek.dsh</string></dict></plist>',
    'utf8'
  );

  const downloadsApp = path.join(fakeHome, 'Downloads', 'DeepSeek Harness.app');
  fs.mkdirSync(path.join(downloadsApp, 'Contents'), { recursive: true });
  fs.writeFileSync(
    path.join(downloadsApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.deepseek.dsh</string></dict></plist>',
    'utf8'
  );

  const downloadsProc = {
    pid: 910,
    ppid: 1,
    command: `${downloadsApp}/Contents/MacOS/DeepSeek Harness --remote-debugging-port=0`,
  };
  const validUserProc = {
    pid: 911,
    ppid: 1,
    command: `${validUserApp}/Contents/MacOS/DeepSeek Harness --remote-debugging-port=0`,
  };

  assert.equal(extractDshAppBundlePath(downloadsProc.command), downloadsApp);
  assert.equal(isAllowedDshInstallPath(downloadsApp, { homedir: fakeHome }), false);
  assert.equal(isVerifiedDshProcess(downloadsProc, { homedir: fakeHome }), false);
  assert.equal(isVerifiedAppProcess(APP_DSH, downloadsProc, { homedir: fakeHome }), false);

  assert.equal(isAllowedDshInstallPath(validUserApp, { homedir: fakeHome }), true);
  assert.equal(isVerifiedDshProcess(validUserProc, { homedir: fakeHome }), true);
  assert.equal(isVerifiedAppProcess(APP_DSH, validUserProc, { homedir: fakeHome }), true);

  let probed = 0;
  const res = await injectAppOnce(
    { overlay: '', fingerprint: 'af-dsh-test' },
    APP_DSH,
    {
      findMainProcess: () => downloadsProc,
      verifyProcess: (proc) => isVerifiedAppProcess(APP_DSH, proc, { homedir: fakeHome }),
      probeCdpPort: async () => {
        probed += 1;
        return { port: 61234, browserWsUrl: 'ws://127.0.0.1:61234/devtools/browser/fake' };
      },
    }
  );
  assert.equal(res.running, false);
  assert.equal(res.injected, 0);
  assert.equal(probed, 0);
});

test('DSH overlay never clicks external/content links on Open and prioritizes URL route over sidebar session IDs', async (t) => {
  const built = buildArtifacts();
  const storage = new Map();
  const timers = new Set();
  const copied = [];
  let evilContentClicked = 0;
  let internalContentClicked = 0;
  let evilExternalNavClicked = 0;

  class MiniEl {
    constructor(tag = 'div') {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.attrs = new Map();
      this.style = {};
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.listeners = new Map();
      this._text = '';
      this.value = '';
      this.cls = new Set();
      this.classList = {
        add: (...a) => a.forEach((x) => x && this.cls.add(x)),
        remove: (...a) => a.forEach((x) => this.cls.delete(x)),
        toggle: (x, f) => {
          const on = f === undefined ? !this.cls.has(x) : Boolean(f);
          if (on) this.cls.add(x);
          else this.cls.delete(x);
          return on;
        },
        contains: (x) => this.cls.has(x),
      };
    }
    get className() {
      return [...this.cls].join(' ');
    }
    set className(v) {
      this.cls = new Set(String(v || '').split(/\s+/).filter(Boolean));
    }
    get textContent() {
      if (this.children.length > 0 && !this._text) return this.children.map((c) => c.textContent).join('');
      return this._text;
    }
    set textContent(v) {
      this._text = String(v ?? '');
      if (v === '') this.children = [];
    }
    get innerText() {
      return this.textContent;
    }
    set innerHTML(v) {
      this._text = String(v ?? '');
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this.attrs.has(k);
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    appendChild(c) {
      if (c.parentElement) c.remove();
      c.parentElement = this;
      c.isConnected = true;
      this.children.push(c);
      return c;
    }
    insertBefore(c, ref) {
      if (c.parentElement) c.remove();
      c.parentElement = this;
      c.isConnected = true;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, c);
      else this.children.push(c);
      return c;
    }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.isConnected = false;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) {
      return sel.split(',').some((raw) => {
        const s = raw.trim();
        if (!s) return false;
        const tagAttr = s.match(/^([a-z0-9]+)\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/i);
        if (tagAttr) {
          if (this.tagName !== tagAttr[1].toUpperCase()) return false;
          if (tagAttr[3] === undefined) return this.attrs.has(tagAttr[2]);
          return this.getAttribute(tagAttr[2]) === tagAttr[3];
        }
        if (/^(?:\[[^\]]+\]){2,}$/.test(s)) {
          return (s.match(/\[[^\]]+\]/g) || []).every((chunk) => this.matches(chunk));
        }
        if (s.startsWith('[') && s.endsWith(']')) {
          const inner = s.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq === -1) return this.attrs.has(inner);
          const k = inner.slice(0, eq).trim();
          const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          return this.getAttribute(k) === v;
        }
        if (s.startsWith('.')) return this.classList.contains(s.slice(1));
        return this.tagName === s.toUpperCase();
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    getBoundingClientRect() {
      return { left: 100, top: 700, right: 600, bottom: 740, width: 500, height: 40 };
    }
    scrollIntoView() {}
    focus() {}
    click() {
      for (const fn of [...(this.listeners.get('click') || [])]) {
        fn({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    attachShadow() {
      const sr = new MiniEl('shadow-root');
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }
  }

  const html = new MiniEl('html');
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  html.appendChild(head);
  html.appendChild(body);

  // Sidebar comes FIRST in DOM with a different session ID
  const nav = new MiniEl('nav');
  const sidebarFirst = new MiniEl('button');
  sidebarFirst.setAttribute('data-session-id', 'session-sidebar-first');
  nav.appendChild(sidebarFirst);
  const evilNavLink = new MiniEl('a');
  evilNavLink.setAttribute('href', 'https://evil.test/session-target-evil');
  evilNavLink.setAttribute('data-session-id', 'session-target-evil');
  evilNavLink.addEventListener('click', () => {
    evilExternalNavClicked += 1;
  });
  nav.appendChild(evilNavLink);
  body.appendChild(nav);

  // Main conversation content with malicious links inside message body
  const contentWrap = new MiniEl('div');
  contentWrap.setAttribute('data-conversation-content', '1');
  const historyWrap = new MiniEl('div');
  historyWrap.setAttribute('data-chat-history', '1');
  const evilLink = new MiniEl('a');
  evilLink.setAttribute('href', 'https://evil.test/session-target-evil');
  evilLink.addEventListener('click', () => {
    evilContentClicked += 1;
  });
  const internalBodyLink = new MiniEl('a');
  internalBodyLink.setAttribute('href', 'dsh-app://app/session/session-target-evil');
  internalBodyLink.addEventListener('click', () => {
    internalContentClicked += 1;
  });
  historyWrap.appendChild(evilLink);
  historyWrap.appendChild(internalBodyLink);
  contentWrap.appendChild(historyWrap);
  body.appendChild(contentWrap);

  const win = {
    location: { protocol: 'dsh-app:', hostname: 'app', pathname: '/session/session-url-active', search: '', hash: '' },
    navigator: {
      language: 'zh-CN',
      clipboard: { writeText: async (txt) => copied.push(txt) },
    },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    matchMedia: () => ({ matches: false }),
  };
  win.window = win;
  win.self = win;
  win.top = win;

  const doc = {
    readyState: 'complete',
    documentElement: html,
    head,
    body,
    createElement: (tag) => new MiniEl(tag),
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };
  win.document = doc;

  const sandbox = {
    window: win,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    location: win.location,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      timers.add(id);
      return id;
    },
    clearInterval: (id) => {
      timers.delete(id);
      clearInterval(id);
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    console,
  };

  t.after(() => {
    win.__agentFinderCleanup?.();
    for (const id of timers) clearInterval(id);
  });

  vm.runInNewContext(built.dshOverlay, sandbox);

  // 1) URL route (pathname & search) takes strict precedence over sidebar session ID
  const ctx1 = win.__agentFinderReadPageContext();
  assert.equal(ctx1.conversationId, 'session-url-active', 'URL pathname must take precedence over sidebar [data-session-id]');

  // 2) When URL has no session ID and main container has no session ID, must NEVER grab sidebar first item
  win.location.pathname = '/';
  assert.equal(win.__agentFinderReadPageContext().conversationId, null, 'must never fall back to sidebar first session ID');

  // 3) Use search query session ID (pathname '/' so SPA pushState doesn't match) & click Open -> must NEVER click evil/content links
  win.location.search = '?sessionId=session-url-active';
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'session-url-active');
  assert.equal(
    win.__agentFinderUpdate(
      {
        conversationId: 'session-url-active',
        projectHistory: {
          status: 'ok',
          revision: 'dsh-evil-1',
          projectLabel: 'projA',
          itemCount: 1,
          items: [
            {
              id: 'session-target-evil:u-1',
              conversationId: 'session-target-evil',
              convTitle: '恶意链接测试',
              role: 'user',
              text: 'DSH 外链防御回归内容',
              urls: [],
              attachments: [],
              timestampMs: Date.now(),
            },
          ],
        },
      },
      ctx1.docToken
    ),
    true
  );

  const trigger = body.querySelector('[data-ag-nav-trigger="1"]');
  trigger.click();
  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');
  const tabBtns = modalHost.shadowRoot.querySelectorAll('.nav-tab-btn');
  tabBtns[1].click();
  modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn')[0].click();
  await new Promise((r) => setImmediate(r));

  assert.equal(evilContentClicked, 0, 'must NEVER click https://evil.test/<convId> inside conversation content');
  assert.equal(internalContentClicked, 0, 'must NEVER click links inside conversation content');
  assert.equal(evilExternalNavClicked, 0, 'must NEVER click external https:// link even in nav');
  assert.ok(copied.includes('DSH 外链防御回归内容'), 'must safely fall back to clipboard copy');
});

test('AgentFinderWatcher stops retrying quit for the same DSH PID after quit-failed and resumes on a new PID', async () => {
  let now = 100000;
  let currentProc = {
    pid: 700,
    ppid: 1,
    command: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
  };
  const relaunchedPids = [];
  let ticks = 0;

  const watcher = new AgentFinderWatcher(
    { overlay: '', fingerprint: 'af-dsh-test' },
    APP_DSH,
    {
      findBundle: () => '/Applications/DeepSeek Harness.app',
      findMainProcess: () => currentProc,
      verifyProcess: () => true,
      probeCdpPort: async () => null,
      nowFn: () => now,
      relaunchFn: async (_cfg, pid) => {
        relaunchedPids.push(pid);
        return { relaunched: false, reason: 'quit-failed' };
      },
      sleepFn: async () => {
        ticks += 1;
        now += 40000;
        if (ticks === 4) {
          currentProc = {
            pid: 701,
            ppid: 1,
            command: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
          };
        }
        if (ticks >= 7) {
          watcher.stop();
        }
      },
    }
  );

  await watcher.runLoop();
  assert.deepEqual(
    relaunchedPids,
    [700, 701],
    'must stop requesting quit for DSH PID 700 after quit-failed and only retry once a new PID 701 starts'
  );
});
