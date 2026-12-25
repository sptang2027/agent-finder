/**
 * Strictly read-only DeepSeek Harness Desktop cross-conversation history collector.
 *
 * Scans:
 *   ~/.dsh/sessions/<encoded-cwd>/<session-id>/session.v4.jsonl.zstd
 *
 * Performance & safety guarantees:
 *   - NEVER writes to ~/.dsh/ (strictly read-only file reads; symlinks rejected)
 *   - Uses Node.js built-in zlib.zstdDecompressSync (Node 22.15+/26) with exact RFC 8878
 *     multi-frame zstd splitting (handles both single-frame and appended multi-frame streams)
 *   - Gracefully degrades without crashing when zstdDecompressSync is unavailable
 *   - Incremental per-file cache keyed by mtimeMs + size + ino, bounded decompression output
 *     length and per-message text length to prevent memory spikes
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';

const DEFAULT_MAX_CONVERSATIONS = 80;
const DEFAULT_MAX_ITEMS_PER_CONV = 200;
const DEFAULT_MAX_TOTAL_ITEMS = 1500;
const DEFAULT_MAX_CURRENT_ITEMS = 2000;
const DEFAULT_MAX_SESSION_FILES = 200;
const DEFAULT_MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_FRAME_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_DECOMPRESSED_BYTES = 24 * 1024 * 1024;
const HISTORY_TEXT_LIMIT = 2000;
const CURRENT_TEXT_LIMIT = 6000;

const VALID_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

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

const newestFirst = (a, b) => (b.timestampMs || 0) - (a.timestampMs || 0);

function isValidSessionId(id) {
  return typeof id === 'string' && VALID_SESSION_ID_RE.test(id) && !id.includes('..');
}

function normalizeTimestampMs(msVal, fallbackMs = 0) {
  const ms = Number(msVal);
  if (Number.isFinite(ms) && ms > 0) {
    return ms < 1e12 ? ms * 1000 : ms;
  }
  const fb = Number(fallbackMs);
  return Number.isFinite(fb) && fb > 0 ? fb : 0;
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

function resolveProject({ cwd = '', encodedCwd = '' } = {}) {
  const cleanCwd = String(cwd || '').trim().replace(/\/+$/, '');
  if (cleanCwd) {
    return { projectKey: `dir:${cleanCwd}`, projectLabel: basename(cleanCwd) || cleanCwd };
  }
  const cleanEnc = String(encodedCwd || '').trim();
  if (cleanEnc) {
    return { projectKey: `dsh-enc:${cleanEnc}`, projectLabel: cleanEnc };
  }
  return { projectKey: null, projectLabel: '' };
}

function statKey(stat) {
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : '';
}

/**
 * Exact RFC 8878 zstd frame boundary walker.
 * Handles both single-frame and concatenated multi-frame zstd streams (as written by DSH),
 * as well as skippable frames, without any risk of false-magic collisions inside payloads.
 */
export function splitZstdFrames(buf) {
  const frames = [];
  if (!Buffer.isBuffer(buf) || buf.length < 4) return frames;
  let pos = 0;
  const len = buf.length;

  while (pos + 4 <= len) {
    const magic = buf.readUInt32LE(pos);
    // Skippable frame: 0x184D2A50 .. 0x184D2A5F
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      if (pos + 8 > len) break;
      const skipSize = buf.readUInt32LE(pos + 4);
      pos += 8 + skipSize;
      continue;
    }
    // Standard zstd frame magic: 0xFD2FB528
    if (magic !== 0xfd2fb528) break;

    const start = pos;
    pos += 4;
    if (pos >= len) break;

    const fhd = buf[pos++];
    const fcsFlag = (fhd >>> 6) & 3;
    const singleSegment = (fhd >>> 5) & 1;
    const checksumFlag = (fhd >>> 2) & 1;
    const dictIdFlag = fhd & 3;

    if (!singleSegment) pos += 1; // Window_Descriptor
    pos += dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4;
    const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
    pos += fcsBytes;
    if (pos > len) break;

    let valid = true;
    while (true) {
      if (pos + 3 > len) {
        valid = false;
        break;
      }
      const bh = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
      pos += 3;
      const lastBlock = bh & 1;
      const blockType = (bh >>> 1) & 3;
      const blockSize = bh >>> 3;
      if (blockType === 3) {
        valid = false;
        break;
      }
      const payloadSize = blockType === 1 ? 1 : blockSize;
      pos += payloadSize;
      if (pos > len) {
        valid = false;
        break;
      }
      if (lastBlock) break;
    }
    if (!valid) break;
    if (checksumFlag) {
      pos += 4;
      if (pos > len) break;
    }
    frames.push([start, pos]);
  }

  return frames;
}

function extractUserContentAndAttachments(contentList) {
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

  if (Array.isArray(contentList)) {
    for (const block of contentList) {
      if (!block || typeof block !== 'object') continue;
      const bType = String(block.type || '');
      if (bType === 'text' || bType === 'input_text') {
        if (typeof block.text === 'string' && block.text) textParts.push(block.text);
      } else if (bType === 'image' || bType === 'file' || bType === 'attachment' || bType === 'localImage') {
        const att = block.attachment && typeof block.attachment === 'object' ? block.attachment : block;
        const rawName = att.name || att.filename || att.path || att.url || '';
        const mediaType = String(att.mediaType || att.mimeType || '').trim();
        if (typeof rawName === 'string' && rawName && !rawName.startsWith('data:')) {
          const name = targetBasename(rawName) || basename(rawName);
          pushAtt(name, mediaType || guessMimeType(rawName) || (bType === 'image' ? 'image/*' : ''));
        } else if (bType === 'image') {
          pushAtt('image', mediaType || 'image/*');
        }
      }
    }
  }

  return { text: textParts.join('\n').trim(), attachments };
}

function extractAssistantContentAndAttachments(contentList) {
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

  if (Array.isArray(contentList)) {
    for (const block of contentList) {
      if (!block || typeof block !== 'object') continue;
      const bType = String(block.type || '');
      if (bType === 'text' || bType === 'output_text') {
        if (typeof block.text === 'string' && block.text) textParts.push(block.text);
      } else if (bType === 'image' || bType === 'file' || bType === 'attachment') {
        const att = block.attachment && typeof block.attachment === 'object' ? block.attachment : block;
        const rawName = att.name || att.filename || att.path || att.url || '';
        const mediaType = String(att.mediaType || att.mimeType || '').trim();
        if (typeof rawName === 'string' && rawName && !rawName.startsWith('data:')) {
          const name = targetBasename(rawName) || basename(rawName);
          pushAtt(name, mediaType || guessMimeType(rawName) || (bType === 'image' ? 'image/*' : ''));
        }
      }
    }
  }

  const text = textParts.join('\n').trim();
  if (text) {
    for (const att of extractAssistantAttachments(text)) {
      pushAtt(att.name, att.mimeType);
    }
  }
  return { text, attachments };
}

function parseDshSessionFile(
  filePath,
  encodedCwd,
  fallbackSessionId,
  stat,
  {
    zstdDecompressSyncFn,
    maxCompressedBytes,
    maxFrameOutputBytes,
    maxDecompressedBytes,
    maxItems,
  }
) {
  if (!stat || stat.size <= 0 || stat.size > maxCompressedBytes) return null;
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch {
    return null;
  }

  const frames = splitZstdFrames(buf);
  const frameSlices = frames.length > 0 ? frames : [[0, buf.length]];

  let sessionId = isValidSessionId(fallbackSessionId) ? fallbackSessionId : '';
  let cwd = '';
  let createdAt = stat.mtimeMs;
  let latestMs = stat.mtimeMs;
  let title = '';
  let compactedCount = 0;
  let latestCompactOrd = null;
  let fallbackCompactCount = 0;
  let fallbackLatestCompactOrd = null;
  let fallbackSeq = 0;
  let totalDecompressed = 0;
  const items = [];

  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    const objType = obj?.type;
    if (typeof objType !== 'string') return;

    if (objType === 'session') {
      if (isValidSessionId(obj.id)) sessionId = obj.id;
      if (typeof obj.cwd === 'string' && obj.cwd.trim()) cwd = obj.cwd.trim();
      const cMs = normalizeTimestampMs(obj.createdAt, 0);
      if (cMs > 0) createdAt = cMs;
      return;
    }

    const lineMs = normalizeTimestampMs(obj.time, 0);
    if (lineMs > latestMs) latestMs = lineMs;

    if (objType === 'session/title') {
      const t = String(obj.data?.title || '').replace(/\s+/g, ' ').trim();
      if (t) title = t.slice(0, 64);
      return;
    }

    if (objType === 'compaction/end' || objType === 'compaction/summary') {
      const ordinal = Number.isFinite(Number(obj.seq)) ? Number(obj.seq) : fallbackSeq;
      fallbackCompactCount += 1;
      fallbackLatestCompactOrd = fallbackLatestCompactOrd === null ? ordinal : Math.max(fallbackLatestCompactOrd, ordinal);
      return;
    }

    if (objType === 'user/message') {
      const data = obj.data && typeof obj.data === 'object' ? obj.data : null;
      if (!data) return;
      const sourceKind = typeof data.source?.kind === 'string' ? data.source.kind : '';
      const ordinal = Number.isFinite(Number(obj.seq)) ? Number(obj.seq) : fallbackSeq;
      fallbackSeq += 1;

      if (sourceKind === 'compact-checkpoint') {
        compactedCount += 1;
        latestCompactOrd = latestCompactOrd === null ? ordinal : Math.max(latestCompactOrd, ordinal);
        return;
      }
      // Skip system-injected context messages (agent-instructions, runtime-context, skill-catalog, time-context, etc.)
      if (sourceKind && sourceKind !== 'user') return;

      const extracted = extractUserContentAndAttachments(data.content);
      if (!extracted.text && extracted.attachments.length === 0) return;

      items.push({
        itemId: String(data.id || `u-${ordinal}`),
        ordinal,
        role: 'user',
        text: extracted.text.slice(0, CURRENT_TEXT_LIMIT),
        urls: extractUrls(extracted.text),
        attachments: extracted.attachments,
        timestampMs: lineMs || createdAt || stat.mtimeMs,
      });
      return;
    }

    if (objType === 'assistant/message') {
      const data = obj.data && typeof obj.data === 'object' ? obj.data : null;
      const msg = data?.message && typeof data.message === 'object' ? data.message : null;
      if (!msg) return;
      const extracted = extractAssistantContentAndAttachments(msg.content);
      if (!extracted.text && extracted.attachments.length === 0) return;

      const ordinal = Number.isFinite(Number(obj.seq)) ? Number(obj.seq) : fallbackSeq;
      fallbackSeq += 1;
      items.push({
        itemId: String(data.id || msg.id || `a-${ordinal}`),
        ordinal,
        role: 'assistant',
        text: extracted.text.slice(0, CURRENT_TEXT_LIMIT),
        urls: extractUrls(extracted.text),
        attachments: extracted.attachments,
        timestampMs: lineMs || createdAt || stat.mtimeMs,
      });
    }
  };

  let decoder = new StringDecoder('utf8');
  let carry = '';

  for (const [start, end] of frameSlices) {
    if (totalDecompressed >= maxDecompressedBytes) break;
    const remainingBudget = maxDecompressedBytes - totalDecompressed;
    const frameLimit = Math.min(maxFrameOutputBytes, remainingBudget);
    if (frameLimit <= 0) break;
    let out;
    try {
      out = zstdDecompressSyncFn(buf.subarray(start, end), { maxOutputLength: frameLimit });
    } catch {
      const flushed = carry + decoder.end();
      if (flushed) {
        for (const line of flushed.split('\n')) {
          handleLine(line);
        }
      }
      carry = '';
      decoder = new StringDecoder('utf8');
      continue;
    }
    if (!out || out.length === 0) continue;
    totalDecompressed += out.length;
    const chunkText = Buffer.isBuffer(out)
      ? decoder.write(out)
      : out instanceof Uint8Array
        ? decoder.write(Buffer.from(out.buffer, out.byteOffset, out.byteLength))
        : String(out);
    const combined = carry + chunkText;
    const lines = combined.split('\n');
    carry = lines.pop() ?? '';
    for (const line of lines) {
      handleLine(line);
    }
  }

  const tail = carry + decoder.end();
  if (tail) {
    for (const line of tail.split('\n')) {
      handleLine(line);
    }
  }

  if (!sessionId) return null;
  if (!title) {
    const firstUser = items.find((it) => it.role === 'user' && it.text)?.text || '';
    title = (firstUser ? firstUser.replace(/\s+/g, ' ').slice(0, 64) : sessionId.slice(0, 12)) || sessionId;
  }

  const project = resolveProject({ cwd, encodedCwd });
  const cappedItems = maxItems > 0 && items.length > maxItems ? items.slice(-maxItems) : items;

  if (compactedCount === 0 && fallbackCompactCount > 0) {
    compactedCount = fallbackCompactCount;
    latestCompactOrd = fallbackLatestCompactOrd;
  }

  return {
    sessionId,
    convTitle: title,
    cwd,
    branch: '',
    ...project,
    createdAt,
    latestMs,
    compactedCount,
    latestCompactOrd,
    items: cappedItems,
  };
}

function listRecentDshSessionFiles(sessionsDir, maxFiles) {
  const files = [];
  let cwdDirs;
  try {
    cwdDirs = readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return files;
  }

  for (const cwdEntry of cwdDirs) {
    if (cwdEntry.isSymbolicLink() || !cwdEntry.isDirectory()) continue;
    const cwdPath = join(sessionsDir, cwdEntry.name);
    let sessionDirs;
    try {
      sessionDirs = readdirSync(cwdPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sessEntry of sessionDirs) {
      if (sessEntry.isSymbolicLink() || !sessEntry.isDirectory()) continue;
      const filePath = join(cwdPath, sessEntry.name, 'session.v4.jsonl.zstd');
      try {
        const st = lstatSync(filePath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        files.push({
          filePath,
          encodedCwd: cwdEntry.name,
          sessionDirName: sessEntry.name,
          stat: st,
          mtimeMs: st.mtimeMs,
          key: statKey(st),
        });
      } catch {}
    }
  }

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

export function createDshHistoryCollector({
  dshDir = resolve(homedir(), '.dsh'),
  sessionsDir = resolve(dshDir, 'sessions'),
  zstdDecompressSyncFn,
  maxConversations = DEFAULT_MAX_CONVERSATIONS,
  maxItemsPerConv = DEFAULT_MAX_ITEMS_PER_CONV,
  maxTotalItems = DEFAULT_MAX_TOTAL_ITEMS,
  maxCurrentItems = DEFAULT_MAX_CURRENT_ITEMS,
  maxSessionFiles = DEFAULT_MAX_SESSION_FILES,
  maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES,
  maxFrameOutputBytes = DEFAULT_MAX_FRAME_OUTPUT_BYTES,
  maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
} = {}) {
  const fileCache = new Map(); // filePath -> { key, parsed }

  function resolveZstdDecompress() {
    if (zstdDecompressSyncFn !== undefined) {
      return typeof zstdDecompressSyncFn === 'function' ? zstdDecompressSyncFn : null;
    }
    return typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null;
  }

  return function collectDshHistory({
    conversationId = null,
    knownRevision = '',
    currentKnownRevision = '',
    enabled = true,
  } = {}) {
    if (enabled === false) return disabledHistory();

    const decompressFn = resolveZstdDecompress();
    if (!decompressFn) {
      return emptyHistory('unavailable');
    }

    const files = listRecentDshSessionFiles(sessionsDir, maxSessionFiles);
    const livePaths = new Set(files.map((f) => f.filePath));
    for (const cachedPath of fileCache.keys()) {
      if (!livePaths.has(cachedPath)) fileCache.delete(cachedPath);
    }

    if (files.length === 0) return emptyHistory('empty');

    const bySessionId = new Map();
    for (const f of files) {
      let cached = fileCache.get(f.filePath);
      if (!cached || cached.key !== f.key) {
        const parsed = parseDshSessionFile(f.filePath, f.encodedCwd, f.sessionDirName, f.stat, {
          zstdDecompressSyncFn: decompressFn,
          maxCompressedBytes,
          maxFrameOutputBytes,
          maxDecompressedBytes,
          maxItems: maxCurrentItems,
        });
        cached = { key: f.key, parsed };
        fileCache.set(f.filePath, cached);
      }
      const sess = cached.parsed;
      if (!sess || !sess.sessionId) continue;
      if (!bySessionId.has(sess.sessionId) || sess.latestMs > bySessionId.get(sess.sessionId).latestMs) {
        bySessionId.set(sess.sessionId, sess);
      }
    }

    if (bySessionId.size === 0) return emptyHistory('empty');

    const hasCurrentId = isValidSessionId(conversationId);
    const currentSess = hasCurrentId ? bySessionId.get(conversationId) ?? null : null;

    let currentPayload = emptyCurrent('empty');
    let targetProjectKey = null;
    let targetProjectLabel = '';

    if (currentSess) {
      const curItems = currentSess.items.map((it) => ({
        id: `${currentSess.sessionId}:${it.itemId}`,
        idx: it.ordinal,
        role: it.role,
        text: it.text,
        urls: it.urls,
        attachments: it.attachments,
        timestampMs: it.timestampMs,
        beforeCompact: currentSess.latestCompactOrd !== null && it.ordinal < currentSess.latestCompactOrd,
      }));
      currentPayload = buildCurrentPayload(
        currentSess.sessionId,
        currentSess.compactedCount,
        curItems,
        currentKnownRevision
      );
      targetProjectKey = currentSess.projectKey;
      targetProjectLabel = currentSess.projectLabel;
      if (!targetProjectKey) {
        return { ...emptyHistory('empty'), current: currentPayload };
      }
    } else if (!hasCurrentId) {
      targetProjectKey = 'dsh:all';
      targetProjectLabel = 'DeepSeek Harness';
    } else {
      return emptyHistory('empty');
    }

    const candidates = [];
    for (const sess of bySessionId.values()) {
      if (hasCurrentId && sess.sessionId === conversationId) continue;
      if (targetProjectKey !== 'dsh:all' && sess.projectKey !== targetProjectKey) continue;
      if (sess.items.length === 0) continue;
      candidates.push(sess);
    }
    candidates.sort((a, b) => b.latestMs - a.latestMs);
    const selected = candidates.slice(0, maxConversations);

    const items = selected
      .flatMap((sess) => {
        const sliced =
          maxItemsPerConv > 0 && sess.items.length > maxItemsPerConv
            ? sess.items.slice(-maxItemsPerConv)
            : sess.items;
        return sliced.map((it) => ({
          id: `${sess.sessionId}:${it.itemId}`,
          conversationId: sess.sessionId,
          convTitle: sess.convTitle,
          branch: sess.branch,
          role: it.role,
          text: it.text.slice(0, HISTORY_TEXT_LIMIT),
          urls: it.urls,
          attachments: it.attachments,
          timestampMs: it.timestampMs || sess.latestMs,
        }));
      })
      .sort(newestFirst)
      .slice(0, maxTotalItems);

    const revision = createHash('sha256')
      .update(JSON.stringify([targetProjectKey, items]))
      .digest('hex')
      .slice(0, 12);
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
  };
}
