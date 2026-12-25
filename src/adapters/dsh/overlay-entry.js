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
  const DSH_FOOTER_SELECTORS = ['[data-composer-card]'];
  const DSH_COMPOSER_DETECT_SELECTORS = [
    '[data-composer-card]',
    '[data-slot="conversation.composer.dock"]',
    '[data-composer-seat]',
  ];
  const DSH_TOOLBAR_SLOT_SELECTOR =
    '[data-slot="conversation.input.model"], [data-slot="conversation.input.right"], [data-slot="conversation.input.activity"], [data-slot="conversation.input.left"], [data-slot="conversation.input.permission"]';
  const DSH_TRAILING_SLOT_SELECTOR =
    '[data-slot="conversation.input.model"], [data-slot="conversation.input.right"], [data-slot="conversation.input.activity"]';
  const DSH_CONV_ROOT_SELECTOR = '[data-conversation-content], [data-conversation-scroll], [data-chat-flow]';
  const DSH_SIDEBAR_IGNORE_SELECTOR =
    'aside, nav, [role="navigation"], [data-sidebar], [data-testid*="sidebar"], [data-slot*="sidebar"]';
  const DSH_CONTENT_AREA_SELECTOR =
    '[data-conversation-content], [data-conversation-scroll], [data-chat-history], [data-chat-flow], [data-chat-turn], [data-chat-node-key], [data-message-bubble], [data-chat-group-part="response"], [data-text-interaction-source], [data-turn-transcript], [data-message-author-role], article';
  const DSH_MSG_HINT_SELECTOR =
    '[data-text-interaction-source], [data-message-bubble], [data-chat-group-part="response"], [data-chat-flow-kind], [data-chat-turn], [data-message-author-role]';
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
    'TEMPLATE',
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
    for (const attr of [
      'data-conversation-session',
      'data-session-id',
      'data-chat-session-id',
      'data-conversation-id',
      'data-thread-id',
    ]) {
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

    // 2) Scoped strictly to visible main conversation content containers (never sidebar/nav or hidden keep-alive tabs)
    try {
      const scopeSelectors = ['[data-conversation-content]', '[data-conversation-scroll]', '[data-chat-flow]', 'main'];
      const prioritized = [];
      const primary = findVisibleDshContainer(scopeSelectors);
      if (primary) prioritized.push(primary);
      for (const sel of scopeSelectors) {
        const containers = Array.from(document.querySelectorAll?.(sel) || []).filter(
          (c) => c && !isInSidebarOrIgnored(c) && isDshElVisible(c)
        );
        for (const container of containers) {
          if (!prioritized.includes(container)) prioritized.push(container);
        }
      }
      for (const container of prioritized) {
        const directId = readSessionIdAttr(container);
        if (directId) return directId;
        const nested =
          container.querySelectorAll?.(
            '[data-conversation-session], [data-session-id], [data-chat-session-id], [data-conversation-id], [data-thread-id]'
          ) || [];
        for (const el of nested) {
          if (!el || isInSidebarOrIgnored(el) || !isDshElVisible(el)) continue;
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

  function isDshElVisible(el) {
    if (!el || el.nodeType !== 1 || el.isConnected === false) return false;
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
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) {
            return false;
          }
        } catch {}
      }
      cur = cur.parentElement;
    }
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) {
          return false;
        }
      } catch {}
    }
    return true;
  }

  function hasMainComposer() {
    try {
      for (const sel of DSH_COMPOSER_DETECT_SELECTORS) {
        const els = document.querySelectorAll?.(sel) || [];
        for (const el of els) {
          if (el && !el.closest?.(NON_MAIN_COMPOSER_SELECTOR) && !el.closest?.(UI_IGNORE_SELECTOR)) return true;
        }
      }
      return Boolean(
        document.querySelector?.(
          '[data-conversation-content], [data-conversation-scroll], [data-chat-flow], [data-chat-turn], main, textarea, [contenteditable="true"]'
        )
      );
    } catch {
      return false;
    }
  }

  function findDshComposerFooter({ isVisible, nonMainSelector }) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    const docHasLayout = hasDocumentLayout();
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
        if (!isDshElVisible(el)) continue;
        if (typeof isVisible === 'function' ? isVisible(el) : true) return el;
        if (!docHasLayout && !fallback) fallback = el;
      }
    }
    return fallback;
  }

  function findDshCardToolbarRow(card, { isPluginDockChild, getElementChildren, nonMainSelector }) {
    if (!card) return null;
    const kids = getElementChildren(card).filter((c) => {
      if (!c || c.nodeType !== 1) return false;
      if (isPluginDockChild?.(c)) return false;
      if (c.closest?.(nonMainSelector) || c.closest?.(UI_IGNORE_SELECTOR)) return false;
      const tag = String(c.tagName || '').toUpperCase();
      if (NON_CONTAINER_TAGS.has(tag)) return false;
      if (c.hasAttribute?.('data-composer-overlay') || c.hasAttribute?.('data-input-scroll')) return false;
      if (c.getAttribute?.('data-slot') === 'conversation.input.attachments') return false;
      if (isDisplayContents(c) || !isDshElVisible(c)) return false;
      return true;
    });

    // 1) Direct child containing official DSH input toolbar slots (model / right / activity / left / permission)
    for (const kid of kids) {
      if (kid.querySelector?.(DSH_TOOLBAR_SLOT_SELECTOR)) return kid;
    }

    // 2) Direct child containing action buttons (and not the input editor scroll wrapper)
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      const kid = kids[i];
      if (kid.querySelector?.('[data-composer-input], [role="textbox"], textarea, [contenteditable="true"]')) continue;
      if (kid.querySelector?.('button')) return kid;
    }

    // 3) Direct flex-row child or CSS module *_row child
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      const kid = kids[i];
      if (/_row\b/.test(String(kid.className || ''))) return kid;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          const cs = window.getComputedStyle(kid);
          if ((cs?.display === 'flex' || cs?.display === 'inline-flex') && cs?.flexDirection === 'row') {
            return kid;
          }
        } catch {}
      }
    }

    return card;
  }

  function resolveDshDockContainer(footer, { isPluginDockChild, getElementChildren, nonMainSelector }) {
    if (!footer) return null;
    try {
      const card = footer.matches?.('[data-composer-card]')
        ? footer
        : footer.querySelector?.('[data-composer-card]') || footer;
      if (!card || card.closest?.(nonMainSelector) || card.closest?.(UI_IGNORE_SELECTOR)) return null;

      const row = findDshCardToolbarRow(card, { isPluginDockChild, getElementChildren, nonMainSelector });
      if (!row) return null;

      const explicitBar = row.querySelector?.(
        '[data-composer-trailing-controls], [data-composer-actions], [data-composer-controls], [role="toolbar"]'
      );
      if (
        explicitBar &&
        !isDisplayContents(explicitBar) &&
        isDshElVisible(explicitBar) &&
        !explicitBar.closest?.(nonMainSelector) &&
        !explicitBar.closest?.(UI_IGNORE_SELECTOR)
      ) {
        return explicitBar;
      }

      const rowKids = getElementChildren(row).filter((c) => {
        if (!c || c.nodeType !== 1) return false;
        if (isPluginDockChild?.(c)) return false;
        const tag = String(c.tagName || '').toUpperCase();
        if (NON_CONTAINER_TAGS.has(tag)) return false;
        if (isDisplayContents(c) || !isDshElVisible(c)) return false;
        return true;
      });

      // Prefer the right-side trailing controls group inside the card's bottom toolbar row (model / voice / send)
      for (const kid of rowKids) {
        if (kid.querySelector?.(DSH_TRAILING_SLOT_SELECTOR) || /_trailing\b/.test(String(kid.className || ''))) {
          return kid;
        }
      }

      if (rowKids.length >= 2) {
        return rowKids[rowKids.length - 1];
      }
      return row;
    } catch {
      return footer;
    }
  }

  function getDshSnapZoneRect(container, footer, { getEffectiveRect, isPluginDockChild, getElementChildren, nonMainSelector } = {}) {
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

      const card =
        footer?.matches?.('[data-composer-card]')
          ? footer
          : footer?.querySelector?.('[data-composer-card]') || container.closest?.('[data-composer-card]');
      if (card) {
        const cardRect = card.getBoundingClientRect?.();
        pushRect(cardRect);
        const row = findDshCardToolbarRow(card, {
          isPluginDockChild,
          getElementChildren: getElementChildren || ((el) => (el?.children ? Array.from(el.children) : [])),
          nonMainSelector,
        });
        pushRect(row?.getBoundingClientRect?.());

        const seat = card.closest?.('[data-composer-seat]');
        const seatRect = seat?.getBoundingClientRect?.();
        if (cardRect && seatRect && seatRect.bottom > cardRect.bottom && seatRect.bottom - cardRect.bottom <= 60) {
          pushRect({
            left: cardRect.left,
            top: cardRect.top,
            right: Number.isFinite(Number(cardRect.right)) ? Number(cardRect.right) : (Number(cardRect.left) || 0) + (Number(cardRect.width) || 0),
            bottom: seatRect.bottom,
            width: Number(cardRect.width) || 0,
            height: seatRect.bottom - (Number(cardRect.top) || 0),
          });
        }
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
          horizMargin: 112,
        };
      }
      if (typeof getEffectiveRect === 'function') {
        const eff = getEffectiveRect(container);
        return eff ? { ...eff, vertMargin: 48, horizMargin: 112 } : null;
      }
      const raw = container.getBoundingClientRect?.() || null;
      return raw ? { ...raw, vertMargin: 48, horizMargin: 112 } : null;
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

  function getDshHistoryStateAttr(btn) {
    const wrap = btn?.closest?.('[data-chat-history]');
    return String(wrap?.getAttribute?.('data-chat-history') || '').trim().toLowerCase();
  }

  function getDshVisibleHistoryLabel(btn) {
    if (!btn) return '';
    try {
      const visSpan = btn.querySelector?.('span[aria-hidden="false"]');
      if (visSpan) return String(visSpan.textContent || '').trim();
    } catch {}
    return String(btn.textContent || '').trim();
  }

  function isDshLoadOlderButtonBusy(btn) {
    if (!btn || btn.isConnected === false) return false;
    const state = getDshHistoryStateAttr(btn);
    if (state === 'loading' || state === 'processing') return true;
    const label = getDshVisibleHistoryLabel(btn);
    return /正在加载|正在处理|loading|processing/i.test(label);
  }

  function isDshLoadOlderButtonUsable(btn) {
    if (!btn || btn.isConnected === false) return false;
    if (btn.disabled === true) return false;
    if (typeof btn.hasAttribute === 'function' && btn.hasAttribute('disabled')) return false;
    if (typeof btn.getAttribute === 'function') {
      if (btn.getAttribute('disabled') !== null) return false;
      const ariaDisabled = String(btn.getAttribute('aria-disabled') || '').toLowerCase();
      if (ariaDisabled === 'true') return false;
    }
    if (isDshLoadOlderButtonBusy(btn)) return false;
    const state = getDshHistoryStateAttr(btn);
    if (state === 'start' || state === 'complete' || state === 'exhausted') return false;
    const label = getDshVisibleHistoryLabel(btn);
    if (/已到会话开头|start of/i.test(label)) return false;
    return true;
  }

  function findDshLoadThroughFn(scroller = null) {
    if (typeof document === 'undefined') return null;
    const candidates = [];
    const seen = new Set();
    const push = (el) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      candidates.push(el);
    };
    const rootScope = scroller?.closest?.('[data-conversation-session], [data-conversation-content], main') || scroller;
    if (rootScope) {
      push(rootScope.querySelector?.('[data-chat-history]'));
      push(rootScope.querySelector?.('[data-chat-flow]'));
      push(scroller);
      push(rootScope);
    }
    if (typeof document.querySelectorAll === 'function') {
      const selectors = ['[data-chat-history]', '[data-chat-flow]', '[data-conversation-scroll]'];
      for (const sel of selectors) {
        try {
          for (const el of document.querySelectorAll(sel)) {
            if (!el || seen.has(el)) continue;
            if (!isDshElVisible(el)) continue;
            push(el);
          }
        } catch {}
      }
    }
    for (const node of candidates) {
      try {
        const fiberKey = Object.keys(node).find((k) => k.startsWith('__reactFiber'));
        if (!fiberKey) continue;
        let f = resolveCurrentReactFiber(node[fiberKey]);
        for (let i = 0; i < 24 && f; i += 1) {
          if (f.memoizedProps && typeof f.memoizedProps.loadThrough === 'function') {
            return f.memoizedProps.loadThrough;
          }
          f = f.return;
        }
      } catch {}
    }
    return null;
  }

  async function loadDshOlderToItem(item, { scroller } = {}) {
    const seq = Number(item?.idx);
    if (!Number.isFinite(seq)) return false;
    const loadThrough = findDshLoadThroughFn(scroller);
    if (typeof loadThrough !== 'function') return false;
    try {
      let timer = null;
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(resolve, 3500);
      });
      await Promise.race([Promise.resolve(loadThrough(seq)).finally(() => clearTimeout(timer)), timeoutPromise]);
      return true;
    } catch {
      return false;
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
      val === 'turn-process' ||
      val === 'turn_process' ||
      val === 'turn-tail' ||
      val === 'turn_tail' ||
      val === 'context' ||
      val === 'system' ||
      val === 'status' ||
      val === 'compact-checkpoint' ||
      val.includes('reasoning') ||
      val.includes('thinking') ||
      val.includes('tool-call') ||
      val.includes('tool_call') ||
      val.includes('tool-result') ||
      val.includes('tool_result') ||
      val.includes('turn-process') ||
      val.includes('turn_process') ||
      val.includes('turn-tail') ||
      val.includes('turn_tail')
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
      val === 'response' ||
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
    if (el.getAttribute?.('data-turn-process-hidden') === 'true') return null;
    if (el.getAttribute?.('data-step-process') === 'true') return null;

    const groupPart = String(el.getAttribute?.('data-chat-group-part') || '').trim().toLowerCase();
    if (groupPart) {
      if (groupPart === 'reasoning' || groupPart === 'thinking' || classifyRoleToken(groupPart) === 'skip') {
        return null;
      }
      if (groupPart === 'response') return 'assistant';
    }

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

    // Walk up to enclosing group-part / flow / turn / node-key wrapper when leaf carries a generic value
    const flowParent = el.parentElement?.closest?.(
      '[data-chat-group-part], [data-chat-flow-kind], [data-chat-node-key], [data-chat-turn]'
    );
    if (flowParent && flowParent !== el) {
      return inferRoleFromDshNode(flowParent);
    }

    return null;
  }

  function findVisibleDshContainer(selectors) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    const docHasLayout = hasDocumentLayout();
    for (const sel of selectors) {
      let candidates = [];
      try {
        candidates = Array.from(document.querySelectorAll(sel));
      } catch {
        candidates = [];
      }
      const visible = candidates.filter((el) => el && !isInSidebarOrIgnored(el) && isDshElVisible(el));
      if (visible.length === 0) continue;
      if (visible.length === 1) return visible[0];

      let best = visible[0];
      let bestScore = -Infinity;
      for (const el of visible) {
        let score = 0;
        if (!el.closest?.(NON_MAIN_COMPOSER_SELECTOR)) score += 200;
        if (el.querySelector?.(DSH_MSG_HINT_SELECTOR)) score += 100;
        if (docHasLayout && typeof el.getBoundingClientRect === 'function') {
          try {
            const r = el.getBoundingClientRect();
            if (r && r.width > 0 && r.height > 0) {
              score += 100 + Math.min(50, (r.width * r.height) / 50000);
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
    return null;
  }

  function findActiveDshScrollHost() {
    return findVisibleDshContainer(['[data-conversation-scroll]', '[data-conversation-content]', '[data-chat-flow]']);
  }

  function isExcludedProcessOrThinkingEl(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.getAttribute?.('data-turn-process-hidden') === 'true') return true;
    if (node.getAttribute?.('data-step-process') === 'true') return true;
    for (const attr of [
      'data-chat-group-part',
      'data-chat-flow-kind',
      'data-text-interaction-source',
      'data-chat-node-key',
    ]) {
      const val = node.getAttribute?.(attr);
      if (val && classifyRoleToken(val) === 'skip') return true;
    }
    return false;
  }

  function containsExcludedProcessOrThinkingDescendant(root) {
    if (!root || root.nodeType !== 1) return false;
    const stack = root.children ? Array.from(root.children) : [];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || cur.nodeType !== 1) continue;
      if (cur.matches?.(UI_IGNORE_SELECTOR) || cur.matches?.(RAW_HIDDEN_SELECTOR)) continue;
      if (isExcludedProcessOrThinkingEl(cur)) return true;
      if (cur.children && cur.children.length > 0) {
        for (const ch of cur.children) stack.push(ch);
      }
    }
    return false;
  }

  function hasVisibleContentNode(node) {
    if (!node || node.nodeType !== 1 || !isDshElVisible(node)) return false;
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'IMG' || tag === 'VIDEO' || tag === 'AUDIO') return true;
    if (node.querySelector?.('img, video, audio')) return true;
    return Boolean(String(node.innerText ?? node.textContent ?? '').trim());
  }

  function readDshElementText(el) {
    if (!el || !containsExcludedProcessOrThinkingDescendant(el)) return null;
    const parts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = String(node.textContent || '').trim();
        if (t) parts.push(t);
        return;
      }
      if (node.nodeType !== 1) return;
      if (node !== el) {
        if (node.matches?.(UI_IGNORE_SELECTOR) || node.matches?.(RAW_HIDDEN_SELECTOR)) return;
        if (isExcludedProcessOrThinkingEl(node)) return;
        if (!isDshElVisible(node)) return;
      }
      const childNodes =
        node.childNodes && typeof node.childNodes.length === 'number' ? Array.from(node.childNodes) : null;
      if (childNodes && childNodes.length > 0) {
        for (const child of childNodes) walk(child);
        return;
      }
      const children = node.children ? Array.from(node.children) : [];
      if (children.length > 0) {
        for (const child of children) walk(child);
        return;
      }
      const t = String(node.innerText ?? node.textContent ?? '').trim();
      if (t) parts.push(t);
    };
    walk(el);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  function extractAssistantBodyTargets(container) {
    if (!container || container.nodeType !== 1) return [];
    if (!containsExcludedProcessOrThinkingDescendant(container)) {
      return [container];
    }

    const targets = [];
    let hasDirectTextOnMixedParent = false;

    const collectBody = (node) => {
      if (!node || node.nodeType !== 1) return;
      if (node !== container) {
        if (node.matches?.(UI_IGNORE_SELECTOR) || node.matches?.(RAW_HIDDEN_SELECTOR)) return;
        if (isExcludedProcessOrThinkingEl(node)) return;
        if (!isDshElVisible(node)) return;
        if (!containsExcludedProcessOrThinkingDescendant(node)) {
          if (hasVisibleContentNode(node)) {
            targets.push(node);
          }
          return;
        }
      }

      const childNodes =
        node.childNodes && typeof node.childNodes.length === 'number' ? Array.from(node.childNodes) : null;
      if (childNodes && childNodes.length > 0) {
        for (const child of childNodes) {
          if (child.nodeType === 3) {
            if (String(child.textContent || '').trim()) {
              hasDirectTextOnMixedParent = true;
            }
          } else if (child.nodeType === 1) {
            collectBody(child);
          }
        }
        return;
      }

      const children = node.children ? Array.from(node.children) : [];
      for (const child of children) {
        collectBody(child);
      }
    };

    collectBody(container);
    if (hasDirectTextOnMixedParent || targets.length > 1) return [container];
    return targets;
  }

  function hasExcludedFlowAncestor(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (isExcludedProcessOrThinkingEl(cur)) return true;
      if (cur.matches?.('[data-conversation-content], [data-conversation-scroll], [data-chat-flow]')) break;
      cur = cur.parentElement;
    }
    return false;
  }

  function collectDshMessageElements() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
    const scopeSelectors = ['[data-conversation-content]', '[data-conversation-scroll]', '[data-chat-flow]'];
    const visibleScope = findVisibleDshContainer(scopeSelectors);
    let scope = visibleScope;
    if (!scope) {
      const hasAnyContainer = scopeSelectors.some((sel) => {
        try {
          return Array.from(document.querySelectorAll(sel)).some((el) => el && !isInSidebarOrIgnored(el));
        } catch {
          return false;
        }
      });
      if (hasAnyContainer) return [];
      scope = document;
    }

    const entries = [];
    const seenEls = new Set();

    const isNestedWithSeen = (el) => {
      for (const prev of seenEls) {
        if (prev === el || prev.contains?.(el) || el.contains?.(prev)) return true;
      }
      return false;
    };

    const addBySelector = (selector, fixedRole = null, { skipIfOnlyExcludedProcess = false } = {}) => {
      let els = [];
      try {
        els = Array.from(scope.querySelectorAll(selector));
      } catch {
        els = [];
      }
      for (const el of els) {
        if (!el || seenEls.has(el)) continue;
        if (el.closest?.(UI_IGNORE_SELECTOR) || el.closest?.(RAW_HIDDEN_SELECTOR)) continue;
        if (!isDshElVisible(el)) continue;
        if (hasExcludedFlowAncestor(el)) continue;
        if (isNestedWithSeen(el)) continue;
        const role = fixedRole || inferRoleFromDshNode(el);
        if (role !== 'user' && role !== 'assistant') continue;
        if (skipIfOnlyExcludedProcess && role === 'assistant') {
          const targets = extractAssistantBodyTargets(el);
          for (const target of targets) {
            if (!target || seenEls.has(target) || isNestedWithSeen(target)) continue;
            seenEls.add(target);
            entries.push({ el: target, role });
          }
          continue;
        }
        seenEls.add(el);
        entries.push({ el, role });
      }
    };

    // Priority 1: Leaf selectable message sources in DSH
    addBySelector('[data-text-interaction-source]', null, { skipIfOnlyExcludedProcess: true });
    // Priority 2: Explicit user bubble & assistant response containers not already covered above
    addBySelector('[data-message-bubble], [data-chat-group-part="response"]', null, { skipIfOnlyExcludedProcess: true });
    // Priority 3: Explicit flow-kind nodes not already covered (skip pure thinking/reasoning/process wrappers)
    addBySelector('[data-chat-flow-kind]', null, { skipIfOnlyExcludedProcess: true });
    // Priority 4: Keyed chat nodes not already covered
    addBySelector('[data-chat-node-key]', null, { skipIfOnlyExcludedProcess: true });
    // Priority 5: Turn wrappers not already covered
    addBySelector('[data-chat-turn]', null, { skipIfOnlyExcludedProcess: true });
    // Priority 6: Generic role attribute fallback
    addBySelector('[data-message-author-role="user"]', 'user', { skipIfOnlyExcludedProcess: true });
    addBySelector('[data-message-author-role="assistant"]', 'assistant', { skipIfOnlyExcludedProcess: true });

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
          'a[href], [data-conversation-session], [data-session-id], [data-chat-session-id], [data-conversation-id], [data-thread-id], button[data-testid], [role="button"][data-session-id]'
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
        const convSess = String(node.getAttribute?.('data-conversation-session') || '');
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
          convSess === convId ||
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
    userMsgSelector:
      '[data-chat-flow-kind="user"], [data-message-bubble], [data-chat-turn="user"], [data-text-interaction-source="user"]',
    aiMsgSelector:
      '[data-chat-flow-kind="assistant"], [data-chat-flow-kind="assistant-step"], [data-chat-group-part="response"], [data-chat-turn="assistant"], [data-text-interaction-source="assistant"]',
    conversationRootSelector: DSH_CONV_ROOT_SELECTOR,
    nonMainComposerSelector: NON_MAIN_COMPOSER_SELECTOR,
    fallbackFloatWhenNoFooter: true,
    extraTriggerCss: `
      [data-composer-card] [data-ag-nav-trigger="1"]:not([data-ag-nav-floating="1"]) {
        height: 28px;
        margin: 0;
      }
    `,
    findComposerFooter: findDshComposerFooter,
    resolveDockContainer: resolveDshDockContainer,
    getSnapZoneRect: getDshSnapZoneRect,
    loadOlderBtnSelector: '[data-chat-history] button',
    isLoadOlderButtonUsable: isDshLoadOlderButtonUsable,
    isLoadOlderButtonBusy: isDshLoadOlderButtonBusy,
    loadOlderToItem: loadDshOlderToItem,
    collectMessageElements: collectDshMessageElements,
    readElementText: readDshElementText,
    isExcludedElement: hasExcludedFlowAncestor,
    getActiveScrollHost: findActiveDshScrollHost,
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
        attributes: true,
        attributeFilter: ['data-conversation-session', 'data-session-id', 'data-turn-process-hidden'],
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
