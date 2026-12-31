/**
 * Strictly read-only Codex Desktop cross-conversation history collector.
 *
 * Reads:
 *   1. ~/.codex/state_5.sqlite (`threads` table)
 *   2. ~/.codex/thread_history_1.sqlite (`thread_turns` + `thread_items` via indexed per-thread queries)
 *   3. Graceful fallback to ~/.codex/sessions/<yyyy>/<mm>/<dd>/*.jsonl when SQLite is unavailable or missing items
 *
 * Performance & safety guarantees:
 *   - NEVER writes to ~/.codex/ (SQLite opened strictly with { readOnly: true }, symlinks rejected)
 *   - Uses indexed per-thread queries with LIMIT + bounded item_json length to avoid scanning 400MB+ tables
 *   - Incremental stat-key and per-thread ordinal caching avoids redundant reads
 */
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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

const DEFAULT_MAX_CONVERSATIONS = 80;
const DEFAULT_MAX_ITEMS_PER_CONV = 200;
const DEFAULT_MAX_TOTAL_ITEMS = 1500;
const DEFAULT_MAX_CURRENT_ITEMS = 2000;
const DEFAULT_MAX_STATE_DB_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_HISTORY_DB_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_MAX_ITEM_JSON_CHARS = 65536;
const DEFAULT_MAX_JSONL_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_JSONL_FILES = 160;
const HISTORY_TEXT_LIMIT = 2000;
const CURRENT_TEXT_LIMIT = 6000;

const VALID_THREAD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

const MAX_FILENAME_LEN = 160;
const FILE_DELIM_RE = /[\s/\\<>"'`()[\]{}?!,;:=、，。；：！？）》」】]/;
const FILE_EXT_MATCH_RE = /\.(?:png|jpe?g|webp|gif|pdf)(?=$|[\s"'`),;!?\]}>、，。；：！？）》」】?#:])/gi;
const STEM_VALID_RE = /[a-zA-Z0-9\u4e00-\u9fff]/;

const SYSTEM_USER_PREFIXES = [
  '# AGENTS.md instructions for ',
  '<INSTRUCTIONS>',
  '<environment_context>',
  '<permissions instructions>',
  '<collaboration_mode>',
];

const NOISY_THREAD_SOURCES = new Set(['subagent', 'guardian_review', 'automation']);

const newestFirst = (a, b) => (b.timestampMs || 0) - (a.timestampMs || 0);

function isValidThreadId(id) {
  return typeof id === 'string' && VALID_THREAD_ID_RE.test(id) && !id.includes('..');
}

function normalizeRemote(remote) {
  if (typeof remote !== 'string' || !remote.trim()) return '';
  const address = remote.trim().replace(/^([\w.+-]+@)?([^/:]+):(?=[^/])/, '$1$2/');
  try {
    const url = new URL(address.includes('://') ? address : `ssh://${address}`);
    return `${url.hostname}${url.pathname}`.replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  } catch {
    return '';
  }
}

function resolveProject({ gitOriginUrl = '', cwd = '' } = {}) {
  const remote = normalizeRemote(gitOriginUrl);
  if (remote) {
    return { projectKey: `git:${remote}`, projectLabel: basename(remote) || remote };
  }
  const cleanCwd = String(cwd || '').trim().replace(/\/+$/, '');
  if (cleanCwd) {
    return { projectKey: `dir:${cleanCwd}`, projectLabel: basename(cleanCwd) || cleanCwd };
  }
  return { projectKey: null, projectLabel: '' };
}

function normalizeTimestampMs(msVal, secVal, fallbackMs = 0) {
  const ms = Number(msVal);
  if (Number.isFinite(ms) && ms > 0) {
    return ms < 1e12 ? ms * 1000 : ms;
  }
  const sec = Number(secVal);
  if (Number.isFinite(sec) && sec > 0) {
    return sec < 1e12 ? sec * 1000 : sec;
  }
  return Number.isFinite(Number(fallbackMs)) ? Number(fallbackMs) : 0;
}

function parseIsoTimestampMs(raw, fallbackMs = 0) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

function extractUrls(text) {
  if (!text) return [];
  const urls = new Set();
  for (const match of String(text).matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const url = match[0].replace(/[.,;:!?)'"\]}>，。；：！？）》」】]+$/u, '');
    if (!/^https?:\/\/$/i.test(url)) urls.add(url);
    if (urls.size >= 20) break;
  }
  return [...urls];
}

function normalizeMarkdownTarget(rawTarget) {
  const trimmed = String(rawTarget || '').trim();
  const inner =
    trimmed.startsWith('<') && trimmed.includes('>')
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

function extractAssistantAttachments(text) {
  if (!text) return [];
  const attachments = [];
  const seen = new Set();
  const push = (name, mimeType, extraKey = '') => {
    const clean = String(name || '').trim();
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
    if (start === extStart) continue;
    if (start > 0 && !FILE_DELIM_RE.test(text[start - 1])) continue;
    const stem = text.slice(start, extStart);
    if (!STEM_VALID_RE.test(stem)) continue;
    push(stem + ext, MIME_BY_EXT[ext.toLowerCase()] || '');
    if (attachments.length >= 20) break;
  }
  return attachments;
}

function isSystemInjectedUserText(text) {
  const trimmed = String(text || '').trimStart();
  if (!trimmed) return false;
  return SYSTEM_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function fileStat(filePath) {
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Invalid file');
  return stat;
}

function statKey(stat) {
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : '';
}

function databaseState(dbPath, maxDbBytes) {
  try {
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
  } catch {
    return null;
  }
}

function openReadOnlyDatabase(DatabaseSyncCtor, dbPath, walPresent) {
  if (walPresent) return new DatabaseSyncCtor(dbPath, { readOnly: true });
  try {
    return new DatabaseSyncCtor(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
  } catch {
    return new DatabaseSyncCtor(dbPath, { readOnly: true });
  }
}

function decodeTruncatedJsonString(rawEncoded) {
  const encoded = String(rawEncoded || '').replace(/\\$/, '');
  try {
    return JSON.parse(`"${encoded}"`);
  } catch {
    return encoded
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
}

function extractTextFromTruncatedJson(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const parts = [];
  for (const match of raw.matchAll(/"text"\s*:\s*"((?:[^"\\]|\\.)*)/g)) {
    const decoded = decodeTruncatedJsonString(match[1]);
    if (decoded) parts.push(decoded);
  }
  return parts.join('\n');
}

function extractContentAndAttachments(contentList, fallbackText = '') {
  const textParts = [];
  const attachments = [];
  const seenAtt = new Set();

  const pushAtt = (name, mimeType = '') => {
    const clean = String(name || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seenAtt.has(key) || attachments.length >= 20) return;
    seenAtt.add(key);
    attachments.push({ name: clean, mimeType });
  };

  if (typeof fallbackText === 'string' && fallbackText.trim()) {
    textParts.push(fallbackText);
  }

  if (Array.isArray(contentList)) {
    for (const block of contentList) {
      if (!block || typeof block !== 'object') continue;
      const bType = String(block.type || '');
      if (bType === 'text' || bType === 'input_text' || bType === 'output_text') {
        if (typeof block.text === 'string' && block.text) textParts.push(block.text);
      } else if (
        bType === 'localImage' ||
        bType === 'image' ||
        bType === 'input_image' ||
        bType === 'file' ||
        bType === 'attachment'
      ) {
        const ref = block.path || block.filename || block.name || block.url || block.image_url || '';
        const refStr = typeof ref === 'string' ? ref : ref?.url || '';
        if (refStr && !refStr.startsWith('data:')) {
          const name = targetBasename(refStr) || basename(refStr);
          pushAtt(name, guessMimeType(refStr) || (bType.toLowerCase().includes('image') ? 'image/*' : ''));
        } else if (bType.toLowerCase().includes('image')) {
          pushAtt('image', 'image/*');
        }
      }
    }
  }

  return { text: textParts.join('\n').trim(), attachments };
}

function parseCodexHistoryItemRow(row, textLimit) {
  const itemType = String(row.item_type || '');
  if (itemType === 'contextCompaction') {
    return { kind: 'compaction', ordinal: Number(row.rollout_ordinal) || 0 };
  }

  const rawJson = String(row.item_json || '');
  const rawLen = Number(row.raw_len);
  const isTruncated = Number.isFinite(rawLen) && rawLen > rawJson.length;
  let parsed = null;
  if (!isTruncated && rawJson) {
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      parsed = null;
    }
  }

  const resolvedType = itemType || String(parsed?.type || '');
  if (resolvedType === 'contextCompaction') {
    return { kind: 'compaction', ordinal: Number(row.rollout_ordinal) || 0 };
  }
  if (resolvedType !== 'userMessage' && resolvedType !== 'agentMessage') {
    return null;
  }

  const role = resolvedType === 'userMessage' ? 'user' : 'assistant';
  let text = '';
  let attachments = [];

  if (parsed && typeof parsed === 'object') {
    const extracted = extractContentAndAttachments(parsed.content, typeof parsed.text === 'string' ? parsed.text : '');
    text = extracted.text;
    attachments = extracted.attachments;
  } else {
    text = extractTextFromTruncatedJson(rawJson).trim();
  }

  if (role === 'assistant' && text) {
    const extra = extractAssistantAttachments(text);
    if (extra.length > 0) {
      const seen = new Set(attachments.map((a) => a.name.toLowerCase()));
      for (const att of extra) {
        if (attachments.length >= 20) break;
        if (!seen.has(att.name.toLowerCase())) {
          seen.add(att.name.toLowerCase());
          attachments.push(att);
        }
      }
    }
  }

  if (!text && attachments.length === 0) return null;
  if (role === 'user' && isSystemInjectedUserText(text)) return null;

  const ordinal = Number(row.rollout_ordinal) || 0;
  const itemId = String(row.item_id || `ord-${ordinal}`);
  const timestampMs = normalizeTimestampMs(row.created_at_ms, 0, 0);

  return {
    kind: 'message',
    itemId,
    ordinal,
    role,
    text: text.slice(0, textLimit),
    urls: extractUrls(text),
    attachments,
    timestampMs,
  };
}

function readBoundedFileText(filePath, maxBytes) {
  const stat = fileStat(filePath);
  if (!stat || stat.size === 0) return { stat, text: '' };
  const fd = openSync(filePath, 'r');
  try {
    if (stat.size <= maxBytes) {
      const buf = Buffer.allocUnsafe(stat.size);
      const n = readSync(fd, buf, 0, stat.size, 0);
      return { stat, text: buf.subarray(0, n).toString('utf8') };
    }
    // For huge JSONL files, read a small head for session_meta and the recent tail up to maxBytes.
    const headSize = Math.min(64 * 1024, Math.floor(maxBytes / 8));
    const tailSize = Math.max(1024, maxBytes - headSize);
    const headBuf = Buffer.allocUnsafe(headSize);
    const headRead = readSync(fd, headBuf, 0, headSize, 0);
    const tailOffset = Math.max(headRead, stat.size - tailSize);
    const tailBuf = Buffer.allocUnsafe(stat.size - tailOffset);
    const tailRead = readSync(fd, tailBuf, 0, tailBuf.length, tailOffset);
    const headStr = headBuf.subarray(0, headRead).toString('utf8');
    const tailStr = tailBuf.subarray(0, tailRead).toString('utf8');
    const firstNewlineInTail = tailStr.indexOf('\n');
    const cleanTail = firstNewlineInTail >= 0 ? tailStr.slice(firstNewlineInTail + 1) : '';
    return { stat, text: `${headStr}\n${cleanTail}` };
  } finally {
    closeSync(fd);
  }
}

function parseRolloutJsonl(filePath, { maxBytes, textLimit, maxItems }) {
  const { stat, text } = readBoundedFileText(filePath, maxBytes);
  if (!stat) return null;

  let threadId = '';
  let cwd = '';
  let gitOriginUrl = '';
  let branch = '';
  let latestMs = stat.mtimeMs;
  let compactedCount = 0;
  let latestCompactOrd = null;
  let seq = 0;
  const items = [];
  const seenDedup = new Set();

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const lineMs = parseIsoTimestampMs(obj.timestamp, stat.mtimeMs);
    if (lineMs > latestMs) latestMs = lineMs;

    if (obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
      const p = obj.payload;
      if (!threadId) {
        const candidateId = String(p.id || p.session_id || '').trim();
        if (isValidThreadId(candidateId)) threadId = candidateId;
      }
      if (!cwd && typeof p.cwd === 'string') cwd = p.cwd;
      if (!gitOriginUrl && typeof p.git?.repository_url === 'string') gitOriginUrl = p.git.repository_url;
      if (!branch && typeof p.git?.branch === 'string') branch = p.git.branch;
      continue;
    }

    if (obj.type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
      const p = obj.payload;
      if (p.type === 'context_compacted') {
        compactedCount += 1;
        latestCompactOrd = seq;
        seq += 1;
        continue;
      }
      if (p.type === 'user_message' || p.type === 'agent_message') {
        const role = p.type === 'user_message' ? 'user' : 'assistant';
        const msgText = String(p.message || p.text || '').trim();
        if (!msgText) continue;
        if (role === 'user' && isSystemInjectedUserText(msgText)) continue;
        const dedupKey = `${role}:${msgText.slice(0, 120)}`;
        if (seenDedup.has(dedupKey)) continue;
        seenDedup.add(dedupKey);
        const ordinal = Number.isFinite(Number(obj.ordinal)) ? Number(obj.ordinal) : seq;
        seq += 1;
        items.push({
          itemId: `jsonl-${ordinal}`,
          ordinal,
          role,
          text: msgText.slice(0, textLimit),
          urls: extractUrls(msgText),
          attachments: role === 'assistant' ? extractAssistantAttachments(msgText) : [],
          timestampMs: lineMs,
        });
      }
      continue;
    }

    if (obj.type === 'response_item' && obj.payload?.type === 'message') {
      const p = obj.payload;
      if (p.role !== 'user' && p.role !== 'assistant') continue;
      const extracted = extractContentAndAttachments(p.content, typeof p.text === 'string' ? p.text : '');
      const msgText = extracted.text;
      const attachments =
        p.role === 'assistant'
          ? [...extracted.attachments, ...extractAssistantAttachments(msgText)].slice(0, 20)
          : extracted.attachments;
      if (!msgText && attachments.length === 0) continue;
      if (p.role === 'user' && isSystemInjectedUserText(msgText)) continue;
      const dedupKey = `${p.role}:${msgText.slice(0, 120)}`;
      if (msgText && seenDedup.has(dedupKey)) continue;
      if (msgText) seenDedup.add(dedupKey);
      const ordinal = Number.isFinite(Number(obj.ordinal)) ? Number(obj.ordinal) : seq;
      seq += 1;
      items.push({
        itemId: String(p.id || `jsonl-${ordinal}`),
        ordinal,
        role: p.role,
        text: msgText.slice(0, textLimit),
        urls: extractUrls(msgText),
        attachments,
        timestampMs: lineMs,
      });
    }
  }

  if (!threadId) {
    const base = basename(filePath, '.jsonl');
    const uuidMatch = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    threadId = uuidMatch ? uuidMatch[1] : base.slice(0, 128);
  }

  const firstUser = items.find((it) => it.role === 'user' && it.text)?.text || '';
  const convTitle = (firstUser ? firstUser.replace(/\s+/g, ' ').slice(0, 64) : threadId.slice(0, 8)) || threadId;
  const project = resolveProject({ gitOriginUrl, cwd });
  const capped = maxItems > 0 && items.length > maxItems ? items.slice(-maxItems) : items;

  return {
    threadId,
    convTitle,
    branch,
    ...project,
    latestMs,
    compactedCount,
    latestCompactOrd,
    items: capped,
  };
}

function listRecentJsonlFiles(sessionsDir, maxFiles) {
  const files = [];
  function walk(dir, depth) {
    if (depth > 5) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const st = lstatSync(fullPath);
          if (st.isFile()) {
            files.push({ path: fullPath, mtimeMs: st.mtimeMs, key: statKey(st) });
          }
        } catch {}
      }
    }
  }
  walk(sessionsDir, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, maxFiles);
}

function emptyCurrent(status) {
  return { status, unchanged: false, revision: '', itemCount: 0, compactedCount: 0, items: [] };
}

function disabledHistory() {
  return {
    status: 'disabled',
    unchanged: true,
    revision: '',
    current: { status: 'disabled', unchanged: true, revision: '', itemCount: 0, compactedCount: 0 },
  };
}

function emptyHistory(status) {
  return {
    status,
    unchanged: false,
    revision: '',
    projectKey: null,
    projectLabel: '',
    conversationCount: 0,
    itemCount: 0,
    items: [],
    current: emptyCurrent(status),
  };
}

function buildCurrentPayload(conversationId, compactedCount, items, currentKnownRevision) {
  if (!items.length) return emptyCurrent('empty');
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

function deriveThreadTitle(row) {
  for (const candidate of [row.name, row.title, row.preview, row.first_user_message]) {
    const clean = String(candidate || '').replace(/\s+/g, ' ').trim();
    if (clean) return clean.slice(0, 64);
  }
  return String(row.id || '').slice(0, 8);
}

export function createCodexHistoryCollector({
  codexDir = resolve(homedir(), '.codex'),
  stateDbPath = resolve(codexDir, 'state_5.sqlite'),
  historyDbPath = resolve(codexDir, 'thread_history_1.sqlite'),
  sessionsDir = resolve(codexDir, 'sessions'),
  DatabaseSyncCtor,
  maxConversations = DEFAULT_MAX_CONVERSATIONS,
  maxItemsPerConv = DEFAULT_MAX_ITEMS_PER_CONV,
  maxTotalItems = DEFAULT_MAX_TOTAL_ITEMS,
  maxCurrentItems = DEFAULT_MAX_CURRENT_ITEMS,
  maxStateDbBytes = DEFAULT_MAX_STATE_DB_BYTES,
  maxHistoryDbBytes = DEFAULT_MAX_HISTORY_DB_BYTES,
  maxItemJsonChars = DEFAULT_MAX_ITEM_JSON_CHARS,
  maxJsonlBytes = DEFAULT_MAX_JSONL_BYTES,
  maxJsonlFiles = DEFAULT_MAX_JSONL_FILES,
} = {}) {
  let stateCache = null; // { key, threads: Map<id, meta>, orderedIds: string[] }
  let historyPayloadCache = null; // { key, projectKey, projectLabel, conversationCount, itemCount, revision, items }
  const currentPayloadCache = new Map(); // threadId -> { key, compactedCount, itemCount, revision, items }
  const threadItemsCache = new Map(); // `${threadId}:${mode}` -> { historyKey, sig, compactedCount, latestCompactOrd, items }
  const jsonlCache = new Map(); // filePath -> { key, parsed }

  function readThreadsCatalog(dbCtor) {
    const st = databaseState(stateDbPath, maxStateDbBytes);
    if (!st) {
      stateCache = null;
      historyPayloadCache = null;
      return null;
    }
    if (stateCache && stateCache.key === st.key) {
      return stateCache;
    }
    let db;
    try {
      db = openReadOnlyDatabase(dbCtor, stateDbPath, st.walPresent);
      const cols = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
      if (!cols.has('id')) return null;

      const pick = (name, alias = name) => (cols.has(name) ? name : `NULL AS ${alias}`);
      const orderExpr = cols.has('updated_at_ms')
        ? 'COALESCE(updated_at_ms, updated_at * 1000, created_at_ms, created_at * 1000, 0) DESC'
        : cols.has('updated_at')
          ? 'COALESCE(updated_at, 0) DESC'
          : 'rowid DESC';
      const scanLimit = Math.max(maxConversations * 8, 500);
      const sql =
        `SELECT id, ${pick('rollout_path')}, ${pick('created_at')}, ${pick('updated_at')}, ` +
        `${pick('created_at_ms')}, ${pick('updated_at_ms')}, ${pick('cwd')}, ${pick('title')}, ` +
        `${pick('preview')}, ${pick('first_user_message')}, ${pick('name')}, ${pick('archived')}, ` +
        `${pick('git_branch')}, ${pick('git_origin_url')}, ${pick('thread_source')} ` +
        `FROM threads ORDER BY ${orderExpr} LIMIT ?`;

      const rows = db.prepare(sql).all(scanLimit);
      const threads = new Map();
      const orderedIds = [];
      for (const row of rows) {
        if (!isValidThreadId(row.id)) continue;
        const project = resolveProject({ gitOriginUrl: row.git_origin_url, cwd: row.cwd });
        const updatedMs = normalizeTimestampMs(
          row.updated_at_ms,
          row.updated_at,
          normalizeTimestampMs(row.created_at_ms, row.created_at, st.mtimeMs)
        );
        threads.set(row.id, {
          id: row.id,
          rolloutPath: typeof row.rollout_path === 'string' ? row.rollout_path : '',
          cwd: typeof row.cwd === 'string' ? row.cwd : '',
          title: deriveThreadTitle(row),
          preview: String(row.preview || row.first_user_message || row.title || '').trim(),
          branch: typeof row.git_branch === 'string' ? row.git_branch : '',
          threadSource: typeof row.thread_source === 'string' ? row.thread_source.trim().toLowerCase() : '',
          archived: Boolean(row.archived),
          updatedMs,
          ...project,
        });
        orderedIds.push(row.id);
      }

      if (!st.walPresent && databaseState(stateDbPath, maxStateDbBytes)?.key !== st.key) {
        return null;
      }
      stateCache = { key: st.key, threads, orderedIds };
      historyPayloadCache = null;
      return stateCache;
    } catch {
      stateCache = null;
      historyPayloadCache = null;
      return null;
    } finally {
      try {
        db?.close?.();
      } catch {}
    }
  }

  function readJsonlCached(filePath, textLimit, maxItems) {
    try {
      const st = fileStat(filePath);
      if (!st) {
        jsonlCache.delete(filePath);
        return null;
      }
      const key = `${statKey(st)}:${textLimit}:${maxItems}`;
      const cached = jsonlCache.get(filePath);
      if (cached && cached.key === key) return cached.parsed;
      const parsed = parseRolloutJsonl(filePath, { maxBytes: maxJsonlBytes, textLimit, maxItems });
      jsonlCache.set(filePath, { key, parsed });
      return parsed;
    } catch {
      jsonlCache.delete(filePath);
      return null;
    }
  }

  function readThreadHistoryFromSqlite(db, historyKey, hasItemType, threadId, { isCurrent, maxItems }) {
    const mode = isCurrent ? 'current' : 'history';
    const cacheKey = `${threadId}:${mode}`;
    const cached = threadItemsCache.get(cacheKey);
    if (cached && cached.historyKey === historyKey) {
      return cached;
    }

    // Fast O(log N) per-thread freshness check via idx_thread_items_page(thread_id, rollout_ordinal)
    const sigRow = db
      .prepare('SELECT MAX(rollout_ordinal) AS maxOrd, COUNT(*) AS cnt FROM thread_items WHERE thread_id = ?')
      .get(threadId);
    const sig = `${sigRow?.maxOrd ?? -1}:${sigRow?.cnt ?? 0}`;
    if (cached && cached.sig === sig) {
      cached.historyKey = historyKey;
      return cached;
    }

    if (!sigRow || Number(sigRow.cnt) === 0) {
      const emptyEntry = { historyKey, sig, compactedCount: 0, latestCompactOrd: null, items: [] };
      threadItemsCache.set(cacheKey, emptyEntry);
      return emptyEntry;
    }

    const textLimit = isCurrent ? CURRENT_TEXT_LIMIT : HISTORY_TEXT_LIMIT;
    let compactedCount = 0;
    let latestCompactOrd = null;

    if (isCurrent && hasItemType) {
      const compactRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt, MAX(rollout_ordinal) AS maxOrd FROM thread_items WHERE thread_id = ? AND item_type = 'contextCompaction'`
        )
        .get(threadId);
      compactedCount = Number(compactRow?.cnt ?? 0);
      latestCompactOrd =
        compactRow?.maxOrd !== null && compactRow?.maxOrd !== undefined ? Number(compactRow.maxOrd) : null;
    }

    const itemTypeSelect = hasItemType ? 'item_type' : "'' AS item_type";
    const whereClause = hasItemType
      ? `WHERE thread_id = ? AND item_type IN ('userMessage', 'agentMessage', 'contextCompaction')`
      : 'WHERE thread_id = ?';
    const queryLimit = Math.max(maxItems * 2, maxItems + 20);
    const rows = db
      .prepare(
        `SELECT item_id, turn_id, ${itemTypeSelect}, rollout_ordinal, created_at_ms, ` +
          `CASE WHEN length(item_json) <= ? THEN item_json ELSE substr(item_json, 1, ?) END AS item_json, ` +
          `length(item_json) AS raw_len ` +
          `FROM thread_items ${whereClause} ORDER BY rollout_ordinal DESC LIMIT ?`
      )
      .all(maxItemJsonChars, maxItemJsonChars, threadId, queryLimit);

    const parsedItems = [];
    for (const row of rows) {
      const parsed = parseCodexHistoryItemRow(row, textLimit);
      if (!parsed) continue;
      if (parsed.kind === 'compaction') {
        if (!hasItemType && isCurrent) {
          compactedCount += 1;
          latestCompactOrd =
            latestCompactOrd === null ? parsed.ordinal : Math.max(latestCompactOrd, parsed.ordinal);
        }
        continue;
      }
      parsedItems.push(parsed);
      if (parsedItems.length >= maxItems) break;
    }

    if (isCurrent) {
      parsedItems.reverse(); // Ascending rollout_ordinal order
    }

    const entry = { historyKey, sig, compactedCount, latestCompactOrd, items: parsedItems };
    threadItemsCache.set(cacheKey, entry);
    return entry;
  }

  function collectFromJsonlFallback({ conversationId, knownRevision, currentKnownRevision }) {
    const files = listRecentJsonlFiles(sessionsDir, maxJsonlFiles);
    const existingPaths = new Set(files.map((f) => f.path));
    for (const p of jsonlCache.keys()) {
      if (!existingPaths.has(p)) jsonlCache.delete(p);
    }
    if (files.length === 0) return emptyHistory('empty');

    const byThreadId = new Map();
    for (const f of files) {
      const parsed = readJsonlCached(f.path, HISTORY_TEXT_LIMIT, maxItemsPerConv);
      if (!parsed || !parsed.threadId) continue;
      if (!byThreadId.has(parsed.threadId) || parsed.latestMs > byThreadId.get(parsed.threadId).latestMs) {
        byThreadId.set(parsed.threadId, { ...parsed, filePath: f.path });
      }
    }

    let currentPayload = emptyCurrent('empty');
    let targetProjectKey = null;
    let targetProjectLabel = '';
    const hasCurrentId = isValidThreadId(conversationId);

    if (hasCurrentId && byThreadId.has(conversationId)) {
      const curMeta = byThreadId.get(conversationId);
      const fullCur = readJsonlCached(curMeta.filePath, CURRENT_TEXT_LIMIT, maxCurrentItems) || curMeta;
      const curItems = fullCur.items.map((it) => ({
        id: `${conversationId}:${it.itemId}`,
        idx: it.ordinal,
        role: it.role,
        text: it.text,
        urls: it.urls,
        attachments: it.attachments,
        timestampMs: it.timestampMs,
        beforeCompact: fullCur.latestCompactOrd !== null && it.ordinal < fullCur.latestCompactOrd,
      }));
      currentPayload = buildCurrentPayload(conversationId, fullCur.compactedCount, curItems, currentKnownRevision);
      targetProjectKey = curMeta.projectKey;
      targetProjectLabel = curMeta.projectLabel;
      if (!targetProjectKey) {
        return { ...emptyHistory('empty'), current: currentPayload };
      }
    } else if (!hasCurrentId) {
      targetProjectKey = 'codex:all';
      targetProjectLabel = 'Codex';
    } else {
      return emptyHistory('empty');
    }

    const candidates = [];
    for (const thread of byThreadId.values()) {
      if (hasCurrentId && thread.threadId === conversationId) continue;
      if (targetProjectKey !== 'codex:all' && thread.projectKey !== targetProjectKey) continue;
      if (thread.items.length === 0) continue;
      candidates.push(thread);
    }
    candidates.sort((a, b) => b.latestMs - a.latestMs);
    const selected = candidates.slice(0, maxConversations);
    const items = selected
      .flatMap((t) =>
        t.items.map((it) => ({
          id: `${t.threadId}:${it.itemId}`,
          conversationId: t.threadId,
          convTitle: t.convTitle,
          branch: t.branch,
          role: it.role,
          text: it.text,
          urls: it.urls,
          attachments: it.attachments,
          timestampMs: it.timestampMs || t.latestMs,
        }))
      )
      .sort(newestFirst)
      .slice(0, maxTotalItems);

    const revision = createHash('sha256').update(JSON.stringify([targetProjectKey, items])).digest('hex').slice(0, 12);
    const unchanged = Boolean(knownRevision && knownRevision === revision);
    return {
      status: 'ok',
      unchanged,
      revision,
      projectKey: targetProjectKey,
      projectLabel: targetProjectLabel,
      conversationCount: selected.length,
      itemCount: items.length,
      ...(unchanged ? {} : { items }),
      current: currentPayload,
    };
  }

  return function collectCodexHistory({
    conversationId = null,
    knownRevision = '',
    currentKnownRevision = '',
    enabled = true,
  } = {}) {
    if (enabled === false) return disabledHistory();

    const dbCtor = DatabaseSyncCtor === undefined ? getDatabaseSync() : DatabaseSyncCtor;
    const catalog = dbCtor ? readThreadsCatalog(dbCtor) : null;
    if (!catalog) {
      // SQLite unavailable or state_5.sqlite missing -> graceful fallback to sessions/**/*.jsonl
      return collectFromJsonlFallback({ conversationId, knownRevision, currentKnownRevision });
    }

    const hasCurrentId = isValidThreadId(conversationId);
    const currentThread = hasCurrentId ? catalog.threads.get(conversationId) ?? null : null;

    const histState = databaseState(historyDbPath, maxHistoryDbBytes);
    let histDb = null;
    let hasItemType = true;

    const ensureHistDb = () => {
      if (histDb !== null || !histState) return histDb;
      try {
        const db = openReadOnlyDatabase(dbCtor, historyDbPath, histState.walPresent);
        const cols = new Set(db.prepare('PRAGMA table_info(thread_items)').all().map((c) => c.name));
        if (!cols.has('thread_id') || !cols.has('item_json')) {
          db.close();
          return null;
        }
        hasItemType = cols.has('item_type');
        histDb = db;
        return histDb;
      } catch {
        return null;
      }
    };

    const getThreadHistory = (threadId, { isCurrent, maxItems }) => {
      if (!histState) return null;
      const mode = isCurrent ? 'current' : 'history';
      const cacheKey = `${threadId}:${mode}`;
      const cached = threadItemsCache.get(cacheKey);
      if (cached && cached.historyKey === histState.key) {
        return cached;
      }
      const db = ensureHistDb();
      if (!db) return null;
      try {
        return readThreadHistoryFromSqlite(db, histState.key, hasItemType, threadId, {
          isCurrent,
          maxItems,
        });
      } catch {
        return null;
      }
    };

    try {
      // 1) Current thread messages (for pre-compact search + DOM merge)
      let currentPayload = emptyCurrent('empty');
      if (currentThread) {
        let rawCur = getThreadHistory(currentThread.id, {
          isCurrent: true,
          maxItems: maxCurrentItems,
        });
        let usedCurJsonl = false;
        if ((!rawCur || rawCur.items.length === 0) && currentThread.rolloutPath) {
          const fallbackJsonl = readJsonlCached(currentThread.rolloutPath, CURRENT_TEXT_LIMIT, maxCurrentItems);
          if (fallbackJsonl && fallbackJsonl.items.length > 0) {
            usedCurJsonl = true;
            rawCur = {
              compactedCount: fallbackJsonl.compactedCount,
              latestCompactOrd: fallbackJsonl.latestCompactOrd,
              items: fallbackJsonl.items,
            };
          }
        }
        if (rawCur && rawCur.items.length > 0) {
          const curCacheKey = !usedCurJsonl
            ? `${histState?.key || ''}:${rawCur.sig || ''}:${rawCur.compactedCount}:${currentThread.updatedMs}`
            : '';
          const cachedCur = curCacheKey ? currentPayloadCache.get(currentThread.id) : null;
          if (cachedCur && cachedCur.key === curCacheKey) {
            const unchanged = Boolean(currentKnownRevision && currentKnownRevision === cachedCur.revision);
            currentPayload = {
              status: 'ok',
              unchanged,
              revision: cachedCur.revision,
              itemCount: cachedCur.itemCount,
              compactedCount: cachedCur.compactedCount,
              ...(unchanged ? {} : { items: cachedCur.items }),
            };
          } else {
            const curItems = rawCur.items.map((it) => ({
              id: `${currentThread.id}:${it.itemId}`,
              idx: it.ordinal,
              role: it.role,
              text: it.text,
              urls: it.urls,
              attachments: it.attachments,
              timestampMs: it.timestampMs || currentThread.updatedMs,
              beforeCompact: rawCur.latestCompactOrd !== null && it.ordinal < rawCur.latestCompactOrd,
            }));
            currentPayload = buildCurrentPayload(
              currentThread.id,
              rawCur.compactedCount,
              curItems,
              currentKnownRevision
            );
            if (curCacheKey && currentPayload.status === 'ok') {
              currentPayloadCache.set(currentThread.id, {
                key: curCacheKey,
                revision: currentPayload.revision,
                itemCount: currentPayload.itemCount,
                compactedCount: currentPayload.compactedCount,
                items: curItems,
              });
            }
          }
        }
      }

      // 2) Determine project scope
      const isTransientDomId = hasCurrentId && conversationId.startsWith('dom-');
      let targetProjectKey = null;
      let targetProjectLabel = '';
      if (currentThread) {
        if (!currentThread.projectKey) {
          return { ...emptyHistory('empty'), current: currentPayload };
        }
        targetProjectKey = currentThread.projectKey;
        targetProjectLabel = currentThread.projectLabel;
      } else if (!hasCurrentId || isTransientDomId) {
        targetProjectKey = 'codex:all';
        targetProjectLabel = 'Codex';
      } else {
        // Thread ID not found in state_5.sqlite -> try JSONL fallback for it
        return collectFromJsonlFallback({ conversationId, knownRevision, currentKnownRevision });
      }

      const excludeConvId = hasCurrentId && !isTransientDomId ? conversationId : '';
      const histPayloadKey = JSON.stringify([
        targetProjectKey,
        catalog.key,
        histState?.key || '',
        excludeConvId,
        maxConversations,
        maxItemsPerConv,
        maxTotalItems,
      ]);
      if (historyPayloadCache && historyPayloadCache.key === histPayloadKey) {
        const unchanged = Boolean(knownRevision && knownRevision === historyPayloadCache.revision);
        return {
          status: 'ok',
          unchanged,
          revision: historyPayloadCache.revision,
          projectKey: targetProjectKey,
          projectLabel: historyPayloadCache.projectLabel,
          conversationCount: historyPayloadCache.conversationCount,
          itemCount: historyPayloadCache.itemCount,
          ...(unchanged ? {} : { items: historyPayloadCache.items }),
          current: currentPayload,
        };
      }

      // 3) Select candidate sibling threads (filter noisy thread_source out of siblings only)
      const selectedThreads = [];
      for (const id of catalog.orderedIds) {
        if (excludeConvId && id === excludeConvId) continue;
        const meta = catalog.threads.get(id);
        if (!meta) continue;
        if (meta.threadSource && NOISY_THREAD_SOURCES.has(meta.threadSource)) continue;
        if (targetProjectKey !== 'codex:all' && meta.projectKey !== targetProjectKey) continue;
        selectedThreads.push(meta);
        if (selectedThreads.length >= maxConversations) break;
      }

      const items = [];
      let usedSiblingJsonlFallback = false;

      for (const meta of selectedThreads) {
        let entry = getThreadHistory(meta.id, {
          isCurrent: false,
          maxItems: maxItemsPerConv,
        });
        if ((!entry || entry.items.length === 0) && meta.rolloutPath) {
          const fallbackJsonl = readJsonlCached(meta.rolloutPath, HISTORY_TEXT_LIMIT, maxItemsPerConv);
          if (fallbackJsonl && fallbackJsonl.items.length > 0) {
            usedSiblingJsonlFallback = true;
            entry = { items: fallbackJsonl.items };
          }
        }
        if (entry && entry.items.length > 0) {
          for (const it of entry.items) {
            items.push({
              id: `${meta.id}:${it.itemId}`,
              conversationId: meta.id,
              convTitle: meta.title,
              branch: meta.branch,
              role: it.role,
              text: it.text,
              urls: it.urls,
              attachments: it.attachments,
              timestampMs: it.timestampMs || meta.updatedMs,
            });
          }
        } else if (meta.preview) {
          items.push({
            id: `${meta.id}:preview`,
            conversationId: meta.id,
            convTitle: meta.title,
            branch: meta.branch,
            role: 'user',
            text: meta.preview.slice(0, HISTORY_TEXT_LIMIT),
            urls: extractUrls(meta.preview),
            attachments: [],
            timestampMs: meta.updatedMs,
          });
        }
      }

      // Evict cache entries for threads no longer in catalog
      for (const key of threadItemsCache.keys()) {
        const tid = key.slice(0, key.lastIndexOf(':'));
        if (!catalog.threads.has(tid)) threadItemsCache.delete(key);
      }
      for (const tid of currentPayloadCache.keys()) {
        if (!catalog.threads.has(tid)) currentPayloadCache.delete(tid);
      }

      items.sort(newestFirst);
      const boundedItems = items.slice(0, maxTotalItems);
      const revision = createHash('sha256')
        .update(JSON.stringify([targetProjectKey, boundedItems]))
        .digest('hex')
        .slice(0, 12);
      const unchanged = Boolean(knownRevision && knownRevision === revision);

      if (!usedSiblingJsonlFallback) {
        historyPayloadCache = {
          key: histPayloadKey,
          projectKey: targetProjectKey,
          projectLabel: targetProjectLabel,
          conversationCount: selectedThreads.length,
          itemCount: boundedItems.length,
          revision,
          items: boundedItems,
        };
      }

      return {
        status: 'ok',
        unchanged,
        revision,
        projectKey: targetProjectKey,
        projectLabel: targetProjectLabel,
        conversationCount: selectedThreads.length,
        itemCount: boundedItems.length,
        ...(unchanged ? {} : { items: boundedItems }),
        current: currentPayload,
      };
    } finally {
      try {
        histDb?.close?.();
      } catch {}
    }
  };
}
