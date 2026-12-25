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

  // 3) Add Codex composer footer -> trigger snaps cleanly into [data-composer-trailing-controls]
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
