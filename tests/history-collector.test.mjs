import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pushProjectHistoryToTarget } from '../src/adapters/antigravity/cdp-daemon.mjs';
import { createProjectHistoryCollector } from '../src/adapters/antigravity/history-collector.mjs';

const require = createRequire(import.meta.url);
let DatabaseSync;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
} catch {}
const sqliteOpt = DatabaseSync ? {} : { skip: 'node:sqlite unavailable' };
const SECONDS = 1_800_000_000;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-project-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function varint(number) {
  const result = [];
  let value = BigInt(number);
  do {
    const byte = Number(value & 0x7fn);
    value >>= 7n;
    result.push(byte | (value ? 0x80 : 0));
  } while (value);
  return Buffer.from(result);
}

const concat = (...fields) => Buffer.concat(fields);
const int = (field, value) => concat(varint(field * 8), varint(value));
const bytes = (field, value) => concat(varint(field * 8 + 2), varint(value.length), value);
const string = (field, value) => bytes(field, Buffer.from(value));
const timestamp = (seconds, nanos = 0) => concat(int(1, seconds), int(2, nanos));

function trajectory(id, { slug = '', remote = '', uri = '', alternateUri = '', fallbackUri = '', branch = '', created = SECONDS } = {}) {
  const workspace = concat(string(1, uri), string(2, alternateUri),
    bytes(3, concat(string(1, slug), string(2, remote))), string(4, branch));
  return concat(bytes(1, workspace), created === null ? Buffer.alloc(0) : bytes(2, timestamp(created)),
    string(6, id), string(7, fallbackUri));
}

function attachment({ name = '', mimeType = '', path = '' }) {
  return bytes(9, concat(string(1, mimeType), string(4, name), string(5, path)));
}

function stepPayload({ role = 'user', text = '', seconds, attachments = [], toolOnly = false }) {
  const time = seconds === undefined ? Buffer.alloc(0) : bytes(5, bytes(1, int(1, seconds)));
  const message = role === 'user' ? concat(string(2, text), ...attachments.map(attachment))
    : concat(string(1, text), toolOnly ? bytes(2, string(1, 'tool call')) : Buffer.alloc(0));
  return concat(time, bytes(role === 'user' ? 19 : 20, message));
}

function insertStep(db, idx, options, withMetadata = true) {
  const statement = withMetadata
    ? 'INSERT INTO steps(idx, step_type, metadata, step_payload, status) VALUES (?, ?, ?, ?, 1)'
    : 'INSERT INTO steps(idx, step_type, step_payload, status) VALUES (?, ?, ?, 1)';
  const args = [idx, options.role === 'assistant' ? 15 : (options.stepType ?? 14)];
  if (withMetadata) args.push(options.metadata ?? null);
  db.prepare(statement).run(...args, stepPayload(options));
}

function makeConversation(dir, id, options = {}) {
  const db = new DatabaseSync(join(dir, `${id}.db`));
  const withMetadata = options.withMetadata !== false;
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob(id TEXT PRIMARY KEY, data BLOB)');
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
    db.exec(`CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, ${withMetadata ? 'metadata BLOB,' : ''} step_payload BLOB, status INTEGER)`);
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run(options.rowId ?? 'main', trajectory(id, options));
    for (const [i, step] of (options.steps ?? [{ text: `message ${id}`, seconds: SECONDS }]).entries()) {
      insertStep(db, i + 1, step, withMetadata);
    }
  } finally {
    db.close();
  }
}

const empty = status => ({
  status, unchanged: false, revision: '', projectKey: null, projectLabel: '',
  conversationCount: 0, itemCount: 0, items: [],
  current: { status, unchanged: false, revision: '', itemCount: 0, compactedCount: 0, items: [] },
});
const disabled = {
  status: 'disabled', unchanged: true, revision: '',
  current: { status: 'disabled', unchanged: true, revision: '', itemCount: 0, compactedCount: 0 },
};
const ids = result => result.items.map(item => item.conversationId);

test('归并优先级覆盖 slug、remote、worktree、备用 URI 与普通目录隔离', sqliteOpt, t => {
  const dir = tempDir(t);
  const wt = 'file:///Users/test/.gemini/antigravity/worktrees/Anti%20Gravity%20%E6%B1%89%E5%8C%96/';
  makeConversation(dir, 'slug', { slug: '  Owner/Repo ', remote: 'https://wrong.test/x/y', uri: `${wt}main` });
  makeConversation(dir, 'slugOld', { slug: 'owner/repo', uri: 'file:///different/path', branch: 'old' });
  makeConversation(dir, 'remote', { remote: 'https://user@GitHub.COM/Owner/Repo.git/', uri: `${wt}main` });
  makeConversation(dir, 'remoteSsh', { remote: 'git@github.com:owner/repo.git' });
  makeConversation(dir, 'remoteUrlSsh', { remote: 'ssh://git@github.com/owner/repo.git' });
  makeConversation(dir, 'wt', { uri: `${wt}main` });
  makeConversation(dir, 'wtOld', { alternateUri: `${wt}another`, rowId: 'legacy' });
  makeConversation(dir, 'wtFallback', { fallbackUri: `${wt}third` });
  makeConversation(dir, 'dir', { uri: 'file:///Users/test/My%20Project/' });
  makeConversation(dir, 'dirOld', { uri: 'file:///Users/test/My%20Project' });
  makeConversation(dir, 'otherDir', { uri: 'file:///Users/test/Other%20Project' });
  makeConversation(dir, 'noProject');
  const collect = createProjectHistoryCollector({ conversationsDir: dir });

  const slug = collect({ conversationId: 'slug' });
  assert.equal(slug.projectKey, 'git:owner/repo');
  assert.equal(slug.projectLabel, 'Repo');
  assert.deepEqual(ids(slug), ['slugOld']);
  const remote = collect({ conversationId: 'remote' });
  assert.equal(remote.projectKey, 'git:github.com/owner/repo');
  assert.equal(remote.projectLabel, 'repo');
  assert.deepEqual(ids(remote), ['remoteSsh', 'remoteUrlSsh']);
  const worktree = collect({ conversationId: 'wt' });
  assert.equal(worktree.projectKey, 'wt:anti gravity 汉化');
  assert.equal(worktree.projectLabel, 'Anti Gravity 汉化');
  assert.deepEqual(ids(worktree), ['wtFallback', 'wtOld']);
  assert.equal(collect({ conversationId: 'wtFallback' }).projectKey, worktree.projectKey);
  const directory = collect({ conversationId: 'dir' });
  assert.equal(directory.projectKey, 'dir:/Users/test/My Project');
  assert.equal(directory.projectLabel, 'My Project');
  assert.deepEqual(ids(directory), ['dirOld']);
  const noProject = collect({ conversationId: 'noProject' });
  assert.equal(noProject.status, 'empty');
  assert.equal(noProject.projectKey, null);
  assert.deepEqual(noProject.items, []);
  assert.equal(noProject.current.status, 'ok');
  assert.equal(noProject.current.itemCount, 1);
  assert.equal(noProject.current.items[0].text, 'message noProject');
});

test('提取原话、附件、可见 AI 回复与完整链接，按指定时间戳顺序回退', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  makeConversation(dir, 'current', { slug, steps: [{ text: 'current must be excluded', seconds: SECONDS + 100 }] });
  const longText = `第一行\n第二行 ${'甲'.repeat(490)} https://example.com/a， https://example.com/a。 https://example.com/b)]`;
  const attachmentList = [{ name: 'source.png', mimeType: 'image/png', path: '/private/unused.png' },
    { path: '/private/report.pdf', mimeType: 'application/pdf' }];
  makeConversation(dir, 'history', { slug, branch: 'feature', steps: [
    { text: longText, seconds: SECONDS + 1, attachments: attachmentList },
    { role: 'assistant', text: '乙'.repeat(430) + ' https://example.com/answer！', seconds: SECONDS + 2 },
    { role: 'assistant', text: '  ', toolOnly: true, seconds: SECONDS + 200 },
    { role: 'assistant', toolOnly: true, seconds: SECONDS + 201 },
    { text: '  ', attachments: [{ name: 'only.txt', mimeType: 'text/plain' }],
      metadata: bytes(6, timestamp(SECONDS + 3, 456_000_000)) },
    { text: '  ', seconds: SECONDS + 9 },
    { stepType: 23, text: 'ignored step', seconds: SECONDS + 10 },
    { role: 'assistant', text: 'creation fallback' },
  ] });
  makeConversation(dir, 'legacy', { slug, withMetadata: false, created: null, steps: [{ role: 'assistant', text: 'mtime fallback' }] });
  const result = createProjectHistoryCollector({ conversationsDir: dir })({ conversationId: 'current' });
  const mtimeMs = statSync(join(dir, 'legacy.db')).mtimeMs;
  assert.equal(result.status, 'ok');
  assert.equal(result.conversationCount, 2);
  assert.equal(result.itemCount, 5);
  assert.match(result.revision, /^[0-9a-f]{12}$/);
  assert.deepEqual(result.items.map(item => item.timestampMs), [mtimeMs, (SECONDS + 3) * 1000 + 456,
    (SECONDS + 2) * 1000, (SECONDS + 1) * 1000, SECONDS * 1000].sort((a, b) => b - a));
  const expectedTitle = longText.replace(/\s+/g, ' ').slice(0, 48);
  const byId = new Map(result.items.map(item => [item.id, item]));
  assert.deepEqual(byId.get('history:1'), {
    id: 'history:1', conversationId: 'history', convTitle: expectedTitle, branch: 'feature', role: 'user',
    text: longText, urls: ['https://example.com/a', 'https://example.com/b'],
    attachments: [{ name: 'source.png', mimeType: 'image/png' }, { name: 'report.pdf', mimeType: 'application/pdf' }],
    timestampMs: (SECONDS + 1) * 1000,
  });
  assert.deepEqual(byId.get('history:2'), {
    id: 'history:2', conversationId: 'history', convTitle: expectedTitle, branch: 'feature', role: 'assistant',
    text: '乙'.repeat(430) + ' https://example.com/answer！', urls: ['https://example.com/answer'], attachments: [], timestampMs: (SECONDS + 2) * 1000,
  });
  assert.equal(byId.get('history:5').text, '');
  assert.deepEqual(byId.get('history:5').attachments, [{ name: 'only.txt', mimeType: 'text/plain' }]);
  assert.equal(byId.get('legacy:1').convTitle, 'legacy');
  assert.equal(byId.get('legacy:1').timestampMs, mtimeMs);
});

test('限制最新会话、每会话消息、全局条目及附件和链接数量', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  makeConversation(dir, 'current', { slug });
  makeConversation(dir, 'old', { slug, steps: [{ text: 'old', seconds: SECONDS - 1 }] });
  makeConversation(dir, 'older', { slug, steps: [{ text: 'original title', seconds: SECONDS + 1 },
    { text: 'second', seconds: SECONDS + 2 }, { text: 'latest', seconds: SECONDS + 3 }] });
  const links = Array.from({ length: 25 }, (_, i) => `https://example.com/${i}`);
  const attachments = Array.from({ length: 25 }, (_, i) => ({ name: `${i}.txt`, mimeType: 'text/plain' }));
  makeConversation(dir, 'latest', { slug, steps: [{ text: 'first', seconds: SECONDS + 4 },
    { text: links.join(' '), attachments, seconds: SECONDS + 5 }] });
  const result = createProjectHistoryCollector({ conversationsDir: dir, maxConversations: 2, maxItemsPerConv: 1, maxTotalItems: 2 })({ conversationId: 'current' });
  assert.equal(result.conversationCount, 2);
  assert.deepEqual(result.items.map(item => item.id), ['latest:2', 'older:3']);
  assert.equal(result.items[1].convTitle, 'original title');
  assert.deepEqual(result.items[0].urls, links.slice(0, 20));
  assert.deepEqual(result.items[0].attachments, attachments.slice(0, 20));
  const capped = createProjectHistoryCollector({ conversationsDir: dir, maxConversations: 2, maxItemsPerConv: 2, maxTotalItems: 3 })({ conversationId: 'current' });
  assert.deepEqual(capped.items.map(item => item.id), ['latest:2', 'latest:1', 'older:3']);
});

test('增量缓存未修改库零重读，更新、删除、切换项目会刷新 revision', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  makeConversation(dir, 'current', { slug });
  makeConversation(dir, 'history', { slug });
  makeConversation(dir, 'other', { slug: 'another/repo' });
  const opened = [];
  class CountingDb {
    constructor(location, options) {
      assert.equal(options.readOnly, true);
      const db = new DatabaseSync(location, options);
      opened.push(location);
      return db;
    }
  }
  const collect = createProjectHistoryCollector({ conversationsDir: dir, DatabaseSyncCtor: CountingDb });
  const first = collect({ conversationId: 'current' });
  assert.equal(opened.length, 3);
  assert.deepEqual(collect({ conversationId: 'current', knownRevision: first.revision }), {
    status: 'ok', unchanged: true, revision: first.revision, projectKey: first.projectKey, projectLabel: first.projectLabel,
    conversationCount: 1, itemCount: 1,
    current: first.current,
  });
  assert.equal(opened.length, 3);
  const db = new DatabaseSync(join(dir, 'history.db'));
  try {
    insertStep(db, 2, { role: 'assistant', text: 'new response', seconds: SECONDS + 1 });
  } finally {
    db.close();
  }
  const updated = collect({ conversationId: 'current', knownRevision: first.revision });
  assert.equal(updated.unchanged, false);
  assert.notEqual(updated.revision, first.revision);
  assert.equal(updated.items[0].text, 'new response');
  assert.equal(opened.length, 4);
  rmSync(join(dir, 'history.db'));
  const deleted = collect({ conversationId: 'current', knownRevision: updated.revision });
  assert.equal(deleted.unchanged, false);
  assert.deepEqual(deleted.items, []);
  assert.equal(deleted.conversationCount, 0);
  const other = collect({ conversationId: 'other', knownRevision: deleted.revision });
  assert.equal(other.unchanged, false);
  assert.equal(other.projectKey, 'git:another/repo');
  assert.notEqual(other.revision, deleted.revision);
  assert.equal(other.current.status, 'ok');
  assert.equal(other.current.items[0].text, 'message other');
  // 切换当前会话时：other.db 以 current 全量模式重读一次，原先仅在 currentCache 的 current.db 以轻量历史模式读入 fileCache 一次；再次查询零重读。
  assert.equal(opened.length, 6);
  assert.equal(collect({ conversationId: 'other', knownRevision: other.revision, currentKnownRevision: other.current.revision }).current.unchanged, true);
  assert.equal(opened.length, 6);
  assert.deepEqual(readdirSync(dir).sort(), ['current.db', 'other.db']);
});

test('损坏、缺失、超限、符号链接及不安全日志文件互相隔离，禁用与无 SQLite 优雅降级', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  for (const id of ['current', 'valid', 'journal', 'walNoShm', 'oversize', 'linkedSidecar']) makeConversation(dir, id, { slug });
  writeFileSync(join(dir, 'corrupt.db'), 'not sqlite');
  writeFileSync(join(dir, 'journal.db-journal'), 'active journal');
  writeFileSync(join(dir, 'walNoShm.db-wal'), 'wal without shm');
  symlinkSync(join(dir, 'valid.db'), join(dir, 'symlink.db'));
  symlinkSync(join(dir, 'valid.db'), join(dir, 'linkedSidecar.db-wal'));
  const maxDbBytes = statSync(join(dir, 'current.db')).size;
  const oversized = new DatabaseSync(join(dir, 'oversize.db'));
  try {
    oversized.exec('CREATE TABLE large(data BLOB); INSERT INTO large VALUES (zeroblob(100000))');
  } finally {
    oversized.close();
  }
  const before = readdirSync(dir).sort();
  const collect = createProjectHistoryCollector({ conversationsDir: dir, maxDbBytes });
  assert.deepEqual(collect({ conversationId: 'current', enabled: false }), disabled);
  for (const conversationId of ['../unsafe', 'missing', 'corrupt', 'symlink', 'oversize', 'journal', 'walNoShm']) {
    assert.deepEqual(collect({ conversationId }), empty('empty'));
  }
  assert.deepEqual(ids(collect({ conversationId: 'current' })), ['valid']);
  assert.deepEqual(readdirSync(dir).sort(), before);
  const unavailable = createProjectHistoryCollector({ conversationsDir: dir, DatabaseSyncCtor: null });
  assert.deepEqual(unavailable({ conversationId: 'current' }), empty('unavailable'));
  assert.deepEqual(unavailable({ conversationId: 'current', enabled: false }), disabled);
});

test('WAL 增量更新与 immutable URI 兼容降级均采用只读打开', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  makeConversation(dir, 'current', { slug });
  makeConversation(dir, 'history', { slug });
  const db = new DatabaseSync(join(dir, 'history.db'));
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode = WAL');
  insertStep(db, 2, { text: 'in WAL', seconds: SECONDS + 1 });
  const opened = [];
  class FallbackDb {
    constructor(location, options) {
      assert.equal(options.readOnly, true);
      opened.push(location);
      if (location.startsWith('file:')) throw new Error('URI unsupported');
      return new DatabaseSync(location, options);
    }
  }
  const collect = createProjectHistoryCollector({ conversationsDir: dir, DatabaseSyncCtor: FallbackDb });
  const first = collect({ conversationId: 'current' });
  assert.equal(first.items[0].text, 'in WAL');
  assert.equal(opened.length, 3);
  assert.match(opened[0], /^file:.*\?immutable=1$/);
  assert.equal(opened[1], join(dir, 'current.db'));
  assert.equal(opened[2], join(dir, 'history.db'));
  insertStep(db, 3, { role: 'assistant', text: 'new WAL message', seconds: SECONDS + 2 });
  const updated = collect({ conversationId: 'current', knownRevision: first.revision });
  assert.equal(updated.items[0].text, 'new WAL message');
  assert.notEqual(updated.revision, first.revision);
  assert.equal(opened.length, 4);
});

test('pushProjectHistoryToTarget 在开启时推送历史，禁用时跳过采集', async t => {
  const originalWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  let pageCtx = { hasComposer: true, enabled: true, docToken: 'doc',
    conversationId: 'current', historyRevision: 'abc123', currentHistoryRevision: 'cur456' };
  const expressions = [];
  class FixtureWebSocket extends EventTarget {
    static OPEN = 1;
    readyState = FixtureWebSocket.OPEN;

    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }

    send(raw) {
      const { id, params } = JSON.parse(raw);
      const expression = params.expression;
      expressions.push(expression);
      const result = expression.includes('__agentFinderReadPageContext')
        ? { result: { value: JSON.stringify(pageCtx) } } : {};
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
    }

    close() {}
  }
  globalThis.WebSocket = FixtureWebSocket;
  const calls = [];
  const collectHistory = async input => { calls.push(input); return { status: 'ok' }; };
  const push = () => pushProjectHistoryToTarget('ws://127.0.0.1:5123/devtools/page/fixture', collectHistory,
    { targetUrl: 'http://127.0.0.1:5123' });
  assert.equal(await push(), true);
  assert.deepEqual(calls[0], { conversationId: 'current',
    knownRevision: 'abc123', currentKnownRevision: 'cur456', enabled: true });
  assert.match(expressions[1], /__agentFinderUpdate\(\{"conversationId":"current","projectHistory":\{"status":"ok"\}\}, "doc"\)/);
  pageCtx = { ...pageCtx, enabled: false };
  assert.equal(await push(), false);
  assert.equal(calls.length, 1);
  pageCtx = { ...pageCtx, enabled: true, historyRevision: 42, currentHistoryRevision: 99 };
  assert.equal(await push(), true);
  assert.equal(calls[1].knownRevision, '');
  assert.equal(calls[1].currentKnownRevision, '');
});

test('当前会话全量保留压缩前消息、支持无 projectKey 采集、独立 revision 短路与长文本不截断', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  const histTail = '历史末尾关键词-HIST-OK';
  const histLong = `${'甲'.repeat(1800)}${histTail}`;
  const curTail = '当前末尾关键词-CUR-OK';
  const curLong = `${'乙'.repeat(4500)}${curTail}`;
  makeConversation(dir, 'current', { slug, steps: [
    { text: '最早的压缩前用户消息', seconds: SECONDS + 1 },
    { role: 'assistant', text: curLong, seconds: SECONDS + 2 },
    { stepType: 23, text: 'compact checkpoint 1', seconds: SECONDS + 3 },
    { role: 'assistant', text: '  ', toolOnly: true, seconds: SECONDS + 4 },
    { text: '  ', seconds: SECONDS + 5 },
    { text: '压缩后继续提问', seconds: SECONDS + 6 },
    { stepType: 23, text: 'compact checkpoint 2', seconds: SECONDS + 7 },
    { role: 'assistant', text: '最新回复', seconds: SECONDS + 8 },
  ] });
  makeConversation(dir, 'history', { slug, steps: [
    { text: histLong, seconds: SECONDS + 10 },
  ] });
  makeConversation(dir, 'orphan', { steps: [
    { text: '无项目早期消息', seconds: SECONDS + 1 },
    { stepType: 23, text: 'compact', seconds: SECONDS + 2 },
    { role: 'assistant', text: '无项目最新回复', seconds: SECONDS + 3 },
  ] });

  const collect = createProjectHistoryCollector({ conversationsDir: dir });
  const first = collect({ conversationId: 'current' });
  assert.equal(first.status, 'ok');
  assert.equal(first.items[0].text, histLong);
  assert.ok(first.items[0].text.endsWith(histTail));
  assert.equal(first.current.status, 'ok');
  assert.equal(first.current.unchanged, false);
  assert.match(first.current.revision, /^[0-9a-f]{12}$/);
  assert.equal(first.current.compactedCount, 2);
  assert.equal(first.current.itemCount, 4);
  assert.deepEqual(first.current.items.map(item => item.idx), [1, 2, 6, 8]);
  assert.deepEqual(first.current.items.map(item => item.beforeCompact), [true, true, true, false]);
  assert.equal(first.current.items[0].text, '最早的压缩前用户消息');
  assert.equal(first.current.items[1].text, curLong);
  assert.ok(first.current.items[1].text.endsWith(curTail));

  // currentKnownRevision 独立短路，不影响同项目历史。
  const shortCircuit = collect({ conversationId: 'current', currentKnownRevision: first.current.revision });
  assert.equal(shortCircuit.unchanged, false);
  assert.equal(shortCircuit.items.length, 1);
  assert.deepEqual(shortCircuit.current, {
    status: 'ok',
    unchanged: true,
    revision: first.current.revision,
    itemCount: 4,
    compactedCount: 2,
  });
  assert.ok(!('items' in shortCircuit.current));

  // 无 projectKey 的当前会话仍正常返回 current.status === 'ok' 与 items。
  const orphan = collect({ conversationId: 'orphan' });
  assert.equal(orphan.status, 'empty');
  assert.equal(orphan.projectKey, null);
  assert.deepEqual(orphan.items, []);
  assert.equal(orphan.current.status, 'ok');
  assert.equal(orphan.current.compactedCount, 1);
  assert.deepEqual(orphan.current.items.map(item => item.beforeCompact), [true, false]);
});

test('maxDbBytes 默认提升至 256 MiB', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  const TWO_FIFTY_SIX_MIB = 256 * 1024 * 1024;
  makeConversation(dir, 'base', { slug, steps: [{ text: '256MiB 边界测试', seconds: SECONDS }] });
  const exactPath = join(dir, 'exact.db');
  const overPath = join(dir, 'over.db');
  copyFileSync(join(dir, 'base.db'), exactPath);
  copyFileSync(join(dir, 'base.db'), overPath);
  truncateSync(exactPath, TWO_FIFTY_SIX_MIB);
  truncateSync(overPath, TWO_FIFTY_SIX_MIB + 1);
  assert.equal(statSync(exactPath).size, TWO_FIFTY_SIX_MIB);
  assert.equal(statSync(overPath).size, TWO_FIFTY_SIX_MIB + 1);

  const collect = createProjectHistoryCollector({ conversationsDir: dir });
  const ok = collect({ conversationId: 'exact' });
  assert.equal(ok.current.status, 'ok');
  assert.equal(ok.current.items[0].text, '256MiB 边界测试');
  assert.deepEqual(collect({ conversationId: 'over' }), empty('empty'));
});

test('AI 回复提取 Markdown 图片与文件附件并去重，默认容量上限覆盖超长回顾', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  // AI 回复：Markdown 图片（有/无 alt）、带路径/URL/中文文件名、重复项与 20 条上限。
  const mdReply = [
    '已生成 ![封面图](/tmp/out/cover.png "预览") 和 ![](https://example.com/assets/diagram.webp?v=2)',
    '重复出现 cover.png 与 DIAGRAM.WEBP 应去重。',
    '附件包含 /Users/demo/docs/设计说明.pdf 以及 report_01.jpg、demo.gif、photo.jpeg。',
    '忽略无扩展名或非目标文件 foo.png.bak 和 .png。',
  ].join('\n');
  makeConversation(dir, 'current', { slug, steps: [
    { role: 'assistant', text: mdReply, seconds: SECONDS + 1 },
  ] });
  const manyFiles = Array.from({ length: 25 }, (_, i) => `shot_${i}.png`).join(' ');
  makeConversation(dir, 'history', { slug, steps: [
    { role: 'assistant', text: `批量输出：${manyFiles}`, seconds: SECONDS + 2 },
  ] });

  const collect = createProjectHistoryCollector({ conversationsDir: dir });
  const res = collect({ conversationId: 'current' });
  assert.deepEqual(res.current.items[0].attachments, [
    { name: '封面图', mimeType: 'image/png' },
    { name: 'diagram.webp', mimeType: 'image/webp' },
    { name: '设计说明.pdf', mimeType: 'application/pdf' },
    { name: 'report_01.jpg', mimeType: 'image/jpeg' },
    { name: 'demo.gif', mimeType: 'image/gif' },
    { name: 'photo.jpeg', mimeType: 'image/jpeg' },
  ]);
  assert.equal(res.items[0].attachments.length, 20);
  assert.equal(res.items[0].attachments[0].name, 'shot_0.png');
  assert.equal(res.items[0].attachments[19].name, 'shot_19.png');

  // 新容量默认值：maxCurrentItems=2000, maxConversations=80, maxItemsPerConv=200, maxTotalItems=1500。
  const capDir = tempDir(t);
  const currentSteps = Array.from({ length: 2050 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `m${i}`,
    seconds: SECONDS + i,
  }));
  makeConversation(capDir, 'bigCurrent', { slug, steps: currentSteps });
  const histSteps = Array.from({ length: 210 }, (_, i) => ({
    role: 'user',
    text: `h${i}`,
    seconds: SECONDS + i,
  }));
  makeConversation(capDir, 'bigHist', { slug, steps: histSteps });
  const capRes = createProjectHistoryCollector({ conversationsDir: capDir })({ conversationId: 'bigCurrent' });
  assert.equal(capRes.current.itemCount, 2000);
  assert.equal(capRes.current.items[0].idx, 51);
  assert.equal(capRes.current.items[1999].idx, 2050);
  assert.equal(capRes.itemCount, 200);
  assert.equal(capRes.items[0].text, 'h209');
  assert.equal(capRes.items[199].text, 'h10');
});

test('maxConversations=80 与 maxTotalItems=1500 默认上限生效', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  makeConversation(dir, 'current', { slug, steps: [{ text: 'cur', seconds: SECONDS }] });
  // 创建 82 个同项目历史会话，每个 20 条（合计 1640 条），按默认上限应选最新 80 个会话并截断到 1500 条。
  for (let c = 1; c <= 82; c++) {
    const steps = Array.from({ length: 20 }, (_, i) => ({
      text: `c${c}-${i}`,
      seconds: SECONDS + c * 100 + i,
    }));
    makeConversation(dir, `hist${String(c).padStart(2, '0')}`, { slug, steps });
  }
  const res = createProjectHistoryCollector({ conversationsDir: dir })({ conversationId: 'current' });
  assert.equal(res.conversationCount, 80);
  assert.equal(res.itemCount, 1500);
});

test('AI 回复附件提取对 120,000 字符连续无空格长文本保持线性时间且准确提取结尾图片', sqliteOpt, t => {
  const dir = tempDir(t);
  const slug = 'owner/repo';
  const longReply = `${'a'.repeat(120_000)} final-shot.png`;
  makeConversation(dir, 'current', { slug, steps: [
    { role: 'assistant', text: longReply, seconds: SECONDS + 1 },
  ] });
  const collect = createProjectHistoryCollector({ conversationsDir: dir });
  const start = performance.now();
  const res = collect({ conversationId: 'current' });
  const elapsedMs = performance.now() - start;
  assert.deepEqual(res.current.items[0].attachments, [
    { name: 'final-shot.png', mimeType: 'image/png' },
  ]);
  assert.ok(elapsedMs < 500, `Expected < 500ms, got ${elapsedMs.toFixed(1)}ms`);
});

test('pushProjectHistoryToTarget 传入 sessionCache 时复用持久 WebSocket 并在异常时自动剔除重连', async t => {
  const originalWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });

  let openedCount = 0;
  let closedCount = 0;
  let failNextSend = false;
  const pageCtx = {
    hasComposer: true, enabled: true, docToken: 'tok',
    conversationId: 'c1', historyRevision: '', currentHistoryRevision: '',
  };

  class ReusableWs extends EventTarget {
    static OPEN = 1;
    readyState = ReusableWs.OPEN;
    constructor() {
      super();
      openedCount += 1;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const { id, params } = JSON.parse(raw);
      if (failNextSend) {
        failNextSend = false;
        this.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ id, error: { message: 'detached' } }),
        }));
        return;
      }
      const result = params.expression.includes('__agentFinderReadPageContext')
        ? { result: { value: JSON.stringify(pageCtx) } } : {};
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
    }
    close() {
      closedCount += 1;
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = ReusableWs;

  const sessionCache = new Map();
  const wsUrl = 'ws://127.0.0.1:5123/devtools/page/reuse';
  const collectHistory = async () => ({ status: 'ok' });
  const push = () => pushProjectHistoryToTarget(wsUrl, collectHistory, {
    targetUrl: 'http://127.0.0.1:5123',
    sessionCache,
  });

  assert.equal(await push(), true);
  assert.equal(await push(), true);
  assert.equal(openedCount, 1, 'consecutive pushes must reuse the same WebSocket');
  assert.equal(closedCount, 0);

  // Simulate stale cached socket error -> evict and transparently retry with a fresh WebSocket
  failNextSend = true;
  assert.equal(await push(), true);
  assert.equal(openedCount, 2, 'failed cached session should be evicted and reopened once');
  assert.equal(closedCount, 1);

  for (const s of sessionCache.values()) s.close();
  sessionCache.clear();
});

test('pushProjectHistoryToTarget 在 WebSocket 打开期间 epoch 过期时立即关闭且不写入 sessionCache', async t => {
  const originalWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });

  let closedCount = 0;
  let stale = false;
  let sentCount = 0;

  class StaleDuringOpenWs extends EventTarget {
    static OPEN = 1;
    readyState = StaleDuringOpenWs.OPEN;
    constructor() {
      super();
      queueMicrotask(() => {
        stale = true;
        this.dispatchEvent(new Event('open'));
      });
    }
    send() {
      sentCount += 1;
    }
    close() {
      closedCount += 1;
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = StaleDuringOpenWs;

  const sessionCache = new Map();
  const wsUrl = 'ws://127.0.0.1:5123/devtools/page/stale';
  const ok = await pushProjectHistoryToTarget(wsUrl, async () => ({ status: 'ok' }), {
    targetUrl: 'http://127.0.0.1:5123',
    sessionCache,
    isStale: () => stale,
  });

  assert.equal(ok, false, 'stale epoch push must abort and return false');
  assert.equal(closedCount, 1, 'stale WebSocket must be closed immediately after open');
  assert.equal(sessionCache.size, 0, 'stale WebSocket must NOT be inserted into sessionCache');
  assert.equal(sentCount, 0, 'no CDP command should be sent on a stale WebSocket');
});
