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
  const CODEX_UTILITY_RAIL_SELECTOR = '[data-composer-utility-rail], [data-composer-rail-placement="above"]';
  const CODEX_SIDEBAR_IGNORE_SELECTOR =
    'aside, nav, [role="navigation"], [data-sidebar], [data-testid*="sidebar"], [data-slot*="sidebar"]';
  const CODEX_CONTENT_AREA_SELECTOR =
    '[data-mcp-app-scroll-host="true"], main[data-app-shell-main-surface], [data-turn-transcript], [data-transcript-key], [data-conversation-content], [data-conversation-scroll], [data-chat-history], [data-chat-flow], [data-user-message-bubble], [data-markdown-text-style="assistant-message"], [data-message-author-role], article';
  const CODEX_MAIN_CONTAINER_SELECTOR =
    '[data-mcp-app-scroll-host="true"], main[data-app-shell-main-surface], [data-turn-transcript], [data-transcript-key], [data-conversation-content], [data-chat-history], main';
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
    if (
      node.closest(CODEX_SIDEBAR_IGNORE_SELECTOR) ||
      node.closest('[data-app-action-sidebar-thread-row], [data-app-action-sidebar-thread-id], [data-sidebar-archive-thread-id]')
    ) {
      return false;
    }
    if (node.closest(CODEX_CONTENT_AREA_SELECTOR)) return true;
    const mainEl = node.closest('main');
    if (mainEl) return true;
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

  function hasDocumentLayout() {
    try {
      const bodyRect = document.body?.getBoundingClientRect?.();
      if (bodyRect && (bodyRect.width > 0 || bodyRect.height > 0)) return true;
      const htmlRect = document.documentElement?.getBoundingClientRect?.();
      return Boolean(htmlRect && (htmlRect.width > 0 || htmlRect.height > 0));
    } catch {
      return false;
    }
  }

  function isElVisible(el) {
    if (!el || el.nodeType !== 1 || el.isConnected === false) return false;
    let elIsContents = false;
    const inlineDisp = String(el.style?.display || '').trim().toLowerCase();
    if (inlineDisp === 'contents' || /\bcontents\b/.test(String(el.className || ''))) {
      elIsContents = true;
    }
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hidden === true || cur.hasAttribute?.('hidden')) return false;
      if (cur.getAttribute?.('aria-hidden') === 'true') return false;
      const inlineDisplay = String(cur.style?.display || '').trim().toLowerCase();
      if (inlineDisplay === 'none') return false;
      const inlineVis = String(cur.style?.visibility || '').trim().toLowerCase();
      if (inlineVis === 'hidden' || inlineVis === 'collapse') return false;
      const styleAttr = String(cur.getAttribute?.('style') || '');
      if (styleAttr) {
        if (/(?:^|;)\s*display\s*:\s*none\b/i.test(styleAttr)) return false;
        if (/(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)\b/i.test(styleAttr)) return false;
      }
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          const cs = window.getComputedStyle(cur);
          if (cs) {
            if (cs.display === 'none') return false;
            if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
            if (cur === el && cs.display === 'contents') elIsContents = true;
          }
        } catch {}
      }
      cur = cur.parentElement;
    }

    // `display: contents` elements have no box of their own (checkVisibility() returns false,
    // offsetParent is null, getBoundingClientRect() is 0x0). Their visibility is governed by their
    // own and ancestors' hidden/display/visibility state checked above.
    if (elIsContents) return true;

    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) {
          return false;
        }
      } catch {}
    }

    const docHasLayout = hasDocumentLayout();
    if (
      docHasLayout &&
      'offsetParent' in el &&
      el.offsetParent === null &&
      el !== document.body &&
      el !== document.documentElement
    ) {
      let isFixedOrContents = false;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          const cs = window.getComputedStyle(el);
          isFixedOrContents = cs?.position === 'fixed' || cs?.display === 'contents';
        } catch {}
      }
      if (!isFixedOrContents) return false;
    }

    if (docHasLayout && typeof el.getBoundingClientRect === 'function') {
      try {
        const rect = el.getBoundingClientRect();
        if (!rect || !(rect.width > 0 && rect.height > 0)) return false;
      } catch {}
    }

    return true;
  }

  function isVisiblePageSurfaceAncestor(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.matches?.('[data-app-shell-page-surface="true"]') && !isElVisible(cur)) {
        return false;
      }
      cur = cur.parentElement;
    }
    return true;
  }

  function isVisibleWithPositiveRect(el) {
    return isElVisible(el);
  }

  function safeQueryAll(root, selector) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch {
      return [];
    }
  }

  function hashFallbackText(text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    let h = 2166136261;
    const len = Math.min(s.length, 320);
    for (let i = 0; i < len; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `${(h >>> 0).toString(36)}_${s.length}`;
  }

  function normalizeSidebarThreadId(raw) {
    let val = String(raw || '').trim();
    if (!val) return null;
    if (/^local:/i.test(val)) {
      val = val.slice(6).trim();
    }
    return isValidThreadId(val) ? val : null;
  }

  function readSidebarItemThreadId(el) {
    if (!el) return null;
    const archiveId =
      normalizeSidebarThreadId(el.getAttribute?.('data-sidebar-archive-thread-id')) ||
      normalizeSidebarThreadId(
        el.querySelector?.('[data-sidebar-archive-thread-id]')?.getAttribute?.('data-sidebar-archive-thread-id')
      ) ||
      normalizeSidebarThreadId(
        el.closest?.('[data-sidebar-archive-thread-id]')?.getAttribute?.('data-sidebar-archive-thread-id')
      );
    if (archiveId) return archiveId;

    const actionId =
      normalizeSidebarThreadId(el.getAttribute?.('data-app-action-sidebar-thread-id')) ||
      normalizeSidebarThreadId(
        el
          .querySelector?.('[data-app-action-sidebar-thread-id]')
          ?.getAttribute?.('data-app-action-sidebar-thread-id')
      ) ||
      normalizeSidebarThreadId(
        el
          .closest?.('[data-app-action-sidebar-thread-id]')
          ?.getAttribute?.('data-app-action-sidebar-thread-id')
      );
    if (actionId) return actionId;

    return readThreadIdAttr(el);
  }

  function isElementSelfHidden(el) {
    if (!el || el.nodeType !== 1) return true;
    if (el.hidden === true || el.hasAttribute?.('hidden')) return true;
    if (el.getAttribute?.('aria-hidden') === 'true') return true;
    const inlineDisplay = String(el.style?.display || '').trim().toLowerCase();
    if (inlineDisplay === 'none') return true;
    const inlineVis = String(el.style?.visibility || '').trim().toLowerCase();
    if (inlineVis === 'hidden' || inlineVis === 'collapse') return true;
    const styleAttr = String(el.getAttribute?.('style') || '');
    if (styleAttr) {
      if (/(?:^|;)\s*display\s*:\s*none\b/i.test(styleAttr)) return true;
      if (/(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)\b/i.test(styleAttr)) return true;
    }
    return false;
  }

  function readVisibleActivePageAttr() {
    try {
      const mainEls = safeQueryAll(document, 'main[data-app-shell-main-surface]');
      for (const mainEl of mainEls) {
        if (!mainEl || !isElVisible(mainEl)) continue;
        const activePage = String(mainEl.getAttribute?.('data-app-shell-active-page') || '').trim();
        if (isValidThreadId(activePage)) return activePage;
      }
    } catch {}
    return null;
  }

  function readActiveSidebarThreadId({ allowCollapsedFallback = false } = {}) {
    try {
      const primaryItems = safeQueryAll(document, '[data-app-action-sidebar-thread-active="true"]');
      const selectedItems = safeQueryAll(document, '[data-app-action-sidebar-thread-selected="true"]');
      const activeItems = [...primaryItems];
      for (const el of selectedItems) {
        if (!activeItems.includes(el)) activeItems.push(el);
      }
      const collapsedCandidates = [];
      for (const el of activeItems) {
        if (!el || el.closest?.(UI_IGNORE_SELECTOR) || isInsideConversationContent(el)) continue;
        const id = readSidebarItemThreadId(el);
        if (!id) continue;
        if (isVisibleWithPositiveRect(el)) return id;

        if (allowCollapsedFallback) {
          const sidebarRoot = el.closest?.(CODEX_SIDEBAR_IGNORE_SELECTOR);
          if (sidebarRoot && !isElVisible(sidebarRoot)) {
            collapsedCandidates.push({ el, id });
          }
        }
      }

      if (allowCollapsedFallback && collapsedCandidates.length > 0) {
        const activePage = readVisibleActivePageAttr();
        if (activePage) {
          const matchedPage = collapsedCandidates.find((c) => c.id === activePage);
          if (matchedPage) return matchedPage.id;
        }
        const nonSelfHidden = collapsedCandidates.find((c) => !isElementSelfHidden(c.el));
        return (nonSelfHidden || collapsedCandidates[0]).id;
      }
    } catch {}
    return null;
  }

  const CODEX_SECONDARY_PANEL_SELECTOR =
    '[role="dialog"], [data-side-panel], [data-testid*="side-panel"], [data-testid*="subagent"], [data-testid*="drawer"]';
  const CODEX_MSG_HINT_SELECTOR =
    '[data-user-message-bubble], [data-markdown-text-style="assistant-message"], [data-message-author-role], [data-turn-transcript], [data-transcript-key]';

  function getActiveThreadHintId() {
    try {
      const fromPath = extractThreadIdFromPathLike(String(window.location?.pathname || ''));
      if (fromPath) return fromPath;
      const fromSearch = readThreadIdFromSearch(String(window.location?.search || ''));
      if (fromSearch) return fromSearch;
      const hashStr = String(window.location?.hash || '').replace(/^#/, '');
      const fromHash = extractThreadIdFromPathLike(hashStr);
      if (fromHash) return fromHash;
    } catch {}
    const fromSidebar = readActiveSidebarThreadId({ allowCollapsedFallback: false });
    if (fromSidebar) return fromSidebar;
    return readVisibleActivePageAttr();
  }

  function containerMatchesThreadId(el, activeId) {
    if (!el || !activeId) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      for (const attr of ['data-thread-id', 'data-conversation-id', 'data-session-id', 'data-app-shell-page-id']) {
        const val = String(cur.getAttribute?.(attr) || '').trim();
        if (val && val === activeId) return true;
      }
      if (cur.matches?.('main[data-app-shell-main-surface]')) break;
      cur = cur.parentElement;
    }
    try {
      const nested = safeQueryAll(el, '[data-thread-id], [data-conversation-id], [data-session-id]');
      for (const n of nested) {
        if (readThreadIdAttr(n) === activeId) return true;
      }
    } catch {}
    return false;
  }

  function pickPrimaryCodexContainer(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];

    const activeId = getActiveThreadHintId();
    const docHasLayout = hasDocumentLayout();
    let activeFooterSurface = null;
    try {
      for (const sel of CODEX_FOOTER_SELECTORS) {
        const footers = safeQueryAll(document, sel).filter(
          (f) =>
            f &&
            !f.closest?.(NON_MAIN_COMPOSER_SELECTOR) &&
            !f.closest?.(UI_IGNORE_SELECTOR) &&
            isElVisible(f) &&
            isVisiblePageSurfaceAncestor(f)
        );
        if (footers.length > 0) {
          activeFooterSurface =
            footers[0].closest?.('[data-app-shell-page-surface="true"], main[data-app-shell-main-surface], main') ||
            footers[0].parentElement ||
            null;
          break;
        }
      }
    } catch {}

    let best = candidates[0];
    let bestScore = -Infinity;
    for (const el of candidates) {
      let score = 0;
      if (activeId && containerMatchesThreadId(el, activeId)) score += 1000;
      const inSecondary = Boolean(
        el.closest?.(NON_MAIN_COMPOSER_SELECTOR) || el.closest?.(CODEX_SECONDARY_PANEL_SELECTOR)
      );
      if (!inSecondary) score += 200;
      if (el.closest?.('main[data-app-shell-main-surface]')) score += 120;
      else if (el.closest?.('main')) score += 60;
      if (
        activeFooterSurface &&
        (el === activeFooterSurface || activeFooterSurface.contains?.(el) || el.contains?.(activeFooterSurface))
      ) {
        score += 150;
      }
      if (el.querySelector?.(CODEX_MSG_HINT_SELECTOR)) score += 100;
      if (docHasLayout && typeof el.getBoundingClientRect === 'function') {
        try {
          const r = el.getBoundingClientRect();
          if (r && r.width > 0 && r.height > 0) {
            score += Math.min(50, (r.width * r.height) / 50000);
          }
        } catch {}
      }
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  function isInSecondaryCodexPanel(el) {
    if (!el || typeof el.closest !== 'function') return false;
    return Boolean(el.closest(NON_MAIN_COMPOSER_SELECTOR) || el.closest(CODEX_SECONDARY_PANEL_SELECTOR));
  }

  let syncPassCache = null;

  function withSyncPassCache(fn) {
    if (syncPassCache) return fn();
    syncPassCache = { hasScrollHost: false, scrollHost: null, hasConvId: false, convId: null };
    try {
      return fn();
    } finally {
      syncPassCache = null;
    }
  }

  function findActiveCodexScrollHost() {
    if (syncPassCache?.hasScrollHost) return syncPassCache.scrollHost;
    const host = computeActiveCodexScrollHost();
    if (syncPassCache) {
      syncPassCache.hasScrollHost = true;
      syncPassCache.scrollHost = host;
    }
    return host;
  }

  function computeActiveCodexScrollHost() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    const hostSelectors = [
      '[data-mcp-app-scroll-host="true"]',
      '[data-app-shell-page-surface="true"]',
      'main[data-app-shell-main-surface]',
      '[data-turn-transcript]',
      'main',
    ];
    for (const sel of hostSelectors) {
      const allMatches = safeQueryAll(document, sel).filter(
        (el) => el && !isInSidebarOrIgnored(el) && !isInSecondaryCodexPanel(el)
      );
      const visible = allMatches.filter((el) => isElVisible(el) && isVisiblePageSurfaceAncestor(el));
      if (visible.length > 0) {
        return pickPrimaryCodexContainer(visible);
      }
      if (sel === '[data-app-shell-page-surface="true"]' && allMatches.length > 0) {
        return null;
      }
    }
    return null;
  }

  function getCodexMessageScopes() {
    const visibleScrollHosts = safeQueryAll(document, '[data-mcp-app-scroll-host="true"]').filter(
      (el) => !isInSidebarOrIgnored(el) && !isInSecondaryCodexPanel(el) && isElVisible(el) && isVisiblePageSurfaceAncestor(el)
    );
    if (visibleScrollHosts.length > 0) {
      const primary = pickPrimaryCodexContainer(visibleScrollHosts);
      return primary ? [primary] : [];
    }

    const allPageSurfaces = safeQueryAll(document, '[data-app-shell-page-surface="true"]').filter(
      (el) => !isInSidebarOrIgnored(el) && !isInSecondaryCodexPanel(el)
    );
    if (allPageSurfaces.length > 0) {
      const visibleSurfaces = allPageSurfaces.filter((el) => isElVisible(el) && isVisiblePageSurfaceAncestor(el));
      const primary = pickPrimaryCodexContainer(visibleSurfaces);
      return primary ? [primary] : [];
    }

    const visibleMainSurfaces = safeQueryAll(document, 'main[data-app-shell-main-surface]').filter(
      (el) => !isInSidebarOrIgnored(el) && !isInSecondaryCodexPanel(el) && isElVisible(el) && isVisiblePageSurfaceAncestor(el)
    );
    if (visibleMainSurfaces.length > 0) {
      const primary = pickPrimaryCodexContainer(visibleMainSurfaces);
      return primary ? [primary] : [];
    }

    return [document];
  }

  function resolveConversationId(primaryHostOverride) {
    if (primaryHostOverride === undefined && syncPassCache?.hasConvId) {
      return syncPassCache.convId;
    }
    const resolved = computeConversationId(primaryHostOverride);
    if (primaryHostOverride === undefined && syncPassCache) {
      syncPassCache.hasConvId = true;
      syncPassCache.convId = resolved;
    }
    return resolved;
  }

  function computeConversationId(primaryHostOverride) {
    const primaryHost = primaryHostOverride !== undefined ? primaryHostOverride : findActiveCodexScrollHost();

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

    // 2) Visible active sidebar thread item (Codex Desktop keeps location.href at app://-/index.html)
    const activeSidebarId = readActiveSidebarThreadId({ allowCollapsedFallback: false });
    if (activeSidebarId) return activeSidebarId;

    // 3) Scoped strictly to VISIBLE main conversation content containers (never hidden keep-alive surfaces, secondary panels, or sidebar)
    try {
      const containers = [];
      if (primaryHost) {
        containers.push(primaryHost);
        const primarySurface = primaryHost.closest?.('[data-app-shell-page-surface="true"]');
        if (primarySurface && !containers.includes(primarySurface)) {
          containers.push(primarySurface);
        }
      }
      for (const container of safeQueryAll(document, CODEX_MAIN_CONTAINER_SELECTOR)) {
        if (!container || containers.includes(container)) continue;
        containers.push(container);
      }
      for (const container of containers) {
        if (!container || isInSidebarOrIgnored(container)) continue;
        if (container.closest?.(NON_MAIN_COMPOSER_SELECTOR) || container.closest?.(CODEX_SECONDARY_PANEL_SELECTOR)) {
          continue;
        }
        if (!isElVisible(container) || !isVisiblePageSurfaceAncestor(container)) continue;
        const directId = readThreadIdAttr(container);
        if (directId) return directId;
        const nested = safeQueryAll(container, '[data-thread-id], [data-conversation-id], [data-session-id]');
        for (const el of nested) {
          if (!el || isInSidebarOrIgnored(el)) continue;
          if (el.closest?.(NON_MAIN_COMPOSER_SELECTOR) || el.closest?.(CODEX_SECONDARY_PANEL_SELECTOR)) continue;
          if (!isElVisible(el) || !isVisiblePageSurfaceAncestor(el)) continue;
          const nestedId = readThreadIdAttr(el);
          if (nestedId) return nestedId;
        }
      }
    } catch {}

    // 4) Explicitly active/current navigation link with safe internal href
    try {
      const activeLinks = safeQueryAll(document, 'a[aria-current="page"][href], [data-active="true"] a[href]');
      for (const a of activeLinks) {
        if (a.closest?.(UI_IGNORE_SELECTOR) || isInsideConversationContent(a)) continue;
        if (!isVisibleWithPositiveRect(a)) continue;
        const href = String(a.getAttribute?.('href') || '');
        if (!isSafeInternalCodexHref(href)) continue;
        const fromHref = extractThreadIdFromPathLike(href);
        if (fromHref) return fromHref;
      }
    } catch {}

    // 4.5) Collapsed sidebar fallback: when the sidebar container itself is hidden (display:none), still read its active item
    const collapsedSidebarId = readActiveSidebarThreadId({ allowCollapsedFallback: true });
    if (collapsedSidebarId) return collapsedSidebarId;

    // 5) Fallback: document.title + first visible user bubble hash
    try {
      const visibleEntries = collectCodexMessageElements();
      const firstUser = visibleEntries.find((entry) => entry.role === 'user');
      if (firstUser?.el) {
        const bubbleText = String(firstUser.el.innerText ?? firstUser.el.textContent ?? '')
          .replace(/\s+/g, ' ')
          .trim();
        const title = String(document.title || '').trim();
        if (bubbleText) {
          const fallbackId = `dom-${hashFallbackText(`${title}\n${bubbleText}`)}`;
          if (isValidThreadId(fallbackId)) return fallbackId;
        }
      }
    } catch {}

    return null;
  }

  function hasMainComposer() {
    try {
      for (const sel of CODEX_FOOTER_SELECTORS) {
        const els = document.querySelectorAll?.(sel) || [];
        for (const el of els) {
          if (!el || isInSidebarOrIgnored(el) || isInSecondaryCodexPanel(el)) continue;
          if (el.closest?.(CODEX_UTILITY_RAIL_SELECTOR)) continue;
          if (isElVisible(el) && isVisiblePageSurfaceAncestor(el)) return true;
        }
      }
      const fallbackEls = safeQueryAll(
        document,
        '[data-codex-composer-root], [data-mcp-app-scroll-host="true"], [data-turn-transcript], [data-transcript-key], [data-conversation-content], [data-conversation-scroll], [data-chat-history], [data-chat-flow], [data-user-message-bubble], [data-markdown-text-style="assistant-message"]'
      );
      for (const el of fallbackEls) {
        if (!el || isInSidebarOrIgnored(el) || isInSecondaryCodexPanel(el)) continue;
        if (isElVisible(el) && isVisiblePageSurfaceAncestor(el)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function isDisplayContents(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      const inlineDisp = String(el.style?.display || '').trim().toLowerCase();
      if (inlineDisp === 'contents') return true;
      const cls = String(el.className || '');
      if (/\bcontents\b/.test(cls)) return true;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(el);
        if (cs?.display === 'contents') return true;
      }
    } catch {}
    return false;
  }

  function isFlexRowBox(el) {
    if (!el || el.nodeType !== 1 || isDisplayContents(el)) return false;
    try {
      const cls = String(el.className || '');
      if (/\bflex-row-reverse\b|\bflex-col\b/.test(cls)) return false;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(el);
        if (cs) {
          const isFlex = cs.display === 'flex' || cs.display === 'inline-flex';
          if (isFlex) {
            return cs.flexDirection !== 'column' && cs.flexDirection !== 'column-reverse' && cs.flexDirection !== 'row-reverse';
          }
          if (cs.display && cs.display !== 'block') return false;
        }
      }
      if (/\bflex\b/.test(cls)) return true;
    } catch {}
    return false;
  }

  function findCodexComposerFooter({ isVisible, nonMainSelector }) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    const docHasLayout = hasDocumentLayout();
    let fallback = null;
    let firstVisible = null;
    for (const sel of CODEX_FOOTER_SELECTORS) {
      const candidates = safeQueryAll(document, sel);
      for (const el of candidates) {
        if (!el || el.closest?.(nonMainSelector) || el.closest?.(UI_IGNORE_SELECTOR)) continue;
        if (el.closest?.(CODEX_UTILITY_RAIL_SELECTOR)) continue;
        if (!isElVisible(el) || !isVisiblePageSurfaceAncestor(el)) continue;
        const visible = typeof isVisible === 'function' ? isVisible(el) : true;
        if (visible) {
          const hasTrailing = Boolean(
            el.matches?.('[data-composer-trailing-controls]') ||
              el.querySelector?.('[data-composer-trailing-controls], [class*="FooterActions"]')
          );
          if (hasTrailing) return el;
          if (!firstVisible) firstVisible = el;
        }
        if (!docHasLayout && !fallback) fallback = el;
      }
    }
    return firstVisible || fallback;
  }

  function findVisibleActionBoxInTrailing(trailing, { isPluginDockChild, nonMainSelector }) {
    if (!trailing) return null;
    const isEligibleBox = (el) => {
      if (!el || el === trailing || el.nodeType !== 1) return false;
      if (el.closest?.(nonMainSelector) || el.closest?.(UI_IGNORE_SELECTOR)) return false;
      if (isPluginDockChild?.(el)) return false;
      if (isDisplayContents(el)) return false;
      if (!isElVisible(el) || !isVisiblePageSurfaceAncestor(el)) return false;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SVG') return false;
      return true;
    };

    // 1) Explicit Codex FooterActions container (e.g. FooterActions-YmzKe5 flex shrink-0 items-center ms-auto)
    const explicitActions = safeQueryAll(trailing, '[class*="FooterActions"]');
    for (const el of explicitActions) {
      if (isEligibleBox(el)) return el;
    }

    // 2) Anchor from dictation/submit/trailing button and walk up to its outermost non-contents flex-row container inside trailing
    const actionBtn =
      safeQueryAll(trailing, '[data-dictation-button], button[type="submit"], button').filter(
        (b) =>
          b &&
          !b.closest?.(nonMainSelector) &&
          !b.closest?.(UI_IGNORE_SELECTOR) &&
          !isPluginDockChild?.(b) &&
          isElVisible(b)
      ).pop() || null;
    if (actionBtn) {
      let best = null;
      let cur = actionBtn.parentElement;
      while (cur && cur !== trailing) {
        if (isEligibleBox(cur) && isFlexRowBox(cur)) {
          best = cur;
        }
        cur = cur.parentElement;
      }
      if (best) return best;
    }

    return null;
  }

  function isOuterVerticalWrapper(el) {
    if (!el || el.nodeType !== 1) return true;
    try {
      if (el.matches?.('[data-thread-scroll-footer]')) return true;
      if (hasDocumentLayout()) {
        const r = el.getBoundingClientRect?.();
        if (r && r.height > 220) return true;
      }
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(el);
        if (cs && (cs.flexDirection === 'column' || cs.flexDirection === 'column-reverse')) {
          return true;
        }
      }
    } catch {}
    return false;
  }

  function resolveCodexDockContainer(footer, { isPluginDockChild, getElementChildren, nonMainSelector }) {
    if (!footer) return null;
    try {
      const trailing = footer.matches?.('[data-composer-trailing-controls]')
        ? footer
        : footer.querySelector?.('[data-composer-trailing-controls]');
      if (trailing && !trailing.closest?.(nonMainSelector) && !trailing.closest?.(UI_IGNORE_SELECTOR)) {
        const actionBox = findVisibleActionBoxInTrailing(trailing, { isPluginDockChild, nonMainSelector });
        if (actionBox) return actionBox;
        if (!isDisplayContents(trailing) && !isOuterVerticalWrapper(trailing)) return trailing;
        // Fallback when trailing itself is display: contents and no inner action box exists: use visible parent toolbar row
        const parentRow = trailing.parentElement;
        if (
          parentRow &&
          !isDisplayContents(parentRow) &&
          !isOuterVerticalWrapper(parentRow) &&
          !parentRow.closest?.(nonMainSelector) &&
          !parentRow.closest?.(UI_IGNORE_SELECTOR) &&
          isElVisible(parentRow)
        ) {
          return parentRow;
        }
        return !isOuterVerticalWrapper(trailing) ? trailing : null;
      }
      const responsive = footer.matches?.('[data-composer-footer-responsive]')
        ? footer
        : footer.querySelector?.('[data-composer-footer-responsive]');
      const target = responsive && !responsive.closest?.(nonMainSelector) ? responsive : footer;
      const actionBox = findVisibleActionBoxInTrailing(target, { isPluginDockChild, nonMainSelector });
      if (actionBox) return actionBox;
      // Never mount directly into outer [data-thread-scroll-footer] or vertical composer wrapper above workspace header
      if (isOuterVerticalWrapper(target)) {
        return null;
      }
      const nativeKids = getElementChildren(target).filter(
        (c) => !isPluginDockChild(c) && !isDisplayContents(c) && isElVisible(c) && !isOuterVerticalWrapper(c)
      );
      if (nativeKids.length >= 2) {
        return nativeKids[nativeKids.length - 1];
      }
      return target;
    } catch {
      return null;
    }
  }

  function getCodexSnapZoneRect(container, footer, { getEffectiveRect } = {}) {
    if (!container) return null;
    try {
      const rects = [];
      const pushRect = (r) => {
        if (!r) return;
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        if (w <= 0 || h <= 0) return;
        const left = Number(r.left) || 0;
        const top = Number(r.top) || 0;
        const right = Number.isFinite(Number(r.right)) ? Number(r.right) : left + w;
        const bottom = Number.isFinite(Number(r.bottom)) ? Number(r.bottom) : top + h;
        rects.push({ left, top, right, bottom, width: right - left, height: bottom - top });
      };

      const composerRoot =
        footer?.closest?.('[data-codex-composer-root]') ||
        footer?.closest?.('[data-composer-footer-responsive]') ||
        (footer?.matches?.('[data-composer-footer-responsive], [data-codex-composer-root]') ? footer : null) ||
        container.closest?.('[data-composer-footer-responsive], [data-codex-composer-root]');
      if (composerRoot && !isDisplayContents(composerRoot)) {
        const r = composerRoot.getBoundingClientRect?.();
        if (r && r.width > 0 && r.height > 0 && r.height <= 220) {
          pushRect(r);
        }
      }

      let cur = container;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (!isDisplayContents(cur) && isFlexRowBox(cur)) {
          const r = cur.getBoundingClientRect?.();
          if (r && r.width > 0 && r.height > 0 && r.height <= 72) {
            pushRect(r);
          }
        }
        if (cur === footer) break;
        cur = cur.parentElement;
      }

      if (rects.length > 0) {
        const left = Math.min(...rects.map((x) => x.left));
        const top = Math.min(...rects.map((x) => x.top));
        const right = Math.max(...rects.map((x) => x.right));
        const bottom = Math.max(...rects.map((x) => x.bottom));
        return {
          left,
          top,
          right,
          bottom,
          width: right - left,
          height: bottom - top,
          vertMargin: 48,
          horizMargin: 96,
        };
      }
      if (typeof getEffectiveRect === 'function') {
        const eff = getEffectiveRect(container) || getEffectiveRect(footer);
        return eff ? { ...eff, vertMargin: 48, horizMargin: 96 } : null;
      }
      const raw = container.getBoundingClientRect?.() || null;
      return raw ? { ...raw, vertMargin: 48, horizMargin: 96 } : null;
    } catch {
      return null;
    }
  }

  function resolveCurrentReactFiber(fiber) {
    if (!fiber) return null;
    try {
      let root = fiber;
      let hops = 0;
      while (root && root.return && hops < 2000) {
        root = root.return;
        hops += 1;
      }
      if (root && root.stateNode && root.stateNode.current && root.stateNode.current !== root && fiber.alternate) {
        return fiber.alternate;
      }
    } catch {}
    return fiber;
  }

  function findCodexLoadEarlierFn(scroller = null) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    const candidates = [];
    if (scroller) {
      candidates.push(scroller);
      const innerTurn = scroller.querySelector?.('[data-virtualized-turn]');
      if (innerTurn) candidates.push(innerTurn);
    }
    const selectors = [
      '[data-virtualized-turn]',
      '[data-mcp-app-scroll-host="true"]',
      '[data-thread-find-target="conversation"]',
    ];
    for (const sel of selectors) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (!el || candidates.includes(el)) continue;
          if (!isElVisible(el) || !isVisiblePageSurfaceAncestor(el)) continue;
          candidates.push(el);
        }
      } catch {}
    }
    for (const node of candidates) {
      try {
        const fiberKey = Object.keys(node).find((k) => k.startsWith('__reactFiber'));
        if (!fiberKey) continue;
        let f = resolveCurrentReactFiber(node[fiberKey]);
        for (let i = 0; i < 24 && f; i += 1) {
          if (f.memoizedProps && typeof f.memoizedProps.loadEarlier === 'function') {
            return f.memoizedProps.loadEarlier;
          }
          f = f.return;
        }
      } catch {}
    }
    return null;
  }

  function normalizeMatchText(raw) {
    return String(raw || '')
      .replace(/!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
      .replace(/\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
      .replace(/[`*_~>#\[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function findCodexCollapsedDisclosureButton(row) {
    if (!row || typeof row.closest !== 'function') return null;
    const win =
      row.closest('[data-turn-activity-window]') ||
      row.closest('[data-history-section="disclosure"]')?.parentElement ||
      null;
    if (!win) return null;
    let prev = win.previousElementSibling;
    for (let i = 0; i < 3 && prev; i += 1) {
      if (prev.tagName === 'BUTTON') return prev;
      const innerBtn = prev.querySelector?.('button');
      if (innerBtn) return innerBtn;
      prev = prev.previousElementSibling;
    }
    return null;
  }

  async function revealCodexCollapsedItem(item, { scroller } = {}) {
    if (!item || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return false;
    const targetRaw = item.text || item.rawText || item.snippet || item.preview || '';
    const normTarget = normalizeMatchText(targetRaw);
    if (normTarget.length < 4) return false;
    const probe = normTarget.slice(0, Math.min(normTarget.length, 48));
    const altProbe = normTarget.length > 24 ? normTarget.slice(0, 24) : '';
    const scopes = scroller
      ? [scroller]
      : [
          document.querySelector('[data-thread-find-target="conversation"]'),
          document.querySelector('main'),
          document,
        ].filter(Boolean);
    const seen = new Set();
    let matchedRow = null;
    for (const scope of scopes) {
      let rows;
      try {
        rows = scope.querySelectorAll(
          '[data-turn-activity-window][data-open="false"] [data-transcript-key], [data-history-section="disclosure"][data-open="false"] [data-transcript-key], [data-turn-transcript="collapsed"] [data-transcript-key]'
        );
      } catch {
        continue;
      }
      for (const row of rows) {
        if (!row || seen.has(row)) continue;
        seen.add(row);
        if (row.closest?.(UI_IGNORE_SELECTOR) || row.closest?.(NON_MAIN_COMPOSER_SELECTOR) || row.closest?.(CODEX_SECONDARY_PANEL_SELECTOR)) continue;
        if (!isVisiblePageSurfaceAncestor(row)) continue;
        const normRow = normalizeMatchText(row.textContent || '');
        if (!normRow) continue;
        if (normRow.includes(probe) || (altProbe && normRow.includes(altProbe))) {
          matchedRow = row;
          break;
        }
      }
      if (matchedRow) break;
    }
    if (!matchedRow) return false;
    const btn = findCodexCollapsedDisclosureButton(matchedRow);
    if (!btn || typeof btn.click !== 'function') return false;
    try {
      btn.click();
    } catch {
      return false;
    }
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 8; i += 1) {
      await wait(50);
      const winAttr = matchedRow.closest?.('[data-turn-activity-window]')?.getAttribute?.('data-open');
      const discAttr = matchedRow.closest?.('[data-history-section="disclosure"]')?.getAttribute?.('data-open');
      if (winAttr === 'true' || discAttr === 'true') {
        return true;
      }
      if (winAttr !== 'false' && discAttr !== 'false') {
        const cs = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(matchedRow)
          : null;
        if (cs && cs.display !== 'none') {
          return true;
        }
      }
    }
    return false;
  }

  async function loadCodexOlderToItem(item, { scroller } = {}) {
    try {
      if (await revealCodexCollapsedItem(item, { scroller })) {
        return true;
      }
    } catch {}
    const loadEarlier = findCodexLoadEarlierFn(scroller);
    if (typeof loadEarlier !== 'function') return false;
    try {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let invoked = false;
      const maxPages = 12;
      for (let i = 0; i < maxPages; i += 1) {
        if (scroller && Number(scroller.scrollTop) > 0) {
          try {
            scroller.scrollTop = 0;
          } catch {}
        }
        const countScope = scroller || document;
        const beforeCount = countScope.querySelectorAll?.('[data-virtualized-turn], [data-user-message-bubble], [data-markdown-text-style="assistant-message"]')?.length || 0;
        let timer = null;
        const result = await Promise.race([
          Promise.resolve(loadEarlier()).finally(() => clearTimeout(timer)),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), 1800);
          }),
        ]);
        invoked = true;
        if (result === 'stop' || result === 'timeout') break;
        await wait(120);
        try {
          if (await revealCodexCollapsedItem(item, { scroller })) {
            return true;
          }
        } catch {}
        const afterCount = countScope.querySelectorAll?.('[data-virtualized-turn], [data-user-message-bubble], [data-markdown-text-style="assistant-message"]')?.length || 0;
        if (afterCount === beforeCount && i >= 2) break;
      }
      return invoked;
    } catch {
      return false;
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
    const scopes = getCodexMessageScopes();
    if (!scopes.length) return [];

    const entries = [];
    const seenEls = new Set();
    const seenAncestors = new Set();

    const recordSeenElement = (el) => {
      seenEls.add(el);
      let p = el.parentElement;
      while (p && !seenAncestors.has(p)) {
        seenAncestors.add(p);
        p = p.parentElement;
      }
    };

    const isNestedWithSeen = (el) => {
      if (seenEls.has(el) || seenAncestors.has(el)) return true;
      let p = el.parentElement;
      while (p) {
        if (seenEls.has(p)) return true;
        p = p.parentElement;
      }
      return false;
    };

    const addBySelector = (selector, fixedRole = null) => {
      for (const scope of scopes) {
        const els = safeQueryAll(scope, selector);
        for (const el of els) {
          if (!el || seenEls.has(el)) continue;
          if (el.closest?.(UI_IGNORE_SELECTOR) || el.closest?.(RAW_HIDDEN_SELECTOR)) continue;
          if (el.closest?.(NON_MAIN_COMPOSER_SELECTOR) || el.closest?.(CODEX_SECONDARY_PANEL_SELECTOR)) continue;
          if (!isElVisible(el) || !isVisiblePageSurfaceAncestor(el)) continue;
          if (isNestedWithSeen(el)) continue;
          const role = fixedRole || inferRoleFromTranscriptNode(el);
          if (!role) continue;
          recordSeenElement(el);
          entries.push({ el, role });
        }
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
          'a[href], [data-thread-id], [data-conversation-id], [data-app-action-sidebar-thread-row], [data-app-action-sidebar-thread-id], [data-sidebar-archive-thread-id], button[data-testid], [role="button"][data-thread-id]'
        ) || []
      );
      const primarySidebarCandidates = [];
      const fallbackSidebarCandidates = [];
      const otherSafeCandidates = [];
      const SIDEBAR_ROW_SELECTOR = '[data-app-action-sidebar-thread-row], [data-app-action-sidebar-thread-id]';
      const SIDEBAR_ITEM_SELECTOR =
        '[data-app-action-sidebar-thread-row], [data-app-action-sidebar-thread-id], [data-sidebar-archive-thread-id]';
      for (const node of candidates) {
        if (!node || node.closest?.(UI_IGNORE_SELECTOR)) continue;
        if (isInsideConversationContent(node)) continue;
        if (hasUnsafeAnchorHref(node)) continue;
        const isSidebarRow = Boolean(node.matches?.(SIDEBAR_ROW_SELECTOR));
        const isSidebarItem = isSidebarRow || Boolean(node.matches?.('[data-sidebar-archive-thread-id]'));
        // Prefer enclosing thread row over nested bare archive-id element
        if (!isSidebarRow && node.matches?.('[data-sidebar-archive-thread-id]') && node.parentElement?.closest?.(SIDEBAR_ROW_SELECTOR)) {
          continue;
        }
        if (isSidebarRow) {
          primarySidebarCandidates.push(node);
        } else if (node.closest?.(CODEX_SIDEBAR_IGNORE_SELECTOR) || isSidebarItem) {
          fallbackSidebarCandidates.push(node);
        } else {
          otherSafeCandidates.push(node);
        }
      }

      const UNSAFE_ACTION_RE =
        /(?:^|[^a-z])(?:archive|delete|remove|trash|rename|pin|unpin|more|menu|options|close|copy|share|export|edit|mute|hide)(?:$|[^a-z])/i;
      const escapedConvId = convId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const exactTestIdRe = new RegExp(`(?:^|[:/\\s_-])${escapedConvId}(?:$|[:/\\s])`);

      for (const node of [...primarySidebarCandidates, ...fallbackSidebarCandidates, ...otherSafeCandidates]) {
        const href = String(node.getAttribute?.('href') || '');
        const tid = normalizeSidebarThreadId(node.getAttribute?.('data-thread-id'));
        const cid = normalizeSidebarThreadId(node.getAttribute?.('data-conversation-id'));
        const sidebarTid = node.matches?.(SIDEBAR_ITEM_SELECTOR) ? readSidebarItemThreadId(node) : null;
        const testId = String(node.getAttribute?.('data-testid') || '');
        const ariaLabel = String(node.getAttribute?.('aria-label') || '');
        const title = String(node.getAttribute?.('title') || '');
        const isThreadRowContainer =
          Boolean(node.matches?.('[data-app-action-sidebar-thread-row]')) &&
          String(node.tagName || '').toLowerCase() !== 'button' &&
          String(node.getAttribute?.('role') || '').toLowerCase() !== 'button' &&
          !node.matches?.('[data-sidebar-archive-thread-id]');
        if (
          (testId && UNSAFE_ACTION_RE.test(testId)) ||
          (!isThreadRowContainer && ariaLabel && UNSAFE_ACTION_RE.test(ariaLabel)) ||
          (!isThreadRowContainer && title && UNSAFE_ACTION_RE.test(title))
        ) {
          continue;
        }
        const isDirectMatch =
          tid === convId ||
          cid === convId ||
          sidebarTid === convId ||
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
  let pendingMutationRafId = null;
  let pendingMutations = [];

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
    conversationRootSelector:
      '[data-mcp-app-scroll-host="true"], main[data-app-shell-main-surface], [data-app-shell-page-surface="true"], [data-turn-transcript], [data-transcript-key], main',
    nonMainComposerSelector: NON_MAIN_COMPOSER_SELECTOR,
    fallbackFloatWhenNoFooter: true,
    maxScrollSteps: 60,
    scrollStepWaitMs: 100,
    maxScrollWallMs: 4000,
    extraTriggerCss: `
      [data-composer-footer-responsive] [data-ag-nav-trigger="1"]:not([data-ag-nav-floating="1"]) {
        height: 28px;
        margin: 0 8px 0 0;
      }
    `,
    findComposerFooter: findCodexComposerFooter,
    resolveDockContainer: resolveCodexDockContainer,
    getSnapZoneRect: getCodexSnapZoneRect,
    loadOlderToItem: loadCodexOlderToItem,
    collectMessageElements: collectCodexMessageElements,
    getActiveScrollHost: findActiveCodexScrollHost,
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

    window.__agentFinderReadPageContext = () =>
      withSyncPassCache(() => ({
        conversationId: resolveConversationId(),
        hasComposer: hasMainComposer(),
        enabled,
        docToken,
        historyRevision: controller?.getHistoryRevision?.() || '',
        currentHistoryRevision: controller?.getCurrentHistoryRevision?.() || '',
      }));

    window.__agentFinderUpdate = (snapshot, token) => {
      if (token !== docToken || !snapshot || typeof snapshot !== 'object') return false;
      return withSyncPassCache(() => {
        const pageConvId = resolveConversationId();
        if ((snapshot.conversationId ?? null) !== pageConvId) return false;
        if (snapshot.projectHistory) {
          controller?.updateProjectHistory?.(snapshot.projectHistory);
        }
        return true;
      });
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
      let lastObservedScrollHost = findActiveCodexScrollHost();
      let lastObservedConvId = resolveConversationId(lastObservedScrollHost);
      const flushMutations = () => {
        pendingMutationRafId = null;
        const batch = pendingMutations;
        pendingMutations = [];
        if (batch.length === 0) return;
        withSyncPassCache(() => {
          const nextScrollHost = findActiveCodexScrollHost();
          const nextConvId = resolveConversationId();
          if (nextConvId !== lastObservedConvId || nextScrollHost !== lastObservedScrollHost) {
            lastObservedConvId = nextConvId;
            lastObservedScrollHost = nextScrollHost;
            controller?.syncLayout?.();
          }
          controller?.onDomMutations?.(batch);
        });
      };
      observer = new MutationObserver((mutations) => {
        if (!Array.isArray(mutations) || mutations.length === 0) return;
        let hasExternalMutation = false;
        for (const m of mutations) {
          const rawTarget = m?.target;
          const targetEl = rawTarget?.nodeType === 1 ? rawTarget : rawTarget?.parentElement;
          if (!targetEl || typeof targetEl.closest !== 'function' || !targetEl.closest(UI_IGNORE_SELECTOR)) {
            hasExternalMutation = true;
            break;
          }
        }
        if (!hasExternalMutation) return;
        if (pendingMutations.length < 200) {
          for (let i = 0; i < mutations.length && pendingMutations.length < 200; i += 1) {
            pendingMutations.push(mutations[i]);
          }
        }
        if (typeof window.requestAnimationFrame === 'function') {
          if (pendingMutationRafId === null) {
            pendingMutationRafId = window.requestAnimationFrame(flushMutations);
          }
        } else {
          flushMutations();
        }
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'hidden',
          'aria-current',
          'data-thread-id',
          'data-app-shell-active-page',
          'data-app-action-sidebar-thread-active',
          'data-app-action-sidebar-thread-selected',
        ],
      });
    }

    maintenanceTimer = setInterval(() => {
      try {
        withSyncPassCache(() => {
          controller?.syncTheme?.();
          controller?.syncLayout?.();
          if (langMode === 'auto') {
            controller?.setLang?.(resolveEffectiveLang('auto'));
          }
        });
      } catch {}
    }, 2500);

    window.addEventListener?.('storage', onStorageSync);
  }

  window.__agentFinderCleanup = () => {
    try {
      observer?.disconnect?.();
    } catch {}
    observer = null;
    if (pendingMutationRafId !== null) {
      try {
        window.cancelAnimationFrame?.(pendingMutationRafId);
      } catch {}
      pendingMutationRafId = null;
    }
    pendingMutations = [];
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
