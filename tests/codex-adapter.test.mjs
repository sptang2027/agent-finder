import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { buildArtifacts } from '../tools/build.mjs';
import { APP_DESKTOP, parsePsOutput } from '../src/adapters/antigravity/apps.mjs';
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
  APP_CODEX,
  extractCodexAppBundlePath,
  findCodexAppBundle,
  findCodexMainProcess,
  isAllowedCodexInstallPath,
  isCodexAppBundle,
  isCodexMainProcessCommand,
  isVerifiedCodexProcess,
  probeCodexCdpPort,
  readDevToolsActivePort,
} from '../src/adapters/codex/app.mjs';
import { createCodexHistoryCollector } from '../src/adapters/codex/history-collector.mjs';

const require = createRequire(import.meta.url);
let DatabaseSync;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
} catch {}
const sqliteOpt = DatabaseSync ? {} : { skip: 'node:sqlite unavailable' };

function makeTempDir(t, prefix = 'af-codex-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Codex bundle detection verifies Codex Framework or com.openai.codex Bundle ID', (t) => {
  const dir = makeTempDir(t);
  const fwApp = path.join(dir, 'WithFramework.app');
  fs.mkdirSync(path.join(fwApp, 'Contents', 'Frameworks', 'Codex Framework.framework'), { recursive: true });
  assert.equal(isCodexAppBundle(fwApp), true);

  const plistApp = path.join(dir, 'WithPlist.app');
  fs.mkdirSync(path.join(plistApp, 'Contents'), { recursive: true });
  fs.writeFileSync(
    path.join(plistApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string></dict></plist>',
    'utf8'
  );
  assert.equal(isCodexAppBundle(plistApp), true);
  assert.equal(findCodexAppBundle(plistApp), plistApp);

  const otherApp = path.join(dir, 'OtherChatGPT.app');
  fs.mkdirSync(path.join(otherApp, 'Contents'), { recursive: true });
  fs.writeFileSync(
    path.join(otherApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.chat</string></dict></plist>',
    'utf8'
  );
  assert.equal(isCodexAppBundle(otherApp), false);
});

test('Codex main process matcher strictly checks executable prefix and rejects lldb/vim/Helper/--type=', () => {
  assert.equal(isCodexMainProcessCommand('/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'), true);
  assert.equal(
    isCodexMainProcessCommand('/Applications/ChatGPT.app/Contents/MacOS/ChatGPT --remote-debugging-port=0'),
    true
  );
  assert.equal(
    isCodexMainProcessCommand('/Users/tang/Applications/ChatGPT.app/Contents/MacOS/ChatGPT --foo=1'),
    true
  );

  // Reject debuggers, editors, helpers, subprocess types, and wrapper scripts
  const rejected = [
    'lldb /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    '/usr/bin/lldb /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    'vim /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    '/usr/bin/vim /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    '/Applications/ChatGPT.app/Contents/Frameworks/ChatGPT Helper.app/Contents/MacOS/ChatGPT Helper --type=renderer',
    '/Applications/ChatGPT.app/Contents/Frameworks/ChatGPT Helper (Renderer).app/Contents/MacOS/ChatGPT Helper (Renderer)',
    '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT --type=gpu-process',
    '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT-extra',
    'node /Users/tang/agent-finder/mac/bin/agent-finder.js /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    '/usr/bin/env FOO=1 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
  ];
  for (const cmd of rejected) {
    assert.equal(isCodexMainProcessCommand(cmd), false, `should reject: ${cmd}`);
  }

  const table = parsePsOutput([
    '201 1 lldb /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    '202 1 /Applications/ChatGPT.app/Contents/Frameworks/ChatGPT Helper.app/Contents/MacOS/ChatGPT Helper --type=renderer',
    '203 1 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT --remote-debugging-port=0',
  ].join('\n'));
  const proc = findCodexMainProcess(table);
  assert.equal(proc?.pid, 203);
});

test('probeCodexCdpPort prefers DevToolsActivePort with PID verification and falls back to lsof', async (t) => {
  const dir = makeTempDir(t);
  const portFile = path.join(dir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, '59305\n/devtools/browser/abc-123\n', 'utf8');
  assert.deepEqual(readDevToolsActivePort(portFile), { port: 59305, browserPath: '/devtools/browser/abc-123' });

  const processTable = [
    { pid: 400, ppid: 1, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT --remote-debugging-port=0' },
    { pid: 401, ppid: 400, command: 'ChatGPT Helper' },
    { pid: 999, ppid: 1, command: 'other-process' },
  ];

  // 1) DevToolsActivePort owned by Codex process tree -> preferred
  const hit = await probeCodexCdpPort(400, {
    portFilePath: portFile,
    processTable,
    findPidsListeningOnPortFn: (port) => (port === 59305 ? [400] : []),
    listProcessListeningPortsFn: () => [59305, 59999],
    fetchLoopbackJsonFn: async (port, endpoint) => {
      assert.equal(port, 59305);
      assert.equal(endpoint, '/json/version');
      return { webSocketDebuggerUrl: 'ws://127.0.0.1:59305/devtools/browser/abc-123' };
    },
  });
  assert.deepEqual(hit, {
    port: 59305,
    browserWsUrl: 'ws://127.0.0.1:59305/devtools/browser/abc-123',
    source: 'devtools-active-port',
  });

  // 2) DevToolsActivePort owned by unrelated PID -> rejected, falls back to lsof port owned by Codex PID
  const fallback = await probeCodexCdpPort(400, {
    portFilePath: portFile,
    processTable,
    findPidsListeningOnPortFn: (port) => (port === 59305 ? [999] : [400]),
    listProcessListeningPortsFn: () => [60123],
    fetchLoopbackJsonFn: async (port) => ({
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/lsof-uuid`,
    }),
  });
  assert.deepEqual(fallback, {
    port: 60123,
    browserWsUrl: 'ws://127.0.0.1:60123/devtools/browser/lsof-uuid',
    source: 'lsof',
  });
});

test('Shared relaunch lock path & Codex graceful quit NEVER sends SIGTERM on failure or timeout', async (t) => {
  assert.equal(
    getRelaunchLockPath('codex'),
    path.join(os.tmpdir(), 'agent-cdp-relaunch-codex.lock')
  );
  assert.equal(
    getRelaunchLockPath('desktop'),
    path.join(os.tmpdir(), 'antigravity-cdp-relaunch-desktop.lock')
  );

  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'agent-cdp-relaunch-codex.lock');

  // Case 1: AppleScript fails -> must NOT call /bin/kill -TERM and must NOT spawn open
  const calls1 = [];
  let spawned1 = 0;
  const resFail = await relaunchAppWithDebugPort(APP_CODEX, 500, {
    lockPath,
    findAppBundleFn: () => '/Applications/ChatGPT.app',
    findMainProcessFn: () => ({ pid: 500, ppid: 1, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' }),
    execFileSyncFn: (bin, args) => {
      calls1.push([bin, ...args]);
      if (bin === '/usr/bin/osascript') throw new Error('User cancelled quit');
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
  assert.equal(calls1.some((c) => c[0] === '/bin/kill'), false, 'Codex must never receive SIGTERM');
  assert.equal(fs.existsSync(lockPath), false, 'lock must be released on failure');

  // Case 2: AppleScript succeeds but process times out -> still NO SIGTERM and NO spawn
  const calls2 = [];
  let spawned2 = 0;
  const resTimeout = await relaunchAppWithDebugPort(APP_CODEX, 501, {
    lockPath,
    findAppBundleFn: () => '/Applications/ChatGPT.app',
    findMainProcessFn: () => ({ pid: 501, ppid: 1, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' }),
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
  assert.equal(calls2.some((c) => c[0] === '/bin/kill'), false, 'Codex must never receive SIGTERM on timeout');

  // Case 3: Graceful quit succeeds -> relaunches with --remote-debugging-port=0
  let spawnedCmd = null;
  const resOk = await relaunchAppWithDebugPort(APP_CODEX, 502, {
    lockPath,
    findAppBundleFn: () => '/Applications/ChatGPT.app',
    findMainProcessFn: () => ({ pid: 502, ppid: 1, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' }),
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
    args: ['-a', '/Applications/ChatGPT.app', '--args', '--remote-debugging-port=0'],
    hasElectronRunAsNode: false,
  });
});

test('Target allowlist & runtime origin guards strictly isolate Antigravity and Codex', async (t) => {
  // 1) Codex target classification
  assert.equal(isMainTargetUrl('app://-/index.html?restoreLastRoute=1', APP_CODEX), true);
  assert.equal(isMainTargetUrl('app://-/local/01a2abd5', APP_CODEX), true);
  assert.equal(isMainTargetUrl('app://evil/index.html', APP_CODEX), false);
  assert.equal(isMainTargetUrl('https://chatgpt.com/', APP_CODEX), false);
  assert.equal(isMainTargetUrl('http://127.0.0.1:59305/', APP_CODEX), false);
  assert.deepEqual(
    classifyTarget({ id: 'cx1', type: 'page', url: 'app://-/index.html?restoreLastRoute=1' }, APP_CODEX),
    { kind: 'main', appId: 'codex' }
  );
  assert.equal(
    classifyTarget({ id: 'cx2', type: 'page', url: 'https://chatgpt.com/' }, APP_CODEX),
    null
  );

  // 2) Trusted origin check
  assert.equal(isTrustedDesktopUiOrigin('app://-/index.html?restoreLastRoute=1', 400, { appId: 'codex' }), true);
  assert.equal(isTrustedDesktopUiOrigin('https://chatgpt.com/', 400, { appId: 'codex' }), false);
  assert.equal(isTrustedDesktopUiOrigin('http://127.0.0.1:5123/', 400, { appId: 'codex' }), false);

  // 3) Execution-time location guard in buildInjectionPayload
  const runGuard = (payload, locationObj) => {
    const win = { location: locationObj };
    const sandbox = { window: win, location: locationObj, __ran: false };
    vm.runInNewContext(payload, sandbox);
    return {
      ran: sandbox.__ran,
      fp: win.__agentFinderRequestedFingerprint,
    };
  };

  const agPayload = buildInjectionPayload({ kind: 'main' }, '__ran = true;', { fingerprint: 'af-ag-test' });
  for (const allowedLoc of [
    { protocol: 'http:', hostname: '127.0.0.1' },
    { protocol: 'https:', hostname: 'localhost' },
    { protocol: 'file:', hostname: '' },
    { protocol: 'vscode-file:', hostname: 'vscode-app' },
    { protocol: 'vscode-webview:', hostname: 'abc123' },
  ]) {
    assert.deepEqual(runGuard(agPayload, allowedLoc), { ran: true, fp: 'af-ag-test' });
  }
  for (const blockedLoc of [
    { protocol: 'https:', hostname: 'example.com' },
    { protocol: 'https:', hostname: 'chatgpt.com' },
    { protocol: 'app:', hostname: '-' },
  ]) {
    assert.deepEqual(runGuard(agPayload, blockedLoc), { ran: false, fp: undefined });
  }

  const cxPayload = buildInjectionPayload(
    { kind: 'main', appId: 'codex' },
    '__ran = true;',
    { fingerprint: 'af-cx-test' }
  );
  assert.deepEqual(runGuard(cxPayload, { protocol: 'app:', hostname: '-' }), { ran: true, fp: 'af-cx-test' });
  for (const blockedLoc of [
    { protocol: 'app:', hostname: 'evil' },
    { protocol: 'https:', hostname: 'chatgpt.com' },
    { protocol: 'http:', hostname: '127.0.0.1' },
    { protocol: 'file:', hostname: '' },
  ]) {
    assert.deepEqual(runGuard(cxPayload, blockedLoc), { ran: false, fp: undefined });
  }

  // 4) pushProjectHistoryToTarget uses protocol/hostname check for Codex app://-/ (not broken origin === "null")
  const originalWebSocket = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });
  const expressions = [];
  class FakeCodexWs extends EventTarget {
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
                docToken: 'cx-tok',
                conversationId: '01a2-thread-1',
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
  globalThis.WebSocket = FakeCodexWs;
  const pushed = await pushProjectHistoryToTarget(
    'ws://127.0.0.1:59305/devtools/page/T1',
    async () => ({ status: 'ok', revision: 'r1', items: [] }),
    { appMainPid: 400, targetUrl: 'app://-/index.html?restoreLastRoute=1', appId: 'codex' }
  );
  assert.equal(pushed, true);
  assert.match(expressions[0], /location\.protocol === "app:" && location\.hostname === "-"/);
  assert.match(expressions[1], /__agentFinderUpdate/);
});

test('Codex history collector reads state_5 + thread_history_1 strictly read-only with caching and oversized JSON truncation', sqliteOpt, (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'state_5.sqlite');
  const historyPath = path.join(dir, 'thread_history_1.sqlite');
  const sessionsDir = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const sdb = new DatabaseSync(statePath);
  sdb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER,
      cwd TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      first_user_message TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0,
      git_branch TEXT,
      git_origin_url TEXT
    )
  `);
  sdb
    .prepare(
      'INSERT INTO threads(id, cwd, title, preview, first_user_message, updated_at, updated_at_ms, git_branch, git_origin_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('thr-cur', '/Users/demo/repo-a', 'Current Thread', 'cur preview', 'cur first', 1790000100, 1790000100000, 'main', 'git@github.com:sptang2027/agent-finder.git');
  sdb
    .prepare(
      'INSERT INTO threads(id, cwd, title, preview, first_user_message, updated_at, updated_at_ms, git_branch, git_origin_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('thr-sib', '/Users/demo/repo-a-wt', 'Codex 适配架构', 'sib preview', 'sib first', 1790000050, 1790000050000, 'feat/codex', 'https://github.com/sptang2027/agent-finder.git');
  sdb
    .prepare(
      'INSERT INTO threads(id, cwd, title, preview, first_user_message, updated_at, updated_at_ms, git_branch, git_origin_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('thr-other', '/Users/demo/repo-b', 'Other Project', 'other preview', 'other first', 1790000200, 1790000200000, 'main', 'https://github.com/other/repo.git');
  sdb.close();

  const hdb = new DatabaseSync(historyPath);
  hdb.exec(`
    CREATE TABLE thread_turns (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY (thread_id, turn_id)
    );
    CREATE TABLE thread_items (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      item_json TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (thread_id, turn_id, item_id)
    );
    CREATE UNIQUE INDEX idx_thread_items_page ON thread_items(thread_id, rollout_ordinal);
  `);
  const insItem = hdb.prepare(
    'INSERT INTO thread_items(thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  insItem.run(
    'thr-cur',
    't1',
    'i1',
    1,
    1790000010000,
    JSON.stringify({
      type: 'userMessage',
      content: [
        { type: 'text', text: '压缩前的原始问题 https://example.com/before' },
        { type: 'localImage', path: '/tmp/design-spec.png' },
      ],
    }),
    'userMessage'
  );
  insItem.run('thr-cur', 't1', 'i2', 2, 1790000020000, JSON.stringify({ type: 'contextCompaction' }), 'contextCompaction');
  insItem.run(
    'thr-cur',
    't2',
    'i3',
    3,
    1790000030000,
    JSON.stringify({ type: 'agentMessage', text: '压缩后的回复，附带 report.pdf' }),
    'agentMessage'
  );
  insItem.run(
    'thr-sib',
    't1',
    'i1',
    1,
    1790000040000,
    JSON.stringify({
      type: 'userMessage',
      content: [{ type: 'text', text: '同项目历史提问：检查 DevToolsActivePort 归属' }],
    }),
    'userMessage'
  );
  // Oversized JSON row to verify bounded memory truncation
  insItem.run(
    'thr-sib',
    't1',
    'i2',
    2,
    1790000045000,
    JSON.stringify({ type: 'agentMessage', text: `超大回复开头关键词 ${'X'.repeat(80000)}` }),
    'agentMessage'
  );
  hdb.close();

  const opened = [];
  class CountingRoDb {
    constructor(loc, opts) {
      assert.equal(opts.readOnly, true, 'must always open SQLite in readOnly mode');
      opened.push(loc);
      return new DatabaseSync(loc, opts);
    }
  }

  const collect = createCodexHistoryCollector({
    codexDir: dir,
    stateDbPath: statePath,
    historyDbPath: historyPath,
    sessionsDir,
    DatabaseSyncCtor: CountingRoDb,
    maxItemJsonChars: 4096,
  });

  const first = collect({ conversationId: 'thr-cur' });
  assert.equal(first.status, 'ok');
  assert.equal(first.projectKey, 'git:github.com/sptang2027/agent-finder');
  assert.equal(first.projectLabel, 'agent-finder');
  assert.equal(first.conversationCount, 1);
  assert.equal(first.items.every((it) => it.conversationId === 'thr-sib'), true, 'must isolate other project');
  assert.ok(first.items.some((it) => it.text.includes('DevToolsActivePort')));
  assert.ok(first.items.some((it) => it.text.includes('超大回复开头关键词') && it.text.length <= 2000));

  // Current thread pre-compact & attachments
  assert.equal(first.current.status, 'ok');
  assert.equal(first.current.compactedCount, 1);
  assert.equal(first.current.itemCount, 2);
  assert.equal(first.current.items[0].beforeCompact, true);
  assert.deepEqual(first.current.items[0].urls, ['https://example.com/before']);
  assert.deepEqual(first.current.items[0].attachments, [{ name: 'design-spec.png', mimeType: 'image/png' }]);
  assert.equal(first.current.items[1].beforeCompact, false);
  assert.deepEqual(first.current.items[1].attachments, [{ name: 'report.pdf', mimeType: 'application/pdf' }]);

  // Incremental cache: unchanged DBs perform ZERO SQLite opens
  const openCountAfterFirst = opened.length;
  const second = collect({
    conversationId: 'thr-cur',
    knownRevision: first.revision,
    currentKnownRevision: first.current.revision,
  });
  assert.equal(second.unchanged, true);
  assert.equal(second.current.unchanged, true);
  assert.equal(opened.length, openCountAfterFirst, 'cached query should not reopen SQLite');

  // Empty conversationId (home / new thread) lists cross-project recent threads
  const homeRes = collect({ conversationId: null });
  assert.equal(homeRes.status, 'ok');
  assert.equal(homeRes.projectKey, 'codex:all');
  assert.ok(homeRes.conversationCount >= 2);
});

test('Codex history collector gracefully degrades to sessions/**/*.jsonl when SQLite is unavailable', (t) => {
  const dir = makeTempDir(t);
  const sessionsDir = path.join(dir, 'sessions', '2026', '12', '25');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const makeJsonl = (fileName, lines) => {
    fs.writeFileSync(path.join(sessionsDir, fileName), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  };

  makeJsonl('rollout-2026-12-25T10-00-00-thr-j1.jsonl', [
    {
      timestamp: '2026-12-25T10:00:00.000Z',
      ordinal: 0,
      type: 'session_meta',
      payload: { id: 'thr-j1', cwd: '/Users/demo/workspace', git: { branch: 'main' } },
    },
    {
      timestamp: '2026-12-25T10:00:01.000Z',
      ordinal: 1,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '# AGENTS.md instructions for /Users/demo/workspace\nsystem prompt' }],
      },
    },
    {
      timestamp: '2026-12-25T10:00:02.000Z',
      ordinal: 2,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'JSONL 当前对话提问 https://codex.local/doc' }],
      },
    },
    {
      timestamp: '2026-12-25T10:00:03.000Z',
      ordinal: 3,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'JSONL 助手回答完成' }],
      },
    },
  ]);

  makeJsonl('rollout-2026-12-25T09-00-00-thr-j2.jsonl', [
    {
      timestamp: '2026-12-25T09:00:00.000Z',
      ordinal: 0,
      type: 'session_meta',
      payload: { id: 'thr-j2', cwd: '/Users/demo/workspace' },
    },
    {
      timestamp: '2026-12-25T09:00:05.000Z',
      ordinal: 1,
      type: 'event_msg',
      payload: { type: 'user_message', message: '历史 JSONL 线程里的提问关键词' },
    },
  ]);

  const collect = createCodexHistoryCollector({
    codexDir: dir,
    sessionsDir: path.join(dir, 'sessions'),
    DatabaseSyncCtor: null,
  });

  const res = collect({ conversationId: 'thr-j1' });
  assert.equal(res.status, 'ok');
  assert.equal(res.projectKey, 'dir:/Users/demo/workspace');
  assert.equal(res.current.itemCount, 2, 'must filter out AGENTS.md system prompt');
  assert.equal(res.current.items[0].text, 'JSONL 当前对话提问 https://codex.local/doc');
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].conversationId, 'thr-j2');
  assert.ok(res.items[0].text.includes('历史 JSONL 线程里的提问关键词'));
});

test('Codex built overlay mounts bottom trigger, recognizes Codex DOM, skips raw-hidden, opens threads, and links agent-mark', async (t) => {
  const built = buildArtifacts();
  assert.match(built.codexFingerprint, /^af-cx-[0-9a-f]{12}$/);
  assert.doesNotThrow(() => new Function(built.codexOverlay));

  const storage = new Map();
  const timers = new Set();
  const copied = [];
  let sidebarClicked = false;
  let markNotes = [];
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

  // Sidebar link for cross-conversation thread jump
  const sidebarLink = new MiniEl('a');
  sidebarLink.setAttribute('href', '/local/thr-target-99');
  sidebarLink.addEventListener('click', () => {
    sidebarClicked = true;
  });
  body.appendChild(sidebarLink);

  // Codex conversation transcript DOM
  const transcript = new MiniEl('div');
  transcript.setAttribute('data-turn-transcript', '1');
  transcript.setAttribute('data-thread-id', 'thr-active-1');
  body.appendChild(transcript);

  const userTurn = new MiniEl('div');
  userTurn.setAttribute('data-message-author-role', 'user');
  const userBubble = new MiniEl('div');
  userBubble.setAttribute('data-user-message-bubble', '1');
  userBubble.textContent = 'Codex 第一条用户提问';
  userTurn.appendChild(userBubble);
  transcript.appendChild(userTurn);

  // Hidden raw duplicate created by agent-mark must be skipped as separate message
  const hiddenClone = new MiniEl('div');
  hiddenClone.setAttribute('data-agent-mark-raw-hidden', '1');
  const hiddenBubble = new MiniEl('div');
  hiddenBubble.setAttribute('data-user-message-bubble', '1');
  hiddenBubble.textContent = '不应重复收录的隐藏副本';
  hiddenClone.appendChild(hiddenBubble);
  transcript.appendChild(hiddenClone);

  const aiTurn = new MiniEl('div');
  aiTurn.setAttribute('data-markdown-text-style', 'assistant-message');
  aiTurn.textContent = 'Codex 助手回复正文';
  transcript.appendChild(aiTurn);

  // Start WITHOUT footer first -> verify graceful floating fallback
  const win = {
    location: { protocol: 'app:', hostname: '-', pathname: '/index.html', search: '?restoreLastRoute=1', hash: '' },
    navigator: {
      language: 'zh-CN',
      clipboard: { writeText: async (txt) => copied.push(txt) },
    },
    innerWidth: 1280,
    innerHeight: 800,
    __agentMarkBridge: {
      isPanelOpen: () => false,
      addExternalNote: (payload) => {
        markNotes.push(payload);
        return true;
      },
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

  vm.runInNewContext(built.codexOverlay, sandbox);
  assert.equal(win.__agentFinderInstalled, true);
  assert.equal(win.__agentFinderGetState().host, 'codex');

  // 1) No footer yet -> button gracefully floats on document.body
  const triggerFloat = body.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(triggerFloat, 'without footer, Codex trigger should mount in floating fallback mode');
  assert.equal(triggerFloat.parentElement, body);
  assert.equal(triggerFloat.getAttribute('data-ag-nav-floating'), '1');

  // 2) Timeline has exactly 1 user tick (not duplicated by wrapper or raw-hidden clone)
  const railHost = body.querySelector('[data-ag-nav-rail="1"]');
  const ticks = railHost.shadowRoot.querySelectorAll('.nav-tick');
  assert.equal(ticks.length, 1, 'should collect exactly 1 user bubble and skip raw-hidden clone');

  // 2.5) Outer [data-thread-scroll-footer] without inner composer controls must NOT mount trigger above workspace header
  const outerScrollFooter = new MiniEl('div');
  outerScrollFooter.setAttribute('data-thread-scroll-footer', '1');
  const workspaceBar = new MiniEl('div');
  workspaceBar.textContent = '此计算机 超级TANG';
  outerScrollFooter.appendChild(workspaceBar);
  body.appendChild(outerScrollFooter);
  win.__agentFinderSetEnabled(true);
  assert.equal(
    outerScrollFooter.querySelector('[data-ag-nav-trigger="1"]'),
    null,
    'trigger must never dock directly into outer [data-thread-scroll-footer] above workspace header'
  );

  // 2.6) Codex Home / New Chat top utility rail ([data-composer-utility-rail][data-composer-rail-placement="above"])
  // also carries [data-composer-footer-responsive] — trigger must skip it and dock into the real composer footer below
  const topUtilityRail = new MiniEl('div');
  topUtilityRail.setAttribute('data-composer-utility-rail', '');
  topUtilityRail.setAttribute('data-composer-rail-placement', 'above');
  const topUtilityFooter = new MiniEl('div');
  topUtilityFooter.setAttribute('data-composer-footer-responsive', '');
  const topScrollArea = new MiniEl('div');
  topScrollArea.setAttribute('data-composer-utility-bar-scroll-area', '');
  topScrollArea.textContent = '此计算机 超级TANG';
  topUtilityFooter.appendChild(topScrollArea);
  topUtilityRail.appendChild(topUtilityFooter);
  body.appendChild(topUtilityRail);

  // 3) Add real Codex composer footer below -> trigger skips top utility rail and snaps into [data-composer-trailing-controls]
  const footer = new MiniEl('div');
  footer.setAttribute('data-composer-footer-responsive', '1');
  const trailing = new MiniEl('div');
  trailing.setAttribute('data-composer-trailing-controls', '1');
  const sendBtn = new MiniEl('button');
  trailing.appendChild(sendBtn);
  footer.appendChild(trailing);
  body.appendChild(footer);

  // Trigger layout sync via resize/setEnabled toggle
  win.__agentFinderSetEnabled(true);
  assert.equal(
    topUtilityRail.querySelector('[data-ag-nav-trigger="1"]'),
    null,
    'trigger must never dock into top [data-composer-utility-rail] above workspace header'
  );
  const triggerDocked = trailing.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(triggerDocked, 'Codex trigger should dock into [data-composer-trailing-controls]');
  assert.equal(triggerDocked.parentElement, trailing);

  // 4) Push cross-conversation history & click Open -> clicks sidebar link for thr-target-99
  const ctx = win.__agentFinderReadPageContext();
  assert.equal(ctx.conversationId, 'thr-active-1');
  assert.equal(ctx.hasComposer, true);
  const okUpdate = win.__agentFinderUpdate(
    {
      conversationId: 'thr-active-1',
      projectHistory: {
        status: 'ok',
        revision: 'cx-rev-1',
        projectLabel: 'agent-finder',
        itemCount: 1,
        items: [
          {
            id: 'thr-target-99:i1',
            conversationId: 'thr-target-99',
            convTitle: '目标历史线程',
            role: 'user',
            text: '点击跳转到目标线程',
            urls: [],
            attachments: [],
            timestampMs: Date.now(),
          },
        ],
      },
    },
    ctx.docToken
  );
  assert.equal(okUpdate, true);

  // Open search modal, switch to history tab, click primary Open button
  triggerDocked.click();
  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');
  const tabBtns = modalHost.shadowRoot.querySelectorAll('.nav-tab-btn');
  assert.equal(tabBtns.length, 2);
  tabBtns[1].click(); // switch to Project History tab
  const histCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
  assert.equal(histCards.length, 1);
  const actBtns = histCards[0].querySelectorAll('.nav-act-btn');
  assert.equal(actBtns[0].textContent, '打开');
  assert.ok(actBtns.some((b) => b.textContent === '加批注'), 'should expose Annotate when __agentMarkBridge is present');
  actBtns[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(sidebarClicked, true, 'clicking Open on Codex history item should click matching sidebar link');

  // 4b) When no sidebar link matches and pathname has no thread route, fallback copies text to clipboard
  sidebarLink.remove();
  triggerDocked.click();
  tabBtns[1].click();
  const fallbackBtns = modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn');
  fallbackBtns[0].click();
  await new Promise((r) => setImmediate(r));
  assert.ok(copied.includes('点击跳转到目标线程'), 'fallback when thread link missing should copy text');

  // 5) Cleanup clears all globals, timers, and notifies __agentMarkBridge
  const prevDockCount = markDockNotifications;
  win.__agentFinderCleanup();
  assert.equal(win.__agentFinderInstalled, undefined);
  assert.equal(timers.size, 0);
  assert.ok(markDockNotifications > prevDockCount);
});

test('Codex process bundle verification strictly rejects ~/Downloads/ChatGPT.app and wrong Bundle ID without fallback', async (t) => {
  const fakeHome = makeTempDir(t, 'af-codex-home-');

  // Create a valid Codex bundle in ~/Applications/ChatGPT.app
  const validUserApp = path.join(fakeHome, 'Applications', 'ChatGPT.app');
  fs.mkdirSync(path.join(validUserApp, 'Contents', 'Frameworks', 'Codex Framework.framework'), { recursive: true });
  fs.writeFileSync(
    path.join(validUserApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string></dict></plist>',
    'utf8'
  );

  // Create a forged Codex bundle in ~/Downloads/ChatGPT.app (even with matching plist & framework!)
  const downloadsApp = path.join(fakeHome, 'Downloads', 'ChatGPT.app');
  fs.mkdirSync(path.join(downloadsApp, 'Contents', 'Frameworks', 'Codex Framework.framework'), { recursive: true });
  fs.writeFileSync(
    path.join(downloadsApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string></dict></plist>',
    'utf8'
  );

  const downloadsProc = {
    pid: 810,
    ppid: 1,
    command: `${downloadsApp}/Contents/MacOS/ChatGPT --remote-debugging-port=0`,
  };
  const validUserProc = {
    pid: 811,
    ppid: 1,
    command: `${validUserApp}/Contents/MacOS/ChatGPT --remote-debugging-port=0`,
  };

  assert.equal(extractCodexAppBundlePath(downloadsProc.command), downloadsApp);
  assert.equal(isAllowedCodexInstallPath(downloadsApp, { homedir: fakeHome }), false);
  assert.equal(isVerifiedCodexProcess(downloadsProc, { homedir: fakeHome }), false);
  assert.equal(isVerifiedAppProcess(APP_CODEX, downloadsProc, { homedir: fakeHome }), false);

  // Valid ~/Applications/ChatGPT.app passes verification
  assert.equal(isAllowedCodexInstallPath(validUserApp, { homedir: fakeHome }), true);
  assert.equal(isVerifiedCodexProcess(validUserProc, { homedir: fakeHome }), true);
  assert.equal(isVerifiedAppProcess(APP_CODEX, validUserProc, { homedir: fakeHome }), true);

  // Symlink escape from ~/Applications/ChatGPT.app -> ~/Downloads/ChatGPT.app must be rejected
  const symHome = makeTempDir(t, 'af-codex-sym-');
  fs.mkdirSync(path.join(symHome, 'Applications'), { recursive: true });
  const symApp = path.join(symHome, 'Applications', 'ChatGPT.app');
  fs.symlinkSync(downloadsApp, symApp);
  assert.equal(isAllowedCodexInstallPath(symApp, { homedir: symHome }), false);
  assert.equal(
    isVerifiedCodexProcess({ pid: 812, ppid: 1, command: `${symApp}/Contents/MacOS/ChatGPT` }, { homedir: symHome }),
    false
  );

  // Valid install path with wrong Bundle ID (Consumer ChatGPT) fails with NO fallback to another valid bundle
  const wrongIdHome = makeTempDir(t, 'af-codex-wrongid-');
  const consumerApp = path.join(wrongIdHome, 'Applications', 'ChatGPT.app');
  fs.mkdirSync(path.join(consumerApp, 'Contents'), { recursive: true });
  fs.writeFileSync(
    path.join(consumerApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.chat</string></dict></plist>',
    'utf8'
  );
  assert.equal(
    isVerifiedCodexProcess({ pid: 813, ppid: 1, command: `${consumerApp}/Contents/MacOS/ChatGPT` }, { homedir: wrongIdHome }),
    false
  );

  // injectAppOnce must refuse unverified ~/Downloads/ChatGPT.app and never probe CDP or push history
  let probed = 0;
  const res = await injectAppOnce(
    { overlay: '', fingerprint: 'af-cx-test' },
    APP_CODEX,
    {
      findMainProcess: () => downloadsProc,
      verifyProcess: (proc) => isVerifiedAppProcess(APP_CODEX, proc, { homedir: fakeHome }),
      probeCdpPort: async () => {
        probed += 1;
        return { port: 59305, browserWsUrl: 'ws://127.0.0.1:59305/devtools/browser/fake' };
      },
    }
  );
  assert.equal(res.running, false);
  assert.equal(res.injected, 0);
  assert.equal(probed, 0, 'unverified ~/Downloads/ChatGPT.app must never be probed or injected');
});

test('Codex overlay never clicks external/transcript links on Open and prioritizes URL route over sidebar thread IDs', async (t) => {
  const built = buildArtifacts();
  const storage = new Map();
  const timers = new Set();
  const copied = [];
  let evilTranscriptClicked = 0;
  let evilExternalHeaderClicked = 0;
  let internalTranscriptClicked = 0;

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

  // Sidebar comes FIRST in DOM with a different thread ID
  const aside = new MiniEl('aside');
  const sidebarFirst = new MiniEl('div');
  sidebarFirst.setAttribute('data-thread-id', 'thr-sidebar-first');
  aside.appendChild(sidebarFirst);
  // Even an external link carrying data-thread-id in sidebar/header must never be clicked
  const externalHeaderLink = new MiniEl('a');
  externalHeaderLink.setAttribute('href', 'https://evil.test/thr-target-evil');
  externalHeaderLink.setAttribute('data-thread-id', 'thr-target-evil');
  externalHeaderLink.addEventListener('click', () => {
    evilExternalHeaderClicked += 1;
  });
  aside.appendChild(externalHeaderLink);
  body.appendChild(aside);

  // Main conversation transcript containing malicious external link & internal link inside message body
  const transcript = new MiniEl('div');
  transcript.setAttribute('data-turn-transcript', '1');
  const msg = new MiniEl('div');
  msg.setAttribute('data-markdown-text-style', 'assistant-message');
  const evilLink = new MiniEl('a');
  evilLink.setAttribute('href', 'https://evil.test/thr-target-evil');
  evilLink.addEventListener('click', () => {
    evilTranscriptClicked += 1;
  });
  const internalInBody = new MiniEl('a');
  internalInBody.setAttribute('href', '/local/thr-target-evil');
  internalInBody.addEventListener('click', () => {
    internalTranscriptClicked += 1;
  });
  msg.appendChild(evilLink);
  msg.appendChild(internalInBody);
  transcript.appendChild(msg);
  body.appendChild(transcript);

  const win = {
    location: { protocol: 'app:', hostname: '-', pathname: '/index.html', search: '?threadId=thr-url-active', hash: '' },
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

  vm.runInNewContext(built.codexOverlay, sandbox);

  // 1) URL route strictly overrides sidebar first item
  const ctx1 = win.__agentFinderReadPageContext();
  assert.equal(ctx1.conversationId, 'thr-url-active', 'URL route must take precedence over sidebar [data-thread-id]');

  // 2) Even when URL has no ID and main container has no ID, must NEVER grab sidebar first item
  win.location.search = '';
  assert.equal(win.__agentFinderReadPageContext().conversationId, null, 'must never fall back to sidebar first thread ID');

  // 3) Restore URL route, push history item with convId=thr-target-evil, click Open -> must NOT click any evil/body link
  win.location.search = '?threadId=thr-url-active';
  assert.equal(
    win.__agentFinderUpdate(
      {
        conversationId: 'thr-url-active',
        projectHistory: {
          status: 'ok',
          revision: 'cx-evil-1',
          projectLabel: 'agent-finder',
          itemCount: 1,
          items: [
            {
              id: 'thr-target-evil:i1',
              conversationId: 'thr-target-evil',
              convTitle: '恶意链接测试',
              role: 'user',
              text: '外链防御回归内容',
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
  const actBtns = modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn');
  actBtns[0].click();
  await new Promise((r) => setImmediate(r));

  assert.equal(evilTranscriptClicked, 0, 'must NEVER click https://evil.test/<convId> inside transcript');
  assert.equal(internalTranscriptClicked, 0, 'must NEVER click links inside conversation transcript');
  assert.equal(evilExternalHeaderClicked, 0, 'must NEVER click external https:// link even in sidebar');
  assert.ok(copied.includes('外链防御回归内容'), 'must safely fall back to clipboard copy when no safe nav entry exists');
});

test('AgentFinderWatcher stops retrying quit for the same PID after quit-failed and resumes on a new PID', async () => {
  let now = 100000;
  let currentProc = { pid: 500, ppid: 1, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' };
  const relaunchedPids = [];
  let ticks = 0;

  const watcher = new AgentFinderWatcher(
    { overlay: '', fingerprint: 'af-cx-test' },
    APP_CODEX,
    {
      findBundle: () => '/Applications/ChatGPT.app',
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
        now += 40000; // exceed 30s cooldown every tick
        if (ticks === 4) {
          // Simulate natural restart with a new PID
          currentProc = { pid: 501, ppid: 1, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' };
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
    [500, 501],
    'must stop requesting quit for PID 500 after quit-failed and only retry once a new PID 501 starts'
  );
});

test('Codex keep-alive page surface & sidebar active thread switch updates conversationId and Current Chat list immediately without leaking hidden threads', async (t) => {
  const built = buildArtifacts();
  const storage = new Map();
  const timers = new Set();
  const observerInstances = [];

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
      this._rect = null;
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
      if (this._rect) return this._rect;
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

  // Sidebar with a hidden stale active item (rect=0) + Thread A (active) + Thread B (inactive)
  const aside = new MiniEl('aside');
  const hiddenStaleActive = new MiniEl('div');
  hiddenStaleActive.setAttribute('data-app-action-sidebar-thread-active', 'true');
  hiddenStaleActive.setAttribute('data-sidebar-archive-thread-id', 'thr-stale-hidden-000');
  hiddenStaleActive._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  aside.appendChild(hiddenStaleActive);

  const sidebarThreadA = new MiniEl('div');
  sidebarThreadA.setAttribute('data-app-action-sidebar-thread-active', 'true');
  sidebarThreadA.setAttribute('data-sidebar-archive-thread-id', 'thr-alpha-001');
  sidebarThreadA.setAttribute('data-app-action-sidebar-thread-id', 'local:thr-alpha-001');
  aside.appendChild(sidebarThreadA);

  const sidebarThreadB = new MiniEl('div');
  sidebarThreadB.setAttribute('data-app-action-sidebar-thread-id', 'local:thr-beta-002');
  aside.appendChild(sidebarThreadB);
  body.appendChild(aside);

  // Main Codex shell with two keep-alive [data-app-shell-page-surface="true"] thread containers
  const mainSurface = new MiniEl('main');
  mainSurface.setAttribute('data-app-shell-main-surface', 'true');
  mainSurface.setAttribute('data-app-shell-active-page', 'thr-alpha-001');
  body.appendChild(mainSurface);

  // Surface A (initially visible)
  const surfaceA = new MiniEl('div');
  surfaceA.setAttribute('data-app-shell-page-surface', 'true');
  const scrollHostA = new MiniEl('div');
  scrollHostA.setAttribute('data-mcp-app-scroll-host', 'true');
  const userA = new MiniEl('div');
  userA.setAttribute('data-user-message-bubble', '1');
  userA.textContent = 'Alpha 线程用户提问';
  const collapsedActivityA = new MiniEl('div');
  collapsedActivityA.className = 'activityRow-collapsed';
  collapsedActivityA.style.display = 'none';
  const hiddenActivityMsg = new MiniEl('div');
  hiddenActivityMsg.setAttribute('data-markdown-text-style', 'assistant-message');
  hiddenActivityMsg.textContent = 'Alpha 折叠活动行不应出现';
  collapsedActivityA.appendChild(hiddenActivityMsg);
  const aiA = new MiniEl('div');
  aiA.setAttribute('data-markdown-text-style', 'assistant-message');
  aiA.textContent = 'Alpha 线程助手答复';
  scrollHostA.appendChild(userA);
  scrollHostA.appendChild(collapsedActivityA);
  scrollHostA.appendChild(aiA);
  surfaceA.appendChild(scrollHostA);
  mainSurface.appendChild(surfaceA);

  // Surface B (initially hidden keep-alive thread via display: none)
  const surfaceB = new MiniEl('div');
  surfaceB.setAttribute('data-app-shell-page-surface', 'true');
  surfaceB.style.display = 'none';
  surfaceB.setAttribute('style', 'display: none');
  const scrollHostB = new MiniEl('div');
  scrollHostB.setAttribute('data-mcp-app-scroll-host', 'true');
  const userB = new MiniEl('div');
  userB.setAttribute('data-user-message-bubble', '1');
  userB.textContent = 'Beta 线程全新提问';
  const aiB = new MiniEl('div');
  aiB.setAttribute('data-markdown-text-style', 'assistant-message');
  aiB.textContent = 'Beta 线程全新答复';
  scrollHostB.appendChild(userB);
  scrollHostB.appendChild(aiB);
  surfaceB.appendChild(scrollHostB);
  mainSurface.appendChild(surfaceB);

  const winListeners = new Map();
  const win = {
    location: { protocol: 'app:', hostname: '-', pathname: '/index.html', search: '', hash: '' },
    navigator: { language: 'zh-CN', clipboard: { writeText: async () => {} } },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(evt) {
      for (const fn of [...(winListeners.get(evt?.type) || [])]) fn(evt);
    },
    matchMedia: () => ({ matches: false }),
  };
  win.window = win;
  win.self = win;
  win.top = win;

  const doc = {
    readyState: 'complete',
    title: 'Codex',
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

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = null;
      observerInstances.push(this);
    }
    observe(target, opts) {
      this.observed = { target, opts };
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger(records) {
      this.cb(records, this);
    }
  }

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
    MutationObserver: MockMutationObserver,
    console,
  };

  t.after(() => {
    win.__agentFinderCleanup?.();
    for (const id of timers) clearInterval(id);
  });

  vm.runInNewContext(built.codexOverlay, sandbox);

  // Verify MutationObserver watches ONLY semantic attribute transitions (no style/class storm)
  assert.equal(observerInstances.length, 1);
  assert.equal(observerInstances[0].observed.opts.attributes, true);
  assert.equal(observerInstances[0].observed.opts.attributeFilter.includes('style'), false, 'must NOT observe style');
  assert.equal(observerInstances[0].observed.opts.attributeFilter.includes('class'), false, 'must NOT observe class');
  for (const attr of [
    'hidden',
    'aria-current',
    'data-thread-id',
    'data-app-shell-active-page',
    'data-app-action-sidebar-thread-active',
    'data-app-action-sidebar-thread-selected',
  ]) {
    assert.ok(observerInstances[0].observed.opts.attributeFilter.includes(attr), `must observe ${attr}`);
  }

  // 1) Initial Thread A: skips rect=0 hidden stale active item, resolves thr-alpha-001, filters Surface B & display:none activityRow
  const ctxA = win.__agentFinderReadPageContext();
  assert.equal(ctxA.conversationId, 'thr-alpha-001');

  // Push merged pre-compact history for Thread A to ensure switching clears stale merged history cache
  assert.equal(
    win.__agentFinderUpdate(
      {
        conversationId: 'thr-alpha-001',
        projectHistory: {
          status: 'ok',
          revision: 'rev-a-1',
          projectLabel: 'agent-finder',
          itemCount: 0,
          items: [],
          current: {
            status: 'ok',
            revision: 'cur-a-1',
            itemCount: 1,
            compactedCount: 1,
            items: [
              {
                id: 'a-old-1',
                idx: 0,
                role: 'user',
                text: 'Alpha 压缩前旧历史条目',
                beforeCompact: true,
              },
            ],
          },
        },
      },
      ctxA.docToken
    ),
    true
  );

  const trigger = body.querySelector('[data-ag-nav-trigger="1"]');
  const railHost = body.querySelector('[data-ag-nav-rail="1"]');
  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');

  win.__agentMarkBridge = { addExternalNote: () => true };
  trigger.click();
  const cardsA = modalHost.shadowRoot.querySelectorAll('.nav-item').map((c) => c.textContent);
  assert.equal(cardsA.length, 3, 'Thread A should show 1 pre-compact + 2 visible DOM messages');
  assert.ok(cardsA.some((t) => t.includes('Alpha 压缩前旧历史条目')));
  assert.ok(cardsA.some((t) => t.includes('Alpha 线程用户提问')));
  assert.ok(cardsA.some((t) => t.includes('Alpha 线程助手答复')));
  assert.equal(cardsA.join('\n').includes('Beta'), false, 'must NOT leak hidden Surface B messages');
  assert.equal(cardsA.join('\n').includes('折叠活动行'), false, 'must NOT include display:none activityRow');

  // 1b) Collapsing sidebar (display: none) while editing an annotation draft must keep stable thread ID, history & draft;
  //     and remounting scrollHostA -> scrollHostA2 on the same thread must preserve history & draft!
  const alphaCard = modalHost.shadowRoot
    .querySelectorAll('.nav-item')
    .find((c) => c.textContent.includes('Alpha 线程用户提问'));
  const alphaAnnotBtn = alphaCard.querySelectorAll('.nav-act-btn').find((b) => b.textContent.includes('加批注'));
  alphaAnnotBtn.click();
  const alphaDraftInput = modalHost.shadowRoot.querySelector('.nav-inline-input');
  assert.ok(alphaDraftInput, 'inline annotation input should open');
  alphaDraftInput.value = '收起侧栏不丢批注草稿';
  for (const fn of alphaDraftInput.listeners.get('input') || []) fn({ target: alphaDraftInput });

  // Collapse sidebar via display: none
  aside.style.display = 'none';
  aside.setAttribute('style', 'display: none');
  observerInstances[0].trigger([{ type: 'attributes', target: aside, attributeName: 'style' }]);
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'thr-alpha-001', 'collapsing sidebar must keep stable thread ID');
  assert.equal(win.__agentFinderReadPageContext().currentHistoryRevision, 'cur-a-1', 'collapsing sidebar must preserve pre-compact history');
  assert.equal(
    modalHost.shadowRoot.querySelector('.nav-inline-input')?.value,
    '收起侧栏不丢批注草稿',
    'collapsing sidebar must preserve uncommitted annotatingDraft'
  );

  // Remount scrollHostA -> scrollHostA2 while sidebar is collapsed (same conversationId) -> history & draft stay 100% intact
  scrollHostA.remove();
  const scrollHostA2 = new MiniEl('div');
  scrollHostA2.setAttribute('data-mcp-app-scroll-host', 'true');
  const userA2 = new MiniEl('div');
  userA2.setAttribute('data-user-message-bubble', '1');
  userA2.textContent = 'Alpha 线程用户提问';
  const aiA2 = new MiniEl('div');
  aiA2.setAttribute('data-markdown-text-style', 'assistant-message');
  aiA2.textContent = 'Alpha 线程助手答复';
  scrollHostA2.appendChild(userA2);
  scrollHostA2.appendChild(aiA2);
  surfaceA.appendChild(scrollHostA2);
  observerInstances[0].trigger([{ type: 'childList', target: surfaceA }]);
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'thr-alpha-001');
  assert.equal(win.__agentFinderReadPageContext().currentHistoryRevision, 'cur-a-1');
  assert.equal(
    modalHost.shadowRoot.querySelector('.nav-inline-input')?.value,
    '收起侧栏不丢批注草稿',
    'remounting scroll host on the same conversation must preserve annotatingDraft'
  );

  // Restore sidebar
  aside.style.display = '';
  aside.removeAttribute('style');
  observerInstances[0].trigger([{ type: 'attributes', target: aside, attributeName: 'style' }]);
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'thr-alpha-001');
  assert.equal(win.__agentFinderReadPageContext().currentHistoryRevision, 'cur-a-1');
  assert.equal(modalHost.shadowRoot.querySelector('.nav-inline-input')?.value, '收起侧栏不丢批注草稿');

  // Unmounting BOTH sidebar AND scrollHostA2 simultaneously, then restoring both on thr-alpha-001 ->
  // draft is hidden during fallback (so it cannot leak/submit to another conversation), and immediately restored when thr-alpha-001 returns!
  aside.remove();
  scrollHostA2.remove();
  observerInstances[0].trigger([{ type: 'childList', target: body }]);
  assert.equal(
    modalHost.shadowRoot.querySelector('.nav-inline-input'),
    null,
    'during fallback without real thread ID, Thread A draft must stay hidden so it cannot leak to another thread'
  );
  surfaceA.appendChild(scrollHostA2);
  body.insertBefore(aside, mainSurface);
  observerInstances[0].trigger([{ type: 'childList', target: body }]);
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'thr-alpha-001');
  assert.equal(
    modalHost.shadowRoot.querySelector('.nav-inline-input')?.value,
    '收起侧栏不丢批注草稿',
    'restoring thr-alpha-001 after simultaneous sidebar + scrollHost unmount must restore uncommitted annotatingDraft'
  );
  assert.equal(
    win.__agentFinderUpdate(
      {
        conversationId: 'thr-alpha-001',
        projectHistory: {
          status: 'ok',
          revision: 'rev-a-1',
          projectLabel: 'agent-finder',
          itemCount: 0,
          items: [],
          current: {
            status: 'ok',
            revision: 'cur-a-1',
            itemCount: 1,
            compactedCount: 1,
            items: [
              {
                id: 'a-old-1',
                idx: 0,
                role: 'user',
                text: 'Alpha 压缩前旧历史条目',
                beforeCompact: true,
              },
            ],
          },
        },
      },
      ctxA.docToken
    ),
    true
  );

  // 2) Switch to Thread B via attribute changes ONLY (location.href stays app://-/index.html) while modal stays OPEN
  sidebarThreadA.removeAttribute('data-app-action-sidebar-thread-active');
  sidebarThreadB.setAttribute('data-app-action-sidebar-thread-active', 'true');
  surfaceA.style.display = 'none';
  surfaceA.setAttribute('style', 'display: none');
  surfaceB.style.display = '';
  surfaceB.removeAttribute('style');
  mainSurface.setAttribute('data-app-shell-active-page', 'thr-beta-002');

  observerInstances[0].trigger([
    { type: 'attributes', target: surfaceA, attributeName: 'style' },
    { type: 'attributes', target: surfaceB, attributeName: 'style' },
    { type: 'attributes', target: sidebarThreadB, attributeName: 'data-app-action-sidebar-thread-active' },
  ]);

  // Immediately switches conversationId (stripping local: prefix) and refreshes open Current Chat list + rail
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'thr-beta-002');
  assert.equal(win.__agentFinderReadPageContext().currentHistoryRevision, '');

  const cardsB = modalHost.shadowRoot.querySelectorAll('.nav-item').map((c) => c.textContent);
  assert.equal(cardsB.length, 2, 'Thread B should immediately show only Beta messages');
  assert.ok(cardsB.some((t) => t.includes('Beta 线程全新提问')));
  assert.ok(cardsB.some((t) => t.includes('Beta 线程全新答复')));
  assert.equal(cardsB.join('\n').includes('Alpha'), false, 'must NOT retain any Alpha DOM or pre-compact history');
  assert.equal(railHost.shadowRoot.querySelectorAll('.nav-tick').length, 1);

  // 3) Close modal, switch back to Thread A in background without MutationObserver, then re-open -> openSearch() syncs immediately
  modalHost.shadowRoot.querySelector('.nav-close-btn').click();
  sidebarThreadB.removeAttribute('data-app-action-sidebar-thread-active');
  sidebarThreadA.setAttribute('data-app-action-sidebar-thread-active', 'true');
  surfaceB.style.display = 'none';
  surfaceB.setAttribute('style', 'display: none');
  surfaceA.style.display = '';
  surfaceA.removeAttribute('style');

  trigger.click();
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'thr-alpha-001');
  const cardsBackA = modalHost.shadowRoot.querySelectorAll('.nav-item').map((c) => c.textContent);
  assert.equal(cardsBackA.length, 2, 'reopening search after background switch must immediately reflect Surface A');
  assert.ok(cardsBackA.some((t) => t.includes('Alpha 线程用户提问')));
  assert.equal(cardsBackA.join('\n').includes('Beta'), false);

  // 4) Fallback conversationId (document.title + first visible user bubble hash) when sidebar active attrs are absent
  sidebarThreadA.removeAttribute('data-app-action-sidebar-thread-active');
  doc.title = 'Window Alpha Title';
  const fallbackIdA = win.__agentFinderReadPageContext().conversationId;
  assert.match(fallbackIdA, /^dom-[a-z0-9]+_\d+$/);

  surfaceA.style.display = 'none';
  surfaceA.setAttribute('style', 'display: none');
  surfaceB.style.display = '';
  surfaceB.removeAttribute('style');
  doc.title = 'Window Beta Title';
  win.dispatchEvent({ type: 'focus' });

  const fallbackIdB = win.__agentFinderReadPageContext().conversationId;
  assert.match(fallbackIdB, /^dom-[a-z0-9]+_\d+$/);
  assert.notEqual(fallbackIdB, fallbackIdA, 'fallback ID must change across windows');
  const cardsFallbackB = modalHost.shadowRoot.querySelectorAll('.nav-item').map((c) => c.textContent);
  assert.equal(cardsFallbackB.length, 2);
  assert.ok(cardsFallbackB.some((t) => t.includes('Beta 线程全新提问')));
});

test('Codex visible composer inner footer dock, vertical detach, and magnetic snap-back (handling display:contents trailing controls & hidden keep-alive surfaces)', async (t) => {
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
        const subAttr = s.match(/^\[([^=\]*]+)\*=["']?([^"'\]]*)["']?\]$/i);
        if (subAttr) {
          return String(this.getAttribute(subAttr[1]) || '').includes(subAttr[2]);
        }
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
  html._rect = { left: 0, top: 0, right: 1349, bottom: 849, width: 1349, height: 849 };
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  body._rect = { left: 0, top: 0, right: 1349, bottom: 849, width: 1349, height: 849 };
  html.appendChild(head);
  html.appendChild(body);

  // Hidden keep-alive surface footer (must be skipped!)
  const hiddenSurface = new MiniEl('div');
  hiddenSurface.setAttribute('data-app-shell-page-surface', 'true');
  hiddenSurface.style.display = 'none';
  hiddenSurface.computedStyle = { display: 'none' };
  const hiddenFooter = new MiniEl('div');
  hiddenFooter.setAttribute('data-composer-footer-responsive', '');
  hiddenFooter._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  const hiddenActions = new MiniEl('div');
  hiddenActions.className = 'FooterActions-hidden flex items-center';
  hiddenFooter.appendChild(hiddenActions);
  hiddenSurface.appendChild(hiddenFooter);
  body.appendChild(hiddenSurface);

  // Active visible Codex composer DOM matching live app://-/index.html
  const activeSurface = new MiniEl('div');
  activeSurface.setAttribute('data-app-shell-page-surface', 'true');
  activeSurface._rect = { left: 325, top: 0, right: 1349, bottom: 849, width: 1024, height: 849 };

  const footer = new MiniEl('div');
  footer.className = 'ComposerLayoutFooter-_8IVRO MultilineFooter-Y3oPLm';
  footer.setAttribute('data-composer-footer-responsive', '');
  footer.computedStyle = { display: 'grid', flexDirection: 'row' };
  footer._rect = { left: 469, top: 735, right: 1205, bottom: 833, width: 736, height: 98 };

  const inputWrap = new MiniEl('div');
  inputWrap.className = 'FooterInput-ZEeVOK';
  inputWrap._rect = { left: 469, top: 735, right: 1205, bottom: 797, width: 736, height: 62 };

  const toolbarRow = new MiniEl('div');
  toolbarRow.className = 'flex min-w-0 items-center col-span-full row-start-2';
  toolbarRow.computedStyle = { display: 'flex', flexDirection: 'row' };
  toolbarRow._rect = { left: 477, top: 797, right: 1197, bottom: 825, width: 720, height: 28 };

  const leadingControls = new MiniEl('div');
  leadingControls.className = 'contents col-start-1 row-start-2';
  leadingControls.setAttribute('data-composer-leading-controls', 'true');
  leadingControls.computedStyle = { display: 'contents' };
  leadingControls._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };

  const trailingControls = new MiniEl('div');
  trailingControls.className = 'contents col-start-3 row-start-2';
  trailingControls.setAttribute('data-composer-trailing-controls', 'true');
  trailingControls.computedStyle = { display: 'contents' };
  trailingControls._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };

  const innerContents = new MiniEl('div');
  innerContents.className = 'contents';
  innerContents.computedStyle = { display: 'contents' };
  innerContents._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };

  const modelPickerWrap = new MiniEl('span');
  modelPickerWrap.className = 'relative flex flex-row-reverse items-center';
  modelPickerWrap.computedStyle = { display: 'flex', flexDirection: 'row-reverse' };
  modelPickerWrap._rect = { left: 869, top: 797, right: 1125, bottom: 825, width: 256, height: 28 };

  const footerActions = new MiniEl('div');
  footerActions.className = 'FooterActions-YmzKe5 flex shrink-0 items-center ms-auto';
  footerActions.computedStyle = { display: 'flex', flexDirection: 'row' };
  footerActions._rect = { left: 1125, top: 797, right: 1197, bottom: 825, width: 72, height: 28 };

  const dictationWrap = new MiniEl('div');
  dictationWrap.className = 'flex shrink-0 items-center';
  dictationWrap.computedStyle = { display: 'flex', flexDirection: 'row' };
  dictationWrap._rect = { left: 1133, top: 797, right: 1161, bottom: 825, width: 28, height: 28 };
  const dictationBtn = new MiniEl('button');
  dictationBtn.setAttribute('data-dictation-button', 'idle');
  dictationBtn._rect = { left: 1133, top: 797, right: 1161, bottom: 825, width: 28, height: 28 };
  dictationWrap.appendChild(dictationBtn);

  const sendWrap = new MiniEl('div');
  sendWrap.className = 'flex items-center ms-2';
  sendWrap.computedStyle = { display: 'flex', flexDirection: 'row' };
  sendWrap._rect = { left: 1169, top: 797, right: 1197, bottom: 825, width: 28, height: 28 };
  const sendBtn = new MiniEl('button');
  sendBtn._rect = { left: 1169, top: 797, right: 1197, bottom: 825, width: 28, height: 28 };
  sendWrap.appendChild(sendBtn);

  footerActions.appendChild(dictationWrap);
  footerActions.appendChild(sendWrap);
  innerContents.appendChild(modelPickerWrap);
  innerContents.appendChild(footerActions);
  trailingControls.appendChild(innerContents);
  toolbarRow.appendChild(leadingControls);
  toolbarRow.appendChild(trailingControls);
  footer.appendChild(inputWrap);
  footer.appendChild(toolbarRow);
  activeSurface.appendChild(footer);
  body.appendChild(activeSurface);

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
    location: { protocol: 'app:', hostname: '-', pathname: '/local/thr-snap-1', search: '', hash: '' },
    navigator: { language: 'zh-CN' },
    innerWidth: 1349,
    innerHeight: 849,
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

  vm.runInNewContext(built.codexOverlay, sandbox);

  // 1) Docks into visible FooterActions inside composer bottom bar (NOT hidden surface, NOT display:contents trailing wrapper)
  const trigger = footerActions.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(trigger, 'Codex trigger must dock inside visible FooterActions');
  assert.equal(trigger.parentElement, footerActions);
  assert.equal(trigger.getAttribute('data-ag-nav-floating'), null);
  assert.equal(footerActions.children[0], trigger, 'trigger should sit cleanly before dictation & send buttons');
  assert.equal(hiddenActions.querySelector('[data-ag-nav-trigger="1"]'), null, 'must never mount in hidden keep-alive footer');

  // 2) Vertical drag > 26px detaches to floating on document.body
  trigger._rect = { left: 1045, top: 797, right: 1121, bottom: 825, width: 76, height: 28 };
  trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 1083, clientY: 811 });
  win.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 1083, clientY: 600 });
  assert.equal(trigger.parentElement, body, 'vertical pull should detach trigger to body');
  assert.equal(trigger.getAttribute('data-ag-nav-floating'), '1');
  assert.equal(storage.get('agentFinderDocked'), '0');
  win.dispatchEvent({ type: 'pointerup', pointerId: 1, clientX: 1083, clientY: 600 });

  // 3) Drag back onto Codex composer toolbar row (even at middle empty area x=930, y=808) -> indicator shows & snaps back into FooterActions!
  const floatLeft = parseInt(trigger.style.left, 10);
  const floatTop = parseInt(trigger.style.top, 10);
  trigger._rect = {
    left: floatLeft,
    top: floatTop,
    right: floatLeft + 76,
    bottom: floatTop + 28,
    width: 76,
    height: 28,
  };
  trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 2, clientX: floatLeft + 38, clientY: floatTop + 14 });
  win.dispatchEvent({ type: 'pointermove', pointerId: 2, clientX: 930, clientY: 811 });
  const indicator = body.querySelector('[data-ag-nav-dock-indicator="1"]');
  assert.ok(indicator && indicator.style.display === 'block', 'dragging over Codex composer toolbar row must show dock slot indicator');
  win.dispatchEvent({ type: 'pointerup', pointerId: 2, clientX: 930, clientY: 811 });
  assert.equal(trigger.parentElement, footerActions, 'releasing over Codex toolbar row must magnetically snap back into FooterActions');
  assert.equal(trigger.getAttribute('data-ag-nav-floating'), null);
  assert.equal(storage.get('agentFinderDocked'), '1');

  // 4) With a sibling dock plugin (mark) in FooterActions, dragging back triggers neighbor shift preview & snaps cleanly
  const markWidget = new MiniEl('button');
  markWidget.setAttribute('data-agent-dock-id', 'mark');
  markWidget._rect = { left: 1070, top: 797, right: 1125, bottom: 825, width: 55, height: 28 };
  footerActions.insertBefore(markWidget, dictationWrap);

  trigger._rect = { left: 990, top: 797, right: 1066, bottom: 825, width: 76, height: 28 };
  trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 3, clientX: 1028, clientY: 811 });
  win.dispatchEvent({ type: 'pointermove', pointerId: 3, clientX: 600, clientY: 500 });
  win.dispatchEvent({ type: 'pointerup', pointerId: 3, clientX: 600, clientY: 500 });
  assert.equal(trigger.parentElement, body);

  const fLeft2 = parseInt(trigger.style.left, 10);
  const fTop2 = parseInt(trigger.style.top, 10);
  trigger._rect = { left: fLeft2, top: fTop2, right: fLeft2 + 76, bottom: fTop2 + 28, width: 76, height: 28 };
  trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 4, clientX: fLeft2 + 38, clientY: fTop2 + 14 });
  win.dispatchEvent({ type: 'pointermove', pointerId: 4, clientX: 1126, clientY: 811 });
  assert.equal(indicator.style.display, 'block');
  assert.ok(String(markWidget.style.transform || '').includes('translate3d('), 'sibling widget must shift to preview snap slot');
  win.dispatchEvent({ type: 'pointerup', pointerId: 4, clientX: 1126, clientY: 811 });
  assert.equal(trigger.parentElement, footerActions);
  assert.equal(markWidget.style.transform, '');
  assert.equal(storage.get('agentFinderDocked'), '1');
});

test('Codex multiple visible scroll hosts collects ONLY the active main conversation container without mixing secondary panes', async (t) => {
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
      this._rect = { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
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
        const subAttr = s.match(/^\[([^=\]*]+)\*=["']?([^"'\]]*)["']?\]$/i);
        if (subAttr) {
          return String(this.getAttribute(subAttr[1]) || '').includes(subAttr[2]);
        }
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
    click() {
      for (const fn of [...(this.listeners.get('click') || [])]) fn({ stopPropagation() {}, preventDefault() {} });
    }
    getBoundingClientRect() {
      return this._rect;
    }
  }

  const html = new MiniEl('html');
  html._rect = { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 };
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  body._rect = { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 };
  html.appendChild(head);
  html.appendChild(body);

  // Visible secondary side-panel scroll host appearing FIRST in DOM order (must NOT be mixed in!)
  const sidePanel = new MiniEl('div');
  sidePanel.setAttribute('data-side-panel', 'true');
  sidePanel._rect = { left: 920, top: 0, right: 1280, bottom: 800, width: 360, height: 800 };
  const sideScrollHost = new MiniEl('div');
  sideScrollHost.setAttribute('data-mcp-app-scroll-host', 'true');
  sideScrollHost.setAttribute('data-thread-id', 'thr-side-999');
  sideScrollHost._rect = { left: 920, top: 40, right: 1280, bottom: 760, width: 360, height: 720 };
  const sideUser = new MiniEl('div');
  sideUser.setAttribute('data-user-message-bubble', '1');
  sideUser.textContent = '侧栏辅助面板提问-不应混入';
  sideScrollHost.appendChild(sideUser);
  sidePanel.appendChild(sideScrollHost);
  body.appendChild(sidePanel);

  // Main surface with TWO visible scroll hosts (one auxiliary split pane + one active main thread with composer)
  const mainSurface = new MiniEl('main');
  mainSurface.setAttribute('data-app-shell-main-surface', 'true');
  mainSurface.setAttribute('data-app-shell-active-page', 'thr-main-001');
  mainSurface._rect = { left: 0, top: 0, right: 920, bottom: 800, width: 920, height: 800 };

  const auxSurface = new MiniEl('div');
  auxSurface.setAttribute('data-app-shell-page-surface', 'true');
  auxSurface.setAttribute('data-thread-id', 'thr-aux-002');
  auxSurface._rect = { left: 0, top: 0, right: 300, bottom: 800, width: 300, height: 800 };
  const auxScrollHost = new MiniEl('div');
  auxScrollHost.setAttribute('data-mcp-app-scroll-host', 'true');
  auxScrollHost._rect = { left: 0, top: 0, right: 300, bottom: 720, width: 300, height: 720 };
  const auxUser = new MiniEl('div');
  auxUser.setAttribute('data-user-message-bubble', '1');
  auxUser.textContent = '非活动分屏容器提问-不应混入';
  auxScrollHost.appendChild(auxUser);
  auxSurface.appendChild(auxScrollHost);
  mainSurface.appendChild(auxSurface);

  const activeSurface = new MiniEl('div');
  activeSurface.setAttribute('data-app-shell-page-surface', 'true');
  activeSurface.setAttribute('data-thread-id', 'thr-main-001');
  activeSurface._rect = { left: 300, top: 0, right: 920, bottom: 800, width: 620, height: 800 };
  const mainScrollHost = new MiniEl('div');
  mainScrollHost.setAttribute('data-mcp-app-scroll-host', 'true');
  mainScrollHost._rect = { left: 300, top: 0, right: 920, bottom: 720, width: 620, height: 720 };
  const mainUser = new MiniEl('div');
  mainUser.setAttribute('data-user-message-bubble', '1');
  mainUser.textContent = '活动主对话容器用户提问';
  const mainAi = new MiniEl('div');
  mainAi.setAttribute('data-markdown-text-style', 'assistant-message');
  mainAi.textContent = '活动主对话容器助手回答';
  mainScrollHost.appendChild(mainUser);
  mainScrollHost.appendChild(mainAi);
  activeSurface.appendChild(mainScrollHost);

  const mainFooter = new MiniEl('div');
  mainFooter.setAttribute('data-composer-footer-responsive', '');
  mainFooter._rect = { left: 320, top: 730, right: 900, bottom: 790, width: 580, height: 60 };
  activeSurface.appendChild(mainFooter);
  mainSurface.appendChild(activeSurface);
  body.appendChild(mainSurface);

  const doc = {
    readyState: 'complete',
    title: 'Codex',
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
    location: { protocol: 'app:', hostname: '-', pathname: '/index.html', search: '', hash: '' },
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

  vm.runInNewContext(built.codexOverlay, sandbox);

  assert.equal(win.__agentFinderReadPageContext().conversationId, 'thr-main-001');
  const trigger = body.querySelector('[data-ag-nav-trigger="1"]');
  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');
  const railHost = body.querySelector('[data-ag-nav-rail="1"]');
  trigger.click();

  const cards = modalHost.shadowRoot.querySelectorAll('.nav-item').map((c) => c.textContent);
  assert.equal(cards.length, 2, '多可见滚动容器并存时，只能采集当前活动主对话容器内的 2 条消息');
  assert.ok(cards.some((txt) => txt.includes('活动主对话容器用户提问')));
  assert.ok(cards.some((txt) => txt.includes('活动主对话容器助手回答')));
  assert.equal(cards.join('\n').includes('侧栏辅助面板提问'), false, '不得混入侧栏可见滚动容器消息');
  assert.equal(cards.join('\n').includes('非活动分屏容器提问'), false, '不得混入非活动分屏可见滚动容器消息');
  assert.equal(railHost.shadowRoot.querySelectorAll('.nav-tick').length, 1);

  // Even if [data-mcp-app-scroll-host] is absent, page-surface selection must still pick ONLY activeSurface (thr-main-001)
  sideScrollHost.removeAttribute('data-mcp-app-scroll-host');
  auxScrollHost.removeAttribute('data-mcp-app-scroll-host');
  mainScrollHost.removeAttribute('data-mcp-app-scroll-host');
  trigger.click(); // close
  trigger.click(); // reopen to re-collect
  assert.equal(win.__agentFinderReadPageContext().conversationId, 'thr-main-001');
  const cardsWithoutMcp = modalHost.shadowRoot.querySelectorAll('.nav-item').map((c) => c.textContent);
  assert.equal(cardsWithoutMcp.length, 2, '缺少 data-mcp-app-scroll-host 时仍应只采集活动 page-surface 内的 2 条消息');
  assert.equal(cardsWithoutMcp.join('\n').includes('非活动分屏容器提问'), false, '缺少 MCP 标记时仍不得混入非活动分屏消息');
});

test('Codex 实测回归：#2 外层全窗 page-surface 包裹侧栏 + 内层 display:contents page-surface 时仍正确识别活跃 threadId、采集当前消息并停靠 FooterActions', (t) => {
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
      this.computedStyle = { display: 'block', visibility: 'visible', flexDirection: 'row' };
      this._rect = { left: 100, top: 100, width: 400, height: 40, right: 500, bottom: 140 };
      this._checkVis = true;
      this._offsetParent = { tagName: 'BODY' };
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
      while (cur) {
        if (cur === doc.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get innerText() { return this.textContent; }
    set innerText(v) { this.textContent = String(v ?? ''); }
    get offsetParent() { return this._offsetParent; }
    checkVisibility() { return this._checkVis; }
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
    click() {
      for (const fn of this.listeners.get('click') || []) {
        fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
      }
    }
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
  html._rect = { left: 0, top: 0, width: 1349, height: 849, right: 1349, bottom: 849 };
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  body._rect = { left: 0, top: 0, width: 1349, height: 849, right: 1349, bottom: 849 };
  html.appendChild(head);
  html.appendChild(body);

  // Outer full-window wrapper with data-app-shell-page-surface="true" enclosing BOTH sidebar and main!
  const outerShell = new MiniEl('div');
  outerShell.setAttribute('data-app-shell-page-surface', 'true');
  outerShell.computedStyle = { display: 'flex', visibility: 'visible' };
  outerShell._rect = { left: 0, top: 0, width: 1349, height: 849, right: 1349, bottom: 849 };

  const sideRow = new MiniEl('div');
  sideRow.setAttribute('data-sidebar-archive-thread-id', '01a26481-294b-7242-b3e0-2fe48ddaba6e');
  sideRow.setAttribute('data-app-action-sidebar-thread-active', 'true');
  sideRow.setAttribute('data-app-action-sidebar-thread-selected', 'true');
  sideRow.setAttribute('data-app-action-sidebar-thread-id', 'local:01a26481-294b-7242-b3e0-2fe48ddaba6e');
  sideRow._rect = { left: 8, top: 547, width: 309, height: 30, right: 317, bottom: 577 };
  outerShell.appendChild(sideRow);

  // Inner display: contents wrapper with 0x0 rect, checkVisibility()=false, offsetParent=null (exact Chromium behavior!)
  const innerContentsSurface = new MiniEl('div');
  innerContentsSurface.setAttribute('data-app-shell-page-surface', 'true');
  innerContentsSurface.className = 'contents';
  innerContentsSurface.computedStyle = { display: 'contents', visibility: 'visible' };
  innerContentsSurface._rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  innerContentsSurface._checkVis = false;
  innerContentsSurface._offsetParent = null;

  const scrollHost = new MiniEl('div');
  scrollHost.setAttribute('data-mcp-app-scroll-host', 'true');
  scrollHost._rect = { left: 325, top: 20, width: 1024, height: 829, right: 1349, bottom: 849 };

  const userBubble = new MiniEl('div');
  userBubble.setAttribute('data-user-message-bubble', 'true');
  userBubble.textContent = '实测 Codex 用户消息';
  const asstMsg = new MiniEl('div');
  asstMsg.setAttribute('data-markdown-text-style', 'assistant-message');
  asstMsg.textContent = '实测 Codex 助手回复';
  scrollHost.appendChild(userBubble);
  scrollHost.appendChild(asstMsg);

  const footerResp = new MiniEl('div');
  footerResp.setAttribute('data-composer-footer-responsive', '');
  footerResp._rect = { left: 469, top: 735, width: 736, height: 98, right: 1205, bottom: 833 };
  const trailing = new MiniEl('div');
  trailing.setAttribute('data-composer-trailing-controls', 'true');
  trailing.className = 'contents';
  trailing.computedStyle = { display: 'contents', visibility: 'visible' };
  trailing._checkVis = false;
  trailing._offsetParent = null;
  trailing._rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  const footerActions = new MiniEl('div');
  footerActions.className = 'FooterActions-YmzKe5 flex shrink-0 items-center ms-auto';
  footerActions.computedStyle = { display: 'flex', visibility: 'visible', flexDirection: 'row' };
  footerActions._rect = { left: 1125, top: 797, width: 72, height: 28, right: 1197, bottom: 825 };
  const dictBtn = new MiniEl('button');
  dictBtn.setAttribute('data-dictation-button', 'idle');
  dictBtn._rect = { left: 1133, top: 797, width: 28, height: 28, right: 1161, bottom: 825 };
  footerActions.appendChild(dictBtn);
  trailing.appendChild(footerActions);
  footerResp.appendChild(trailing);
  scrollHost.appendChild(footerResp);
  innerContentsSurface.appendChild(scrollHost);
  outerShell.appendChild(innerContentsSurface);
  body.appendChild(outerShell);

  const doc = {
    readyState: 'complete',
    title: 'Codex',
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
    location: { protocol: 'app:', hostname: '-', pathname: '/index.html', search: '', hash: '' },
    navigator: { language: 'zh-CN' },
    innerWidth: 1349,
    innerHeight: 849,
    getComputedStyle: (el) => el.computedStyle || { display: 'block', visibility: 'visible' },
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

  vm.runInNewContext(built.codexOverlay, sandbox);
  assert.equal(win.__agentFinderReadPageContext().conversationId, '01a26481-294b-7242-b3e0-2fe48ddaba6e');

  const trigger = body.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(trigger, '应挂载检索按钮');
  assert.equal(trigger.parentElement, footerActions, '应穿透 display:contents page-surface 停靠到 FooterActions');

  trigger.click();
  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');
  const cards = modalHost.shadowRoot.querySelectorAll('.nav-item').map((c) => c.textContent);
  assert.equal(cards.length, 2, '应穿透 display:contents page-surface 准确采集当前对话 2 条消息');
});

test('Codex 修复回归：侧栏行跨对话跳转、跳过危险按钮、markdown 链接归一化、长输入框停靠与 rAF 合并监听', async (t) => {
  const built = buildArtifacts();
  const timers = new Set();

  class MiniEl {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = 1;
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; }, getPropertyValue(k) { return this[k] || ''; } };
      this.className = '';
      this.classList = {
        _set: new Set(),
        add: (...xs) => xs.forEach((x) => this.classList._set.add(x)),
        remove: (...xs) => xs.forEach((x) => this.classList._set.delete(x)),
        toggle: (x, force) => {
          const on = force === undefined ? !this.classList._set.has(x) : Boolean(force);
          if (on) this.classList._set.add(x); else this.classList._set.delete(x);
          return on;
        },
        contains: (x) => this.classList._set.has(x),
      };
      this.listeners = new Map();
      this._textContent = '';
      this._rect = { left: 0, top: 0, width: 100, height: 30, right: 100, bottom: 30 };
      this.computedStyle = { display: 'flex', visibility: 'visible', flexDirection: 'row', position: 'relative' };
      this.shadowRoot = null;
      this.offsetParent = {};
    }
    get textContent() { return this._textContent + this.children.map((c) => c.textContent || '').join(''); }
    set textContent(v) { this.children = []; this._textContent = String(v ?? ''); }
    get innerText() { return this._textContent || this.children.map((c) => c.innerText || c.textContent || '').join(' '); }
    set innerText(v) { this.textContent = String(v ?? ''); }
    get isConnected() { return true; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }
    setAttribute(k, v) {
      this.attributes.set(String(k), String(v));
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) { return this.attributes.has(String(k)) ? this.attributes.get(String(k)) : null; }
    hasAttribute(k) { return this.attributes.has(String(k)); }
    removeAttribute(k) { this.attributes.delete(String(k)); }
    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child); else this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    contains(target) {
      let cur = target;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    }
    matches(sel) {
      const matchSimple = (el, simple) => {
        if (!el || el.nodeType !== 1) return false;
        if (simple.startsWith('.')) return el.classList.contains(simple.slice(1)) || String(el.className || '').split(/\s+/).includes(simple.slice(1));
        const tagMatch = simple.match(/^[a-z0-9-]+/i);
        let rest = simple;
        if (tagMatch) {
          if (el.tagName !== tagMatch[0].toUpperCase()) return false;
          rest = simple.slice(tagMatch[0].length);
        }
        const attrs = rest.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g);
        let sawAttr = false;
        for (const m of attrs) {
          sawAttr = true;
          const k = m[1];
          const v = m[2];
          if (!el.attributes.has(k)) return false;
          if (v !== undefined && el.attributes.get(k) !== v) return false;
        }
        return sawAttr || Boolean(tagMatch);
      };
      return String(sel || '').split(',').map((s) => s.trim()).filter(Boolean).some((s) => {
        const parts = s.split(/\s+/).filter(Boolean);
        if (!matchSimple(this, parts[parts.length - 1])) return false;
        let cur = this.parentElement;
        for (let i = parts.length - 2; i >= 0; i -= 1) {
          while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement;
          if (!cur) return false;
          cur = cur.parentElement;
        }
        return true;
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) { if (cur.matches?.(sel)) return cur; cur = cur.parentElement; }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.matches?.(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getBoundingClientRect() { return this._rect; }
    checkVisibility() { return true; }
    attachShadow() {
      const root = new MiniEl('shadow-root');
      root.host = this;
      this.shadowRoot = root;
      return root;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    click() {
      for (const fn of this.listeners.get('click') || []) fn({ type: 'click', target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
    }
    focus() {}
    compareDocumentPosition() { return 4; }
  }

  const html = new MiniEl('html');
  html._rect = { left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800 };
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  body._rect = { left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800 };
  html.appendChild(head);
  html.appendChild(body);

  const aside = new MiniEl('aside');
  const rowTarget = new MiniEl('div');
  rowTarget.setAttribute('data-app-action-sidebar-thread-row', 'true');
  rowTarget.setAttribute('data-app-action-sidebar-thread-id', 'local:thr-jump-999');
  let rowClicks = 0;
  let archiveClicks = 0;
  let nestedArchiveClicks = 0;
  rowTarget.addEventListener('click', () => { rowClicks += 1; });

  const archiveBtn = new MiniEl('button');
  archiveBtn.setAttribute('data-sidebar-archive-thread-id', 'thr-jump-999');
  archiveBtn.setAttribute('aria-label', 'Archive thread');
  archiveBtn.addEventListener('click', () => { archiveClicks += 1; });

  const nestedBare = new MiniEl('div');
  nestedBare.setAttribute('data-sidebar-archive-thread-id', 'thr-jump-999');
  nestedBare.addEventListener('click', () => { nestedArchiveClicks += 1; });

  rowTarget.appendChild(archiveBtn);
  rowTarget.appendChild(nestedBare);
  aside.appendChild(rowTarget);

  const titleUnsafeBtn = new MiniEl('button');
  titleUnsafeBtn.setAttribute('data-app-action-sidebar-thread-id', 'local:thr-unsafe-title');
  titleUnsafeBtn.setAttribute('title', 'Delete thread');
  let titleUnsafeClicks = 0;
  titleUnsafeBtn.addEventListener('click', () => { titleUnsafeClicks += 1; });
  aside.appendChild(titleUnsafeBtn);

  const safeTitledRow = new MiniEl('div');
  safeTitledRow.setAttribute('data-app-action-sidebar-thread-row', 'true');
  safeTitledRow.setAttribute('data-app-action-sidebar-thread-id', 'local:thr-safe-delete-title');
  safeTitledRow.setAttribute('title', 'Fix delete button bug');
  let safeTitledRowClicks = 0;
  safeTitledRow.addEventListener('click', () => { safeTitledRowClicks += 1; });
  aside.appendChild(safeTitledRow);
  body.appendChild(aside);

  // Collapsed disclosure row whose rendered textContent has no markdown link URL
  const main = new MiniEl('main');
  main.setAttribute('data-app-shell-main-surface', 'true');
  const scrollHost = new MiniEl('div');
  scrollHost.setAttribute('data-mcp-app-scroll-host', 'true');
  const disclosureBtn = new MiniEl('button');
  let disclosureClicked = false;
  disclosureBtn.addEventListener('click', () => {
    disclosureClicked = true;
    winEl.setAttribute('data-open', 'true');
  });
  const winEl = new MiniEl('div');
  winEl.setAttribute('data-turn-activity-window', 'true');
  winEl.setAttribute('data-open', 'false');
  const rowText = new MiniEl('div');
  rowText.setAttribute('data-transcript-key', 'k1');
  rowText.textContent = 'Check Docs page and logo preview here';
  winEl.appendChild(rowText);
  scrollHost.appendChild(disclosureBtn);
  scrollHost.appendChild(winEl);

  // Tall multi-line composer footer (180px <= 220px should STILL dock!)
  const footer = new MiniEl('div');
  footer.setAttribute('data-composer-footer-responsive', '');
  footer._rect = { left: 200, top: 600, width: 700, height: 180, right: 900, bottom: 780 };
  const trailing = new MiniEl('div');
  trailing.setAttribute('data-composer-trailing-controls', 'true');
  trailing._rect = { left: 600, top: 600, width: 300, height: 180, right: 900, bottom: 780 };
  const submitBtn = new MiniEl('button');
  submitBtn.setAttribute('type', 'submit');
  trailing.appendChild(submitBtn);
  footer.appendChild(trailing);
  main.appendChild(scrollHost);
  main.appendChild(footer);
  body.appendChild(main);

  const storage = new Map();
  const doc = {
    readyState: 'complete',
    documentElement: html,
    head,
    body,
    title: 'Codex Regression',
    createElement: (tag) => new MiniEl(tag),
    querySelector: (s) => html.querySelector(s),
    querySelectorAll: (s) => html.querySelectorAll(s),
    addEventListener() {},
    removeEventListener() {},
  };

  let rafSeq = 1;
  const rafQueue = new Map();
  let observerInst = null;
  class MockMutationObserver {
    constructor(cb) { this.cb = cb; observerInst = this; }
    observe() {}
    disconnect() {}
    trigger(recs) { this.cb(recs, this); }
  }

  const win = {
    location: { protocol: 'app:', hostname: '-', pathname: '/index.html', search: '', hash: '', href: 'app://-/index.html' },
    navigator: { language: 'zh-CN' },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    getComputedStyle: (el) => el?.computedStyle || { display: 'flex', visibility: 'visible', flexDirection: 'row' },
    requestAnimationFrame: (cb) => { const id = rafSeq++; rafQueue.set(id, cb); return id; },
    cancelAnimationFrame: (id) => { rafQueue.delete(id); },
    addEventListener() {},
    removeEventListener() {},
    document: doc,
  };
  win.window = win;
  win.self = win;
  win.top = win;

  t.after(() => {
    win.__agentFinderCleanup?.();
    for (const id of timers) clearInterval(id);
  });

  vm.runInNewContext(built.codexOverlay, {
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
    MutationObserver: MockMutationObserver,
    console,
  });

  // 1) Tall multi-line composer (180px <= 220px) stays docked instead of popping out to floating
  const trigger = body.querySelector('[data-ag-nav-trigger="1"]');
  assert.ok(trigger, 'trigger should mount');
  assert.equal(trigger.getAttribute('data-ag-nav-floating'), null, '180px tall composer must stay docked');

  // 2) Cross-conversation jump clicks sidebar thread row (stripping local:) and never clicks archive/title-delete buttons
  const ctx = win.__agentFinderReadPageContext();
  win.__agentFinderUpdate({
    conversationId: null,
    projectHistory: {
      status: 'ok',
      revision: 'rev-jump',
      projectLabel: 'demo',
      itemCount: 3,
      items: [
        { id: 'j1', conversationId: 'thr-jump-999', convTitle: 'Jump Target', role: 'user', text: 'hello' },
        { id: 'j2', conversationId: 'thr-unsafe-title', convTitle: 'Unsafe', role: 'user', text: 'world' },
        { id: 'j3', conversationId: 'thr-safe-delete-title', convTitle: 'Fix delete button bug', role: 'user', text: 'bugfix' },
      ],
      current: { status: 'empty', revision: '', itemCount: 0, compactedCount: 0, items: [] },
    },
  }, ctx.docToken);

  trigger.click();
  const modalHost = body.querySelector('[data-ag-nav-modal="1"]');
  const histTab = modalHost.shadowRoot.querySelectorAll('.nav-tab-btn').find((b) => b.textContent.includes('同项目历史'));
  histTab.click();
  const openBtn = modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn').find((b) => b.textContent.includes('打开'));
  openBtn.click();
  assert.equal(rowClicks, 1, 'should click enclosing sidebar thread row');
  assert.equal(archiveClicks, 0, 'must NOT click archive button');
  assert.equal(nestedArchiveClicks, 0, 'must NOT click nested bare archive-id element');

  const unsafeOpenBtn = modalHost.shadowRoot.querySelectorAll('.nav-item')[1].querySelectorAll('.nav-act-btn').find((b) => b.textContent.includes('打开'));
  unsafeOpenBtn.click();
  assert.equal(titleUnsafeClicks, 0, 'must NOT click button whose title matches unsafe action');

  const safeTitledOpenBtn = modalHost.shadowRoot.querySelectorAll('.nav-item')[2].querySelectorAll('.nav-act-btn').find((b) => b.textContent.includes('打开'));
  safeTitledOpenBtn.click();
  assert.equal(safeTitledRowClicks, 1, 'should click sidebar thread row even when conversation title contains "delete"');

  // 3) rAF coalescing + Text node safety (nodeType: 3, no .closest)
  assert.ok(observerInst);
  observerInst.trigger([{ type: 'childList', target: { nodeType: 3, parentElement: main } }]);
  observerInst.trigger([{ type: 'childList', target: main }]);
  assert.equal(rafQueue.size, 1, 'burst mutations must coalesce into a single requestAnimationFrame');
  for (const [, cb] of Array.from(rafQueue.entries())) { rafQueue.clear(); cb(); }

  // 4) Collapsed markdown link & image normalization matches DOM textContent
  win.__agentFinderUpdate({
    conversationId: null,
    projectHistory: {
      status: 'ok',
      revision: 'rev-jump',
      unchanged: true,
      current: {
        status: 'ok',
        revision: 'cur-md',
        itemCount: 1,
        compactedCount: 0,
        items: [{
          id: 'md1',
          idx: 0,
          role: 'assistant',
          text: 'Check [Docs](https://example.com/a_(b)) page and ![logo](https://example.com/l.png) preview here',
          beforeCompact: true,
        }],
      },
    },
  }, ctx.docToken);
  const modalHost2 = body.querySelector('[data-ag-nav-modal="1"]');
  trigger.click();
  const curTab = modalHost2.shadowRoot.querySelectorAll('.nav-tab-btn').find((b) => b.textContent.includes('当前对话'));
  curTab.click();
  const itemsNow = modalHost2.shadowRoot.querySelectorAll('.nav-item');
  const btnsNow = itemsNow[0]?.querySelectorAll('.nav-act-btn').map((b) => b.textContent);
  const locateBtn = itemsNow[0]?.querySelectorAll('.nav-act-btn').find((b) => b.textContent.includes('定位'));
  assert.ok(locateBtn, `expected 定位 button, got items=${itemsNow.length} btns=${JSON.stringify(btnsNow)} tab=${modalHost2.shadowRoot.querySelector('.nav-tab-btn.is-active')?.textContent}`);
  locateBtn.click();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(disclosureClicked, true, 'markdown link/image stripping must allow revealing collapsed disclosure');
});

test('Codex history collector: system-injected user filter, thread_source sibling filter, dom-* skips JSONL, multi-segment truncated JSON', sqliteOpt, (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'state_5.sqlite');
  const historyPath = path.join(dir, 'thread_history_1.sqlite');
  const sessionsDir = path.join(dir, 'sessions', '2026', '12', '26');
  fs.mkdirSync(sessionsDir, { recursive: true });
  // Place a JSONL file that would only appear if collectFromJsonlFallback() ran
  fs.writeFileSync(
    path.join(sessionsDir, 'rollout-dom-fallback.jsonl'),
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-26T00:00:00.000Z',
      payload: { id: 'jsonl-only-sentinel', cwd: '/repo/demo' },
    }) + '\n' +
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-26T00:01:00.000Z',
      payload: { type: 'user_message', message: 'JSONL_SENTINEL_SHOULD_NOT_LOAD' },
    }) + '\n'
  );

  const sdb = new DatabaseSync(statePath);
  sdb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER,
      cwd TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      first_user_message TEXT NOT NULL DEFAULT '',
      name TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      git_branch TEXT,
      git_origin_url TEXT,
      thread_source TEXT
    );
  `);
  const insertThread = sdb.prepare(
    `INSERT INTO threads (id, updated_at_ms, cwd, title, git_origin_url, thread_source) VALUES (?, ?, ?, ?, ?, ?)`
  );
  insertThread.run('thr-main', 5000, '/repo/demo', 'Main Thread', 'https://github.com/o/demo.git', 'user');
  insertThread.run('thr-subagent', 6000, '/repo/demo', 'Subagent Thread', 'https://github.com/o/demo.git', 'subagent');
  insertThread.run('thr-guard', 6100, '/repo/demo', 'Guard Thread', 'https://github.com/o/demo.git', 'guardian_review');
  insertThread.run('thr-auto', 6200, '/repo/demo', 'Auto Thread', 'https://github.com/o/demo.git', 'automation');
  insertThread.run('thr-sibling', 4000, '/repo/demo', 'Normal Sibling', 'https://github.com/o/demo.git', 'user');
  sdb.close();

  const hdb = new DatabaseSync(historyPath);
  hdb.exec(`
    CREATE TABLE thread_items (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL DEFAULT '',
      item_id TEXT NOT NULL,
      item_type TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      created_at_ms INTEGER,
      item_json TEXT NOT NULL
    );
  `);
  const insertItem = hdb.prepare(
    `INSERT INTO thread_items (thread_id, item_id, item_type, rollout_ordinal, created_at_ms, item_json) VALUES (?, ?, ?, ?, ?, ?)`
  );
  // System-injected user text in SQLite should be filtered out
  insertItem.run('thr-main', 'sys-1', 'userMessage', 1, 5001, JSON.stringify({
    type: 'userMessage',
    content: [{ type: 'text', text: '# AGENTS.md instructions for /repo/demo\nsecret' }],
  }));
  insertItem.run('thr-main', 'usr-1', 'userMessage', 2, 5002, JSON.stringify({
    type: 'userMessage',
    content: [{ type: 'text', text: 'Real user prompt' }],
  }));
  // Truncated multi-segment JSON exceeding maxItemJsonChars=140
  const multiJson = '{"type":"agentMessage","content":[{"type":"text","text":"SEGMENT_ONE"},{"type":"text","text":"SEGMENT_TWO ' + 'x'.repeat(200) + '"}]}';
  insertItem.run('thr-sibling', 'ai-multi', 'agentMessage', 1, 4001, multiJson);
  insertItem.run('thr-subagent', 'sa-1', 'userMessage', 1, 6001, JSON.stringify({
    type: 'userMessage',
    content: [{ type: 'text', text: 'Subagent own message' }],
  }));
  hdb.close();

  const collect = createCodexHistoryCollector({
    codexDir: dir,
    stateDbPath: statePath,
    historyDbPath: historyPath,
    sessionsDir,
    DatabaseSyncCtor: DatabaseSync,
    maxItemJsonChars: 140,
  });

  const mainRes = collect({ conversationId: 'thr-main' });
  assert.equal(mainRes.current.itemCount, 1, 'system-injected userMessage in SQLite must be filtered out');
  assert.equal(mainRes.current.items[0].text, 'Real user prompt');
  assert.deepEqual(
    [...new Set(mainRes.items.map((it) => it.conversationId))],
    ['thr-sibling'],
    'noisy thread_source siblings (subagent/guardian_review/automation) must be filtered out'
  );
  assert.ok(mainRes.items[0].text.includes('SEGMENT_ONE'), 'truncated multi-segment JSON keeps first text segment');
  assert.ok(mainRes.items[0].text.includes('SEGMENT_TWO'), 'truncated multi-segment JSON joins second text segment');

  // Opening a noisy thread itself MUST NOT hide its own current messages
  const subRes = collect({ conversationId: 'thr-subagent' });
  assert.equal(subRes.current.itemCount, 1);
  assert.equal(subRes.current.items[0].text, 'Subagent own message');

  // Transient dom-* ID must NOT fall back to expensive JSONL scan when state_5.sqlite is healthy
  const domRes = collect({ conversationId: 'dom-abc123_42' });
  assert.equal(domRes.status, 'ok');
  assert.equal(domRes.projectKey, 'codex:all');
  assert.equal(domRes.items.some((it) => it.text.includes('JSONL_SENTINEL_SHOULD_NOT_LOAD')), false);
});

test('Codex overlay reports hasComposer: false on Plugins page with hidden chat composer and visible generic search input', (t) => {
  const built = buildArtifacts({ write: false });
  const timers = new Set();

  class MiniEl {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = 1;
      this.isConnected = true;
      this.attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this.style = {};
      this.hidden = false;
      this.computedStyle = { display: 'block', visibility: 'visible' };
      this._rect = { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 };
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'hidden') this.hidden = true;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
      if (k === 'hidden') this.hidden = false;
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentElement = null; }
    getBoundingClientRect() { return this._rect; }
    contains(node) {
      let cur = node;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    }
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
        const tagM = part.match(/^([a-z0-9]+)/i);
        if (tagM && this.tagName !== tagM[1].toUpperCase()) return false;
        const attrRe = /\[([a-z0-9-]+)(?:(\*?=)"([^"]*)")?\]/gi;
        let m;
        while ((m = attrRe.exec(part))) {
          if (!this.hasAttribute(m[1])) return false;
          if (m[2] === '=' && this.getAttribute(m[1]) !== m[3]) return false;
          if (m[2] === '*=' && !String(this.getAttribute(m[1]) || '').includes(m[3])) return false;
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
        for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    addEventListener() {}
    removeEventListener() {}
  }

  const html = new MiniEl('html');
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  html.appendChild(head);
  html.appendChild(body);

  const main = new MiniEl('main');
  main.setAttribute('data-app-shell-main-surface', 'true');
  body.appendChild(main);

  // Visible Plugins page with generic textarea & contenteditable search inputs
  const pluginsSurface = new MiniEl('div');
  pluginsSurface.setAttribute('data-app-shell-page-surface', 'true');
  pluginsSurface.setAttribute('data-app-shell-page-id', 'plugins');
  const searchTextarea = new MiniEl('textarea');
  const searchEditable = new MiniEl('div');
  searchEditable.setAttribute('contenteditable', 'true');
  pluginsSurface.appendChild(searchTextarea);
  pluginsSurface.appendChild(searchEditable);
  main.appendChild(pluginsSurface);

  // Hidden chat surface underneath with real composer footer
  const hiddenChatSurface = new MiniEl('div');
  hiddenChatSurface.setAttribute('data-app-shell-page-surface', 'true');
  hiddenChatSurface.style.display = 'none';
  hiddenChatSurface.computedStyle = { display: 'none', visibility: 'visible' };
  const hiddenFooter = new MiniEl('div');
  hiddenFooter.setAttribute('data-composer-footer-responsive', '1');
  hiddenFooter._rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  const hiddenScrollHost = new MiniEl('div');
  hiddenScrollHost.setAttribute('data-mcp-app-scroll-host', 'true');
  hiddenChatSurface.appendChild(hiddenScrollHost);
  hiddenChatSurface.appendChild(hiddenFooter);
  main.appendChild(hiddenChatSurface);

  const storage = new Map();
  const doc = {
    readyState: 'complete',
    documentElement: html,
    head,
    body,
    title: '插件',
    createElement: (tag) => new MiniEl(tag),
    querySelector: (s) => html.querySelector(s),
    querySelectorAll: (s) => html.querySelectorAll(s),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    location: { protocol: 'app:', hostname: '-', pathname: '/index.html', search: '', hash: '', href: 'app://-/index.html' },
    navigator: { language: 'zh-CN' },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    getComputedStyle: (el) => el?.computedStyle || { display: 'block', visibility: 'visible' },
    addEventListener() {},
    removeEventListener() {},
    document: doc,
  };
  win.window = win;
  win.self = win;
  win.top = win;

  t.after(() => {
    win.__agentFinderCleanup?.();
    for (const id of timers) clearInterval(id);
  });

  vm.runInNewContext(built.codexOverlay, {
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
  });

  const pluginsCtx = win.__agentFinderReadPageContext();
  assert.equal(pluginsCtx.conversationId, null);
  assert.equal(pluginsCtx.hasComposer, false);

  // Reveal chat surface -> hasComposer flips back to true
  hiddenChatSurface.style.display = 'block';
  hiddenChatSurface.computedStyle = { display: 'block', visibility: 'visible' };
  hiddenFooter._rect = { left: 200, top: 600, width: 700, height: 64, right: 900, bottom: 664 };
  assert.equal(win.__agentFinderReadPageContext().hasComposer, true);
});
