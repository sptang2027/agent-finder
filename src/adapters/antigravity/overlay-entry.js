/**
 * agent-finder · Antigravity Desktop standalone browser overlay entry.
 * Uses strictly isolated `window.__agentFinder*` globals so it never interferes
 * with AGY Plus (`window.__agZh*` / `window.__agHud*`).
 *
 * Built into `mac/bin/overlay.generated.mjs` by `tools/build.mjs`.
 */
(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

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
  const VALID_THEMES = new Set(['mix', 'apollo', 'mint', 'sky', 'glass']);
  const NON_MAIN_COMPOSER_SELECTOR =
    '[data-side-panel-composer], [data-testid="side-question-tab-content"], [data-testid="subagent-tab-composer"], [data-testid="voice-dock-composer"]';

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
    return VALID_THEMES.has(raw) ? raw : 'mix';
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
    const stored = loadPref(STORAGE_KEYS.uiTheme);
    if (stored && VALID_THEMES.has(stored)) return stored;
    return 'mix';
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
      const themeAttr = String(root?.getAttribute?.('data-theme') || body?.getAttribute?.('data-theme') || '').toLowerCase();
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

  function resolveConversationId() {
    try {
      const view = document.querySelector?.('[data-testid="conversation-view"][data-cascade-id]');
      const cid = view?.getAttribute?.('data-cascade-id')?.trim();
      if (cid && /^[A-Za-z0-9_-]{1,128}$/.test(cid)) return cid;
    } catch {}
    try {
      const m = String(window.location?.pathname || '').match(/\/c\/([A-Za-z0-9_-]{1,128})(?:\/|$)/);
      if (m) return m[1];
    } catch {}
    return null;
  }

  function hasMainComposer() {
    try {
      const footers = document.querySelectorAll?.('.agy-composer-footer') || [];
      for (const el of footers) {
        if (!el || el.closest?.(NON_MAIN_COMPOSER_SELECTOR)) continue;
        return true;
      }
      return Boolean(document.querySelector?.('[data-testid="conversation-view"]'));
    } catch {
      return false;
    }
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
