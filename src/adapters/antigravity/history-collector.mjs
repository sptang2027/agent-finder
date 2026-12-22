import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isValidConversationId, parseProtoFields } from './proto-reader.mjs';

const require = createRequire(import.meta.url);
let cachedDatabaseSync;
function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    cachedDatabaseSync = require('node:sqlite')?.DatabaseSync ?? null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

function valueAt(fields, field, wireType) {
  return fields.get(field)?.findLast(item => item.wireType === wireType)?.value;
}

function messageAt(fields, field) {
  return parseProtoFields(valueAt(fields, field, 2));
}

function stringAt(fields, field) {
  const bytes = valueAt(fields, field, 2);
  try {
    return bytes ? UTF8.decode(bytes) : '';
  } catch {
    return '';
  }
}

function normalizeRemote(remote) {
  // SSH 的 scp 风格地址和标准 URL 统一为 host/owner/repo。
  const address = remote.trim().replace(/^([\w.+-]+@)?([^/:]+):(?=[^/])/, '$1$2/');
  try {
    const url = new URL(address.includes('://') ? address : `ssh://${address}`);
    return `${url.hostname}${url.pathname}`.replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  } catch {
    return '';
  }
}

function readProject(metadata) {
  const workspace = messageAt(metadata, 1);
  const repo = messageAt(workspace, 3);
  const slug = stringAt(repo, 1).trim();
  if (slug) return { projectKey: `git:${slug.toLowerCase()}`, projectLabel: basename(slug) };

  const remote = normalizeRemote(stringAt(repo, 2));
  if (remote) return { projectKey: `git:${remote}`, projectLabel: basename(remote) };

  for (const uri of [stringAt(workspace, 1), stringAt(workspace, 2), stringAt(metadata, 7)]) {
    if (!uri.trim()) continue;
    let path;
    try {
      path = decodeURIComponent(uri.trim()).replace(/^file:\/\//i, '').replace(/\/+$/, '');
    } catch {
      continue;
    }
    if (!path) continue;
    const projectName = path.match(/\/\.gemini\/antigravity\/worktrees\/([^/]+)/)?.[1];
    if (projectName) return { projectKey: `wt:${projectName.toLowerCase()}`, projectLabel: projectName };
    return { projectKey: `dir:${path}`, projectLabel: basename(path) };
  }
  return { projectKey: null, projectLabel: '' };
}

function secondsMs(timestamp) {
  const seconds = valueAt(timestamp, 1, 0);
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 253_402_300_799
    ? seconds * 1000 : null;
}

function stepActivity(metadata) {
  const fields = parseProtoFields(metadata);
  let latest = null;
  // 与 telemetry-context 一致，Timestamp 的 f2 是纳秒。
  for (const field of [1, 6, 7, 8, 32]) {
    const timestamp = messageAt(fields, field);
    const ms = secondsMs(timestamp);
    const nanos = valueAt(timestamp, 2, 0) ?? 0;
    if (ms === null || !Number.isInteger(nanos) || nanos > 999_999_999) continue;
    latest = Math.max(latest ?? 0, ms + Math.floor(nanos / 1_000_000));
  }
  return latest;
}

function extractUrls(text) {
  const urls = new Set();
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const url = match[0].replace(/[.,;:!?)'"\]}>，。；：！？）》」】]+$/u, '');
    if (!/^https?:\/\/$/i.test(url)) urls.add(url);
    if (urls.size >= 20) break;
  }
  return [...urls];
}

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

function normalizeMarkdownTarget(rawTarget) {
  const trimmed = rawTarget.trim();
  const inner = trimmed.startsWith('<') && trimmed.includes('>')
    ? trimmed.slice(1, trimmed.indexOf('>')).trim()
    : trimmed.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '').trim();
  return inner.split(/[?#]/, 1)[0].replace(/\/+$/, '');
}

function guessMimeType(ref) {
  const cleaned = normalizeMarkdownTarget(ref);
  const ext = cleaned.match(/\.(png|jpe?g|webp|gif|pdf)$/i)?.[0]?.toLowerCase();
  return ext ? MIME_BY_EXT[ext] : '';
}

function targetBasename(rawTarget) {
  const withoutQuery = normalizeMarkdownTarget(rawTarget);
  if (!withoutQuery) return '';
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {}
  return basename(decoded);
}

const MAX_FILENAME_LEN = 160;
const FILE_DELIM_RE = /[\s/\\<>"'`()[\]{}?!,;:=、，。；：！？）》」】]/;
const FILE_EXT_MATCH_RE = /\.(?:png|jpe?g|webp|gif|pdf)(?=$|[\s"'`),;!?\]}>、，。；：！？）》」】?#:])/gi;
const STEM_VALID_RE = /[a-zA-Z0-9\u4e00-\u9fff]/;

function extractAssistantAttachments(text) {
  if (!text) return [];
  const attachments = [];
  const seen = new Set();
  const push = (name, mimeType, extraKey = '') => {
    const clean = name.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (extraKey) seen.add(extraKey.toLowerCase());
    attachments.push({ name: clean, mimeType });
  };

  for (const match of text.matchAll(/!\[([^\]\r\n]{0,120})\]\(([^)\r\n]{1,512})\)/g)) {
    const target = match[2];
    const base = targetBasename(target);
    const name = match[1].trim() || base;
    if (!name) continue;
    push(name, guessMimeType(target) || 'image/*', base);
    if (attachments.length >= 20) return attachments;
  }

  for (const match of text.matchAll(FILE_EXT_MATCH_RE)) {
    const ext = match[0];
    const extStart = match.index;
    const minStart = Math.max(0, extStart - (MAX_FILENAME_LEN - ext.length));
    let start = extStart;
    while (start > minStart && !FILE_DELIM_RE.test(text[start - 1])) start -= 1;
    // 文件名超过 MAX_FILENAME_LEN（前方仍无分隔符）或没有有效主干字符时跳过，保持严格 O(n)。
    if (start === extStart) continue;
    if (start > 0 && !FILE_DELIM_RE.test(text[start - 1])) continue;
    const stem = text.slice(start, extStart);
    if (!STEM_VALID_RE.test(stem)) continue;
    const name = stem + ext;
    push(name, MIME_BY_EXT[ext.toLowerCase()] || '');
    if (attachments.length >= 20) break;
  }
  return attachments;
}

function readAttachments(message) {
  const attachments = [];
  for (const field of message.get(9) ?? []) {
    if (field.wireType !== 2) continue;
    const attachment = parseProtoFields(field.value);
    attachments.push({
      name: stringAt(attachment, 4) || basename(stringAt(attachment, 5)),
      mimeType: stringAt(attachment, 1),
    });
    if (attachments.length >= 20) break;
  }
  return attachments;
}

function fileStat(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Invalid SQLite file');
  return stat;
}

function statKey(stat) {
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : '';
}

function databaseState(dbPath, maxDbBytes) {
  const db = fileStat(dbPath);
  if (!db || db.size > maxDbBytes) return null;
  const wal = fileStat(`${dbPath}-wal`);
  const shm = fileStat(`${dbPath}-shm`);
  const journal = fileStat(`${dbPath}-journal`);
  if (journal?.size || (wal?.size && !shm?.size)) return null;
  return {
    key: `${statKey(db)}/${statKey(wal)}/${statKey(shm)}/${statKey(journal)}`,
    walPresent: Boolean(wal?.size),
    mtimeMs: db.mtimeMs,
  };
}

function openReadOnlyDatabase(DatabaseSyncCtor, dbPath, walPresent) {
  if (walPresent) return new DatabaseSyncCtor(dbPath, { readOnly: true });
  try {
    return new DatabaseSyncCtor(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
  } catch {
    // 兼容尚未开启 SQLITE_OPEN_URI 的 Node.js 22.13–22.14。
    return new DatabaseSyncCtor(dbPath, { readOnly: true });
  }
}

const newestFirst = (a, b) => b.timestampMs - a.timestampMs;

const DEFAULT_MAX_CONVERSATIONS = 80;
const DEFAULT_MAX_ITEMS_PER_CONV = 200;
const DEFAULT_MAX_TOTAL_ITEMS = 1500;
const DEFAULT_MAX_CURRENT_ITEMS = 2000;
const DEFAULT_MAX_DB_BYTES = 256 * 1024 * 1024;
const HISTORY_TEXT_LIMIT = 2000;
const CURRENT_TEXT_LIMIT = 6000;

function readConversation(DatabaseSyncCtor, dbPath, state, fileId, { isCurrent = false, maxItems = DEFAULT_MAX_ITEMS_PER_CONV } = {}) {
  const db = openReadOnlyDatabase(DatabaseSyncCtor, dbPath, state.walPresent);
  try {
    db.exec('BEGIN');
    const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1").get()
      ?? db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
    const metadata = parseProtoFields(row?.data);
    const project = readProject(metadata);
    if (!isCurrent && !project.projectKey) return null;
    const storedId = stringAt(metadata, 6);
    const conversationId = isValidConversationId(storedId) ? storedId : fileId;
    const branch = stringAt(messageAt(metadata, 1), 4);
    const fallbackTime = secondsMs(messageAt(metadata, 2)) ?? state.mtimeMs;
    const items = [];
    let latestMs = 0;
    let convTitle = '';
    let compactedCount = 0;
    let latestCompactIdx = null;
    const columns = new Set(db.prepare('PRAGMA table_info(steps)').all().map(column => column.name));
    if (['idx', 'step_type', 'step_payload'].every(column => columns.has(column))) {
      if (isCurrent) {
        const compactRow = db.prepare(
          'SELECT COUNT(*) AS compactedCount, MAX(idx) AS latestCompactIdx FROM steps WHERE step_type = 23'
        ).get();
        compactedCount = Number(compactRow?.compactedCount ?? 0);
        latestCompactIdx = compactRow?.latestCompactIdx !== null && compactRow?.latestCompactIdx !== undefined
          ? Number(compactRow.latestCompactIdx)
          : null;
      }
      const metadataColumn = columns.has('metadata') ? 'metadata' : 'NULL AS metadata';
      const steps = db.prepare(`SELECT idx, step_type, ${metadataColumn}, step_payload FROM steps WHERE step_type IN (14, 15) ORDER BY idx ASC`);
      for (const step of steps.iterate()) {
        const payload = parseProtoFields(step.step_payload);
        const user = step.step_type === 14;
        const message = messageAt(payload, user ? 19 : 20);
        const rawText = stringAt(message, user ? 2 : 1);
        const text = rawText.trim() ? rawText : '';
        const attachments = user ? readAttachments(message) : extractAssistantAttachments(text);
        if (!text && !attachments.length) continue;
        const timestampMs = secondsMs(messageAt(messageAt(payload, 5), 1))
          ?? stepActivity(step.metadata) ?? fallbackTime;
        if (isCurrent) {
          items.push({
            id: `${conversationId}:${step.idx}`,
            idx: step.idx,
            role: user ? 'user' : 'assistant',
            text: text.slice(0, CURRENT_TEXT_LIMIT),
            urls: extractUrls(text),
            attachments,
            timestampMs,
            beforeCompact: latestCompactIdx !== null && step.idx < latestCompactIdx,
          });
          if (maxItems <= 0) {
            items.length = 0;
          } else if (items.length > maxItems * 2) {
            items.splice(0, items.length - maxItems);
          }
          continue;
        }
        if (user && text && !convTitle) convTitle = text.trim().replace(/\s+/g, ' ').slice(0, 48);
        latestMs = Math.max(latestMs, timestampMs);
        items.unshift({
          id: `${conversationId}:${step.idx}`, conversationId, branch,
          role: user ? 'user' : 'assistant', text: text.slice(0, HISTORY_TEXT_LIMIT),
          urls: extractUrls(text), attachments, timestampMs,
        });
        // 仅缓存最新消息，同一毫秒按原始步骤 idx 倒序。
        items.sort(newestFirst);
        if (items.length > maxItems) items.pop();
      }
    }
    if (isCurrent) {
      if (maxItems <= 0) items.length = 0;
      else if (items.length > maxItems) items.splice(0, items.length - maxItems);
      return { ...project, conversationId, compactedCount, items };
    }
    convTitle ||= conversationId.slice(0, 8);
    return { ...project, conversationId, latestMs, items: items.map(item => ({ ...item, convTitle })) };
  } finally {
    db.close();
  }
}

function emptyCurrent(status) {
  return { status, unchanged: false, revision: '', itemCount: 0, compactedCount: 0, items: [] };
}

function disabledHistory() {
  return {
    status: 'disabled', unchanged: true, revision: '',
    current: { status: 'disabled', unchanged: true, revision: '', itemCount: 0, compactedCount: 0 },
  };
}

function emptyHistory(status) {
  return {
    status, unchanged: false, revision: '', projectKey: null, projectLabel: '',
    conversationCount: 0, itemCount: 0, items: [],
    current: emptyCurrent(status),
  };
}

function buildCurrentPayload(currentConversation, currentKnownRevision) {
  if (!currentConversation?.items.length) return emptyCurrent('empty');
  const { conversationId, compactedCount, items } = currentConversation;
  const revision = createHash('sha256')
    .update(JSON.stringify([conversationId, compactedCount, items]))
    .digest('hex')
    .slice(0, 12);
  const unchanged = Boolean(currentKnownRevision && currentKnownRevision === revision);
  return {
    status: 'ok',
    unchanged,
    revision,
    itemCount: items.length,
    compactedCount,
    ...(unchanged ? {} : { items }),
  };
}

export function createProjectHistoryCollector({
  conversationsDir = resolve(homedir(), '.gemini', 'antigravity', 'conversations'),
  DatabaseSyncCtor,
  maxConversations = DEFAULT_MAX_CONVERSATIONS,
  maxItemsPerConv = DEFAULT_MAX_ITEMS_PER_CONV,
  maxTotalItems = DEFAULT_MAX_TOTAL_ITEMS,
  maxCurrentItems = DEFAULT_MAX_CURRENT_ITEMS,
  maxDbBytes = DEFAULT_MAX_DB_BYTES,
} = {}) {
  const fileCache = new Map();
  let currentCache = null;

  function readCached(fileId, dbCtor) {
    try {
      const dbPath = resolve(conversationsDir, `${fileId}.db`);
      const state = databaseState(dbPath, maxDbBytes);
      const cached = fileCache.get(fileId);
      if (state && cached?.key === state.key) return cached.conversation;
      fileCache.delete(fileId);
      if (!state) return null;
      const conversation = readConversation(dbCtor, dbPath, state, fileId, {
        isCurrent: false,
        maxItems: maxItemsPerConv,
      });
      // immutable 读取期间数据库或日志发生变化时，放弃此次快照。
      if (!state.walPresent && databaseState(dbPath, maxDbBytes)?.key !== state.key) return null;
      fileCache.set(fileId, { key: state.key, conversation });
      return conversation;
    } catch {
      fileCache.delete(fileId);
      return null;
    }
  }

  function readCurrentCached(fileId, dbCtor) {
    try {
      const dbPath = resolve(conversationsDir, `${fileId}.db`);
      const state = databaseState(dbPath, maxDbBytes);
      if (state && currentCache?.fileId === fileId && currentCache.key === state.key) {
        return currentCache.conversation;
      }
      currentCache = null;
      if (!state) return null;
      const conversation = readConversation(dbCtor, dbPath, state, fileId, {
        isCurrent: true,
        maxItems: maxCurrentItems,
      });
      if (!state.walPresent && databaseState(dbPath, maxDbBytes)?.key !== state.key) return null;
      currentCache = { fileId, key: state.key, conversation };
      return conversation;
    } catch {
      currentCache = null;
      return null;
    }
  }

  return function collectProjectHistory({
    conversationId,
    knownRevision = '',
    currentKnownRevision = '',
    enabled = true,
  } = {}) {
    if (enabled === false) return disabledHistory();
    if (!isValidConversationId(conversationId)) return emptyHistory('empty');
    const dbCtor = DatabaseSyncCtor === undefined ? getDatabaseSync() : DatabaseSyncCtor;
    if (!dbCtor) return emptyHistory('unavailable');
    const current = readCurrentCached(conversationId, dbCtor);
    if (!current) return emptyHistory('empty');
    const currentPayload = buildCurrentPayload(current, currentKnownRevision);
    if (!current.projectKey) return { ...emptyHistory('empty'), current: currentPayload };

    let entries;
    try {
      entries = readdirSync(conversationsDir, { withFileTypes: true });
    } catch {
      return { ...emptyHistory('unavailable'), current: currentPayload };
    }
    const fileIds = entries.filter(entry => entry.isFile() && entry.name.endsWith('.db'))
      .map(entry => entry.name.slice(0, -3)).filter(isValidConversationId).sort();
    const existing = new Set(fileIds);
    for (const fileId of fileCache.keys()) {
      if (!existing.has(fileId)) fileCache.delete(fileId);
    }
    if (!existing.has(conversationId)) {
      currentCache = null;
      return emptyHistory('empty');
    }
    const conversations = [];
    for (const fileId of fileIds) {
      if (fileId === conversationId) continue;
      const history = readCached(fileId, dbCtor);
      if (history?.projectKey === current.projectKey && history.conversationId !== conversationId
          && history.conversationId !== current.conversationId) conversations.push(history);
    }
    conversations.sort((a, b) => b.latestMs - a.latestMs);
    const selected = conversations.slice(0, maxConversations);
    const items = selected.flatMap(history => history.items).sort(newestFirst).slice(0, maxTotalItems);
    const { projectKey, projectLabel } = current;
    const revision = createHash('sha256').update(JSON.stringify([projectKey, items])).digest('hex').slice(0, 12);
    const unchanged = Boolean(knownRevision && knownRevision === revision);
    return {
      status: 'ok', unchanged, revision, projectKey, projectLabel,
      conversationCount: selected.length, itemCount: items.length,
      ...(unchanged ? {} : { items }),
      current: currentPayload,
    };
  };
}
