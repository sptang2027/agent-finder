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

  // 5) Add DSH composer seat + centered white [data-composer-card] + outer [data-slot="conversation.composer.dock"]
  // -> trigger MUST dock inside [data-composer-card]'s inner toolbar trailing row, NOT outer seat/dock
  const composerSeat = new MiniEl('div');
  composerSeat.setAttribute('data-composer-seat', '');
  const composerSlot = new MiniEl('div');
  composerSlot.setAttribute('data-slot', 'conversation.composer');
  const composerCard = new MiniEl('div');
  composerCard.setAttribute('data-composer-card', 'true');
  const cardRow = new MiniEl('div');
  cardRow.className = 'JZLxKW_row';
  const cardTools = new MiniEl('div');
  cardTools.className = 'JZLxKW_tools';
  const cardTrailing = new MiniEl('div');
  cardTrailing.className = 'JZLxKW_trailing';
  const modelSlot = new MiniEl('div');
  modelSlot.setAttribute('data-slot', 'conversation.input.model');
  const sendBtn = new MiniEl('button');
  cardTrailing.appendChild(modelSlot);
  cardTrailing.appendChild(sendBtn);
  cardRow.appendChild(cardTools);
  cardRow.appendChild(cardTrailing);
  composerCard.appendChild(cardRow);
  composerSlot.appendChild(composerCard);
  composerSeat.appendChild(composerSlot);
  const outerStatusDock = new MiniEl('div');
  outerStatusDock.setAttribute('data-slot', 'conversation.composer.dock');
  composerSeat.appendChild(outerStatusDock);
  body.appendChild(composerSeat);

  win.__agentFinderSetEnabled(true);
  const triggerDocked = cardTrailing.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(triggerDocked, 'DSH trigger should dock inside [data-composer-card] inner trailing bar');
  assert.equal(triggerDocked.parentElement, cardTrailing);
  assert.equal(outerStatusDock.querySelector('[data-ag-nav-trigger="1"]'), null, 'must NOT dock into outer status dock');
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

test('DSH real DOM ignores empty [data-chat-history="idle"] placeholder, reads data-conversation-session, collects visible user/assistant-step[response], and filters hidden reasoning/process nodes', async (t) => {
  const built = buildArtifacts();
  const storage = new Map();
  const timers = new Set();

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

  // Real DSH DOM layout: [data-chat-history="idle"] is an empty 26px load-older placeholder strip!
  const scrollWrap = new MiniEl('div');
  scrollWrap.setAttribute('data-conversation-scroll', '1');
  const contentWrap = new MiniEl('div');
  contentWrap.setAttribute('data-conversation-content', '1');
  contentWrap.setAttribute('data-conversation-session', 'session-abc');

  const olderPlaceholder = new MiniEl('div');
  olderPlaceholder.setAttribute('data-chat-history', 'idle');
  olderPlaceholder.className = 'tnXGgG_older';
  contentWrap.appendChild(olderPlaceholder);

  const flowWrap = new MiniEl('div');
  flowWrap.setAttribute('data-chat-flow', '1');
  contentWrap.appendChild(flowWrap);
  scrollWrap.appendChild(contentWrap);
  body.appendChild(scrollWrap);

  // 1) User turn with data-message-bubble + generic data-text-interaction-source
  const userFlow1 = new MiniEl('div');
  userFlow1.setAttribute('data-chat-flow-kind', 'user');
  const userBubble1 = new MiniEl('div');
  userBubble1.setAttribute('data-message-bubble', 'true');
  const userSrc1 = new MiniEl('div');
  userSrc1.setAttribute('data-text-interaction-source', 'markdown');
  userSrc1.textContent = '真实 DSH 用户提问 A';
  userBubble1.appendChild(userSrc1);
  userFlow1.appendChild(userBubble1);
  flowWrap.appendChild(userFlow1);

  // 2) Excluded process / tool / context / hidden reasoning nodes (must ALL be skipped)
  for (const kind of ['turn-process', 'turn-tail', 'tool-call', 'context']) {
    const procNode = new MiniEl('div');
    procNode.setAttribute('data-chat-flow-kind', kind);
    const procSrc = new MiniEl('div');
    procSrc.setAttribute('data-text-interaction-source', 'markdown');
    procSrc.textContent = `应跳过过程节点-${kind}`;
    procNode.appendChild(procSrc);
    flowWrap.appendChild(procNode);
  }

  const pureReasoningStep = new MiniEl('div');
  pureReasoningStep.setAttribute('data-chat-flow-kind', 'assistant-step');
  const hiddenReasoning = new MiniEl('div');
  hiddenReasoning.setAttribute('data-chat-group-part', 'reasoning');
  hiddenReasoning.setAttribute('data-turn-process-hidden', 'true');
  const hiddenReasoningSrc = new MiniEl('div');
  hiddenReasoningSrc.setAttribute('data-text-interaction-source', 'markdown');
  hiddenReasoningSrc.textContent = '隐藏折叠思考内容不应收录';
  hiddenReasoning.appendChild(hiddenReasoningSrc);
  pureReasoningStep.appendChild(hiddenReasoning);
  flowWrap.appendChild(pureReasoningStep);

  const stepProcessNode = new MiniEl('div');
  stepProcessNode.setAttribute('data-chat-flow-kind', 'assistant-step');
  stepProcessNode.setAttribute('data-step-process', 'true');
  stepProcessNode.textContent = '步骤过程信息不应收录';
  flowWrap.appendChild(stepProcessNode);

  // 3) Assistant-step containing hidden reasoning + visible response[data-text-interaction-source]
  const aiStep1 = new MiniEl('div');
  aiStep1.setAttribute('data-chat-flow-kind', 'assistant-step');
  const aiInlineReasoning = new MiniEl('div');
  aiInlineReasoning.setAttribute('data-chat-group-part', 'reasoning');
  aiInlineReasoning.setAttribute('data-turn-process-hidden', 'true');
  aiInlineReasoning.textContent = '同步骤内折叠思考不应收录';
  const aiResp1 = new MiniEl('div');
  aiResp1.setAttribute('data-chat-group-part', 'response');
  const aiSrc1 = new MiniEl('div');
  aiSrc1.setAttribute('data-text-interaction-source', 'markdown');
  aiSrc1.textContent = '真实 DSH 助手回答 A';
  aiResp1.appendChild(aiSrc1);
  aiStep1.appendChild(aiInlineReasoning);
  aiStep1.appendChild(aiResp1);
  flowWrap.appendChild(aiStep1);

  // 4) Second turn using [data-message-bubble] & [data-chat-group-part="response"] without [data-text-interaction-source]
  const userFlow2 = new MiniEl('div');
  userFlow2.setAttribute('data-chat-flow-kind', 'user');
  const userBubble2 = new MiniEl('div');
  userBubble2.setAttribute('data-message-bubble', 'true');
  userBubble2.textContent = '真实 DSH 用户追问 B';
  userFlow2.appendChild(userBubble2);
  flowWrap.appendChild(userFlow2);

  const aiStep2 = new MiniEl('div');
  aiStep2.setAttribute('data-chat-flow-kind', 'assistant-step');
  const aiResp2 = new MiniEl('div');
  aiResp2.setAttribute('data-chat-group-part', 'response');
  aiResp2.textContent = '真实 DSH 助手回答 B';
  aiStep2.appendChild(aiResp2);
  flowWrap.appendChild(aiStep2);

  const win = {
    location: { protocol: 'dsh-app:', hostname: 'app', pathname: '/', search: '', hash: '' },
    navigator: { language: 'zh-CN', clipboard: { writeText: async () => {} } },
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

  // 1) Session ID read from [data-conversation-content data-conversation-session="session-abc"]
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'session-abc');
  assert.equal(win.__agentFinderGetState().conversationId, 'session-abc');

  // 2) Rail collects exactly 2 visible user prompts
  const railHost = body.querySelector('[data-ag-nav-rail="1"]');
  const ticks = railHost.shadowRoot.querySelectorAll('.nav-tick');
  assert.equal(ticks.length, 2, 'should collect exactly 2 user prompts despite empty [data-chat-history="idle"]');

  // 3) Open search modal -> Current Chat shows exactly 4 visible Q&A items, zero hidden reasoning/process nodes
  const trigger = body.querySelector('[data-ag-nav-trigger="1"]');
  trigger.click();
  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');
  const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
  assert.equal(cards.length, 4, 'Current Chat must show 4 visible messages (2 user + 2 assistant)');

  const cardTexts = cards.map((c) => c.textContent);
  assert.ok(cardTexts.some((txt) => txt.includes('真实 DSH 用户提问 A')));
  assert.ok(cardTexts.some((txt) => txt.includes('真实 DSH 助手回答 A')));
  assert.ok(cardTexts.some((txt) => txt.includes('真实 DSH 用户追问 B')));
  assert.ok(cardTexts.some((txt) => txt.includes('真实 DSH 助手回答 B')));

  const joined = cardTexts.join('\n');
  for (const forbidden of [
    '应跳过过程节点',
    '隐藏折叠思考内容不应收录',
    '步骤过程信息不应收录',
    '同步骤内折叠思考不应收录',
  ]) {
    assert.equal(joined.includes(forbidden), false, `must not collect excluded node text: ${forbidden}`);
  }
});

test('DSH centered [data-composer-card] inner bottom toolbar dock, vertical detach, and magnetic snap-back (never outer [data-composer-seat])', async (t) => {
  const built = buildArtifacts();
  const storage = new Map();
  const timers = new Set();

  class MiniEl {
    constructor(tag = 'div') {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.attrs = new Map();
      this.style = {};
      this.computedStyle = {};
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.listeners = new Map();
      this._text = '';
      this._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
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
      if (k === 'class') return this.className;
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) {
      return k === 'class' ? this.cls.size > 0 : this.attrs.has(k);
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
          if (tagAttr[3] === undefined) return this.hasAttribute(tagAttr[2]);
          return this.getAttribute(tagAttr[2]) === tagAttr[3];
        }
        if (/^(?:\[[^\]]+\]){2,}$/.test(s)) {
          return (s.match(/\[[^\]]+\]/g) || []).every((chunk) => this.matches(chunk));
        }
        if (s.startsWith('[') && s.endsWith(']')) {
          const inner = s.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq === -1) return this.hasAttribute(inner);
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
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    attachShadow() {
      this.shadowRoot = new MiniEl('shadow-root');
      return this.shadowRoot;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt) {
      const e = { stopPropagation() {}, preventDefault() {}, ...evt };
      for (const fn of [...(this.listeners.get(e.type) || [])]) fn(e);
    }
    getBoundingClientRect() {
      return this._rect;
    }
  }

  const html = new MiniEl('html');
  html._rect = { left: 0, top: 0, right: 1280, bottom: 820, width: 1280, height: 820 };
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  body._rect = { left: 0, top: 0, right: 1280, bottom: 820, width: 1280, height: 820 };
  html.appendChild(head);
  html.appendChild(body);

  // Full realistic DSH composer seat + centered white card + outer status dock below the card
  const seat = new MiniEl('div');
  seat.setAttribute('data-composer-seat', '');
  seat.setAttribute('data-conversation-region', 'composer');
  seat._rect = { left: 281, top: 685, right: 910, bottom: 820, width: 629, height: 135 };

  const composerSlot = new MiniEl('div');
  composerSlot.setAttribute('data-slot', 'conversation.composer');
  composerSlot.computedStyle = { display: 'contents' };

  const card = new MiniEl('div');
  card.className = 'JZLxKW_card';
  card.setAttribute('data-composer-card', 'true');
  card.computedStyle = { display: 'flex', flexDirection: 'column' };
  card._rect = { left: 297, top: 685, right: 894, bottom: 785, width: 597, height: 100 };

  const overlayAnchor = new MiniEl('div');
  overlayAnchor.setAttribute('data-composer-overlay', 'true');
  overlayAnchor._rect = { left: 297, top: 685, right: 894, bottom: 685, width: 597, height: 0 };

  const inputScroll = new MiniEl('div');
  inputScroll.setAttribute('data-input-scroll', 'true');
  inputScroll._rect = { left: 297, top: 693, right: 890, bottom: 729, width: 593, height: 36 };
  const textbox = new MiniEl('div');
  textbox.setAttribute('data-composer-input', 'true');
  textbox.setAttribute('role', 'textbox');
  inputScroll.appendChild(textbox);

  // Inner bottom toolbar row inside the white card
  const row = new MiniEl('div');
  row.className = 'JZLxKW_row';
  row.computedStyle = { display: 'flex', flexDirection: 'row' };
  row._rect = { left: 297, top: 741, right: 894, bottom: 785, width: 597, height: 44 };

  const tools = new MiniEl('div');
  tools.className = 'JZLxKW_tools';
  tools.computedStyle = { display: 'flex', flexDirection: 'row' };
  tools._rect = { left: 305, top: 745, right: 455, bottom: 777, width: 150, height: 32 };
  const addBtn = new MiniEl('button');
  addBtn._rect = { left: 305, top: 745, right: 337, bottom: 777, width: 32, height: 32 };
  const permSlot = new MiniEl('div');
  permSlot.setAttribute('data-slot', 'conversation.input.permission');
  tools.appendChild(addBtn);
  tools.appendChild(permSlot);

  const trailing = new MiniEl('div');
  trailing.className = 'JZLxKW_trailing';
  trailing.computedStyle = { display: 'flex', flexDirection: 'row' };
  trailing._rect = { left: 564, top: 745, right: 885, bottom: 777, width: 321, height: 32 };

  const stdControls = new MiniEl('div');
  stdControls.className = 'JZLxKW_standardControls';
  stdControls.computedStyle = { display: 'flex', flexDirection: 'row' };
  stdControls._rect = { left: 564, top: 747, right: 801, bottom: 775, width: 237, height: 28 };
  const rightSlot = new MiniEl('div');
  rightSlot.setAttribute('data-slot', 'conversation.input.right');
  rightSlot.computedStyle = { display: 'contents' };
  const modelSlot = new MiniEl('div');
  modelSlot.setAttribute('data-slot', 'conversation.input.model');
  modelSlot.computedStyle = { display: 'contents' };
  const modelBtn = new MiniEl('button');
  modelBtn._rect = { left: 564, top: 747, right: 801, bottom: 775, width: 237, height: 28 };
  modelSlot.appendChild(modelBtn);
  stdControls.appendChild(rightSlot);
  stdControls.appendChild(modelSlot);

  const activity = new MiniEl('div');
  activity.className = 'JZLxKW_activity';
  activity.computedStyle = { display: 'flex', flexDirection: 'row' };
  activity._rect = { left: 813, top: 747, right: 841, bottom: 775, width: 28, height: 28 };
  const actSlot = new MiniEl('div');
  actSlot.setAttribute('data-slot', 'conversation.input.activity');
  activity.appendChild(actSlot);

  const sendBtn = new MiniEl('button');
  sendBtn.className = 'JZLxKW_primary';
  sendBtn._rect = { left: 853, top: 745, right: 885, bottom: 777, width: 32, height: 32 };

  trailing.appendChild(stdControls);
  trailing.appendChild(activity);
  trailing.appendChild(sendBtn);
  row.appendChild(tools);
  row.appendChild(trailing);
  card.appendChild(overlayAnchor);
  card.appendChild(inputScroll);
  card.appendChild(row);
  composerSlot.appendChild(card);
  seat.appendChild(composerSlot);

  // Outer bottom status dock BELOW the card (must NEVER receive the button!)
  const outerDock = new MiniEl('div');
  outerDock.setAttribute('data-slot', 'conversation.composer.dock');
  outerDock.computedStyle = { display: 'contents' };
  const statItem = new MiniEl('div');
  statItem.setAttribute('data-slot-item', '');
  statItem.computedStyle = { display: 'contents' };
  const usageStat = new MiniEl('span');
  usageStat.setAttribute('data-composer-stat', 'usage');
  usageStat._rect = { left: 598, top: 792, right: 712, bottom: 814, width: 114, height: 22 };
  statItem.appendChild(usageStat);
  outerDock.appendChild(statItem);
  seat.appendChild(outerDock);
  body.appendChild(seat);

  const winListeners = new Map();
  const doc = {
    readyState: 'complete',
    documentElement: html,
    head,
    body,
    createElement: (tag) => new MiniEl(tag),
    querySelector: (s) => html.querySelector(s),
    querySelectorAll: (s) => html.querySelectorAll(s),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const win = {
    location: { protocol: 'dsh-app:', hostname: 'app', pathname: '/sessions/session-snap-1', search: '', hash: '' },
    navigator: { language: 'zh-CN' },
    innerWidth: 1280,
    innerHeight: 820,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    getComputedStyle: (el) => ({
      display: el?.computedStyle?.display ?? el?.style?.display ?? 'block',
      flexDirection: el?.computedStyle?.flexDirection ?? 'row',
      visibility: el?.style?.visibility ?? 'visible',
      backgroundColor: 'rgb(255, 255, 255)',
    }),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => winListeners.get(type)?.delete(fn),
    dispatchEvent: (evt) => {
      for (const fn of [...(winListeners.get(evt.type) || [])]) fn(evt);
    },
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
  };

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

  // 1) Docks directly inside [data-composer-card]'s inner trailing row (before model/voice/send), NEVER outer seat/dock
  const trigger = trailing.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(trigger, 'DSH trigger must dock inside [data-composer-card] trailing row');
  assert.equal(trigger.parentElement, trailing);
  assert.equal(trailing.children[0], trigger, 'trigger should sit cleanly before model/voice/send controls');
  assert.equal(trigger.getAttribute('data-ag-nav-floating'), null);
  assert.equal(trigger.getAttribute('data-text-interaction-exclude'), 'true');
  assert.equal(outerDock.querySelector('[data-ag-nav-trigger="1"]'), null, 'must never mount in outer status dock');

  // 2) Vertical drag > 26px detaches to floating on document.body
  trigger._rect = { left: 480, top: 747, right: 554, bottom: 775, width: 74, height: 28 };
  trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 517, clientY: 761 });
  win.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 517, clientY: 540 });
  assert.equal(trigger.parentElement, body, 'vertical pull should detach DSH trigger to body');
  assert.equal(trigger.getAttribute('data-ag-nav-floating'), '1');
  assert.equal(storage.get('agentFinderDocked'), '0');
  win.dispatchEvent({ type: 'pointerup', pointerId: 1, clientX: 517, clientY: 540 });

  // 3) Drag back onto white card bottom toolbar row (middle area x=480, y=761) -> indicator shows & snaps back into trailing inside card!
  const floatLeft = parseInt(trigger.style.left, 10);
  const floatTop = parseInt(trigger.style.top, 10);
  trigger._rect = {
    left: floatLeft,
    top: floatTop,
    right: floatLeft + 74,
    bottom: floatTop + 28,
    width: 74,
    height: 28,
  };
  trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 2, clientX: floatLeft + 37, clientY: floatTop + 14 });
  win.dispatchEvent({ type: 'pointermove', pointerId: 2, clientX: 480, clientY: 761 });
  const indicator = body.querySelector('[data-ag-nav-dock-indicator="1"]');
  assert.ok(indicator && indicator.style.display === 'block', 'dragging over white card toolbar row must show dock slot indicator');
  win.dispatchEvent({ type: 'pointerup', pointerId: 2, clientX: 480, clientY: 761 });
  assert.equal(trigger.parentElement, trailing, 'releasing over white card toolbar row must magnetically snap back into card trailing row');
  assert.equal(trigger.getAttribute('data-ag-nav-floating'), null);
  assert.equal(storage.get('agentFinderDocked'), '1');
  assert.equal(outerDock.querySelector('[data-ag-nav-trigger="1"]'), null);
});

test('DSH prefers visible [data-conversation-content]/[data-conversation-scroll] and skips outer assistant containers with only thinking/reasoning children', async (t) => {
  const built = buildArtifacts();
  const storage = new Map();
  const timers = new Set();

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
      if (k === 'class') return this.className;
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) {
      return k === 'class' ? this.cls.size > 0 : this.attrs.has(k);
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
          if (tagAttr[3] === undefined) return this.hasAttribute(tagAttr[2]);
          return this.getAttribute(tagAttr[2]) === tagAttr[3];
        }
        if (/^(?:\[[^\]]+\]){2,}$/.test(s)) {
          return (s.match(/\[[^\]]+\]/g) || []).every((chunk) => this.matches(chunk));
        }
        if (s.startsWith('[') && s.endsWith(']')) {
          const inner = s.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq === -1) return this.hasAttribute(inner);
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
    attachShadow() {
      this.shadowRoot = new MiniEl('shadow-root');
      return this.shadowRoot;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    click() {
      for (const fn of [...(this.listeners.get('click') || [])]) fn({ stopPropagation() {}, preventDefault() {} });
    }
    getBoundingClientRect() {
      return { left: 100, top: 700, right: 600, bottom: 740, width: 500, height: 40 };
    }
  }

  const html = new MiniEl('html');
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  html.appendChild(head);
  html.appendChild(body);

  // Hidden [data-conversation-content] appearing FIRST in DOM (must be skipped!)
  const hiddenContent = new MiniEl('div');
  hiddenContent.setAttribute('data-conversation-content', '1');
  hiddenContent.setAttribute('data-conversation-session', 'session-hidden-old');
  hiddenContent.style.display = 'none';
  hiddenContent.setAttribute('style', 'display: none');
  const hiddenUser = new MiniEl('div');
  hiddenUser.setAttribute('data-chat-flow-kind', 'user');
  hiddenUser.textContent = '隐藏旧会话提问-不应被选中';
  hiddenContent.appendChild(hiddenUser);
  body.appendChild(hiddenContent);

  // Visible [data-conversation-scroll] containing active conversation (should be selected!)
  const visibleScroll = new MiniEl('div');
  visibleScroll.setAttribute('data-conversation-scroll', '1');
  visibleScroll.setAttribute('data-conversation-session', 'session-visible-now');
  const flow = new MiniEl('div');
  flow.setAttribute('data-chat-flow', '1');
  visibleScroll.appendChild(flow);
  body.appendChild(visibleScroll);

  // 1) Normal visible user message
  const userTurn = new MiniEl('div');
  userTurn.setAttribute('data-chat-flow-kind', 'user');
  userTurn.textContent = '可见容器内的真实用户提问';
  flow.appendChild(userTurn);

  // 2) Outer assistant container containing ONLY a visible [data-chat-group-part="thinking"] child (no body) -> MUST BE SKIPPED
  const onlyThinkingStep = new MiniEl('div');
  onlyThinkingStep.setAttribute('data-chat-flow-kind', 'assistant-step');
  const thinkingPart = new MiniEl('div');
  thinkingPart.setAttribute('data-chat-group-part', 'thinking');
  thinkingPart.textContent = '仅思考子节点-不应收录';
  onlyThinkingStep.appendChild(thinkingPart);
  flow.appendChild(onlyThinkingStep);

  // 3) Outer assistant turn containing ONLY a [data-chat-flow-kind="reasoning"] child (no body) -> MUST BE SKIPPED
  const onlyReasoningTurn = new MiniEl('div');
  onlyReasoningTurn.setAttribute('data-chat-turn', 'assistant');
  const reasoningChild = new MiniEl('div');
  reasoningChild.setAttribute('data-chat-flow-kind', 'reasoning');
  reasoningChild.textContent = '仅推理子节点-不应收录';
  onlyReasoningTurn.appendChild(reasoningChild);
  flow.appendChild(onlyReasoningTurn);

  // 4) Outer assistant container (also carrying data-chat-group-part="response" + data-text-interaction-source)
  //    with a thinking child + direct text node + child body element -> MUST include both direct text and child body without thinking text
  const mixedAssistantStep = new MiniEl('div');
  mixedAssistantStep.setAttribute('data-chat-flow-kind', 'assistant-step');
  mixedAssistantStep.setAttribute('data-chat-group-part', 'response');
  mixedAssistantStep.setAttribute('data-text-interaction-source', 'assistant');
  const mixedThinking = new MiniEl('div');
  mixedThinking.setAttribute('data-chat-group-part', 'thinking');
  mixedThinking.textContent = '前置思考';
  const mixedThinkingLink = new MiniEl('a');
  mixedThinkingLink.setAttribute('href', 'https://thinking-only.example.com/secret');
  mixedThinkingLink.textContent = '思考内链接';
  mixedThinking.appendChild(mixedThinkingLink);
  const mixedDirectText = { nodeType: 3, textContent: '直接正文前缀 ' };
  const mixedBody = new MiniEl('div');
  mixedBody.className = 'plain-reply-body';
  mixedBody.textContent = '包含正文回复的助手回答';
  mixedAssistantStep.appendChild(mixedThinking);
  mixedAssistantStep.appendChild(mixedBody);
  mixedAssistantStep.childNodes = [mixedThinking, mixedDirectText, mixedBody];
  flow.appendChild(mixedAssistantStep);

  const doc = {
    readyState: 'complete',
    documentElement: html,
    head,
    body,
    createElement: (tag) => new MiniEl(tag),
    querySelector: (s) => html.querySelector(s),
    querySelectorAll: (s) => html.querySelectorAll(s),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const win = {
    location: { protocol: 'dsh-app:', hostname: 'app', pathname: '/', search: '', hash: '' },
    navigator: { language: 'zh-CN' },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  win.window = win;
  win.self = win;
  win.top = win;
  win.document = doc;

  let dshObserverCb = null;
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
      constructor(cb) {
        dshObserverCb = cb;
      }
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

  assert.equal(
    win.__agentFinderReadPageContext().conversationId,
    'session-visible-now',
    '必须优先选择可见容器上的 session ID，而非隐藏的旧 [data-conversation-content]'
  );

  const trigger = body.querySelector('[data-ag-nav-trigger="1"]');
  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');
  const railHost = body.querySelector('[data-ag-nav-rail="1"]');
  win.__agentMarkBridge = { addExternalNote: () => true };
  trigger.click();

  const cards = modalHost.shadowRoot.querySelectorAll('.nav-item').map((c) => c.textContent);
  assert.equal(cards.length, 2, '应只采集可见容器内的 1 条用户提问 + 1 条带正文回复的助手回答');
  assert.ok(cards.some((txt) => txt.includes('可见容器内的真实用户提问')));
  assert.ok(cards.some((txt) => txt.includes('直接正文前缀') && txt.includes('包含正文回复的助手回答')));
  assert.equal(cards.join('\n').includes('前置思考'), false, '思考与正文共存时，思考文本不得混入检索结果');
  assert.equal(cards.join('\n').includes('thinking-only.example.com'), false, '思考节点内的链接不得提取到检索结果');
  assert.equal(cards.join('\n').includes('隐藏旧会话提问'), false, '不得采集隐藏容器内的消息');
  assert.equal(cards.join('\n').includes('仅思考子节点'), false, '必须跳过仅含 thinking 子节点而无正文的助手外层容器');
  assert.equal(cards.join('\n').includes('仅推理子节点'), false, '必须跳过仅含 reasoning 子节点而无正文的助手外层容器');
  assert.equal(railHost.shadowRoot.querySelectorAll('.nav-tick').length, 1);

  // Same-session scroll host remount in DSH (same conversationId on a new [data-conversation-scroll]) must preserve annotatingDraft!
  const userCard = modalHost.shadowRoot
    .querySelectorAll('.nav-item')
    .find((c) => c.textContent.includes('可见容器内的真实用户提问'));
  const annotBtn = userCard.querySelectorAll('.nav-act-btn').find((b) => b.textContent.includes('加批注'));
  annotBtn.click();
  const draftInput = modalHost.shadowRoot.querySelector('.nav-inline-input');
  assert.ok(draftInput);
  draftInput.value = 'DSH同会话重挂不丢草稿';
  for (const fn of draftInput.listeners.get('input') || []) fn({ target: draftInput });
  const visibleScroll2 = new MiniEl('div');
  visibleScroll2.setAttribute('data-conversation-scroll', '1');
  visibleScroll2.setAttribute('data-conversation-session', 'session-visible-now');
  visibleScroll2.appendChild(flow);
  visibleScroll.remove();
  body.appendChild(visibleScroll2);
  dshObserverCb?.([{ type: 'childList', target: body }]);
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'session-visible-now');
  assert.equal(
    modalHost.shadowRoot.querySelector('.nav-inline-input')?.value,
    'DSH同会话重挂不丢草稿',
    'DSH 同会话滚动容器重挂后必须完整保留 annotatingDraft'
  );

  // Verify [data-chat-history] content-area protection prevents clicking internal links inside standalone history container
  const historyBox = new MiniEl('div');
  historyBox.setAttribute('data-chat-history', '1');
  let historyLinkClicked = 0;
  const historyLink = new MiniEl('a');
  historyLink.setAttribute('href', '/sessions/session-hist-999');
  historyLink.addEventListener('click', () => {
    historyLinkClicked += 1;
  });
  historyBox.appendChild(historyLink);
  body.appendChild(historyBox);

  const ctx = win.__agentFinderReadPageContext();
  assert.equal(
    win.__agentFinderUpdate(
      {
        conversationId: 'session-visible-now',
        projectHistory: {
          status: 'ready',
          revision: 'rev-hist-protect',
          projectLabel: 'dsh',
          itemCount: 1,
          items: [
            {
              id: 'hist-999',
              role: 'user',
              text: '历史会话记录',
              convId: 'session-hist-999',
              convTitle: '历史会话',
            },
          ],
        },
      },
      ctx.docToken
    ),
    true
  );
  const histTab = modalHost.shadowRoot.querySelectorAll('.nav-tab-btn').find((b) => b.textContent.includes('同项目历史'));
  assert.ok(histTab, '应找到同项目历史标签页按钮');
  histTab.click();
  const histCard = modalHost.shadowRoot.querySelector('.nav-item');
  assert.ok(histCard, '应渲染历史会话卡片');
  const openBtn = histCard.querySelector('.nav-act-btn');
  assert.ok(openBtn, '应找到打开按钮');
  openBtn.click();
  assert.equal(historyLinkClicked, 0, '独立 [data-chat-history] 容器内的内部链接不得被误点击');
});

test('DSH 实测回归：#6 放宽居中卡片磁吸感应范围；#7 支持 [data-chat-history] button 与 Fiber loadThrough(seq) 直跳压缩前历史及末尾兜底展开', async (t) => {
  const built = buildArtifacts();
  const storage = new Map();
  const timers = new Set();

  class MiniEl {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentElement = null;
      this.attrs = new Map();
      this.style = {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        getPropertyValue(k) { return this[k] || ''; },
      };
      this.listeners = new Map();
      this.shadowRoot = null;
      this.textContent = '';
      this.className = '';
      this.disabled = false;
      this.computedStyle = { display: 'block', visibility: 'visible', flexDirection: 'row' };
      this._rect = { left: 421, top: 690, width: 712, height: 100, right: 1133, bottom: 790 };
      this.classList = {
        add: (...cls) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          cls.forEach((c) => set.add(c));
          this.className = [...set].join(' ');
        },
        remove: (...cls) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          cls.forEach((c) => set.delete(c));
          this.className = [...set].join(' ');
        },
        toggle: (c, force) => {
          const has = this.classList.contains(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(c); else this.classList.remove(c);
          return next;
        },
        contains: (c) => String(this.className || '').split(/\s+/).includes(c),
      };
    }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur === doc.documentElement) return true; cur = cur.parentElement; }
      return false;
    }
    get innerText() { return this.textContent; }
    set innerText(v) { this.textContent = String(v ?? ''); }
    getBoundingClientRect() { return this._rect; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child); else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentElement = null;
      return child;
    }
    remove() { this.parentElement?.removeChild(this); }
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    }
    attachShadow() {
      const sr = new MiniEl('shadow-root');
      sr.nodeType = 11;
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    }
    dispatch(type, ev = {}) {
      for (const fn of this.listeners.get(type) || []) {
        fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev });
      }
    }
    click() { this.dispatch('click'); }
    matches(sel) {
      return String(sel).split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
        if (part.startsWith('.')) {
          return this.classList.contains(part.slice(1));
        }
        const tagM = part.match(/^([a-zA-Z0-9-]+)/);
        if (tagM && this.tagName !== tagM[1].toUpperCase()) return false;
        const attrs = [...part.matchAll(/\[([^\]=~*^$]+)(?:([*^$]?=)"?([^"\]]*)"?)?\]/g)];
        for (const [, k, op, v] of attrs) {
          if (!op) { if (!this.hasAttribute(k)) return false; continue; }
          const cur = this.getAttribute(k);
          if (cur === null) return false;
          if (op === '=' && cur !== v) return false;
          if (op === '*=' && !cur.includes(v)) return false;
        }
        return true;
      });
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) { if (cur.matches(sel)) return cur; cur = cur.parentElement; }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.nodeType === 1 && c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const html = new MiniEl('html');
  html._rect = { left: 0, top: 0, width: 1280, height: 820, right: 1280, bottom: 820 };
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  body._rect = { left: 0, top: 0, width: 1280, height: 820, right: 1280, bottom: 820 };
  html.appendChild(head);
  html.appendChild(body);

  const convScroll = new MiniEl('div');
  convScroll.setAttribute('data-conversation-scroll', '');
  convScroll.setAttribute('data-conversation-session', 'session-compact-1');
  convScroll.scrollHeight = 4000;
  convScroll.clientHeight = 744;
  convScroll.scrollTop = 3200;
  convScroll._rect = { left: 281, top: 76, width: 998, height: 744, right: 1279, bottom: 820 };

  const chatFlow = new MiniEl('div');
  chatFlow.setAttribute('data-chat-flow', '');
  const olderWrap = new MiniEl('div');
  olderWrap.setAttribute('data-chat-history', 'idle');
  const olderBtn = new MiniEl('button');
  const olderSpan = new MiniEl('span');
  olderSpan.setAttribute('aria-hidden', 'false');
  olderSpan.textContent = '加载更早';
  olderBtn.appendChild(olderSpan);
  olderWrap.appendChild(olderBtn);
  chatFlow.appendChild(olderWrap);

  const recentUser = new MiniEl('div');
  recentUser.setAttribute('data-chat-flow-kind', 'user');
  recentUser.textContent = '最新一轮提问';
  recentUser._rect = { left: 421, top: 300, width: 600, height: 40, right: 1021, bottom: 340 };
  chatFlow.appendChild(recentUser);

  const loadThroughSeqs = [];
  olderWrap.__reactFiber$dsh = {
    memoizedProps: {
      loadThrough: async (seq) => {
        loadThroughSeqs.push(seq);
        const restored = new MiniEl('div');
        restored.setAttribute('data-chat-flow-kind', 'user');
        restored.textContent = '压缩前第一条原始提问内容在这里';
        restored._rect = { left: 421, top: 100, width: 600, height: 40, right: 1021, bottom: 140 };
        chatFlow.insertBefore(restored, recentUser);
      },
    },
    return: null,
  };

  convScroll.appendChild(chatFlow);
  body.appendChild(convScroll);

  // Composer seat + centered card + bottom row + trailing
  const seat = new MiniEl('div');
  seat.setAttribute('data-composer-seat', '');
  seat._rect = { left: 281, top: 690, width: 993, height: 130, right: 1274, bottom: 820 };
  const card = new MiniEl('div');
  card.setAttribute('data-composer-card', 'true');
  card._rect = { left: 421, top: 690, width: 712, height: 100, right: 1133, bottom: 790 };
  const row = new MiniEl('div');
  row.className = 'JZLxKW_row';
  row._rect = { left: 421, top: 746, width: 712, height: 44, right: 1133, bottom: 790 };
  const trailing = new MiniEl('div');
  trailing.className = 'JZLxKW_trailing';
  trailing._rect = { left: 718, top: 750, width: 407, height: 32, right: 1125, bottom: 782 };
  const sendBtn = new MiniEl('button');
  sendBtn.setAttribute('aria-label', '发送消息');
  sendBtn._rect = { left: 1093, top: 750, width: 32, height: 32, right: 1125, bottom: 782 };
  trailing.appendChild(sendBtn);
  row.appendChild(trailing);
  card.appendChild(row);
  seat.appendChild(card);
  body.appendChild(seat);

  // Start detached above composer card
  storage.set('agentFinderDocked', '0');
  storage.set('agentFinderPos', JSON.stringify({ left: 460, top: 520 }));

  const winListeners = new Map();
  const doc = {
    readyState: 'complete',
    title: 'DSH',
    documentElement: html,
    head,
    body,
    createElement: (tag) => new MiniEl(tag),
    querySelector: (s) => html.querySelector(s),
    querySelectorAll: (s) => html.querySelectorAll(s),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const win = {
    location: { protocol: 'dsh-app:', hostname: 'app', pathname: '/', search: '', hash: '' },
    navigator: { language: 'zh-CN' },
    innerWidth: 1280,
    innerHeight: 820,
    getComputedStyle: (el) => el.computedStyle || { display: 'block', visibility: 'visible', overflowY: 'auto' },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: (t, fn) => {
      const arr = winListeners.get(t);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch: (t, ev) => {
      for (const fn of [...(winListeners.get(t) || [])]) fn(ev);
    },
  };
  win.window = win;
  win.self = win;
  win.top = win;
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
    setInterval: (fn, ms) => { const id = setInterval(fn, ms); timers.add(id); return id; },
    clearInterval: (id) => { timers.delete(id); clearInterval(id); },
    console,
  };

  t.after(() => {
    win.__agentFinderCleanup?.();
    for (const id of timers) clearInterval(id);
  });

  vm.runInNewContext(built.dshOverlay, sandbox);

  // #6 Drag floating trigger onto UPPER half / left edge of [data-composer-card] (y=680, x=430) — must snap cleanly!
  const trigger = body.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(trigger);
  trigger._rect = { left: 460, top: 520, width: 74, height: 28, right: 534, bottom: 548 };
  trigger.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 497, clientY: 534 });
  win.dispatch('pointermove', { pointerId: 1, clientX: 497, clientY: 694 }); // top=680, centerY=694 (inside card upper half)
  win.dispatch('pointerup', { pointerId: 1, clientX: 497, clientY: 694 });
  assert.equal(trigger.parentElement, trailing, '拖回居中卡片上半区边缘应顺手磁吸停靠回底栏');

  // #7 Push compacted current history and click pre-compact item -> triggers loadThrough(12) and locates restored DOM node!
  const ctx = win.__agentFinderReadPageContext();
  const updated = win.__agentFinderUpdate({
    conversationId: ctx.conversationId,
    projectHistory: {
      status: 'ok',
      revision: 'r1',
      projectLabel: 'demo',
      items: [],
      current: {
        status: 'ok',
        revision: 'c1',
        itemCount: 2,
        compactedCount: 1,
        items: [
          { id: 'pre-1', idx: 12, role: 'user', text: '压缩前第一条原始提问内容在这里', beforeCompact: true },
          { id: 'cur-1', idx: 40, role: 'user', text: '最新一轮提问', beforeCompact: false },
        ],
      },
    },
  }, ctx.docToken);
  assert.equal(updated, true, 'update should succeed');

  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');
  const wrap = modalHost.shadowRoot.querySelector('.nav-modal-wrap');
  // Clear the 350ms post-drag click suppression guard (pointerup sets __agSuppressClickUntil)
  await new Promise((r) => setTimeout(r, 420));
  trigger.click();
  const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
  assert.equal(cards.length, 2, `应包含压缩前历史与当前 DOM 条目 (open=${wrap?.classList?.contains('is-open')}, conv=${ctx.conversationId}, tabs=${modalHost.shadowRoot.querySelectorAll('.nav-tab-btn').map(b => b.className).join('|')})`);
  const locateBtn = cards[0].querySelector('.nav-act-btn') || cards[0];
  locateBtn.click();
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(loadThroughSeqs, [12], '点击压缩前历史消息应通过 Fiber loadThrough(seq) 直跳加载');
  assert.equal(modalHost.shadowRoot.querySelector('.nav-modal-wrap')?.classList?.contains('is-open'), false, '成功加载并定位压缩前消息后应关闭搜索弹窗');
});
