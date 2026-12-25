/**
 * agent-finder · DeepSeek Harness Desktop (/Applications/DeepSeek Harness.app, dsh-app://app/)
 * standalone browser overlay entry.
 * Uses strictly isolated `window.__agentFinder*` globals, executes only on `dsh-app://app/`,
 * and marks all own root containers with `data-text-interaction-exclude="true"` to avoid
 * colliding with the host's built-in text selection / interaction layer.
 *
 * Built into `mac/bin/overlay.generated.mjs` by `tools/build.mjs`.
 */
(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof location === 'undefined') return;
  try {
    if (location.protocol !== 'dsh-app:' || location.hostname !== 'app') return;
  } catch {
    return;
  }

  const FINGERPRINT = window.__agentFinderRequestedFingerprint || '__BUILD_FINGERPRINT__';
  if (
    window.__agentFinderInstalled === true &&
    window.__agentFinderDocument === document &&
    window.__agentFinderFingerprint === FINGERPRINT
  ) {
    return;
  }

  if (typeof window.__agentFinderCleanup === 'function') {
    try {
      window.__agentFinderCleanup();
    } catch {}
  }

  window.__agentFinderInstalled = true;
  window.__agentFinderDocument = document;
  window.__agentFinderFingerprint = FINGERPRINT;

  /* __SEARCH_ENGINE_BODY__ */

  /* __FINDER_UI_BODY__ */

  const STORAGE_KEYS = {
    langMode: 'agentFinderLangMode',
    uiTheme: 'agentFinderUiTheme',
    railVisible: 'agentFinderRailVisible',
    enabled: 'agentFinderEnabled',
  };
  const VALID_THEMES = new Set(['apollo', 'mint', 'sky', 'glass']);
  const NON_MAIN_COMPOSER_SELECTOR =
    '[data-side-panel-composer], [data-testid="side-question-tab-content"], [data-testid="subagent-tab-composer"], [data-testid="voice-dock-composer"]';
  const UI_IGNORE_SELECTOR = '[data-ag-zh-ui="1"], [data-agent-finder-ui="1"], [data-agent-mark-ui="1"]';
  const RAW_HIDDEN_SELECTOR = '[data-agent-mark-raw-hidden="1"], [data-ag-annot-raw-hidden="1"]';
  const DSH_FOOTER_SELECTORS = [
    '[data-slot="conversation.composer.dock"]',
    '[data-composer-seat]',
  ];
  const DSH_CONV_ROOT_SELECTOR =
    '[data-conversation-scroll], [data-conversation-content], [data-chat-history], [data-chat-flow], main';
  const DSH_SIDEBAR_IGNORE_SELECTOR =
    'aside, nav, [role="navigation"], [data-sidebar], [data-testid*="sidebar"], [data-slot*="sidebar"]';
  const DSH_CONTENT_AREA_SELECTOR =
    '[data-conversation-scroll], [data-conversation-content], [data-chat-history], [data-chat-flow], [data-chat-turn], [data-chat-node-key], [data-text-interaction-source], [data-turn-transcript], [data-message-author-role], article';
  const DSH_SESSION_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;
  const NON_CONTAINER_TAGS = new Set([
    'BUTTON',
    'A',
    'INPUT',
    'TEXTAREA',
    'SELECT',
    'SVG',
    'PATH',
    'IMG',
    'LABEL',
    'FORM',
  ]);

  function loadPref(key) {
    try {
      return window.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  function savePref(key, value) {
    try {
      window.localStorage?.setItem(key, value);
    } catch {}
  }

  function normalizeLangMode(raw) {
    return raw === 'zh' || raw === 'en' ? raw : 'auto';
  }

  function normalizeTheme(raw) {
    return VALID_THEMES.has(raw) ? raw : 'apollo';
  }

  function getAnnotatorBridge() {
    try {
      return window.__agentMarkBridge || window.__agAnnotatorBridge || null;
    } catch {
      return null;
    }
  }

  function notifyExternalDockBridges() {
    try {
      const primary = window.__agentMarkBridge;
      const legacy = window.__agAnnotatorBridge;
      primary?.notifyDockChange?.();
      if (legacy && legacy !== primary) {
        legacy.notifyDockChange?.();
      }
    } catch {}
  }

  function resolveEffectiveLang(mode) {
    if (mode === 'zh' || mode === 'en') return mode;
    const sharedLang = loadPref('agZhLang');
    if (sharedLang === 'zh' || sharedLang === 'en') return sharedLang;
    try {
      const navLang = String(window.navigator?.language || '').toLowerCase();
      return navLang.startsWith('zh') ? 'zh' : 'en';
    } catch {
      return 'en';
    }
  }

  function resolveInitialTheme() {
    return normalizeTheme(loadPref(STORAGE_KEYS.uiTheme));
  }

  function parseCssColorLuma(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const m = raw.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return null;
    const alpha = m[4] !== undefined ? Number(m[4]) : 1;
    if (alpha < 0.2) return null;
    const r = Number(m[1]);
    const g = Number(m[2]);
    const b = Number(m[3]);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function detectDarkTheme() {
    try {
      const root = document.documentElement;
      if (root?.classList?.contains?.('dark')) return true;
      const body = document.body;
      if (body?.classList?.contains?.('dark')) return true;
      const themeAttr = String(
        root?.getAttribute?.('data-theme') ||
          root?.getAttribute?.('data-color-scheme') ||
          body?.getAttribute?.('data-theme') ||
          ''
      ).toLowerCase();
      if (themeAttr === 'dark') return true;
      if (themeAttr === 'light') return false;
      if (typeof window.getComputedStyle === 'function') {
        for (const el of [body, root]) {
          if (!el) continue;
          const luma = parseCssColorLuma(window.getComputedStyle(el)?.backgroundColor);
          if (luma !== null) return luma < 128;
        }
      }
      return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
    } catch {
      return false;
    }
  }

  function isValidSessionId(raw) {
    const val = String(raw || '').trim();
    return Boolean(val && DSH_SESSION_ID_RE.test(val) && !val.includes('..'));
  }

  function isSafeInternalDshHref(rawHref) {
    const href = String(rawHref || '').trim();
    if (!href) return false;
    if (href.startsWith('//')) return false;
    if (href.startsWith('/') || href.startsWith('#') || href.startsWith('?')) return true;
    if (/^dsh-app:\/\/app(?:\/[^\s]*|$|\?|#)/i.test(href)) return true;
    return false;
  }

  function isInSidebarOrIgnored(node) {
    if (!node || typeof node.closest !== 'function') return false;
    return Boolean(node.closest(UI_IGNORE_SELECTOR) || node.closest(DSH_SIDEBAR_IGNORE_SELECTOR));
  }

  function isInsideConversationContent(node) {
    if (!node || typeof node.closest !== 'function') return false;
    if (node.closest(DSH_CONTENT_AREA_SELECTOR)) return true;
    const mainEl = node.closest('main');
    if (mainEl && !node.closest(DSH_SIDEBAR_IGNORE_SELECTOR)) return true;
    return false;
  }

  function readSessionIdFromSearch(searchStr) {
    if (!searchStr || typeof URLSearchParams !== 'function') return null;
    try {
      const sp = new URLSearchParams(searchStr);
      for (const key of ['sessionId', 'session', 'conversationId', 'threadId', 'id']) {
        const val = String(sp.get(key) || '').trim();
        if (isValidSessionId(val)) return val;
      }
    } catch {}
    return null;
  }

  function readSessionIdAttr(el) {
    if (!el) return null;
    for (const attr of ['data-session-id', 'data-chat-session-id', 'data-conversation-id', 'data-thread-id']) {
      const val = String(el.getAttribute?.(attr) || '').trim();
      if (isValidSessionId(val)) return val;
    }
    return null;
  }

  function extractSessionIdFromPathLike(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    const clean = raw.replace(/^dsh-app:\/\/app/i, '').split('?')[0];
    const routeMatch = clean.match(
      /(?:^|\/)(?:sessions|session|conversations|conversation|threads|thread|c|s)\/([A-Za-z0-9._-]{4,128})(?:\/|$)/i
    );
    if (routeMatch && isValidSessionId(routeMatch[1])) {
      return routeMatch[1];
    }
    const directMatch = clean.match(/(?:^|\/)(session-[A-Za-z0-9._-]{4,120})(?:\/|$)/i);
    if (directMatch && isValidSessionId(directMatch[1])) {
      return directMatch[1];
    }
    return null;
  }

  function resolveConversationId() {
    // 1) Strictly prefer URL route (pathname / search / hash)
    try {
      const fromPath = extractSessionIdFromPathLike(String(window.location?.pathname || ''));
      if (fromPath) return fromPath;
      const fromSearch = readSessionIdFromSearch(String(window.location?.search || ''));
      if (fromSearch) return fromSearch;
      const hashStr = String(window.location?.hash || '').replace(/^#/, '');
      const fromHash = extractSessionIdFromPathLike(hashStr);
      if (fromHash) return fromHash;
      const hashQ = hashStr.indexOf('?');
      if (hashQ >= 0) {
        const fromHashSearch = readSessionIdFromSearch(hashStr.slice(hashQ));
        if (fromHashSearch) return fromHashSearch;
      }
    } catch {}

    // 2) Scoped strictly to main conversation content containers (never sidebar/nav or full-document query)
    try {
      const containers = document.querySelectorAll?.(DSH_CONV_ROOT_SELECTOR) || [];
      for (const container of containers) {
        if (!container || isInSidebarOrIgnored(container)) continue;
        const directId = readSessionIdAttr(container);
        if (directId) return directId;
        const nested =
          container.querySelectorAll?.(
            '[data-session-id], [data-chat-session-id], [data-conversation-id], [data-thread-id]'
          ) || [];
        for (const el of nested) {
          if (!el || isInSidebarOrIgnored(el)) continue;
          const nestedId = readSessionIdAttr(el);
          if (nestedId) return nestedId;
        }
      }
    } catch {}

    // 3) Fallback only to explicitly active/current navigation item with safe internal href
    try {
      const activeNodes =
        document.querySelectorAll?.(
          'a[aria-current="page"][href], [data-active="true"][data-session-id], [data-selected="true"][data-session-id], [data-active="true"] a[href]'
        ) || [];
      for (const node of activeNodes) {
        if (node.closest?.(UI_IGNORE_SELECTOR) || isInsideConversationContent(node)) continue;
        const sid = String(node.getAttribute?.('data-session-id') || '').trim();
        if (isValidSessionId(sid)) return sid;
        const href = String(node.getAttribute?.('href') || '');
        if (!isSafeInternalDshHref(href)) continue;
        const fromHref = extractSessionIdFromPathLike(href);
        if (fromHref) return fromHref;
      }
    } catch {}

    return null;
  }

  function hasMainComposer() {
    try {
      for (const sel of DSH_FOOTER_SELECTORS) {
        const els = document.querySelectorAll?.(sel) || [];
        for (const el of els) {
          if (el && !el.closest?.(NON_MAIN_COMPOSER_SELECTOR) && !el.closest?.(UI_IGNORE_SELECTOR)) return true;
        }
      }
      return Boolean(
        document.querySelector?.(
          '[data-conversation-scroll], [data-conversation-content], [data-chat-history], [data-chat-flow], [data-chat-turn], main, textarea, [contenteditable="true"]'
        )
      );
    } catch {
      return false;
    }
  }

  function findDshComposerFooter({ isVisible, nonMainSelector }) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    let fallback = null;
    for (const sel of DSH_FOOTER_SELECTORS) {
      let candidates = [];
      try {
        candidates = Array.from(document.querySelectorAll(sel));
      } catch {
        candidates = [];
      }
      for (const el of candidates) {
        if (!el || el.closest?.(nonMainSelector) || el.closest?.(UI_IGNORE_SELECTOR)) continue;
        if (typeof isVisible === 'function' ? isVisible(el) : true) return el;
        if (!fallback) fallback = el;
      }
    }
    return fallback;
  }

  function resolveDshDockContainer(footer, { isPluginDockChild, getElementChildren, nonMainSelector }) {
    if (!footer) return null;
    try {
      const innerDock =
        footer.matches?.('[data-slot="conversation.composer.dock"]')
          ? footer.querySelector?.('[data-composer-seat]') || footer
          : footer.querySelector?.('[data-slot="conversation.composer.dock"]') || footer;
      const target =
        innerDock && !innerDock.closest?.(nonMainSelector) && !innerDock.closest?.(UI_IGNORE_SELECTOR)
          ? innerDock
          : footer;

      const explicitBar = target.querySelector?.(
        '[data-composer-trailing-controls], [data-composer-actions], [data-composer-controls], [role="toolbar"]'
      );
      if (explicitBar && !explicitBar.closest?.(nonMainSelector) && !explicitBar.closest?.(UI_IGNORE_SELECTOR)) {
        return explicitBar;
      }

      const nativeKids = getElementChildren(target).filter((c) => !isPluginDockChild(c));
      if (nativeKids.length >= 2) {
        const last = nativeKids[nativeKids.length - 1];
        const tag = String(last?.tagName || '').toUpperCase();
        if (last && !NON_CONTAINER_TAGS.has(tag)) {
          return last;
        }
      }
      return target;
    } catch {
      return footer;
    }
  }

  function classifyRoleToken(raw) {
    const val = String(raw || '').trim().toLowerCase();
    if (!val) return null;
    if (
      val === 'reasoning' ||
      val === 'thinking' ||
      val === 'tool' ||
      val === 'tool-call' ||
      val === 'tool-result' ||
      val === 'tool_call' ||
      val === 'tool_result' ||
      val === 'system' ||
      val === 'status' ||
      val === 'compact-checkpoint' ||
      val.includes('reasoning') ||
      val.includes('thinking') ||
      val.includes('tool-call') ||
      val.includes('tool_call') ||
      val.includes('tool-result') ||
      val.includes('tool_result')
    ) {
      return 'skip';
    }
    if (
      val === 'user' ||
      val === 'human' ||
      val.startsWith('user-') ||
      val.startsWith('user_') ||
      val.startsWith('user/') ||
      val.includes('user-message') ||
      val.includes('user_message') ||
      val.includes('user-turn') ||
      val.includes('user_turn')
    ) {
      return 'user';
    }
    if (
      val === 'assistant' ||
      val === 'agent' ||
      val === 'model' ||
      val.startsWith('assistant-') ||
      val.startsWith('assistant_') ||
      val.startsWith('assistant/') ||
      val.includes('assistant-message') ||
      val.includes('assistant_message') ||
      val.includes('assistant-turn') ||
      val.includes('assistant_turn') ||
      val.includes('assistant-text')
    ) {
      return 'assistant';
    }
    return null;
  }

  function inferRoleFromDshNode(el) {
    if (!el) return null;
    const directAttrs = [
      'data-chat-flow-kind',
      'data-text-interaction-source',
      'data-chat-turn',
      'data-message-author-role',
      'data-role',
    ];
    for (const attr of directAttrs) {
      const cls = classifyRoleToken(el.getAttribute?.(attr));
      if (cls === 'skip') return null;
      if (cls === 'user' || cls === 'assistant') return cls;
    }

    const nodeKey = String(el.getAttribute?.('data-chat-node-key') || '').toLowerCase();
    if (nodeKey) {
      const keyCls = classifyRoleToken(nodeKey);
      if (keyCls === 'skip') return null;
      if (keyCls === 'user' || keyCls === 'assistant') return keyCls;
      if (/(?:^|[:/_-])user(?:$|[:/_-])/.test(nodeKey)) return 'user';
      if (/(?:^|[:/_-])(?:assistant|agent)(?:$|[:/_-])/.test(nodeKey)) return 'assistant';
    }

    // Walk up to enclosing flow / turn / node-key wrapper when leaf carries a generic value
    const flowParent = el.parentElement?.closest?.('[data-chat-flow-kind], [data-chat-node-key], [data-chat-turn]');
    if (flowParent && flowParent !== el) {
      return inferRoleFromDshNode(flowParent);
    }

    return null;
  }

  function hasExcludedFlowAncestor(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const kind = cur.getAttribute?.('data-chat-flow-kind');
      if (kind && classifyRoleToken(kind) === 'skip') return true;
      const src = cur.getAttribute?.('data-text-interaction-source');
      if (src && classifyRoleToken(src) === 'skip') return true;
      if (cur.matches?.('[data-chat-history], [data-conversation-content], [data-conversation-scroll]')) break;
      cur = cur.parentElement;
    }
    return false;
  }

  function collectDshMessageElements() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
    const scope =
      document.querySelector?.('[data-chat-history]') ||
      document.querySelector?.('[data-conversation-content]') ||
      document.querySelector?.('[data-conversation-scroll]') ||
      document;

    const entries = [];
    const seenEls = new Set();

    const isNestedWithSeen = (el) => {
      for (const prev of seenEls) {
        if (prev === el || prev.contains?.(el) || el.contains?.(prev)) return true;
      }
      return false;
    };

    const addBySelector = (selector, fixedRole = null) => {
      let els = [];
      try {
        els = Array.from(scope.querySelectorAll(selector));
      } catch {
        els = [];
      }
      for (const el of els) {
        if (!el || seenEls.has(el)) continue;
        if (el.closest?.(UI_IGNORE_SELECTOR) || el.closest?.(RAW_HIDDEN_SELECTOR)) continue;
        if (hasExcludedFlowAncestor(el)) continue;
        if (isNestedWithSeen(el)) continue;
        const role = fixedRole || inferRoleFromDshNode(el);
        if (role !== 'user' && role !== 'assistant') continue;
        seenEls.add(el);
        entries.push({ el, role });
      }
    };

    // Priority 1: Leaf selectable message sources in DSH
    addBySelector('[data-text-interaction-source]', null);
    // Priority 2: Explicit flow-kind nodes not already covered by a leaf source
    addBySelector('[data-chat-flow-kind]', null);
    // Priority 3: Keyed chat nodes not already covered
    addBySelector('[data-chat-node-key]', null);
    // Priority 4: Turn wrappers not already covered
    addBySelector('[data-chat-turn]', null);
    // Priority 5: Generic role attribute fallback
    addBySelector('[data-message-author-role="user"]', 'user');
    addBySelector('[data-message-author-role="assistant"]', 'assistant');

    if (entries.length > 1) {
      entries.sort((a, b) => {
        if (a.el === b.el) return 0;
        if (typeof a.el.compareDocumentPosition === 'function') {
          const pos = a.el.compareDocumentPosition(b.el);
          if (pos & 2) return 1;
          if (pos & 4) return -1;
        }
        return 0;
      });
    }

    return entries;
  }

  function matchesSafeInternalDshHref(rawHref, convId) {
    if (!isSafeInternalDshHref(rawHref)) return false;
    const normalized = String(rawHref).trim().replace(/^dsh-app:\/\/app/i, '');
    const escaped = convId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`/${escaped}(?:$|[?#])`).test(normalized)) return true;
    if (new RegExp(`[?&#](?:sessionId|session|conversationId|threadId|id)=${escaped}(?:$|[&#])`, 'i').test(normalized)) {
      return true;
    }
    return false;
  }

  function hasUnsafeAnchorHref(node) {
    if (!node) return false;
    const checkAnchor = (el) => {
      if (!el) return false;
      const hasHref = el.tagName === 'A' || el.hasAttribute?.('href');
      if (!hasHref) return false;
      const href = String(el.getAttribute?.('href') || '').trim();
      if (!href) return false;
      return !isSafeInternalDshHref(href);
    };
    if (checkAnchor(node)) return true;
    const enclosingAnchor = node.closest?.('a[href]');
    if (enclosingAnchor && checkAnchor(enclosingAnchor)) return true;
    return false;
  }

  function openDshConversation(item) {
    const convId = String(item?.convId || item?.conversationId || '').trim();
    if (!isValidSessionId(convId)) {
      return { navigated: false };
    }

    // 1) Try clicking a matching sidebar / navigation item (never inside conversation content, never external href)
    try {
      const candidates = Array.from(
        document.querySelectorAll?.(
          'a[href], [data-session-id], [data-chat-session-id], [data-conversation-id], [data-thread-id], button[data-testid], [role="button"][data-session-id]'
        ) || []
      );
      const sidebarCandidates = [];
      const otherSafeCandidates = [];
      for (const node of candidates) {
        if (!node || node.closest?.(UI_IGNORE_SELECTOR)) continue;
        if (isInsideConversationContent(node)) continue;
        if (hasUnsafeAnchorHref(node)) continue;
        if (node.closest?.(DSH_SIDEBAR_IGNORE_SELECTOR)) {
          sidebarCandidates.push(node);
        } else {
          otherSafeCandidates.push(node);
        }
      }

      const UNSAFE_ACTION_RE =
        /(?:^|[^a-z])(?:archive|delete|remove|trash|rename|pin|unpin|more|menu|options|close|copy|share|export|edit|mute|hide)(?:$|[^a-z])/i;
      const escapedConvId = convId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const exactTestIdRe = new RegExp(`(?:^|[:/\\s_-])${escapedConvId}(?:$|[:/\\s])`);

      for (const node of [...sidebarCandidates, ...otherSafeCandidates]) {
        const href = String(node.getAttribute?.('href') || '');
        const sid = String(node.getAttribute?.('data-session-id') || '');
        const csid = String(node.getAttribute?.('data-chat-session-id') || '');
        const cid = String(node.getAttribute?.('data-conversation-id') || '');
        const tid = String(node.getAttribute?.('data-thread-id') || '');
        const testId = String(node.getAttribute?.('data-testid') || '');
        const ariaLabel = String(node.getAttribute?.('aria-label') || '');
        if ((testId && UNSAFE_ACTION_RE.test(testId)) || (ariaLabel && UNSAFE_ACTION_RE.test(ariaLabel))) {
          continue;
        }
        const isDirectMatch =
          sid === convId ||
          csid === convId ||
          cid === convId ||
          tid === convId ||
          (href && matchesSafeInternalDshHref(href, convId)) ||
          (testId && exactTestIdRe.test(testId));
        if (isDirectMatch && typeof node.click === 'function') {
          node.click();
          return { navigated: true, method: 'sidebar-click' };
        }
      }
    } catch {}

    // 2) Fallback: SPA route switch if current pathname or hash follows a recognizable session route pattern
    try {
      const pathname = String(window.location?.pathname || '');
      const pathMatch = pathname.match(/^(\/(?:sessions|session|conversations|conversation|threads|thread|c|s)\/)[A-Za-z0-9._-]+(\/.*)?$/i);
      if (pathMatch && typeof window.history?.pushState === 'function') {
        const nextUrl = `${pathMatch[1]}${encodeURIComponent(convId)}`;
        window.history.pushState(null, '', nextUrl);
        if (typeof PopStateEvent === 'function') {
          window.dispatchEvent?.(new PopStateEvent('popstate'));
        } else {
          window.dispatchEvent?.({ type: 'popstate' });
        }
        return { navigated: true, method: 'history-push' };
      }

      const hash = String(window.location?.hash || '');
      const hashMatch = hash.match(/^(#\/?(?:sessions|session|conversations|conversation|threads|thread|c|s)\/)[A-Za-z0-9._-]+(\/.*)?$/i);
      if (hashMatch) {
        window.location.hash = `${hashMatch[1]}${encodeURIComponent(convId)}`;
        return { navigated: true, method: 'hash-route' };
      }
    } catch {}

    return { navigated: false };
  }

  function makeDocToken() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch {}
    return `af_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  }

  const docToken = makeDocToken();
  let enabled = loadPref(STORAGE_KEYS.enabled) !== '0';
  let langMode = normalizeLangMode(loadPref(STORAGE_KEYS.langMode));
  let uiTheme = resolveInitialTheme();
  let railVisible = loadPref(STORAGE_KEYS.railVisible) !== '0';
  let controller = null;
  let observer = null;
  let maintenanceTimer = null;

  function setEnabled(next, persist = true) {
    enabled = Boolean(next);
    if (persist) savePref(STORAGE_KEYS.enabled, enabled ? '1' : '0');
    controller?.setEnabled?.(enabled);
  }

  function setLangMode(next, persist = true) {
    langMode = normalizeLangMode(next);
    if (persist) savePref(STORAGE_KEYS.langMode, langMode);
    controller?.setLangMode?.(langMode, false);
  }

  function setUiTheme(next, persist = true) {
    uiTheme = normalizeTheme(next);
    if (persist) savePref(STORAGE_KEYS.uiTheme, uiTheme);
    controller?.setUiTheme?.(uiTheme, false);
  }

  function setRailVisible(next, persist = true) {
    railVisible = Boolean(next);
    if (persist) savePref(STORAGE_KEYS.railVisible, railVisible ? '1' : '0');
    controller?.setRailVisible?.(railVisible, false);
  }

  function onStorageSync(e) {
    if (!e || !e.key) return;
    if (e.key === STORAGE_KEYS.enabled) {
      const next = e.newValue !== '0';
      if (next !== enabled) setEnabled(next, false);
    } else if (e.key === STORAGE_KEYS.langMode) {
      const next = normalizeLangMode(e.newValue);
      if (next !== langMode) setLangMode(next, false);
    } else if (e.key === STORAGE_KEYS.uiTheme) {
      const next = normalizeTheme(e.newValue);
      if (next !== uiTheme) setUiTheme(next, false);
    } else if (e.key === STORAGE_KEYS.railVisible) {
      const next = e.newValue !== '0';
      if (next !== railVisible) setRailVisible(next, false);
    } else if (e.key === 'agZhLang' && langMode === 'auto') {
      controller?.setLang?.(resolveEffectiveLang('auto'));
    }
  }

  const dshHostAdapter = {
    isAllowedWindow: () => {
      try {
        return location.protocol === 'dsh-app:' && location.hostname === 'app';
      } catch {
        return false;
      }
    },
    extraRootAttrs: {
      'data-text-interaction-exclude': 'true',
    },
    userMsgSelector: '[data-chat-flow-kind="user"], [data-chat-turn="user"], [data-text-interaction-source="user"]',
    aiMsgSelector:
      '[data-chat-flow-kind="assistant"], [data-chat-turn="assistant"], [data-text-interaction-source="assistant"]',
    conversationRootSelector: DSH_CONV_ROOT_SELECTOR,
    nonMainComposerSelector: NON_MAIN_COMPOSER_SELECTOR,
    fallbackFloatWhenNoFooter: true,
    findComposerFooter: findDshComposerFooter,
    resolveDockContainer: resolveDshDockContainer,
    collectMessageElements: collectDshMessageElements,
    openConversation: openDshConversation,
  };

  function start() {
    if (typeof createDesktopNavigatorController === 'function') {
      controller = createDesktopNavigatorController({
        detectDarkTheme,
        getLang: () => resolveEffectiveLang(langMode),
        getLangMode: () => langMode,
        setLangMode: (mode) => setLangMode(mode, true),
        getUiTheme: () => uiTheme,
        setUiTheme: (theme) => setUiTheme(theme, true),
        getRailVisible: () => railVisible,
        setRailVisible: (visible) => setRailVisible(visible, true),
        isEnabled: enabled,
        isAnnotatorPanelOpen: () => Boolean(getAnnotatorBridge()?.isPanelOpen?.()),
        canAnnotate: () => typeof getAnnotatorBridge()?.addExternalNote === 'function',
        addToAnnotator: (payload) => Boolean(getAnnotatorBridge()?.addExternalNote?.(payload)),
        getConversationId: () => resolveConversationId() || '__default__',
        onTriggerChange: () => {
          notifyExternalDockBridges();
        },
        hostAdapter: dshHostAdapter,
      });
      controller.start();
    }

    window.__agentFinderReadPageContext = () => ({
      conversationId: resolveConversationId(),
      hasComposer: hasMainComposer(),
      enabled,
      docToken,
      historyRevision: controller?.getHistoryRevision?.() || '',
      currentHistoryRevision: controller?.getCurrentHistoryRevision?.() || '',
    });

    window.__agentFinderUpdate = (snapshot, token) => {
      if (token !== docToken || !snapshot || typeof snapshot !== 'object') return false;
      const pageConvId = resolveConversationId();
      if ((snapshot.conversationId ?? null) !== pageConvId) return false;
      if (snapshot.projectHistory) {
        controller?.updateProjectHistory?.(snapshot.projectHistory);
      }
      return true;
    };

    window.__agentFinderSetEnabled = (next) => setEnabled(next, true);
    window.__agentFinderSetUiTheme = (next) => setUiTheme(next, true);
    window.__agentFinderSetLangMode = (next) => setLangMode(next, true);
    window.__agentFinderSetRailVisible = (next) => setRailVisible(next, true);
    window.__agentFinderGetState = () => ({
      enabled,
      langMode,
      effectiveLang: resolveEffectiveLang(langMode),
      uiTheme,
      railVisible,
      fingerprint: FINGERPRINT,
      conversationId: resolveConversationId(),
      host: 'dsh',
    });

    if (typeof MutationObserver === 'function' && document.documentElement) {
      observer = new MutationObserver((mutations) => {
        controller?.onDomMutations?.(mutations);
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }

    maintenanceTimer = setInterval(() => {
      try {
        controller?.syncTheme?.();
        controller?.syncLayout?.();
        if (langMode === 'auto') {
          controller?.setLang?.(resolveEffectiveLang('auto'));
        }
      } catch {}
    }, 2500);

    window.addEventListener?.('storage', onStorageSync);
  }

  window.__agentFinderCleanup = () => {
    try {
      observer?.disconnect?.();
    } catch {}
    observer = null;
    if (maintenanceTimer) {
      clearInterval(maintenanceTimer);
      maintenanceTimer = null;
    }
    try {
      window.removeEventListener?.('DOMContentLoaded', start);
      window.removeEventListener?.('storage', onStorageSync);
      controller?.cleanup?.();
      notifyExternalDockBridges();
    } catch {}
    controller = null;
    delete window.__agentFinderInstalled;
    delete window.__agentFinderDocument;
    delete window.__agentFinderFingerprint;
    delete window.__agentFinderReadPageContext;
    delete window.__agentFinderUpdate;
    delete window.__agentFinderSetEnabled;
    delete window.__agentFinderSetUiTheme;
    delete window.__agentFinderSetLangMode;
    delete window.__agentFinderSetRailVisible;
    delete window.__agentFinderGetState;
    delete window.__agentFinderCleanup;
  };

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
