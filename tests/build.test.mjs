import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildArtifacts } from '../tools/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('buildArtifacts produces valid, isolated overlay synced with disk', () => {
  const built = buildArtifacts();
  assert.match(built.fingerprint, /^af-ag-[0-9a-f]{12}$/);
  assert.doesNotThrow(() => new Function(built.overlay));

  // Verify strict global namespace isolation from AGY Plus
  assert.ok(built.overlay.includes('window.__agentFinderInstalled'));
  assert.ok(built.overlay.includes('window.__agentFinderCleanup'));
  assert.ok(built.overlay.includes('window.__agentFinderReadPageContext'));
  assert.ok(built.overlay.includes('window.__agentFinderUpdate'));
  assert.ok(!built.overlay.includes('window.__agZhInstalled'));
  assert.ok(!built.overlay.includes('window.__agZhCleanup'));
  assert.ok(!built.overlay.includes('window.__agHudUpdate'));
  assert.ok(!built.overlay.includes('window.__agHudReadPageContext'));

  const outPath = path.join(ROOT, 'mac', 'bin', 'overlay.generated.mjs');
  if (fs.existsSync(outPath)) {
    const disk = fs.readFileSync(outPath, 'utf8').replace(/\r\n/g, '\n');
    assert.equal(disk, built.generatedModule, 'mac/bin/overlay.generated.mjs must match src/ (run node tools/build.mjs)');
  }
});

test('built overlay mounts cleanly in sandbox, enforces docToken, and cleans up completely', () => {
  const { overlay, fingerprint } = buildArtifacts();
  const storage = new Map();
  const attrs = new Map();
  const docEl = {
    classList: { contains: () => false },
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
  };
  const body = {
    classList: { contains: () => false },
    children: [],
    appendChild(el) {
      this.children.push(el);
      return el;
    },
  };
  const createEl = (tag) => {
    const nodeAttrs = new Map();
    const cls = new Set();
    return {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      style: {},
      children: [],
      isConnected: true,
      classList: {
        add: (...a) => a.forEach((x) => cls.add(x)),
        remove: (...a) => a.forEach((x) => cls.delete(x)),
        toggle: (x, f) => {
          const on = f === undefined ? !cls.has(x) : Boolean(f);
          if (on) cls.add(x);
          else cls.delete(x);
          return on;
        },
        contains: (x) => cls.has(x),
      },
      setAttribute: (k, v) => nodeAttrs.set(k, String(v)),
      getAttribute: (k) => nodeAttrs.get(k) ?? null,
      removeAttribute: (k) => nodeAttrs.delete(k),
      appendChild(c) {
        this.children.push(c);
        return c;
      },
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      attachShadow() {
        return this;
      },
      remove() {
        this.isConnected = false;
      },
    };
  };
  const timers = new Set();
  const win = {
    location: { protocol: 'http:', hostname: '127.0.0.1', pathname: '/c/conv-iso-1', origin: 'http://127.0.0.1:5123' },
    navigator: { language: 'en-US' },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
  };
  win.window = win;
  win.self = win;
  win.top = win;
  const document = {
    readyState: 'complete',
    documentElement: docEl,
    body,
    head: createEl('head'),
    createElement: createEl,
    querySelector: (sel) => (sel === '[data-testid="conversation-view"]' ? { getAttribute: () => 'conv-iso-1' } : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  win.document = document;

  const sandbox = {
    window: win,
    document,
    navigator: win.navigator,
    localStorage: win.localStorage,
    location: win.location,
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

  try {
    vm.runInNewContext(overlay, sandbox);
    assert.equal(win.__agentFinderInstalled, true);
    assert.equal(win.__agentFinderFingerprint, fingerprint);
    assert.equal(win.__agentFinderGetState().effectiveLang, 'en');

    const ctx = win.__agentFinderReadPageContext();
    assert.equal(ctx.conversationId, 'conv-iso-1');
    assert.equal(ctx.hasComposer, true);
    assert.equal(ctx.enabled, true);
    assert.ok(ctx.docToken);

    // Reject wrong token or mismatched conversation
    assert.equal(win.__agentFinderUpdate({ conversationId: 'conv-iso-1', projectHistory: {} }, 'bad-token'), false);
    assert.equal(win.__agentFinderUpdate({ conversationId: 'other-conv', projectHistory: {} }, ctx.docToken), false);
    assert.equal(
      win.__agentFinderUpdate(
        {
          conversationId: 'conv-iso-1',
          projectHistory: { status: 'ok', revision: 'rev1', projectLabel: 'demo', itemCount: 0, items: [] },
        },
        ctx.docToken
      ),
      true
    );
    assert.equal(win.__agentFinderReadPageContext().historyRevision, 'rev1');
  } finally {
    win.__agentFinderCleanup?.();
    for (const id of timers) clearInterval(id);
  }

  assert.equal(win.__agentFinderInstalled, undefined);
  assert.equal(win.__agentFinderReadPageContext, undefined);
  assert.equal(win.__agentFinderUpdate, undefined);
  assert.equal(win.__agentFinderCleanup, undefined);
  assert.equal(timers.size, 0);
});

test('overlay notifies AGY Plus dock bridge on trigger mount and cleanup', () => {
  const { overlay } = buildArtifacts();
  const storage = new Map();
  const createEl = (tag) => {
    const attrs = new Map();
    let cls = new Set();
    return {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      style: {},
      children: [],
      isConnected: true,
      parentElement: null,
      get className() {
        return [...cls].join(' ');
      },
      set className(val) {
        cls = new Set(String(val || '').split(/\s+/).filter(Boolean));
      },
      classList: {
        add: (...a) => a.forEach((x) => cls.add(x)),
        remove: (...a) => a.forEach((x) => cls.delete(x)),
        toggle: (x, f) => {
          const on = f === undefined ? !cls.has(x) : Boolean(f);
          if (on) cls.add(x);
          else cls.delete(x);
          return on;
        },
        contains: (x) => cls.has(x),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      appendChild(c) {
        c.parentElement = this;
        this.children.push(c);
        return c;
      },
      insertBefore(c) {
        return this.appendChild(c);
      },
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 100, top: 700, right: 600, bottom: 740, width: 500, height: 40 }),
      closest: () => null,
      attachShadow() {
        return this;
      },
      remove() {
        this.isConnected = false;
      },
    };
  };

  const footer = createEl('div');
  footer.className = 'agy-composer-footer';
  const left = createEl('div');
  const right = createEl('div');
  footer.appendChild(left);
  footer.appendChild(right);
  const body = createEl('body');
  body.appendChild(footer);

  let dockNotifications = 0;
  const timers = new Set();
  const win = {
    location: { protocol: 'http:', hostname: '127.0.0.1', pathname: '/c/conv-dock', origin: 'http://127.0.0.1:5123' },
    navigator: { language: 'zh-CN' },
    innerWidth: 1280,
    innerHeight: 800,
    __agAnnotatorBridge: {
      notifyDockChange: () => {
        dockNotifications += 1;
      },
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
  };
  win.window = win;
  win.self = win;
  win.top = win;
  const document = {
    readyState: 'complete',
    documentElement: createEl('html'),
    body,
    head: createEl('head'),
    createElement: createEl,
    querySelector: (sel) => (sel === '.agy-composer-footer' ? footer : null),
    querySelectorAll: (sel) => (sel === '.agy-composer-footer' ? [footer] : []),
    addEventListener() {},
    removeEventListener() {},
  };
  win.document = document;

  const sandbox = {
    window: win,
    document,
    navigator: win.navigator,
    localStorage: win.localStorage,
    location: win.location,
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

  try {
    vm.runInNewContext(overlay, sandbox);
    assert.ok(dockNotifications >= 1, 'mounting trigger button should call notifyDockChange');
    const countAfterMount = dockNotifications;
    win.__agentFinderCleanup();
    assert.ok(dockNotifications > countAfterMount, 'cleanup should call notifyDockChange');
  } finally {
    win.__agentFinderCleanup?.();
    for (const id of timers) clearInterval(id);
  }
});

test('overlay prefers window.__agentMarkBridge and decouples auto language fallback via agZhLang -> navigator.language', (t) => {
  const { overlay } = buildArtifacts();
  const storage = new Map();
  storage.set('agZhLang', 'zh');
  const timers = new Set();
  const markCalls = [];
  const legacyCalls = [];
  let markPanelOpen = true;

  const createEl = (tag) => {
    const attrs = new Map();
    let cls = new Set();
    return {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      style: {},
      children: [],
      isConnected: true,
      parentElement: null,
      get className() {
        return [...cls].join(' ');
      },
      set className(val) {
        cls = new Set(String(val || '').split(/\s+/).filter(Boolean));
      },
      classList: {
        add: (...a) => a.forEach((x) => cls.add(x)),
        remove: (...a) => a.forEach((x) => cls.delete(x)),
        toggle: (x, f) => {
          const on = f === undefined ? !cls.has(x) : Boolean(f);
          if (on) cls.add(x);
          else cls.delete(x);
          return on;
        },
        contains: (x) => cls.has(x),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      appendChild(c) {
        c.parentElement = this;
        this.children.push(c);
        return c;
      },
      insertBefore(c) {
        return this.appendChild(c);
      },
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 100, top: 700, right: 600, bottom: 740, width: 500, height: 40 }),
      closest: () => null,
      attachShadow() {
        return this;
      },
      remove() {
        this.isConnected = false;
      },
    };
  };

  const win = {
    location: { protocol: 'http:', hostname: '127.0.0.1', pathname: '/c/conv-mark-bridge', origin: 'http://127.0.0.1:5123' },
    navigator: { language: 'en-US' },
    innerWidth: 1280,
    innerHeight: 800,
    __agentMarkBridge: {
      isPanelOpen: () => markPanelOpen,
      addExternalNote: (payload) => {
        markCalls.push(payload);
        return true;
      },
      notifyDockChange: () => {
        markCalls.push('dock');
      },
    },
    __agAnnotatorBridge: {
      getLang: () => 'en',
      isPanelOpen: () => false,
      addExternalNote: (payload) => {
        legacyCalls.push(payload);
        return true;
      },
      notifyDockChange: () => {
        legacyCalls.push('dock');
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
  const body = createEl('body');
  const document = {
    readyState: 'complete',
    documentElement: createEl('html'),
    body,
    head: createEl('head'),
    createElement: createEl,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  win.document = document;

  const sandbox = {
    window: win,
    document,
    navigator: win.navigator,
    localStorage: win.localStorage,
    location: win.location,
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

  vm.runInNewContext(overlay, sandbox);
  // 1) auto 语言应优先读 agZhLang ('zh')，忽略 __agAnnotatorBridge.getLang() ('en')
  assert.equal(win.__agentFinderGetState().effectiveLang, 'zh');
  // 2) 清空 agZhLang 后回退 navigator.language ('en-US' -> 'en')
  storage.delete('agZhLang');
  assert.equal(win.__agentFinderGetState().effectiveLang, 'en');
  // 3) 显式 agentFinderLangMode 覆盖一切
  win.__agentFinderSetLangMode('zh');
  assert.equal(win.__agentFinderGetState().effectiveLang, 'zh');
  // 4) 优先检查 window.__agentMarkBridge.isPanelOpen() 避让时间轴
  const railHost = body.children.find((el) => el.getAttribute('data-ag-nav-rail') === '1');
  assert.ok(railHost);
  const railRoot = railHost.children.find((el) => el.classList.contains('nav-rail'));
  assert.equal(railRoot.classList.contains('is-hidden'), true, '应优先响应 window.__agentMarkBridge.isPanelOpen()');
  // 5) cleanup 通知 __agentMarkBridge
  win.__agentFinderCleanup();
  assert.ok(markCalls.includes('dock'), 'cleanup 应通知 window.__agentMarkBridge.notifyDockChange');
});
