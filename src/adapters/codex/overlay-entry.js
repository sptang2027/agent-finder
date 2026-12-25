/**
 * agent-finder · Codex Desktop (/Applications/ChatGPT.app, app://-/) standalone browser overlay entry.
 * Uses strictly isolated `window.__agentFinder*` globals and executes only on `app://-/`.
 *
 * Built into `mac/bin/overlay.generated.mjs` by `tools/build.mjs`.
 */
(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof location === 'undefined') return;
  try {
    if (location.protocol !== 'app:' || location.hostname !== '-') return;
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
  const CODEX_FOOTER_SELECTORS = [
    '[data-composer-footer-responsive]',
    '[data-composer-trailing-controls]',
    '[data-thread-scroll-footer]',
  ];
  const CODEX_SIDEBAR_IGNORE_SELECTOR =
    'aside, nav, [role="navigation"], [data-sidebar], [data-testid*="sidebar"], [data-slot*="sidebar"]';
  const CODEX_CONTENT_AREA_SELECTOR =
    '[data-turn-transcript], [data-transcript-key], [data-conversation-content], [data-conversation-scroll], [data-chat-history], [data-chat-flow], [data-user-message-bubble], [data-markdown-text-style="assistant-message"], [data-message-author-role], article';
  const CODEX_MAIN_CONTAINER_SELECTOR =
    '[data-turn-transcript], [data-transcript-key], [data-conversation-content], [data-chat-history], main';
  const CODEX_THREAD_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;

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

  function isValidThreadId(raw) {
    const val = String(raw || '').trim();
    return Boolean(val && CODEX_THREAD_ID_RE.test(val) && !val.includes('..'));
  }

  function isSafeInternalCodexHref(rawHref) {
    const href = String(rawHref || '').trim();
    if (!href) return false;
    if (href.startsWith('//')) return false;
    if (href.startsWith('/') || href.startsWith('#') || href.startsWith('?')) return true;
    if (/^app:\/\/-(?:\/[^\s]*|$|\?|#)/i.test(href)) return true;
    return false;
  }

  function isInSidebarOrIgnored(node) {
    if (!node || typeof node.closest !== 'function') return false;
    return Boolean(node.closest(UI_IGNORE_SELECTOR) || node.closest(CODEX_SIDEBAR_IGNORE_SELECTOR));
  }

  function isInsideConversationContent(node) {
    if (!node || typeof node.closest !== 'function') return false;
    if (node.closest(CODEX_CONTENT_AREA_SELECTOR)) return true;
    const mainEl = node.closest('main');
    if (mainEl && !node.closest(CODEX_SIDEBAR_IGNORE_SELECTOR)) return true;
    return false;
  }

  function readThreadIdFromSearch(searchStr) {
    if (!searchStr || typeof URLSearchParams !== 'function') return null;
    try {
      const sp = new URLSearchParams(searchStr);
      for (const key of ['threadId', 'thread', 'conversationId', 'id']) {
        const val = String(sp.get(key) || '').trim();
        if (isValidThreadId(val)) return val;
      }
    } catch {}
    return null;
  }

  function readThreadIdAttr(el) {
    if (!el) return null;
    for (const attr of ['data-thread-id', 'data-conversation-id', 'data-session-id']) {
      const val = String(el.getAttribute?.(attr) || '').trim();
      if (isValidThreadId(val)) return val;
    }
    return null;
  }

  function extractThreadIdFromPathLike(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    const clean = raw.replace(/^app:\/\/-/i, '').split('?')[0];
    const match = clean.match(/(?:^|\/)(?:local|threads|thread|t|c)\/([A-Za-z0-9._-]{4,128})(?:\/|$)/i);
    if (match && isValidThreadId(match[1])) {
      return match[1];
    }
    return null;
  }

  function resolveConversationId() {
    // 1) Strictly prefer URL route (pathname / search / hash)
    try {
      const fromPath = extractThreadIdFromPathLike(String(window.location?.pathname || ''));
      if (fromPath) return fromPath;
      const fromSearch = readThreadIdFromSearch(String(window.location?.search || ''));
      if (fromSearch) return fromSearch;
      const hashStr = String(window.location?.hash || '').replace(/^#/, '');
      const fromHash = extractThreadIdFromPathLike(hashStr);
      if (fromHash) return fromHash;
      const hashQ = hashStr.indexOf('?');
      if (hashQ >= 0) {
        const fromHashSearch = readThreadIdFromSearch(hashStr.slice(hashQ));
        if (fromHashSearch) return fromHashSearch;
      }
    } catch {}

    // 2) Scoped strictly to main conversation content containers (never sidebar/nav or full-document query)
    try {
      const containers = document.querySelectorAll?.(CODEX_MAIN_CONTAINER_SELECTOR) || [];
      for (const container of containers) {
        if (!container || isInSidebarOrIgnored(container)) continue;
        const directId = readThreadIdAttr(container);
        if (directId) return directId;
        const nested =
          container.querySelectorAll?.('[data-thread-id], [data-conversation-id], [data-session-id]') || [];
        for (const el of nested) {
          if (!el || isInSidebarOrIgnored(el)) continue;
          const nestedId = readThreadIdAttr(el);
          if (nestedId) return nestedId;
        }
      }
    } catch {}

    // 3) Fallback only to explicitly active/current navigation item with safe internal href
    try {
      const activeLinks = document.querySelectorAll?.('a[aria-current="page"][href], [data-active="true"] a[href]') || [];
      for (const a of activeLinks) {
        if (a.closest?.(UI_IGNORE_SELECTOR) || isInsideConversationContent(a)) continue;
        const href = String(a.getAttribute?.('href') || '');
        if (!isSafeInternalCodexHref(href)) continue;
        const fromHref = extractThreadIdFromPathLike(href);
        if (fromHref) return fromHref;
      }
    } catch {}

    return null;
  }

  function hasMainComposer() {
    try {
      for (const sel of CODEX_FOOTER_SELECTORS) {
        const els = document.querySelectorAll?.(sel) || [];
        for (const el of els) {
          if (el && !el.closest?.(NON_MAIN_COMPOSER_SELECTOR)) return true;
        }
      }
      return Boolean(
        document.querySelector?.(
          '[data-turn-transcript], [data-transcript-key], [data-user-message-bubble], [data-markdown-text-style="assistant-message"], main, textarea, [contenteditable="true"]'
        )
      );
    } catch {
      return false;
    }
  }

  function findCodexComposerFooter({ isVisible, nonMainSelector }) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    let fallback = null;
    for (const sel of CODEX_FOOTER_SELECTORS) {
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

  function resolveCodexDockContainer(footer, { isPluginDockChild, getElementChildren, nonMainSelector }) {
    if (!footer) return null;
    try {
      if (footer.matches?.('[data-composer-trailing-controls]')) return footer;
      const trailing = footer.querySelector?.('[data-composer-trailing-controls]');
      if (trailing && !trailing.closest?.(nonMainSelector) && !trailing.closest?.(UI_IGNORE_SELECTOR)) {
        return trailing;
      }
      const responsive = footer.matches?.('[data-composer-footer-responsive]')
        ? footer
        : footer.querySelector?.('[data-composer-footer-responsive]');
      const target = responsive && !responsive.closest?.(nonMainSelector) ? responsive : footer;
      const nativeKids = getElementChildren(target).filter((c) => !isPluginDockChild(c));
      if (nativeKids.length >= 2) {
        return nativeKids[nativeKids.length - 1];
      }
      return target;
    } catch {
      return footer;
    }
  }

  function inferRoleFromTranscriptNode(el) {
    if (!el) return null;
    const roleAttr = String(
      el.getAttribute?.('data-message-author-role') ||
        el.getAttribute?.('data-turn-role') ||
        el.getAttribute?.('data-role') ||
        ''
    )
      .trim()
      .toLowerCase();
    if (roleAttr === 'user') return 'user';
    if (roleAttr === 'assistant' || roleAttr === 'agent') return 'assistant';
    const keyAttr = String(el.getAttribute?.('data-transcript-key') || '').toLowerCase();
    if (keyAttr.includes('user')) return 'user';
    if (keyAttr.includes('assistant') || keyAttr.includes('agent')) return 'assistant';
    return null;
  }

  function collectCodexMessageElements() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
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
        els = Array.from(document.querySelectorAll(selector));
      } catch {
        els = [];
      }
      for (const el of els) {
        if (!el || seenEls.has(el)) continue;
        if (el.closest?.(UI_IGNORE_SELECTOR) || el.closest?.(RAW_HIDDEN_SELECTOR)) continue;
        if (isNestedWithSeen(el)) continue;
        const role = fixedRole || inferRoleFromTranscriptNode(el);
        if (!role) continue;
        seenEls.add(el);
        entries.push({ el, role });
      }
    };

    // Priority 1: Explicit Codex user bubble & assistant markdown blocks
    addBySelector('[data-user-message-bubble]', 'user');
    addBySelector('[data-markdown-text-style="assistant-message"]', 'assistant');

    // Priority 2: Role-tagged message elements not already captured above
    addBySelector('[data-message-author-role="user"]', 'user');
    addBySelector('[data-message-author-role="assistant"]', 'assistant');

    // Priority 3: Generic transcript wrappers that did not contain any specific bubble above
    addBySelector('[data-turn-transcript], [data-transcript-key]', null);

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

  function matchesSafeInternalCodexHref(rawHref, convId) {
    if (!isSafeInternalCodexHref(rawHref)) return false;
    const normalized = String(rawHref).trim().replace(/^app:\/\/-/i, '');
    const escaped = convId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`/${escaped}(?:$|[?#])`).test(normalized)) return true;
    if (new RegExp(`[?&#](?:threadId|thread|conversationId|id)=${escaped}(?:$|[&#])`, 'i').test(normalized)) {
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
      return !isSafeInternalCodexHref(href);
    };
    if (checkAnchor(node)) return true;
    const enclosingAnchor = node.closest?.('a[href]');
    if (enclosingAnchor && checkAnchor(enclosingAnchor)) return true;
    return false;
  }

  function openCodexConversation(item) {
    const convId = String(item?.convId || item?.conversationId || '').trim();
    if (!isValidThreadId(convId)) {
      return { navigated: false };
    }

    // 1) Try matching a sidebar / navigation link or button (never inside conversation content, never external href)
    try {
      const candidates = Array.from(
        document.querySelectorAll?.(
          'a[href], [data-thread-id], [data-conversation-id], button[data-testid], [role="button"][data-thread-id]'
        ) || []
      );
      const sidebarCandidates = [];
      const otherSafeCandidates = [];
      for (const node of candidates) {
        if (!node || node.closest?.(UI_IGNORE_SELECTOR)) continue;
        if (isInsideConversationContent(node)) continue;
        if (hasUnsafeAnchorHref(node)) continue;
        if (node.closest?.(CODEX_SIDEBAR_IGNORE_SELECTOR)) {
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
        const tid = String(node.getAttribute?.('data-thread-id') || '');
        const cid = String(node.getAttribute?.('data-conversation-id') || '');
        const testId = String(node.getAttribute?.('data-testid') || '');
        const ariaLabel = String(node.getAttribute?.('aria-label') || '');
        if ((testId && UNSAFE_ACTION_RE.test(testId)) || (ariaLabel && UNSAFE_ACTION_RE.test(ariaLabel))) {
          continue;
        }
        const isDirectMatch =
          tid === convId ||
          cid === convId ||
          (href && matchesSafeInternalCodexHref(href, convId)) ||
          (testId && exactTestIdRe.test(testId));
        if (isDirectMatch && typeof node.click === 'function') {
          node.click();
          return { navigated: true, method: 'sidebar-click' };
        }
      }
    } catch {}

    // 2) Fallback: SPA route switch if current pathname or hash follows a recognizable thread route pattern
    try {
      const pathname = String(window.location?.pathname || '');
      const pathMatch = pathname.match(/^(\/(?:local|threads|thread|t|c)\/)[A-Za-z0-9._-]+(\/.*)?$/i);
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
      const hashMatch = hash.match(/^(#\/?(?:local|threads|thread|t|c)\/)[A-Za-z0-9._-]+(\/.*)?$/i);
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

  const codexHostAdapter = {
    isAllowedWindow: () => {
      try {
        return location.protocol === 'app:' && location.hostname === '-';
      } catch {
        return false;
      }
    },
    userMsgSelector: '[data-user-message-bubble], [data-message-author-role="user"]',
    aiMsgSelector: '[data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"]',
    conversationRootSelector: '[data-turn-transcript], [data-transcript-key], main',
    nonMainComposerSelector: NON_MAIN_COMPOSER_SELECTOR,
    fallbackFloatWhenNoFooter: true,
    findComposerFooter: findCodexComposerFooter,
    resolveDockContainer: resolveCodexDockContainer,
    collectMessageElements: collectCodexMessageElements,
    openConversation: openCodexConversation,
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
        hostAdapter: codexHostAdapter,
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
      host: 'codex',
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
