import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  extractUrlsFromText,
  filterAndRankSearchItems,
  splitHighlightParts,
  formatNavigatorSnippet,
  createNavigatorStarStore,
  countQueryMatches,
  normalizeComparableText,
  mergeCurrentConversationItems,
  DEFAULT_NAV_SHORTCUT,
  normalizeShortcutEvent,
  matchesShortcutEvent,
  formatShortcutLabel,
  createShortcutStore,
} from '../src/core/search-engine.js';
import { createDesktopNavigatorController } from '../src/ui/finder-ui.js';

function createNavigatorMiniDom({ convId = 'conv-nav-1', pathname = `/c/${convId}` } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const storageMap = new Map();
  const copiedTexts = [];

  class FakeEl {
    constructor(tag = 'div') {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.attrs = new Map();
      this.style = {};
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.listeners = new Map();
      this._textContent = '';
      this._innerHTML = '';
      this.value = '';
      this.type = '';
      this.focused = false;
      this.scrolledIntoView = false;
      this.classSet = new Set();
      this.classList = {
        add: (...cls) => cls.forEach((c) => c && this.classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classSet.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !this.classSet.has(c) : Boolean(force);
          if (on) this.classSet.add(c);
          else this.classSet.delete(c);
          return on;
        },
        contains: (c) => this.classSet.has(c),
      };
    }

    get className() {
      return [...this.classSet].join(' ');
    }
    set className(val) {
      this.classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }

    get textContent() {
      if (this.children.length > 0 && !this._textContent) {
        return this.children.map((c) => c.textContent).join('');
      }
      return this._textContent;
    }
    set textContent(val) {
      this._textContent = String(val ?? '');
      if (val === '') this.children = [];
    }

    get innerHTML() {
      return this._innerHTML;
    }

    set innerHTML(val) {
      const html = String(val ?? '');
      this._innerHTML = html;
      this.children = [];
      this._textContent = '';
      if (!html) return;

      const VOID_TAGS = new Set([
        'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
        'link', 'meta', 'param', 'source', 'track', 'wbr',
        'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse',
      ]);
      const RAW_TEXT_TAGS = new Set(['style', 'script']);
      const ATTR_RE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      const stack = [this];
      let i = 0;

      while (i < html.length) {
        const lt = html.indexOf('<', i);
        if (lt === -1) {
          const text = html.slice(i);
          if (text.trim()) stack[stack.length - 1]._textContent += text;
          break;
        }
        if (lt > i) {
          const text = html.slice(i, lt);
          if (text.trim()) stack[stack.length - 1]._textContent += text;
        }

        if (html.startsWith('<!--', lt)) {
          const endComment = html.indexOf('-->', lt + 4);
          i = endComment === -1 ? html.length : endComment + 3;
          continue;
        }

        if (html[lt + 1] === '/') {
          const gt = html.indexOf('>', lt + 2);
          if (gt === -1) break;
          const closeTag = html.slice(lt + 2, gt).trim().toUpperCase();
          for (let s = stack.length - 1; s >= 1; s -= 1) {
            if (stack[s].tagName === closeTag) {
              stack.length = s;
              break;
            }
          }
          i = gt + 1;
          continue;
        }

        // 查找标签结束符（跳过引号内的 >）
        let gt = -1;
        let quote = '';
        for (let p = lt + 1; p < html.length; p += 1) {
          const ch = html[p];
          if (quote) {
            if (ch === quote) quote = '';
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === '>') {
            gt = p;
            break;
          }
        }
        if (gt === -1) break;

        let rawTag = html.slice(lt + 1, gt).trim();
        const selfClosing = rawTag.endsWith('/');
        if (selfClosing) rawTag = rawTag.slice(0, -1).trim();

        const tagMatch = rawTag.match(/^([a-zA-Z0-9:-]+)([\s\S]*)$/);
        if (!tagMatch) {
          i = gt + 1;
          continue;
        }

        const tagLower = tagMatch[1].toLowerCase();
        const attrStr = tagMatch[2] || '';
        const el = new FakeEl(tagLower);

        ATTR_RE.lastIndex = 0;
        let am;
        while ((am = ATTR_RE.exec(attrStr)) !== null) {
          const name = am[1];
          const v = am[2] ?? am[3] ?? am[4] ?? '';
          if (name === 'class') {
            el.className = v;
          } else if (name === 'type') {
            el.type = v;
            el.setAttribute(name, v);
          } else if (name === 'value') {
            el.value = v;
            el.setAttribute(name, v);
          } else {
            el.setAttribute(name, v);
          }
        }

        stack[stack.length - 1].appendChild(el);
        i = gt + 1;

        if (!selfClosing && RAW_TEXT_TAGS.has(tagLower)) {
          const closeRe = new RegExp(`</\\s*${tagLower}\\s*>`, 'i');
          const rest = html.slice(i);
          const cm = closeRe.exec(rest);
          if (cm) {
            el._textContent = rest.slice(0, cm.index);
            i += cm.index + cm[0].length;
          } else {
            el._textContent = rest;
            i = html.length;
          }
          continue;
        }

        if (!selfClosing && !VOID_TAGS.has(tagLower)) {
          stack.push(el);
        }
      }
    }

    get innerText() {
      return this.textContent;
    }

    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }

    get firstChild() {
      return this.children[0] || null;
    }

    get lastElementChild() {
      return this.children[this.children.length - 1] || null;
    }

    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    }

    insertBefore(child, refNode) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      child.isConnected = true;
      if (!refNode) {
        this.children.push(child);
        return child;
      }
      const idx = this.children.indexOf(refNode);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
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
      return sel.split(',').some((part) => {
        const s = part.trim();
        if (!s) return false;
        if (s.includes(' ')) {
          const parts = s.split(/\s+/);
          const leaf = parts[parts.length - 1];
          if (!this.matches(leaf)) return false;
          let anc = this.parentElement;
          const parentSel = parts.slice(0, -1).join(' ');
          while (anc) {
            if (anc.matches(parentSel)) return true;
            anc = anc.parentElement;
          }
          return false;
        }
        const tagAttr = s.match(/^([a-z0-9]+)\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/i);
        if (tagAttr) {
          if (this.tagName !== tagAttr[1].toUpperCase()) return false;
          if (tagAttr[3] === undefined) return this.attrs.has(tagAttr[2]);
          return this.getAttribute(tagAttr[2]) === tagAttr[3];
        }
        if (/^(?:\[[^\]]+\]){2,}$/.test(s)) {
          const chunks = s.match(/\[[^\]]+\]/g) || [];
          return chunks.every((chunk) => this.matches(chunk));
        }
        if (s.startsWith('[') && s.endsWith(']')) {
          const inner = s.slice(1, -1);
          if (inner.includes('*=')) {
            const [k, v] = inner.split('*=');
            const cleanV = v.trim().replace(/^["']|["']$/g, '');
            return String(this.getAttribute(k.trim()) || '').includes(cleanV);
          }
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
      const walk = (node) => {
        for (const c of node.children) {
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
      return { left: 100, right: 600, top: 200, bottom: 260, width: 500, height: 60 };
    }

    scrollIntoView() {
      this.scrolledIntoView = true;
    }

    focus() {
      this.focused = true;
    }

    select() {}

    click() {
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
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

    dispatchEvent(evt) {
      const arr = this.listeners.get(evt?.type) || [];
      for (const fn of [...arr]) fn(evt);
      return true;
    }

    attachShadow() {
      const sr = new FakeEl('shadow-root');
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }
  }

  const head = new FakeEl('head');
  const body = new FakeEl('body');
  const htmlEl = new FakeEl('html');
  htmlEl.appendChild(head);
  htmlEl.appendChild(body);

  const convView = new FakeEl('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', convId);
  body.appendChild(convView);

  const u1 = new FakeEl('div');
  u1.setAttribute('data-testid', 'user-message-content');
  u1.textContent = '请帮我看看 https://github.com/sptang2027/agy-plus 这个仓库的架构';
  const a1 = new FakeEl('div');
  a1.setAttribute('data-testid', 'planner-response-text');
  a1.textContent = '好的，我已经整理好了发布方案，附件截图如下';
  const img1 = new FakeEl('img');
  img1.setAttribute('alt', 'architecture.png');
  a1.appendChild(img1);

  const u2 = new FakeEl('div');
  u2.setAttribute('data-testid', 'user-message-content');
  u2.textContent = '第二步把 liquid glass 配色也同步检查一下';

  convView.appendChild(u1);
  convView.appendChild(a1);
  convView.appendChild(u2);

  const doc = {
    head,
    body,
    documentElement: htmlEl,
    createElement: (tag) => new FakeEl(tag),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    querySelector: (sel) => htmlEl.querySelector(sel),
    execCommand: () => true,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent: (evt) => {
      for (const fn of [...(docListeners.get(evt.type) || [])]) fn(evt);
    },
  };

  const win = {
    location: { protocol: 'http:', hostname: '127.0.0.1', pathname },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent: (evt) => {
      for (const fn of [...(winListeners.get(evt.type) || [])]) fn(evt);
    },
  };
  win.window = win;
  win.self = win;
  win.top = win;

  const nav = {
    clipboard: {
      writeText: async (text) => {
        copiedTexts.push(String(text));
      },
    },
  };

  return {
    doc,
    win,
    nav,
    body,
    head,
    u1,
    a1,
    u2,
    copiedTexts,
    getListenerCounts: () => ({
      doc: [...docListeners.values()].reduce((acc, arr) => acc + arr.length, 0),
      win: [...winListeners.values()].reduce((acc, arr) => acc + arr.length, 0),
    }),
  };
}

function createTimerTracker() {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const timeouts = new Set();
  const intervals = new Set();
  return {
    setTimeout: (...args) => {
      const handle = origSetTimeout(...args);
      handle?.unref?.();
      timeouts.add(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      timeouts.delete(handle);
      return origClearTimeout(handle);
    },
    setInterval: (...args) => {
      const handle = origSetInterval(...args);
      handle?.unref?.();
      intervals.add(handle);
      return handle;
    },
    clearInterval: (handle) => {
      intervals.delete(handle);
      return origClearInterval(handle);
    },
    clearAll: () => {
      for (const handle of intervals) origClearInterval(handle);
      intervals.clear();
      for (const handle of timeouts) origClearTimeout(handle);
      timeouts.clear();
    },
  };
}

function withNavigatorGlobals(env, fn) {
  const keys = [
    'window',
    'document',
    'location',
    'navigator',
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'extractUrlsFromText',
    'filterAndRankSearchItems',
    'splitHighlightParts',
    'formatNavigatorSnippet',
    'createNavigatorStarStore',
    'countQueryMatches',
    'normalizeComparableText',
    'mergeCurrentConversationItems',
    'DEFAULT_NAV_SHORTCUT',
    'normalizeShortcutEvent',
    'matchesShortcutEvent',
    'formatShortcutLabel',
    'createShortcutStore',
  ];
  const prevDescriptors = new Map();
  for (const k of keys) {
    prevDescriptors.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }
  const timers = createTimerTracker();

  globalThis.window = env.win;
  globalThis.document = env.doc;
  globalThis.location = env.win.location;
  Object.defineProperty(globalThis, 'navigator', {
    value: env.nav,
    configurable: true,
    writable: true,
  });
  globalThis.setTimeout = timers.setTimeout;
  globalThis.clearTimeout = timers.clearTimeout;
  globalThis.setInterval = timers.setInterval;
  globalThis.clearInterval = timers.clearInterval;
  globalThis.extractUrlsFromText = extractUrlsFromText;
  globalThis.filterAndRankSearchItems = filterAndRankSearchItems;
  globalThis.splitHighlightParts = splitHighlightParts;
  globalThis.formatNavigatorSnippet = formatNavigatorSnippet;
  globalThis.createNavigatorStarStore = createNavigatorStarStore;
  globalThis.countQueryMatches = countQueryMatches;
  globalThis.normalizeComparableText = normalizeComparableText;
  globalThis.mergeCurrentConversationItems = mergeCurrentConversationItems;
  globalThis.DEFAULT_NAV_SHORTCUT = DEFAULT_NAV_SHORTCUT;
  globalThis.normalizeShortcutEvent = normalizeShortcutEvent;
  globalThis.matchesShortcutEvent = matchesShortcutEvent;
  globalThis.formatShortcutLabel = formatShortcutLabel;
  globalThis.createShortcutStore = createShortcutStore;

  const restore = () => {
    try {
      timers.clearAll();
    } finally {
      for (const k of keys) {
        const desc = prevDescriptors.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test('extractUrlsFromText：去重并剥离中英文尾标点', () => {
  const text = [
    '参考链接：https://github.com/sptang2027/agy-plus）。',
    '文档见 (https://example.com/docs?a=1&b=2, https://example.com/docs?a=1&b=2!)；',
    '还有这个 http://127.0.0.1:8080/api」】！',
    '忽略空协议 https://。',
  ].join(' ');
  const urls = extractUrlsFromText(text);
  assert.deepEqual(urls, [
    'https://github.com/sptang2027/agy-plus',
    'https://example.com/docs?a=1&b=2',
    'http://127.0.0.1:8080/api',
  ]);
  assert.deepEqual(extractUrlsFromText(text, 2), [
    'https://github.com/sptang2027/agy-plus',
    'https://example.com/docs?a=1&b=2',
  ]);
  assert.deepEqual(extractUrlsFromText('no links here'), []);
});

test('filterAndRankSearchItems：四类筛选、多词 AND 匹配、仅看标星与排序', () => {
  const items = [
    {
      id: 'm1',
      role: 'assistant',
      convTitle: '架构讨论',
      text: '这里是较长的背景描述，最后提到液态玻璃搜索浮层方案。',
      urls: [],
      attachments: [],
      timestampMs: 1000,
      order: 0,
    },
    {
      id: 'm2',
      role: 'user',
      convTitle: '液态玻璃 UI',
      text: '请检查搜索浮层并附上 https://example.com/glass',
      urls: ['https://example.com/glass'],
      attachments: [],
      timestampMs: 2000,
      order: 1,
    },
    {
      id: 'm3',
      role: 'assistant',
      convTitle: '截图验收',
      text: '已生成效果图',
      urls: [],
      attachments: [{ name: 'glass-preview.png', kind: 'image' }],
      timestampMs: 3000,
      order: 2,
    },
  ];

  // 四类筛选
  assert.equal(filterAndRankSearchItems(items, { filter: 'all' }).length, 3);
  assert.deepEqual(
    filterAndRankSearchItems(items, { filter: 'user' }).map((i) => i.id),
    ['m2']
  );
  assert.deepEqual(
    filterAndRankSearchItems(items, { filter: 'url' }).map((i) => i.id),
    ['m2']
  );
  assert.deepEqual(
    filterAndRankSearchItems(items, { filter: 'media' }).map((i) => i.id),
    ['m3']
  );

  // 空查询按 timestampMs 倒序
  assert.deepEqual(
    filterAndRankSearchItems(items, {}).map((i) => i.id),
    ['m3', 'm2', 'm1']
  );

  // 多关键词 AND 匹配 + 标题/用户命中前置
  const multi = filterAndRankSearchItems(items, { query: '液态玻璃 搜索浮层' });
  assert.deepEqual(
    multi.map((i) => i.id),
    ['m2', 'm1']
  );

  // 检索附件名
  assert.deepEqual(
    filterAndRankSearchItems(items, { query: 'glass-preview.png' }).map((i) => i.id),
    ['m3']
  );

  // 仅看标星
  const stars = new Set(['m1']);
  assert.deepEqual(
    filterAndRankSearchItems(items, { starredIds: stars, onlyStarred: true }).map((i) => i.id),
    ['m1']
  );
});

test('splitHighlightParts 与 formatNavigatorSnippet：无 HTML 拼接与边界截断', () => {
  const xss = '<script>alert("x")</script> Liquid Glass search';
  const parts = splitHighlightParts(xss, 'glass <script>');
  assert.equal(parts.map((p) => p.text).join(''), xss);
  assert.ok(parts.some((p) => p.match && p.text.toLowerCase() === 'glass'));
  assert.ok(parts.some((p) => p.match && p.text.toLowerCase() === '<script>'));

  // 空关键词与空文本
  assert.deepEqual(splitHighlightParts('hello', '   '), [{ text: 'hello', match: false }]);
  assert.deepEqual(splitHighlightParts('', 'abc'), []);

  // 超长文本围绕匹配截取
  const longText = `${'甲'.repeat(80)}目标关键词在这里${'乙'.repeat(80)}`;
  const snippet = formatNavigatorSnippet(longText, '目标关键词', 40);
  assert.ok(snippet.includes('目标关键词'));
  assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
  assert.ok(snippet.length <= 44);

  // 无匹配取开头
  const headSnippet = formatNavigatorSnippet(longText, '不存在的词', 30);
  assert.ok(headSnippet.startsWith('甲'));
  assert.ok(headSnippet.endsWith('…'));
});

test('createNavigatorStarStore：按会话隔离持久化与上限淘汰', () => {
  const map = new Map();
  let tick = 1;
  const store = createNavigatorStarStore({
    storageKey: 'testStars',
    readStorage: (k) => (map.has(k) ? map.get(k) : null),
    writeStorage: (k, v) => map.set(k, v),
    maxStarsPerConv: 2,
    maxConversations: 2,
    now: () => ++tick,
  });

  assert.equal(store.toggleStar('conv-a', 'u1'), true);
  assert.equal(store.toggleStar('conv-a', 'u2'), true);
  assert.equal(store.toggleStar('conv-a', 'u3'), true);
  assert.equal(store.isStarred('conv-a', 'u1'), false, '超出单会话上限应淘汰最早标星');
  assert.equal(store.isStarred('conv-a', 'u3'), true);

  assert.equal(store.toggleStar('conv-b', 'x1'), true);
  assert.equal(store.isStarred('conv-a', 'u3'), true);
  assert.equal(store.toggleStar('conv-c', 'y1'), true);

  // 新建实例从持久化存储读取，应保留最近 2 个会话
  const reloaded = createNavigatorStarStore({
    storageKey: 'testStars',
    readStorage: (k) => (map.has(k) ? map.get(k) : null),
    writeStorage: (k, v) => map.set(k, v),
  });
  assert.equal(reloaded.getStars('conv-a').size, 0, '超出总会话上限应淘汰最旧会话');
  assert.equal(reloaded.isStarred('conv-b', 'x1'), true);
  assert.equal(reloaded.isStarred('conv-c', 'y1'), true);
  assert.equal(reloaded.toggleStar('conv-b', 'x1'), false);
  assert.equal(reloaded.isStarred('conv-b', 'x1'), false);
});

test('createDesktopNavigatorController：历史增量缓存、避让批注面板、降级复制与彻底清理', async () => {
  const env = createNavigatorMiniDom();
  let annotOpen = false;
  let annotReturnOk = true;
  const annotCalls = [];

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      isAnnotatorPanelOpen: () => annotOpen,
      addToAnnotator: (payload) => {
        annotCalls.push(payload);
        return annotReturnOk;
      },
      getConversationId: () => 'conv-nav-1',
    });

    try {
      ctrl.start();

      const railHost = env.body.querySelector('[data-ag-nav-rail="1"]');
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      assert.ok(railHost && modalHost, '应挂载时间轴与搜索浮层 host');
      assert.equal(railHost.getAttribute('data-ag-zh-ui'), '1');
      assert.equal(railHost.getAttribute('translate'), 'no');
      assert.equal(modalHost.getAttribute('data-ag-zh-ui'), '1');
      assert.equal(modalHost.getAttribute('translate'), 'no');

      // 1) 避让右侧批注面板
      const railRoot = railHost.shadowRoot.querySelector('.nav-rail');
      assert.equal(railRoot.classList.contains('is-hidden'), false);
      annotOpen = true;
      ctrl.syncLayout();
      assert.equal(railRoot.classList.contains('is-hidden'), true, '批注面板打开时时间轴应隐藏避让');
      annotOpen = false;
      ctrl.syncLayout();
      assert.equal(railRoot.classList.contains('is-hidden'), false, '批注面板关闭后时间轴应恢复');

      // 2) updateProjectHistory 增量 unchanged: true 保留缓存
      ctrl.updateProjectHistory({
        revision: 'rev-1',
        projectLabel: 'AGY Plus',
        totalCount: 1,
        items: [
          {
            id: 'h1',
            role: 'user',
            text: '之前讨论过liquid glass时间轴方案',
            convId: 'old-1',
            convTitle: '设计评审',
            branch: 'main',
            timestampMs: Date.now() - 60_000,
            urls: ['https://example.com/ref'],
            attachments: [],
          },
        ],
      });
      assert.equal(ctrl.getHistoryRevision(), 'rev-1');

      ctrl.updateProjectHistory({
        unchanged: true,
        revision: 'rev-2',
        projectLabel: 'AGY Plus v2',
      });
      assert.equal(ctrl.getHistoryRevision(), 'rev-2');

      ctrl.openSearch('history');
      const metaEl = modalHost.shadowRoot.querySelector('.nav-history-meta');
      assert.ok(metaEl.textContent.includes('AGY Plus v2'));
      assert.ok(metaEl.textContent.includes('1'));
      const historyCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(historyCards.length, 1, 'unchanged: true 必须保留既有历史条目缓存');

      // 3) 就地加批注：成功与返回 false 降级复制
      const annotBtn = historyCards[0].querySelectorAll('.nav-act-btn')[1];
      annotBtn.click();
      const inlineInput = modalHost.shadowRoot.querySelector('.nav-inline-input');
      const inlineSubmit = modalHost.shadowRoot.querySelector('.nav-inline-submit');
      assert.ok(inlineInput && inlineSubmit, '点击加批注应展开就地迷你输入框');
      inlineInput.value = '这个再看一眼';
      annotReturnOk = true;
      inlineSubmit.click();
      assert.equal(annotCalls.length, 1);
      assert.equal(annotCalls[0].comment, '这个再看一眼');
      assert.equal(annotCalls[0].quoteMode, 'anchor');

      // 再次展开并模拟批注功能关闭（返回 false）→ 降级复制剪贴板
      modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn')[1].click();
      const inlineInput2 = modalHost.shadowRoot.querySelector('.nav-inline-input');
      inlineInput2.value = '降级备注';
      annotReturnOk = false;
      modalHost.shadowRoot.querySelector('.nav-inline-submit').click();
      await new Promise((r) => setImmediate(r));
      assert.equal(env.copiedTexts.length, 1);
      assert.ok(env.copiedTexts[0].includes('降级备注'));

      // 4) IME 组合输入保护
      modalHost.shadowRoot.querySelector('.nav-search-input').dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        isComposing: true,
        preventDefault() {},
      });
      assert.equal(
        modalHost.shadowRoot.querySelector('.nav-modal-wrap').classList.contains('is-open'),
        true,
        'IME 组合态下 Escape 不应关闭浮层'
      );

      // 5) 真实后端字段对齐（itemCount / conversationId）与 unchanged: true 保留缓存
      ctrl.updateProjectHistory({
        status: 'ok',
        revision: 'rev-real',
        projectLabel: 'agy-plus',
        itemCount: 1,
        items: [
          {
            id: 'c1:0',
            conversationId: 'conv-old',
            convTitle: '旧对话',
            branch: 'main',
            role: 'user',
            text: '测试后端字段对齐',
            urls: [],
            attachments: [],
            timestampMs: Date.now(),
          },
        ],
      });
      assert.equal(ctrl.getHistoryRevision(), 'rev-real');
      assert.ok(metaEl.textContent.includes('agy-plus'));
      assert.ok(metaEl.textContent.includes('1'));
      const realCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(realCards.length, 1);

      annotReturnOk = true;
      realCards[0].querySelectorAll('.nav-act-btn')[1].click();
      const realInput = modalHost.shadowRoot.querySelector('.nav-inline-input');
      realInput.value = '核对字段对齐';
      modalHost.shadowRoot.querySelector('.nav-inline-submit').click();
      assert.equal(annotCalls[annotCalls.length - 1].blockKey, 'hist:conv-old:c1:0');

      ctrl.updateProjectHistory({
        status: 'ok',
        unchanged: true,
        revision: 'rev-real-2',
        projectLabel: 'agy-plus',
        itemCount: 1,
      });
      assert.equal(ctrl.getHistoryRevision(), 'rev-real-2');
      assert.equal(modalHost.shadowRoot.querySelectorAll('.nav-item').length, 1, '真实字段 unchanged: true 应保留缓存');
      assert.ok(metaEl.textContent.includes('agy-plus'));
      assert.ok(metaEl.textContent.includes('1'));

      // 6) cleanup 彻底移除节点与监听器
      const beforeClean = env.getListenerCounts();
      assert.ok(beforeClean.doc > 0 && beforeClean.win > 0);
      ctrl.cleanup();
      assert.equal(env.body.querySelector('[data-ag-nav-rail="1"]'), null);
      assert.equal(env.body.querySelector('[data-ag-nav-modal="1"]'), null);
      assert.equal(env.head.querySelector('style[data-ag-nav-style="1"]'), null);
      assert.deepEqual(env.getListenerCounts(), { doc: 0, win: 0 });
    } finally {
      ctrl.cleanup();
    }
  });
});


test('构建产物集成：OVERLAY_SOURCE 正常挂载并透传 enabled 与 historyRevision', async () => {
  const { OVERLAY_SOURCE } = await import('../mac/bin/overlay.generated.mjs');
  const env = createNavigatorMiniDom({ convId: 'conv-overlay-1' });
  const timers = createTimerTracker();
  const sandbox = {
    window: env.win,
    document: env.doc,
    location: env.win.location,
    navigator: env.nav,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 },
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    console,
  };
  try {
    vm.runInNewContext(OVERLAY_SOURCE, sandbox);

    const state = env.win.__agentFinderGetState();
    assert.equal(state.enabled, true);
    assert.equal(typeof env.win.__agentFinderSetEnabled, 'function');

    const ctx = env.win.__agentFinderReadPageContext();
    assert.equal(ctx.enabled, true);
    assert.equal(ctx.historyRevision, '');

    const ok = env.win.__agentFinderUpdate(
      {
        conversationId: 'conv-overlay-1',
        projectHistory: {
          status: 'ok',
          revision: 'rev-hud-9',
          projectLabel: 'Demo',
          itemCount: 1,
          items: [{ id: 'h9', conversationId: 'conv-old-9', role: 'user', text: '历史条目测试', convTitle: '旧对话' }],
        },
      },
      ctx.docToken
    );
    assert.equal(ok, true);
    assert.equal(env.win.__agentFinderReadPageContext().historyRevision, 'rev-hud-9');

    env.win.__agentFinderCleanup();
    assert.equal(env.win.__agentFinderSetEnabled, undefined);
  } finally {
    try {
      env.win.__agentFinderCleanup?.();
    } finally {
      timers.clearAll();
    }
  }
});

test('回归 1：切换会话后迟到的旧会话快照被拒收，且不串入新会话历史', async () => {
  const { OVERLAY_SOURCE } = await import('../mac/bin/overlay.generated.mjs');
  const env = createNavigatorMiniDom({ convId: 'chat-A' });
  const timers = createTimerTracker();
  const sandbox = {
    window: env.win,
    document: env.doc,
    location: env.win.location,
    navigator: env.nav,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 },
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    console,
  };
  try {
    vm.runInNewContext(OVERLAY_SOURCE, sandbox);
    const ctxA = env.win.__agentFinderReadPageContext();
    assert.equal(ctxA.conversationId, 'chat-A');

    // 先写入 chat-A 的历史
    env.win.__agentFinderUpdate(
      {
        conversationId: 'chat-A',
        projectHistory: {
          status: 'ok',
          revision: 'rev-A',
          projectLabel: 'ProjectA',
          itemCount: 1,
          items: [{ id: 'a1', conversationId: 'conv-a-old', role: 'user', text: 'A项目历史', convTitle: 'A对话' }],
        },
      },
      ctxA.docToken
    );
    assert.equal(env.win.__agentFinderReadPageContext().historyRevision, 'rev-A');

    // 切换到 chat-B
    const convView = env.doc.querySelector('[data-testid="conversation-view"]');
    convView.setAttribute('data-cascade-id', 'chat-B');
    env.win.location.pathname = '/c/chat-B';

    // 迟到的 chat-A 快照必须被拒收，不得写入 chat-B 的历史
    env.win.__agentFinderUpdate(
      {
        conversationId: 'chat-A',
        projectHistory: {
          status: 'ok',
          revision: 'rev-A-late',
          projectLabel: 'ProjectA',
          itemCount: 1,
          items: [{ id: 'a2', conversationId: 'conv-a-late', role: 'user', text: '迟到的A历史', convTitle: 'A对话' }],
        },
      },
      ctxA.docToken
    );
    assert.notEqual(env.win.__agentFinderReadPageContext().historyRevision, 'rev-A-late');

    // 打开搜索浮层时应清空旧会话残留历史
    const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
    const searchBtn = env.body.querySelector('[data-ag-nav-rail="1"]').shadowRoot.querySelector('.nav-search-btn');
    searchBtn.click();
    assert.equal(env.win.__agentFinderReadPageContext().historyRevision, '');
    const histTab = modalHost.shadowRoot.querySelectorAll('.nav-tab-btn')[1];
    histTab.click();
    assert.equal(modalHost.shadowRoot.querySelectorAll('.nav-item').length, 0);
  } finally {
    try {
      env.win.__agentFinderCleanup?.();
    } finally {
      timers.clearAll();
    }
  }
});


test('回归 3：多窗口共用存储交替标星不互相覆盖', () => {
  const shared = new Map();
  const s1 = createNavigatorStarStore({
    storageKey: 'sharedStars',
    readStorage: (k) => (shared.has(k) ? shared.get(k) : null),
    writeStorage: (k, v) => shared.set(k, v),
  });
  const s2 = createNavigatorStarStore({
    storageKey: 'sharedStars',
    readStorage: (k) => (shared.has(k) ? shared.get(k) : null),
    writeStorage: (k, v) => shared.set(k, v),
  });

  assert.equal(s1.toggleStar('conv-shared', 'u1'), true);
  assert.equal(s2.toggleStar('conv-shared', 'u2'), true);

  assert.equal(s1.isStarred('conv-shared', 'u1'), true);
  assert.equal(s1.isStarred('conv-shared', 'u2'), true);
  assert.equal(s2.isStarred('conv-shared', 'u1'), true);
  assert.equal(s2.isStarred('conv-shared', 'u2'), true);
  assert.deepEqual([...s1.getStars('conv-shared')], ['u1', 'u2']);
});

test('回归 4：剪贴板拒绝且 execCommand 返回 false 时提示失败并保留草稿', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-copy-fail' });
  env.nav.clipboard.writeText = async () => {
    throw new Error('clipboard denied');
  };
  env.doc.execCommand = () => false;

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      addToAnnotator: () => false,
      getConversationId: () => 'conv-copy-fail',
    });
    try {
      ctrl.start();
      ctrl.openSearch('current');
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn')[1].click();
      const inlineInput = modalHost.shadowRoot.querySelector('.nav-inline-input');
      inlineInput.value = '保留我写的草稿';
      inlineInput.dispatchEvent({ type: 'input', target: inlineInput });
      modalHost.shadowRoot.querySelector('.nav-inline-submit').click();
      await new Promise((r) => setImmediate(r));

      const toast = modalHost.shadowRoot.querySelector('.nav-modal-toast');
      assert.equal(toast.textContent, '复制失败，请手动复制');
      const retainedInput = modalHost.shadowRoot.querySelector('.nav-inline-input');
      assert.ok(retainedInput, '复制失败时必须保持迷你输入框打开');
      assert.equal(retainedInput.value, '保留我写的草稿', '复制失败时必须保留用户输入草稿');
    } finally {
      ctrl.cleanup();
    }
  });
});


test('countQueryMatches 与 filterAndRankSearchItems.matchCount：多关键词精准计数与零长度防护', () => {
  assert.equal(countQueryMatches('Alpha beta alpha BETA Alpha', 'alpha beta'), 5);
  assert.equal(countQueryMatches('no matches here', 'zzz'), 0);
  assert.equal(countQueryMatches('hello world', ''), 0);
  assert.equal(countQueryMatches('hello world', '   '), 0);
  assert.equal(countQueryMatches('', 'hello'), 0);
  assert.equal(countQueryMatches('aaaa', 'aa'), 2);

  const items = [
    {
      id: 'c1',
      role: 'assistant',
      convTitle: 'Glass UI',
      text: 'Liquid glass design with glass borders',
      urls: ['https://example.com/glass'],
      attachments: [{ name: 'glass-mock.png', kind: 'image' }],
    },
    {
      id: 'c2',
      role: 'user',
      convTitle: 'Plain',
      text: 'No match',
      urls: [],
      attachments: [],
    },
  ];
  const emptyRes = filterAndRankSearchItems(items, { query: '' });
  assert.ok(emptyRes.every((it) => it.matchCount === 0), '空查询时 matchCount 应为 0');

  const hitRes = filterAndRankSearchItems(items, { query: 'glass' });
  assert.equal(hitRes.length, 1);
  assert.equal(hitRes[0].id, 'c1');
  assert.equal(hitRes[0].matchCount, 5);
});

test('mergeCurrentConversationItems：压缩前历史保留、重复短文本从近到远配对与未落盘消息追加', () => {
  const domEl1 = { tagName: 'DIV', isConnected: true, id: 'dom-el-1' };
  const domEl2 = { tagName: 'DIV', isConnected: true, id: 'dom-el-2' };
  const domEl3 = { tagName: 'DIV', isConnected: true, id: 'dom-el-3' };

  const archiveItems = [
    {
      id: 'arc-0',
      idx: 0,
      role: 'user',
      text: '压缩前的关键需求：保留全部历史',
      urls: ['https://example.com/old'],
      attachments: [{ name: 'old-spec.png', kind: 'image' }],
      beforeCompact: true,
    },
    {
      id: 'arc-1',
      idx: 1,
      role: 'user',
      text: '继续',
      urls: [],
      attachments: [],
      beforeCompact: true,
    },
    {
      id: 'arc-2',
      idx: 2,
      role: 'assistant',
      text: '已完成第一阶段架构设计',
      urls: ['https://example.com/arch'],
      attachments: [{ name: 'arch-from-db.png', kind: 'image' }],
      beforeCompact: false,
    },
    {
      id: 'arc-3',
      idx: 3,
      role: 'user',
      text: '继续',
      urls: [],
      attachments: [],
      beforeCompact: false,
    },
  ];

  const domItems = [
    {
      id: 'dom-arch',
      role: 'assistant',
      text: '已完成第一阶段架构设计',
      urls: ['https://example.com/dom-extra'],
      attachments: [{ name: 'arch-from-dom.png', kind: 'image' }],
      el: domEl1,
    },
    {
      id: 'dom-cont',
      role: 'user',
      text: '继续',
      urls: [],
      attachments: [],
      el: domEl2,
    },
    {
      id: 'dom-new',
      role: 'assistant',
      text: '尚未落盘的最新回复',
      urls: [],
      attachments: [],
      el: domEl3,
    },
  ];

  const merged = mergeCurrentConversationItems(domItems, archiveItems);
  assert.equal(merged.length, 5);

  // 1) 压缩前早期条目完整保留且 inDom: false
  assert.equal(merged[0].id, 'arc-0');
  assert.equal(merged[0].inDom, false);
  assert.equal(merged[0].el, null);
  assert.equal(merged[0].beforeCompact, true);

  // 2) 较早的重复短文本「继续」未误配 DOM 节点
  assert.equal(merged[1].id, 'arc-1');
  assert.equal(merged[1].inDom, false);
  assert.equal(merged[1].beforeCompact, true);

  // 3) 命中的消息优先保留稳定归档 ID，并保留真实 el、合并 urls 与 attachments
  assert.equal(merged[2].id, 'arc-2');
  assert.equal(merged[2].inDom, true);
  assert.equal(merged[2].el, domEl1);
  assert.deepEqual(merged[2].urls, ['https://example.com/dom-extra', 'https://example.com/arch']);
  assert.deepEqual(
    merged[2].attachments.map((a) => a.name),
    ['arch-from-dom.png', 'arch-from-db.png']
  );

  // 4) 较近的重复短文本「继续」准确配对 DOM 节点，并保持稳定归档 ID
  assert.equal(merged[3].id, 'arc-3');
  assert.equal(merged[3].inDom, true);
  assert.equal(merged[3].el, domEl2);

  // 5) 最新尚未落盘 DOM 消息保留在末尾
  assert.equal(merged[4].id, 'dom-new');
  assert.equal(merged[4].inDom, true);
  assert.equal(merged[4].el, domEl3);

  // userIndex 连续编号：arc-0 (#1), arc-1 (#2), dom-cont (#3)
  assert.deepEqual(
    merged.filter((m) => m.role === 'user').map((m) => m.userIndex),
    [1, 2, 3]
  );
});

test('快捷键工具：formatShortcutLabel、normalizeShortcutEvent、matchesShortcutEvent 与跨实例 createShortcutStore', () => {
  assert.equal(formatShortcutLabel(DEFAULT_NAV_SHORTCUT), '⌘⇧K');
  assert.equal(
    formatShortcutLabel({ code: 'KeyF', key: 'f', meta: false, shift: false, alt: true, ctrl: true }),
    '⌃⌥F'
  );

  // 非法事件被拒绝（无修饰键、仅修饰键、IME 组合态）
  assert.equal(normalizeShortcutEvent({ code: 'KeyK', key: 'k' }), null);
  assert.equal(normalizeShortcutEvent({ code: 'MetaLeft', key: 'Meta', metaKey: true }), null);
  assert.equal(
    normalizeShortcutEvent({ code: 'KeyJ', key: 'j', metaKey: true, isComposing: true }),
    null
  );

  const validEvt = { code: 'KeyJ', key: 'j', metaKey: true, shiftKey: false, altKey: true, ctrlKey: false };
  const normalized = normalizeShortcutEvent(validEvt);
  assert.deepEqual(normalized, { code: 'KeyJ', key: 'j', meta: true, shift: false, alt: true, ctrl: false });
  assert.equal(matchesShortcutEvent(validEvt, normalized), true);
  assert.equal(matchesShortcutEvent({ ...validEvt, shiftKey: true }, normalized), false);
  assert.equal(formatShortcutLabel(normalized), '⌘⌥J');

  const shared = new Map();
  const s1 = createShortcutStore({
    storageKey: 'navScTest',
    readStorage: (k) => (shared.has(k) ? shared.get(k) : null),
    writeStorage: (k, v) => shared.set(k, v),
  });
  const s2 = createShortcutStore({
    storageKey: 'navScTest',
    readStorage: (k) => (shared.has(k) ? shared.get(k) : null),
    writeStorage: (k, v) => shared.set(k, v),
  });

  // 默认值
  assert.deepEqual(s1.get(), DEFAULT_NAV_SHORTCUT);
  // s1 修改后 s2 实时读到最新值
  s1.set(normalized);
  assert.deepEqual(s2.get(), normalized);
  // 非法存储内容自动回退默认
  shared.set('navScTest', '{invalid json');
  assert.deepEqual(s2.get(), DEFAULT_NAV_SHORTCUT);
  shared.set('navScTest', JSON.stringify({ code: 'KeyK', key: 'k', meta: false, ctrl: false, alt: false }));
  assert.deepEqual(s2.get(), DEFAULT_NAV_SHORTCUT);
  // reset 恢复默认
  s1.set(normalized);
  assert.deepEqual(s2.reset(), DEFAULT_NAV_SHORTCUT);
  assert.deepEqual(s1.get(), DEFAULT_NAV_SHORTCUT);
});

test('navigator.js：浮岛样式、current 增量缓存与切会话清空、折叠展开高亮、CSS.highlights 与自定义快捷键', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-ux-1' });
  const prevCss = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
  const prevHighlight = Object.getOwnPropertyDescriptor(globalThis, 'Highlight');
  const prevNodeFilter = Object.getOwnPropertyDescriptor(globalThis, 'NodeFilter');

  // Mock CSS Custom Highlight API + TreeWalker + Range
  const highlightMap = new Map();
  class FakeHighlight {
    constructor(...ranges) {
      this.ranges = ranges;
    }
  }
  const fakeTextNode = {
    nodeType: 3,
    nodeValue: '请检查这个 liquid glass 浮岛效果和 glass 折射边',
    parentElement: env.u2,
  };
  env.doc.createTreeWalker = () => {
    let yielded = false;
    return {
      nextNode: () => {
        if (yielded) return null;
        yielded = true;
        return fakeTextNode;
      },
    };
  };
  env.doc.createRange = () => ({
    startContainer: fakeTextNode,
    startOffset: 0,
    endOffset: 0,
    setStart(node, off) {
      this.startContainer = node;
      this.startOffset = off;
    },
    setEnd(node, off) {
      this.endContainer = node;
      this.endOffset = off;
    },
    getBoundingClientRect() {
      return { top: 220, bottom: 240, left: 100, right: 200, width: 100, height: 20 };
    },
  });

  Object.defineProperty(globalThis, 'CSS', {
    value: { highlights: highlightMap },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'Highlight', {
    value: FakeHighlight,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'NodeFilter', {
    value: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    configurable: true,
    writable: true,
  });

  try {
    await withNavigatorGlobals(env, async () => {
      let currentConv = 'conv-ux-1';
      const ctrl = createDesktopNavigatorController({
        detectDarkTheme: () => true,
        getLang: () => 'zh',
        isEnabled: true,
        addToAnnotator: () => true,
        getConversationId: () => currentConv,
      });

      try {
        ctrl.start();

        // 1) 右侧时间轴：原版浓郁阿波罗微仪表 + 默认隐藏 + 滑入右侧 26px 显现
        const railHost = env.body.querySelector('[data-ag-nav-rail="1"]');
        const railRoot = railHost.shadowRoot.querySelector('.nav-rail');
        const railStyleText = railHost.shadowRoot.querySelector('style').textContent;
        assert.ok(railStyleText.includes('right: 10px;'), '时间轴应贴近右侧 right: 10px');
        assert.ok(railStyleText.includes('width: 34px;'), '样式 1 时间轴宽度应为 34px');
        assert.ok(railStyleText.includes('--rail-bg: rgba(215, 210, 196, 0.94)'), '样式 1 时间轴应使用原版浓郁阿波罗底色 CSS 变量');
        assert.ok(railStyleText.includes('--rail-border: #3C3A34'), '样式 1 时间轴应使用原版浓郁阿波罗描边 CSS 变量');
        assert.ok(railStyleText.includes('right: 68px;'), '预览卡片应避让凸起时间轴位于 right: 68px');
        assert.ok(railStyleText.includes('.nav-tick.is-dock-peak'), '时间轴样式应包含 .nav-tick.is-dock-peak');
        assert.ok(railStyleText.includes('#2D6E96'), 'apollo 凸起选中胶囊应包含高对比底色 #2D6E96');
        assert.ok(railStyleText.includes('#D8573A'), 'mint 凸起选中胶囊应包含高对比底色 #D8573A');
        assert.ok(railStyleText.includes('#DD4F22'), 'sky 凸起选中胶囊应包含高对比底色 #DD4F22');
        assert.ok(railRoot.querySelector('.nav-rail-bg-path'), '时间轴应包含内嵌 SVG 轮廓路径 .nav-rail-bg-path');
        assert.equal(railRoot.classList.contains('is-revealed'), false, '时间轴默认应完全隐藏');
        assert.equal(railRoot.classList.contains('needs-fallback-search'), true, '找不到底栏时应启用兜底搜索入口');
        assert.equal(env.doc.documentElement.getAttribute('data-ag-nav-dark'), '1');
        assert.equal(railRoot.getAttribute('data-theme'), 'apollo');
        assert.equal(env.doc.documentElement.getAttribute('data-ag-nav-theme'), 'apollo');

        ctrl.setUiTheme('mint');
        assert.equal(railRoot.getAttribute('data-theme'), 'mint');
        assert.equal(env.doc.documentElement.getAttribute('data-ag-nav-theme'), 'mint');

        ctrl.setUiTheme('glass');
        assert.equal(railRoot.getAttribute('data-theme'), 'glass');
        assert.equal(env.doc.documentElement.getAttribute('data-ag-nav-theme'), 'glass');

        // 旧版 'mix' 平滑归一化至 'apollo'，时间轴与浮层同步为同一外观
        ctrl.setUiTheme('mix');
        assert.equal(railRoot.getAttribute('data-theme'), 'apollo');
        assert.equal(env.doc.documentElement.getAttribute('data-ag-nav-theme'), 'apollo');

        // 鼠标滑入右侧 26px 热区 → 浮现；移出 220ms 后淡出
        env.doc.dispatchEvent({ type: 'mousemove', clientX: 1260, clientY: 300 });
        assert.equal(railRoot.classList.contains('is-revealed'), true, '滑入右侧 26px 热区应显现时间轴');
        env.doc.dispatchEvent({ type: 'mousemove', clientX: 800, clientY: 300 });
        await new Promise((r) => setTimeout(r, 280));
        assert.equal(railRoot.classList.contains('is-revealed'), false, '移出热区约 220ms 后应自动隐藏');

        // 2) current 历史同步与 unchanged: true 保留缓存
        ctrl.updateProjectHistory({
          status: 'ok',
          revision: 'proj-1',
          projectLabel: 'AGY',
          itemCount: 0,
          items: [],
          current: {
            status: 'ok',
            unchanged: false,
            revision: 'cur-1',
            itemCount: 2,
            compactedCount: 1,
            items: [
              {
                id: 'pre-1',
                idx: 0,
                role: 'user',
                text: '这是压缩前的早期长指令，讨论了折角高光和关键词高亮',
                urls: [],
                attachments: [],
                beforeCompact: true,
              },
              {
                id: 'live-u2',
                idx: 1,
                role: 'user',
                text: '第二步把 liquid glass 配色也同步检查一下',
                urls: [],
                attachments: [],
                beforeCompact: false,
              },
            ],
          },
        });
        assert.equal(ctrl.getCurrentHistoryRevision(), 'cur-1');

        ctrl.updateProjectHistory({
          status: 'ok',
          unchanged: true,
          revision: 'proj-1',
          current: {
            status: 'ok',
            unchanged: true,
            revision: 'cur-2',
            itemCount: 2,
            compactedCount: 1,
          },
        });
        assert.equal(ctrl.getCurrentHistoryRevision(), 'cur-2');

        // 3) 打开搜索，验证含压缩前历史徽章、命中次数徽章与折叠条目就地展开高亮
        ctrl.openSearch('current');
        const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
        const compactBadge = modalHost.shadowRoot.querySelector('.nav-compact-badge');
        assert.ok(compactBadge.classList.contains('is-visible'), '存在压缩前内容时应显示徽章');

        const input = modalHost.shadowRoot.querySelector('.nav-search-input');
        input.value = '关键词高亮';
        input.dispatchEvent({ type: 'input', target: input });
        const metaText = modalHost.shadowRoot.querySelector('.nav-history-meta').textContent;
        assert.ok(metaText.includes('共 1 条') && metaText.includes('1 处匹配'));
        const earlyCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
        assert.equal(earlyCards.length, 1);
        assert.ok(earlyCards[0].querySelector('.nav-early-badge'));
        assert.ok(earlyCards[0].querySelector('.nav-match-badge'));

        // 点击「定位」未在 DOM 渲染的压缩前条目 → 在浮层内就地展开完整原文（含高亮）
        earlyCards[0].querySelectorAll('.nav-act-btn')[0].click();
        await new Promise((r) => setImmediate(r));
        assert.equal(
          modalHost.shadowRoot.querySelector('.nav-modal-wrap').classList.contains('is-open'),
          true,
          '折叠条目无法滚出 DOM 时应保持浮层打开并就地展开原文'
        );
        const expView = modalHost.shadowRoot.querySelector('.nav-expanded-view');
        assert.ok(expView, '应渲染 .nav-expanded-view 展开面板');
        assert.ok(expView.querySelector('.nav-hl'), '展开原文内应高亮搜索关键词');

        // 4) 搜索 DOM 中存在的节点并点击定位 → 立刻关闭浮层 + 注册 CSS.highlights + 渲染圆角亮黄浮层
        input.value = 'glass';
        input.dispatchEvent({ type: 'input', target: input });
        const liveCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
        assert.ok(liveCards.length >= 1);
        liveCards[0].querySelectorAll('.nav-act-btn')[0].click();
        assert.equal(
          modalHost.shadowRoot.querySelector('.nav-modal-wrap').classList.contains('is-open'),
          false,
          '命中 DOM 节点时点击定位应立刻关闭搜索浮层'
        );
        await new Promise((r) => setImmediate(r));
        assert.ok(highlightMap.has('ag-nav-keyword'), '跳转 DOM 节点时应注册 ag-nav-keyword 原生高亮');
        assert.equal(highlightMap.get('ag-nav-keyword').ranges.length, 2, '应高亮文本中的两处 glass');
        const hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
        assert.ok(hlLayer, '应渲染 Range.getClientRects 双保险高亮浮层容器');
        assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-rect').length, 2, '双保险浮层应渲染 2 个高亮块');

        // 5) 自定义快捷键录制：Esc 取消不关浮层、组合键保存生效、退格恢复默认
        ctrl.openSearch('current');
        const scBtn = modalHost.shadowRoot.querySelector('.nav-shortcut-btn');
        assert.ok(scBtn.textContent.includes('⌘⇧K'));
        scBtn.click();
        assert.equal(scBtn.classList.contains('is-recording'), true);

        // Esc 仅退出录制态，不关闭浮层
        env.doc.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} });
        assert.equal(scBtn.classList.contains('is-recording'), false);
        assert.equal(modalHost.shadowRoot.querySelector('.nav-modal-wrap').classList.contains('is-open'), true);

        // 录制新快捷键 ⌃⌥F
        scBtn.click();
        env.doc.dispatchEvent({
          type: 'keydown',
          code: 'KeyF',
          key: 'f',
          ctrlKey: true,
          altKey: true,
          metaKey: false,
          shiftKey: false,
          preventDefault() {},
          stopPropagation() {},
        });
        assert.ok(scBtn.textContent.includes('⌃⌥F'));
        assert.ok(railHost.shadowRoot.querySelector('.nav-search-btn').getAttribute('title').includes('⌃⌥F'));

        // 退格恢复默认 ⌘⇧K
        scBtn.click();
        env.doc.dispatchEvent({ type: 'keydown', key: 'Backspace', preventDefault() {}, stopPropagation() {} });
        assert.ok(scBtn.textContent.includes('⌘⇧K'));

        // 6) 切换会话清空 currentHistoryState 与 historyState
        currentConv = 'conv-ux-2';
        ctrl.syncLayout();
        assert.equal(ctrl.getCurrentHistoryRevision(), '');
        assert.equal(ctrl.getHistoryRevision(), '');

        // 7) cleanup 清除 CSS.highlights、高亮浮层与 data-ag-nav-dark
        ctrl.cleanup();
        assert.equal(highlightMap.has('ag-nav-keyword'), false, 'cleanup 必须清除 ag-nav-keyword 高亮');
        assert.equal(env.body.querySelector('[data-ag-nav-hl-layer="1"]'), null, 'cleanup 必须移除高亮浮层容器');
        assert.equal(env.doc.documentElement.getAttribute('data-ag-nav-dark'), null);
      } finally {
        ctrl.cleanup();
      }
    });
  } finally {
    if (prevCss) Object.defineProperty(globalThis, 'CSS', prevCss);
    else delete globalThis.CSS;
    if (prevHighlight) Object.defineProperty(globalThis, 'Highlight', prevHighlight);
    else delete globalThis.Highlight;
    if (prevNodeFilter) Object.defineProperty(globalThis, 'NodeFilter', prevNodeFilter);
    else delete globalThis.NodeFilter;
  }
});

test('navigator.js：无 alt 图片/父级上传缩略图采集与超过 80 条渐进加载', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-media-page' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');

  // 构造带父级上传缩略图（无 alt）与自身无 alt data URI 图片的用户消息回合容器
  const turnWrap = env.doc.createElement('div');
  turnWrap.className = 'user-turn-wrapper';
  const parentThumb = env.doc.createElement('img');
  parentThumb.setAttribute('src', 'https://example.com/uploads/wireframe.png?v=1');
  const userWithImg = env.doc.createElement('div');
  userWithImg.setAttribute('data-testid', 'user-message-content');
  userWithImg.textContent = '看下这两张截图';
  const inlineImg = env.doc.createElement('img');
  inlineImg.setAttribute('src', 'data:image/png;base64,iVBORw0KGgo=');
  userWithImg.appendChild(inlineImg);
  turnWrap.appendChild(parentThumb);
  turnWrap.appendChild(userWithImg);
  convView.appendChild(turnWrap);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-media-page',
    });

    try {
      ctrl.start();

      // 注入 95 条压缩前历史，验证渐进加载超过 80 条且不丢早期词条
      const bigItems = Array.from({ length: 95 }, (_, idx) => ({
        id: `big-${idx}`,
        idx,
        role: idx % 2 === 0 ? 'user' : 'assistant',
        text: `历史记录编号 #${idx}`,
        urls: [],
        attachments: [],
        beforeCompact: idx < 50,
      }));
      ctrl.updateProjectHistory({
        status: 'ok',
        revision: 'proj-big',
        projectLabel: 'BigProj',
        itemCount: 0,
        items: [],
        current: {
          status: 'ok',
          revision: 'cur-big',
          itemCount: bigItems.length,
          compactedCount: 50,
          items: bigItems,
        },
      });

      ctrl.openSearch('current');
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      const initialCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      const moreBtn = modalHost.shadowRoot.querySelector('.nav-load-more');
      assert.equal(initialCards.length, 80, '初始渲染应限制在 80 条保证零卡顿');
      assert.ok(moreBtn, '超过 80 条时应显示加载更多按钮');
      assert.ok(moreBtn.textContent.includes('剩余'), '加载更多按钮应显示剩余条数');

      moreBtn.click();
      const afterLoadCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(afterLoadCards.length, 99, '点击加载更多后应完整显示全部条目（95 归档 + 4 DOM）');
      assert.equal(modalHost.shadowRoot.querySelector('.nav-load-more'), null);

      // 切换到「图片与文件」筛选，应命中无 alt 的父级上传缩略图 wireframe.png 与内联图片 #1
      const chips = modalHost.shadowRoot.querySelectorAll('.nav-chip');
      const mediaChip = chips.find((c) => c.textContent === '图片与文件');
      assert.ok(mediaChip);
      mediaChip.click();
      const mediaCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.ok(mediaCards.length >= 2, 'media 筛选应命中含无 alt 图片的新消息与已有图片消息');
      const allChipTexts = mediaCards
        .flatMap((c) => c.querySelectorAll('.nav-att-chip'))
        .map((c) => c.textContent);
      assert.ok(allChipTexts.includes('wireframe.png'), '应采集到用户消息父级一层内的上传缩略图');
      assert.ok(allChipTexts.includes('图片 #1'), '应为无 alt 的 data URI 图片生成兜底名称 图片 #1');
    } finally {
      ctrl.cleanup();
    }
  });
});

test('构建产物集成：OVERLAY_SOURCE 透传 currentHistoryRevision', async () => {
  const { OVERLAY_SOURCE } = await import('../mac/bin/overlay.generated.mjs');
  const env = createNavigatorMiniDom({ convId: 'conv-cur-overlay' });
  const timers = createTimerTracker();
  const sandbox = {
    window: env.win,
    document: env.doc,
    location: env.win.location,
    navigator: env.nav,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 },
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    console,
  };
  try {
    vm.runInNewContext(OVERLAY_SOURCE, sandbox);
    const ctx = env.win.__agentFinderReadPageContext();
    assert.equal(ctx.currentHistoryRevision, '');

    const ok = env.win.__agentFinderUpdate(
      {
        conversationId: 'conv-cur-overlay',
        projectHistory: {
          status: 'ok',
          revision: 'proj-rev-1',
          projectLabel: 'Demo',
          itemCount: 0,
          items: [],
          current: {
            status: 'ok',
            unchanged: false,
            revision: 'cur-rev-7',
            itemCount: 1,
            compactedCount: 1,
            items: [{ id: 'pre-7', idx: 0, role: 'user', text: '压缩前测试消息', beforeCompact: true }],
          },
        },
      },
      ctx.docToken
    );
    assert.equal(ok, true);
    const updatedCtx = env.win.__agentFinderReadPageContext();
    assert.equal(updatedCtx.historyRevision, 'proj-rev-1');
    assert.equal(updatedCtx.currentHistoryRevision, 'cur-rev-7');
  } finally {
    try {
      env.win.__agentFinderCleanup?.();
    } finally {
      timers.clearAll();
    }
  }
});

test('Codex 审查回归 1：消息被压缩离开 DOM 后，标星仍通过稳定归档 ID 完整保留', () => {
  const domEl = { tagName: 'DIV', isConnected: true };
  const archiveItems = [
    {
      id: 'stable-arc-42',
      idx: 42,
      role: 'user',
      text: '这条重要指令以后可能会被压缩出 DOM',
      urls: [],
      attachments: [],
      beforeCompact: false,
    },
  ];
  const domItems = [
    {
      id: 'temp-dom-hash-42',
      role: 'user',
      text: '这条重要指令以后可能会被压缩出 DOM',
      urls: [],
      attachments: [],
      el: domEl,
    },
  ];

  // 1) 在 DOM 中时进行融合与标星
  const mergedLive = mergeCurrentConversationItems(domItems, archiveItems);
  assert.equal(mergedLive[0].id, 'stable-arc-42', '融合命中时必须优先保留稳定的归档 ID');
  const starMap = new Map();
  const starStore = createNavigatorStarStore({
    storageKey: 'codexStarRegress',
    readStorage: (k) => (starMap.has(k) ? starMap.get(k) : null),
    writeStorage: (k, v) => starMap.set(k, v),
  });
  assert.equal(starStore.toggleStar('conv-star', mergedLive[0].id), true);

  // 2) 消息被压缩离开 DOM，仅剩归档记录
  const compactedArchive = archiveItems.map((it) => ({ ...it, beforeCompact: true }));
  const mergedAfterCompact = mergeCurrentConversationItems([], compactedArchive);
  assert.equal(mergedAfterCompact[0].inDom, false);
  assert.equal(mergedAfterCompact[0].id, 'stable-arc-42');

  const starredOnly = filterAndRankSearchItems(mergedAfterCompact, {
    starredIds: starStore.getStars('conv-star'),
    onlyStarred: true,
  });
  assert.equal(starredOnly.length, 1, '压缩离开 DOM 后 onlyStarred 仍须命中原标星消息');
  assert.equal(starredOnly[0].id, 'stable-arc-42');
});

test('Codex 审查回归 2：切换会话调用 syncLayout 立即清空旧会话 currentMessages/批注态，绝不串写便签', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-switch-A' });
  const annotCalls = [];

  await withNavigatorGlobals(env, async () => {
    let activeConv = 'conv-switch-A';
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      addToAnnotator: (payload) => {
        annotCalls.push({ conv: activeConv, ...payload });
        return true;
      },
      getConversationId: () => activeConv,
    });

    try {
      ctrl.start();
      ctrl.updateProjectHistory({
        status: 'ok',
        revision: 'proj-A',
        projectLabel: 'ProjA',
        itemCount: 0,
        items: [],
        current: {
          status: 'ok',
          revision: 'cur-A',
          itemCount: 1,
          compactedCount: 1,
          items: [
            {
              id: 'archived-only-A-unique',
              idx: 0,
              role: 'user',
              text: 'archived-only-A-unique 这是会话 A 独有的归档原文',
              urls: [],
              attachments: [],
              beforeCompact: true,
            },
          ],
        },
      });

      // 在会话 A 打开搜索并查出仅归档条目，展开就地批注框
      ctrl.openSearch('current');
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      const input = modalHost.shadowRoot.querySelector('.nav-search-input');
      input.value = 'archived-only-A-unique';
      input.dispatchEvent({ type: 'input', target: input });
      const cardsA = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(cardsA.length, 1);
      cardsA[0].querySelectorAll('.nav-act-btn')[1].click();
      assert.ok(modalHost.shadowRoot.querySelector('.nav-inline-input'), '会话 A 应已展开批注输入框');

      // 切换到会话 B 并调用 syncLayout()
      activeConv = 'conv-switch-B';
      ctrl.syncLayout();

      // 搜索结果不再包含会话 A 的归档条目，且批注输入态已被清空
      assert.equal(
        modalHost.shadowRoot.querySelectorAll('.nav-item').length,
        0,
        '切到会话 B 后搜索结果绝不可残留会话 A 的 archived-only-A-unique'
      );
      assert.equal(
        modalHost.shadowRoot.querySelector('.nav-inline-input'),
        null,
        '切到会话 B 后旧会话批注输入框必须被清空'
      );
      assert.equal(annotCalls.length, 0, '绝不得将 A 原文写入 B 的便签');
    } finally {
      ctrl.cleanup();
    }
  });
});

test('修复回归 1：normalizeComparableText 与 mergeCurrentConversationItems 精准配对 Markdown 与 DOM 文本', () => {
  const mdText = '### 标题\n这是**加粗**内容，详见 [官方文档](https://example.com/docs)！';
  const domPlain = '标题 这是加粗内容，详见 官方文档！';
  assert.equal(normalizeComparableText(mdText), normalizeComparableText(domPlain));
  assert.equal(normalizeComparableText('![预览图](https://img/a.png) `code` ~~old~~'), '预览图 code old');

  const domEl1 = { tagName: 'DIV', isConnected: true, id: 'dom-md-1' };
  const domEl2 = { tagName: 'DIV', isConnected: true, id: 'dom-md-2' };
  const archiveItems = [
    {
      id: 'stable-md-1',
      idx: 0,
      role: 'assistant',
      text: mdText,
      urls: ['https://example.com/docs'],
      attachments: [],
      beforeCompact: false,
    },
    {
      id: 'stable-md-2',
      idx: 1,
      role: 'user',
      text: '> 请检查**液体玻璃**配色方案与 `right: 10px` 边距，确保深浅色都自然',
      urls: [],
      attachments: [],
      beforeCompact: false,
    },
  ];
  const domItems = [
    {
      id: 'tmp-dom-1',
      role: 'assistant',
      text: '标题这是加粗内容，详见 官方文档！', // 模拟块级标签间无空格拼接
      urls: [],
      attachments: [],
      el: domEl1,
    },
    {
      id: 'tmp-dom-2',
      role: 'user',
      text: '请检查液体玻璃配色方案与 right: 10px 边距',
      urls: [],
      attachments: [],
      el: domEl2,
    },
  ];

  const merged = mergeCurrentConversationItems(domItems, archiveItems);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, 'stable-md-1', 'Markdown 配对后应保留稳定归档 ID');
  assert.equal(merged[0].inDom, true, 'Markdown AI 回复应成功绑定真实 DOM');
  assert.equal(merged[0].el, domEl1);
  assert.equal(merged[1].id, 'stable-md-2', '较短方 >= 16 字包含匹配应保留稳定归档 ID');
  assert.equal(merged[1].inDom, true, '包含匹配的用户消息应绑定真实 DOM');
  assert.equal(merged[1].el, domEl2);
});

test('修复回归 2：底栏放大镜挂载、跨子节点高亮、双保险浮层与清理', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-footer-hl' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');

  // 构造带左右分组与 HUD 占位的底栏
  const footer = env.doc.createElement('div');
  footer.className = 'agy-composer-footer';
  const leftGroup = env.doc.createElement('div');
  const rightGroup = env.doc.createElement('div');
  const hudHost = env.doc.createElement('div');
  hudHost.setAttribute('data-ag-hud-host', '1');
  const voiceBtn = env.doc.createElement('button');
  rightGroup.appendChild(hudHost);
  rightGroup.appendChild(voiceBtn);
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  convView.appendChild(footer);

  // 构造跨 <strong> / <span> 的 DOM 节点文本
  const strongEl = env.doc.createElement('strong');
  const spanEl = env.doc.createElement('span');
  env.a1.appendChild(strongEl);
  env.a1.appendChild(spanEl);
  const tn1 = { nodeType: 3, nodeValue: '前面文字 ', parentElement: env.a1 };
  const tn2 = { nodeType: 3, nodeValue: '跨节点', parentElement: strongEl };
  const tn3 = { nodeType: 3, nodeValue: '高亮关键词', parentElement: spanEl };
  const tn4 = { nodeType: 3, nodeValue: ' 结尾文字', parentElement: env.a1 };
  env.a1.textContent = '前面文字 跨节点高亮关键词 结尾文字';

  const prevCss = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
  const prevHighlight = Object.getOwnPropertyDescriptor(globalThis, 'Highlight');
  const prevNodeFilter = Object.getOwnPropertyDescriptor(globalThis, 'NodeFilter');
  const highlightMap = new Map();
  class FakeHighlight {
    constructor(...ranges) {
      this.ranges = ranges;
    }
  }
  env.doc.createTreeWalker = (root) => {
    const nodes = root === env.a1 ? [tn1, tn2, tn3, tn4] : [];
    let i = 0;
    return {
      nextNode: () => (i < nodes.length ? nodes[i++] : null),
    };
  };
  env.doc.createRange = () => ({
    startContainer: null,
    startOffset: 0,
    endContainer: null,
    endOffset: 0,
    setStart(node, off) {
      this.startContainer = node;
      this.startOffset = off;
    },
    setEnd(node, off) {
      this.endContainer = node;
      this.endOffset = off;
    },
    getBoundingClientRect() {
      return { left: 120, top: 240, right: 240, bottom: 262, width: 120, height: 22 };
    },
    getClientRects() {
      return [
        { left: 120, top: 240, right: 170, bottom: 262, width: 50, height: 22 },
        { left: 170, top: 240, right: 240, bottom: 262, width: 70, height: 22 },
      ];
    },
  });

  Object.defineProperty(globalThis, 'CSS', { value: { highlights: highlightMap }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'Highlight', { value: FakeHighlight, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'NodeFilter', { value: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 }, configurable: true, writable: true });

  try {
    await withNavigatorGlobals(env, async () => {
      const ctrl = createDesktopNavigatorController({
        detectDarkTheme: () => false,
        getLang: () => 'zh',
        isEnabled: true,
        getConversationId: () => 'conv-footer-hl',
      });
      try {
        ctrl.start();

        // 1) 底栏触发按钮挂载在右侧按钮组且紧邻 HUD 前，右侧时间轴不再显示兜底放大镜
        const triggerBtn = env.body.querySelector('[data-ag-nav-trigger="1"]');
        assert.ok(triggerBtn, '应挂载底栏透明放大镜触发按钮');
        assert.equal(triggerBtn.getAttribute('data-ag-zh-ui'), '1');
        assert.equal(triggerBtn.getAttribute('translate'), 'no');
        assert.ok(triggerBtn.getAttribute('title').includes('⌘⇧K'));
        assert.equal(triggerBtn.parentElement, rightGroup, '触发按钮应挂载在底栏右侧按钮组');
        assert.equal(rightGroup.children[0], triggerBtn, '触发按钮应紧挨 HUD 胶囊之前');

        const railRoot = env.body.querySelector('[data-ag-nav-rail="1"]').shadowRoot.querySelector('.nav-rail');
        assert.equal(railRoot.classList.contains('needs-fallback-search'), false, '有底栏时时间轴不应显示兜底搜索按钮');

        // 2) 合规 ::highlight 规则不包含 border-radius 或 color: inherit
        const globalStyle = env.head.querySelector('style[data-ag-nav-style="1"]').textContent;
        const hlRuleMatch = globalStyle.match(/::highlight\(ag-nav-keyword\)\s*\{([^}]*)\}/);
        assert.ok(hlRuleMatch, '应注入合规 ::highlight(ag-nav-keyword) 规则');
        assert.ok(!hlRuleMatch[1].includes('border-radius'), '::highlight 规则禁止包含 border-radius');
        assert.ok(!hlRuleMatch[1].includes('color: inherit'), '::highlight 规则禁止使用 color: inherit');
        assert.ok(hlRuleMatch[1].includes('#fde047') && hlRuleMatch[1].includes('#111827'));

        // 3) 点击底栏放大镜打开浮层，检索 Markdown 归档条目（对应跨节点 DOM）并点击定位
        ctrl.updateProjectHistory({
          status: 'ok',
          revision: 'proj-hl',
          projectLabel: 'HL',
          itemCount: 0,
          items: [],
          current: {
            status: 'ok',
            revision: 'cur-hl',
            itemCount: 1,
            compactedCount: 0,
            items: [
              {
                id: 'arc-md-cross',
                idx: 0,
                role: 'assistant',
                text: '前面文字 **跨节点**高亮关键词 结尾文字',
                beforeCompact: false,
              },
            ],
          },
        });
        triggerBtn.click();
        const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
        assert.equal(modalHost.shadowRoot.querySelector('.nav-modal-wrap').classList.contains('is-open'), true);

        const input = modalHost.shadowRoot.querySelector('.nav-search-input');
        input.value = '跨节点高亮关键词';
        input.dispatchEvent({ type: 'input', target: input });
        const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
        assert.equal(cards.length, 1);

        cards[0].querySelectorAll('.nav-act-btn')[0].click();
        assert.equal(
          modalHost.shadowRoot.querySelector('.nav-modal-wrap').classList.contains('is-open'),
          false,
          '点击定位应立刻关闭搜索浮层'
        );
        await new Promise((r) => setImmediate(r));

        assert.ok(highlightMap.has('ag-nav-keyword'), '跨节点匹配应注册 CSS.highlights');
        const range = highlightMap.get('ag-nav-keyword').ranges[0];
        assert.equal(range.startContainer, tn2, '高亮起点应精准落在 <strong> 内文本节点');
        assert.equal(range.startOffset, 0);
        assert.equal(range.endContainer, tn3, '高亮终点应精准落在 <span> 内文本节点');
        assert.equal(range.endOffset, 5);

        const hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
        assert.ok(hlLayer, '应渲染 [data-ag-nav-hl-layer="1"] 双保险浮层');
        assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-rect').length, 2, '应按 getClientRects() 渲染 2 个圆角高亮块');

        // 4) cleanup 彻底移除底栏按钮、高亮浮层与监听
        ctrl.cleanup();
        assert.equal(env.body.querySelector('[data-ag-nav-trigger="1"]'), null, 'cleanup 应移除底栏放大镜按钮');
        assert.equal(env.body.querySelector('[data-ag-nav-hl-layer="1"]'), null, 'cleanup 应移除高亮浮层');
        assert.equal(highlightMap.has('ag-nav-keyword'), false, 'cleanup 应清空 CSS.highlights');
        assert.deepEqual(env.getListenerCounts(), { doc: 0, win: 0 });
      } finally {
        ctrl.cleanup();
      }
    });
  } finally {
    if (prevCss) Object.defineProperty(globalThis, 'CSS', prevCss);
    else delete globalThis.CSS;
    if (prevHighlight) Object.defineProperty(globalThis, 'Highlight', prevHighlight);
    else delete globalThis.Highlight;
    if (prevNodeFilter) Object.defineProperty(globalThis, 'NodeFilter', prevNodeFilter);
    else delete globalThis.NodeFilter;
  }
});

test('定位修复 1：早期未进 DOM 条目搜关键词绝不误匹配到仅含同关键词的无关消息', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-no-false-match' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const unrelatedAi = env.doc.createElement('div');
  unrelatedAi.setAttribute('data-testid', 'planner-response-text');
  unrelatedAi.textContent = '无关消息：我只是随口提了一句分页加载';
  convView.appendChild(unrelatedAi);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-no-false-match',
    });

    try {
      ctrl.start();
      ctrl.updateProjectHistory({
        status: 'ok',
        revision: 'proj-fm',
        projectLabel: 'FM',
        itemCount: 0,
        items: [],
        current: {
          status: 'ok',
          revision: 'cur-fm',
          itemCount: 1,
          compactedCount: 1,
          items: [
            {
              id: 'early-target-fm',
              idx: 0,
              role: 'assistant',
              text: '早期压缩前记录：关于时间轴分页加载的架构决策详情说明与验收标准',
              beforeCompact: true,
            },
          ],
        },
      });

      ctrl.openSearch('current');
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      const modalRoot = modalHost.shadowRoot.querySelector('.nav-modal-wrap');
      const input = modalHost.shadowRoot.querySelector('.nav-search-input');
      input.value = '分页加载';
      input.dispatchEvent({ type: 'input', target: input });

      const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(cards.length, 2);
      const earlyCard = cards.find((c) => c.querySelector('.nav-early-badge'));
      assert.ok(earlyCard, '应找到早期未进 DOM 卡片');

      earlyCard.querySelectorAll('.nav-act-btn')[0].click();
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(unrelatedAi.scrolledIntoView, false, '绝不得误滚到仅含同关键词的无关消息');
      assert.equal(unrelatedAi.getAttribute('data-ag-nav-flash'), null, '绝不得误高亮无关消息');
      assert.equal(modalRoot.classList.contains('is-open'), true, '未进 DOM 时应保持弹窗打开并原地展开');
      const expView = modalHost.shadowRoot.querySelector('.nav-expanded-view');
      assert.ok(expView, '应在原弹窗内展开早期条目全文');
      assert.ok(expView.textContent.includes('关于时间轴分页加载的架构决策详情说明与验收标准'));
    } finally {
      ctrl.cleanup();
    }
  });
});

test('定位修复 2：存在 load-older-messages-button 时弹窗保持打开并显示“定位中…”，加载命中后仅关闭一次并高亮', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-load-older' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');

  // 可滚动容器包裹 conversation-view
  const scroller = env.doc.createElement('div');
  scroller.scrollHeight = 2600;
  scroller.clientHeight = 600;
  scroller.scrollTop = 1800;
  const scrollToCalls = [];
  scroller.scrollTo = (opts) => {
    scrollToCalls.push(opts);
    if (opts && Number.isFinite(opts.top)) scroller.scrollTop = opts.top;
  };
  scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 600, width: 1200, height: 600 });
  env.body.appendChild(scroller);
  scroller.appendChild(convView);

  const loadBtn = env.doc.createElement('button');
  loadBtn.setAttribute('data-testid', 'load-older-messages-button');
  loadBtn.setAttribute('aria-label', 'Load older (2 pages left)');
  let clickCount = 0;
  let targetEl = null;

  loadBtn.addEventListener('click', () => {
    clickCount += 1;
    if (clickCount === 1) {
      const olderOther = env.doc.createElement('div');
      olderOther.setAttribute('data-testid', 'user-message-content');
      olderOther.textContent = '更早的第一批无关消息';
      convView.insertBefore(olderOther, convView.firstChild);
      loadBtn.setAttribute('aria-label', 'Load older (1 page left)');
    } else if (clickCount === 2) {
      targetEl = env.doc.createElement('div');
      targetEl.setAttribute('data-testid', 'user-message-content');
      targetEl.textContent = '这是第二页才加载出来的目标指令，包含特殊锚点词';
      convView.insertBefore(targetEl, convView.firstChild);
      loadBtn.remove();
    }
  });
  convView.insertBefore(loadBtn, convView.firstChild);

  const prevCss = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
  const prevHighlight = Object.getOwnPropertyDescriptor(globalThis, 'Highlight');
  const prevNodeFilter = Object.getOwnPropertyDescriptor(globalThis, 'NodeFilter');
  const highlightMap = new Map();
  class FakeHighlight {
    constructor(...ranges) {
      this.ranges = ranges;
    }
  }
  const targetTextNode = {
    nodeType: 3,
    nodeValue: '这是第二页才加载出来的目标指令，包含特殊锚点词',
    isConnected: true,
    get parentElement() {
      return targetEl;
    },
  };
  env.doc.createTreeWalker = (root) => {
    const nodes = root && root === targetEl ? [targetTextNode] : [];
    let i = 0;
    return { nextNode: () => (i < nodes.length ? nodes[i++] : null) };
  };
  env.doc.createRange = () => ({
    startContainer: null,
    startOffset: 0,
    endContainer: null,
    endOffset: 0,
    setStart(node, off) {
      this.startContainer = node;
      this.startOffset = off;
    },
    setEnd(node, off) {
      this.endContainer = node;
      this.endOffset = off;
    },
    getBoundingClientRect() {
      return { left: 120, top: 250, right: 260, bottom: 274, width: 140, height: 24 };
    },
    getClientRects() {
      return [{ left: 120, top: 250, right: 260, bottom: 274, width: 140, height: 24 }];
    },
  });
  Object.defineProperty(globalThis, 'CSS', { value: { highlights: highlightMap }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'Highlight', { value: FakeHighlight, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'NodeFilter', { value: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 }, configurable: true, writable: true });

  try {
    await withNavigatorGlobals(env, async () => {
      const ctrl = createDesktopNavigatorController({
        detectDarkTheme: () => false,
        getLang: () => 'zh',
        isEnabled: true,
        getConversationId: () => 'conv-load-older',
      });

      try {
        ctrl.start();
        ctrl.updateProjectHistory({
          status: 'ok',
          revision: 'proj-lo',
          projectLabel: 'LO',
          itemCount: 0,
          items: [],
          current: {
            status: 'ok',
            revision: 'cur-lo',
            itemCount: 1,
            compactedCount: 1,
            items: [
              {
                id: 'paged-target-1',
                idx: 0,
                role: 'user',
                text: '这是第二页才加载出来的目标指令，包含特殊锚点词',
                beforeCompact: true,
              },
            ],
          },
        });

        ctrl.openSearch('current');
        const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
        const modalRoot = modalHost.shadowRoot.querySelector('.nav-modal-wrap');
        let closeTransitions = 0;
        const origRemove = modalRoot.classList.remove.bind(modalRoot.classList);
        modalRoot.classList.remove = (...cls) => {
          if (cls.includes('is-open') && modalRoot.classList.contains('is-open')) {
            closeTransitions += 1;
          }
          return origRemove(...cls);
        };

        const input = modalHost.shadowRoot.querySelector('.nav-search-input');
        input.value = '特殊锚点词';
        input.dispatchEvent({ type: 'input', target: input });
        const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
        assert.equal(cards.length, 1);

        // 点击「定位」
        cards[0].querySelectorAll('.nav-act-btn')[0].click();

        // 定位进行中：弹窗保持打开，按钮文案为「定位中…」且禁用
        assert.equal(modalRoot.classList.contains('is-open'), true, '加载分页期间弹窗必须保持打开不闪动');
        const locatingBtn = modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn')[0];
        assert.equal(locatingBtn.textContent, '定位中…');
        assert.equal(locatingBtn.disabled, true);

        // 触发 DOM mutation 刷新，验证 locating 期间不会跳过保护重绘搞乱按钮
        ctrl.onDomMutations([{ type: 'childList', target: convView }]);

        // 等待两轮分页加载完成（每轮约 60ms）
        await new Promise((r) => setTimeout(r, 320));

        assert.equal(clickCount, 2, '应连续点击分页按钮 2 次直至目标进入 DOM');
        assert.equal(closeTransitions, 1, '命中后应仅关闭一次弹窗');
        assert.equal(modalRoot.classList.contains('is-open'), false);
        assert.ok(targetEl, '目标元素应已被加载进 DOM');
        assert.equal(targetEl.getAttribute('data-ag-nav-flash'), '1');
        assert.ok(scrollToCalls.some((c) => c?.behavior === 'instant'), '加载后跳转应使用 instant 立即落位');
        assert.ok(highlightMap.has('ag-nav-keyword'), '命中后应注册 CSS.highlights');
        const hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
        assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-rect').length, 1);
      } finally {
        ctrl.cleanup();
      }
    });
  } finally {
    if (prevCss) Object.defineProperty(globalThis, 'CSS', prevCss);
    else delete globalThis.CSS;
    if (prevHighlight) Object.defineProperty(globalThis, 'Highlight', prevHighlight);
    else delete globalThis.Highlight;
    if (prevNodeFilter) Object.defineProperty(globalThis, 'NodeFilter', prevNodeFilter);
    else delete globalThis.NodeFilter;
  }
});

test('定位修复 3：找不到目标且无分页按钮或分页耗尽时，弹窗不关闭重开且恢复 scroller.scrollTop', async () => {
  // 3a: 无分页按钮，向上滚动后找不到目标
  {
    const env = createNavigatorMiniDom({ convId: 'conv-miss-nobtn' });
    const convView = env.doc.querySelector('[data-testid="conversation-view"]');
    const scroller = env.doc.createElement('div');
    scroller.scrollHeight = 2000;
    scroller.clientHeight = 600;
    scroller.scrollTop = 1200;
    env.body.appendChild(scroller);
    scroller.appendChild(convView);

    await withNavigatorGlobals(env, async () => {
      const ctrl = createDesktopNavigatorController({
        detectDarkTheme: () => false,
        getLang: () => 'zh',
        isEnabled: true,
        getConversationId: () => 'conv-miss-nobtn',
      });
      try {
        ctrl.start();
        ctrl.updateProjectHistory({
          status: 'ok',
          revision: 'proj-mn',
          projectLabel: 'MN',
          itemCount: 0,
          items: [],
          current: {
            status: 'ok',
            revision: 'cur-mn',
            itemCount: 1,
            compactedCount: 1,
            items: [{ id: 'missing-1', idx: 0, role: 'user', text: '完全找不到的早期归档消息正文', beforeCompact: true }],
          },
        });
        ctrl.openSearch('current');
        const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
        const modalRoot = modalHost.shadowRoot.querySelector('.nav-modal-wrap');
        let closeCount = 0;
        let openCount = 0;
        const origRemove = modalRoot.classList.remove.bind(modalRoot.classList);
        const origAdd = modalRoot.classList.add.bind(modalRoot.classList);
        modalRoot.classList.remove = (...cls) => {
          if (cls.includes('is-open')) closeCount += 1;
          return origRemove(...cls);
        };
        modalRoot.classList.add = (...cls) => {
          if (cls.includes('is-open')) openCount += 1;
          return origAdd(...cls);
        };

        const input = modalHost.shadowRoot.querySelector('.nav-search-input');
        input.value = '完全找不到';
        input.dispatchEvent({ type: 'input', target: input });
        modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn')[0].click();

        await new Promise((r) => setTimeout(r, 300));
        assert.equal(closeCount, 0, '无分页按钮找不到时弹窗绝不得关闭');
        assert.equal(openCount, 0, '弹窗原本打开时不得重复触发打开');
        assert.equal(modalRoot.classList.contains('is-open'), true);
        assert.equal(scroller.scrollTop, 1200, '找不到目标时应恢复 scroller.scrollTop');
        assert.ok(modalHost.shadowRoot.querySelector('.nav-expanded-view'), '应在原弹窗展开全文');
        const toast = modalHost.shadowRoot.querySelector('.nav-modal-toast');
        assert.ok(toast.textContent.includes('已为你展开全文'));
      } finally {
        ctrl.cleanup();
      }
    });
  }

  // 3b: 有分页按钮但点击后无变化（耗尽/失灵），自动退出并恢复滚动位置与展开全文
  {
    const env = createNavigatorMiniDom({ convId: 'conv-miss-exhaust' });
    const convView = env.doc.querySelector('[data-testid="conversation-view"]');
    const scroller = env.doc.createElement('div');
    scroller.scrollHeight = 1800;
    scroller.clientHeight = 600;
    scroller.scrollTop = 900;
    env.body.appendChild(scroller);
    scroller.appendChild(convView);

    const loadBtn = env.doc.createElement('button');
    loadBtn.setAttribute('data-testid', 'load-older-messages-button');
    let btnClicks = 0;
    loadBtn.addEventListener('click', () => {
      btnClicks += 1;
      scroller.scrollTop = 0; // 模拟分页加载引起滚动位置变化
    });
    convView.insertBefore(loadBtn, convView.firstChild);

    await withNavigatorGlobals(env, async () => {
      const ctrl = createDesktopNavigatorController({
        detectDarkTheme: () => false,
        getLang: () => 'zh',
        isEnabled: true,
        getConversationId: () => 'conv-miss-exhaust',
      });
      try {
        ctrl.start();
        ctrl.updateProjectHistory({
          status: 'ok',
          revision: 'proj-me',
          projectLabel: 'ME',
          itemCount: 0,
          items: [],
          current: {
            status: 'ok',
            revision: 'cur-me',
            itemCount: 1,
            compactedCount: 1,
            items: [{ id: 'missing-2', idx: 0, role: 'assistant', text: '分页耗尽也找不到的归档条目内容', beforeCompact: true }],
          },
        });
        ctrl.openSearch('current');
        const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
        const modalRoot = modalHost.shadowRoot.querySelector('.nav-modal-wrap');
        let closeCount = 0;
        const origRemove = modalRoot.classList.remove.bind(modalRoot.classList);
        modalRoot.classList.remove = (...cls) => {
          if (cls.includes('is-open')) closeCount += 1;
          return origRemove(...cls);
        };

        const input = modalHost.shadowRoot.querySelector('.nav-search-input');
        input.value = '分页耗尽';
        input.dispatchEvent({ type: 'input', target: input });
        modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn')[0].click();

        await new Promise((r) => setTimeout(r, 700));
        assert.equal(btnClicks, 2, '连续 2 次点击无 DOM 变化应提前退出避免死循环');
        assert.equal(closeCount, 0, '分页耗尽找不到时弹窗绝不得关闭');
        assert.equal(scroller.scrollTop, 900, '分页耗尽后应恢复 scroller.scrollTop');
        assert.ok(modalHost.shadowRoot.querySelector('.nav-expanded-view'), '应在原弹窗展开全文');
      } finally {
        ctrl.cleanup();
      }
    });
  }
});

test('定位修复 4：长用户折叠消息命中范围在折叠区外时自动 click 展开，并渲染双保险高亮与溢出裁剪', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-expand-user' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');

  const longUser = env.doc.createElement('div');
  longUser.setAttribute('data-testid', 'user-message-content');
  longUser.className = 'overflow-hidden cursor-pointer';
  longUser.textContent = '长消息开头内容折叠中直到末尾才出现折叠深处关键词';
  longUser.scrollHeight = 420;
  longUser.clientHeight = 120;
  let expandedClicks = 0;
  let bubbleBottom = 320;
  longUser.getBoundingClientRect = () => ({
    left: 100,
    top: 200,
    right: 600,
    bottom: bubbleBottom,
    width: 500,
    height: bubbleBottom - 200,
  });
  longUser.addEventListener('click', () => {
    expandedClicks += 1;
    longUser.classList.remove('overflow-hidden');
    longUser.clientHeight = 420;
    bubbleBottom = 620;
  });
  convView.appendChild(longUser);

  const prevCss = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
  const prevHighlight = Object.getOwnPropertyDescriptor(globalThis, 'Highlight');
  const prevNodeFilter = Object.getOwnPropertyDescriptor(globalThis, 'NodeFilter');
  const highlightMap = new Map();
  class FakeHighlight {
    constructor(...ranges) {
      this.ranges = ranges;
    }
  }
  const tn = {
    nodeType: 3,
    nodeValue: '长消息开头内容折叠中直到末尾才出现折叠深处关键词',
    isConnected: true,
    parentElement: longUser,
  };
  env.doc.createTreeWalker = (root) => {
    const nodes = root === longUser ? [tn] : [];
    let i = 0;
    return { nextNode: () => (i < nodes.length ? nodes[i++] : null) };
  };
  env.doc.createRange = () => ({
    startContainer: null,
    startOffset: 0,
    endContainer: null,
    endOffset: 0,
    setStart(node, off) {
      this.startContainer = node;
      this.startOffset = off;
    },
    setEnd(node, off) {
      this.endContainer = node;
      this.endOffset = off;
    },
    getBoundingClientRect() {
      return { left: 120, top: 365, right: 260, bottom: 390, width: 140, height: 25 };
    },
    getClientRects() {
      return [{ left: 120, top: 365, right: 260, bottom: 390, width: 140, height: 25 }];
    },
  });
  Object.defineProperty(globalThis, 'CSS', { value: { highlights: highlightMap }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'Highlight', { value: FakeHighlight, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'NodeFilter', { value: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 }, configurable: true, writable: true });

  try {
    await withNavigatorGlobals(env, async () => {
      const ctrl = createDesktopNavigatorController({
        detectDarkTheme: () => false,
        getLang: () => 'zh',
        isEnabled: true,
        getConversationId: () => 'conv-expand-user',
      });
      try {
        ctrl.start();

        // 验证增强后的高亮样式已注入
        const globalStyle = env.head.querySelector('style[data-ag-nav-style="1"]').textContent;
        assert.ok(globalStyle.includes('#fde047'), '亮色 ::highlight 应为 #fde047');
        assert.ok(globalStyle.includes('rgba(250, 204, 21, 0.46)'), '.ag-nav-hl-rect 应使用增强亮黄底色');
        assert.ok(globalStyle.includes('rgba(234, 88, 12, 0.82)'), '.ag-nav-hl-rect 应使用高对比描边');

        ctrl.openSearch('current');
        const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
        const input = modalHost.shadowRoot.querySelector('.nav-search-input');
        input.value = '折叠深处关键词';
        input.dispatchEvent({ type: 'input', target: input });
        const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
        assert.equal(cards.length, 1);

        cards[0].querySelectorAll('.nav-act-btn')[0].click();
        await new Promise((r) => setImmediate(r));

        assert.equal(expandedClicks, 1, '命中范围超出折叠气泡底部时应自动 click 展开');
        assert.ok(highlightMap.has('ag-nav-keyword'), '展开后应注册 CSS.highlights');
        const hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
        assert.ok(hlLayer, '应渲染 .ag-nav-hl-rect 浮层容器');
        assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-rect').length, 1);
      } finally {
        ctrl.cleanup();
      }
    });
  } finally {
    if (prevCss) Object.defineProperty(globalThis, 'CSS', prevCss);
    else delete globalThis.CSS;
    if (prevHighlight) Object.defineProperty(globalThis, 'Highlight', prevHighlight);
    else delete globalThis.Highlight;
    if (prevNodeFilter) Object.defineProperty(globalThis, 'NodeFilter', prevNodeFilter);
    else delete globalThis.NodeFilter;
  }
});

test('定位体检 1：无搜索词定位（我的提问/AI回复/标星/时间轴刻度）居中滚动、渲染卡片高亮、淡出并清空', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-card-hl' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const scroller = env.doc.createElement('div');
  scroller.scrollHeight = 2400;
  scroller.clientHeight = 600;
  scroller.scrollTop = 100;
  const scrollToCalls = [];
  scroller.scrollTo = (opts) => {
    scrollToCalls.push(opts);
    if (opts && Number.isFinite(opts.top)) scroller.scrollTop = opts.top;
  };
  scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 600, width: 1200, height: 600 });
  env.body.appendChild(scroller);
  scroller.appendChild(convView);

  const rectAtOffset = (baseTop, height) => () => {
    const top = baseTop - scroller.scrollTop;
    return { left: 80, top, right: 680, bottom: top + height, width: 600, height };
  };
  env.u1.getBoundingClientRect = rectAtOffset(860, 60);
  env.a1.getBoundingClientRect = rectAtOffset(980, 80);
  env.u2.getBoundingClientRect = rectAtOffset(1120, 60);

  await withNavigatorGlobals(env, async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let fakeId = 1;
    const scheduled = new Map();
    globalThis.setTimeout = (fn, delay = 0) => {
      const id = fakeId++;
      scheduled.set(id, { fn, delay: Number(delay) });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      scheduled.delete(id);
    };

    const runByDelay = (targetDelay) => {
      const hits = [...scheduled.entries()].filter(([, entry]) => entry.delay === targetDelay);
      for (const [id, entry] of hits) {
        scheduled.delete(id);
        entry.fn();
      }
      return hits.length;
    };

    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-card-hl',
    });
    try {
      ctrl.start();
      const globalStyle = env.head.querySelector('style[data-ag-nav-style="1"]').textContent;
      assert.ok(globalStyle.includes('.ag-nav-hl-card-rect'), '应注入 .ag-nav-hl-card-rect 样式');
      assert.ok(globalStyle.includes('.is-fading'), '应注入高亮淡出样式');
      assert.ok(globalStyle.includes('transition: opacity 0.45s ease'), '高亮层应配置 0.45s 淡出过渡');

      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      const findTabBtn = (label) =>
        modalHost.shadowRoot.querySelectorAll('.nav-chip').find((b) => b.textContent.includes(label));
      const findStarOnlyBtn = () =>
        modalHost.shadowRoot.querySelectorAll('.nav-chip').find((b) => b.classList.contains('is-star'));

      // 先通过时间轴刻度右键给第一条标星供后续「仅看标星」路径验证
      const railHost = env.body.querySelector('[data-ag-nav-rail="1"]');
      const initialTicks = railHost.shadowRoot.querySelectorAll('.nav-tick');
      assert.equal(initialTicks.length, 2);
      initialTicks[0].dispatchEvent({ type: 'contextmenu', preventDefault() {}, stopPropagation() {} });

      // 1) 「我的提问」无词定位
      ctrl.openSearch('current');
      findTabBtn('我的提问').click();
      scrollToCalls.length = 0;
      const userCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(userCards.length, 2);
      userCards[0].querySelectorAll('.nav-act-btn')[0].click();
      await Promise.resolve();

      let hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
      assert.ok(scrollToCalls.length >= 1, '我的提问无词定位应触发居中滚动');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1, '应渲染消息块高亮');
      assert.equal(hlLayer.classList.contains('is-fading'), false);
      assert.equal(runByDelay(2550), 1, '到期前 450ms 应安排淡出定时器');
      assert.equal(hlLayer.classList.contains('is-fading'), true, '淡出阶段应添加 .is-fading');
      assert.equal(runByDelay(3000), 1, '3000ms 到期应安排清空定时器');
      assert.equal(hlLayer.classList.contains('is-fading'), false, '清空后应移除 .is-fading');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 0, '到期后应清空高亮');

      // 2) 「AI 回复」无词定位
      ctrl.openSearch('current');
      findTabBtn('全部').click();
      scrollToCalls.length = 0;
      const aiCard = modalHost.shadowRoot
        .querySelectorAll('.nav-item')
        .find((c) => c.textContent.includes('我已经整理好了发布方案'));
      assert.ok(aiCard, '应包含 AI 回复条目');
      aiCard.querySelectorAll('.nav-act-btn')[0].click();
      await Promise.resolve();
      hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
      assert.ok(scrollToCalls.length >= 1, 'AI 回复无词定位应居中滚动');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1);

      // 3) 「仅看标星」无词定位
      ctrl.openSearch('current');
      findStarOnlyBtn().click();
      scrollToCalls.length = 0;
      const starredCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(starredCards.length, 1);
      starredCards[0].querySelectorAll('.nav-act-btn')[0].click();
      await Promise.resolve();
      hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
      assert.ok(scrollToCalls.length >= 1, '标星无词定位应居中滚动');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1);

      // 4) 时间轴刻度点击定位
      const ticks = railHost.shadowRoot.querySelectorAll('.nav-tick');
      assert.equal(ticks.length, 2);
      scrollToCalls.length = 0;
      ticks[1].click();
      hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
      assert.ok(scrollToCalls.length >= 1, '点击时间轴刻度应居中滚动');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1, '点击时间轴刻度应渲染消息块高亮');
    } finally {
      ctrl.cleanup();
      scheduled.clear();
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});

test('定位体检 2：「链接 URL」筛选与搜索词仅匹配 <a href> 时高亮 <a> 与消息块', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-url-hl' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const linkMsg = env.doc.createElement('div');
  linkMsg.setAttribute('data-testid', 'planner-response-text');
  linkMsg.textContent = '请查看官方文档入口';
  const anchor = env.doc.createElement('a');
  anchor.setAttribute('href', 'https://secret-docs.example.org/deep-guide');
  anchor.textContent = '文档入口';
  anchor.getBoundingClientRect = () => ({ left: 160, top: 340, right: 320, bottom: 364, width: 160, height: 24 });
  linkMsg.getBoundingClientRect = () => ({ left: 100, top: 310, right: 640, bottom: 380, width: 540, height: 70 });
  linkMsg.appendChild(anchor);
  convView.appendChild(linkMsg);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-url-hl',
    });
    try {
      ctrl.start();
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      const findFilterBtn = (label) =>
        modalHost.shadowRoot.querySelectorAll('.nav-chip').find((b) => b.textContent.includes(label));

      // A) 「链接 URL」筛选无词定位
      ctrl.openSearch('current');
      findFilterBtn('链接 URL').click();
      const urlCard = modalHost.shadowRoot
        .querySelectorAll('.nav-item')
        .find((c) => c.textContent.includes('secret-docs.example.org'));
      assert.ok(urlCard, '链接筛选应命中含 <a href> 的消息');
      urlCard.querySelectorAll('.nav-act-btn')[0].click();
      await Promise.resolve();

      let hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1, '应高亮整条消息块');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-rect').length, 1, '应框出 <a> 目标元素');

      // B) 搜索词仅命中 href（纯文本不包含 secret-docs）
      ctrl.openSearch('current');
      findFilterBtn('全部').click();
      const input = modalHost.shadowRoot.querySelector('.nav-search-input');
      input.value = 'secret-docs';
      input.dispatchEvent({ type: 'input', target: input });
      const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(cards.length, 1);
      cards[0].querySelectorAll('.nav-act-btn')[0].click();
      await Promise.resolve();

      hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1, '仅 href 命中时应高亮消息块');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-rect').length, 1, '仅 href 命中时应精准框出 <a>');
    } finally {
      ctrl.cleanup();
    }
  });
});

test('定位体检 3：跳过装饰小图标，纯图片无文字消息配对、跳转定位并高亮图片与消息块', async () => {
  // 3a) mergeCurrentConversationItems 纯附件配对：先名称交集（忽略大小写和空白），再同角色顺序配对
  const mergedPure = mergeCurrentConversationItems(
    [
      { id: 'dom-p1', role: 'user', text: '', attachments: [{ name: 'Mockup Final.PNG', kind: 'image' }] },
      { id: 'dom-p2', role: 'user', text: '', attachments: [{ name: 'diagram.webp', kind: 'image' }] },
    ],
    [
      { id: 'arc-p1', idx: 0, role: 'user', text: '', attachments: [{ name: 'mockupfinal.png', kind: 'image' }], beforeCompact: true },
      { id: 'arc-p2', idx: 1, role: 'user', text: '', attachments: [{ name: 'other.png', kind: 'image' }], beforeCompact: true },
    ]
  );
  assert.equal(mergedPure.length, 2, '纯附件消息不应重复追加');
  assert.equal(mergedPure[0].id, 'arc-p1');
  assert.equal(mergedPure[0].inDom, true);
  assert.equal(mergedPure[0].userIndex, 1);
  assert.equal(mergedPure[1].id, 'arc-p2');
  assert.equal(mergedPure[1].inDom, true);
  assert.equal(mergedPure[1].userIndex, 2);

  // 3b) 跳过 /symbols-icons/ 小图标与无 alt <= 20 小图标，仅定位纯图片消息并高亮
  const env = createNavigatorMiniDom({ convId: 'conv-pure-img' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');

  const iconOnlyMsg = env.doc.createElement('div');
  iconOnlyMsg.setAttribute('data-testid', 'user-message-content');
  iconOnlyMsg.textContent = '仅含图标的引用消息';
  const symIcon = env.doc.createElement('img');
  symIcon.setAttribute('src', '/assets/symbols-icons/document.svg');
  iconOnlyMsg.appendChild(symIcon);
  const tinyIcon = env.doc.createElement('img');
  tinyIcon.setAttribute('src', 'https://example.com/badge.png');
  tinyIcon.setAttribute('width', '16');
  tinyIcon.setAttribute('height', '16');
  iconOnlyMsg.appendChild(tinyIcon);
  convView.appendChild(iconOnlyMsg);

  const pureImgMsg = env.doc.createElement('div');
  pureImgMsg.setAttribute('data-testid', 'user-message-content');
  const realImg = env.doc.createElement('img');
  realImg.setAttribute('alt', 'wireframe-v2.png');
  realImg.setAttribute('src', 'blob:https://127.0.0.1/img-1');
  realImg.getBoundingClientRect = () => ({ left: 120, top: 320, right: 420, bottom: 520, width: 300, height: 200 });
  pureImgMsg.getBoundingClientRect = () => ({ left: 100, top: 300, right: 460, bottom: 540, width: 360, height: 240 });
  pureImgMsg.appendChild(realImg);
  convView.appendChild(pureImgMsg);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-pure-img',
    });
    try {
      ctrl.start();
      ctrl.updateProjectHistory({
        status: 'ok',
        revision: 'proj-img',
        projectLabel: 'IMG',
        itemCount: 0,
        items: [],
        current: {
          status: 'ok',
          revision: 'cur-img',
          itemCount: 1,
          compactedCount: 0,
          items: [
            {
              id: 'arc-pure-img-1',
              idx: 10,
              role: 'user',
              text: '',
              attachments: [{ name: 'WIREFRAME-V2.PNG', kind: 'image' }],
            },
          ],
        },
      });

      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      ctrl.openSearch('current');
      const mediaBtn = modalHost.shadowRoot
        .querySelectorAll('.nav-chip')
        .find((b) => b.textContent.includes('图片与文件'));
      mediaBtn.click();

      const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(cards.some((c) => c.textContent.includes('仅含图标的引用消息')), false, '应跳过装饰性小图标');
      const imgCard = cards.find((c) => c.textContent.includes('wireframe-v2.png'));
      assert.ok(imgCard, '纯图片消息应出现在「图片与文件」中');

      imgCard.querySelectorAll('.nav-act-btn')[0].click();
      await Promise.resolve();

      const hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1, '纯图片消息应高亮消息块');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-rect').length, 1, '纯图片消息应框出真实 <img>');
    } finally {
      ctrl.cleanup();
    }
  });
});

test('定位体检 4：load-older-messages-button 短暂 disabled 后恢复可用时继续加载并定位', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-transient-disabled' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const scroller = env.doc.createElement('div');
  scroller.scrollHeight = 2600;
  scroller.clientHeight = 600;
  scroller.scrollTop = 1600;
  scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 600, width: 1200, height: 600 });
  env.body.appendChild(scroller);
  scroller.appendChild(convView);

  const loadBtn = env.doc.createElement('button');
  loadBtn.setAttribute('data-testid', 'load-older-messages-button');
  loadBtn.setAttribute('aria-label', 'Load older (2)');
  let clicks = 0;
  let targetEl = null;
  let reenableTimer = null;

  loadBtn.addEventListener('click', () => {
    clicks += 1;
    if (clicks === 1) {
      loadBtn.disabled = true;
      loadBtn.setAttribute('aria-label', 'Loading…');
      // 模拟短暂禁用 110ms 后恢复可用（发生在下一轮循环等待期间）
      reenableTimer = setTimeout(() => {
        reenableTimer = null;
        loadBtn.disabled = false;
        loadBtn.setAttribute('aria-label', 'Load older (1)');
      }, 110);
    } else if (clicks === 2) {
      targetEl = env.doc.createElement('div');
      targetEl.setAttribute('data-testid', 'user-message-content');
      targetEl.textContent = '禁用恢复后加载出的历史目标消息';
      targetEl.getBoundingClientRect = () => ({ left: 100, top: 260, right: 600, bottom: 320, width: 500, height: 60 });
      convView.insertBefore(targetEl, convView.firstChild);
      loadBtn.remove();
    }
  });
  convView.insertBefore(loadBtn, convView.firstChild);

  try {
    await withNavigatorGlobals(env, async () => {
      const ctrl = createDesktopNavigatorController({
        detectDarkTheme: () => false,
        getLang: () => 'zh',
        isEnabled: true,
        getConversationId: () => 'conv-transient-disabled',
      });
      try {
        ctrl.start();
        ctrl.updateProjectHistory({
          status: 'ok',
          revision: 'proj-td',
          projectLabel: 'TD',
          itemCount: 0,
          items: [],
          current: {
            status: 'ok',
            revision: 'cur-td',
            itemCount: 1,
            compactedCount: 1,
            items: [{ id: 'td-target-1', idx: 0, role: 'user', text: '禁用恢复后加载出的历史目标消息', beforeCompact: true }],
          },
        });
        ctrl.openSearch('current');
        const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
        const input = modalHost.shadowRoot.querySelector('.nav-search-input');
        input.value = '禁用恢复后';
        input.dispatchEvent({ type: 'input', target: input });
        modalHost.shadowRoot.querySelectorAll('.nav-item')[0].querySelectorAll('.nav-act-btn')[0].click();

        await new Promise((r) => setTimeout(r, 500));

        assert.equal(clicks, 2, '按钮短暂 disabled 恢复后应继续点击第 2 次');
        assert.ok(targetEl, '应成功加载出目标消息');
        assert.equal(targetEl.getAttribute('data-ag-nav-flash'), '1');
        const hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
        assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1, '无 createRange 时也应渲染卡片高亮');
      } finally {
        ctrl.cleanup();
      }
    });
  } finally {
    if (reenableTimer) clearTimeout(reenableTimer);
  }
});

test('审查修复 1：纯图片附件名无重叠时绝不误跳另一张纯图片', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-pure-no-overlap' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');

  const otherImgMsg = env.doc.createElement('div');
  otherImgMsg.setAttribute('data-testid', 'user-message-content');
  const otherImg = env.doc.createElement('img');
  otherImg.setAttribute('alt', 'unrelated-photo.png');
  otherImg.setAttribute('src', 'blob:https://127.0.0.1/img-other');
  otherImg.getBoundingClientRect = () => ({ left: 100, top: 200, right: 320, bottom: 380, width: 220, height: 180 });
  otherImgMsg.getBoundingClientRect = () => ({ left: 90, top: 190, right: 330, bottom: 390, width: 240, height: 200 });
  otherImgMsg.appendChild(otherImg);
  convView.appendChild(otherImgMsg);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-pure-no-overlap',
    });
    try {
      ctrl.start();
      ctrl.updateProjectHistory({
        status: 'ok',
        revision: 'proj-no-ov',
        projectLabel: 'NO',
        itemCount: 0,
        items: [],
        current: {
          status: 'ok',
          revision: 'cur-no-ov',
          itemCount: 1,
          compactedCount: 1,
          items: [
            {
              id: 'arc-missing-img',
              idx: 0,
              role: 'user',
              text: '',
              beforeCompact: true,
              attachments: [{ name: 'missing-diagram.png', kind: 'image' }],
            },
            {
              id: 'arc-latest-img',
              idx: 1,
              role: 'user',
              text: '',
              attachments: [{ name: 'latest-other.png', kind: 'image' }],
            },
          ],
        },
      });

      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      ctrl.openSearch('current');
      const input = modalHost.shadowRoot.querySelector('.nav-search-input');
      input.value = 'missing-diagram';
      input.dispatchEvent({ type: 'input', target: input });
      const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(cards.length, 1);
      cards[0].querySelectorAll('.nav-act-btn')[0].click();
      await Promise.resolve();

      assert.equal(otherImgMsg.getAttribute('data-ag-nav-flash'), null, '无重叠时不得误跳并高亮无关图片');
      assert.equal(modalHost.shadowRoot.querySelector('.nav-modal-wrap')?.classList?.contains('is-open'), true);
    } finally {
      ctrl.cleanup();
    }
  });
});

test('审查修复 2：从右侧时间轴兜底打开弹窗时清空陈旧搜索词与筛选条件', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-rail-clear-filter' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const liveMsg = env.doc.createElement('div');
  liveMsg.setAttribute('data-testid', 'user-message-content');
  liveMsg.textContent = '当前屏幕可见消息';
  convView.appendChild(liveMsg);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-rail-clear-filter',
    });
    try {
      ctrl.start();
      ctrl.updateProjectHistory({
        status: 'ok',
        revision: 'proj-rf',
        projectLabel: 'RF',
        itemCount: 0,
        items: [],
        current: {
          status: 'ok',
          revision: 'cur-rf',
          itemCount: 1,
          compactedCount: 1,
          items: [
            {
              id: 'arc-collapsed-1',
              idx: 0,
              role: 'user',
              text: '早期被折叠的提问A',
              beforeCompact: true,
            },
          ],
        },
      });

      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      ctrl.openSearch('current');
      const input = modalHost.shadowRoot.querySelector('.nav-search-input');
      input.value = '绝不存在的陈旧词';
      input.dispatchEvent({ type: 'input', target: input });
      const urlChip = modalHost.shadowRoot.querySelectorAll('.nav-chip').find((b) => b.textContent.includes('网址'));
      urlChip?.click();
      const starChip = modalHost.shadowRoot.querySelectorAll('.nav-chip').find((b) => b.classList.contains('is-star'));
      starChip?.click();
      ctrl.closeSearch();

      const railHost = env.body.querySelector('[data-ag-nav-rail="1"]');
      const ticks = railHost.shadowRoot.querySelectorAll('.nav-tick');
      assert.ok(ticks.length >= 1, '时间轴应包含折叠消息节点');
      ticks[0].click();
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(input.value, '', '兜底打开时应清空陈旧搜索词');
      const allChip = modalHost.shadowRoot.querySelectorAll('.nav-chip').find((b) => b.textContent.includes('全部'));
      assert.equal(allChip?.classList?.contains('is-active'), true, '筛选条件应重置为全部');
      assert.equal(
        modalHost.shadowRoot.querySelectorAll('.nav-chip').find((b) => b.classList.contains('is-star'))?.classList?.contains('is-active'),
        false,
        '仅看星标筛选应被清空'
      );
      const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(
        cards.some((c) => c.textContent.includes('早期被折叠的提问A')),
        true,
        '结果列表应展示当前被点击的折叠消息'
      );
    } finally {
      ctrl.cleanup();
    }
  });
});

test('审查修复 3：行内加批注输入时流式 onDomMutations 不重建输入框', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-keep-annot-input' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const msg = env.doc.createElement('div');
  msg.setAttribute('data-testid', 'user-message-content');
  msg.textContent = '需要补充批注的用户消息';
  convView.appendChild(msg);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      addToAnnotator: () => true,
      getConversationId: () => 'conv-keep-annot-input',
    });
    try {
      ctrl.start();
      ctrl.openSearch('current');
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      const annotBtn = modalHost.shadowRoot
        .querySelectorAll('.nav-item')[0]
        .querySelectorAll('.nav-act-btn')
        .find((b) => b.textContent.includes('批注'));
      annotBtn.click();

      const inputBefore = modalHost.shadowRoot.querySelector('.nav-inline-input');
      assert.ok(inputBefore, '应渲染行内批注输入框');
      inputBefore.value = '正在输入的半截草稿';
      inputBefore.dispatchEvent({ type: 'input', target: inputBefore });

      // 模拟 AI 流式输出触发 140ms 防抖刷新
      const aiMsg = env.doc.createElement('div');
      aiMsg.setAttribute('data-testid', 'assistant-message-content');
      aiMsg.textContent = '流式新增内容……';
      convView.appendChild(aiMsg);
      ctrl.onDomMutations([{ type: 'childList', target: convView }]);
      await new Promise((r) => setTimeout(r, 220));

      const inputAfter = modalHost.shadowRoot.querySelector('.nav-inline-input');
      assert.equal(inputAfter, inputBefore, '刷新期间不得销毁重建行内批注输入框');
      assert.equal(inputAfter.value, '正在输入的半截草稿');
    } finally {
      ctrl.cleanup();
    }
  });
});

test('审查修复 4：时间轴重绘取消挂起的长按定时器并隐藏已移除项预览，切会话后不串写标星', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-lp-1' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const msg = env.doc.createElement('div');
  msg.setAttribute('data-testid', 'user-message-content');
  msg.textContent = '即将被重绘替换的消息';
  convView.appendChild(msg);
  let activeConvId = 'conv-lp-1';

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => activeConvId,
    });
    try {
      ctrl.start();
      const railHost = env.body.querySelector('[data-ag-nav-rail="1"]');
      const previewEl = railHost.shadowRoot.querySelector('.nav-preview');
      const initTicks = railHost.shadowRoot.querySelectorAll('.nav-tick');
      const tick1 = initTicks[initTicks.length - 1];
      tick1.dispatchEvent({ type: 'mouseenter' });
      assert.equal(previewEl.classList.contains('is-visible'), true, '悬停后预览卡片应可见');

      // 触发长按后、定时器到期前，移除消息并触发时间轴重绘
      tick1.dispatchEvent({ type: 'pointerdown', button: 0 });
      msg.remove();
      ctrl.onDomMutations([{ type: 'childList', target: convView }]);
      await new Promise((r) => setTimeout(r, 650));

      assert.equal(previewEl.classList.contains('is-visible'), false, '悬停节点消失后应隐藏预览');
      assert.equal(tick1.classList.contains('is-starred'), false, '重绘取消长按后不得误标星');

      // 再次添加消息并验证切会话后长按回调不串写
      const msg2 = env.doc.createElement('div');
      msg2.setAttribute('data-testid', 'user-message-content');
      msg2.textContent = '切会话前的消息';
      convView.appendChild(msg2);
      ctrl.onDomMutations([{ type: 'childList', target: convView }]);
      await new Promise((r) => setTimeout(r, 200));

      const ticksAfter = railHost.shadowRoot.querySelectorAll('.nav-tick');
      const tick2 = ticksAfter[ticksAfter.length - 1];
      tick2.dispatchEvent({ type: 'pointerdown', button: 0 });
      activeConvId = 'conv-lp-2';
      await new Promise((r) => setTimeout(r, 520));
      assert.equal(tick2.classList.contains('is-starred'), false, '切会话后旧长按定时器不得写入标星');
      activeConvId = 'conv-lp-1';
      ctrl.openSearch('current');
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      modalHost.shadowRoot.querySelectorAll('.nav-chip').find((b) => b.classList.contains('is-star'))?.click();
      assert.equal(modalHost.shadowRoot.querySelectorAll('.nav-item').length, 0, '旧会话不得被误标星');
    } finally {
      ctrl.cleanup();
    }
  });
});

test('底栏触发键钩子、防误触与时间轴 macOS Dock 鱼眼波形动效', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-dock-wave' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const u3 = env.doc.createElement('div');
  u3.setAttribute('data-testid', 'user-message-content');
  u3.textContent = '第三条提问用于测试 Dock 波形';
  convView.appendChild(u3);

  const footer = env.doc.createElement('div');
  footer.className = 'agy-composer-footer';
  footer.getBoundingClientRect = () => ({ left: 100, top: 700, right: 700, bottom: 740, width: 600, height: 40 });
  const leftGroup = env.doc.createElement('div');
  const rightGroup = env.doc.createElement('div');
  const sendBtn = env.doc.createElement('button');
  rightGroup.appendChild(sendBtn);
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  env.body.appendChild(footer);

  let triggerChanges = 0;
  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-dock-wave',
      onTriggerChange: () => {
        triggerChanges += 1;
      },
    });
    try {
      ctrl.start();
      const triggerEl = ctrl.getTriggerElement();
      assert.ok(triggerEl, '有底栏时 getTriggerElement() 应返回触发键元素');
      assert.ok(triggerChanges >= 1, '挂载触发键后应通知 onTriggerChange');

      // 防误触：拖拽冷却期内点击不得打开搜索弹窗
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      const modalWrap = modalHost.shadowRoot.querySelector('.nav-modal-wrap');
      triggerEl.__agSuppressClickUntil = Date.now() + 5000;
      triggerEl.click();
      assert.equal(modalWrap.classList.contains('is-open'), false, '拖拽冷却期内点击触发键不得打开弹窗');

      triggerEl.__agSuppressClickUntil = 0;
      triggerEl.click();
      assert.equal(modalWrap.classList.contains('is-open'), true, '冷却期外点击触发键应正常打开弹窗');
      ctrl.closeSearch();

      // 禁用后 getTriggerElement 应返回 null
      ctrl.setEnabled(false);
      assert.equal(ctrl.getTriggerElement(), null);
      ctrl.setEnabled(true);
      assert.equal(ctrl.getTriggerElement(), triggerEl);

      // 时间轴 Dock 鱼眼波形：mousemove / scroll 触发峰值与负向偏移，mouseleave 还原
      const railHost = env.body.querySelector('[data-ag-nav-rail="1"]');
      const railRoot = railHost.shadowRoot.querySelector('.nav-rail');
      const railTicksEl = railHost.shadowRoot.querySelector('.nav-ticks');
      const bgPath = railHost.shadowRoot.querySelector('.nav-rail-bg-path');
      const previewEl = railHost.shadowRoot.querySelector('.nav-preview');
      const ticks = railHost.shadowRoot.querySelectorAll('.nav-tick');
      assert.equal(ticks.length, 3);
      assert.ok(bgPath, '应存在 .nav-rail-bg-path');
      assert.equal(bgPath.getAttribute('d').includes('C '), false, '未悬停时 SVG 轮廓应为直线圆角矩形');

      railTicksEl.getBoundingClientRect = () => ({ left: 1200, top: 200, right: 1250, bottom: 300, width: 50, height: 100 });
      railTicksEl.scrollTop = 0;
      ticks.forEach((t, idx) => {
        t.offsetTop = idx * 17;
        t.offsetHeight = 12;
      });

      railRoot.dispatchEvent({ type: 'mouseenter' });
      // 鼠标位于第 2 个刻度中心 (200 + 17 + 6 = 223)
      railRoot.dispatchEvent({ type: 'mousemove', clientY: 223 });
      assert.equal(railRoot.classList.contains('is-dock-active'), true);
      assert.equal(ticks[1].classList.contains('is-dock-peak'), true, '中间刻度应成为 Dock 峰值');
      assert.ok(ticks[1].style.transform.includes('scale('), '峰值刻度应应用 scale 放大');
      assert.match(ticks[1].style.transform, /translate3d\(-\d/, '峰值刻度应向左侧负向凸起');
      assert.ok(bgPath.getAttribute('d').includes('C '), '悬停激活后 SVG 轮廓应包含三次贝塞尔凸起曲线');
      assert.equal(previewEl.classList.contains('is-visible'), true, '悬停激活后应稳定显示预览卡片');
      assert.ok(previewEl.textContent.includes('右键标星'), '未标星预览卡片头部应展示右键标星轻提示');

      // 反抖动守卫 1：微移 < 1.5px 死区不得改写刻度 transform
      const prevTransform0 = ticks[0].style.transform;
      const prevTransform1 = ticks[1].style.transform;
      railRoot.dispatchEvent({ type: 'mousemove', clientY: 223.8 });
      assert.equal(ticks[0].style.transform, prevTransform0, '微移 0.8px 不得改写邻近刻度 transform');
      assert.equal(ticks[1].style.transform, prevTransform1, '微移 0.8px 不得改写峰值刻度 transform');

      // 反抖动守卫 2：数据未变时触发 onDomMutations + renderRail，不得销毁重建刻度 DOM 且保持峰值
      ctrl.onDomMutations([{ type: 'childList', target: convView }]);
      await new Promise((r) => setTimeout(r, 180));
      const ticksAfterMut = railHost.shadowRoot.querySelectorAll('.nav-tick');
      assert.equal(ticksAfterMut.length, ticks.length);
      for (let i = 0; i < ticks.length; i += 1) {
        assert.equal(ticksAfterMut[i], ticks[i], `第 ${i} 个刻度 DOM 节点应保持同一引用不被重建`);
      }
      assert.equal(ticks[1].classList.contains('is-dock-peak'), true, 'DOM 无变化刷新后应保持原峰值刻度');

      // 回归验证：单条 .nav-tick 触发 mouseleave 不得清除轨道波浪或预览
      ticks[1].dispatchEvent({ type: 'mouseleave' });
      assert.equal(railRoot.classList.contains('is-dock-active'), true, '单条刻度 mouseleave 不得清除 Dock 激活态');
      assert.equal(ticks[1].classList.contains('is-dock-peak'), true, '单条刻度 mouseleave 不得清除峰值刻度');
      assert.equal(previewEl.classList.contains('is-visible'), true, '单条刻度 mouseleave 不得闪退隐藏预览');
      assert.ok(bgPath.getAttribute('d').includes('C '), '单条刻度 mouseleave 不得清除 SVG 凸起曲线');

      // 滚动后无需移动鼠标即可随 scrollTop 重算峰值
      railTicksEl.scrollTop = 17;
      railTicksEl.dispatchEvent({ type: 'scroll' });
      assert.equal(ticks[2].classList.contains('is-dock-peak'), true, 'scroll 后峰值应平滑切换至第 3 个刻度');
      assert.equal(ticks[1].classList.contains('is-dock-peak'), false);

      // mouseleave 后还原
      railRoot.dispatchEvent({ type: 'mouseleave' });
      assert.equal(railRoot.classList.contains('is-dock-active'), false);
      assert.equal(ticks[2].classList.contains('is-dock-peak'), false);
      assert.equal(ticks[2].style.transform, '');
      assert.equal(previewEl.classList.contains('is-visible'), false, '离开时间轴后应隐藏预览卡片');
      assert.equal(bgPath.getAttribute('d').includes('C '), false, '离开时间轴后 SVG 轮廓应恢复直线');

      // 搜索弹窗一键标星与空状态引导
      ctrl.openSearch('current');
      const starBtnBefore = modalHost.shadowRoot.querySelector('.nav-item [data-nav-star="1"]');
      assert.ok(starBtnBefore, '搜索结果卡片应包含 [data-nav-star="1"] 一键标星按钮');
      assert.equal(starBtnBefore.classList.contains('is-starred'), false);
      starBtnBefore.click();
      const starBtnAfter = modalHost.shadowRoot.querySelector('.nav-item [data-nav-star="1"]');
      assert.equal(starBtnAfter.classList.contains('is-starred'), true, '点击标星按钮后应高亮为 is-starred');
      assert.equal(
        railHost.shadowRoot.querySelectorAll('.nav-tick')[0].classList.contains('is-starred'),
        true,
        '弹窗标星后应同步高亮右侧时间轴对应刻度'
      );

      const starFilterChip = modalHost.shadowRoot.querySelectorAll('.nav-chip').find((b) => b.classList.contains('is-star'));
      assert.ok(starFilterChip, '应存在「★ 仅看标星」筛选按钮');
      starFilterChip.click();
      assert.equal(modalHost.shadowRoot.querySelectorAll('.nav-item').length, 1, '开启仅看标星后应显示已标星条目');

      modalHost.shadowRoot.querySelector('.nav-item [data-nav-star="1"]').click();
      assert.equal(modalHost.shadowRoot.querySelectorAll('.nav-item').length, 0, '取消标星后仅看标星列表应为空');
      const emptyEl = modalHost.shadowRoot.querySelector('.nav-empty');
      assert.ok(emptyEl && emptyEl.textContent.includes('☆'), '仅看标星空状态应展示包含 ☆ 的操作引导');
      ctrl.closeSearch();
    } finally {
      ctrl.cleanup();
    }
  });
});

test('搜索弹窗悬停不触发 scrollIntoView、滚动冷却期防误触、键盘导航正常滚动且无变更刷新保留卡片 DOM', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-modal-smooth' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-modal-smooth',
    });
    try {
      ctrl.start();
      ctrl.openSearch('current');

      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      const modalInput = modalHost.shadowRoot.querySelector('.nav-search-input');
      const resultsEl = modalHost.shadowRoot.querySelector('.nav-results');
      const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(cards.length, 3);
      assert.equal(cards[0].classList.contains('is-selected'), true);

      const scrollCalls = new Map();
      cards.forEach((card, idx) => {
        card.scrollIntoView = (opts) => {
          card.scrolledIntoView = true;
          if (!scrollCalls.has(idx)) scrollCalls.set(idx, []);
          scrollCalls.get(idx).push(opts);
        };
      });

      // 1. mouseenter 切换 is-selected，但绝不调用 scrollIntoView
      cards[1].dispatchEvent({ type: 'mouseenter', clientX: 200, clientY: 260 });
      assert.equal(cards[0].classList.contains('is-selected'), false);
      assert.equal(cards[1].classList.contains('is-selected'), true);
      assert.equal(scrollCalls.get(1)?.length || 0, 0, 'mouseenter 切换选中卡片不得调用 scrollIntoView');

      // 微小指针抖动（< 1.5px）也不得抢改选中项
      cards[2].dispatchEvent({ type: 'mouseenter', clientX: 200.5, clientY: 260.5 });
      assert.equal(cards[1].classList.contains('is-selected'), true, '位移 < 1.5px 时不应切换选中项');
      assert.equal(cards[2].classList.contains('is-selected'), false);

      // 2. 键盘 ArrowDown 切换卡片时，正常调用新选中卡片的 scrollIntoView({ block: 'nearest' })
      modalInput.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() {} });
      assert.equal(cards[2].classList.contains('is-selected'), true);
      assert.equal(cards[1].classList.contains('is-selected'), false);
      assert.deepEqual(scrollCalls.get(2), [{ block: 'nearest' }], 'ArrowDown 应调用 scrollIntoView({ block: nearest })');

      // 3. resultsEl 触发 scroll 后 140ms 内，卡片 mouseenter 不会抢改选中项
      resultsEl.scrollTop = 120;
      resultsEl.dispatchEvent({ type: 'scroll' });
      cards[0].dispatchEvent({ type: 'mouseenter', clientX: 240, clientY: 180 });
      assert.equal(cards[2].classList.contains('is-selected'), true, '滚动冷却期内 mouseenter 不得抢改选中项');
      assert.equal(cards[0].classList.contains('is-selected'), false);
      assert.equal(scrollCalls.get(0)?.length || 0, 0);

      // 冷却期结束后（> 140ms）再悬停应可正常切换且仍不调用 scrollIntoView
      await new Promise((r) => setTimeout(r, 170));
      cards[0].dispatchEvent({ type: 'mouseenter', clientX: 240, clientY: 180 });
      assert.equal(cards[0].classList.contains('is-selected'), true, '滚动冷却期过后悬停应正常切换选中项');
      assert.equal(scrollCalls.get(0)?.length || 0, 0, '冷却期后 mouseenter 依然不得调用 scrollIntoView');

      // 4. 弹窗打开期间后台触发无关 onDomMutations（数据未变），已渲染卡片 DOM 节点保持同一引用
      ctrl.onDomMutations([{ type: 'childList', target: convView }]);
      await new Promise((r) => setTimeout(r, 180));
      const cardsAfterMut = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(cardsAfterMut.length, cards.length);
      for (let i = 0; i < cards.length; i += 1) {
        assert.equal(cardsAfterMut[i], cards[i], `第 ${i} 张卡片 DOM 节点应保持同一引用不被重建`);
      }
      assert.equal(resultsEl.scrollTop, 120, '无变更刷新后应保留 scrollTop');

      ctrl.closeSearch();
    } finally {
      ctrl.cleanup();
    }
  });
});

test('回归：批注折叠用户消息精准配对 DOM（无早期标记）、时间轴点击直接定位且关键词定位跳过隐藏节点', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-annot-locate' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const scroller = env.doc.createElement('div');
  scroller.scrollHeight = 2800;
  scroller.clientHeight = 600;
  scroller.scrollTop = 100;
  const scrollToCalls = [];
  scroller.scrollTo = (opts) => {
    scrollToCalls.push(opts);
    if (opts && Number.isFinite(opts.top)) scroller.scrollTop = opts.top;
  };
  scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 600, width: 1200, height: 600 });
  env.body.appendChild(scroller);
  scroller.appendChild(convView);

  const annotText = '这是批注发送的第37条消息，包含批注关键词需要精准定位';
  const annotContainer = env.doc.createElement('div');
  annotContainer.setAttribute('data-testid', 'user-message-content');
  Object.defineProperty(annotContainer, 'innerText', {
    get: () => '',
    configurable: true,
  });

  const rawHidden = env.doc.createElement('div');
  rawHidden.setAttribute('data-quotable', 'true');
  rawHidden.setAttribute('data-ag-annot-raw-hidden', '1');
  rawHidden.textContent = annotText;

  const bubbleView = env.doc.createElement('div');
  bubbleView.setAttribute('data-ag-annot-bubble-view', '1');
  bubbleView.setAttribute('data-ag-zh-ui', '1');

  annotContainer.appendChild(rawHidden);
  annotContainer.appendChild(bubbleView);
  convView.appendChild(annotContainer);

  const rectAtOffset = (baseTop, height) => () => {
    const top = baseTop - scroller.scrollTop;
    return { left: 80, top, right: 680, bottom: top + height, width: 600, height };
  };
  env.u1.getBoundingClientRect = rectAtOffset(720, 60);
  env.a1.getBoundingClientRect = rectAtOffset(840, 80);
  env.u2.getBoundingClientRect = rectAtOffset(980, 60);
  annotContainer.getBoundingClientRect = rectAtOffset(1450, 90);

  const hiddenTextNode = {
    nodeType: 3,
    nodeValue: annotText,
    isConnected: true,
    parentElement: rawHidden,
  };
  const rangeTargets = [];
  const prevCss = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
  const prevHighlight = Object.getOwnPropertyDescriptor(globalThis, 'Highlight');
  const prevNodeFilter = Object.getOwnPropertyDescriptor(globalThis, 'NodeFilter');
  const highlightMap = new Map();
  class FakeHighlight {
    constructor(...ranges) {
      this.ranges = ranges;
    }
  }
  env.doc.createTreeWalker = (root) => {
    const nodes = root === annotContainer ? [hiddenTextNode] : [];
    let idx = 0;
    return { nextNode: () => (idx < nodes.length ? nodes[idx++] : null) };
  };
  env.doc.createRange = () => ({
    setStart(node) {
      rangeTargets.push(node);
    },
    setEnd() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    getClientRects: () => [],
  });
  Object.defineProperty(globalThis, 'CSS', { value: { highlights: highlightMap }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'Highlight', { value: FakeHighlight, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'NodeFilter', { value: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 }, configurable: true, writable: true });

  try {
    await withNavigatorGlobals(env, async () => {
      const ctrl = createDesktopNavigatorController({
        detectDarkTheme: () => false,
        getLang: () => 'zh',
        isEnabled: true,
        getConversationId: () => 'conv-annot-locate',
      });
      try {
        ctrl.start();
        ctrl.updateProjectHistory({
          status: 'ok',
          unchanged: false,
          revision: 'proj-annot-1',
          items: [],
          current: {
            status: 'ok',
            unchanged: false,
            revision: 'cur-annot-1',
            itemCount: 4,
            compactedCount: 0,
            items: [
              { id: 'db-u1', idx: 0, role: 'user', text: env.u1.textContent, urls: [], attachments: [], beforeCompact: false },
              { id: 'db-a1', idx: 1, role: 'assistant', text: env.a1.textContent, urls: [], attachments: [], beforeCompact: false },
              { id: 'db-u2', idx: 2, role: 'user', text: env.u2.textContent, urls: [], attachments: [], beforeCompact: false },
              { id: 'db-u3', idx: 3, role: 'user', text: annotText, urls: [], attachments: [], beforeCompact: false },
            ],
          },
        });

        const railHost = env.body.querySelector('[data-ag-nav-rail="1"]');
        const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
        const modalWrap = modalHost.shadowRoot.querySelector('.nav-modal-wrap');
        const ticks = railHost.shadowRoot.querySelectorAll('.nav-tick');
        assert.equal(ticks.length, 3, '应准确合并 3 条用户提问，不重复分裂');
        const annotTick = ticks[2];
        assert.equal(annotTick.classList.contains('is-archived'), false, '批注用户消息应匹配 inDom=true，不得标为早期/归档');

        // 打开搜索确认该条无「早期」徽章
        ctrl.openSearch('current');
        const input = modalHost.shadowRoot.querySelector('.nav-search-input');
        input.value = '批注关键词';
        input.dispatchEvent({ type: 'input', target: input });
        const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
        assert.equal(cards.length, 1);
        assert.equal(cards[0].querySelector('.nav-early-badge'), null, '匹配 DOM 的批注消息不得显示早期徽章');
        ctrl.closeSearch();

        // 1) 点击时间轴刻度直接居中定位并高亮，不误弹搜索弹窗
        scrollToCalls.length = 0;
        annotTick.click();
        assert.equal(modalWrap.classList.contains('is-open'), false, '点击时间轴刻度不得误弹搜索弹窗');
        assert.ok(scrollToCalls.length >= 1, '点击批注刻度应滚动聊天容器居中定位');
        assert.equal(annotContainer.getAttribute('data-ag-nav-flash'), '1', '应闪烁高亮批注消息容器');
        const hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
        assert.ok(hlLayer && hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length === 1, '应渲染可见气泡整块高亮层');

        // 2) 按关键词定位：跳过 [data-ag-annot-raw-hidden="1"] 隐藏节点，走可见气泡居中滚动 + 卡片高亮
        scrollToCalls.length = 0;
        rangeTargets.length = 0;
        scroller.scrollTop = 100;
        ctrl.openSearch('current');
        input.value = '批注关键词';
        input.dispatchEvent({ type: 'input', target: input });
        const hitCards = modalHost.shadowRoot.querySelectorAll('.nav-item');
        assert.equal(hitCards.length, 1);
        hitCards[0].querySelectorAll('.nav-act-btn')[0].click();
        await new Promise((r) => setImmediate(r));

        assert.equal(rangeTargets.length, 0, 'extractKeywordRanges 必须跳过 [data-ag-annot-raw-hidden="1"] 隐藏文本节点');
        assert.equal(modalWrap.classList.contains('is-open'), false, '命中 DOM 后应关闭搜索浮层');
        assert.ok(scrollToCalls.length >= 1, '关键词定位应跳过隐藏节点并滚动可见气泡容器');
        assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1, '关键词定位应渲染可见气泡整块卡片高亮');
        assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-rect').length, 0, '不应基于隐藏节点创建零尺寸文本高亮');
      } finally {
        ctrl.cleanup();
      }
    });
  } finally {
    if (prevCss) Object.defineProperty(globalThis, 'CSS', prevCss);
    else delete globalThis.CSS;
    if (prevHighlight) Object.defineProperty(globalThis, 'Highlight', prevHighlight);
    else delete globalThis.Highlight;
    if (prevNodeFilter) Object.defineProperty(globalThis, 'NodeFilter', prevNodeFilter);
    else delete globalThis.NodeFilter;
  }
});

test('回归：右侧时间轴底部「回到底部」按钮挂载、防误触及点击滚到底部并激活末条刻度', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-bottom-btn' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const scroller = env.doc.createElement('div');
  scroller.scrollHeight = 3200;
  scroller.clientHeight = 600;
  scroller.scrollTop = 120;
  const scrollToCalls = [];
  scroller.scrollTo = (opts) => {
    scrollToCalls.push(opts);
    if (opts && Number.isFinite(opts.top)) scroller.scrollTop = opts.top;
  };
  scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 600, width: 1200, height: 600 });
  env.body.appendChild(scroller);
  scroller.appendChild(convView);

  const u3 = env.doc.createElement('div');
  u3.setAttribute('data-testid', 'user-message-content');
  u3.textContent = '最后一条提问消息';
  convView.appendChild(u3);

  const rectAtOffset = (baseTop, height) => () => {
    const top = baseTop - scroller.scrollTop;
    return { left: 80, top, right: 680, bottom: top + height, width: 600, height };
  };
  env.u1.getBoundingClientRect = rectAtOffset(240, 60);
  env.a1.getBoundingClientRect = rectAtOffset(360, 80);
  env.u2.getBoundingClientRect = rectAtOffset(1200, 60);
  u3.getBoundingClientRect = rectAtOffset(2900, 80);

  let currentLang = 'zh';
  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => currentLang,
      isEnabled: true,
      getConversationId: () => 'conv-bottom-btn',
    });
    try {
      ctrl.start();

      const railHost = env.body.querySelector('[data-ag-nav-rail="1"]');
      const railRoot = railHost.shadowRoot.querySelector('.nav-rail');
      const railTicksEl = railHost.shadowRoot.querySelector('.nav-ticks');
      const dividerEl = railHost.shadowRoot.querySelector('.nav-rail-divider');
      const bottomBtn = railHost.shadowRoot.querySelector('[data-nav-scroll-bottom="1"]');
      const previewEl = railHost.shadowRoot.querySelector('.nav-preview');

      assert.ok(dividerEl, '时间轴底部应存在分割线 .nav-rail-divider');
      assert.ok(bottomBtn, '时间轴底部应挂载 [data-nav-scroll-bottom="1"] 按钮');
      assert.equal(bottomBtn.getAttribute('title'), '回到底部（最新消息）');
      const children = railRoot.children;
      assert.ok(
        children.indexOf(bottomBtn) > children.indexOf(dividerEl) &&
          children.indexOf(dividerEl) > children.indexOf(railTicksEl),
        '回到底部按钮应位于 .nav-ticks 与分割线之后'
      );

      // 切换英文同步校验提示文案
      ctrl.setLang('en');
      assert.equal(bottomBtn.getAttribute('title'), 'Jump to bottom (latest)');
      assert.equal(bottomBtn.getAttribute('aria-label'), 'Jump to bottom (latest)');

      const ticks = railHost.shadowRoot.querySelectorAll('.nav-tick');
      // 先点击第一条刻度，确保 activeUserIndex 不在最后一条
      ticks[0].click();
      assert.equal(ticks[0].classList.contains('is-active'), true);
      assert.equal(ticks[ticks.length - 1].classList.contains('is-active'), false);

      // 悬停预览后移入底部按钮：应隐藏预览且 mousemove 不触发刻度鱼眼抢选
      ticks[0].dispatchEvent({ type: 'mouseenter' });
      assert.equal(previewEl.classList.contains('is-visible'), true);
      bottomBtn.dispatchEvent({ type: 'mouseenter' });
      assert.equal(previewEl.classList.contains('is-visible'), false, '移入底部按钮应隐藏刻度预览');
      railRoot.dispatchEvent({ type: 'mousemove', target: bottomBtn, clientY: 260 });
      assert.equal(
        ticks.some((t) => t.classList.contains('is-dock-peak')),
        false,
        '鼠标位于底部按钮内移动不得触发刻度鱼眼误抢选'
      );

      // 点击「回到底部」：滚动至 scroller.scrollHeight 并激活末条刻度
      railTicksEl.scrollHeight = 420;
      railTicksEl.scrollTop = 0;
      scrollToCalls.length = 0;
      bottomBtn.click();

      assert.equal(scrollToCalls.length, 1);
      assert.deepEqual(scrollToCalls[0], { top: 3200, behavior: 'smooth' });
      assert.equal(scroller.scrollTop, 3200, '点击回到底部后 scroller.scrollTop 应等于 scrollHeight');
      assert.equal(railTicksEl.scrollTop, 420, '时间轴刻度列表也应同步滚到底部');
      assert.equal(ticks[0].classList.contains('is-active'), false);
      assert.equal(ticks[ticks.length - 1].classList.contains('is-active'), true, '最后一条刻度应被标为 is-active');
    } finally {
      ctrl.cleanup();
    }
  });
});

test('回归：findHighlightTargetElements 跳过 [data-ag-annot-raw-hidden="1"] 内的隐藏链接，不会误高亮成隐形框', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-hidden-anchor-skip' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const scroller = env.doc.createElement('div');
  scroller.scrollHeight = 2000;
  scroller.clientHeight = 600;
  scroller.scrollTop = 0;
  const scrollToCalls = [];
  scroller.scrollTo = (opts) => {
    scrollToCalls.push(opts);
    if (opts && Number.isFinite(opts.top)) scroller.scrollTop = opts.top;
  };
  scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 600, width: 1200, height: 600 });
  env.body.appendChild(scroller);
  scroller.appendChild(convView);

  const annotText = '检查链接 https://example.com/hidden-target 的批注消息';
  const annotContainer = env.doc.createElement('div');
  annotContainer.setAttribute('data-testid', 'user-message-content');
  Object.defineProperty(annotContainer, 'innerText', {
    get: () => '',
    configurable: true,
  });

  const rawHidden = env.doc.createElement('div');
  rawHidden.setAttribute('data-quotable', 'true');
  rawHidden.setAttribute('data-ag-annot-raw-hidden', '1');

  const hiddenAnchor = env.doc.createElement('a');
  hiddenAnchor.setAttribute('href', 'https://example.com/hidden-target');
  hiddenAnchor.textContent = 'https://example.com/hidden-target';
  let hiddenAnchorRectCalls = 0;
  hiddenAnchor.getBoundingClientRect = () => {
    hiddenAnchorRectCalls += 1;
    return { left: 100, top: 200, right: 260, bottom: 220, width: 160, height: 20 };
  };
  rawHidden.appendChild(hiddenAnchor);

  const bubbleView = env.doc.createElement('div');
  bubbleView.setAttribute('data-ag-annot-bubble-view', '1');
  bubbleView.setAttribute('data-ag-zh-ui', '1');

  annotContainer.appendChild(rawHidden);
  annotContainer.appendChild(bubbleView);
  convView.appendChild(annotContainer);

  const rectAtOffset = (baseTop, height) => () => {
    const top = baseTop - scroller.scrollTop;
    return { left: 80, top, right: 680, bottom: top + height, width: 600, height };
  };
  env.u1.getBoundingClientRect = rectAtOffset(200, 60);
  env.a1.getBoundingClientRect = rectAtOffset(320, 80);
  env.u2.getBoundingClientRect = rectAtOffset(460, 60);
  annotContainer.getBoundingClientRect = rectAtOffset(1100, 90);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-hidden-anchor-skip',
    });
    try {
      ctrl.start();
      ctrl.updateProjectHistory({
        status: 'ok',
        unchanged: false,
        revision: 'proj-hidden-anchor-1',
        items: [],
        current: {
          status: 'ok',
          unchanged: false,
          revision: 'cur-hidden-anchor-1',
          itemCount: 4,
          compactedCount: 0,
          items: [
            { id: 'db-u1', idx: 0, role: 'user', text: env.u1.textContent, urls: [], attachments: [], beforeCompact: false },
            { id: 'db-a1', idx: 1, role: 'assistant', text: env.a1.textContent, urls: [], attachments: [], beforeCompact: false },
            { id: 'db-u2', idx: 2, role: 'user', text: env.u2.textContent, urls: [], attachments: [], beforeCompact: false },
            { id: 'db-u3', idx: 3, role: 'user', text: annotText, urls: ['https://example.com/hidden-target'], attachments: [], beforeCompact: false },
          ],
        },
      });

      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      const input = modalHost.shadowRoot.querySelector('.nav-search-input');
      ctrl.openSearch('current');
      input.value = 'hidden-target';
      input.dispatchEvent({ type: 'input', target: input });
      const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.equal(cards.length, 1);

      hiddenAnchorRectCalls = 0;
      cards[0].querySelectorAll('.nav-act-btn')[0].click();
      await new Promise((r) => setImmediate(r));

      const hlLayer = env.body.querySelector('[data-ag-nav-hl-layer="1"]');
      assert.equal(hiddenAnchorRectCalls, 0, '不应读取 [data-ag-annot-raw-hidden="1"] 内隐藏 <a> 的几何矩形');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-rect').length, 0, '不应为隐藏 <a> 渲染单独的高亮框');
      assert.equal(hlLayer.querySelectorAll('.ag-nav-hl-card-rect').length, 1, '应回退为整块可见卡片高亮');
      assert.ok(scrollToCalls.length >= 1, '应正常滚动定位到目标消息容器');
    } finally {
      ctrl.cleanup();
    }
  });
});

test('独立设置菜单：右键底栏按钮与页脚胶囊切换主题/语言/时间轴，并支持 canAnnotate 优雅隐藏', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-standalone-1' });
  const footer = env.doc.createElement('div');
  footer.className = 'agy-composer-footer';
  footer.getBoundingClientRect = () => ({ left: 100, top: 700, right: 900, bottom: 740, width: 800, height: 40 });
  const leftGroup = env.doc.createElement('div');
  const rightGroup = env.doc.createElement('div');
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  env.body.appendChild(footer);

  let themeVal = 'apollo';
  let langModeVal = 'auto';
  let railVisibleVal = true;
  let annotateBridgeAvailable = false;

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => (langModeVal === 'en' ? 'en' : 'zh'),
      getLangMode: () => langModeVal,
      setLangMode: (m) => { langModeVal = m; },
      getUiTheme: () => themeVal,
      setUiTheme: (t) => { themeVal = t; },
      getRailVisible: () => railVisibleVal,
      setRailVisible: (v) => { railVisibleVal = v; },
      isEnabled: true,
      canAnnotate: () => annotateBridgeAvailable,
      addToAnnotator: () => true,
      getConversationId: () => 'conv-standalone-1',
    });
    try {
      ctrl.start();
      const trigger = env.body.querySelector('[data-ag-nav-trigger="1"]');
      assert.ok(trigger, '底栏触发按钮应挂载');
      assert.equal(trigger.getAttribute('data-agent-finder-ui'), '1');
      assert.equal(trigger.getAttribute('data-ag-zh-ui'), '1');

      // 无批注桥接时，隐藏加批注按钮与快捷键提示
      const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
      assert.equal(modalHost.getAttribute('data-agent-finder-ui'), '1');
      ctrl.openSearch('current');
      const cardsWithoutBridge = modalHost.shadowRoot.querySelectorAll('.nav-item');
      assert.ok(cardsWithoutBridge.length >= 1);
      const firstBtns = cardsWithoutBridge[0].querySelectorAll('.nav-act-btn').map((b) => b.textContent);
      assert.ok(!firstBtns.some((txt) => txt.includes('批注') || txt.includes('Annotate')), '无批注桥接时不应显示加批注按钮');
      assert.ok(!modalHost.shadowRoot.querySelector('.nav-foot-hint').textContent.includes('⌘Enter'));

      // 切换页脚主题与语言胶囊（4 套循环：apollo -> mint -> sky -> glass）
      const themePill = modalHost.shadowRoot.querySelector('[data-nav-theme-btn="1"]');
      const langPill = modalHost.shadowRoot.querySelector('[data-nav-lang-btn="1"]');
      assert.ok(themePill && langPill);
      assert.ok(themePill.textContent.includes('阿波罗'));
      themePill.click();
      assert.equal(themeVal, 'mint');
      assert.ok(themePill.textContent.includes('薄荷'));
      themePill.click();
      assert.equal(themeVal, 'sky');
      assert.ok(themePill.textContent.includes('晴空'));
      themePill.click();
      assert.equal(themeVal, 'glass');
      assert.ok(themePill.textContent.includes('系统'));
      langPill.click();
      assert.equal(langModeVal, 'zh');
      langPill.click();
      assert.equal(langModeVal, 'en');
      assert.equal(modalHost.shadowRoot.querySelectorAll('.nav-tab-btn')[0].textContent, 'Current Chat');
      assert.ok(themePill.textContent.includes('System'));

      // 右键触发按钮打开独立设置菜单，同时自动关闭搜索弹窗
      trigger.dispatchEvent({ type: 'contextmenu' });
      const menuHost = env.body.querySelector('[data-ag-nav-menu="1"]');
      assert.ok(menuHost, '右键应挂载独立设置菜单');
      assert.equal(menuHost.getAttribute('data-agent-finder-ui'), '1');
      const menuRoot = menuHost.shadowRoot.querySelector('.af-menu');
      assert.equal(menuRoot.classList.contains('is-open'), true);
      assert.equal(
        modalHost.shadowRoot.querySelector('.nav-modal-wrap').classList.contains('is-open'),
        false,
        '右键打开外观菜单时应自动关闭搜索弹窗'
      );

      // 点击菜单项关闭右侧时间轴
      menuHost.shadowRoot.querySelector('[data-menu-row="rail"]').click();
      assert.equal(railVisibleVal, false);
      const railRoot = env.body.querySelector('[data-ag-nav-rail="1"]').shadowRoot.querySelector('.nav-rail');
      assert.equal(railRoot.classList.contains('is-hidden'), true);

      // Esc 关闭菜单
      env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(menuRoot.classList.contains('is-open'), false);

      // 启用批注桥接后重新打开搜索应显示 Annotate 按钮
      annotateBridgeAvailable = true;
      ctrl.closeSearch();
      ctrl.openSearch('current');
      const btnsWithBridge = modalHost.shadowRoot.querySelectorAll('.nav-item')[0]
        .querySelectorAll('.nav-act-btn').map((b) => b.textContent);
      assert.ok(btnsWithBridge.some((txt) => txt.includes('Annotate')), '存在批注桥接时应显示 Annotate 按钮');
    } finally {
      ctrl.cleanup();
    }
    assert.equal(env.body.querySelector('[data-ag-nav-menu="1"]'), null, 'cleanup 应移除右键设置菜单');
  });
});

test('右键菜单直选 4 套统一外观（旧 mix 归一化至 apollo，glass 显示系统/System）与跨插件主题互不干扰', async () => {
  const env = createNavigatorMiniDom({ convId: 'conv-swatch-1' });
  const footer = env.doc.createElement('div');
  footer.className = 'agy-composer-footer';
  footer.getBoundingClientRect = () => ({ left: 100, top: 700, right: 900, bottom: 740, width: 800, height: 40 });
  const leftGroup = env.doc.createElement('div');
  const rightGroup = env.doc.createElement('div');
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  env.body.appendChild(footer);

  await withNavigatorGlobals(env, async () => {
    let themeVal = 'mix';
    let langVal = 'zh';
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => langVal,
      getLangMode: () => langVal,
      setLangMode: (m) => { langVal = m === 'en' ? 'en' : 'zh'; },
      getUiTheme: () => themeVal,
      setUiTheme: (t) => { themeVal = t; },
      getRailVisible: () => true,
      setRailVisible: () => {},
      isEnabled: true,
      canAnnotate: () => false,
      getConversationId: () => 'conv-swatch-1',
    });

    try {
      ctrl.start();
      const trigger = env.body.querySelector('[data-ag-nav-trigger="1"]');
      assert.ok(trigger);
      // 旧版 'mix' 初始化时平滑回退到 'apollo'，时间轴与浮层一致
      const railRoot = env.body.querySelector('[data-ag-nav-rail="1"]').shadowRoot.querySelector('.nav-rail');
      const modalRoot = env.body.querySelector('[data-ag-nav-modal="1"]').shadowRoot.querySelector('.nav-modal-wrap');
      assert.equal(env.doc.documentElement.getAttribute('data-ag-nav-theme'), 'apollo');
      assert.equal(railRoot.getAttribute('data-theme'), 'apollo');
      assert.equal(modalRoot.getAttribute('data-theme'), 'apollo');

      trigger.dispatchEvent({ type: 'contextmenu' });
      const menuHost = env.body.querySelector('[data-ag-nav-menu="1"]');
      const menuCss = menuHost.shadowRoot.querySelector('style').textContent;
      assert.ok(menuCss.includes('repeat(4, 1fr)'), '右键菜单色板应为整齐 4 列网格');

      const swatches = menuHost.shadowRoot.querySelectorAll('[data-theme-swatch]');
      assert.equal(swatches.length, 4, '右键菜单应展示 4 个直选外观色板按钮');
      assert.deepEqual(
        swatches.map((s) => s.getAttribute('data-theme-swatch')),
        ['apollo', 'mint', 'sky', 'glass']
      );
      assert.deepEqual(
        swatches.map((s) => s.querySelector('.af-theme-name').textContent),
        ['阿波罗', '薄荷', '晴空', '系统']
      );

      const skySwatch = swatches.find((s) => s.getAttribute('data-theme-swatch') === 'sky');
      assert.ok(skySwatch);
      skySwatch.click();
      assert.equal(themeVal, 'sky');
      assert.equal(skySwatch.classList.contains('is-active'), true);
      assert.equal(skySwatch.getAttribute('aria-pressed'), 'true');
      assert.equal(env.doc.documentElement.getAttribute('data-ag-nav-theme'), 'sky');
      assert.equal(railRoot.getAttribute('data-theme'), 'sky');
      assert.equal(modalRoot.getAttribute('data-theme'), 'sky');

      const glassSwatch = swatches.find((s) => s.getAttribute('data-theme-swatch') === 'glass');
      glassSwatch.click();
      assert.equal(themeVal, 'glass');
      assert.equal(glassSwatch.classList.contains('is-active'), true);
      assert.equal(skySwatch.classList.contains('is-active'), false);
      assert.equal(menuHost.shadowRoot.querySelector('[data-menu-val="theme"]').textContent, '系统');

      // 切换英文校验 4 套英文名（Apollo / Mint / Sky / System），无 Glass / Mix 残留
      ctrl.setLang('en');
      assert.deepEqual(
        swatches.map((s) => s.querySelector('.af-theme-name').textContent),
        ['Apollo', 'Mint', 'Sky', 'System']
      );
      assert.equal(menuHost.shadowRoot.querySelector('[data-menu-val="theme"]').textContent, 'System');
    } finally {
      ctrl.cleanup();
    }
  });

  // 验证打包产物 overlay-entry 独立运行：默认 apollo，老用户存储 'mix' 归一化回退 apollo，'glass' 保留兼容
  const { OVERLAY_SOURCE } = await import('../mac/bin/overlay.generated.mjs');
  assert.equal(OVERLAY_SOURCE.includes('ag-plugin-theme-change'), false);

  const env2 = createNavigatorMiniDom({ convId: 'conv-swatch-2' });
  env2.win.localStorage.setItem('agentFinderUiTheme', 'mix');
  const winEvents = [];
  const origDispatch = env2.win.dispatchEvent;
  env2.win.dispatchEvent = (evt) => {
    if (evt?.type === 'ag-plugin-theme-change') winEvents.push(evt.detail);
    return origDispatch.call(env2.win, evt);
  };
  const sandbox = {
    window: env2.win,
    document: env2.doc,
    location: env2.win.location,
    navigator: { userAgent: 'Macintosh', clipboard: env2.win.navigator?.clipboard },
    localStorage: env2.win.localStorage,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ backgroundColor: 'rgba(255,255,255,1)', color: 'rgb(20,24,30)', colorScheme: 'light' }),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    console,
  };
  try {
    vm.runInNewContext(OVERLAY_SOURCE, sandbox);
    assert.equal(env2.win.__agentFinderGetState().uiTheme, 'apollo', '旧版存储 mix 应平滑归一化至 apollo');
    env2.win.__agentFinderSetUiTheme('glass');
    assert.equal(env2.win.__agentFinderGetState().uiTheme, 'glass', 'glass ID 应 100% 保留兼容');
    env2.win.__agentFinderSetUiTheme('mix');
    assert.equal(env2.win.__agentFinderGetState().uiTheme, 'apollo', '显式传入 mix 也应归一化至 apollo');
    env2.win.__agentFinderSetUiTheme('mint');
    assert.equal(env2.win.__agentFinderGetState().uiTheme, 'mint');
    assert.equal(winEvents.length, 0, '切换 agent-finder 主题不得广播干扰其他插件');

    env2.win.dispatchEvent({
      type: 'ag-plugin-theme-change',
      detail: { theme: 'apollo', source: 'agy-plus' },
    });
    assert.equal(env2.win.__agentFinderGetState().uiTheme, 'mint', 'agent-finder 主题应保持独立不被其他插件覆盖');
  } finally {
    env2.win.__agentFinderCleanup?.();
  }
});

test('检索按钮零阻尼自由拖拽：死区防误触、底栏 1:1 换位、纵向拉脱悬浮、resize 钳位、菜单防裁切与无拉扯磁吸归位', async (t) => {
  const env = createNavigatorMiniDom({ convId: 'conv-zero-damping-drag' });
  const footer = env.doc.createElement('div');
  footer.className = 'agy-composer-footer';
  footer.getBoundingClientRect = () => ({ left: 640, top: 696, right: 1020, bottom: 734, width: 380, height: 38 });
  const leftGroup = env.doc.createElement('div');
  const rightGroup = env.doc.createElement('div');
  rightGroup.getBoundingClientRect = () => ({ left: 680, top: 700, right: 1010, bottom: 728, width: 330, height: 28 });

  const toggleEl = env.doc.createElement('div');
  toggleEl.setAttribute('data-agent-dock-id', 'toggle');
  toggleEl.getBoundingClientRect = () => ({ left: 760, top: 700, right: 830, bottom: 727, width: 70, height: 27 });

  const hudEl = env.doc.createElement('div');
  hudEl.setAttribute('data-agent-dock-id', 'hud');
  hudEl.getBoundingClientRect = () => ({ left: 836, top: 700, right: 916, bottom: 727, width: 80, height: 27 });

  const sendBtn = env.doc.createElement('button');
  sendBtn.getBoundingClientRect = () => ({ left: 930, top: 700, right: 990, bottom: 727, width: 60, height: 27 });

  rightGroup.appendChild(toggleEl);
  rightGroup.appendChild(hudEl);
  rightGroup.appendChild(sendBtn);
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  env.body.appendChild(footer);

  const dockSyncEvents = [];
  env.win.addEventListener('agent-dock:sync', (evt) => {
    dockSyncEvents.push(evt?.detail);
  });

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-zero-damping-drag',
    });
    t.after(() => {
      ctrl.cleanup();
    });

    ctrl.start();
    const trigger = env.body.querySelector('[data-ag-nav-trigger="1"]');
    assert.ok(trigger, '应挂载底栏检索按钮');
    assert.equal(trigger.getAttribute('data-agent-dock-id'), 'nav');
    assert.equal(trigger.getAttribute('data-agent-self-drag'), '1');
    assert.equal(trigger.getAttribute('data-agent-finder-ui'), '1');
    assert.equal(trigger.getAttribute('data-ag-zh-ui'), '1');
    assert.deepEqual(
      rightGroup.children.map((c) => c.getAttribute('data-agent-dock-id') || 'send'),
      ['nav', 'toggle', 'hud', 'send'],
      '初始底栏顺序应为 nav, toggle, hud 位于原生按钮前'
    );

    let navRect = { left: 694, top: 700, right: 754, bottom: 727, width: 60, height: 27 };
    trigger.getBoundingClientRect = () => navRect;

    // 1) <= 6px 死区防误触：不启动拖拽，不抑制点击
    trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 720, clientY: 713 });
    env.win.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 724, clientY: 717 });
    assert.equal(trigger.style.transform || '', '', '<= 6px 位移不得触发拖拽位移');
    env.win.dispatchEvent({ type: 'pointerup', pointerId: 1, clientX: 724, clientY: 717 });
    assert.equal(trigger.__agSuppressClickUntil, undefined, '死区内点击不应抑制 click');

    // 2) 停靠态水平拖拽：零阻尼 1:1 跟手、无缩放、邻居让位、松手写入 agentDockOrderV1 并广播 agent-dock:sync
    dockSyncEvents.length = 0;
    trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 2, clientX: 720, clientY: 713 });
    env.win.dispatchEvent({ type: 'pointermove', pointerId: 2, clientX: 830, clientY: 717 });
    assert.equal(trigger.style.transition, 'none', '拖拽中必须强制 transition: none');
    assert.equal(
      trigger.style.transform,
      'translate3d(110.0px, 4.0px, 0)',
      '停靠态越过死区应 1:1 跟手，无 0.28 阻尼与 scale 缩放'
    );
    assert.ok(!String(trigger.style.transform).includes('scale('), '拖拽中不得包含任何 scale 缩放');
    assert.ok(toggleEl.style.transform.includes('translate3d('), '邻居微件应产生让位预览位移');
    const indicator = env.body.querySelector('[data-ag-nav-dock-indicator="1"]');
    assert.ok(indicator && indicator.style.display === 'block', '应显示落槽光条指示');

    env.win.dispatchEvent({ type: 'pointerup', pointerId: 2, clientX: 830, clientY: 717 });
    assert.equal(toggleEl.style.transform, '', '松手后应清理邻居让位位移');
    assert.equal(indicator.style.display, 'none', '松手后应隐藏落槽光条');
    assert.ok(trigger.__agSuppressClickUntil > Date.now(), '拖拽结束后应抑制误触 click');
    assert.equal(env.win.localStorage.getItem('agentDockOrderV1'), JSON.stringify(['toggle', 'nav', 'hud']));
    assert.ok(dockSyncEvents.length >= 1, '顺序变更应派发 agent-dock:sync 事件');
    assert.deepEqual(dockSyncEvents[dockSyncEvents.length - 1].order, ['toggle', 'nav', 'hud']);
    assert.deepEqual(
      rightGroup.children.map((c) => c.getAttribute('data-agent-dock-id') || 'send'),
      ['toggle', 'nav', 'hud', 'send']
    );

    // 更新换位后的几何位置
    navRect = { left: 770, top: 700, right: 830, bottom: 727, width: 60, height: 27 };
    toggleEl.getBoundingClientRect = () => ({ left: 694, top: 700, right: 764, bottom: 727, width: 70, height: 27 });

    // 3) 纵向位移 |dy| > 26px 立即拉脱为 position: fixed 自由悬浮，1:1 跟手无缩放
    trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 3, clientX: 800, clientY: 713 });
    env.win.dispatchEvent({ type: 'pointermove', pointerId: 3, clientX: 800, clientY: 673 });
    assert.equal(trigger.parentElement, env.body, '纵向拉脱后应挂到 document.body');
    assert.equal(trigger.style.position, 'fixed');
    assert.equal(trigger.getAttribute('data-ag-nav-floating'), '1');
    assert.equal(env.win.localStorage.getItem('agentFinderDocked'), '0');
    assert.equal(trigger.style.transition, 'none');
    assert.equal(trigger.style.transform, 'translate3d(0.0px, -40.0px, 0)', '拉脱瞬间应保持 1:1 零跳变');

    // 继续拖到视口顶部右侧附近并松手
    env.win.dispatchEvent({ type: 'pointermove', pointerId: 3, clientX: 1230, clientY: 37 });
    env.win.dispatchEvent({ type: 'pointerup', pointerId: 3, clientX: 1230, clientY: 37 });
    assert.equal(trigger.style.left, '1200px');
    assert.equal(trigger.style.top, '24px');
    assert.equal(trigger.style.transform, '');
    assert.deepEqual(JSON.parse(env.win.localStorage.getItem('agentFinderPos')), { left: 1200, top: 24 });

    // 4) 右键菜单视口防裁切：顶部悬浮向下展开 + 水平钳位
    navRect = { left: 1200, top: 24, right: 1260, bottom: 51, width: 60, height: 27 };
    trigger.dispatchEvent({ type: 'contextmenu' });
    const menuHost = env.body.querySelector('[data-ag-nav-menu="1"]');
    const menuRoot = menuHost.shadowRoot.querySelector('.af-menu');
    assert.equal(menuRoot.getAttribute('data-menu-placement'), 'bottom', '顶部附近应自动向下展开');
    assert.equal(menuRoot.style.bottom, 'auto');
    assert.equal(menuRoot.style.top, '59px');
    assert.ok(parseInt(menuRoot.style.left, 10) <= 1280 - 248 - 12, '菜单右侧不得越出视口');
    ctrl.closeTriggerMenu();

    // 5) 窗口 resize 自动钳位防跑出视口
    env.win.innerWidth = 600;
    env.win.innerHeight = 400;
    env.win.dispatchEvent({ type: 'resize' });
    assert.ok(parseInt(trigger.style.left, 10) <= 600 - 60 - 8, 'resize 后水平坐标应自动钳位');
    env.win.innerWidth = 1280;
    env.win.innerHeight = 800;

    // 6) 悬浮态拖回底栏感应区：全程 1:1 无 0.32 拉扯，松手磁吸归位并写入最新顺序
    navRect = { left: 300, top: 120, right: 360, bottom: 147, width: 60, height: 27 };
    trigger.style.left = '300px';
    trigger.style.top = '120px';
    dockSyncEvents.length = 0;

    trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 4, clientX: 330, clientY: 133 });
    // 移到 hud 右侧（dragCenterX = 330 + 600 = 930, dragCenterY = 133 + 580 = 713）
    env.win.dispatchEvent({ type: 'pointermove', pointerId: 4, clientX: 930, clientY: 713 });
    assert.equal(indicator.style.display, 'block', '进入底栏感应区应显示落槽光条');
    assert.ok(hudEl.style.transform.includes('translate3d('), '拖回感应区应触发邻居让位预览');
    assert.equal(
      trigger.style.transform,
      'translate3d(600.0px, 580.0px, 0)',
      '拖回底栏感应区必须 1:1 贴合光标，严禁 0.32 磁吸坐标拉扯'
    );

    env.win.dispatchEvent({ type: 'pointerup', pointerId: 4, clientX: 930, clientY: 713 });
    assert.equal(trigger.parentElement, rightGroup, '松手应瞬间归位到底栏容器');
    assert.equal(trigger.getAttribute('data-ag-nav-floating'), null);
    assert.equal(env.win.localStorage.getItem('agentFinderDocked'), '1');
    assert.equal(env.win.localStorage.getItem('agentDockOrderV1'), JSON.stringify(['toggle', 'hud', 'nav']));
    assert.ok(dockSyncEvents.length >= 1);
    assert.deepEqual(
      rightGroup.children.map((c) => c.getAttribute('data-agent-dock-id') || 'send'),
      ['toggle', 'hud', 'nav', 'send']
    );

    ctrl.cleanup();
    assert.equal(env.body.querySelector('[data-ag-nav-dock-indicator="1"]'), null, 'cleanup 应移除落槽指示条');
    assert.deepEqual(env.getListenerCounts(), { doc: 0, win: 1 }, '除测试自身监听外，controller 监听应全部释放');
  });
});

test('跨插件底栏协同与 agent-mark 隐藏原文兼容：agZhDockOrder 回退、agent-dock:sync 与 storage 同步', async (t) => {
  const env = createNavigatorMiniDom({ convId: 'conv-dock-sync-mark' });
  const convView = env.doc.querySelector('[data-testid="conversation-view"]');
  const footer = env.doc.createElement('div');
  footer.className = 'agy-composer-footer';
  footer.getBoundingClientRect = () => ({ left: 640, top: 696, right: 1020, bottom: 734, width: 380, height: 38 });
  const leftGroup = env.doc.createElement('div');
  const rightGroup = env.doc.createElement('div');

  const toggleEl = env.doc.createElement('div');
  toggleEl.setAttribute('data-agent-dock-id', 'toggle');
  const hudEl = env.doc.createElement('div');
  hudEl.setAttribute('data-agent-dock-id', 'hud');
  const sendBtn = env.doc.createElement('button');
  rightGroup.appendChild(toggleEl);
  rightGroup.appendChild(hudEl);
  rightGroup.appendChild(sendBtn);
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  env.body.appendChild(footer);

  // 首次无 agentDockOrderV1 时回退读取旧键 agZhDockOrder
  env.win.localStorage.setItem('agZhDockOrder', JSON.stringify(['hud', 'nav', 'toggle']));

  // 构造带 [data-agent-mark-raw-hidden="1"] 的批注消息，验证文本提取与高亮跳过
  const markText = 'agent-mark 独立批注隐藏原文 https://example.com/agent-mark-only';
  const markMsg = env.doc.createElement('div');
  markMsg.setAttribute('data-testid', 'user-message-content');
  Object.defineProperty(markMsg, 'innerText', { get: () => '', configurable: true });
  const markRaw = env.doc.createElement('div');
  markRaw.setAttribute('data-agent-mark-raw-hidden', '1');
  markRaw.textContent = markText;
  const markAnchor = env.doc.createElement('a');
  markAnchor.setAttribute('href', 'https://example.com/agent-mark-only');
  let markAnchorRectCalls = 0;
  markAnchor.getBoundingClientRect = () => {
    markAnchorRectCalls += 1;
    return { left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20 };
  };
  markRaw.appendChild(markAnchor);
  markMsg.appendChild(markRaw);
  convView.appendChild(markMsg);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-dock-sync-mark',
    });
    t.after(() => {
      ctrl.cleanup();
    });

    ctrl.start();
    assert.deepEqual(
      rightGroup.children.map((c) => c.getAttribute('data-agent-dock-id') || 'send'),
      ['hud', 'nav', 'toggle', 'send'],
      '首次无 agentDockOrderV1 时应回退读取 agZhDockOrder'
    );

    // 外部插件派发 agent-dock:sync，立即同步底栏顺序
    env.win.dispatchEvent({
      type: 'agent-dock:sync',
      detail: { order: ['toggle', 'hud', 'nav'], source: 'agy-plus' },
    });
    assert.deepEqual(
      rightGroup.children.map((c) => c.getAttribute('data-agent-dock-id') || 'send'),
      ['toggle', 'hud', 'nav', 'send'],
      '监听 agent-dock:sync 应立即重排同容器兄弟微件'
    );

    // 跨标签 storage 事件同步停靠态与悬浮坐标
    const trigger = env.body.querySelector('[data-ag-nav-trigger="1"]');
    env.win.dispatchEvent({ type: 'storage', key: 'agentFinderPos', newValue: JSON.stringify({ left: 180, top: 96 }) });
    env.win.dispatchEvent({ type: 'storage', key: 'agentFinderDocked', newValue: '0' });
    assert.equal(trigger.parentElement, env.body, 'storage 同步 agentFinderDocked=0 应切至悬浮态');
    assert.equal(trigger.style.left, '180px');
    assert.equal(trigger.style.top, '96px');

    env.win.dispatchEvent({ type: 'storage', key: 'agentFinderDocked', newValue: '1' });
    assert.equal(trigger.parentElement, rightGroup, 'storage 同步 agentFinderDocked=1 应归位到底栏');

    // 验证 [data-agent-mark-raw-hidden="1"] 文本能被检索收录且定位跳过隐藏 <a>
    const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
    const input = modalHost.shadowRoot.querySelector('.nav-search-input');
    ctrl.openSearch('current');
    input.value = 'agent-mark-only';
    input.dispatchEvent({ type: 'input', target: input });
    const cards = modalHost.shadowRoot.querySelectorAll('.nav-item');
    assert.equal(cards.length, 1, '应从 [data-agent-mark-raw-hidden="1"] 提取出原文供检索');
    cards[0].querySelectorAll('.nav-act-btn')[0].click();
    await new Promise((r) => setImmediate(r));
    assert.equal(markAnchorRectCalls, 0, '高亮定位必须跳过 [data-agent-mark-raw-hidden="1"] 内隐藏链接');
  });
});

test('单原生子容器底栏幂等稳定（0 次迁移）与边界行为：独活微拖、普通点击保护兄弟样式、pointercancel 回滚、legacy storage 兜底', async (t) => {
  // 1) 单原生子容器底栏：反复触发 MutationObserver / 定时刷新时按钮 0 次迁移
  const env1 = createNavigatorMiniDom({ convId: 'conv-single-child-footer' });
  const footer1 = env1.doc.createElement('div');
  footer1.className = 'agy-composer-footer';
  footer1.getBoundingClientRect = () => ({ left: 640, top: 696, right: 1020, bottom: 734, width: 380, height: 38 });
  const onlyNativeGroup = env1.doc.createElement('div');
  onlyNativeGroup.getBoundingClientRect = () => ({ left: 880, top: 700, right: 1010, bottom: 728, width: 130, height: 28 });
  const sendBtn1 = env1.doc.createElement('button');
  onlyNativeGroup.appendChild(sendBtn1);
  footer1.appendChild(onlyNativeGroup);
  // 额外放入其他插件标记节点，确认判定原生子容器数量时全部排除
  const extraHud = env1.doc.createElement('div');
  extraHud.setAttribute('data-ag-hud-host', '1');
  footer1.appendChild(extraHud);
  env1.body.appendChild(footer1);

  await withNavigatorGlobals(env1, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-single-child-footer',
    });
    t.after(() => ctrl.cleanup());

    ctrl.start();
    const trigger = env1.body.querySelector('[data-ag-nav-trigger="1"]');
    assert.ok(trigger, '单原生子容器底栏应成功挂载检索按钮');
    assert.equal(trigger.parentElement, footer1, '单原生子容器底栏应挂载在 footer 自身');

    let migrations = 0;
    const origFooterInsertBefore = footer1.insertBefore.bind(footer1);
    footer1.insertBefore = (node, ref) => {
      if (node === trigger) migrations += 1;
      return origFooterInsertBefore(node, ref);
    };
    const origGroupInsertBefore = onlyNativeGroup.insertBefore.bind(onlyNativeGroup);
    onlyNativeGroup.insertBefore = (node, ref) => {
      if (node === trigger) migrations += 1;
      return origGroupInsertBefore(node, ref);
    };

    for (let i = 0; i < 4; i += 1) {
      ctrl.onDomMutations([{ type: 'childList', target: footer1 }]);
      await new Promise((r) => setTimeout(r, 170));
      ctrl.syncLayout();
    }
    assert.equal(migrations, 0, '单原生子容器底栏反复刷新后按钮迁移次数必须为 0');
    assert.equal(trigger.parentElement, footer1, '按钮应始终稳定停留在 footer 内');
  });

  // 2) 独活微拖不覆盖跨插件排序
  const env2 = createNavigatorMiniDom({ convId: 'conv-solo-drag' });
  const footer2 = env2.doc.createElement('div');
  footer2.className = 'agy-composer-footer';
  footer2.getBoundingClientRect = () => ({ left: 640, top: 696, right: 1020, bottom: 734, width: 380, height: 38 });
  const left2 = env2.doc.createElement('div');
  const right2 = env2.doc.createElement('div');
  right2.getBoundingClientRect = () => ({ left: 860, top: 700, right: 1010, bottom: 728, width: 150, height: 28 });
  const send2 = env2.doc.createElement('button');
  send2.getBoundingClientRect = () => ({ left: 930, top: 700, right: 990, bottom: 727, width: 60, height: 27 });
  right2.appendChild(send2);
  footer2.appendChild(left2);
  footer2.appendChild(right2);
  env2.body.appendChild(footer2);

  const savedCrossOrder = JSON.stringify(['toggle', 'nav', 'hud']);
  env2.win.localStorage.setItem('agentDockOrderV1', savedCrossOrder);
  const soloSyncEvents = [];
  env2.win.addEventListener('agent-dock:sync', (e) => soloSyncEvents.push(e?.detail));

  await withNavigatorGlobals(env2, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-solo-drag',
    });
    t.after(() => ctrl.cleanup());
    ctrl.start();
    const trigger = env2.body.querySelector('[data-ag-nav-trigger="1"]');
    trigger.getBoundingClientRect = () => ({ left: 864, top: 700, right: 924, bottom: 727, width: 60, height: 27 });

    trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 10, clientX: 890, clientY: 713 });
    env2.win.dispatchEvent({ type: 'pointermove', pointerId: 10, clientX: 898, clientY: 713 });
    env2.win.dispatchEvent({ type: 'pointerup', pointerId: 10, clientX: 898, clientY: 713 });

    assert.equal(
      env2.win.localStorage.getItem('agentDockOrderV1'),
      savedCrossOrder,
      '其他插件未加载时，水平微拖不得覆盖已保存的跨插件排序'
    );
    assert.equal(soloSyncEvents.length, 0, '独活微拖未改变排序时不得派发 agent-dock:sync');
  });

  // 3) 普通点击不误清兄弟样式 + pointercancel 完整回滚 + storage 兜底响应 agZhDockOrder
  const env3 = createNavigatorMiniDom({ convId: 'conv-edge-guards' });
  const footer3 = env3.doc.createElement('div');
  footer3.className = 'agy-composer-footer';
  footer3.getBoundingClientRect = () => ({ left: 640, top: 696, right: 1020, bottom: 734, width: 380, height: 38 });
  const left3 = env3.doc.createElement('div');
  const right3 = env3.doc.createElement('div');
  right3.getBoundingClientRect = () => ({ left: 680, top: 700, right: 1010, bottom: 728, width: 330, height: 28 });

  const toggle3 = env3.doc.createElement('div');
  toggle3.setAttribute('data-agent-dock-id', 'toggle');
  toggle3.style.transform = 'translateY(-1px)';
  toggle3.style.transition = 'opacity 0.2s ease';
  toggle3.getBoundingClientRect = () => ({ left: 760, top: 700, right: 830, bottom: 727, width: 70, height: 27 });

  const hud3 = env3.doc.createElement('div');
  hud3.setAttribute('data-agent-dock-id', 'hud');
  hud3.getBoundingClientRect = () => ({ left: 836, top: 700, right: 916, bottom: 727, width: 80, height: 27 });

  const send3 = env3.doc.createElement('button');
  send3.getBoundingClientRect = () => ({ left: 930, top: 700, right: 990, bottom: 727, width: 60, height: 27 });
  right3.appendChild(toggle3);
  right3.appendChild(hud3);
  right3.appendChild(send3);
  footer3.appendChild(left3);
  footer3.appendChild(right3);
  env3.body.appendChild(footer3);

  await withNavigatorGlobals(env3, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-edge-guards',
    });
    t.after(() => ctrl.cleanup());
    ctrl.start();

    const trigger = env3.body.querySelector('[data-ag-nav-trigger="1"]');
    trigger.getBoundingClientRect = () => ({ left: 694, top: 700, right: 754, bottom: 727, width: 60, height: 27 });

    // 普通点击（未移动）不得清空兄弟微件原有 inline transform/transition
    trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 20, clientX: 720, clientY: 713 });
    env3.win.dispatchEvent({ type: 'pointerup', pointerId: 20, clientX: 720, clientY: 713 });
    assert.equal(toggle3.style.transform, 'translateY(-1px)', '普通点击不得清空兄弟原有 transform');
    assert.equal(toggle3.style.transition, 'opacity 0.2s ease', '普通点击不得清空兄弟原有 transition');

    // 拉脱后触发 pointercancel：必须完整回滚停靠态、DOM 归位、localStorage 与兄弟样式
    trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 21, clientX: 720, clientY: 713 });
    env3.win.dispatchEvent({ type: 'pointermove', pointerId: 21, clientX: 720, clientY: 650 });
    assert.equal(trigger.parentElement, env3.body, '拉脱中应临时挂至 body');
    env3.win.dispatchEvent({ type: 'pointercancel', pointerId: 21, clientX: 720, clientY: 650 });
    assert.equal(trigger.parentElement, right3, 'pointercancel 应完整回滚至拖拽前底栏容器');
    assert.equal(trigger.getAttribute('data-ag-nav-floating'), null, 'pointercancel 应移除悬浮属性');
    assert.equal(env3.win.localStorage.getItem('agentFinderDocked'), null, 'pointercancel 应恢复拖拽前 agentFinderDocked');
    assert.equal(env3.win.localStorage.getItem('agentFinderPos'), null, 'pointercancel 不得残留悬浮坐标');
    assert.equal(toggle3.style.transform, 'translateY(-1px)', 'pointercancel 应恢复兄弟原有 transform');
    assert.equal(toggle3.style.transition, 'opacity 0.2s ease', 'pointercancel 应恢复兄弟原有 transition');

    // 悬浮态拖动进入感应区后触发 pointercancel：回滚到拖拽前悬浮坐标
    trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 22, clientX: 720, clientY: 713 });
    env3.win.dispatchEvent({ type: 'pointermove', pointerId: 22, clientX: 300, clientY: 160 });
    env3.win.dispatchEvent({ type: 'pointerup', pointerId: 22, clientX: 300, clientY: 160 });
    const savedBeforeCancel = env3.win.localStorage.getItem('agentFinderPos');
    const prevLeft = trigger.style.left;
    const prevTop = trigger.style.top;
    trigger.getBoundingClientRect = () => ({
      left: parseInt(prevLeft, 10),
      top: parseInt(prevTop, 10),
      right: parseInt(prevLeft, 10) + 60,
      bottom: parseInt(prevTop, 10) + 27,
      width: 60,
      height: 27,
    });
    trigger.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 23, clientX: 300, clientY: 160 });
    env3.win.dispatchEvent({ type: 'pointermove', pointerId: 23, clientX: 800, clientY: 713 });
    env3.win.dispatchEvent({ type: 'pointercancel', pointerId: 23, clientX: 800, clientY: 713 });
    assert.equal(trigger.parentElement, env3.body, '悬浮态 pointercancel 应保持悬浮态');
    assert.equal(trigger.style.left, prevLeft, '悬浮态 pointercancel 应恢复原 left');
    assert.equal(trigger.style.top, prevTop, '悬浮态 pointercancel 应恢复原 top');
    assert.equal(env3.win.localStorage.getItem('agentFinderPos'), savedBeforeCancel, '悬浮态 pointercancel 不得改写已保存坐标');
    assert.equal(toggle3.style.transform, 'translateY(-1px)', '悬浮态 pointercancel 应恢复兄弟原有 transform');

    // 恢复停靠态测试 storage 兜底响应 agZhDockOrder（仅当 agentDockOrderV1 === null 时生效）
    env3.win.dispatchEvent({ type: 'storage', key: 'agentFinderDocked', newValue: '1' });
    assert.equal(env3.win.localStorage.getItem('agentDockOrderV1'), null);
    env3.win.dispatchEvent({
      type: 'storage',
      key: 'agZhDockOrder',
      newValue: JSON.stringify(['hud', 'toggle', 'nav']),
    });
    assert.deepEqual(
      right3.children.map((c) => c.getAttribute('data-agent-dock-id') || 'send'),
      ['hud', 'toggle', 'nav', 'send'],
      'agentDockOrderV1 为 null 时，storage 应兜底响应 agZhDockOrder'
    );

    // 当 agentDockOrderV1 已存在时，agZhDockOrder 不得覆盖新键排序
    env3.win.localStorage.setItem('agentDockOrderV1', JSON.stringify(['nav', 'hud', 'toggle']));
    env3.win.dispatchEvent({
      type: 'storage',
      key: 'agentDockOrderV1',
      newValue: JSON.stringify(['nav', 'hud', 'toggle']),
    });
    env3.win.dispatchEvent({
      type: 'storage',
      key: 'agZhDockOrder',
      newValue: JSON.stringify(['toggle', 'hud', 'nav']),
    });
    assert.deepEqual(
      right3.children.map((c) => c.getAttribute('data-agent-dock-id') || 'send'),
      ['nav', 'hud', 'toggle', 'send'],
      'agentDockOrderV1 已存在时，agZhDockOrder 不得覆盖主排序'
    );
  });
});

test('检索按钮左右键彻底互斥、Ctrl+左键过滤与 🔍 | 检索 竖杠及饱满样式', async (t) => {
  const env = createNavigatorMiniDom({ convId: 'conv-mutex-visual-1' });
  const footer = env.doc.createElement('div');
  footer.className = 'agy-composer-footer';
  footer.getBoundingClientRect = () => ({ left: 100, top: 700, right: 900, bottom: 740, width: 800, height: 40 });
  const leftGroup = env.doc.createElement('div');
  const rightGroup = env.doc.createElement('div');
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  env.body.appendChild(footer);

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-mutex-visual-1',
    });
    t.after(() => ctrl.cleanup());
    ctrl.start();

    const trigger = env.body.querySelector('[data-ag-nav-trigger="1"]');
    assert.ok(trigger, '应挂载底栏检索按钮');

    // 1) 🔍 | 检索 竖杠结构与饱满样式检查
    assert.ok(trigger.innerHTML.includes('width="13.5"'), '放大镜图标应为 13.5px');
    const sepEl = trigger.querySelector('.ag-nav-trigger-sep');
    const labelEl = trigger.querySelector('.ag-nav-trigger-label');
    assert.ok(sepEl, '放大镜与文字之间应存在 .ag-nav-trigger-sep 竖杠元素');
    assert.equal(sepEl.getAttribute('aria-hidden'), 'true');
    assert.ok(labelEl && labelEl.textContent === '检索');
    assert.ok(
      trigger.children.indexOf(sepEl) < trigger.children.indexOf(labelEl),
      '竖杠元素应位于文字标签之前'
    );

    const globalStyle = env.head.querySelector('style[data-ag-nav-style="1"]').textContent;
    assert.ok(globalStyle.includes('min-width: 74px;'), '停靠态应设置 min-width: 74px');
    assert.ok(globalStyle.includes('padding: 0 10px;'), '停靠态应设置 padding: 0 10px');
    assert.ok(globalStyle.includes('gap: 6px;'), '停靠态应设置 gap: 6px');
    assert.ok(globalStyle.includes('font-size: 11.5px;'), '字体大小应为 11.5px');
    assert.ok(globalStyle.includes('height: 30px;'), '悬浮态应设置 height: 30px');
    assert.ok(globalStyle.includes('min-width: 76px;'), '悬浮态应设置 min-width: 76px');
    assert.ok(globalStyle.includes('padding: 0 11px;'), '悬浮态应设置 padding: 0 11px');
    assert.ok(globalStyle.includes('border-radius: 9px;'), '阿波罗应使用 9px 方圆角');
    assert.ok(!globalStyle.includes('width: 26px;'), '系统(glass)主题不应再缩成 26x26 无字小圆点');
    assert.ok(
      !globalStyle.includes('html[data-ag-nav-theme="glass"] [data-ag-nav-trigger="1"] .ag-nav-trigger-label'),
      '系统(glass)主题应保留完整「🔍 | 检索」文字显示'
    );

    const modalRoot = env.body.querySelector('[data-ag-nav-modal="1"]').shadowRoot.querySelector('.nav-modal-wrap');
    const getMenuRoot = () => env.body.querySelector('[data-ag-nav-menu="1"]')?.shadowRoot?.querySelector('.af-menu');

    // 2) 右键打开外观菜单 → 写入防误触时间戳；紧随其后的伪 click 不得误关菜单或弹搜索
    trigger.dispatchEvent({ type: 'contextmenu' });
    const menuRoot = getMenuRoot();
    assert.ok(menuRoot && menuRoot.classList.contains('is-open'), '右键应打开外观菜单');
    assert.ok(trigger.__agSuppressClickUntil > Date.now(), 'contextmenu 应写入 __agSuppressClickUntil 抑制后续误触');
    trigger.dispatchEvent({ type: 'click', ctrlKey: false });
    assert.equal(menuRoot.classList.contains('is-open'), true, '抑制窗口内紧随的 click 不得干扰刚打开的菜单');
    assert.equal(modalRoot.classList.contains('is-open'), false, '抑制窗口内不得弹出搜索浮层');

    // 3) 过抑制窗口后：菜单开着时单指左键点检索按钮 → 只关菜单，绝不弹搜索
    trigger.__agSuppressClickUntil = Date.now() - 10;
    env.doc.dispatchEvent({ type: 'pointerdown', button: 0, target: trigger });
    trigger.dispatchEvent({ type: 'click', ctrlKey: false });
    assert.equal(menuRoot.classList.contains('is-open'), false, '菜单开着时左键点检索按钮应关闭菜单');
    assert.equal(modalRoot.classList.contains('is-open'), false, '菜单开着时左键点检索按钮绝不得顺手弹搜索');

    // 4) 再右键打开，然后再次右键点检索按钮 → 只关菜单不重开
    trigger.dispatchEvent({ type: 'contextmenu' });
    assert.equal(menuRoot.classList.contains('is-open'), true);
    env.doc.dispatchEvent({ type: 'pointerdown', button: 2, target: trigger });
    trigger.dispatchEvent({ type: 'contextmenu' });
    assert.equal(menuRoot.classList.contains('is-open'), false, '再次右键点检索按钮应关闭菜单且不重开');
    assert.equal(modalRoot.classList.contains('is-open'), false);

    // 5) 菜单开着时通过快捷键 / 时间轴打开搜索 → 自动关闭外观菜单
    trigger.dispatchEvent({ type: 'contextmenu' });
    assert.equal(menuRoot.classList.contains('is-open'), true);
    env.doc.dispatchEvent({ type: 'keydown', metaKey: true, shiftKey: true, key: 'k' });
    assert.equal(modalRoot.classList.contains('is-open'), true, '快捷键应打开搜索弹窗');
    assert.equal(menuRoot.classList.contains('is-open'), false, '快捷键打开搜索应自动关闭外观菜单');

    // 6) 搜索弹窗开着时右键点检索按钮 → 自动关闭搜索弹窗并打开外观菜单
    trigger.dispatchEvent({ type: 'contextmenu' });
    assert.equal(modalRoot.classList.contains('is-open'), false, '右键开菜单应自动关闭已打开的搜索弹窗');
    assert.equal(menuRoot.classList.contains('is-open'), true);

    // 时间轴搜索按钮打开搜索也应自动关闭菜单
    const railSearchBtn = env.body.querySelector('[data-ag-nav-rail="1"]').shadowRoot.querySelector('.nav-search-btn');
    assert.ok(railSearchBtn);
    railSearchBtn.click();
    assert.equal(modalRoot.classList.contains('is-open'), true);
    assert.equal(menuRoot.classList.contains('is-open'), false, '时间轴入口打开搜索应自动关闭外观菜单');
    ctrl.closeSearch();

    // 7) macOS Ctrl+左键：pointerdown 不触发拖拽，click 不弹出搜索
    trigger.__agSuppressClickUntil = Date.now() - 10;
    trigger.getBoundingClientRect = () => ({ left: 694, top: 700, right: 768, bottom: 727, width: 74, height: 27 });
    trigger.dispatchEvent({ type: 'pointerdown', button: 0, ctrlKey: true, pointerId: 30, clientX: 720, clientY: 713 });
    env.win.dispatchEvent({ type: 'pointermove', pointerId: 30, clientX: 820, clientY: 713 });
    assert.equal(trigger.style.transform || '', '', 'Ctrl+左键 pointerdown 不得进入拖拽状态');
    env.win.dispatchEvent({ type: 'pointerup', pointerId: 30, clientX: 820, clientY: 713 });
    trigger.dispatchEvent({ type: 'click', ctrlKey: true });
    assert.equal(modalRoot.classList.contains('is-open'), false, 'Ctrl+左键 click 不得弹出搜索弹窗');

    // 8) 正常左键单击开关搜索弹窗
    trigger.dispatchEvent({ type: 'click', ctrlKey: false });
    assert.equal(modalRoot.classList.contains('is-open'), true, '单指左键单击应打开搜索弹窗');
    trigger.dispatchEvent({ type: 'click', ctrlKey: false });
    assert.equal(modalRoot.classList.contains('is-open'), false, '再次左键单击应关闭搜索弹窗');
  });
});

test('同会话滚动容器重挂保留 annotatingDraft 与历史快照，切换不同 conversationId 照常清空刷新', async (t) => {
  const env = createNavigatorMiniDom({ convId: 'conv-same-1' });
  env.body.textContent = '';
  let activeConvId = 'conv-same-1';

  const makeScrollHost = (messages) => {
    const host = env.doc.createElement('div');
    host.setAttribute('data-testid', 'conversation-view');
    for (const msg of messages) {
      const el = env.doc.createElement('div');
      el.setAttribute(
        'data-testid',
        msg.role === 'user' ? 'user-message-content' : 'planner-response-text'
      );
      el.textContent = msg.text;
      host.appendChild(el);
    }
    return host;
  };

  let activeScrollHost = makeScrollHost([
    { role: 'user', text: '同会话第一轮提问' },
    { role: 'assistant', text: '同会话第一轮回答' },
  ]);
  env.body.appendChild(activeScrollHost);

  const addedNotes = [];

  await withNavigatorGlobals(env, async () => {
    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      canAnnotate: () => true,
      addToAnnotator: (payload) => {
        addedNotes.push(payload);
        return true;
      },
      getConversationId: () => activeConvId,
      hostAdapter: {
        getActiveScrollHost: () => activeScrollHost,
      },
    });
    t.after(() => ctrl.cleanup());
    ctrl.start();

    // 推送项目历史与当前会话压缩前历史快照
    ctrl.updateProjectHistory({
      status: 'ready',
      revision: 'hist-rev-1',
      projectLabel: 'agent-finder',
      itemCount: 1,
      items: [
        {
          id: 'proj-item-1',
          role: 'user',
          text: '同项目历史记录条目',
          convId: 'conv-other-99',
          convTitle: '旧会话',
        },
      ],
      current: {
        status: 'ok',
        revision: 'cur-rev-1',
        itemCount: 1,
        compactedCount: 1,
        items: [
          {
            id: 'pre-compact-1',
            idx: 0,
            role: 'user',
            text: '压缩前早期历史提问',
            beforeCompact: true,
          },
        ],
      },
    });

    const railShadow = env.body.querySelector('[data-ag-nav-rail="1"]').shadowRoot;
    const modalShadow = env.body.querySelector('[data-ag-nav-modal="1"]').shadowRoot;

    // 打开当前对话搜索浮层并进入某条消息的批注草稿编辑态
    ctrl.openSearch('current');
    const initialCards = modalShadow.querySelectorAll('.nav-item');
    assert.equal(initialCards.length, 3, '应显示 1 条压缩前历史 + 2 条当前 DOM 消息');
    assert.equal(ctrl.getHistoryRevision(), 'hist-rev-1');
    assert.equal(ctrl.getCurrentHistoryRevision(), 'cur-rev-1');

    // 点击「同会话第一轮提问」卡片上的「加批注」并输入草稿
    const userCard = initialCards.find((c) => c.textContent.includes('同会话第一轮提问'));
    assert.ok(userCard, '应找到目标用户卡片');
    const annotBtn = userCard.querySelectorAll('.nav-act-btn').find((b) => b.textContent.includes('加批注'));
    assert.ok(annotBtn, '应找到加批注按钮');
    annotBtn.click();

    const draftInput = modalShadow.querySelector('.nav-inline-input');
    assert.ok(draftInput, '应渲染内联批注输入框');
    draftInput.value = '还没写完的批注草稿-别丢';
    draftInput.dispatchEvent({ type: 'input' });

    // 场景 1：同会话下 activeScrollHost 重建（host1 -> host2），且新容器多出一条新提问
    activeScrollHost.remove();
    activeScrollHost = makeScrollHost([
      { role: 'user', text: '同会话第一轮提问' },
      { role: 'assistant', text: '同会话第一轮回答' },
      { role: 'user', text: '同会话重挂后新增第二轮提问' },
    ]);
    env.body.appendChild(activeScrollHost);

    ctrl.syncLayout();

    // 验证：历史快照 100% 保留、annotatingDraft 100% 保留、时间轴与列表刷新到新 DOM
    assert.equal(ctrl.getHistoryRevision(), 'hist-rev-1', '同会话重挂滚动容器不得清空项目历史 revision');
    assert.equal(ctrl.getCurrentHistoryRevision(), 'cur-rev-1', '同会话重挂滚动容器不得清空当前会话历史 revision');
    const remountedCards = modalShadow.querySelectorAll('.nav-item').map((c) => c.textContent);
    assert.equal(remountedCards.length, 4, '应保留压缩前历史并采集重挂后新增的 DOM 消息');
    assert.ok(remountedCards.some((txt) => txt.includes('压缩前早期历史提问')), '压缩前历史记录必须完整保留');
    assert.ok(remountedCards.some((txt) => txt.includes('同会话重挂后新增第二轮提问')), '必须采集到新滚动容器内的消息');
    assert.equal(railShadow.querySelectorAll('.nav-tick').length, 3, '时间轴刻度应刷新为 3 条用户提问');

    const preservedInput = modalShadow.querySelector('.nav-inline-input');
    assert.ok(preservedInput, '同会话重挂滚动容器不得关闭批注输入框');
    assert.equal(preservedInput.value, '还没写完的批注草稿-别丢', '同会话重挂滚动容器必须完整保留 annotatingDraft');

    // 场景 2：同会话下滚动容器短暂卸载再重挂（host2 -> null -> host3），仍完整保留历史与草稿
    activeScrollHost.remove();
    activeScrollHost = null;
    ctrl.syncLayout();
    assert.equal(ctrl.getHistoryRevision(), 'hist-rev-1');
    assert.equal(ctrl.getCurrentHistoryRevision(), 'cur-rev-1');

    activeScrollHost = makeScrollHost([
      { role: 'user', text: '同会话第一轮提问' },
      { role: 'assistant', text: '同会话第一轮回答' },
      { role: 'user', text: '同会话重挂后新增第二轮提问' },
    ]);
    env.body.appendChild(activeScrollHost);
    ctrl.syncLayout();

    const preservedInputAfterNull = modalShadow.querySelector('.nav-inline-input');
    assert.ok(preservedInputAfterNull, '短暂卸载再重挂后批注输入框应恢复');
    assert.equal(preservedInputAfterNull.value, '还没写完的批注草稿-别丢', '短暂卸载再重挂后 annotatingDraft 仍需完整保留');

    // 场景 2b：同会话短暂退化到临时 ID（conv-same-1 -> dom-1 -> __default__ -> conv-same-1）：
    // 退化期间隐藏草稿防止串提交到其他会话，回到 conv-same-1 后立即恢复草稿！
    activeConvId = 'dom-initial-1';
    ctrl.syncLayout();
    assert.equal(modalShadow.querySelector('.nav-inline-input'), null, '降级为临时 ID 期间不应暴露原会话草稿');
    activeConvId = '__default__';
    ctrl.syncLayout();
    activeConvId = 'conv-same-1';
    ctrl.syncLayout();
    assert.equal(modalShadow.querySelector('.nav-inline-input')?.value, '还没写完的批注草稿-别丢');

    // 场景 3：真实切换不同 conversationId（conv-same-1 -> conv-other-2），照常清空历史与草稿并刷新列表
    activeConvId = 'conv-other-2';
    activeScrollHost.remove();
    activeScrollHost = makeScrollHost([
      { role: 'user', text: '新会话 B 的全新提问' },
      { role: 'assistant', text: '新会话 B 的全新回答' },
    ]);
    env.body.appendChild(activeScrollHost);

    ctrl.syncLayout();

    assert.equal(ctrl.getHistoryRevision(), '', '切换不同 conversationId 必须清空旧项目历史 revision');
    assert.equal(ctrl.getCurrentHistoryRevision(), '', '切换不同 conversationId 必须清空旧会话历史 revision');
    assert.equal(modalShadow.querySelector('.nav-inline-input'), null, '切换不同 conversationId 必须清空并关闭旧会话批注草稿');
    const switchedCards = modalShadow.querySelectorAll('.nav-item').map((c) => c.textContent);
    assert.equal(switchedCards.length, 2, '切换会话后只应展示新会话 B 的 2 条消息');
    assert.ok(switchedCards.some((txt) => txt.includes('新会话 B 的全新提问')));
    assert.equal(switchedCards.join('\n').includes('同会话'), false, '不得残留旧会话 DOM 消息');
    assert.equal(switchedCards.join('\n').includes('压缩前早期历史提问'), false, '不得残留旧会话压缩前历史');
    assert.equal(railShadow.querySelectorAll('.nav-tick').length, 1, '切换会话后时间轴刻度应更新为新会话');
  });
});

test('updateProjectHistory: cur.unchanged=true 且状态未变化时跳过冗余 DOM 重扫', async (t) => {
  const env = createNavigatorMiniDom({ convId: 'conv-idle-1' });
  env.body.textContent = '';
  let collectCount = 0;
  await withNavigatorGlobals(env, async () => {
    const userEl = env.doc.createElement('div');
    userEl.setAttribute('data-testid', 'user-message-content');
    userEl.textContent = '仅一条用户提问';
    env.body.appendChild(userEl);

    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-idle-1',
      hostAdapter: {
        collectMessageElements: () => {
          collectCount += 1;
          return [{ el: userEl, role: 'user' }];
        },
      },
    });
    t.after(() => ctrl.cleanup());
    ctrl.start();

    ctrl.updateProjectHistory({
      status: 'ok',
      revision: 'proj-1',
      itemCount: 0,
      items: [],
      current: {
        status: 'ok',
        unchanged: false,
        revision: 'cur-1',
        itemCount: 1,
        compactedCount: 0,
        items: [{ id: 'c1', idx: 0, role: 'user', text: '仅一条用户提问', beforeCompact: false }],
      },
    });
    const afterFirst = collectCount;

    // 模拟 4 秒定时轮询返回完全相同的 unchanged 快照
    ctrl.updateProjectHistory({
      status: 'ok',
      unchanged: true,
      revision: 'proj-1',
      itemCount: 0,
      current: {
        status: 'ok',
        unchanged: true,
        revision: 'cur-1',
        itemCount: 1,
        compactedCount: 0,
      },
    });
    assert.equal(collectCount, afterFirst, 'idle unchanged poll must NOT trigger collectCurrentMessages()');
  });
});

test('回归：虚拟列表向上滚动时 scrollHeight 增长（预加载更早消息）不会误判卡住提前退出', async (t) => {
  const env = createNavigatorMiniDom({ convId: 'conv-virtual-prepend' });
  await withNavigatorGlobals(env, async () => {
    const convView = env.doc.querySelector('[data-testid="conversation-view"]');
    const scroller = env.doc.createElement('div');
    scroller.clientHeight = 600;
    let currentScrollHeight = 2000;
    let currentScrollTop = 1400;
    let scrollSets = 0;
    let targetMounted = false;

    const targetEl = env.doc.createElement('div');
    targetEl.setAttribute('data-testid', 'user-message-content');
    targetEl.textContent = '很久以前的锚定目标消息';
    targetEl.scrollIntoView = () => {};
    targetEl.getBoundingClientRect = () => ({ left: 10, top: 80, right: 400, bottom: 120, width: 390, height: 40 });

    Object.defineProperty(scroller, 'scrollHeight', {
      get: () => currentScrollHeight,
      set: (v) => { currentScrollHeight = v; },
      configurable: true,
    });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => currentScrollTop,
      set: (v) => {
        scrollSets += 1;
        // First 3 scroll-up steps: simulate prepending older messages that grow scrollHeight
        // while keeping scrollTop anchored at >= lastTop (1400 -> 1400 -> 1400 -> mount target)
        if (scrollSets <= 3) {
          currentScrollHeight += 600;
          currentScrollTop = 1400;
          if (scrollSets === 3 && !targetMounted) {
            targetMounted = true;
            convView.appendChild(targetEl);
          }
        } else {
          currentScrollTop = Math.max(0, Number(v) || 0);
        }
      },
      configurable: true,
    });
    scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600 });
    env.body.appendChild(scroller);
    scroller.appendChild(convView);

    const ctrl = createDesktopNavigatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      getConversationId: () => 'conv-virtual-prepend',
      hostAdapter: {
        scrollStepWaitMs: 5,
        maxScrollSteps: 8,
        getActiveScrollHost: () => scroller,
        collectMessageElements: () => (targetMounted ? [{ el: targetEl, role: 'user' }] : []),
      },
    });
    t.after(() => ctrl.cleanup());
    ctrl.start();

    ctrl.updateProjectHistory({
      status: 'ok',
      revision: 'rev-vp',
      itemCount: 0,
      items: [],
      current: {
        status: 'ok',
        revision: 'cur-vp',
        itemCount: 1,
        compactedCount: 0,
        items: [{ id: 'vp1', idx: 0, role: 'user', text: '很久以前的锚定目标消息', beforeCompact: false }],
      },
    });

    ctrl.openSearch('current');
    const modalHost = env.body.querySelector('[data-ag-nav-modal="1"]');
    const row = modalHost.shadowRoot.querySelector('.nav-item');
    assert.ok(row, 'modal should render the target history item');
    const locateBtn = row.querySelector('.nav-act-btn');
    assert.ok(locateBtn, 'target history item should have primary locate button');
    locateBtn.click();

    const deadline = Date.now() + 1000;
    while (!targetMounted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(targetMounted, true, 'scroll-up loop must continue past step 2 when scrollHeight grows');
    assert.ok(scrollSets >= 3, `expected at least 3 scroll steps, got ${scrollSets}`);
  });
});
