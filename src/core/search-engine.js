/**
 * AntiGravity 2.0 桌面版「右侧极简时间轴 + 居中液态玻璃搜索浮层」纯逻辑模块
 * 特性：
 *   - 零 DOM / 零外部依赖，可直接被 Node 22 单测引用
 *   - 所有导出均采用 `export function` 形式，供 tools/build.mjs 内联至浏览器 IIFE
 */

const URL_EXTRACT_RE = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)'"\]}>，。；：！？）》」】]+$/;

function toFiniteNumber(val) {
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeQueryTokens(query) {
  const raw = String(query ?? '').trim();
  if (!raw) return [];
  const seen = new Set();
  const tokens = [];
  for (const part of raw.split(/\s+/)) {
    const t = part.trim();
    if (!t) continue;
    const lk = t.toLowerCase();
    if (seen.has(lk)) continue;
    seen.add(lk);
    tokens.push(t);
  }
  return tokens;
}

function getAttachmentNames(item) {
  if (!Array.isArray(item?.attachments)) return [];
  const out = [];
  for (const att of item.attachments) {
    if (typeof att === 'string') {
      const s = att.trim();
      if (s) out.push(s);
    } else if (att && typeof att.name === 'string') {
      const s = att.name.trim();
      if (s) out.push(s);
    }
  }
  return out;
}

/**
 * 正则提取并去重 http(s):// URL，剥离尾部中英文标点。
 */
export function extractUrlsFromText(text, maxUrls = 20) {
  const limit = Number.isFinite(Number(maxUrls)) ? Math.floor(Number(maxUrls)) : 20;
  if (limit <= 0) return [];
  const source = String(text ?? '');
  if (!source) return [];

  const seen = new Set();
  const results = [];
  URL_EXTRACT_RE.lastIndex = 0;
  let match;
  while ((match = URL_EXTRACT_RE.exec(source)) !== null) {
    let url = match[0];
    while (TRAILING_PUNCT_RE.test(url)) {
      url = url.replace(TRAILING_PUNCT_RE, '');
    }
    if (!url || !/^https?:\/\/\S+/i.test(url)) continue;
    // 剔除仅剩协议头的无效串
    if (/^https?:\/\/$/i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    results.push(url);
    if (results.length >= limit) break;
  }
  return results;
}

/**
 * 过滤并按相关度 / 时间排序搜索结果。
 * - filter: 'all' | 'user' | 'url' | 'media'
 * - onlyStarred: boolean（搭配 starredIds: Set）
 * - query: 空格分词多关键词 AND 模糊匹配（不区分大小写）
 */
export function filterAndRankSearchItems(
  items,
  { query = '', filter = 'all', starredIds = null, onlyStarred = false } = {}
) {
  if (!Array.isArray(items) || items.length === 0) return [];

  const normalizedFilter =
    filter === 'user' || filter === 'url' || filter === 'media' ? filter : 'all';
  const rawQuery = String(query ?? '').trim();
  const rawQueryLower = rawQuery.toLowerCase();
  const tokens = normalizeQueryTokens(rawQuery);
  const tokenLowers = tokens.map((t) => t.toLowerCase());
  const starCheck = onlyStarred
    ? (id) => Boolean(starredIds && typeof starredIds.has === 'function' && starredIds.has(id))
    : null;

  const scored = [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (!item || typeof item !== 'object') continue;

    const urls = Array.isArray(item.urls) ? item.urls.filter((u) => typeof u === 'string' && u) : [];
    const attachments = Array.isArray(item.attachments) ? item.attachments : [];
    const attNames = getAttachmentNames(item);

    if (normalizedFilter === 'user' && item.role !== 'user') continue;
    if (normalizedFilter === 'url' && urls.length === 0) continue;
    if (normalizedFilter === 'media' && attachments.length === 0) continue;
    if (starCheck && !starCheck(item.id)) continue;

    const textStr = String(item.text ?? '');
    const titleStr = String(item.convTitle ?? '');
    const textLower = textStr.toLowerCase();
    const titleLower = titleStr.toLowerCase();
    const urlLower = urls.join('\n').toLowerCase();
    const attLower = attNames.join('\n').toLowerCase();

    let score = 0;
    if (tokenLowers.length > 0) {
      let matchedAll = true;
      let earliestPos = Infinity;
      for (const tk of tokenLowers) {
        const titlePos = titleLower.indexOf(tk);
        const textPos = textLower.indexOf(tk);
        const urlPos = urlLower.indexOf(tk);
        const attPos = attLower.indexOf(tk);
        if (titlePos === -1 && textPos === -1 && urlPos === -1 && attPos === -1) {
          matchedAll = false;
          break;
        }
        if (titlePos !== -1) {
          score += 55 + Math.max(0, 12 - Math.floor(titlePos / 4));
        }
        if (textPos !== -1) {
          score += 24 + Math.max(0, 20 - Math.floor(textPos / 20));
          if (textPos < earliestPos) earliestPos = textPos;
        }
        if (urlPos !== -1) score += 14;
        if (attPos !== -1) score += 14;
      }
      if (!matchedAll) continue;

      if (tokenLowers.length > 1 || rawQueryLower.length >= 2) {
        if (titleLower.includes(rawQueryLower)) score += 40;
        const fullTextPos = textLower.indexOf(rawQueryLower);
        if (fullTextPos !== -1) {
          score += 36 + Math.max(0, 16 - Math.floor(fullTextPos / 25));
        }
      }
      if (item.role === 'user') score += 10;
      if (earliestPos < Infinity) {
        score += Math.max(0, 12 - Math.floor(earliestPos / 40));
      }
    }

    const ts = toFiniteNumber(item.timestampMs);
    const order = toFiniteNumber(item.order);
    const matchCount =
      tokenLowers.length > 0
        ? countQueryMatches(
            [titleStr, textStr, urls.join(' '), attNames.join(' ')].join('\n'),
            rawQuery
          )
        : 0;
    scored.push({
      item: { ...item, matchCount },
      score,
      ts,
      order,
      idx,
    });
  }

  scored.sort((a, b) => {
    if (tokenLowers.length > 0 && a.score !== b.score) {
      return b.score - a.score;
    }
    if (a.ts !== null && b.ts !== null && a.ts !== b.ts) {
      return b.ts - a.ts;
    }
    if (a.ts !== null && b.ts === null) return -1;
    if (a.ts === null && b.ts !== null) return 1;
    if (a.order !== null && b.order !== null && a.order !== b.order) {
      return a.order - b.order;
    }
    return a.idx - b.idx;
  });

  return scored.map((entry) => entry.item);
}

/**
 * 将文本按查询词切分为 [{ text, match }] 数组，用于安全 DOM 高亮渲染（零 HTML 拼接）。
 */
export function splitHighlightParts(text, query) {
  const source = String(text ?? '');
  if (!source) return [];
  const tokens = normalizeQueryTokens(query);
  if (tokens.length === 0) {
    return [{ text: source, match: false }];
  }

  // 长词优先，避免前缀截断较长关键词
  const sortedTokens = [...tokens].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(${sortedTokens.map(escapeRegExp).join('|')})`, 'gi');
  const parts = [];
  let lastIndex = 0;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    if (match.index > lastIndex) {
      parts.push({ text: source.slice(lastIndex, match.index), match: false });
    }
    parts.push({ text: match[0], match: true });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < source.length) {
    parts.push({ text: source.slice(lastIndex), match: false });
  }
  return parts.length > 0 ? parts : [{ text: source, match: false }];
}

/**
 * 围绕首个匹配关键词截取可读摘要片段；无匹配或无关键词时取开头。
 */
export function formatNavigatorSnippet(text, query, maxLen = 120) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  const limit = Number.isFinite(Number(maxLen)) ? Math.max(12, Math.floor(Number(maxLen))) : 120;
  if (!cleaned) return '';
  if (cleaned.length <= limit) return cleaned;

  const tokens = normalizeQueryTokens(query);
  let firstMatchIdx = -1;
  if (tokens.length > 0) {
    const lower = cleaned.toLowerCase();
    for (const tk of tokens) {
      const pos = lower.indexOf(tk.toLowerCase());
      if (pos !== -1 && (firstMatchIdx === -1 || pos < firstMatchIdx)) {
        firstMatchIdx = pos;
      }
    }
  }

  if (firstMatchIdx === -1) {
    return `${cleaned.slice(0, limit).trimEnd()}…`;
  }

  const leadPad = Math.floor(limit * 0.3);
  let start = Math.max(0, firstMatchIdx - leadPad);
  let end = start + limit;
  if (end > cleaned.length) {
    end = cleaned.length;
    start = Math.max(0, end - limit);
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < cleaned.length ? '…' : '';
  return `${prefix}${cleaned.slice(start, end).trim()}${suffix}`;
}

/**
 * 按会话持久化标星集合（上限每会话 200 条、总会话 100 个）。
 */
export function createNavigatorStarStore({
  storageKey = 'agZhNavStarsV1',
  readStorage = (key) => {
    try {
      return globalThis.window?.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  },
  writeStorage = (key, value) => {
    try {
      globalThis.window?.localStorage?.setItem(key, value);
    } catch {}
  },
  maxStarsPerConv = 200,
  maxConversations = 100,
  now = () => Date.now(),
} = {}) {
  function normalizeConvId(convId) {
    const s = String(convId ?? '').trim();
    return s || '__default__';
  }

  function loadAll() {
    const map = new Map();
    try {
      const raw = readStorage(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [convId, entry] of Object.entries(parsed)) {
            if (!convId) continue;
            let rawIds = null;
            let updatedAt = 0;
            if (Array.isArray(entry)) {
              rawIds = entry;
            } else if (entry && typeof entry === 'object' && Array.isArray(entry.ids)) {
              rawIds = entry.ids;
              updatedAt = Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0;
            }
            if (!rawIds) continue;
            const seen = new Set();
            const ids = [];
            for (const id of rawIds) {
              const s = String(id ?? '').trim();
              if (!s || seen.has(s)) continue;
              seen.add(s);
              ids.push(s);
            }
            if (ids.length > 0) {
              map.set(convId, {
                ids: ids.slice(-maxStarsPerConv),
                updatedAt,
              });
            }
          }
        }
      }
    } catch {}
    return map;
  }

  function persist(map) {
    if (map.size > maxConversations) {
      const entries = [...map.entries()].sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
      const dropCount = map.size - maxConversations;
      for (let i = 0; i < dropCount; i += 1) {
        map.delete(entries[i][0]);
      }
    }
    const obj = {};
    for (const [convId, entry] of map.entries()) {
      if (entry.ids.length > 0) {
        obj[convId] = { ids: entry.ids, updatedAt: entry.updatedAt };
      }
    }
    try {
      writeStorage(storageKey, JSON.stringify(obj));
    } catch {}
  }

  return {
    getStars(convId) {
      const entry = loadAll().get(normalizeConvId(convId));
      return new Set(entry ? entry.ids : []);
    },

    isStarred(convId, itemId) {
      const id = String(itemId ?? '').trim();
      if (!id) return false;
      const entry = loadAll().get(normalizeConvId(convId));
      return Boolean(entry && entry.ids.includes(id));
    },

    toggleStar(convId, itemId) {
      const cid = normalizeConvId(convId);
      const id = String(itemId ?? '').trim();
      if (!id) return false;
      const map = loadAll();
      let entry = map.get(cid);
      if (!entry) {
        entry = { ids: [], updatedAt: now() };
        map.set(cid, entry);
      }
      const idx = entry.ids.indexOf(id);
      let nextStarred;
      if (idx !== -1) {
        entry.ids.splice(idx, 1);
        nextStarred = false;
        if (entry.ids.length === 0) {
          map.delete(cid);
        } else {
          entry.updatedAt = now();
        }
      } else {
        entry.ids.push(id);
        if (entry.ids.length > maxStarsPerConv) {
          entry.ids.splice(0, entry.ids.length - maxStarsPerConv);
        }
        entry.updatedAt = now();
        nextStarred = true;
      }
      persist(map);
      return nextStarred;
    },
  };
}

/**
 * 统计各分词关键词在文本中的总出现次数（不区分大小写，安全防零长度死循环）。
 */
export function countQueryMatches(text, query) {
  const source = String(text ?? '').toLowerCase();
  if (!source) return 0;
  const tokens = normalizeQueryTokens(query);
  if (tokens.length === 0) return 0;

  let total = 0;
  for (const tk of tokens) {
    const tkLower = tk.toLowerCase();
    if (!tkLower) continue;
    let pos = 0;
    while (pos <= source.length - tkLower.length) {
      const idx = source.indexOf(tkLower, pos);
      if (idx === -1) break;
      total += 1;
      pos = idx + tkLower.length;
    }
  }
  return total;
}

/**
 * 归一化用于 DOM ↔ SQLite 比对的纯净文本：
 * 剥离常见 Markdown 语法与中英文标点，合并连续空白并转小写。
 */
export function normalizeComparableText(text) {
  return String(text ?? '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/`+/g, '')
    .replace(/\*\*|__|~~/g, '')
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isPrefixMatch48(a, b) {
  return a.length >= 48 && b.length >= 48 && a.slice(0, 48) === b.slice(0, 48);
}

function isContainedMatch16(a, b) {
  if (!a || !b) return false;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 16 && longer.includes(shorter);
}

function mergeUniqueUrls(listA, listB, maxLen = 20) {
  const seen = new Set();
  const out = [];
  for (const src of [listA, listB]) {
    if (!Array.isArray(src)) continue;
    for (const raw of src) {
      const s = String(raw ?? '').trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
      if (out.length >= maxLen) return out;
    }
  }
  return out;
}

function mergeUniqueAttachments(listA, listB, maxLen = 30) {
  const seen = new Set();
  const out = [];
  for (const src of [listA, listB]) {
    if (!Array.isArray(src)) continue;
    for (const att of src) {
      if (!att) continue;
      const name = typeof att === 'string' ? att.trim() : String(att.name ?? '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(typeof att === 'string' ? { name, kind: 'file' } : att);
      if (out.length >= maxLen) return out;
    }
  }
  return out;
}

/**
 * 将 SQLite 归档历史（含压缩前/未渲染早期消息）与实时 DOM 节点智能融合。
 * 配对规则：同 role + normalizeComparableText（完全相等 / 前 48 字前缀相等 / 较短方 ≥ 16 字被包含），
 * 从近到远一一配对且不重复配对。
 */
export function mergeCurrentConversationItems(domItems, archiveItems) {
  const domList = Array.isArray(domItems)
    ? domItems.filter((it) => it && typeof it === 'object')
    : [];
  const arcList = Array.isArray(archiveItems)
    ? archiveItems
        .filter((it) => it && typeof it === 'object')
        .map((it, origPos) => ({ it, origPos }))
        .sort((a, b) => {
          const ia = toFiniteNumber(a.it.idx);
          const ib = toFiniteNumber(b.it.idx);
          if (ia !== null && ib !== null && ia !== ib) return ia - ib;
          if (ia !== null && ib === null) return -1;
          if (ia === null && ib !== null) return 1;
          return a.origPos - b.origPos;
        })
        .map((entry) => entry.it)
    : [];

  if (arcList.length === 0) {
    let userIdx = 0;
    return domList.map((d, i) => {
      const role = d.role === 'user' ? 'user' : 'assistant';
      return {
        ...d,
        role,
        el: d.el ?? null,
        inDom: Boolean(d.el),
        beforeCompact: Boolean(d.beforeCompact),
        urls: Array.isArray(d.urls) ? d.urls : [],
        attachments: Array.isArray(d.attachments) ? d.attachments : [],
        order: i,
        userIndex: role === 'user' ? ++userIdx : 0,
      };
    });
  }

  const domNorms = domList.map((d) => normalizeComparableText(d.text));
  const arcNorms = arcList.map((a) => normalizeComparableText(a.text));
  const domCompacts = domNorms.map((s) => s.replace(/\s+/g, ''));
  const arcCompacts = arcNorms.map((s) => s.replace(/\s+/g, ''));
  const matchedDomByArc = new Array(arcList.length).fill(-1);
  const usedDom = new Set();

  const runPairPass = (useCompact, predicate) => {
    const aArr = useCompact ? arcCompacts : arcNorms;
    const dArr = useCompact ? domCompacts : domNorms;
    for (let ai = arcList.length - 1; ai >= 0; ai -= 1) {
      if (matchedDomByArc[ai] !== -1) continue;
      const aRole = arcList[ai].role === 'user' ? 'user' : 'assistant';
      const aKey = aArr[ai];
      if (!aKey) continue;
      for (let di = domList.length - 1; di >= 0; di -= 1) {
        if (usedDom.has(di)) continue;
        const dRole = domList[di].role === 'user' ? 'user' : 'assistant';
        if (dRole !== aRole) continue;
        const dKey = dArr[di];
        if (!dKey) continue;
        if (predicate(aKey, dKey)) {
          matchedDomByArc[ai] = di;
          usedDom.add(di);
          break;
        }
      }
    }
  };

  // 由严格到宽松，从近到远配对：先精确，再前 48 字前缀，再较短方 ≥ 16 字包含（最后兼容无空白差异）
  runPairPass(false, (a, d) => a === d);
  runPairPass(false, (a, d) => isPrefixMatch48(a, d));
  runPairPass(false, (a, d) => isContainedMatch16(a, d));
  runPairPass(true, (a, d) => a === d);
  runPairPass(true, (a, d) => isPrefixMatch48(a, d));
  runPairPass(true, (a, d) => isContainedMatch16(a, d));

  // 纯附件/纯图片消息配对：先按附件名交集精准匹配，再退回同角色纯附件顺序配对（从近到远）
  const hasAttachments = (item) => Array.isArray(item?.attachments) && item.attachments.length > 0;
  const getNormAttSet = (item) => {
    const set = new Set();
    for (const name of getAttachmentNames(item)) {
      const norm = name.toLowerCase().replace(/\s+/g, '');
      if (norm) set.add(norm);
    }
    return set;
  };
  const arcAttSets = arcList.map((a) => (hasAttachments(a) ? getNormAttSet(a) : null));
  const domAttSets = domList.map((d) => (hasAttachments(d) ? getNormAttSet(d) : null));

  for (let ai = arcList.length - 1; ai >= 0; ai -= 1) {
    if (matchedDomByArc[ai] !== -1 || arcNorms[ai] !== '' || !arcAttSets[ai]) continue;
    const aRole = arcList[ai].role === 'user' ? 'user' : 'assistant';
    const aSet = arcAttSets[ai];
    if (aSet.size === 0) continue;
    for (let di = domList.length - 1; di >= 0; di -= 1) {
      if (usedDom.has(di) || domNorms[di] !== '' || !domAttSets[di]) continue;
      const dRole = domList[di].role === 'user' ? 'user' : 'assistant';
      if (dRole !== aRole) continue;
      const dSet = domAttSets[di];
      if (dSet.size === 0) continue;
      let hasOverlap = false;
      for (const name of aSet) {
        if (dSet.has(name)) {
          hasOverlap = true;
          break;
        }
      }
      if (hasOverlap) {
        matchedDomByArc[ai] = di;
        usedDom.add(di);
        break;
      }
    }
  }
  for (let ai = arcList.length - 1; ai >= 0; ai -= 1) {
    if (matchedDomByArc[ai] !== -1 || arcNorms[ai] !== '' || !arcAttSets[ai]) continue;
    const aRole = arcList[ai].role === 'user' ? 'user' : 'assistant';
    for (let di = domList.length - 1; di >= 0; di -= 1) {
      if (usedDom.has(di) || domNorms[di] !== '' || !domAttSets[di]) continue;
      const dRole = domList[di].role === 'user' ? 'user' : 'assistant';
      if (dRole !== aRole) continue;
      matchedDomByArc[ai] = di;
      usedDom.add(di);
      break;
    }
  }

  const merged = [];
  for (let ai = 0; ai < arcList.length; ai += 1) {
    const arc = arcList[ai];
    const role = arc.role === 'user' ? 'user' : 'assistant';
    const di = matchedDomByArc[ai];
    if (di !== -1) {
      const dom = domList[di];
      const arcText = String(arc.text ?? '');
      const domText = String(dom.text ?? '');
      merged.push({
        ...arc,
        ...dom,
        id: arc.id || dom.id || `arc-${ai}`,
        role,
        text: domCompacts[di].length >= arcCompacts[ai].length ? domText : arcText,
        urls: mergeUniqueUrls(dom.urls, arc.urls),
        attachments: mergeUniqueAttachments(dom.attachments, arc.attachments),
        timestampMs: toFiniteNumber(dom.timestampMs) ?? toFiniteNumber(arc.timestampMs) ?? null,
        el: dom.el ?? null,
        inDom: true,
        beforeCompact: Boolean(arc.beforeCompact),
      });
    } else {
      merged.push({
        ...arc,
        id: String(arc.id || `arc-${ai}`),
        role,
        text: String(arc.text ?? ''),
        urls: mergeUniqueUrls(arc.urls, []),
        attachments: mergeUniqueAttachments(arc.attachments, []),
        timestampMs: toFiniteNumber(arc.timestampMs) ?? null,
        el: null,
        inDom: false,
        beforeCompact: Boolean(arc.beforeCompact),
      });
    }
  }

  // 追加仅存在于实时 DOM（尚未落盘）的最新消息
  for (let di = 0; di < domList.length; di += 1) {
    if (usedDom.has(di)) continue;
    const dom = domList[di];
    const role = dom.role === 'user' ? 'user' : 'assistant';
    merged.push({
      ...dom,
      role,
      el: dom.el ?? null,
      inDom: true,
      beforeCompact: false,
      urls: mergeUniqueUrls(dom.urls, []),
      attachments: mergeUniqueAttachments(dom.attachments, []),
    });
  }

  let userIdx = 0;
  return merged.map((item, i) => ({
    ...item,
    order: i,
    userIndex: item.role === 'user' ? ++userIdx : 0,
  }));
}

export const DEFAULT_NAV_SHORTCUT = Object.freeze({
  code: 'KeyK',
  key: 'k',
  meta: true,
  shift: true,
  alt: false,
  ctrl: false,
});

const MODIFIER_ONLY_KEYS = new Set([
  'meta',
  'control',
  'ctrl',
  'alt',
  'option',
  'shift',
  'capslock',
  'dead',
  'unidentified',
  'process',
]);

const MODIFIER_ONLY_CODES = new Set([
  'MetaLeft',
  'MetaRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'CapsLock',
]);

const SHORTCUT_CODE_LABELS = {
  Space: 'Space',
  Enter: '↩',
  Escape: 'Esc',
  Backspace: '⌫',
  Delete: '⌦',
  Tab: '⇥',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Slash: '/',
  Period: '.',
  Comma: ',',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
};

function sanitizeShortcut(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const meta = Boolean(raw.meta);
  const shift = Boolean(raw.shift);
  const alt = Boolean(raw.alt);
  const ctrl = Boolean(raw.ctrl);
  if (!meta && !ctrl && !alt) return null;

  const code = typeof raw.code === 'string' ? raw.code.trim() : '';
  const key = typeof raw.key === 'string' ? raw.key.trim().toLowerCase() : '';
  if (!code && !key) return null;
  if (code && MODIFIER_ONLY_CODES.has(code)) return null;
  if (key && MODIFIER_ONLY_KEYS.has(key)) return null;
  if (code.length > 32 || key.length > 24) return null;

  return { code, key, meta, shift, alt, ctrl };
}

/**
 * 将键盘事件规范化为快捷键配置对象；非合法组合（如仅修饰键、无 ⌘/⌃/⌥ 或 IME 组合态）返回 null。
 */
export function normalizeShortcutEvent(e) {
  if (!e || typeof e !== 'object') return null;
  if (e.isComposing || e.keyCode === 229) return null;
  return sanitizeShortcut({
    code: e.code || '',
    key: e.key || '',
    meta: e.metaKey,
    shift: e.shiftKey,
    alt: e.altKey,
    ctrl: e.ctrlKey,
  });
}

/**
 * 判断键盘事件是否命中给定快捷键配置。
 */
export function matchesShortcutEvent(e, shortcut) {
  if (!e || typeof e !== 'object') return false;
  if (e.isComposing || e.keyCode === 229) return false;
  const s = sanitizeShortcut(shortcut) || DEFAULT_NAV_SHORTCUT;
  if (Boolean(e.metaKey) !== s.meta) return false;
  if (Boolean(e.shiftKey) !== s.shift) return false;
  if (Boolean(e.altKey) !== s.alt) return false;
  if (Boolean(e.ctrlKey) !== s.ctrl) return false;

  const eCode = typeof e.code === 'string' ? e.code.trim() : '';
  if (s.code && eCode) {
    return eCode === s.code;
  }
  const eKey = typeof e.key === 'string' ? e.key.trim().toLowerCase() : '';
  return Boolean(s.key) && eKey === s.key;
}

/**
 * 格式化为 Mac 风格快捷键文案（如 ⌘⇧K、⌃⌥F）。
 */
export function formatShortcutLabel(shortcut) {
  const s = sanitizeShortcut(shortcut) || DEFAULT_NAV_SHORTCUT;
  let prefix = '';
  if (s.meta) prefix += '⌘';
  if (s.ctrl) prefix += '⌃';
  if (s.alt) prefix += '⌥';
  if (s.shift) prefix += '⇧';

  let keyLabel = '';
  if (s.code && /^Key([A-Z])$/.test(s.code)) {
    keyLabel = s.code.slice(3);
  } else if (s.code && /^Digit([0-9])$/.test(s.code)) {
    keyLabel = s.code.slice(5);
  } else if (s.code && SHORTCUT_CODE_LABELS[s.code]) {
    keyLabel = SHORTCUT_CODE_LABELS[s.code];
  } else if (s.key === ' ') {
    keyLabel = 'Space';
  } else if (s.key) {
    keyLabel = s.key.length === 1 ? s.key.toUpperCase() : s.key;
  } else {
    keyLabel = s.code;
  }
  return `${prefix}${keyLabel}`;
}

/**
 * 跨窗口实时同步的快捷键持久化存储；每次读取最新存储，非法值自动回退默认 ⌘⇧K。
 */
export function createShortcutStore({
  storageKey = 'agZhNavShortcutV1',
  readStorage = (key) => {
    try {
      return globalThis.window?.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  },
  writeStorage = (key, value) => {
    try {
      globalThis.window?.localStorage?.setItem(key, value);
    } catch {}
  },
} = {}) {
  return {
    get() {
      try {
        const raw = readStorage(storageKey);
        if (!raw) return { ...DEFAULT_NAV_SHORTCUT };
        const parsed = JSON.parse(raw);
        const valid = sanitizeShortcut(parsed);
        return valid ? valid : { ...DEFAULT_NAV_SHORTCUT };
      } catch {
        return { ...DEFAULT_NAV_SHORTCUT };
      }
    },

    set(shortcut) {
      const valid = sanitizeShortcut(shortcut);
      if (!valid) return null;
      try {
        writeStorage(storageKey, JSON.stringify(valid));
      } catch {}
      return { ...valid };
    },

    reset() {
      try {
        writeStorage(storageKey, JSON.stringify(DEFAULT_NAV_SHORTCUT));
      } catch {}
      return { ...DEFAULT_NAV_SHORTCUT };
    },
  };
}
