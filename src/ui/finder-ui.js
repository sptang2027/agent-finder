/**
 * AntiGravity 2.0 桌面版「右侧极简时间轴 + 居中搜索浮层 + 批注便签一键联动」控制器
 * 设计规范：
 *   - 内置 4 套统一外观（阿波罗 / 薄荷 / 晴空 / 系统，均支持浅/深色自动适配）
 *   - 全量 Shadow DOM 隔离，所有根元素强制携带 data-ag-zh-ui="1" 和 translate="no"
 *   - 零外部依赖，纯原生 JS/CSS，由 tools/build.mjs 剥离 export 后内联至主 Overlay
 */

export function createDesktopNavigatorController({
  detectDarkTheme,
  getLang,
  getLangMode,
  setLangMode: onSetLangMode,
  getUiTheme,
  setUiTheme: onSetUiTheme,
  getRailVisible,
  setRailVisible: onSetRailVisible,
  isEnabled,
  isAnnotatorPanelOpen,
  canAnnotate,
  addToAnnotator,
  getConversationId,
  onTriggerChange,
  hostAdapter = null,
} = {}) {
  const FINDER_UI_ATTR = 'data-agent-finder-ui';
  const RAIL_ATTR = 'data-ag-nav-rail';
  const MODAL_ATTR = 'data-ag-nav-modal';
  const STYLE_ATTR = 'data-ag-nav-style';
  const FLASH_ATTR = 'data-ag-nav-flash';
  const HL_LAYER_ATTR = 'data-ag-nav-hl-layer';
  const TRIGGER_ATTR = 'data-ag-nav-trigger';
  const DOCK_ID_ATTR = 'data-agent-dock-id';
  const SELF_DRAG_ATTR = 'data-agent-self-drag';
  const FLOATING_ATTR = 'data-ag-nav-floating';
  const DOCK_ID_SELF = 'nav';
  const RAW_HIDDEN_SELECTOR = '[data-agent-mark-raw-hidden="1"], [data-ag-annot-raw-hidden="1"]';
  const UI_IGNORE_SELECTOR = '[data-ag-zh-ui="1"], [data-agent-mark-ui="1"]';
  const DOCKED_STORAGE_KEY = 'agentFinderDocked';
  const POS_STORAGE_KEY = 'agentFinderPos';
  const DOCK_ORDER_STORAGE_KEY = 'agentDockOrderV1';
  const LEGACY_DOCK_ORDER_KEY = 'agZhDockOrder';
  const DOCK_SYNC_EVENT = 'agent-dock:sync';
  const DEFAULT_DOCK_ORDER = ['nav', 'toggle', 'hud'];
  const DRAG_DEADZONE_PX = 6;
  const DETACH_VERT_THRESHOLD_PX = 26;
  const SNAP_VERT_THRESHOLD_PX = 34;
  const SNAP_HORIZ_MARGIN_PX = 48;
  const VIEWPORT_PAD_PX = 8;
  const SPRING_SHIFT_TRANSITION = 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)';
  const DARK_ROOT_ATTR = 'data-ag-nav-dark';
  const THEME_ROOT_ATTR = 'data-ag-nav-theme';
  const KEYWORD_HL_NAME = 'ag-nav-keyword';
  const NON_MAIN_COMPOSER_SELECTOR =
    hostAdapter?.nonMainComposerSelector ||
    '[data-side-panel-composer], [data-testid="side-question-tab-content"], [data-testid="subagent-tab-composer"], [data-testid="voice-dock-composer"]';
  const USER_MSG_SELECTOR = hostAdapter?.userMsgSelector || '[data-testid="user-message-content"]';
  const AI_MSG_SELECTOR =
    hostAdapter?.aiMsgSelector ||
    '[data-testid="planner-response-text"], [data-testid="agent-response"] [data-markdown-root], [data-message-author-role="assistant"]';
  const CONV_ROOT_SELECTOR = hostAdapter?.conversationRootSelector || '[data-testid="conversation-view"]';
  const FALLBACK_FLOAT_WHEN_NO_FOOTER = Boolean(hostAdapter?.fallbackFloatWhenNoFooter);
  const onOpenConversation = typeof hostAdapter?.openConversation === 'function' ? hostAdapter.openConversation : null;
  const EXTRA_ROOT_ATTRS =
    hostAdapter?.extraRootAttrs && typeof hostAdapter.extraRootAttrs === 'object'
      ? Object.entries(hostAdapter.extraRootAttrs)
      : [];
  function applyExtraRootAttrs(el) {
    if (!el || !EXTRA_ROOT_ATTRS.length) return;
    for (const [k, v] of EXTRA_ROOT_ATTRS) {
      try {
        el.setAttribute?.(k, String(v));
      } catch {}
    }
  }
  const LONG_PRESS_MS = 450;
  const FLASH_DURATION_MS = 1800;
  const KEYWORD_HL_DURATION_MS = 5500;
  const CARD_HL_DURATION_MS = 3000;
  const HL_FADE_MS = 450;
  const MAX_HIGHLIGHT_RANGES = 120;
  const MAX_SCROLL_STEPS = Number(hostAdapter?.maxScrollSteps) > 0 ? Number(hostAdapter.maxScrollSteps) : 16;
  const SCROLL_STEP_WAIT_MS = Number(hostAdapter?.scrollStepWaitMs) > 0 ? Number(hostAdapter.scrollStepWaitMs) : 50;
  const MAX_SCROLL_WALL_MS = Number(hostAdapter?.maxScrollWallMs) > 0 ? Number(hostAdapter.maxScrollWallMs) : 4000;
  const LOAD_OLDER_BTN_SELECTOR = '[data-testid="load-older-messages-button"]';
  const EFFECTIVE_LOAD_OLDER_SELECTOR = hostAdapter?.loadOlderBtnSelector || LOAD_OLDER_BTN_SELECTOR;
  const MAX_LOAD_OLDER_CLICKS = 25;
  const LOAD_OLDER_POLL_SLICE_MS = 60;
  const EDGE_REVEAL_PX = 26;
  const EDGE_HIDE_DELAY_MS = 220;
  const PAGE_SIZE = 80;

  let enabled = isEnabled !== false;
  let lang = typeof getLang === 'function' ? (getLang() === 'en' ? 'en' : 'zh') : 'zh';
  const normalizeLangMode = (raw) => (raw === 'zh' || raw === 'en' ? raw : 'auto');
  let langMode = normalizeLangMode(typeof getLangMode === 'function' ? getLangMode() : 'auto');
  let railVisible = typeof getRailVisible === 'function' ? getRailVisible() !== false : true;
  const UI_THEME_ORDER = ['apollo', 'mint', 'sky', 'glass'];
  const normalizeNavTheme = (raw) =>
    raw === 'apollo' || raw === 'mint' || raw === 'sky' || raw === 'glass' ? raw : 'apollo';
  let uiTheme = normalizeNavTheme(typeof getUiTheme === 'function' ? getUiTheme() : 'apollo');
  const getRailTheme = () => uiTheme;
  const getModalTheme = () => uiTheme;
  function canAnnotateSafe() {
    if (typeof canAnnotate === 'function') {
      try {
        return Boolean(canAnnotate());
      } catch {
        return false;
      }
    }
    return typeof addToAnnotator === 'function';
  }
  function getThemeDisplayLabel(themeId, curLang) {
    if (curLang === 'en') {
      const enMap = {
        apollo: 'Apollo',
        mint: 'Mint',
        sky: 'Sky',
        glass: 'System',
      };
      return enMap[themeId] || enMap.apollo;
    }
    const zhMap = {
      apollo: '阿波罗',
      mint: '薄荷',
      sky: '晴空',
      glass: '系统',
    };
    return zhMap[themeId] || zhMap.apollo;
  }
  function getLangModeDisplayLabel(mode, curLang) {
    if (mode === 'zh') return '中文';
    if (mode === 'en') return 'EN';
    return curLang === 'en' ? 'Auto' : '自动';
  }
  let mounted = false;
  let isDark = false;
  let modalOpen = false;
  let activeTab = 'current'; // 'current' | 'history'
  let activeFilter = 'all'; // 'all' | 'user' | 'url' | 'media'
  let onlyStarred = false;
  let searchQuery = '';
  let selectedIdx = 0;
  let renderedLimit = PAGE_SIZE;
  let annotatingItemId = null;
  let annotatingDraft = '';
  let stashedAnnotationDraft = null;
  let expandedItemId = null;
  let locatingItemId = null;
  let recordingShortcut = false;
  let hoveredNodeId = null;
  let activeUserIndex = 0;
  let lastConvId = '__default__';
  let lastScrollHost = null;

  let currentMessages = []; // 完整会话条目（user + assistant，融合 DOM 与 SQLite 归档）
  let userNodes = []; // 时间轴用户提问节点
  let visibleResults = []; // 当前搜索浮层渲染结果

  let historyState = {
    revision: '',
    projectLabel: '',
    totalCount: 0,
    items: [],
    status: 'idle',
  };

  let currentHistoryState = {
    revision: '',
    itemCount: 0,
    compactedCount: 0,
    items: [],
    status: 'empty',
  };

  let styleEl = null;
  let railHost = null;
  let railShadow = null;
  let railRoot = null;
  let railBgSvg = null;
  let railBgPath = null;
  let railSearchBtn = null;
  let railTicksEl = null;
  let railDividerEl = null;
  let railBottomBtn = null;
  let previewEl = null;
  let toastEl = null;
  let triggerBtn = null;
  let triggerLabelEl = null;
  let triggerFooter = null;
  let triggerDocked = true;
  let isTriggerCurrentlyDocked = false;
  let floatingPos = null;
  let dockOrder = [...DEFAULT_DOCK_ORDER];
  let dockSlotIndicator = null;
  let triggerDragging = false;
  let triggerDragCleanup = null;
  let triggerStorageHandler = null;
  let triggerDockSyncHandler = null;
  let hlLayerEl = null;

  let modalHost = null;
  let modalShadow = null;
  let modalRoot = null;
  let modalBackdrop = null;
  let modalInput = null;
  let tabCurrentBtn = null;
  let tabHistoryBtn = null;
  let historyMetaEl = null;
  let compactBadgeEl = null;
  let filterWrap = null;
  let starOnlyBtn = null;
  let resultsEl = null;
  let themeBtn = null;
  let langBtn = null;
  let shortcutBtn = null;
  let modalToastEl = null;
  let triggerMenuHost = null;
  let triggerMenuShadow = null;
  let triggerMenuRoot = null;
  let triggerMenuThemeVal = null;
  let triggerMenuLangVal = null;
  let triggerMenuRailTrack = null;
  let triggerMenuRailKnob = null;
  let triggerMenuOpen = false;
  let triggerContextMenuHandler = null;
  let triggerMenuOutsideHandler = null;
  let triggerMenuResizeHandler = null;

  let scrollRaf = null;
  let refreshTimer = null;
  let flashTimer = null;
  let flashTargetEl = null;
  let keywordHighlightTimer = null;
  let hlFadeTimer = null;
  let hlSyncTimers = [];
  let activeHighlightRanges = [];
  let activeHighlightTargetEls = [];
  let activeHighlightCardEl = null;
  let activeHighlightScroller = null;
  let activeHighlightEl = null;
  let activeHighlightQuery = '';
  let scrollStepTimer = null;
  let scrollStepResolve = null;
  let scrollToken = 0;
  let toastTimer = null;
  let longPressTimer = null;
  let longPressFired = false;
  let railTickElements = [];
  let lastRailRenderKey = '';
  let railBaseMetrics = null;
  let railHideTimer = null;
  let isRailRevealed = false;
  let isPointerInEdge = false;
  let isPointerOverRail = false;
  let lastRailPointerY = null;
  let activeDockPeakIdx = -1;
  let railTicksScrollHandler = null;
  let railRootMouseMoveHandler = null;
  let resultsScrollHandler = null;
  let lastModalScrollAt = 0;
  let lastModalPointerX = null;
  let lastModalPointerY = null;
  let lastModalRenderKey = '';
  let lastModalFilterKey = '';
  let bgBulgeCur = 0;
  let bgBulgeTarget = 0;
  let bgCyCur = null;
  let bgCyTarget = null;
  let bgRafId = null;

  const starStore =
    typeof createNavigatorStarStore === 'function'
      ? createNavigatorStarStore()
      : {
          getStars: () => new Set(),
          isStarred: () => false,
          toggleStar: () => false,
        };

  const fallbackDefaultShortcut = {
    code: 'KeyK',
    key: 'k',
    meta: true,
    shift: true,
    alt: false,
    ctrl: false,
  };
  const shortcutStore =
    typeof createShortcutStore === 'function'
      ? createShortcutStore()
      : {
          get: () => ({ ...fallbackDefaultShortcut }),
          set: (s) => (s ? { ...s } : null),
          reset: () => ({ ...fallbackDefaultShortcut }),
        };
  let currentShortcut = shortcutStore.get();

  function formatShortcutLabelSafe(sc) {
    if (typeof formatShortcutLabel === 'function') {
      return formatShortcutLabel(sc);
    }
    return '⌘⇧K';
  }

  function isDesktopTopWindow() {
    try {
      if (typeof window === 'undefined' || typeof location === 'undefined') return false;
      if (window.top !== window.self) return false;
      if (typeof hostAdapter?.isAllowedWindow === 'function') {
        return Boolean(hostAdapter.isAllowedWindow());
      }
      const proto = String(location.protocol || '').toLowerCase();
      if (proto !== 'http:' && proto !== 'https:') return false;
      const host = String(location.hostname || '').toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    } catch {
      return false;
    }
  }

  function resolveActiveScrollHost() {
    if (typeof hostAdapter?.getActiveScrollHost === 'function') {
      try {
        return hostAdapter.getActiveScrollHost() || null;
      } catch {
        return null;
      }
    }
    return null;
  }

  function resolveConversationId() {
    try {
      if (typeof getConversationId === 'function') {
        const val = String(getConversationId() ?? '').trim();
        if (val) return val;
      }
    } catch {}
    try {
      const view = document.querySelector?.('[data-testid="conversation-view"][data-cascade-id]');
      const cid = view?.getAttribute?.('data-cascade-id')?.trim();
      if (cid) return cid;
    } catch {}
    try {
      const m = String(location.pathname || '').match(/\/c\/([A-Za-z0-9_-]{1,128})(?:\/|$)/);
      if (m) return m[1];
    } catch {}
    return '__default__';
  }

  function shortHash(text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    let h = 2166136261;
    const len = Math.min(s.length, 320);
    for (let i = 0; i < len; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `${(h >>> 0).toString(36)}_${s.length}`;
  }

  function getTextLabels() {
    const scLabel = formatShortcutLabelSafe(currentShortcut);
    if (lang === 'en') {
      return {
        searchTip: `Search Chat & Project History (${scLabel})`,
        triggerLabel: 'Find',
        searchPlaceholder: 'Search messages, URLs, files… (multi-word AND)',
        tabCurrent: 'Current Chat',
        tabHistory: 'Project History',
        filterAll: 'All',
        filterUser: 'My Prompts',
        filterUrl: 'URLs',
        filterMedia: 'Media & Files',
        onlyStarred: 'Starred',
        roleUser: 'You',
        roleAi: 'AI',
        actionLocate: 'Locate',
        actionLocating: 'Locating…',
        actionOpen: 'Open',
        actionCopy: 'Copy',
        actionAnnotate: 'Annotate',
        actionStar: '☆ Star',
        actionStarred: '★ Starred',
        starTip: 'Star item',
        unstarTip: 'Remove star',
        actionAddNote: 'Add Note',
        actionCancel: 'Cancel',
        actionCollapse: 'Collapse',
        loadMore: (remaining) => `Load more (${remaining} left)`,
        annotPlaceholder: 'Add a note, e.g. we covered this earlier, please check again…',
        defaultAnnotComment: '(Please revisit this)',
        toastAddedNote: 'Added to annotation notes',
        toastOpenedConv: 'Switched to thread',
        toastOpenFallbackCopied: 'Thread link not found; copied text to clipboard',
        toastCopiedQuote: 'Copied quote to clipboard',
        toastCopiedUrl: 'Copied link to clipboard',
        toastCopiedText: 'Copied to clipboard',
        toastCopyFailed: 'Copy failed, please copy manually',
        toastStarred: 'Starred prompt',
        toastUnstarred: 'Removed star',
        toastExpandedCollapsed: 'This message is in an earlier compacted record; expanded inline',
        toastShortcutSaved: (lbl) => `Shortcut set to ${lbl}`,
        toastShortcutReset: (lbl) => `Reset shortcut to ${lbl}`,
        toastShortcutNeedMod: 'Combine with ⌘ / ⌃ / ⌥',
        emptyCurrent: 'No matching messages in this chat.',
        emptyStarred: 'No starred items yet · Click "☆" on any item or right-click a timeline tick',
        emptyHistory: 'No matching project history yet.',
        historyWaiting: 'Waiting for project history sync…',
        starredBadge: 'Starred',
        previewStarHint: 'Right-click to star',
        compactBadge: 'Incl. pre-compact',
        earlyBadge: 'Early',
        preCompactBadge: 'Pre-compact',
        collapsedPreCompactLabel: 'Pre-compact / Collapsed',
        collapsedEarlyLabel: 'Early / Collapsed',
        matchCountBadge: (n) => `${n} match${n === 1 ? '' : 'es'}`,
        justNow: 'just now',
        hintNav: canAnnotateSafe()
          ? '↑↓ Select · Enter Action · ⌘Enter Annotate · Esc Close'
          : '↑↓ Select · Enter Action · Esc Close',
        menuTheme: 'Theme',
        menuLang: 'Language',
        menuRail: 'Side Timeline',
        menuShortcut: 'Shortcut',
        menuShortcutAction: 'Edit',
        themePill: (lbl) => `Theme: ${lbl}`,
        langPill: (lbl) => `Lang: ${lbl}`,
        shortcutBadge: (lbl) => `Shortcut: ${lbl} · Edit`,
        shortcutRecording: 'Press new shortcut… (Esc cancel · Backspace reset)',
        closeAria: 'Close search',
        untitledConv: 'Untitled chat',
        scrollBottomTip: 'Jump to bottom (latest)',
      };
    }
    return {
      searchTip: `搜索对话与同项目历史 (${scLabel})`,
      triggerLabel: '检索',
      searchPlaceholder: '搜索对话、链接 URL、附件名…（空格多词匹配）',
      tabCurrent: '当前对话',
      tabHistory: '同项目历史',
      filterAll: '全部',
      filterUser: '我的提问',
      filterUrl: '链接 URL',
      filterMedia: '图片与文件',
      onlyStarred: '仅看标星',
      roleUser: '我',
      roleAi: 'AI',
      actionLocate: '定位',
      actionLocating: '定位中…',
      actionOpen: '打开',
      actionCopy: '复制',
      actionAnnotate: '加批注',
      actionStar: '☆ 标星',
      actionStarred: '★ 已标星',
      starTip: '标星收藏',
      unstarTip: '取消标星',
      actionAddNote: '加入便签',
      actionCancel: '取消',
      actionCollapse: '收起',
      loadMore: (remaining) => `加载更多（剩余 ${remaining} 条）`,
      annotPlaceholder: '补充一句，例如：这个之前说过，你再看一眼…',
      defaultAnnotComment: '（请再看一眼这里）',
      toastAddedNote: '已加入本轮批注便签',
      toastOpenedConv: '已切换到对应对话',
      toastOpenFallbackCopied: '未找到侧边栏线程入口，已复制内容到剪贴板',
      toastCopiedQuote: '已复制引用到剪贴板',
      toastCopiedText: '已复制到剪贴板',
      toastCopiedUrl: '已复制链接到剪贴板',
      toastCopyFailed: '复制失败，请手动复制',
      toastStarred: '已标星收藏',
      toastUnstarred: '已取消标星',
      toastExpandedCollapsed: '该消息在早期压缩记录中（当前页面未渲染），已为你展开全文',
      toastShortcutSaved: (lbl) => `快捷键已设为 ${lbl}`,
      toastShortcutReset: (lbl) => `已恢复默认快捷键 ${lbl}`,
      toastShortcutNeedMod: '请搭配 ⌘ / ⌃ / ⌥ 组合键',
      emptyCurrent: '当前对话没有匹配的条目',
      emptyStarred: '还没有标星条目 · 点击条目右上角「☆」或在右侧时间轴右键/长按即可收藏',
      emptyHistory: '暂无匹配的同项目历史记录',
      historyWaiting: '同项目历史索引同步中…',
      starredBadge: '已标星',
      previewStarHint: '右键标星',
      compactBadge: '含压缩前历史',
      earlyBadge: '早期',
      preCompactBadge: '压缩前',
      collapsedPreCompactLabel: '压缩前 / 已折叠',
      collapsedEarlyLabel: '早期 / 已折叠',
      matchCountBadge: (n) => `命中 ${n} 处`,
      justNow: '刚刚',
      hintNav: canAnnotateSafe()
        ? '↑↓ 选择 · Enter 定位/复制 · ⌘Enter 加批注 · Esc 关闭'
        : '↑↓ 选择 · Enter 定位/复制 · Esc 关闭',
      menuTheme: '外观主题',
      menuLang: '界面语言',
      menuRail: '右侧时间轴',
      menuShortcut: '自定义快捷键',
      menuShortcutAction: '点击录制',
      themePill: (lbl) => `主题: ${lbl}`,
      langPill: (lbl) => `语言: ${lbl}`,
      shortcutBadge: (lbl) => `快捷键: ${lbl} · 点击修改`,
      shortcutRecording: '请按下新快捷键…（Esc 取消 · 退格恢复默认）',
      closeAria: '关闭搜索',
      untitledConv: '未命名对话',
      scrollBottomTip: '回到底部（最新消息）',
    };
  }

  function formatRelativeTime(timestampMs) {
    const ts = Number(timestampMs);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    const isEn = lang === 'en';
    if (diffSec < 60) return isEn ? 'just now' : '刚刚';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return isEn ? `${diffMin}m ago` : `${diffMin} 分钟前`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return isEn ? `${diffHour}h ago` : `${diffHour} 小时前`;
    const diffDay = Math.floor(diffHour / 24);
    if (diffDay < 30) return isEn ? `${diffDay}d ago` : `${diffDay} 天前`;
    const diffMonth = Math.floor(diffDay / 30);
    if (diffMonth < 12) return isEn ? `${diffMonth}mo ago` : `${diffMonth} 个月前`;
    const diffYear = Math.floor(diffMonth / 12);
    return isEn ? `${diffYear}y ago` : `${diffYear} 年前`;
  }

  function readElementText(el) {
    if (!el) return '';
    const hiddenRaws = el.querySelectorAll?.(RAW_HIDDEN_SELECTOR) || [];
    for (const hiddenRaw of hiddenRaws) {
      if (isHostExcludedNode(hiddenRaw)) continue;
      const rawText = String(hiddenRaw.textContent || '').replace(/\s+/g, ' ').trim();
      if (rawText) return rawText;
    }
    if (typeof hostAdapter?.readElementText === 'function') {
      try {
        const custom = hostAdapter.readElementText(el);
        if (typeof custom === 'string') return custom.replace(/\s+/g, ' ').trim();
      } catch {}
    }
    const inner = String(el.innerText ?? '').replace(/\s+/g, ' ').trim();
    if (inner) return inner;
    return String(el.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  function isDecorativeIconImg(img) {
    if (!img) return true;
    const src = String(img.getAttribute?.('src') || '');
    if (src.includes('/symbols-icons/')) return true;
    if (img.closest?.('.context-scope-mention')) return true;
    const alt = String(img.getAttribute?.('alt') || '').trim();
    if (!alt) {
      const parsePositiveNum = (v) => {
        if (v === null || v === undefined || v === '') return null;
        const n = Number.parseFloat(String(v));
        return Number.isFinite(n) && n > 0 ? n : null;
      };
      const attrW = parsePositiveNum(img.getAttribute?.('width'));
      const attrH = parsePositiveNum(img.getAttribute?.('height'));
      if (attrW !== null && attrH !== null) {
        if (attrW <= 20 && attrH <= 20) return true;
      } else if (typeof img.getBoundingClientRect === 'function') {
        try {
          const rect = img.getBoundingClientRect();
          const rw = parsePositiveNum(rect?.width);
          const rh = parsePositiveNum(rect?.height);
          if (rw !== null && rh !== null && rw <= 20 && rh <= 20) return true;
        } catch {}
      }
    }
    return false;
  }

  function isInsideOtherMessage(node, selfEl, rootEl) {
    let cur = node;
    while (cur && cur !== rootEl) {
      if (cur === selfEl) return false;
      if (typeof cur.matches === 'function') {
        if (cur.matches(USER_MSG_SELECTOR) || cur.matches(AI_MSG_SELECTOR)) {
          return true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function getSafeUserTurnParent(el) {
    const parent = el?.parentElement;
    const isSafeTurnWrapper =
      parent &&
      parent !== document.body &&
      parent !== document.documentElement &&
      typeof parent.matches === 'function' &&
      !parent.matches(CONV_ROOT_SELECTOR) &&
      !parent.closest?.('[data-ag-zh-ui="1"]');
    if (!isSafeTurnWrapper) return null;
    let userCount = 0;
    let aiCount = 0;
    try {
      userCount = parent.querySelectorAll?.(USER_MSG_SELECTOR)?.length || 0;
      aiCount = parent.querySelectorAll?.(AI_MSG_SELECTOR)?.length || 0;
    } catch {}
    return userCount <= 1 && aiCount === 0 ? parent : null;
  }

  function isHostExcludedNode(node) {
    if (!node || typeof hostAdapter?.isExcludedElement !== 'function') return false;
    try {
      return Boolean(hostAdapter.isExcludedElement(node));
    } catch {
      return false;
    }
  }

  function extractAttachmentsFromElement(el, role = 'assistant') {
    if (!el || typeof el.querySelectorAll !== 'function') return [];
    const seen = new Set();
    const list = [];
    let genericImgIdx = 0;

    const pushName = (rawName, kind) => {
      const name = String(rawName ?? '').trim();
      if (!name || seen.has(name)) return;
      seen.add(name);
      list.push({ name, kind: kind || 'file' });
    };

    const collectFromRoot = (rootEl, isParentScope) => {
      if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
      try {
        const imgs = rootEl.querySelectorAll('img');
        for (const img of imgs) {
          if (img.closest?.('[data-ag-zh-ui="1"]')) continue;
          if (isHostExcludedNode(img)) continue;
          if (isParentScope && (el.contains?.(img) || isInsideOtherMessage(img, el, rootEl))) continue;
          if (isDecorativeIconImg(img)) continue;
          const alt = img.getAttribute?.('alt')?.trim();
          if (alt) {
            pushName(alt, 'image');
          } else {
            const src = String(img.getAttribute?.('src') || '');
            const cleanPath = src.split('?')[0].split('#')[0];
            const isInline = /^(?:data|blob):/i.test(cleanPath);
            const base = !isInline ? cleanPath.split('/').pop() || '' : '';
            if (base && base.length <= 120) {
              pushName(base, 'image');
            } else {
              genericImgIdx += 1;
              pushName(lang === 'en' ? `Image #${genericImgIdx}` : `图片 #${genericImgIdx}`, 'image');
            }
          }
        }
      } catch {}

      try {
        const badges = rootEl.querySelectorAll(
          '[data-testid*="attachment"], [data-testid*="file-title"], [data-testid*="upload"], .file-pill, [data-file-name], [data-file-uri]'
        );
        for (const b of badges) {
          if (b.closest?.('[data-ag-zh-ui="1"]')) continue;
          if (isHostExcludedNode(b)) continue;
          if (isParentScope && (el.contains?.(b) || isInsideOtherMessage(b, el, rootEl))) continue;
          const name =
            b.getAttribute?.('data-file-name') ||
            b.getAttribute?.('title') ||
            readElementText(b);
          if (name && name.length <= 120) {
            pushName(name, 'file');
          }
        }
      } catch {}
    };

    collectFromRoot(el, false);

    // 用户消息的上传缩略图/附件标签有时渲染在 user-message-content 父级一层内
    if (role === 'user') {
      const safeParent = getSafeUserTurnParent(el);
      if (safeParent) {
        collectFromRoot(safeParent, true);
      }
    }

    return list;
  }

  function extractUrlsFromElement(el, text) {
    const out = [];
    const seen = new Set();
    const pushUrl = (u) => {
      const s = String(u ?? '').trim();
      if (!s || !/^https?:\/\/\S+/i.test(s) || seen.has(s)) return;
      seen.add(s);
      out.push(s);
    };

    if (typeof extractUrlsFromText === 'function') {
      for (const u of extractUrlsFromText(text, 20)) pushUrl(u);
    }
    try {
      const anchors = el?.querySelectorAll?.('a[href]') || [];
      for (const a of anchors) {
        if (a.closest?.('[data-ag-zh-ui="1"]')) continue;
        if (isHostExcludedNode(a)) continue;
        const href = a.getAttribute?.('href') || '';
        if (/^https?:\/\//i.test(href)) {
          pushUrl(href);
          if (out.length >= 20) break;
        }
      }
    } catch {}
    return out;
  }

  function collectCurrentMessages() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
      currentMessages = [];
      userNodes = [];
      return;
    }

    const entries = [];
    const seenEls = new Set();

    if (typeof hostAdapter?.collectMessageElements === 'function') {
      let customEntries = [];
      try {
        customEntries = hostAdapter.collectMessageElements() || [];
      } catch {
        customEntries = [];
      }
      for (const item of customEntries) {
        const el = item?.el;
        const role = item?.role === 'user' ? 'user' : 'assistant';
        if (!el || seenEls.has(el)) continue;
        if (el.closest?.(UI_IGNORE_SELECTOR) || el.closest?.(RAW_HIDDEN_SELECTOR)) continue;
        seenEls.add(el);
        entries.push({ el, role });
      }
    } else {
      const addEls = (selector, role) => {
        let els = [];
        try {
          els = Array.from(document.querySelectorAll(selector));
        } catch {
          els = [];
        }
        for (const el of els) {
          if (!el || seenEls.has(el)) continue;
          if (el.closest?.(UI_IGNORE_SELECTOR) || el.closest?.(RAW_HIDDEN_SELECTOR)) continue;
          // 避免同时收录父级与子级容器造成重复条目
          let duplicateAncestor = false;
          for (const prev of seenEls) {
            if (prev.contains?.(el) || el.contains?.(prev)) {
              duplicateAncestor = true;
              break;
            }
          }
          if (duplicateAncestor) continue;
          seenEls.add(el);
          entries.push({ el, role });
        }
      };

      addEls(USER_MSG_SELECTOR, 'user');
      addEls(AI_MSG_SELECTOR, 'assistant');
    }

    // 按 DOM 文档顺序排序
    if (entries.length > 1) {
      entries.sort((a, b) => {
        if (a.el === b.el) return 0;
        if (typeof a.el.compareDocumentPosition === 'function') {
          const pos = a.el.compareDocumentPosition(b.el);
          if (pos & 2) return 1; // DOCUMENT_POSITION_PRECEDING
          if (pos & 4) return -1; // DOCUMENT_POSITION_FOLLOWING
        }
        return 0;
      });
    }

    const hashCounts = new Map();
    const domItems = [];

    for (let i = 0; i < entries.length; i += 1) {
      const { el, role } = entries[i];
      const text = readElementText(el);
      const urls = extractUrlsFromElement(el, text);
      const attachments = extractAttachmentsFromElement(el, role);
      if (!text && urls.length === 0 && attachments.length === 0) continue;

      const baseHash = `${role === 'user' ? 'u' : 'a'}:${shortHash(text || urls.join(',') || attachments.map((a) => a.name).join(','))}`;
      const occ = (hashCounts.get(baseHash) || 0) + 1;
      hashCounts.set(baseHash, occ);
      const id = occ > 1 ? `${baseHash}:${occ}` : baseHash;

      domItems.push({
        id,
        role,
        text,
        urls,
        attachments,
        order: i,
        el,
        inDom: true,
        beforeCompact: false,
      });
    }

    const merged =
      typeof mergeCurrentConversationItems === 'function'
        ? mergeCurrentConversationItems(domItems, currentHistoryState.items)
        : domItems.map((it, idx) => ({ ...it, order: idx, userIndex: 0 }));

    let userIdx = 0;
    const users = [];
    for (let i = 0; i < merged.length; i += 1) {
      const it = merged[i];
      if (it.role === 'user') {
        it.userIndex = ++userIdx;
        users.push(it);
      } else {
        it.userIndex = 0;
      }
    }

    currentMessages = merged;
    userNodes = users;
    if (activeUserIndex >= userNodes.length) {
      activeUserIndex = Math.max(0, userNodes.length - 1);
    }
  }

  async function copyText(text) {
    const val = String(text ?? '');
    if (!val) return false;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(val);
        return true;
      }
    } catch {}
    let ta = null;
    try {
      ta = document.createElement('textarea');
      ta.value = val;
      ta.setAttribute('data-ag-zh-ui', '1');
      applyExtraRootAttrs(ta);
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body?.appendChild(ta);
      ta.select?.();
      return Boolean(document.execCommand?.('copy'));
    } catch {
      return false;
    } finally {
      try {
        ta?.remove?.();
      } catch {}
    }
  }

  function showToast(msg, preferModal = false) {
    const target = preferModal && modalOpen && modalToastEl ? modalToastEl : toastEl;
    if (!target) return;
    target.textContent = String(msg || '');
    target.classList?.add?.('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      toastEl?.classList?.remove?.('is-visible');
      modalToastEl?.classList?.remove?.('is-visible');
    }, 2000);
  }

  function cancelPendingScrollSteps() {
    scrollToken += 1;
    if (scrollStepTimer) {
      clearTimeout(scrollStepTimer);
      scrollStepTimer = null;
    }
    if (scrollStepResolve) {
      const done = scrollStepResolve;
      scrollStepResolve = null;
      done();
    }
  }

  function hasActiveHighlights() {
    return (
      activeHighlightRanges.length > 0 ||
      activeHighlightTargetEls.length > 0 ||
      Boolean(activeHighlightCardEl)
    );
  }

  function clearKeywordHighlights() {
    if (keywordHighlightTimer) {
      clearTimeout(keywordHighlightTimer);
      keywordHighlightTimer = null;
    }
    if (hlFadeTimer) {
      clearTimeout(hlFadeTimer);
      hlFadeTimer = null;
    }
    if (hlSyncTimers.length > 0) {
      for (const timer of hlSyncTimers) {
        clearTimeout(timer);
      }
      hlSyncTimers = [];
    }
    activeHighlightRanges = [];
    activeHighlightTargetEls = [];
    activeHighlightCardEl = null;
    activeHighlightScroller = null;
    activeHighlightEl = null;
    activeHighlightQuery = '';
    try {
      if (typeof CSS !== 'undefined' && CSS?.highlights && typeof CSS.highlights.delete === 'function') {
        CSS.highlights.delete(KEYWORD_HL_NAME);
      }
    } catch {}
    if (hlLayerEl) {
      hlLayerEl.classList?.remove?.('is-fading');
      hlLayerEl.textContent = '';
    }
  }

  function ensureHighlightLayer() {
    if (hlLayerEl && hlLayerEl.isConnected !== false) return hlLayerEl;
    if (!document.body || typeof document.createElement !== 'function') return null;
    const existing = document.querySelector?.(`[${HL_LAYER_ATTR}="1"]`);
    if (existing) {
      hlLayerEl = existing;
      return hlLayerEl;
    }
    const layer = document.createElement('div');
    layer.setAttribute(HL_LAYER_ATTR, '1');
    layer.setAttribute(FINDER_UI_ATTR, '1');
    layer.setAttribute('data-ag-zh-ui', '1');
    layer.setAttribute('translate', 'no');
    applyExtraRootAttrs(layer);
    layer.style.position = 'fixed';
    layer.style.inset = '0';
    layer.style.pointerEvents = 'none';
    layer.style.zIndex = '2147483630';
    layer.style.overflow = 'hidden';
    document.body.appendChild(layer);
    hlLayerEl = layer;
    return hlLayerEl;
  }

  function renderHighlightOverlayRects() {
    if (!hasActiveHighlights()) {
      if (hlLayerEl) hlLayerEl.textContent = '';
      return;
    }
    const layer = ensureHighlightLayer();
    if (!layer || typeof document.createElement !== 'function') return;
    layer.textContent = '';

    const vw = Number(window.innerWidth) || 1280;
    const vh = Number(window.innerHeight) || 800;

    const intersectClip = (clip, targetEl) => {
      if (
        !targetEl ||
        targetEl.isConnected === false ||
        typeof targetEl.getBoundingClientRect !== 'function'
      ) {
        return clip;
      }
      try {
        const sr = targetEl.getBoundingClientRect();
        if (sr && Number(sr.width) > 0 && Number(sr.height) > 0) {
          return {
            left: Math.max(clip.left, Number(sr.left) || 0),
            top: Math.max(clip.top, Number(sr.top) || 0),
            right: Math.min(clip.right, Number(sr.right) || vw),
            bottom: Math.min(clip.bottom, Number(sr.bottom) || vh),
          };
        }
      } catch {}
      return clip;
    };

    const appendClippedRect = (rect, clip, className) => {
      if (!rect) return;
      const rw = Number(rect.width);
      const rh = Number(rect.height);
      if (!(rw >= 1) || !(rh >= 1)) return;
      const rLeft = Number(rect.left) || 0;
      const rTop = Number(rect.top) || 0;
      const rRight = Number.isFinite(Number(rect.right)) ? Number(rect.right) : rLeft + rw;
      const rBottom = Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : rTop + rh;

      const left = Math.max(rLeft, clip.left);
      const top = Math.max(rTop, clip.top);
      const right = Math.min(rRight, clip.right);
      const bottom = Math.min(rBottom, clip.bottom);
      if (right - left < 1 || bottom - top < 1) return;

      const block = document.createElement('div');
      block.className = className;
      block.setAttribute('data-ag-zh-ui', '1');
      block.setAttribute('translate', 'no');
      block.style.left = `${left.toFixed(1)}px`;
      block.style.top = `${top.toFixed(1)}px`;
      block.style.width = `${(right - left).toFixed(1)}px`;
      block.style.height = `${(bottom - top).toFixed(1)}px`;
      layer.appendChild(block);
    };

    const baseClip = intersectClip(
      { left: 0, top: 0, right: vw, bottom: vh },
      activeHighlightScroller
    );

    // 1) 消息整块卡片高亮（仅裁剪在滚动容器与视口内，不受消息自身 overflow-hidden 影响）
    if (
      activeHighlightCardEl &&
      activeHighlightCardEl.isConnected !== false &&
      typeof activeHighlightCardEl.getBoundingClientRect === 'function'
    ) {
      try {
        appendClippedRect(
          activeHighlightCardEl.getBoundingClientRect(),
          baseClip,
          'ag-nav-hl-card-rect'
        );
      } catch {}
    }

    // 2) 目标元素高亮（URL <a>、非装饰 <img>、附件标签）
    for (const targetEl of activeHighlightTargetEls) {
      if (
        !targetEl ||
        targetEl.isConnected === false ||
        typeof targetEl.getBoundingClientRect !== 'function'
      ) {
        continue;
      }
      try {
        appendClippedRect(targetEl.getBoundingClientRect(), baseClip, 'ag-nav-hl-rect');
      } catch {}
    }

    // 3) 纯文本命中范围高亮（额外受 overflow-hidden/clip 的消息容器裁剪）
    if (activeHighlightRanges.length > 0) {
      let rangeClip = baseClip;
      if (activeHighlightEl && activeHighlightEl.isConnected !== false) {
        let isClipped = false;
        try {
          if (
            activeHighlightEl.classList?.contains?.('overflow-hidden') ||
            String(activeHighlightEl.className || '').includes('overflow-hidden')
          ) {
            isClipped = true;
          }
          if (typeof window.getComputedStyle === 'function') {
            const cs = window.getComputedStyle(activeHighlightEl);
            const ox = String(cs?.overflowX || cs?.overflow || '').toLowerCase();
            const oy = String(cs?.overflowY || cs?.overflow || '').toLowerCase();
            if (ox === 'hidden' || ox === 'clip' || oy === 'hidden' || oy === 'clip') {
              isClipped = true;
            }
          }
        } catch {}
        if (isClipped) {
          rangeClip = intersectClip(baseClip, activeHighlightEl);
        }
      }

      for (const range of activeHighlightRanges) {
        let rects = [];
        try {
          if (typeof range?.getClientRects === 'function') {
            rects = Array.from(range.getClientRects() || []);
          } else if (typeof range?.getBoundingClientRect === 'function') {
            const single = range.getBoundingClientRect();
            if (single) rects = [single];
          }
        } catch {
          rects = [];
        }
        for (const rect of rects) {
          appendClippedRect(rect, rangeClip, 'ag-nav-hl-rect');
        }
      }
    }
  }

  function escapeRegExpLocal(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function tokenizeQuerySimple(query) {
    const raw = String(query ?? '').trim();
    if (!raw) return [];
    const seen = new Set();
    const out = [];
    for (const part of raw.split(/\s+/)) {
      const t = part.trim().toLowerCase();
      if (!t || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
    return out;
  }

  function expandCollapsedUserMessageIfNeeded(el, firstRange) {
    if (!el || !firstRange || typeof el.getBoundingClientRect !== 'function') return false;
    const isUserMsg = Boolean(
      el.matches?.(USER_MSG_SELECTOR) ||
      (el.classList?.contains?.('overflow-hidden') && el.classList?.contains?.('cursor-pointer')) ||
      (String(el.className || '').includes('overflow-hidden') && String(el.className || '').includes('cursor-pointer'))
    );
    if (!isUserMsg) return false;
    const sh = Number(el.scrollHeight) || 0;
    const ch = Number(el.clientHeight) || 0;
    if (!(sh > ch + 4)) return false;
    try {
      const elRect = el.getBoundingClientRect();
      const rangeRect = firstRange.getBoundingClientRect?.();
      if (!elRect || !rangeRect) return false;
      const elBottom = Number(elRect.bottom);
      const rangeBottom = Number(rangeRect.bottom);
      if (Number.isFinite(elBottom) && Number.isFinite(rangeBottom) && rangeBottom > elBottom - 2) {
        el.click?.();
        return true;
      }
    } catch {}
    return false;
  }

  function extractKeywordRanges(el, query) {
    const tokens = tokenizeQuerySimple(query);
    const ranges = [];
    let firstRange = null;
    if (!el || tokens.length === 0) return { ranges, firstRange };

    try {
      if (
        typeof document.createTreeWalker === 'function' &&
        typeof document.createRange === 'function' &&
        typeof NodeFilter !== 'undefined'
      ) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const segments = [];
        let fullText = '';
        let node;
        while ((node = walker.nextNode())) {
          if (node.parentElement?.closest?.(UI_IGNORE_SELECTOR)) continue;
          if (node.parentElement?.closest?.(RAW_HIDDEN_SELECTOR)) continue;
          const text = String(node.nodeValue ?? '');
          if (!text) continue;
          const start = fullText.length;
          fullText += text;
          segments.push({ node, start, end: fullText.length });
        }

        const resolvePos = (charPos, isEnd) => {
          for (let i = 0; i < segments.length; i += 1) {
            const seg = segments[i];
            if (isEnd ? charPos > seg.start && charPos <= seg.end : charPos >= seg.start && charPos < seg.end) {
              return { node: seg.node, offset: charPos - seg.start };
            }
          }
          return null;
        };

        if (fullText && segments.length > 0) {
          const sortedTokens = [...tokens].sort((a, b) => b.length - a.length);
          const spans = [];
          for (const tk of sortedTokens) {
            if (!tk || spans.length >= MAX_HIGHLIGHT_RANGES) continue;
            const re = new RegExp(escapeRegExpLocal(tk), 'gi');
            let match;
            while ((match = re.exec(fullText)) !== null && spans.length < MAX_HIGHLIGHT_RANGES) {
              if (!match[0]) {
                re.lastIndex += 1;
                continue;
              }
              const s = match.index;
              const e = s + match[0].length;
              if (!spans.some((prev) => s < prev.end && e > prev.start)) {
                spans.push({ start: s, end: e });
              }
            }
          }

          spans.sort((a, b) => a.start - b.start || a.end - b.end);
          for (const sp of spans) {
            if (ranges.length >= MAX_HIGHLIGHT_RANGES) break;
            const startPos = resolvePos(sp.start, false);
            const endPos = resolvePos(sp.end, true);
            if (!startPos || !endPos) continue;
            const range = document.createRange();
            range.setStart(startPos.node, startPos.offset);
            range.setEnd(endPos.node, endPos.offset);
            ranges.push(range);
            if (!firstRange) firstRange = range;
          }
        }
      }
    } catch {}

    return { ranges, firstRange };
  }

  function applyNativeHighlightRanges(ranges) {
    try {
      if (
        typeof CSS !== 'undefined' &&
        CSS?.highlights &&
        typeof CSS.highlights.set === 'function' &&
        typeof Highlight === 'function'
      ) {
        CSS.highlights.set(KEYWORD_HL_NAME, new Highlight(...ranges));
      }
    } catch {}
  }

  function findHighlightTargetElements(el, query, focusFilter = 'all') {
    if (!el || typeof el.querySelectorAll !== 'function') return [];
    const tokens = tokenizeQuerySimple(query);
    const MAX_TARGETS = 10;
    const isUserMsg = Boolean(el.matches?.(USER_MSG_SELECTOR));
    const roots = [{ root: el, isParentScope: false }];
    if (isUserMsg) {
      const safeParent = getSafeUserTurnParent(el);
      if (safeParent) roots.push({ root: safeParent, isParentScope: true });
    }
    const seen = new Set();
    const targets = [];
    const addTarget = (node) => {
      if (!node || seen.has(node) || targets.length >= MAX_TARGETS) return;
      seen.add(node);
      targets.push(node);
    };
    const shouldSkip = (node, rootObj) => {
      if (!node || node.closest?.(UI_IGNORE_SELECTOR) || node.closest?.(RAW_HIDDEN_SELECTOR)) {
        return true;
      }
      if (rootObj.isParentScope && (el.contains?.(node) || isInsideOtherMessage(node, el, rootObj.root))) {
        return true;
      }
      return false;
    };
    const badgeSelector =
      '[data-testid*="attachment"], [data-testid*="file-title"], [data-testid*="upload"], .file-pill, [data-file-name], [data-file-uri]';

    if (tokens.length > 0) {
      for (const rootObj of roots) {
        if (targets.length >= MAX_TARGETS) break;
        try {
          const anchors = rootObj.root.querySelectorAll('a[href]') || [];
          for (const a of anchors) {
            if (targets.length >= MAX_TARGETS) break;
            if (shouldSkip(a, rootObj)) continue;
            const hay = `${String(a.getAttribute?.('href') || '')} ${readElementText(a)}`.toLowerCase();
            if (tokens.some((tk) => hay.includes(tk))) addTarget(a);
          }
        } catch {}
        try {
          const imgs = rootObj.root.querySelectorAll('img') || [];
          for (const img of imgs) {
            if (targets.length >= MAX_TARGETS) break;
            if (shouldSkip(img, rootObj) || isDecorativeIconImg(img)) continue;
            const hay = [
              img.getAttribute?.('alt') || '',
              img.getAttribute?.('src') || '',
              img.getAttribute?.('data-file-name') || '',
              img.getAttribute?.('title') || '',
            ]
              .join(' ')
              .toLowerCase();
            if (tokens.some((tk) => hay.includes(tk))) addTarget(img);
          }
        } catch {}
        try {
          const badges = rootObj.root.querySelectorAll(badgeSelector) || [];
          for (const b of badges) {
            if (targets.length >= MAX_TARGETS) break;
            if (shouldSkip(b, rootObj)) continue;
            const hay = [
              b.getAttribute?.('data-file-name') || '',
              b.getAttribute?.('title') || '',
              readElementText(b),
            ]
              .join(' ')
              .toLowerCase();
            if (tokens.some((tk) => hay.includes(tk))) addTarget(b);
          }
        } catch {}
      }
      return targets;
    }

    if (focusFilter === 'url') {
      try {
        const anchors = el.querySelectorAll('a[href]') || [];
        for (const a of anchors) {
          if (targets.length >= MAX_TARGETS) break;
          if (a.closest?.(UI_IGNORE_SELECTOR) || a.closest?.(RAW_HIDDEN_SELECTOR)) continue;
          addTarget(a);
        }
      } catch {}
      return targets;
    }

    if (focusFilter === 'media') {
      for (const rootObj of roots) {
        if (targets.length >= MAX_TARGETS) break;
        try {
          const imgs = rootObj.root.querySelectorAll('img') || [];
          for (const img of imgs) {
            if (targets.length >= MAX_TARGETS) break;
            if (shouldSkip(img, rootObj) || isDecorativeIconImg(img)) continue;
            addTarget(img);
          }
        } catch {}
        try {
          const badges = rootObj.root.querySelectorAll(badgeSelector) || [];
          for (const b of badges) {
            if (targets.length >= MAX_TARGETS) break;
            if (shouldSkip(b, rootObj)) continue;
            addTarget(b);
          }
        } catch {}
      }
    }
    return targets;
  }

  function scheduleHighlightTimers(durationMs) {
    for (const delay of [50, 160, 350, 650, 1000]) {
      const timer = setTimeout(() => {
        hlSyncTimers = hlSyncTimers.filter((t) => t !== timer);
        if (!mounted || !hasActiveHighlights()) return;
        if (activeHighlightRanges.length > 0) {
          const hasDisconnected = activeHighlightRanges.some(
            (r) => r?.startContainer?.isConnected === false
          );
          if (hasDisconnected && activeHighlightEl?.isConnected) {
            const refreshed = extractKeywordRanges(activeHighlightEl, activeHighlightQuery);
            if (refreshed.ranges.length > 0) {
              activeHighlightRanges = refreshed.ranges;
              applyNativeHighlightRanges(refreshed.ranges);
            }
          }
        }
        renderHighlightOverlayRects();
      }, delay);
      hlSyncTimers.push(timer);
    }
    const fadeDelay = Math.max(0, durationMs - HL_FADE_MS);
    hlFadeTimer = setTimeout(() => {
      hlFadeTimer = null;
      hlLayerEl?.classList?.add?.('is-fading');
    }, fadeDelay);
    keywordHighlightTimer = setTimeout(() => {
      clearKeywordHighlights();
    }, durationMs);
  }

  function scrollTargetToCenter(target, fallbackEl, { instant = false } = {}) {
    try {
      if (target && typeof target.getBoundingClientRect === 'function') {
        const rect = target.getBoundingClientRect();
        if (rect && (rect.height > 0 || rect.width > 0)) {
          const vh = Number(window.innerHeight) || 800;
          const anchor = fallbackEl || (target.nodeType === 1 ? target : null);
          const scroller = findChatScrollContainer(anchor);
          if (scroller && typeof scroller.getBoundingClientRect === 'function') {
            const sr = scroller.getBoundingClientRect();
            const targetCenter = sr.top + sr.height / 2;
            const delta = rect.top + rect.height / 2 - targetCenter;
            const nextTop = Math.max(0, (Number(scroller.scrollTop) || 0) + delta);
            const useInstant = instant === true || Math.abs(delta) > 900;
            if (typeof scroller.scrollTo === 'function') {
              try {
                scroller.scrollTo({ top: nextTop, behavior: useInstant ? 'instant' : 'smooth' });
              } catch {
                scroller.scrollTop = nextTop;
              }
            } else {
              scroller.scrollTop = nextTop;
            }
            return true;
          }
          const deltaWin = rect.top - vh / 2;
          if (typeof window.scrollTo === 'function' && Math.abs(deltaWin) > 10) {
            const nextWinTop = Math.max(0, (Number(window.scrollY) || 0) + deltaWin);
            const useInstant = instant === true || Math.abs(deltaWin) > 900;
            try {
              window.scrollTo({ top: nextWinTop, behavior: useInstant ? 'instant' : 'smooth' });
            } catch {
              window.scrollTo(0, nextWinTop);
            }
            return true;
          }
        }
      }
    } catch {}
    try {
      const scrollNode =
        target?.nodeType === 1 ? target : target?.startContainer?.parentElement || fallbackEl;
      scrollNode?.scrollIntoView?.({ behavior: instant ? 'instant' : 'smooth', block: 'center' });
      return true;
    } catch {
      try {
        fallbackEl?.scrollIntoView?.();
        return true;
      } catch {
        return false;
      }
    }
  }

  function highlightMatchedKeywordsInElement(el, query, { instant = false } = {}) {
    clearKeywordHighlights();
    const tokens = tokenizeQuerySimple(query);
    if (!el || tokens.length === 0) return { count: 0, firstRange: null };

    activeHighlightEl = el;
    activeHighlightQuery = query;

    let { ranges, firstRange } = extractKeywordRanges(el, query);

    if (firstRange) {
      const expanded = expandCollapsedUserMessageIfNeeded(el, firstRange);
      if (expanded && firstRange.startContainer?.isConnected === false) {
        ({ ranges, firstRange } = extractKeywordRanges(el, query));
      }
    }

    if (firstRange) {
      scrollTargetToCenter(firstRange, el, { instant });
    }

    if (ranges.length > 0) {
      activeHighlightRanges = ranges;
      activeHighlightScroller = findChatScrollContainer(el);
      applyNativeHighlightRanges(ranges);
      renderHighlightOverlayRects();
      scheduleHighlightTimers(KEYWORD_HL_DURATION_MS);
    } else {
      activeHighlightEl = null;
      activeHighlightQuery = '';
    }

    return { count: ranges.length, firstRange };
  }

  function clearFlash() {
    if (flashTimer) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    if (flashTargetEl) {
      try {
        flashTargetEl.removeAttribute?.(FLASH_ATTR);
      } catch {}
      flashTargetEl = null;
    }
  }

  function flashElement(el) {
    clearFlash();
    if (!el) return;
    flashTargetEl = el;
    try {
      el.setAttribute?.(FLASH_ATTR, '1');
    } catch {}
    flashTimer = setTimeout(() => {
      clearFlash();
    }, FLASH_DURATION_MS);
  }

  function findChatScrollContainer(anchorEl) {
    const isScrollable = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const sh = Number(el.scrollHeight) || 0;
      const ch = Number(el.clientHeight) || 0;
      if (sh <= ch + 16) return false;
      if (typeof window.getComputedStyle === 'function') {
        try {
          const cs = window.getComputedStyle(el);
          const oy = String(cs?.overflowY || cs?.overflow || '').toLowerCase();
          return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
        } catch {}
      }
      return true;
    };

    try {
      let cur = anchorEl?.parentElement || null;
      while (cur) {
        if (isScrollable(cur)) return cur;
        cur = cur.parentElement;
      }
    } catch {}

    try {
      const candidates = [
        resolveActiveScrollHost(),
        document.querySelector?.(CONV_ROOT_SELECTOR),
        ...currentMessages.filter((m) => m.el && m.el.isConnected).slice(0, 3).map((m) => m.el),
      ].filter(Boolean);
      for (const node of candidates) {
        let cur = node;
        while (cur) {
          if (isScrollable(cur)) return cur;
          cur = cur.parentElement;
        }
      }
    } catch {}
    return null;
  }

  function locateElementWithHighlight(el, query, { instant = false, focusFilter = 'all' } = {}) {
    if (!el) return false;
    const hl =
      query && String(query).trim()
        ? highlightMatchedKeywordsInElement(el, query, { instant })
        : { count: 0, firstRange: null };
    if (!hl.firstRange) {
      clearKeywordHighlights();
      const targetEls = findHighlightTargetElements(el, query, focusFilter);
      activeHighlightEl = el;
      activeHighlightCardEl = el;
      activeHighlightTargetEls = targetEls;
      activeHighlightScroller = findChatScrollContainer(el);
      scrollTargetToCenter(targetEls[0] || el, el, { instant });
      renderHighlightOverlayRects();
      scheduleHighlightTimers(CARD_HL_DURATION_MS);
    }
    flashElement(el);
    return true;
  }

  function scrollToConversationBottom() {
    cancelPendingScrollSteps();
    let lastDomEl = null;
    for (let i = currentMessages.length - 1; i >= 0; i -= 1) {
      const el = currentMessages[i]?.el;
      if (el && el.isConnected !== false) {
        lastDomEl = el;
        break;
      }
    }
    if (!lastDomEl) {
      for (let i = userNodes.length - 1; i >= 0; i -= 1) {
        const el = userNodes[i]?.el;
        if (el && el.isConnected !== false) {
          lastDomEl = el;
          break;
        }
      }
    }
    const anchor = lastDomEl || resolveActiveScrollHost() || document.querySelector?.(CONV_ROOT_SELECTOR) || null;
    const scroller = findChatScrollContainer(anchor);
    if (scroller) {
      const targetTop = Number(scroller.scrollHeight) || 0;
      if (typeof scroller.scrollTo === 'function') {
        try {
          scroller.scrollTo({ top: targetTop, behavior: 'smooth' });
        } catch {
          scroller.scrollTop = targetTop;
        }
      } else {
        scroller.scrollTop = targetTop;
      }
    } else if (lastDomEl) {
      try {
        lastDomEl.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
      } catch {
        lastDomEl.scrollIntoView?.(false);
      }
    } else {
      const docTop = Number(document.documentElement?.scrollHeight) || 0;
      try {
        window.scrollTo?.({ top: docTop, behavior: 'smooth' });
      } catch {
        window.scrollTo?.(0, docTop);
      }
    }
    clearKeywordHighlights();
    hidePreview();
    if (railTicksEl) {
      railTicksEl.scrollTop = Number(railTicksEl.scrollHeight) || 0;
    }
    activeUserIndex = Math.max(0, userNodes.length - 1);
    updateActiveTickVisual();
  }

  function normalizeComparableLocal(text) {
    if (typeof normalizeComparableText === 'function') {
      return normalizeComparableText(text);
    }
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

  function isNormPrefixOrContained(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.length >= 48 && b.length >= 48 && a.slice(0, 48) === b.slice(0, 48)) return true;
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length <= b.length ? b : a;
    return shorter.length >= 16 && longer.includes(shorter);
  }

  function computeBigramSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) {
      return a.includes(b) || b.includes(a) ? 0.5 : 0;
    }
    const setA = new Set();
    for (let i = 0; i <= a.length - 2; i += 1) setA.add(a.slice(i, i + 2));
    const setB = new Set();
    for (let i = 0; i <= b.length - 2; i += 1) setB.add(b.slice(i, i + 2));
    let hits = 0;
    for (const g of setA) {
      if (setB.has(g)) hits += 1;
    }
    const union = setA.size + setB.size - hits;
    return union > 0 ? hits / union : 0;
  }

  function findConnectedItemMatch(targetItem, query = '') {
    if (!targetItem) return null;
    if (targetItem.el && targetItem.el.isConnected !== false) {
      return targetItem;
    }
    collectCurrentMessages();
    const byId = currentMessages.find((m) => m.id === targetItem.id && m.el && m.el.isConnected !== false);
    if (byId) return byId;

    const connectedSameRole = currentMessages.filter(
      (m) => m.el && m.el.isConnected !== false && m.role === targetItem.role
    );
    if (connectedSameRole.length === 0) return null;

    const targetNorm = normalizeComparableLocal(targetItem.text);
    const targetCompact = targetNorm.replace(/\s+/g, '');
    if (targetNorm) {
      const exact = connectedSameRole.find((m) => normalizeComparableLocal(m.text) === targetNorm);
      if (exact) return exact;
      const loose = connectedSameRole.find((m) => {
        const mNorm = normalizeComparableLocal(m.text);
        if (isNormPrefixOrContained(mNorm, targetNorm)) return true;
        return isNormPrefixOrContained(mNorm.replace(/\s+/g, ''), targetCompact);
      });
      if (loose) return loose;
    }

    if (!targetNorm && Array.isArray(targetItem.attachments) && targetItem.attachments.length > 0) {
      const pureAttCandidates = connectedSameRole.filter(
        (m) =>
          !normalizeComparableLocal(m.text) &&
          Array.isArray(m.attachments) &&
          m.attachments.length > 0
      );
      if (pureAttCandidates.length > 0) {
        const toAttNameSet = (atts) => {
          const s = new Set();
          for (const a of atts) {
            const raw = typeof a === 'string' ? a : a?.name;
            const norm = String(raw ?? '').toLowerCase().replace(/\s+/g, '');
            if (norm) s.add(norm);
          }
          return s;
        };
        const targetNames = toAttNameSet(targetItem.attachments);
        if (targetNames.size > 0) {
          let bestCand = null;
          let bestOverlap = 0;
          for (const cand of pureAttCandidates) {
            const candNames = toAttNameSet(cand.attachments);
            let overlap = 0;
            for (const n of targetNames) {
              if (candNames.has(n)) overlap += 1;
            }
            if (overlap > bestOverlap) {
              bestOverlap = overlap;
              bestCand = cand;
            }
          }
          if (bestCand && bestOverlap > 0) return bestCand;
        }
      }
    }

    // 兜底：仅保留高相似度 Markdown/DOM 格式差异匹配（>= 0.55），杜绝误跳无关消息
    if (targetCompact.length >= 16) {
      const tokens = tokenizeQuerySimple(query);
      let bestMatch = null;
      let bestHasAll = false;
      let bestSim = -1;
      for (const m of connectedSameRole) {
        const mNorm = normalizeComparableLocal(m.text);
        const mCompact = mNorm.replace(/\s+/g, '');
        if (!mCompact) continue;
        const sim = computeBigramSimilarity(mCompact, targetCompact);
        if (sim < 0.55) continue;
        let hasAll = false;
        if (tokens.length > 0) {
          const rawLower = String(m.text ?? '').toLowerCase();
          hasAll = tokens.every((tk) => {
            if (rawLower.includes(tk)) return true;
            const tkNorm = normalizeComparableLocal(tk);
            return Boolean(tkNorm) && mNorm.includes(tkNorm);
          });
        }
        const isBetter =
          !bestMatch ||
          (hasAll && !bestHasAll) ||
          (hasAll === bestHasAll && sim > bestSim);
        if (isBetter) {
          bestMatch = m;
          bestHasAll = hasAll;
          bestSim = sim;
        }
      }
      if (bestMatch) return bestMatch;
    }
    return null;
  }

  function locateItem(item, query = '', opts = {}) {
    const matched = findConnectedItemMatch(item, query);
    if (!matched?.el) return false;
    return locateElementWithHighlight(matched.el, query, opts);
  }

  function waitScrollStep(ms) {
    return new Promise((resolve) => {
      if (scrollStepTimer) clearTimeout(scrollStepTimer);
      if (scrollStepResolve) {
        const prev = scrollStepResolve;
        scrollStepResolve = null;
        prev();
      }
      scrollStepResolve = resolve;
      scrollStepTimer = setTimeout(() => {
        scrollStepTimer = null;
        if (scrollStepResolve === resolve) {
          scrollStepResolve = null;
        }
        resolve();
      }, ms);
    });
  }

  function isLoadOlderButtonUsable(btn) {
    if (!btn || btn.isConnected === false) return false;
    if (btn.closest?.('[data-ag-zh-ui="1"]')) return false;
    if (typeof hostAdapter?.isLoadOlderButtonUsable === 'function') {
      try {
        return Boolean(hostAdapter.isLoadOlderButtonUsable(btn));
      } catch {
        return false;
      }
    }
    if (btn.disabled === true) return false;
    if (typeof btn.hasAttribute === 'function' && btn.hasAttribute('disabled')) return false;
    if (typeof btn.getAttribute === 'function') {
      if (btn.getAttribute('disabled') !== null) return false;
      const ariaDisabled = String(btn.getAttribute('aria-disabled') || '').toLowerCase();
      if (ariaDisabled === 'true') return false;
    }
    return true;
  }

  function isLoadOlderButtonBusy(btn) {
    if (!btn || btn.isConnected === false) return false;
    if (typeof hostAdapter?.isLoadOlderButtonBusy === 'function') {
      try {
        return Boolean(hostAdapter.isLoadOlderButtonBusy(btn));
      } catch {}
    }
    return false;
  }

  function queryRawLoadOlderButton(scroller) {
    try {
      const roots = [
        scroller,
        resolveActiveScrollHost(),
        document.querySelector?.(CONV_ROOT_SELECTOR),
      ].filter(Boolean);
      for (const root of roots) {
        if (typeof root.querySelectorAll === 'function') {
          const btns = root.querySelectorAll(EFFECTIVE_LOAD_OLDER_SELECTOR) || [];
          for (const btn of btns) {
            if (btn && btn.isConnected !== false && !btn.closest?.('[data-ag-zh-ui="1"]')) return btn;
          }
        } else if (typeof root.querySelector === 'function') {
          const btn = root.querySelector(EFFECTIVE_LOAD_OLDER_SELECTOR);
          if (btn && btn.isConnected !== false && !btn.closest?.('[data-ag-zh-ui="1"]')) return btn;
        }
      }
      if (typeof document.querySelectorAll === 'function') {
        const allBtns = document.querySelectorAll(EFFECTIVE_LOAD_OLDER_SELECTOR) || [];
        for (const btn of allBtns) {
          if (btn && btn.isConnected !== false && !btn.closest?.('[data-ag-zh-ui="1"]')) return btn;
        }
      } else if (typeof document.querySelector === 'function') {
        const fallback = document.querySelector(EFFECTIVE_LOAD_OLDER_SELECTOR);
        if (fallback && fallback.isConnected !== false && !fallback.closest?.('[data-ag-zh-ui="1"]')) return fallback;
      }
    } catch {}
    return null;
  }

  function findLoadOlderMessagesButton(scroller) {
    const btn = queryRawLoadOlderButton(scroller);
    return isLoadOlderButtonUsable(btn) ? btn : null;
  }

  function getLoadOlderDomSignature(btn) {
    let count = 0;
    try {
      if (typeof hostAdapter?.collectMessageElements === 'function') {
        const list = hostAdapter.collectMessageElements();
        if (Array.isArray(list)) count = list.length;
      } else {
        const view = document.querySelector?.(CONV_ROOT_SELECTOR) || document.body;
        if (view && typeof view.querySelectorAll === 'function') {
          count =
            (view.querySelectorAll(USER_MSG_SELECTOR)?.length || 0) +
            (view.querySelectorAll(AI_MSG_SELECTOR)?.length || 0);
        }
      }
    } catch {}
    const historyWrap = btn?.closest?.('[data-chat-history]');
    const historyStateAttr = String(historyWrap?.getAttribute?.('data-chat-history') || '');
    const visibleSpan = btn?.querySelector?.('span[aria-hidden="false"]');
    const label = `${btn?.getAttribute?.('aria-label') || ''}|${historyStateAttr}|${visibleSpan?.textContent || btn?.textContent || ''}`.trim();
    return { count, label };
  }

  async function locateItemWithScrollAndFallback(item, query = '', { focusFilter = 'all' } = {}) {
    if (!item) return false;
    cancelPendingScrollSteps();
    const myToken = scrollToken;
    const convAtStart = resolveConversationId();

    // 1) 若已在 DOM 中，立刻关闭浮层并滚动到关键词 + 双保险高亮
    const direct = findConnectedItemMatch(item, query);
    if (direct?.el) {
      closeSearch();
      locateElementWithHighlight(direct.el, query, { focusFilter });
      return true;
    }

    // 2) 未在 DOM 中：保持浮层打开不闪屏，标记定位中并尝试直跳/自动点击「加载更早的消息」或步进滚动
    locatingItemId = item.id;
    if (modalOpen && activeTab === 'current') {
      renderModalResults();
    }
    const scroller = findChatScrollContainer(null);
    const savedScrollTop = scroller ? Number(scroller.scrollTop) || 0 : null;
    let foundEl = null;
    let cancelled = false;

    try {
      // 2a) 若宿主提供按 seq/idx 一次性加载历史接口（如 DSH ChatView.loadThrough），优先调用
      if (typeof hostAdapter?.loadOlderToItem === 'function') {
        const beforeSig = getLoadOlderDomSignature(queryRawLoadOlderButton(scroller));
        let invoked = false;
        try {
          invoked = Boolean(await hostAdapter.loadOlderToItem(item, { scroller }));
        } catch {
          invoked = false;
        }
        if (!mounted || myToken !== scrollToken || resolveConversationId() !== convAtStart) {
          cancelled = true;
          return false;
        }
        if (invoked) {
          for (let slice = 0; slice < 16; slice += 1) {
            const found = findConnectedItemMatch(item, query);
            if (found?.el) {
              foundEl = found.el;
              break;
            }
            const rawBtn = queryRawLoadOlderButton(scroller);
            const busy = isLoadOlderButtonBusy(rawBtn);
            if (slice >= 3 && !busy) {
              const curSig = getLoadOlderDomSignature(rawBtn);
              if (curSig.count === beforeSig.count && curSig.label === beforeSig.label) {
                break;
              }
            }
            await waitScrollStep(80);
            if (!mounted || myToken !== scrollToken || resolveConversationId() !== convAtStart) {
              cancelled = true;
              return false;
            }
          }
        }
      }

      let loadBtn = !foundEl ? findLoadOlderMessagesButton(scroller) : null;
      if (!foundEl && loadBtn) {
        let noChangeClicks = 0;
        for (let clickIdx = 0; clickIdx < MAX_LOAD_OLDER_CLICKS; clickIdx += 1) {
          if (!mounted || myToken !== scrollToken || resolveConversationId() !== convAtStart) {
            cancelled = true;
            return false;
          }
          loadBtn = findLoadOlderMessagesButton(scroller);
          if (!loadBtn) {
            const rawBtn = queryRawLoadOlderButton(scroller);
            if (!rawBtn) break;
            const maxWaitSlices = isLoadOlderButtonBusy(rawBtn) ? 12 : 4;
            for (let slice = 0; slice < maxWaitSlices; slice += 1) {
              await waitScrollStep(80);
              if (!mounted || myToken !== scrollToken || resolveConversationId() !== convAtStart) {
                cancelled = true;
                return false;
              }
              const found = findConnectedItemMatch(item, query);
              if (found?.el) {
                foundEl = found.el;
                break;
              }
              loadBtn = findLoadOlderMessagesButton(scroller);
              if (loadBtn) break;
              const checkBtn = queryRawLoadOlderButton(scroller);
              if (!checkBtn) break;
              if (!isLoadOlderButtonBusy(checkBtn) && slice >= 3) break;
            }
            if (foundEl) break;
            if (!loadBtn) break;
          }
          const prevSig = getLoadOlderDomSignature(loadBtn);
          try {
            loadBtn.click?.();
          } catch {}
          let changed = false;
          for (let slice = 0; slice < 12; slice += 1) {
            await waitScrollStep(slice < 4 ? LOAD_OLDER_POLL_SLICE_MS : 80);
            if (!mounted || myToken !== scrollToken || resolveConversationId() !== convAtStart) {
              cancelled = true;
              return false;
            }
            const found = findConnectedItemMatch(item, query);
            if (found?.el) {
              foundEl = found.el;
              break;
            }
            const rawBtn = queryRawLoadOlderButton(scroller);
            const curSig = getLoadOlderDomSignature(rawBtn);
            if (!rawBtn || curSig.count !== prevSig.count || curSig.label !== prevSig.label) {
              changed = true;
              if (!isLoadOlderButtonBusy(rawBtn)) break;
            } else if (slice >= 3 && !isLoadOlderButtonBusy(rawBtn)) {
              break;
            }
          }
          if (foundEl) break;
          if (!changed) {
            noChangeClicks += 1;
            if (noChangeClicks >= 2) break;
          } else {
            noChangeClicks = 0;
          }
        }
      } else if (!foundEl && scroller && Number(scroller.scrollTop) > 0) {
        const scrollDeadline = Date.now() + MAX_SCROLL_WALL_MS;
        let lastTop = Number(scroller.scrollTop) || 0;
        let lastScrollHeight = Number(scroller.scrollHeight) || 0;
        let stalledSteps = 0;
        for (let step = 0; step < MAX_SCROLL_STEPS; step += 1) {
          if (Date.now() >= scrollDeadline) break;
          if (!mounted || myToken !== scrollToken || resolveConversationId() !== convAtStart) {
            cancelled = true;
            return false;
          }
          const curTop = Number(scroller.scrollTop) || 0;
          if (curTop <= 0) break;
          const stepSize = Math.max((Number(scroller.clientHeight) || 600) * 0.85, 600);
          const nextTop = Math.max(0, curTop - stepSize);
          lastScrollHeight = Number(scroller.scrollHeight) || 0;
          scroller.scrollTop = nextTop;
          await waitScrollStep(SCROLL_STEP_WAIT_MS);
          if (!mounted || myToken !== scrollToken || resolveConversationId() !== convAtStart) {
            cancelled = true;
            return false;
          }
          const found = findConnectedItemMatch(item, query);
          if (found?.el) {
            foundEl = found.el;
            break;
          }
          const afterTop = Number(scroller.scrollTop) || 0;
          const afterScrollHeight = Number(scroller.scrollHeight) || 0;
          if (afterTop === 0 && nextTop === 0) break;
          if (afterTop >= lastTop && afterScrollHeight <= lastScrollHeight) {
            stalledSteps += 1;
            if (stalledSteps >= 2) break;
          } else {
            stalledSteps = 0;
            lastTop = afterTop;
            lastScrollHeight = afterScrollHeight;
          }
        }
      }

      if (!mounted || myToken !== scrollToken || resolveConversationId() !== convAtStart) {
        cancelled = true;
        return false;
      }
    } finally {
      if (myToken === scrollToken) {
        locatingItemId = null;
      }
    }

    if (cancelled) return false;

    if (foundEl) {
      closeSearch();
      locateElementWithHighlight(foundEl, query, { instant: true, focusFilter });
      return true;
    }

    // 3) 加载完毕仍不在 DOM（已被折叠）：恢复滚动位置，保持弹窗打开原地展开全文并提示
    if (scroller && savedScrollTop !== null) {
      scroller.scrollTop = savedScrollTop;
    }
    if (!modalOpen) {
      searchQuery = '';
      activeFilter = 'all';
      onlyStarred = false;
      openSearch('current');
      if (modalInput) modalInput.value = '';
      renderFilters();
      renderModalResults();
    }
    expandedItemId = item.id;
    let visIdx = visibleResults.findIndex((r) => r.id === item.id);
    if (visIdx === -1) {
      activeFilter = 'all';
      onlyStarred = false;
      if (activeTab !== 'current') activeTab = 'current';
      renderFilters();
      renderModalResults();
      visIdx = visibleResults.findIndex((r) => r.id === item.id);
    }
    if (visIdx >= renderedLimit) {
      renderedLimit = visIdx + PAGE_SIZE;
    }
    if (visIdx >= 0) {
      selectedIdx = visIdx;
    }
    renderModalResults();
    const targetCard = resultsEl?.children?.[selectedIdx];
    targetCard?.scrollIntoView?.({ block: 'nearest' });
    showToast(getTextLabels().toastExpandedCollapsed, true);
    return true;
  }

  function computeActiveUserIndex() {
    if (userNodes.length === 0) return 0;
    const vh = Number(window.innerHeight) || 800;
    const targetY = vh * 0.38;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < userNodes.length; i += 1) {
      const el = userNodes[i].el;
      if (!el || typeof el.getBoundingClientRect !== 'function') continue;
      const rect = el.getBoundingClientRect();
      const center = rect.top + rect.height / 2;
      const dist = Math.abs(center - targetY);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function getRailCss() {
    return `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
      }
      .nav-rail {
        position: fixed;
        right: 10px;
        top: 50%;
        transform: translateY(-50%) translateX(4px);
        width: 34px;
        max-height: 62vh;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        padding: 8px 5px;
        border: none;
        background: transparent;
        backdrop-filter: none;
        -webkit-backdrop-filter: none;
        box-shadow: none;
        box-sizing: border-box;
        overflow: visible;
        z-index: 2147483635;
        user-select: none;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.2s ease, transform 0.22s cubic-bezier(0.32, 0.72, 0, 1);
        --rail-bg: rgba(215, 210, 196, 0.94);
        --rail-border: #3C3A34;
        --rail-border-w: 1.5;
        --rail-shadow: drop-shadow(0 8px 16px rgba(35, 45, 48, 0.22));
      }
      .nav-rail.is-dark {
        --rail-bg: rgba(35, 45, 48, 0.96);
        --rail-border: rgba(108, 232, 164, 0.48);
        --rail-border-w: 1.5;
        --rail-shadow: drop-shadow(0 10px 20px rgba(0, 0, 0, 0.46));
      }
      .nav-rail[data-theme="apollo"] {
        width: 34px;
        padding: 8px 5px;
        --rail-bg: rgba(215, 210, 196, 0.94);
        --rail-border: #3C3A34;
        --rail-border-w: 1.5;
        --rail-shadow: drop-shadow(0 8px 16px rgba(35, 45, 48, 0.22));
      }
      .nav-rail.is-dark[data-theme="apollo"] {
        --rail-bg: rgba(35, 45, 48, 0.96);
        --rail-border: rgba(108, 232, 164, 0.48);
        --rail-border-w: 1.5;
        --rail-shadow: drop-shadow(0 10px 20px rgba(0, 0, 0, 0.46));
      }
      .nav-rail[data-theme="mint"] {
        width: 34px;
        padding: 8px 5px;
        --rail-bg: rgba(246, 242, 223, 0.95);
        --rail-border: #234A42;
        --rail-border-w: 1.5;
        --rail-shadow: drop-shadow(0 8px 16px rgba(29, 59, 53, 0.18));
      }
      .nav-rail.is-dark[data-theme="mint"] {
        --rail-bg: rgba(19, 38, 34, 0.94);
        --rail-border: #7EC5A9;
        --rail-border-w: 1.5;
        --rail-shadow: drop-shadow(0 10px 20px rgba(0, 0, 0, 0.46));
      }
      .nav-rail[data-theme="sky"] {
        width: 34px;
        padding: 8px 5px;
        --rail-bg: rgba(250, 245, 232, 0.95);
        --rail-border: #B8733B;
        --rail-border-w: 1.5;
        --rail-shadow: drop-shadow(0 8px 16px rgba(28, 58, 78, 0.18));
      }
      .nav-rail.is-dark[data-theme="sky"] {
        --rail-bg: rgba(19, 36, 46, 0.94);
        --rail-border: #C98449;
        --rail-border-w: 1.5;
        --rail-shadow: drop-shadow(0 10px 20px rgba(0, 0, 0, 0.46));
      }
      .nav-rail[data-theme="glass"] {
        width: 24px;
        padding: 6px 0;
        --rail-bg: rgba(255, 255, 255, 0.78);
        --rail-border: rgba(128, 136, 148, 0.36);
        --rail-border-w: 1;
        --rail-shadow: drop-shadow(0 8px 18px rgba(15, 23, 42, 0.14));
      }
      .nav-rail.is-dark[data-theme="glass"] {
        --rail-bg: rgba(36, 40, 48, 0.76);
        --rail-border: rgba(186, 194, 206, 0.34);
        --rail-border-w: 1;
        --rail-shadow: drop-shadow(0 10px 22px rgba(0, 0, 0, 0.46));
      }
      .nav-rail-bg {
        position: absolute;
        top: 0;
        right: 0;
        width: 64px;
        height: 100%;
        pointer-events: none;
        z-index: 0;
        overflow: visible;
        filter: var(--rail-shadow);
        transition: opacity 0.18s ease;
      }
      .nav-rail[data-theme="glass"]:not(.is-dock-active) .nav-rail-bg {
        opacity: 0;
      }
      .nav-rail-bg-path {
        fill: var(--rail-bg);
        stroke: var(--rail-border);
        stroke-width: var(--rail-border-w, 1.5);
        stroke-linejoin: round;
      }
      .nav-rail[data-theme="glass"] .nav-ticks {
        align-items: center;
      }
      .nav-rail[data-theme="glass"] .nav-tick {
        width: 24px;
        min-width: 24px;
        justify-content: center;
      }
      .nav-rail[data-theme="glass"] .nav-tick-num {
        display: none;
      }
      .nav-rail[data-theme="glass"] .nav-tick-bar {
        background: rgba(100, 116, 139, 0.42);
      }
      .nav-rail.is-dark[data-theme="glass"] .nav-tick-bar {
        background: rgba(203, 213, 225, 0.36);
      }
      .nav-rail[data-theme="glass"] .nav-tick:hover .nav-tick-bar {
        background: rgba(10, 122, 255, 0.80);
      }
      .nav-rail.is-dark[data-theme="glass"] .nav-tick:hover .nav-tick-bar {
        background: rgba(100, 210, 255, 0.88);
      }
      .nav-rail[data-theme="glass"] .nav-tick.is-active .nav-tick-bar {
        width: 11px;
        background: #0A7AFF;
        box-shadow: 0 0 0 2.5px rgba(10, 122, 255, 0.18);
      }
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-active .nav-tick-bar {
        background: #64D2FF;
        box-shadow: 0 0 0 2.5px rgba(100, 210, 255, 0.22);
      }
      .nav-rail[data-theme="mint"] .nav-tick-num { color: #1D3B35; }
      .nav-rail.is-dark[data-theme="mint"] .nav-tick-num { color: #F6F2DF; }
      .nav-rail[data-theme="mint"] .nav-tick-bar { background: rgba(79, 140, 124, 0.46); }
      .nav-rail.is-dark[data-theme="mint"] .nav-tick-bar { background: rgba(126, 197, 169, 0.34); }
      .nav-rail[data-theme="mint"] .nav-tick:hover .nav-tick-bar { background: #4F8C7C; }
      .nav-rail.is-dark[data-theme="mint"] .nav-tick:hover .nav-tick-bar { background: #7EC5A9; }
      .nav-rail[data-theme="mint"] .nav-tick.is-active .nav-tick-bar { background: #D8573A; box-shadow: 0 0 0 2px rgba(216, 87, 58, 0.22); }
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-active .nav-tick-bar { background: #F27B5E; box-shadow: 0 0 0 2px rgba(242, 123, 94, 0.24); }
      .nav-rail[data-theme="sky"] .nav-tick-num { color: #1C3A4E; }
      .nav-rail.is-dark[data-theme="sky"] .nav-tick-num { color: #FAF5E8; }
      .nav-rail[data-theme="sky"] .nav-tick-bar { background: rgba(43, 120, 169, 0.44); }
      .nav-rail.is-dark[data-theme="sky"] .nav-tick-bar { background: rgba(127, 181, 216, 0.34); }
      .nav-rail[data-theme="sky"] .nav-tick:hover .nav-tick-bar { background: #2B78A9; }
      .nav-rail.is-dark[data-theme="sky"] .nav-tick:hover .nav-tick-bar { background: #7FB5D8; }
      .nav-rail[data-theme="sky"] .nav-tick.is-active .nav-tick-bar { background: #DD4F22; box-shadow: 0 0 0 2px rgba(221, 79, 34, 0.22); }
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-active .nav-tick-bar { background: #F06449; box-shadow: 0 0 0 2px rgba(240, 100, 73, 0.24); }
      .nav-rail[data-theme="mint"] .nav-search-btn { color: #4F8C7C; }
      .nav-rail.is-dark[data-theme="mint"] .nav-search-btn { color: #7EC5A9; }
      .nav-rail[data-theme="sky"] .nav-search-btn { color: #2B78A9; }
      .nav-rail.is-dark[data-theme="sky"] .nav-search-btn { color: #7FB5D8; }
      .nav-rail[data-theme="glass"] .nav-search-btn { color: rgba(100, 116, 139, 0.72); }
      .nav-rail.is-dark[data-theme="glass"] .nav-search-btn { color: rgba(203, 213, 225, 0.72); }
      .nav-rail.is-revealed {
        opacity: 1;
        pointer-events: auto;
        transform: translateY(-50%) translateX(0);
      }
      .nav-rail.is-hidden {
        opacity: 0 !important;
        pointer-events: none !important;
        transform: translateY(-50%) translateX(6px);
      }
      .nav-search-btn {
        position: relative;
        z-index: 1;
        display: none;
        width: 22px;
        height: 22px;
        border-radius: 9999px;
        border: none;
        background: transparent;
        color: #2D6E96;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        padding: 0;
        box-shadow: none;
        transition: background 0.16s ease, color 0.16s ease, transform 0.16s ease;
        flex-shrink: 0;
      }
      .nav-rail.needs-fallback-search .nav-search-btn {
        display: inline-flex;
      }
      .nav-search-btn:hover {
        transform: scale(1.08);
        background: rgba(45, 110, 150, 0.10);
        color: #2D6E96;
      }
      .nav-rail.is-dark .nav-search-btn {
        color: #6CE8A4;
      }
      .nav-rail.is-dark .nav-search-btn:hover {
        background: rgba(108, 232, 164, 0.14);
        color: #6CE8A4;
      }
      .nav-ticks {
        position: relative;
        z-index: 1;
        width: calc(100% + 28px);
        margin-left: -28px;
        padding: 6px 0 6px 28px;
        box-sizing: border-box;
        max-height: calc(62vh - 56px);
        overflow-y: auto;
        overflow-x: hidden;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 5px;
        scrollbar-width: none;
      }
      .nav-rail-divider {
        width: 16px;
        height: 1px;
        background: rgba(60, 58, 52, 0.22);
        position: relative;
        z-index: 1;
        flex-shrink: 0;
        align-self: flex-end;
        margin-right: 4px;
      }
      .nav-rail.is-dark .nav-rail-divider {
        background: rgba(108, 232, 164, 0.26);
      }
      .nav-rail[data-theme="mint"] .nav-rail-divider {
        background: rgba(79, 140, 124, 0.28);
      }
      .nav-rail.is-dark[data-theme="mint"] .nav-rail-divider {
        background: rgba(126, 197, 169, 0.26);
      }
      .nav-rail[data-theme="sky"] .nav-rail-divider {
        background: rgba(43, 120, 169, 0.26);
      }
      .nav-rail.is-dark[data-theme="sky"] .nav-rail-divider {
        background: rgba(127, 181, 216, 0.26);
      }
      .nav-rail[data-theme="glass"] .nav-rail-divider {
        width: 12px;
        align-self: center;
        margin-right: 0;
        background: rgba(100, 116, 139, 0.28);
      }
      .nav-rail.is-dark[data-theme="glass"] .nav-rail-divider {
        background: rgba(203, 213, 225, 0.24);
      }
      .nav-bottom-btn {
        display: inline-flex;
        width: 22px;
        height: 22px;
        border-radius: 9999px;
        border: none;
        background: transparent;
        color: #2D6E96;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        padding: 0;
        position: relative;
        z-index: 1;
        flex-shrink: 0;
        align-self: flex-end;
        margin-right: 1px;
        transition: background 0.16s ease, color 0.16s ease, transform 0.16s ease;
      }
      .nav-bottom-btn:hover {
        transform: scale(1.08);
        background: rgba(45, 110, 150, 0.10);
        color: #2D6E96;
      }
      .nav-rail.is-dark .nav-bottom-btn {
        color: #6CE8A4;
      }
      .nav-rail.is-dark .nav-bottom-btn:hover {
        background: rgba(108, 232, 164, 0.14);
        color: #6CE8A4;
      }
      .nav-rail[data-theme="mint"] .nav-bottom-btn {
        color: #4F8C7C;
      }
      .nav-rail[data-theme="mint"] .nav-bottom-btn:hover {
        background: rgba(79, 140, 124, 0.12);
        color: #4F8C7C;
      }
      .nav-rail.is-dark[data-theme="mint"] .nav-bottom-btn {
        color: #7EC5A9;
      }
      .nav-rail.is-dark[data-theme="mint"] .nav-bottom-btn:hover {
        background: rgba(126, 197, 169, 0.14);
        color: #7EC5A9;
      }
      .nav-rail[data-theme="sky"] .nav-bottom-btn {
        color: #2B78A9;
      }
      .nav-rail[data-theme="sky"] .nav-bottom-btn:hover {
        background: rgba(43, 120, 169, 0.12);
        color: #2B78A9;
      }
      .nav-rail.is-dark[data-theme="sky"] .nav-bottom-btn {
        color: #7FB5D8;
      }
      .nav-rail.is-dark[data-theme="sky"] .nav-bottom-btn:hover {
        background: rgba(127, 181, 216, 0.14);
        color: #7FB5D8;
      }
      .nav-rail[data-theme="glass"] .nav-bottom-btn {
        align-self: center;
        margin-right: 0;
        color: rgba(100, 116, 139, 0.72);
      }
      .nav-rail[data-theme="glass"] .nav-bottom-btn:hover {
        background: rgba(10, 122, 255, 0.10);
        color: #0A7AFF;
      }
      .nav-rail.is-dark[data-theme="glass"] .nav-bottom-btn {
        color: rgba(203, 213, 225, 0.72);
      }
      .nav-rail.is-dark[data-theme="glass"] .nav-bottom-btn:hover {
        background: rgba(100, 210, 255, 0.14);
        color: #64D2FF;
      }
      .nav-ticks::-webkit-scrollbar {
        display: none;
      }
      .nav-tick {
        position: relative;
        width: auto;
        min-width: 100%;
        height: 15px;
        border: 1px solid transparent;
        border-radius: 9999px;
        background: transparent;
        padding: 0 5px;
        box-sizing: border-box;
        display: flex;
        align-items: center;
        gap: 4px;
        justify-content: flex-end;
        cursor: pointer;
        flex-shrink: 0;
        transform-origin: right center;
        will-change: transform;
        transition: transform 0.14s cubic-bezier(0.32, 0.72, 0, 1);
      }
      .nav-rail.is-dock-active .nav-tick {
        transition: transform 0.06s ease-out;
      }
      .nav-tick.is-dock-peak {
        z-index: 3;
        background: #2D6E96;
        border: 1px solid #3C3A34;
        box-shadow: 0 2px 0 #3C3A34, 0 4px 10px rgba(35, 45, 48, 0.24);
      }
      .nav-rail.is-dark .nav-tick.is-dock-peak {
        background: #6CE8A4;
        border: 1px solid #6CE8A4;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.38);
      }
      .nav-tick.is-dock-peak .nav-tick-num {
        opacity: 1;
        font-weight: 800;
        color: #F6F2E4;
      }
      .nav-rail.is-dark .nav-tick.is-dock-peak .nav-tick-num {
        color: #161E21;
      }
      .nav-tick.is-dock-peak .nav-tick-bar {
        width: 9px;
        opacity: 1;
        background: #F0BD59;
      }
      .nav-rail.is-dark .nav-tick.is-dock-peak .nav-tick-bar {
        background: #161E21;
      }
      .nav-tick-num {
        flex-shrink: 0;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 8.5px;
        font-weight: 700;
        line-height: 1;
        color: #1F3138;
        opacity: 0;
        transition: opacity 0.15s ease;
        pointer-events: none;
      }
      .nav-rail.is-dark .nav-tick-num {
        color: #FAF6E8;
      }
      .nav-rail:hover .nav-tick-num,
      .nav-tick.is-active .nav-tick-num,
      .nav-tick:hover .nav-tick-num {
        opacity: 0.78;
      }
      .nav-tick-bar {
        display: block;
        flex-shrink: 0;
        width: 7px;
        height: 2.5px;
        border-radius: 9999px;
        background: rgba(45, 110, 150, 0.40);
        transition: width 0.2s cubic-bezier(0.32, 0.72, 0, 1), height 0.2s ease, background 0.18s ease, opacity 0.18s ease, box-shadow 0.2s ease;
      }
      .nav-rail.is-dark .nav-tick-bar {
        background: rgba(108, 232, 164, 0.30);
      }
      .nav-tick.is-archived .nav-tick-bar {
        opacity: 0.45;
      }
      .nav-tick:hover .nav-tick-bar {
        opacity: 1;
        background: #2D6E96;
      }
      .nav-rail.is-dark .nav-tick:hover .nav-tick-bar {
        opacity: 1;
        background: #6CE8A4;
      }
      .nav-rail.is-dock-active .nav-tick:not(.is-dock-peak):not(.is-active):hover .nav-tick-bar {
        width: 7px;
      }
      .nav-tick.is-active .nav-tick-bar {
        width: 11px;
        height: 3.5px;
        opacity: 1;
        background: #D46B43;
        box-shadow: 0 0 0 2px rgba(212, 107, 67, 0.22);
      }
      .nav-rail.is-dark .nav-tick.is-active .nav-tick-bar {
        opacity: 1;
        background: #D46B43;
        box-shadow: 0 0 0 2px rgba(212, 107, 67, 0.22);
      }
      .nav-tick.is-starred .nav-tick-bar {
        background: #E8A838;
        box-shadow: 0 0 0 2px rgba(232, 168, 56, 0.26);
      }
      .nav-tick.is-starred.is-active .nav-tick-bar {
        background: #E8A838;
        box-shadow: 0 0 0 2.5px rgba(232, 168, 56, 0.34);
      }
      /* 凸起峰值胶囊（is-dock-peak）：4 套主题浅深高对比着色 + .is-active/.is-starred 组合可读性 */
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak {
        background: #2D6E96;
        border: 1px solid #3C3A34;
        box-shadow: 0 2px 0 #3C3A34, 0 4px 10px rgba(35, 45, 48, 0.24);
      }
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak .nav-tick-num,
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak.is-active .nav-tick-num,
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak.is-starred .nav-tick-num,
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak:hover .nav-tick-num {
        opacity: 1;
        color: #F6F2E4;
      }
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak .nav-tick-bar,
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak:hover .nav-tick-bar,
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak.is-active .nav-tick-bar,
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak.is-starred .nav-tick-bar,
      .nav-rail[data-theme="apollo"] .nav-tick.is-dock-peak.is-starred.is-active .nav-tick-bar {
        background: #F0BD59;
        box-shadow: none;
      }
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak {
        background: #6CE8A4;
        border: 1px solid #6CE8A4;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.38);
      }
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak .nav-tick-num,
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak.is-active .nav-tick-num,
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak.is-starred .nav-tick-num,
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak:hover .nav-tick-num {
        opacity: 1;
        color: #161E21;
      }
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak .nav-tick-bar,
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak:hover .nav-tick-bar,
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak.is-active .nav-tick-bar,
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak.is-starred .nav-tick-bar,
      .nav-rail.is-dark[data-theme="apollo"] .nav-tick.is-dock-peak.is-starred.is-active .nav-tick-bar {
        background: #161E21;
        box-shadow: none;
      }

      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak {
        background: #D8573A;
        border: 1px solid #234A42;
        box-shadow: 0 2px 0 rgba(35, 74, 66, 0.42);
      }
      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak .nav-tick-num,
      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak.is-active .nav-tick-num,
      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak.is-starred .nav-tick-num,
      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak:hover .nav-tick-num {
        opacity: 1;
        color: #FAF6E6;
      }
      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak .nav-tick-bar,
      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak:hover .nav-tick-bar,
      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak.is-active .nav-tick-bar,
      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak.is-starred .nav-tick-bar,
      .nav-rail[data-theme="mint"] .nav-tick.is-dock-peak.is-starred.is-active .nav-tick-bar {
        background: #FAF6E6;
        box-shadow: none;
      }
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak {
        background: #F27B5E;
        border: 1px solid #F27B5E;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.38);
      }
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak .nav-tick-num,
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak.is-active .nav-tick-num,
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak.is-starred .nav-tick-num,
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak:hover .nav-tick-num {
        opacity: 1;
        color: #132622;
      }
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak .nav-tick-bar,
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak:hover .nav-tick-bar,
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak.is-active .nav-tick-bar,
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak.is-starred .nav-tick-bar,
      .nav-rail.is-dark[data-theme="mint"] .nav-tick.is-dock-peak.is-starred.is-active .nav-tick-bar {
        background: #132622;
        box-shadow: none;
      }

      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak {
        background: #DD4F22;
        border: 1px solid #1C3A4E;
        box-shadow: 0 2px 0 rgba(28, 58, 78, 0.36);
      }
      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak .nav-tick-num,
      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak.is-active .nav-tick-num,
      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak.is-starred .nav-tick-num,
      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak:hover .nav-tick-num {
        opacity: 1;
        color: #FBF7EC;
      }
      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak .nav-tick-bar,
      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak:hover .nav-tick-bar,
      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak.is-active .nav-tick-bar,
      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak.is-starred .nav-tick-bar,
      .nav-rail[data-theme="sky"] .nav-tick.is-dock-peak.is-starred.is-active .nav-tick-bar {
        background: #FBF7EC;
        box-shadow: none;
      }
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak {
        background: #F06449;
        border: 1px solid #F06449;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.38);
      }
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak .nav-tick-num,
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak.is-active .nav-tick-num,
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak.is-starred .nav-tick-num,
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak:hover .nav-tick-num {
        opacity: 1;
        color: #13242E;
      }
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak .nav-tick-bar,
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak:hover .nav-tick-bar,
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak.is-active .nav-tick-bar,
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak.is-starred .nav-tick-bar,
      .nav-rail.is-dark[data-theme="sky"] .nav-tick.is-dock-peak.is-starred.is-active .nav-tick-bar {
        background: #13242E;
        box-shadow: none;
      }

      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak {
        background: #0A7AFF;
        border: 1px solid #0A7AFF;
        box-shadow: 0 2px 8px rgba(10, 122, 255, 0.32);
      }
      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak .nav-tick-num,
      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak.is-active .nav-tick-num,
      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak.is-starred .nav-tick-num,
      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak:hover .nav-tick-num {
        opacity: 1;
        color: #FFFFFF;
      }
      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak .nav-tick-bar,
      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak:hover .nav-tick-bar,
      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak.is-active .nav-tick-bar,
      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak.is-starred .nav-tick-bar,
      .nav-rail[data-theme="glass"] .nav-tick.is-dock-peak.is-starred.is-active .nav-tick-bar {
        width: 9px;
        background: #FFFFFF;
        box-shadow: none;
      }
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak {
        background: #64D2FF;
        border: 1px solid #64D2FF;
        box-shadow: 0 2px 10px rgba(100, 210, 255, 0.34);
      }
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak .nav-tick-num,
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak.is-active .nav-tick-num,
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak.is-starred .nav-tick-num,
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak:hover .nav-tick-num {
        opacity: 1;
        color: #0F172A;
      }
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak .nav-tick-bar,
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak:hover .nav-tick-bar,
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak.is-active .nav-tick-bar,
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak.is-starred .nav-tick-bar,
      .nav-rail.is-dark[data-theme="glass"] .nav-tick.is-dock-peak.is-starred.is-active .nav-tick-bar {
        background: #0F172A;
        box-shadow: none;
      }
      .nav-preview {
        position: fixed;
        right: 68px;
        top: 50%;
        width: 248px;
        padding: 10px 12px;
        border-radius: 14px;
        border: 1.5px solid #3C3A34;
        background: #EBE6D8;
        backdrop-filter: blur(18px) saturate(190%);
        -webkit-backdrop-filter: blur(18px) saturate(190%);
        box-shadow: 0 12px 28px -8px rgba(35, 45, 48, 0.24);
        color: #232D30;
        pointer-events: none;
        opacity: 0;
        transform: translateY(-50%) translateX(6px) scale(0.97);
        transition: opacity 0.15s ease, transform 0.18s cubic-bezier(0.32, 0.72, 0, 1);
        z-index: 2147483636;
        box-sizing: border-box;
      }
      .nav-preview.is-visible {
        opacity: 1;
        transform: translateY(-50%) translateX(0) scale(1);
      }
      .nav-preview.is-dark {
        border-color: rgba(108, 232, 164, 0.44);
        background: #232D30;
        box-shadow: 0 18px 40px -10px rgba(0, 0, 0, 0.58);
        color: #F6F2E4;
      }
      .nav-preview[data-theme="mint"] { border-color: #234A42; background: #FAF6E6; color: #1D3B35; }
      .nav-preview.is-dark[data-theme="mint"] { border-color: #7EC5A9; background: #19322C; color: #F6F2DF; }
      .nav-preview[data-theme="mint"] .nav-preview-head { color: #D8573A; }
      .nav-preview.is-dark[data-theme="mint"] .nav-preview-head { color: #7EC5A9; }
      .nav-preview[data-theme="sky"] { border-color: #B8733B; background: #FBF7EC; color: #1C3A4E; }
      .nav-preview.is-dark[data-theme="sky"] { border-color: #C98449; background: #18303D; color: #FAF5E8; }
      .nav-preview[data-theme="sky"] .nav-preview-head { color: #DD4F22; }
      .nav-preview.is-dark[data-theme="sky"] .nav-preview-head { color: #7FB5D8; }
      .nav-preview[data-theme="glass"] {
        right: 58px;
        border: 1px solid rgba(134, 142, 154, 0.32);
        background: linear-gradient(160deg, rgba(255, 255, 255, 0.76) 0%, rgba(248, 250, 253, 0.54) 100%);
        box-shadow: 0 16px 38px -10px rgba(15, 23, 42, 0.20), inset 0 1px 1.2px rgba(255, 255, 255, 0.94);
        color: rgba(24, 28, 34, 0.92);
      }
      .nav-preview.is-dark[data-theme="glass"] {
        border-color: rgba(186, 194, 206, 0.28);
        background: linear-gradient(160deg, rgba(36, 40, 48, 0.74) 0%, rgba(22, 26, 34, 0.62) 100%);
        box-shadow: 0 18px 40px -10px rgba(0, 0, 0, 0.58), inset 0 1px 1px rgba(255, 255, 255, 0.22);
        color: rgba(248, 250, 252, 0.94);
      }
      .nav-preview[data-theme="glass"] .nav-preview-head { color: #0A7AFF; font-family: inherit; }
      .nav-preview.is-dark[data-theme="glass"] .nav-preview-head { color: #64D2FF; }
      .nav-preview-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 4px;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11px;
        font-weight: 600;
        color: #D46B43;
      }
      .nav-preview.is-dark .nav-preview-head {
        color: #6CE8A4;
      }
      .nav-preview-star {
        color: #F59E0B;
        font-size: 11px;
        font-weight: 600;
      }
      .nav-preview-star-hint {
        color: #64748B;
        font-size: 10px;
        font-weight: 500;
        opacity: 0.65;
      }
      .nav-preview.is-dark .nav-preview-star-hint {
        color: #94A3B8;
      }
      .nav-preview-text {
        font-size: 12px;
        line-height: 1.45;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        word-break: break-word;
      }
      .nav-preview-meta {
        margin-top: 6px;
        display: flex;
        gap: 6px;
        flex-wrap: wrap;
      }
      .nav-mini-badge {
        font-size: 10.5px;
        padding: 1px 6px;
        border-radius: 9999px;
        background: rgba(10, 122, 255, 0.10);
        color: #0A7AFF;
      }
      .nav-preview.is-dark .nav-mini-badge {
        background: rgba(100, 210, 255, 0.16);
        color: #64D2FF;
      }
      .nav-toast {
        position: fixed;
        right: 44px;
        bottom: 58px;
        padding: 6px 12px;
        border-radius: 9999px;
        font-size: 12px;
        font-weight: 500;
        color: #fff;
        background: rgba(15, 23, 42, 0.86);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        box-shadow: 0 8px 24px -6px rgba(15, 23, 42, 0.35);
        opacity: 0;
        transform: translateY(6px);
        pointer-events: none;
        transition: opacity 0.18s ease, transform 0.2s ease;
        z-index: 2147483645;
      }
      .nav-toast.is-visible {
        opacity: 1;
        transform: translateY(0);
      }
    `;
  }

  function getModalCss() {
    return `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
      }
      .nav-modal-wrap {
        position: fixed;
        inset: 0;
        z-index: 2147483644;
        display: none;
        align-items: flex-start;
        justify-content: center;
        padding-top: min(11vh, 96px);
        box-sizing: border-box;
      }
      .nav-modal-wrap.is-open {
        display: flex;
      }
      .nav-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(15, 23, 42, 0.22);
        backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px);
      }
      .nav-modal-wrap.is-dark .nav-backdrop {
        background: rgba(0, 0, 0, 0.44);
      }
      .nav-panel {
        position: relative;
        width: min(620px, 92vw);
        max-height: 72vh;
        display: flex;
        flex-direction: column;
        border-radius: 20px;
        border: 2px solid #B8733B;
        background: #FAF5E8;
        backdrop-filter: blur(26px) saturate(195%);
        -webkit-backdrop-filter: blur(26px) saturate(195%);
        box-shadow: 0 14px 0 -6px rgba(127, 181, 216, 0.44), 0 28px 60px rgba(28, 58, 78, 0.24);
        color: #1C3A4E;
        overflow: hidden;
        box-sizing: border-box;
      }
      .nav-modal-wrap.is-dark .nav-panel {
        border: 2px solid #C98449;
        background: #13242E;
        box-shadow: 0 14px 0 -6px rgba(20, 44, 58, 0.58), 0 28px 64px rgba(0, 0, 0, 0.58);
        color: #FAF5E8;
      }
      .nav-search-head {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 13px 16px 10px;
        background: #FBF7EC;
        border-bottom: 1.5px solid #B8733B;
      }
      .nav-modal-wrap.is-dark .nav-search-head {
        background: #18303D;
        border-bottom-color: #C98449;
      }
      /* apollo */
      .nav-modal-wrap[data-theme="apollo"] .nav-panel {
        border: 2px solid #3C3A34;
        background: #EBE6D8;
        box-shadow: 0 14px 0 -6px rgba(60, 58, 52, 0.34), 0 28px 60px rgba(35, 45, 48, 0.26);
        color: #232D30;
      }
      .nav-modal-wrap.is-dark[data-theme="apollo"] .nav-panel {
        border: 2px solid rgba(108, 232, 164, 0.44);
        background: #232D30;
        box-shadow: 0 14px 0 -6px rgba(12, 18, 20, 0.58), 0 28px 64px rgba(0, 0, 0, 0.60);
        color: #F6F2E4;
      }
      .nav-modal-wrap[data-theme="apollo"] .nav-search-head { background: #D7D2C4; border-bottom-color: #3C3A34; }
      .nav-modal-wrap.is-dark[data-theme="apollo"] .nav-search-head { background: #192124; border-bottom-color: rgba(108, 232, 164, 0.44); }
      .nav-modal-wrap[data-theme="apollo"] .nav-tab-btn.is-active,
      .nav-modal-wrap[data-theme="apollo"] .nav-chip.is-active { background: #2D6E96; border-color: #2D6E96; color: #F6F2E4; }
      .nav-modal-wrap.is-dark[data-theme="apollo"] .nav-tab-btn.is-active,
      .nav-modal-wrap.is-dark[data-theme="apollo"] .nav-chip.is-active { background: #6CE8A4; border-color: #6CE8A4; color: #192124; }
      .nav-modal-wrap[data-theme="apollo"] .nav-item { background: #F6F2E4; border-color: rgba(60, 58, 52, 0.26); }
      .nav-modal-wrap.is-dark[data-theme="apollo"] .nav-item { background: #192124; border-color: rgba(108, 232, 164, 0.28); }
      .nav-modal-wrap[data-theme="apollo"] .nav-item.is-selected { background: #FFFBF0; border-color: #D46B43; box-shadow: 3px 3px 0 rgba(212, 107, 67, 0.22); }
      .nav-modal-wrap.is-dark[data-theme="apollo"] .nav-item.is-selected { background: #2A363A; border-color: #D46B43; box-shadow: 3px 3px 0 rgba(212, 107, 67, 0.26); }
      .nav-modal-wrap[data-theme="apollo"] .nav-act-btn:hover { border-color: #D46B43; color: #D46B43; }
      .nav-modal-wrap.is-dark[data-theme="apollo"] .nav-act-btn:hover { border-color: #6CE8A4; color: #6CE8A4; }
      /* mint */
      .nav-modal-wrap[data-theme="mint"] .nav-panel {
        border: 2px solid #234A42;
        background: #F6F2DF;
        box-shadow: 0 14px 0 -6px rgba(126, 197, 169, 0.45), 0 28px 60px rgba(29, 59, 53, 0.22);
        color: #1D3B35;
      }
      .nav-modal-wrap.is-dark[data-theme="mint"] .nav-panel {
        border: 2px solid #7EC5A9;
        background: #132622;
        box-shadow: 0 14px 0 -6px rgba(10, 26, 22, 0.60), 0 28px 64px rgba(0, 0, 0, 0.58);
        color: #F6F2DF;
      }
      .nav-modal-wrap[data-theme="mint"] .nav-search-head { background: #FAF6E6; border-bottom-color: #234A42; }
      .nav-modal-wrap.is-dark[data-theme="mint"] .nav-search-head { background: #19322C; border-bottom-color: #7EC5A9; }
      .nav-modal-wrap[data-theme="mint"] .nav-tab-btn.is-active,
      .nav-modal-wrap[data-theme="mint"] .nav-chip.is-active { background: #4F8C7C; border-color: #4F8C7C; color: #FAF6E6; }
      .nav-modal-wrap.is-dark[data-theme="mint"] .nav-tab-btn.is-active,
      .nav-modal-wrap.is-dark[data-theme="mint"] .nav-chip.is-active { background: #7EC5A9; border-color: #7EC5A9; color: #132622; }
      .nav-modal-wrap[data-theme="mint"] .nav-item { background: #FAF6E6; border-color: rgba(35, 74, 66, 0.22); }
      .nav-modal-wrap.is-dark[data-theme="mint"] .nav-item { background: #19322C; border-color: rgba(126, 197, 169, 0.30); }
      .nav-modal-wrap[data-theme="mint"] .nav-item.is-selected { background: #FFFDF5; border-color: #D8573A; box-shadow: 3px 3px 0 rgba(216, 87, 58, 0.22); }
      .nav-modal-wrap.is-dark[data-theme="mint"] .nav-item.is-selected { background: #203F38; border-color: #F27B5E; box-shadow: 3px 3px 0 rgba(242, 123, 94, 0.24); }
      .nav-modal-wrap[data-theme="mint"] .nav-act-btn:hover { border-color: #D8573A; color: #D8573A; }
      .nav-modal-wrap.is-dark[data-theme="mint"] .nav-act-btn:hover { border-color: #F27B5E; color: #F27B5E; }
      /* glass */
      .nav-modal-wrap[data-theme="glass"] .nav-panel {
        border: 1px solid rgba(134, 142, 154, 0.36);
        background: linear-gradient(160deg, rgba(255, 255, 255, 0.84) 0%, rgba(246, 248, 252, 0.72) 100%);
        box-shadow: 0 28px 68px -16px rgba(15, 23, 42, 0.28), 0 4px 14px rgba(15, 23, 42, 0.08), inset 0 1.2px 1.6px rgba(255, 255, 255, 0.96);
        color: rgba(20, 24, 30, 0.94);
      }
      .nav-modal-wrap.is-dark[data-theme="glass"] .nav-panel {
        border: 1px solid rgba(186, 194, 206, 0.30);
        background: linear-gradient(160deg, rgba(34, 38, 46, 0.84) 0%, rgba(22, 26, 34, 0.76) 100%);
        box-shadow: 0 30px 76px -14px rgba(0, 0, 0, 0.68), inset 0 1px 1.2px rgba(255, 255, 255, 0.24);
        color: rgba(245, 248, 252, 0.94);
      }
      .nav-modal-wrap[data-theme="glass"] .nav-search-head { background: transparent; border-bottom: 1px solid rgba(120, 128, 140, 0.16); }
      .nav-modal-wrap.is-dark[data-theme="glass"] .nav-search-head { background: transparent; border-bottom-color: rgba(120, 128, 140, 0.18); }
      .nav-modal-wrap[data-theme="glass"] .nav-tab-btn.is-active { background: rgba(255, 255, 255, 0.88); color: #0A7AFF; box-shadow: 0 1px 4px rgba(15, 23, 42, 0.10); }
      .nav-modal-wrap.is-dark[data-theme="glass"] .nav-tab-btn.is-active { background: rgba(255, 255, 255, 0.16); color: #64D2FF; }
      .nav-modal-wrap[data-theme="glass"] .nav-chip.is-active { background: #0A7AFF; border-color: #0A7AFF; color: #fff; }
      .nav-modal-wrap.is-dark[data-theme="glass"] .nav-chip.is-active { background: rgba(100, 210, 255, 0.22); border-color: rgba(100, 210, 255, 0.62); color: #64D2FF; }
      .nav-modal-wrap[data-theme="glass"] .nav-item { background: rgba(255, 255, 255, 0.34); border: 1px solid transparent; }
      .nav-modal-wrap.is-dark[data-theme="glass"] .nav-item { background: rgba(255, 255, 255, 0.04); border-color: transparent; }
      .nav-modal-wrap[data-theme="glass"] .nav-item.is-selected { background: rgba(10, 122, 255, 0.08); border-color: rgba(10, 122, 255, 0.32); box-shadow: none; }
      .nav-modal-wrap.is-dark[data-theme="glass"] .nav-item.is-selected { background: rgba(100, 210, 255, 0.11); border-color: rgba(100, 210, 255, 0.34); box-shadow: none; }
      .nav-modal-wrap[data-theme="glass"] .nav-act-btn:hover { border-color: #0A7AFF; color: #0A7AFF; }
      .nav-modal-wrap.is-dark[data-theme="glass"] .nav-act-btn:hover { border-color: #64D2FF; color: #64D2FF; }
      .nav-search-icon {
        width: 16px;
        height: 16px;
        color: rgba(71, 85, 105, 0.75);
        flex-shrink: 0;
      }
      .nav-modal-wrap.is-dark .nav-search-icon {
        color: rgba(203, 213, 225, 0.72);
      }
      .nav-search-input {
        flex: 1;
        border: none;
        outline: none;
        background: transparent;
        font-size: 14.5px;
        line-height: 1.4;
        color: inherit;
        font-family: inherit;
      }
      .nav-search-input::placeholder {
        color: rgba(71, 85, 105, 0.56);
      }
      .nav-modal-wrap.is-dark .nav-search-input::placeholder {
        color: rgba(203, 213, 225, 0.48);
      }
      .nav-close-btn {
        border: 1px solid rgba(120, 128, 140, 0.24);
        background: rgba(255, 255, 255, 0.42);
        color: inherit;
        border-radius: 7px;
        padding: 2px 7px;
        font-size: 11px;
        cursor: pointer;
        opacity: 0.76;
      }
      .nav-close-btn:hover {
        opacity: 1;
      }
      .nav-modal-wrap.is-dark .nav-close-btn {
        background: rgba(255, 255, 255, 0.08);
        border-color: rgba(203, 213, 225, 0.20);
      }
      .nav-tabs-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 14px 4px;
      }
      .nav-tabs-group {
        display: inline-flex;
        padding: 2.5px;
        border-radius: 10px;
        background: rgba(120, 128, 140, 0.12);
        gap: 2px;
      }
      .nav-modal-wrap.is-dark .nav-tabs-group {
        background: rgba(255, 255, 255, 0.08);
      }
      .nav-tab-btn {
        border: none;
        background: transparent;
        color: inherit;
        opacity: 0.68;
        font-size: 12px;
        font-weight: 500;
        padding: 4px 11px;
        border-radius: 8px;
        cursor: pointer;
        transition: background 0.16s ease, opacity 0.16s ease, color 0.16s ease;
      }
      .nav-tab-btn.is-active {
        background: #2B78A9;
        border-color: #2B78A9;
        color: #FBF7EC;
        opacity: 1;
        box-shadow: 0 1px 4px rgba(28, 58, 78, 0.14);
      }
      .nav-modal-wrap.is-dark .nav-tab-btn.is-active {
        background: #7FB5D8;
        border-color: #7FB5D8;
        color: #0E1C24;
      }
      .nav-meta-wrap {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        max-width: 320px;
      }
      .nav-history-meta {
        font-size: 11.5px;
        opacity: 0.68;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .nav-compact-badge {
        display: none;
        font-size: 10px;
        font-weight: 600;
        padding: 1.5px 6px;
        border-radius: 9999px;
        background: rgba(245, 158, 11, 0.14);
        color: #B45309;
        white-space: nowrap;
        flex-shrink: 0;
      }
      .nav-compact-badge.is-visible {
        display: inline-flex;
      }
      .nav-modal-wrap.is-dark .nav-compact-badge {
        background: rgba(251, 191, 36, 0.18);
        color: #FCD34D;
      }
      .nav-match-badge {
        font-size: 10px;
        font-weight: 600;
        padding: 1px 6px;
        border-radius: 9999px;
        background: rgba(245, 158, 11, 0.16);
        color: #B45309;
      }
      .nav-modal-wrap.is-dark .nav-match-badge {
        background: rgba(250, 204, 21, 0.20);
        color: #FDE047;
      }
      .nav-early-badge {
        font-size: 10px;
        font-weight: 500;
        padding: 1px 6px;
        border-radius: 9999px;
        background: rgba(100, 116, 139, 0.14);
        color: rgba(71, 85, 105, 0.92);
      }
      .nav-modal-wrap.is-dark .nav-early-badge {
        background: rgba(148, 163, 184, 0.18);
        color: rgba(226, 232, 240, 0.86);
      }
      .nav-expanded-view {
        margin-top: 8px;
        padding: 9px 11px;
        border-radius: 10px;
        border: 1px solid rgba(245, 158, 11, 0.28);
        background: rgba(255, 251, 235, 0.68);
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .nav-modal-wrap.is-dark .nav-expanded-view {
        border-color: rgba(250, 204, 21, 0.26);
        background: rgba(30, 35, 45, 0.72);
      }
      .nav-expanded-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .nav-expanded-label {
        font-size: 10.5px;
        font-weight: 600;
        color: #B45309;
      }
      .nav-modal-wrap.is-dark .nav-expanded-label {
        color: #FCD34D;
      }
      .nav-expanded-body {
        font-size: 12.5px;
        line-height: 1.56;
        white-space: pre-wrap;
        word-break: break-word;
        max-height: 220px;
        overflow-y: auto;
      }
      .nav-filters-bar {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        padding: 6px 14px 9px;
        border-bottom: 1px solid rgba(120, 128, 140, 0.14);
      }
      .nav-chip {
        border: 1px solid rgba(120, 128, 140, 0.22);
        background: transparent;
        color: inherit;
        font-size: 11.5px;
        padding: 3px 9px;
        border-radius: 9999px;
        cursor: pointer;
        opacity: 0.78;
        transition: all 0.15s ease;
      }
      .nav-chip:hover {
        opacity: 1;
      }
      .nav-chip.is-active {
        background: #2B78A9;
        border-color: #2B78A9;
        color: #FBF7EC;
        opacity: 1;
      }
      .nav-modal-wrap.is-dark .nav-chip.is-active {
        background: #7FB5D8;
        border-color: #7FB5D8;
        color: #0E1C24;
      }
      .nav-chip.is-star.is-active {
        background: #F59E0B;
        border-color: #F59E0B;
        color: #fff;
      }
      .nav-modal-wrap.is-dark .nav-chip.is-star.is-active {
        background: rgba(245, 158, 11, 0.22);
        border-color: rgba(245, 158, 11, 0.65);
        color: #FBBF24;
      }
      .nav-results {
        flex: 1;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 8px 10px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .nav-empty {
        text-align: center;
        padding: 34px 16px;
        font-size: 13px;
        opacity: 0.56;
      }
      .nav-item {
        padding: 9px 11px;
        border-radius: 12px;
        border: 1.5px solid rgba(184, 115, 59, 0.24);
        background: #FBF7EC;
        transition: background 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
      }
      .nav-modal-wrap.is-dark .nav-item {
        background: #18303D;
        border-color: rgba(201, 132, 73, 0.28);
      }
      .nav-item.is-selected {
        background: #FFFDF7;
        border-color: #DD4F22;
        box-shadow: 3px 3px 0 rgba(221, 79, 34, 0.20);
      }
      .nav-modal-wrap.is-dark .nav-item.is-selected {
        background: #1D3948;
        border-color: #F06449;
        box-shadow: 3px 3px 0 rgba(240, 100, 73, 0.24);
      }
      .nav-item-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 4px;
      }
      .nav-item-meta {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        min-width: 0;
        font-size: 11px;
        opacity: 0.78;
      }
      .nav-role {
        font-size: 10.5px;
        font-weight: 600;
        padding: 1px 6px;
        border-radius: 6px;
        background: rgba(10, 122, 255, 0.12);
        color: #0A7AFF;
        opacity: 1;
      }
      .nav-role.is-ai {
        background: rgba(100, 116, 139, 0.14);
        color: #475569;
      }
      .nav-modal-wrap.is-dark .nav-role {
        background: rgba(100, 210, 255, 0.18);
        color: #64D2FF;
      }
      .nav-modal-wrap.is-dark .nav-role.is-ai {
        background: rgba(255, 255, 255, 0.12);
        color: rgba(226, 232, 240, 0.85);
      }
      .nav-branch {
        padding: 1px 6px;
        border-radius: 6px;
        background: rgba(120, 128, 140, 0.14);
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 10px;
      }
      .nav-conv-title {
        font-weight: 600;
        max-width: 220px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .nav-item-actions {
        display: inline-flex;
        gap: 5px;
        flex-shrink: 0;
      }
      .nav-act-btn {
        border: 1px solid rgba(120, 128, 140, 0.24);
        background: rgba(255, 255, 255, 0.56);
        color: inherit;
        font-size: 11px;
        font-weight: 500;
        padding: 2.5px 8px;
        border-radius: 7px;
        cursor: pointer;
        transition: all 0.14s ease;
      }
      .nav-modal-wrap.is-dark .nav-act-btn {
        background: rgba(255, 255, 255, 0.08);
        border-color: rgba(203, 213, 225, 0.22);
      }
      .nav-act-btn:hover {
        border-color: #DD4F22;
        color: #DD4F22;
      }
      .nav-act-btn:disabled {
        opacity: 0.65;
        cursor: wait;
      }
      .nav-modal-wrap.is-dark .nav-act-btn:hover {
        border-color: #F06449;
        color: #F06449;
      }
      .nav-star-btn.is-starred {
        color: #B45309;
        border-color: rgba(245, 158, 11, 0.58);
        background: rgba(245, 158, 11, 0.16);
      }
      .nav-modal-wrap.is-dark .nav-star-btn.is-starred {
        color: #FBBF24;
        border-color: rgba(251, 191, 36, 0.52);
        background: rgba(251, 191, 36, 0.16);
      }
      .nav-snippet {
        font-size: 12.5px;
        line-height: 1.48;
        word-break: break-word;
      }
      .nav-hl {
        background: rgba(245, 158, 11, 0.30);
        color: inherit;
        border-radius: 3px;
        padding: 0 2px;
      }
      .nav-modal-wrap.is-dark .nav-hl {
        background: rgba(245, 158, 11, 0.36);
      }
      .nav-chips-row {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        margin-top: 6px;
      }
      .nav-link-chip, .nav-att-chip {
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 11px;
        padding: 2px 7px;
        border-radius: 9999px;
      }
      .nav-link-chip {
        border: 1px solid rgba(10, 122, 255, 0.24);
        background: rgba(10, 122, 255, 0.08);
        color: #0A7AFF;
        cursor: pointer;
      }
      .nav-modal-wrap.is-dark .nav-link-chip {
        border-color: rgba(100, 210, 255, 0.30);
        background: rgba(100, 210, 255, 0.12);
        color: #64D2FF;
      }
      .nav-att-chip {
        border: 1px solid rgba(100, 116, 139, 0.24);
        background: rgba(100, 116, 139, 0.10);
        color: inherit;
      }
      .nav-inline-annot {
        margin-top: 8px;
        padding-top: 8px;
        border-top: 1px dashed rgba(120, 128, 140, 0.26);
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .nav-inline-input {
        flex: 1;
        border: 1px solid rgba(10, 122, 255, 0.36);
        background: rgba(255, 255, 255, 0.80);
        color: inherit;
        border-radius: 8px;
        padding: 5px 9px;
        font-size: 12px;
        outline: none;
        font-family: inherit;
      }
      .nav-modal-wrap.is-dark .nav-inline-input {
        background: rgba(15, 23, 42, 0.56);
        border-color: rgba(100, 210, 255, 0.45);
      }
      .nav-inline-submit {
        border: none;
        background: #0A7AFF;
        color: #fff;
        font-size: 11.5px;
        font-weight: 500;
        padding: 5px 10px;
        border-radius: 8px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .nav-modal-wrap.is-dark .nav-inline-submit {
        background: #0A84FF;
      }
      .nav-load-more {
        align-self: center;
        margin: 4px 0 6px;
        padding: 6px 16px;
        border-radius: 9999px;
        border: 1px solid rgba(10, 122, 255, 0.28);
        background: rgba(10, 122, 255, 0.08);
        color: #0A7AFF;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: background 0.15s ease, border-color 0.15s ease, transform 0.12s ease;
      }
      .nav-load-more:hover {
        background: rgba(10, 122, 255, 0.14);
        border-color: rgba(10, 122, 255, 0.48);
      }
      .nav-modal-wrap.is-dark .nav-load-more {
        border-color: rgba(100, 210, 255, 0.34);
        background: rgba(100, 210, 255, 0.12);
        color: #64D2FF;
      }
      .nav-modal-wrap.is-dark .nav-load-more:hover {
        background: rgba(100, 210, 255, 0.20);
        border-color: rgba(100, 210, 255, 0.56);
      }
      .nav-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 7px 14px;
        border-top: 1px solid rgba(120, 128, 140, 0.14);
        font-size: 11px;
        opacity: 0.78;
      }
      .nav-foot-hint {
        opacity: 0.80;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .nav-foot-actions {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .nav-shortcut-btn,
      .nav-setting-btn {
        border: 1px solid rgba(120, 128, 140, 0.28);
        background: rgba(255, 255, 255, 0.50);
        color: inherit;
        border-radius: 9999px;
        padding: 2px 9px;
        font-size: 10.5px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
        transition: all 0.15s ease;
      }
      .nav-shortcut-btn:hover,
      .nav-setting-btn:hover {
        border-color: #0A7AFF;
        color: #0A7AFF;
      }
      .nav-modal-wrap.is-dark .nav-shortcut-btn,
      .nav-modal-wrap.is-dark .nav-setting-btn {
        background: rgba(255, 255, 255, 0.08);
        border-color: rgba(203, 213, 225, 0.22);
      }
      .nav-modal-wrap.is-dark .nav-shortcut-btn:hover,
      .nav-modal-wrap.is-dark .nav-setting-btn:hover {
        border-color: #64D2FF;
        color: #64D2FF;
      }
      .nav-shortcut-btn.is-recording {
        border-color: #0A7AFF;
        background: rgba(10, 122, 255, 0.12);
        color: #0A7AFF;
      }
      .nav-modal-wrap.is-dark .nav-shortcut-btn.is-recording {
        border-color: #64D2FF;
        background: rgba(100, 210, 255, 0.18);
        color: #64D2FF;
      }
      .nav-modal-toast {
        position: absolute;
        left: 50%;
        bottom: 38px;
        transform: translateX(-50%) translateY(6px);
        padding: 5px 12px;
        border-radius: 9999px;
        background: rgba(15, 23, 42, 0.88);
        color: #fff;
        font-size: 11.5px;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.16s ease, transform 0.18s ease;
      }
      .nav-modal-toast.is-visible {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
    `;
  }

  function appendHighlightedText(parent, text, query) {
    if (!parent || typeof document.createElement !== 'function') return;
    const parts =
      typeof splitHighlightParts === 'function'
        ? splitHighlightParts(text, query)
        : [{ text: String(text ?? ''), match: false }];
    for (const part of parts) {
      if (part.match) {
        const mark = document.createElement('mark');
        mark.className = 'nav-hl';
        mark.textContent = part.text;
        parent.appendChild(mark);
      } else {
        const span = document.createElement('span');
        span.textContent = part.text;
        parent.appendChild(span);
      }
    }
  }

  function ensureFlashStyle() {
    if (styleEl || !document.head || typeof document.createElement !== 'function') return;
    const existing = document.querySelector?.(`style[${STYLE_ATTR}="1"]`);
    if (existing) {
      styleEl = existing;
      return;
    }
    const style = document.createElement('style');
    style.setAttribute(STYLE_ATTR, '1');
    style.setAttribute(FINDER_UI_ATTR, '1');
    style.setAttribute('data-ag-zh-ui', '1');
    style.setAttribute('translate', 'no');
    style.textContent = `
      @keyframes agNavBluePulse {
        0% { box-shadow: 0 0 0 0 rgba(10, 122, 255, 0.45); background-color: rgba(10, 122, 255, 0.12); }
        45% { box-shadow: 0 0 0 8px rgba(10, 122, 255, 0.16); background-color: rgba(10, 122, 255, 0.08); }
        100% { box-shadow: 0 0 0 0 rgba(10, 122, 255, 0); background-color: transparent; }
      }
      [${FLASH_ATTR}="1"] {
        border-radius: 10px !important;
        animation: agNavBluePulse 1.8s cubic-bezier(0.22, 1, 0.36, 1) 1 !important;
      }
      ::highlight(${KEYWORD_HL_NAME}) {
        background-color: #fde047;
        color: #111827;
      }
      html[${DARK_ROOT_ATTR}="1"] ::highlight(${KEYWORD_HL_NAME}) {
        background-color: #facc15;
        color: #0f172a;
      }
      [${HL_LAYER_ATTR}="1"] {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2147483630;
        overflow: hidden;
        opacity: 1;
        transition: opacity 0.45s ease;
      }
      [${HL_LAYER_ATTR}="1"].is-fading {
        opacity: 0;
      }
      .ag-nav-hl-card-rect {
        position: fixed;
        pointer-events: none;
        box-sizing: border-box;
        border-radius: 10px;
        background: rgba(250, 204, 21, 0.16);
        border: 1.5px solid rgba(234, 88, 12, 0.58);
        box-shadow: 0 0 0 2px rgba(250, 204, 21, 0.14);
      }
      html[${DARK_ROOT_ATTR}="1"] .ag-nav-hl-card-rect {
        background: rgba(250, 204, 21, 0.14);
        border: 1.5px solid rgba(251, 146, 60, 0.65);
        box-shadow: 0 0 0 2px rgba(250, 204, 21, 0.16);
      }
      .ag-nav-hl-rect {
        position: fixed;
        pointer-events: none;
        box-sizing: border-box;
        border-radius: 4px;
        background: rgba(250, 204, 21, 0.46);
        border: 1.5px solid rgba(234, 88, 12, 0.82);
        box-shadow: 0 0 0 2px rgba(250, 204, 21, 0.24);
      }
      html[${DARK_ROOT_ATTR}="1"] .ag-nav-hl-rect {
        background: rgba(250, 204, 21, 0.42);
        border: 1.5px solid rgba(251, 146, 60, 0.88);
        box-shadow: 0 0 0 2px rgba(250, 204, 21, 0.26);
      }
      [${TRIGGER_ATTR}="1"] {
        height: 27px;
        min-width: 74px;
        width: auto;
        padding: 0 10px;
        gap: 6px;
        box-sizing: border-box;
        border-radius: 9999px;
        border: 1.5px solid #B8733B;
        background: linear-gradient(160deg, #FBF7EC 0%, #FAF5E8 100%);
        color: #1C3A4E;
        box-shadow: 0 2px 0 rgba(184, 115, 59, 0.34), 0 4px 12px -4px rgba(28, 58, 78, 0.14);
        font-size: 11.5px;
        font-weight: 700;
        line-height: 1;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        margin: 0 6px 0 0;
        flex-shrink: 0;
        cursor: pointer;
        white-space: nowrap;
        user-select: none;
        touch-action: none;
        transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
      }
      [${TRIGGER_ATTR}="1"] svg {
        width: 13.5px;
        height: 13.5px;
        flex-shrink: 0;
      }
      [${TRIGGER_ATTR}="1"] .ag-nav-trigger-sep {
        width: 1px;
        height: 12px;
        flex-shrink: 0;
        border-radius: 1px;
        background: rgba(184, 115, 59, 0.34);
      }
      [${TRIGGER_ATTR}="1"] .ag-nav-trigger-label {
        line-height: 1;
      }
      [${TRIGGER_ATTR}="1"][${FLOATING_ATTR}="1"] {
        position: fixed;
        height: 30px;
        min-width: 76px;
        padding: 0 11px;
        margin: 0;
        z-index: 2147483640;
        box-shadow: 0 8px 22px -4px rgba(15, 23, 42, 0.22), 0 2px 0 rgba(184, 115, 59, 0.34);
      }
      [${TRIGGER_ATTR}="1"]:hover {
        border-color: #DD4F22;
        color: #DD4F22;
        background: #FBF7EC;
      }
      html[${DARK_ROOT_ATTR}="1"] [${TRIGGER_ATTR}="1"] {
        background: linear-gradient(160deg, #18303D 0%, #13242E 100%);
        border-color: #C98449;
        color: #FAF5E8;
        box-shadow: 0 2px 0 rgba(10, 22, 30, 0.58), 0 6px 16px -6px rgba(0, 0, 0, 0.44);
      }
      html[${DARK_ROOT_ATTR}="1"] [${TRIGGER_ATTR}="1"] .ag-nav-trigger-sep {
        background: rgba(201, 132, 73, 0.38);
      }
      html[${DARK_ROOT_ATTR}="1"] [${TRIGGER_ATTR}="1"]:hover {
        border-color: #F06449;
        color: #F06449;
        background: #1D3A49;
      }
      /* apollo */
      html[${THEME_ROOT_ATTR}="apollo"] [${TRIGGER_ATTR}="1"] {
        border-radius: 9px;
        border-color: #3C3A34;
        background: linear-gradient(180deg, #F4E9CF 0%, #E8D9B5 100%);
        color: #232D30;
        box-shadow: 0 2px 0 #3C3A34, 0 4px 12px -4px rgba(35, 45, 48, 0.22);
      }
      html[${THEME_ROOT_ATTR}="apollo"] [${TRIGGER_ATTR}="1"] .ag-nav-trigger-sep {
        background: rgba(60, 58, 52, 0.34);
      }
      html[${THEME_ROOT_ATTR}="apollo"] [${TRIGGER_ATTR}="1"][${FLOATING_ATTR}="1"] {
        box-shadow: 0 2px 0 #3C3A34, 0 8px 22px -4px rgba(35, 45, 48, 0.26);
      }
      html[${THEME_ROOT_ATTR}="apollo"] [${TRIGGER_ATTR}="1"]:hover {
        border-color: #D46B43;
        color: #C2582F;
        background: linear-gradient(180deg, #F9F1DC 0%, #EFE2C1 100%);
        box-shadow: 0 2px 0 #C2582F, 0 6px 14px -4px rgba(35, 45, 48, 0.24);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="apollo"] [${TRIGGER_ATTR}="1"] {
        border-radius: 9px;
        background: linear-gradient(160deg, #232D30 0%, #192124 100%);
        border-color: rgba(108, 232, 164, 0.48);
        color: #F6F2E4;
        box-shadow: 0 2px 0 rgba(12, 18, 20, 0.68), 0 6px 16px -6px rgba(0, 0, 0, 0.46);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="apollo"] [${TRIGGER_ATTR}="1"] .ag-nav-trigger-sep {
        background: rgba(108, 232, 164, 0.36);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="apollo"] [${TRIGGER_ATTR}="1"][${FLOATING_ATTR}="1"] {
        box-shadow: 0 2px 0 rgba(12, 18, 20, 0.72), 0 10px 24px -6px rgba(0, 0, 0, 0.56);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="apollo"] [${TRIGGER_ATTR}="1"]:hover {
        border-color: #6CE8A4;
        color: #6CE8A4;
        background: linear-gradient(160deg, #2A363A 0%, #1F292D 100%);
      }
      /* mint */
      html[${THEME_ROOT_ATTR}="mint"] [${TRIGGER_ATTR}="1"] {
        background: linear-gradient(160deg, #FAF6E6 0%, #F4EED7 100%);
        border-color: #234A42;
        color: #1D3B35;
        box-shadow: 0 2px 0 rgba(35, 74, 66, 0.34), 0 4px 12px -4px rgba(29, 59, 53, 0.14);
      }
      html[${THEME_ROOT_ATTR}="mint"] [${TRIGGER_ATTR}="1"] .ag-nav-trigger-sep {
        background: rgba(35, 74, 66, 0.28);
      }
      html[${THEME_ROOT_ATTR}="mint"] [${TRIGGER_ATTR}="1"][${FLOATING_ATTR}="1"] {
        box-shadow: 0 2px 0 rgba(35, 74, 66, 0.36), 0 8px 22px -4px rgba(29, 59, 53, 0.22);
      }
      html[${THEME_ROOT_ATTR}="mint"] [${TRIGGER_ATTR}="1"]:hover {
        border-color: #D8573A;
        color: #D8573A;
        background: #FAF6E6;
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="mint"] [${TRIGGER_ATTR}="1"] {
        background: linear-gradient(160deg, #19322C 0%, #132622 100%);
        border-color: #7EC5A9;
        color: #F6F2DF;
        box-shadow: 0 2px 0 rgba(8, 20, 17, 0.62), 0 6px 16px -6px rgba(0, 0, 0, 0.44);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="mint"] [${TRIGGER_ATTR}="1"] .ag-nav-trigger-sep {
        background: rgba(126, 197, 169, 0.36);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="mint"] [${TRIGGER_ATTR}="1"][${FLOATING_ATTR}="1"] {
        box-shadow: 0 2px 0 rgba(8, 20, 17, 0.68), 0 10px 24px -6px rgba(0, 0, 0, 0.54);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="mint"] [${TRIGGER_ATTR}="1"]:hover {
        border-color: #F27B5E;
        color: #F27B5E;
        background: #1E3B34;
      }
      /* glass (system) */
      html[${THEME_ROOT_ATTR}="glass"] [${TRIGGER_ATTR}="1"] {
        border-radius: 9999px;
        border: 1px solid rgba(128, 136, 148, 0.36);
        background: linear-gradient(160deg, rgba(255, 255, 255, 0.86) 0%, rgba(244, 247, 252, 0.72) 100%);
        backdrop-filter: blur(14px) saturate(160%);
        -webkit-backdrop-filter: blur(14px) saturate(160%);
        color: #1E293B;
        box-shadow: 0 2px 8px -2px rgba(15, 23, 42, 0.10), inset 0 1px 0 rgba(255, 255, 255, 0.92);
      }
      html[${THEME_ROOT_ATTR}="glass"] [${TRIGGER_ATTR}="1"] .ag-nav-trigger-sep {
        background: rgba(100, 116, 139, 0.32);
      }
      html[${THEME_ROOT_ATTR}="glass"] [${TRIGGER_ATTR}="1"][${FLOATING_ATTR}="1"] {
        box-shadow: 0 8px 22px -4px rgba(15, 23, 42, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.92);
      }
      html[${THEME_ROOT_ATTR}="glass"] [${TRIGGER_ATTR}="1"]:hover {
        border-color: rgba(10, 122, 255, 0.50);
        background: rgba(255, 255, 255, 0.96);
        color: #0A7AFF;
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="glass"] [${TRIGGER_ATTR}="1"] {
        border: 1px solid rgba(186, 194, 206, 0.32);
        background: linear-gradient(160deg, rgba(38, 46, 58, 0.84) 0%, rgba(24, 30, 40, 0.76) 100%);
        color: rgba(241, 245, 249, 0.92);
        box-shadow: 0 4px 14px -4px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.16);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="glass"] [${TRIGGER_ATTR}="1"] .ag-nav-trigger-sep {
        background: rgba(203, 213, 225, 0.30);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="glass"] [${TRIGGER_ATTR}="1"][${FLOATING_ATTR}="1"] {
        box-shadow: 0 10px 24px -4px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.18);
      }
      html[${DARK_ROOT_ATTR}="1"][${THEME_ROOT_ATTR}="glass"] [${TRIGGER_ATTR}="1"]:hover {
        border-color: rgba(100, 210, 255, 0.56);
        background: rgba(46, 56, 70, 0.92);
        color: #64D2FF;
      }
      ${typeof hostAdapter?.extraTriggerCss === 'string' ? hostAdapter.extraTriggerCss : ''}
    `;
    document.head.appendChild(style);
    styleEl = style;
  }

  function isElementVisibleForTrigger(el) {
    if (!el || el.isConnected === false) return false;
    try {
      if (typeof el.checkVisibility === 'function') {
        if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      }
      if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        return rect.width > 40 && rect.height > 12;
      }
      return true;
    } catch {
      return true;
    }
  }

  function findMainComposerFooter() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    if (typeof hostAdapter?.findComposerFooter === 'function') {
      try {
        return hostAdapter.findComposerFooter({
          isVisible: isElementVisibleForTrigger,
          nonMainSelector: NON_MAIN_COMPOSER_SELECTOR,
        });
      } catch {
        return null;
      }
    }
    const candidates = document.querySelectorAll('.agy-composer-footer');
    let fallback = null;
    for (const footer of candidates) {
      if (footer.closest?.(NON_MAIN_COMPOSER_SELECTOR)) continue;
      if (isElementVisibleForTrigger(footer)) return footer;
      if (!fallback) fallback = footer;
    }
    return fallback;
  }

  function cancelRailHide() {
    if (railHideTimer) {
      clearTimeout(railHideTimer);
      railHideTimer = null;
    }
  }

  function setRailRevealed(revealed) {
    const next = Boolean(revealed);
    isRailRevealed = next;
    railRoot?.classList?.toggle?.('is-revealed', next);
  }

  function scheduleRailHide() {
    cancelRailHide();
    railHideTimer = setTimeout(() => {
      railHideTimer = null;
      if (!isPointerOverRail && !isPointerInEdge && !hoveredNodeId) {
        setRailRevealed(false);
      }
    }, EDGE_HIDE_DELAY_MS);
  }

  function loadTriggerPref(key) {
    try {
      return window.localStorage?.getItem?.(key) ?? null;
    } catch {
      return null;
    }
  }

  function saveTriggerPref(key, value) {
    try {
      window.localStorage?.setItem?.(key, String(value));
    } catch {}
  }

  function restoreTriggerPref(key, prevValue) {
    try {
      if (prevValue === null || prevValue === undefined) {
        window.localStorage?.removeItem?.(key);
      } else {
        window.localStorage?.setItem?.(key, String(prevValue));
      }
    } catch {}
  }

  function normalizeDockOrder(raw) {
    let arr = raw;
    if (typeof raw === 'string') {
      try {
        arr = JSON.parse(raw);
      } catch {
        arr = null;
      }
    }
    const out = [];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        const id = typeof item === 'string' ? item.trim() : '';
        if (id && id.length <= 64 && !out.includes(id)) {
          out.push(id);
        }
      }
    }
    for (const def of DEFAULT_DOCK_ORDER) {
      if (!out.includes(def)) out.push(def);
    }
    return out;
  }

  function loadInitialDockOrder() {
    const primary = loadTriggerPref(DOCK_ORDER_STORAGE_KEY);
    if (primary !== null && primary !== '') {
      return normalizeDockOrder(primary);
    }
    const legacy = loadTriggerPref(LEGACY_DOCK_ORDER_KEY);
    if (legacy !== null && legacy !== '') {
      return normalizeDockOrder(legacy);
    }
    return [...DEFAULT_DOCK_ORDER];
  }

  function parseStoredFloatingPos(raw) {
    if (!raw) return null;
    let obj = raw;
    if (typeof raw === 'string') {
      try {
        obj = JSON.parse(raw);
      } catch {
        return null;
      }
    }
    if (!obj || typeof obj !== 'object') return null;
    const left = Number(obj.left);
    const top = Number(obj.top);
    if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
    return { left, top };
  }

  function clampFloatingPosition(left, top, width = 54, height = 27) {
    const vw = Number(window.innerWidth) || 1280;
    const vh = Number(window.innerHeight) || 800;
    const w = Number(width) > 0 ? Number(width) : 54;
    const h = Number(height) > 0 ? Number(height) : 27;
    const maxLeft = Math.max(VIEWPORT_PAD_PX, vw - w - VIEWPORT_PAD_PX);
    const maxTop = Math.max(VIEWPORT_PAD_PX, vh - h - VIEWPORT_PAD_PX);
    return {
      left: Math.max(VIEWPORT_PAD_PX, Math.min(maxLeft, Number.isFinite(left) ? left : maxLeft)),
      top: Math.max(VIEWPORT_PAD_PX, Math.min(maxTop, Number.isFinite(top) ? top : maxTop)),
    };
  }

  function getElementChildren(el) {
    if (!el || !el.children) return [];
    return Array.from(el.children).filter((c) => c && c.nodeType === 1);
  }

  function hasAttrSafe(el, attr) {
    if (!el) return false;
    if (typeof el.hasAttribute === 'function') {
      try {
        return Boolean(el.hasAttribute(attr));
      } catch {}
    }
    try {
      return el.getAttribute?.(attr) !== null && el.getAttribute?.(attr) !== undefined;
    } catch {
      return false;
    }
  }

  function getWidgetDockId(el) {
    if (!el || el.nodeType !== 1) return null;
    const explicit = String(el.getAttribute?.(DOCK_ID_ATTR) || '').trim();
    if (explicit) return explicit;
    if (el.getAttribute?.(TRIGGER_ATTR) === '1') return DOCK_ID_SELF;
    if (el.getAttribute?.('data-ag-hud-host') === '1') return 'hud';
    if (el.getAttribute?.('data-ag-zh-toggle') === '1' || el.id === 'ag-zh-toggle-btn') return 'toggle';
    return null;
  }

  function isPluginDockChild(el) {
    if (!el || el.nodeType !== 1) return false;
    if (getWidgetDockId(el)) return true;
    if (hasAttrSafe(el, DOCK_ID_ATTR)) return true;
    if (el.getAttribute?.(TRIGGER_ATTR) === '1') return true;
    if (el.getAttribute?.('data-ag-hud-host') === '1') return true;
    if (el.getAttribute?.(FINDER_UI_ATTR) === '1') return true;
    if (el.getAttribute?.('data-ag-zh-ui') === '1') return true;
    return false;
  }

  function resolveDockContainer(footer = findMainComposerFooter()) {
    if (!footer) return null;
    if (typeof hostAdapter?.resolveDockContainer === 'function') {
      try {
        return hostAdapter.resolveDockContainer(footer, {
          isPluginDockChild,
          getElementChildren,
          nonMainSelector: NON_MAIN_COMPOSER_SELECTOR,
        });
      } catch {
        return footer;
      }
    }
    const nativeKids = getElementChildren(footer).filter((c) => !isPluginDockChild(c));
    if (nativeKids.length >= 2) {
      return nativeKids[nativeKids.length - 1];
    }
    return footer;
  }

  function isSkippableNativeAnchor(el) {
    if (!el || el.nodeType !== 1) return true;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEMPLATE' || tag === 'STYLE' || tag === 'SCRIPT') return true;
    if (tag === 'INPUT' && String(el.getAttribute?.('type') || '').toLowerCase() === 'file') return true;
    if (el.hidden === true || el.style?.display === 'none') return true;
    return false;
  }

  function findNativeAnchor(container, pluginEls) {
    const kids = getElementChildren(container);
    let fallback = null;
    for (const child of kids) {
      if (pluginEls.includes(child)) continue;
      if (isPluginDockChild(child)) continue;
      if (hasAttrSafe(child, 'data-ag-zh-ui')) continue;
      if (hasAttrSafe(child, FINDER_UI_ATTR)) continue;
      if (hasAttrSafe(child, TRIGGER_ATTR)) continue;
      if (!isSkippableNativeAnchor(child)) return child;
      if (!fallback) fallback = child;
    }
    return fallback;
  }

  function normalizeRectBox(rect) {
    if (!rect) return null;
    const w = Number(rect.width) || 0;
    const h = Number(rect.height) || 0;
    if (!(w > 0 && h > 0)) return null;
    const left = Number(rect.left) || 0;
    const top = Number(rect.top) || 0;
    const right = Number.isFinite(Number(rect.right)) && Number(rect.right) > left ? Number(rect.right) : left + w;
    const bottom = Number.isFinite(Number(rect.bottom)) && Number(rect.bottom) > top ? Number(rect.bottom) : top + h;
    return { left, top, right, bottom, width: w, height: h };
  }

  function getEffectiveElementRect(el, { skipPlugins = true } = {}) {
    if (!el || el.nodeType !== 1) return null;
    const direct = normalizeRectBox(el.getBoundingClientRect?.());
    if (direct) return direct;
    const queue = getElementChildren(el);
    let minLeft = Infinity;
    let minTop = Infinity;
    let maxRight = -Infinity;
    let maxBottom = -Infinity;
    let visited = 0;
    while (queue.length > 0 && visited < 48) {
      const cur = queue.shift();
      visited += 1;
      if (!cur || cur.nodeType !== 1) continue;
      if (skipPlugins && isPluginDockChild(cur)) continue;
      if (cur.hidden === true || cur.style?.display === 'none') continue;
      const r = normalizeRectBox(cur.getBoundingClientRect?.());
      if (r) {
        if (r.left < minLeft) minLeft = r.left;
        if (r.top < minTop) minTop = r.top;
        if (r.right > maxRight) maxRight = r.right;
        if (r.bottom > maxBottom) maxBottom = r.bottom;
        continue;
      }
      const kids = getElementChildren(cur);
      for (const k of kids) queue.push(k);
    }
    if (Number.isFinite(minLeft) && maxRight > minLeft && maxBottom > minTop) {
      return {
        left: minLeft,
        top: minTop,
        right: maxRight,
        bottom: maxBottom,
        width: maxRight - minLeft,
        height: maxBottom - minTop,
      };
    }
    return null;
  }

  function getDockIndicatorColor() {
    const modalTheme = getModalTheme();
    if (modalTheme === 'mint') return isDark ? '#7EC5A9' : '#4F8C7C';
    if (modalTheme === 'sky') return isDark ? '#7FB5D8' : '#2B78A9';
    if (modalTheme === 'glass') return isDark ? '#64D2FF' : '#0A7AFF';
    return isDark ? '#6CE8A4' : '#2D6E96';
  }

  function ensureDockSlotIndicator() {
    if (dockSlotIndicator && dockSlotIndicator.isConnected !== false) return dockSlotIndicator;
    if (!document.body || typeof document.createElement !== 'function') return null;
    const el = document.createElement('div');
    el.setAttribute('data-ag-nav-dock-indicator', '1');
    el.setAttribute(FINDER_UI_ATTR, '1');
    el.setAttribute('data-ag-zh-ui', '1');
    el.setAttribute('translate', 'no');
    applyExtraRootAttrs(el);
    Object.assign(el.style, {
      position: 'fixed',
      width: '3px',
      height: '22px',
      borderRadius: '9999px',
      pointerEvents: 'none',
      zIndex: '2147483642',
      display: 'none',
      transition: 'left 0.08s ease-out, top 0.08s ease-out',
    });
    document.body.appendChild(el);
    dockSlotIndicator = el;
    return el;
  }

  function showDockIndicator(x, centerY) {
    const el = ensureDockSlotIndicator();
    if (!el || !Number.isFinite(x) || !Number.isFinite(centerY)) return;
    const color = getDockIndicatorColor();
    el.style.background = color;
    el.style.boxShadow = `0 0 8px ${color}`;
    el.style.left = `${Math.round(x - 1.5)}px`;
    el.style.top = `${Math.round(centerY - 11)}px`;
    el.style.display = 'block';
  }

  function hideDockIndicator() {
    if (dockSlotIndicator) {
      dockSlotIndicator.style.display = 'none';
    }
  }

  function buildDockSlots(container, excludeId, dragWidth = 54, footer = null) {
    if (!container) return null;
    const kids = getElementChildren(container);
    const widgetMap = new Map();
    const domIds = [];
    for (const child of kids) {
      const id = getWidgetDockId(child);
      if (!id || id === excludeId || widgetMap.has(id)) continue;
      if (child.style?.display === 'none') continue;
      widgetMap.set(id, child);
      domIds.push(id);
    }

    const orderedOtherIds = [];
    for (const id of dockOrder) {
      if (id !== excludeId && widgetMap.has(id)) {
        orderedOtherIds.push(id);
      }
    }
    for (const id of domIds) {
      if (!orderedOtherIds.includes(id)) orderedOtherIds.push(id);
    }

    const visibleOthers = [];
    for (const id of orderedOtherIds) {
      const el = widgetMap.get(id);
      if (!el) continue;
      const rect = el.getBoundingClientRect?.();
      if (!rect || !(rect.width > 0 && rect.height > 0)) continue;
      visibleOthers.push({
        id,
        el,
        rect: {
          left: Number(rect.left) || 0,
          top: Number(rect.top) || 0,
          right: Number.isFinite(Number(rect.right)) ? Number(rect.right) : (Number(rect.left) || 0) + Number(rect.width),
          bottom: Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : (Number(rect.top) || 0) + Number(rect.height),
          width: Number(rect.width),
          height: Number(rect.height),
        },
      });
    }

    let snapZoneRect = null;
    let snapZoneVertMargin = null;
    let snapZoneHorizMargin = null;
    if (typeof hostAdapter?.getSnapZoneRect === 'function') {
      try {
        const rawSnapZone = hostAdapter.getSnapZoneRect(container, footer || findMainComposerFooter(), {
          getEffectiveRect: getEffectiveElementRect,
          isPluginDockChild,
          getElementChildren,
          nonMainSelector: NON_MAIN_COMPOSER_SELECTOR,
        });
        snapZoneRect = normalizeRectBox(rawSnapZone);
        if (rawSnapZone && Number.isFinite(Number(rawSnapZone.vertMargin))) {
          snapZoneVertMargin = Number(rawSnapZone.vertMargin);
        }
        if (rawSnapZone && Number.isFinite(Number(rawSnapZone.horizMargin))) {
          snapZoneHorizMargin = Number(rawSnapZone.horizMargin);
        }
      } catch {
        snapZoneRect = null;
      }
    }

    const anchorIds = visibleOthers.map((v) => v.id);
    const slots = [];
    const n = visibleOthers.length;
    const selfW = Number(dragWidth) > 0 ? Number(dragWidth) : 54;

    if (n > 0) {
      const groupLeft = Math.min(...visibleOthers.map((v) => v.rect.left));
      const groupRight = Math.max(...visibleOthers.map((v) => v.rect.right));
      const groupTop = Math.min(...visibleOthers.map((v) => v.rect.top));
      const groupBottom = Math.max(...visibleOthers.map((v) => v.rect.bottom));
      const centerY =
        visibleOthers.reduce((acc, v) => acc + v.rect.top + v.rect.height / 2, 0) / n;

      for (let k = 0; k <= n; k += 1) {
        let gapX = 0;
        let slotLeft = 0;
        let slotTop = visibleOthers[Math.min(k, n - 1)].rect.top;
        if (k === 0) {
          gapX = visibleOthers[0].rect.left - 3;
          slotLeft = visibleOthers[0].rect.left - selfW - 6;
          slotTop = visibleOthers[0].rect.top;
        } else if (k === n) {
          gapX = visibleOthers[n - 1].rect.right + 3;
          slotLeft = visibleOthers[n - 1].rect.right + 6;
          slotTop = visibleOthers[n - 1].rect.top;
        } else {
          const prevR = visibleOthers[k - 1].rect;
          const nextR = visibleOthers[k].rect;
          gapX = (prevR.right + nextR.left) / 2;
          slotLeft = nextR.left - selfW - 6;
          slotTop = (prevR.top + nextR.top) / 2;
        }
        slots.push({
          insertIdxInVisible: k,
          gapX,
          slotLeft,
          slotTop,
          centerY,
          anchorIds,
        });
      }
      return {
        slots,
        visibleOthers,
        groupLeft,
        groupRight,
        groupTop,
        groupBottom,
        snapLeft: snapZoneRect ? Math.min(groupLeft, snapZoneRect.left) : groupLeft,
        snapRight: snapZoneRect ? Math.max(groupRight, snapZoneRect.right) : groupRight,
        snapTop: snapZoneRect ? Math.min(groupTop, snapZoneRect.top) : null,
        snapBottom: snapZoneRect ? Math.max(groupBottom, snapZoneRect.bottom) : null,
        snapVertMargin: snapZoneVertMargin,
        snapHorizMargin: snapZoneHorizMargin,
        centerY,
      };
    }

    const pluginEls = [...widgetMap.values()];
    if (triggerBtn) pluginEls.push(triggerBtn);
    const nativeAnchor = findNativeAnchor(container, pluginEls);
    const anchorRect = getEffectiveElementRect(nativeAnchor);
    const containerRect = getEffectiveElementRect(container);
    const refRect = anchorRect || containerRect || snapZoneRect;
    if (!refRect || !(refRect.width > 0 || refRect.height > 0)) return null;

    const hasAnchor = Boolean(anchorRect);
    const refLeft = Number(refRect.left) || 0;
    const refTop = Number(refRect.top) || 0;
    const refHeight = Number(refRect.height) || 27;
    const gapX = hasAnchor ? refLeft - 3 : refLeft + 3;
    const slotLeft = hasAnchor ? refLeft - selfW - 6 : refLeft;
    const slotTop = refTop;
    const centerY = refTop + refHeight / 2;
    slots.push({
      insertIdxInVisible: 0,
      gapX,
      slotLeft,
      slotTop,
      centerY,
      anchorIds: [],
    });
    return {
      slots,
      visibleOthers: [],
      groupLeft: gapX,
      groupRight: gapX,
      groupTop: slotTop,
      groupBottom: slotTop + refHeight,
      snapLeft: snapZoneRect ? Math.min(gapX, snapZoneRect.left) : gapX,
      snapRight: snapZoneRect ? Math.max(gapX, snapZoneRect.right) : gapX,
      snapTop: snapZoneRect ? Math.min(slotTop, snapZoneRect.top) : null,
      snapBottom: snapZoneRect ? Math.max(slotTop + refHeight, snapZoneRect.bottom) : null,
      snapVertMargin: snapZoneVertMargin,
      snapHorizMargin: snapZoneHorizMargin,
      centerY,
    };
  }

  function applyOrderWithMovedId(currentOrder, movedId, visibleOtherIds, insertIdx) {
    const others = Array.isArray(visibleOtherIds) ? visibleOtherIds.filter((id) => id && id !== movedId) : [];
    const base = normalizeDockOrder([...(Array.isArray(currentOrder) ? currentOrder : []), movedId, ...others]);
    if (others.length === 0) {
      return base;
    }
    const hiddenIds = base.filter((id) => id !== movedId && !others.includes(id));
    const result = [...others];
    const clampedIdx = Math.max(0, Math.min(insertIdx, result.length));
    result.splice(clampedIdx, 0, movedId);

    for (const hid of hiddenIds) {
      const origIdx = base.indexOf(hid);
      let placed = false;
      for (let i = origIdx + 1; i < base.length; i += 1) {
        const afterId = base[i];
        if (others.includes(afterId)) {
          const pos = result.indexOf(afterId);
          if (pos !== -1) {
            result.splice(pos, 0, hid);
            placed = true;
            break;
          }
        }
      }
      if (!placed) {
        for (let i = origIdx - 1; i >= 0; i -= 1) {
          const beforeId = base[i];
          if (others.includes(beforeId)) {
            const pos = result.indexOf(beforeId);
            if (pos !== -1) {
              result.splice(pos + 1, 0, hid);
              placed = true;
              break;
            }
          }
        }
      }
      if (!placed) result.push(hid);
    }
    return normalizeDockOrder(result);
  }

  const previewStyleBackups = new Map();

  function applyReorderPreviewShifts(visibleOtherItems, dragW, insertIdx, startIdx) {
    if (!Array.isArray(visibleOtherItems) || !visibleOtherItems.length) return;
    const step = (Number(dragW) > 0 ? Number(dragW) : 54) + 6;
    for (let i = 0; i < visibleOtherItems.length; i += 1) {
      const el = visibleOtherItems[i]?.el;
      if (!el) continue;
      let shiftX = 0;
      if (startIdx < 0) {
        if (i < insertIdx) shiftX = -step;
      } else if (insertIdx < startIdx) {
        if (i >= insertIdx && i < startIdx) shiftX = step;
      } else if (insertIdx > startIdx) {
        if (i >= startIdx && i < insertIdx) shiftX = -step;
      }
      if (shiftX !== 0) {
        if (!previewStyleBackups.has(el)) {
          previewStyleBackups.set(el, {
            transform: el.style?.transform ?? '',
            transition: el.style?.transition ?? '',
          });
        }
        el.style.transition = SPRING_SHIFT_TRANSITION;
        el.style.transform = `translate3d(${shiftX.toFixed(1)}px, 0, 0)`;
      } else if (previewStyleBackups.has(el)) {
        const backup = previewStyleBackups.get(el);
        el.style.transition = SPRING_SHIFT_TRANSITION;
        el.style.transform = backup.transform;
      }
    }
  }

  function clearReorderPreviewShifts() {
    if (previewStyleBackups.size === 0) return;
    for (const [el, backup] of previewStyleBackups.entries()) {
      if (el?.style) {
        el.style.transform = backup.transform;
        el.style.transition = backup.transition;
      }
    }
    previewStyleBackups.clear();
  }

  function dispatchDockSyncEvent(order) {
    try {
      if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
      const detail = { order: [...order], source: 'agent-finder' };
      const evt =
        typeof CustomEvent === 'function'
          ? new CustomEvent(DOCK_SYNC_EVENT, { detail })
          : { type: DOCK_SYNC_EVENT, detail };
      window.dispatchEvent(evt);
    } catch {}
  }

  function applyDockedTriggerLayout() {
    if (!triggerBtn) return;
    triggerBtn.removeAttribute?.(FLOATING_ATTR);
    triggerBtn.style.position = 'relative';
    triggerBtn.style.left = '';
    triggerBtn.style.top = '';
    triggerBtn.style.right = '';
    triggerBtn.style.bottom = '';
    triggerBtn.style.margin = '';
    triggerBtn.style.zIndex = '';
    triggerBtn.style.transform = '';
    isTriggerCurrentlyDocked = true;
  }

  function applyFloatingTriggerLayout(posOverride = null) {
    if (!triggerBtn || !document.body) return;
    if (triggerBtn.parentElement !== document.body) {
      document.body.appendChild(triggerBtn);
    }
    triggerBtn.setAttribute?.(FLOATING_ATTR, '1');
    triggerBtn.style.position = 'fixed';
    triggerBtn.style.right = 'auto';
    triggerBtn.style.bottom = 'auto';
    triggerBtn.style.margin = '0';
    triggerBtn.style.zIndex = '2147483640';
    isTriggerCurrentlyDocked = false;

    const rect = triggerBtn.getBoundingClientRect?.();
    const w = rect && rect.width > 0 ? rect.width : 76;
    const h = rect && rect.height > 0 ? rect.height : 30;
    const vw = Number(window.innerWidth) || 1280;
    const vh = Number(window.innerHeight) || 800;
    const rawPos = posOverride || floatingPos || parseStoredFloatingPos(loadTriggerPref(POS_STORAGE_KEY));
    const baseLeft = rawPos ? rawPos.left : vw - w - 24;
    const baseTop = rawPos ? rawPos.top : vh - h - 24;
    const clamped = clampFloatingPosition(baseLeft, baseTop, w, h);
    floatingPos = { left: Math.round(clamped.left), top: Math.round(clamped.top) };
    triggerBtn.style.left = `${floatingPos.left}px`;
    triggerBtn.style.top = `${floatingPos.top}px`;
  }

  function syncDockOrder({ container = resolveDockContainer() } = {}) {
    if (triggerDragging) return;

    if (triggerBtn) {
      if (triggerDocked && container) {
        applyDockedTriggerLayout();
      } else if (!triggerDocked || (FALLBACK_FLOAT_WHEN_NO_FOOTER && !container)) {
        applyFloatingTriggerLayout();
      }
    }

    if (!container || typeof container.insertBefore !== 'function') return;

    const kids = getElementChildren(container);
    const widgetMap = new Map();
    const domIds = [];
    for (const child of kids) {
      const id = getWidgetDockId(child);
      if (!id || widgetMap.has(id)) continue;
      if (id === DOCK_ID_SELF && !triggerDocked) continue;
      widgetMap.set(id, child);
      domIds.push(id);
    }
    if (triggerDocked && triggerBtn) {
      widgetMap.set(DOCK_ID_SELF, triggerBtn);
      if (!domIds.includes(DOCK_ID_SELF)) domIds.push(DOCK_ID_SELF);
    }

    if (widgetMap.size === 0) return;

    const orderedIds = [];
    for (const id of dockOrder) {
      if (widgetMap.has(id)) orderedIds.push(id);
    }
    for (const id of domIds) {
      if (!orderedIds.includes(id)) orderedIds.push(id);
    }
    const orderedEls = orderedIds.map((id) => widgetMap.get(id)).filter(Boolean);
    const nativeAnchor = findNativeAnchor(container, orderedEls);

    const anchorIdx = nativeAnchor ? kids.indexOf(nativeAnchor) : kids.length;
    const sliceBeforeAnchor = kids.slice(0, anchorIdx).filter((el) => orderedEls.includes(el));
    const sameParent = orderedEls.every((el) => el.parentElement === container);
    const orderMatches =
      sameParent &&
      sliceBeforeAnchor.length === orderedEls.length &&
      orderedEls.every((el, idx) => sliceBeforeAnchor[idx] === el) &&
      (orderedEls.length === 0 || kids[anchorIdx - 1] === orderedEls[orderedEls.length - 1]);

    if (!orderMatches) {
      for (const el of orderedEls) {
        container.insertBefore(el, nativeAnchor || null);
      }
    }
  }

  function setDockOrder(next, persist = true, broadcast = true) {
    const normalized = normalizeDockOrder(next);
    const changed = normalized.join(',') !== dockOrder.join(',');
    dockOrder = normalized;
    if (persist) {
      saveTriggerPref(DOCK_ORDER_STORAGE_KEY, JSON.stringify(dockOrder));
    }
    syncDockOrder();
    if (broadcast && changed) {
      dispatchDockSyncEvent(dockOrder);
    }
  }

  function bindTriggerSelfDrag(btn) {
    if (!btn || typeof btn.addEventListener !== 'function') return () => {};

    let moved = false;
    let startedDocked = false;
    let dockReorderMode = false;
    let startedDockedSlotIdx = 0;
    let dockInsertIdx = 0;
    let snapCandidate = false;
    let snapSlotChoice = null;
    let suppressSnapUntilExit = false;
    let activePointerId = null;
    let cachedDockSlots = null;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;
    let originWidth = 54;
    let originHeight = 27;
    let dragLeft = 0;
    let dragTop = 0;
    let prevDocked = true;
    let prevDockedPref = null;
    let prevFloatingPos = null;
    let prevPosPref = null;
    let prevOrder = [...DEFAULT_DOCK_ORDER];
    let prevBtnStyle = { left: '', top: '', right: '', bottom: '' };

    function pickBestDockSlot(dragCenterX, slotsInfo) {
      if (!slotsInfo?.slots?.length) return null;
      let best = slotsInfo.slots[0];
      let bestDist = Infinity;
      for (const s of slotsInfo.slots) {
        const d = Math.abs(dragCenterX - s.gapX);
        if (d < bestDist) {
          bestDist = d;
          best = s;
        }
      }
      return best;
    }

    function computeSnapSlotForFloating(rawLeft, rawTop, width, height, slotsInfo) {
      if (!slotsInfo?.slots?.length) return null;
      const dragCenterX = rawLeft + width / 2;
      const dragCenterY = rawTop + height / 2;
      const vertPad = Number.isFinite(slotsInfo.snapVertMargin)
        ? slotsInfo.snapVertMargin
        : SNAP_VERT_THRESHOLD_PX;
      const baseHorizPad = Number.isFinite(slotsInfo.snapHorizMargin)
        ? slotsInfo.snapHorizMargin
        : SNAP_HORIZ_MARGIN_PX;
      const isNearVert = (refCenterY) =>
        Number.isFinite(slotsInfo.snapTop) && Number.isFinite(slotsInfo.snapBottom)
          ? dragCenterY >= slotsInfo.snapTop - vertPad && dragCenterY <= slotsInfo.snapBottom + vertPad
          : Math.abs(dragCenterY - refCenterY) <= vertPad;

      if (slotsInfo.visibleOthers.length > 0) {
        const nearVert = isNearVert(slotsInfo.centerY);
        const zoneLeft = Number.isFinite(slotsInfo.snapLeft) ? slotsInfo.snapLeft : slotsInfo.groupLeft;
        const zoneRight = Number.isFinite(slotsInfo.snapRight) ? slotsInfo.snapRight : slotsInfo.groupRight;
        const nearHoriz =
          dragCenterX >= zoneLeft - baseHorizPad &&
          dragCenterX <= zoneRight + baseHorizPad;
        if (!nearVert || !nearHoriz) return null;
        return pickBestDockSlot(dragCenterX, slotsInfo);
      }
      const s0 = slotsInfo.slots[0];
      const zoneLeft = Number.isFinite(slotsInfo.snapLeft) ? slotsInfo.snapLeft : s0.gapX;
      const zoneRight = Number.isFinite(slotsInfo.snapRight) ? slotsInfo.snapRight : s0.gapX;
      const horizPad = Math.max(baseHorizPad, width);
      if (
        isNearVert(s0.centerY) &&
        dragCenterX >= zoneLeft - horizPad &&
        dragCenterX <= zoneRight + horizPad
      ) {
        return s0;
      }
      return null;
    }

    function detachWindowListeners() {
      window.removeEventListener?.('pointermove', onPointerMove);
      window.removeEventListener?.('pointerup', onPointerUp);
      window.removeEventListener?.('pointercancel', onPointerCancel);
    }

    const onPointerDown = (e) => {
      if (!e || (e.button !== undefined && e.button !== 0) || e.ctrlKey) return;
      triggerDragging = true;
      moved = false;
      startedDocked = isTriggerCurrentlyDocked;
      dockReorderMode = false;
      snapCandidate = false;
      snapSlotChoice = null;
      suppressSnapUntilExit = startedDocked;
      activePointerId = e.pointerId ?? null;
      prevDocked = triggerDocked;
      prevDockedPref = loadTriggerPref(DOCKED_STORAGE_KEY);
      prevFloatingPos = floatingPos ? { left: floatingPos.left, top: floatingPos.top } : null;
      prevPosPref = loadTriggerPref(POS_STORAGE_KEY);
      prevOrder = [...dockOrder];
      prevBtnStyle = {
        left: btn.style.left || '',
        top: btn.style.top || '',
        right: btn.style.right || '',
        bottom: btn.style.bottom || '',
      };

      const rect = btn.getBoundingClientRect?.() || { left: 0, top: 0, width: 74, height: 27 };
      startX = Number(e.clientX) || 0;
      startY = Number(e.clientY) || 0;
      originLeft = Number(rect.left) || 0;
      originTop = Number(rect.top) || 0;
      originWidth = Number(rect.width) > 0 ? Number(rect.width) : 74;
      originHeight = Number(rect.height) > 0 ? Number(rect.height) : 27;
      dragLeft = originLeft;
      dragTop = originTop;

      const footer = findMainComposerFooter();
      const container = resolveDockContainer(footer);
      cachedDockSlots = container ? buildDockSlots(container, DOCK_ID_SELF, originWidth, footer) : null;
      if (startedDocked && cachedDockSlots) {
        const selfOrderIdx = dockOrder.indexOf(DOCK_ID_SELF);
        startedDockedSlotIdx = cachedDockSlots.visibleOthers.filter((v) => {
          const vIdx = dockOrder.indexOf(v.id);
          return vIdx !== -1 && selfOrderIdx !== -1 ? vIdx < selfOrderIdx : v.rect.left < originLeft;
        }).length;
        dockInsertIdx = startedDockedSlotIdx;
      }

      window.addEventListener?.('pointermove', onPointerMove);
      window.addEventListener?.('pointerup', onPointerUp);
      window.addEventListener?.('pointercancel', onPointerCancel);
    };

    const onPointerMove = (e) => {
      if (!triggerDragging) return;
      if (activePointerId !== null && e?.pointerId !== undefined && e.pointerId !== activePointerId) return;
      const dx = (Number(e?.clientX) || 0) - startX;
      const dy = (Number(e?.clientY) || 0) - startY;
      const dist = Math.hypot(dx, dy);

      if (!moved) {
        if (dist <= DRAG_DEADZONE_PX) return;
        moved = true;
        btn.__agSuppressClickUntil = Date.now() + 350;
        closeTriggerMenu();
        try {
          if (activePointerId !== null) btn.setPointerCapture?.(activePointerId);
        } catch {}
        btn.style.transition = 'none';
        btn.style.willChange = 'transform';
        if (!startedDocked) {
          btn.style.left = `${originLeft}px`;
          btn.style.top = `${originTop}px`;
          btn.style.right = 'auto';
          btn.style.bottom = 'auto';
        }
      }

      if (startedDocked && isTriggerCurrentlyDocked) {
        const dragCenterX = originLeft + originWidth / 2 + dx;
        const inVertRange = Math.abs(dy) <= DETACH_VERT_THRESHOLD_PX;
        const inHorizRange =
          cachedDockSlots && cachedDockSlots.visibleOthers.length > 0
            ? dragCenterX >= cachedDockSlots.groupLeft - SNAP_HORIZ_MARGIN_PX &&
              dragCenterX <= cachedDockSlots.groupRight + SNAP_HORIZ_MARGIN_PX
            : Math.abs(dx) <= SNAP_HORIZ_MARGIN_PX;

        if (inVertRange && inHorizRange) {
          dockReorderMode = true;
          btn.style.transition = 'none';
          btn.style.zIndex = '20';
          // 零阻尼 1:1 紧跟光标，无缩放、无橡皮筋阻尼
          btn.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
          const slot = pickBestDockSlot(dragCenterX, cachedDockSlots);
          if (slot && cachedDockSlots) {
            dockInsertIdx = slot.insertIdxInVisible;
            showDockIndicator(slot.gapX, slot.centerY);
            applyReorderPreviewShifts(
              cachedDockSlots.visibleOthers,
              originWidth,
              dockInsertIdx,
              startedDockedSlotIdx
            );
          }
          return;
        }

        // 超过纵向/横向脱扣阈值：立刻脱离底栏变为 position: fixed 全屏自由摆放
        dockReorderMode = false;
        clearReorderPreviewShifts();
        hideDockIndicator();
        triggerDocked = false;
        saveTriggerPref(DOCKED_STORAGE_KEY, '0');
        isTriggerCurrentlyDocked = false;
        if (document.body && btn.parentElement !== document.body) {
          document.body.appendChild(btn);
        }
        btn.setAttribute?.(FLOATING_ATTR, '1');
        btn.style.position = 'fixed';
        btn.style.margin = '0';
        btn.style.zIndex = '2147483640';
        btn.style.left = `${originLeft}px`;
        btn.style.top = `${originTop}px`;
        btn.style.right = 'auto';
        btn.style.bottom = 'auto';
        btn.style.transition = 'none';
        btn.style.willChange = 'transform';
        try {
          if (activePointerId !== null) btn.setPointerCapture?.(activePointerId);
        } catch {}
        const detached = clampFloatingPosition(originLeft + dx, originTop + dy, originWidth, originHeight);
        dragLeft = detached.left;
        dragTop = detached.top;
        btn.style.transform = `translate3d(${(dragLeft - originLeft).toFixed(1)}px, ${(dragTop - originTop).toFixed(1)}px, 0)`;
        const freshFooter = findMainComposerFooter();
        const freshContainer = resolveDockContainer(freshFooter);
        cachedDockSlots = freshContainer ? buildDockSlots(freshContainer, DOCK_ID_SELF, originWidth, freshFooter) : null;
        return;
      }

      // 悬浮态：全屏 1:1 零阻尼跟手；每次移动实时刷新底栏槽位防止布局变化导致坐标过期
      const clamped = clampFloatingPosition(originLeft + dx, originTop + dy, originWidth, originHeight);
      dragLeft = clamped.left;
      dragTop = clamped.top;
      const freshFooter = findMainComposerFooter();
      const freshContainer = resolveDockContainer(freshFooter);
      if (freshContainer) {
        cachedDockSlots = buildDockSlots(freshContainer, DOCK_ID_SELF, originWidth, freshFooter);
      }
      const snap = computeSnapSlotForFloating(dragLeft, dragTop, originWidth, originHeight, cachedDockSlots);
      if (suppressSnapUntilExit) {
        if (!snap) suppressSnapUntilExit = false;
        snapCandidate = false;
        snapSlotChoice = null;
        hideDockIndicator();
        clearReorderPreviewShifts();
      } else if (snap) {
        snapCandidate = true;
        snapSlotChoice = snap;
        showDockIndicator(snap.gapX, snap.centerY);
        applyReorderPreviewShifts(cachedDockSlots?.visibleOthers, originWidth, snap.insertIdxInVisible, -1);
      } else {
        snapCandidate = false;
        snapSlotChoice = null;
        hideDockIndicator();
        clearReorderPreviewShifts();
      }
      btn.style.transition = 'none';
      btn.style.transform = `translate3d(${(dragLeft - originLeft).toFixed(1)}px, ${(dragTop - originTop).toFixed(1)}px, 0)`;
    };

    const finishDrag = (e, cancelled = false) => {
      if (!triggerDragging) return;
      if (activePointerId !== null && e?.pointerId !== undefined && e.pointerId !== activePointerId) return;
      triggerDragging = false;
      const pid = activePointerId;
      activePointerId = null;
      suppressSnapUntilExit = false;
      detachWindowListeners();
      hideDockIndicator();
      btn.style.willChange = '';
      try {
        if (pid !== null && btn.hasPointerCapture?.(pid)) {
          btn.releasePointerCapture?.(pid);
        } else if (pid !== null) {
          btn.releasePointerCapture?.(pid);
        }
      } catch {}

      const slotsSnapshot = cachedDockSlots;
      cachedDockSlots = null;
      clearReorderPreviewShifts();

      const wasMoved = moved;
      if (wasMoved) {
        btn.__agSuppressClickUntil = Date.now() + 350;
      }
      moved = false;

      if (cancelled) {
        dockReorderMode = false;
        snapCandidate = false;
        snapSlotChoice = null;
        btn.style.transform = '';
        btn.style.transition = '';
        btn.style.zIndex = '';
        triggerDocked = prevDocked;
        floatingPos = prevFloatingPos ? { left: prevFloatingPos.left, top: prevFloatingPos.top } : null;
        dockOrder = [...prevOrder];
        restoreTriggerPref(DOCKED_STORAGE_KEY, prevDockedPref);
        restoreTriggerPref(POS_STORAGE_KEY, prevPosPref);
        if (prevDocked) {
          const rollbackContainer = resolveDockContainer();
          if (rollbackContainer) {
            syncDockOrder({ container: rollbackContainer });
          } else {
            applyDockedTriggerLayout();
          }
        } else if (prevFloatingPos) {
          applyFloatingTriggerLayout(prevFloatingPos);
        } else {
          btn.style.left = prevBtnStyle.left;
          btn.style.top = prevBtnStyle.top;
          btn.style.right = prevBtnStyle.right;
          btn.style.bottom = prevBtnStyle.bottom;
          isTriggerCurrentlyDocked = false;
        }
        return;
      }

      if (startedDocked && isTriggerCurrentlyDocked) {
        const wasReorder = dockReorderMode;
        dockReorderMode = false;
        btn.style.transform = '';
        btn.style.transition = '';
        btn.style.zIndex = '';
        if (wasReorder && slotsSnapshot && slotsSnapshot.visibleOthers.length > 0) {
          const visibleOtherIds = slotsSnapshot.visibleOthers.map((v) => v.id);
          const nextOrder = applyOrderWithMovedId(dockOrder, DOCK_ID_SELF, visibleOtherIds, dockInsertIdx);
          if (nextOrder.join(',') !== dockOrder.join(',')) {
            setDockOrder(nextOrder, true, true);
          }
        }
        return;
      }

      dockReorderMode = false;
      // 松手防叠放兜底：基于最新底栏位置复核一次磁吸感应区，只要按钮落在底栏附近（无论左/中/右），一律归位进工具槽
      let chosen = snapCandidate && snapSlotChoice ? snapSlotChoice : null;
      if (wasMoved && !chosen) {
        const dropFooter = findMainComposerFooter();
        const dropContainer = resolveDockContainer(dropFooter);
        const dropSlots = dropContainer
          ? buildDockSlots(dropContainer, DOCK_ID_SELF, originWidth, dropFooter)
          : slotsSnapshot;
        chosen = computeSnapSlotForFloating(dragLeft, dragTop, originWidth, originHeight, dropSlots);
      }
      if (wasMoved && chosen) {
        snapCandidate = false;
        snapSlotChoice = null;
        const visibleOtherIds = chosen.anchorIds || [];
        const nextOrder = applyOrderWithMovedId(dockOrder, DOCK_ID_SELF, visibleOtherIds, chosen.insertIdxInVisible);
        btn.style.transform = '';
        btn.style.transition = '';
        triggerDocked = true;
        saveTriggerPref(DOCKED_STORAGE_KEY, '1');
        const orderChanged = nextOrder.join(',') !== dockOrder.join(',');
        dockOrder = nextOrder;
        if (orderChanged) {
          saveTriggerPref(DOCK_ORDER_STORAGE_KEY, JSON.stringify(dockOrder));
        }
        syncDockOrder();
        if (orderChanged) {
          dispatchDockSyncEvent(dockOrder);
        }
        try {
          onTriggerChange?.(btn);
        } catch {}
        return;
      }

      snapCandidate = false;
      snapSlotChoice = null;
      if (wasMoved) {
        const finalLeft = Math.round(dragLeft);
        const finalTop = Math.round(dragTop);
        btn.style.transition = 'none';
        btn.style.left = `${finalLeft}px`;
        btn.style.top = `${finalTop}px`;
        btn.style.right = 'auto';
        btn.style.bottom = 'auto';
        btn.style.transform = '';
        btn.style.transition = '';
        floatingPos = { left: finalLeft, top: finalTop };
        saveTriggerPref(POS_STORAGE_KEY, JSON.stringify(floatingPos));
      } else {
        btn.style.transform = '';
        btn.style.transition = '';
      }
    };

    const onPointerUp = (e) => finishDrag(e, false);
    const onPointerCancel = (e) => finishDrag(e, true);

    btn.addEventListener('pointerdown', onPointerDown);
    return () => {
      triggerDragging = false;
      detachWindowListeners();
      clearReorderPreviewShifts();
      cachedDockSlots = null;
      hideDockIndicator();
      btn.removeEventListener?.('pointerdown', onPointerDown);
    };
  }

  function mountFooterTrigger() {
    if (!mounted || typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return false;
    }
    if (triggerDragging && triggerBtn && triggerBtn.isConnected !== false) {
      return true;
    }
    const footer = findMainComposerFooter();
    const container = resolveDockContainer(footer);
    if (triggerDocked && !container && !FALLBACK_FLOAT_WHEN_NO_FOOTER) {
      const hadTrigger = Boolean(triggerBtn);
      if (triggerDragCleanup) {
        try {
          triggerDragCleanup();
        } catch {}
        triggerDragCleanup = null;
      }
      if (triggerBtn) {
        try {
          triggerBtn.remove?.();
        } catch {}
        triggerBtn = null;
        triggerLabelEl = null;
      }
      triggerFooter = null;
      isTriggerCurrentlyDocked = false;
      railRoot?.classList?.toggle?.('needs-fallback-search', true);
      if (hadTrigger) {
        try {
          onTriggerChange?.(null);
        } catch {}
      }
      return false;
    }
    if (triggerBtn && triggerBtn.isConnected !== false) {
      const prevFooter = triggerFooter;
      triggerFooter = footer || null;
      triggerBtn.style.display = enabled ? 'inline-flex' : 'none';
      syncDockOrder({ container });
      railRoot?.classList?.toggle?.('needs-fallback-search', false);
      if (prevFooter !== triggerFooter && container) {
        try {
          onTriggerChange?.(triggerBtn);
        } catch {}
      }
      return true;
    }

    try {
      const stale = document.querySelectorAll?.(`[${TRIGGER_ATTR}="1"]`) || [];
      for (const el of stale) el.remove?.();
    } catch {}

    triggerFooter = footer || null;
    triggerBtn = document.createElement('button');
    triggerBtn.type = 'button';
    triggerBtn.setAttribute(TRIGGER_ATTR, '1');
    triggerBtn.setAttribute(DOCK_ID_ATTR, DOCK_ID_SELF);
    triggerBtn.setAttribute(SELF_DRAG_ATTR, '1');
    triggerBtn.setAttribute(FINDER_UI_ATTR, '1');
    triggerBtn.setAttribute('data-ag-zh-ui', '1');
    triggerBtn.setAttribute('translate', 'no');
    applyExtraRootAttrs(triggerBtn);
    triggerBtn.setAttribute('aria-label', getTextLabels().searchTip);
    triggerBtn.setAttribute('title', getTextLabels().searchTip);
    triggerBtn.style.display = enabled ? 'inline-flex' : 'none';
    triggerBtn.innerHTML =
      '<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.2" y2="16.2"></line></svg>';
    const triggerSepEl = document.createElement('span');
    triggerSepEl.className = 'ag-nav-trigger-sep';
    triggerSepEl.setAttribute('aria-hidden', 'true');
    triggerBtn.appendChild(triggerSepEl);
    triggerLabelEl = document.createElement('span');
    triggerLabelEl.className = 'ag-nav-trigger-label';
    triggerLabelEl.textContent = getTextLabels().triggerLabel;
    triggerBtn.appendChild(triggerLabelEl);
    triggerBtn.addEventListener('click', (e) => {
      if (e?.ctrlKey) return;
      if (triggerBtn && triggerBtn.__agSuppressClickUntil && Date.now() < triggerBtn.__agSuppressClickUntil) return;
      e.stopPropagation?.();
      if (triggerMenuOpen) {
        closeTriggerMenu();
        return;
      }
      if (modalOpen) {
        closeSearch();
      } else {
        openSearch('current');
      }
    });
    triggerContextMenuHandler = (e) => {
      e.preventDefault?.();
      e.stopPropagation?.();
      if (triggerBtn) triggerBtn.__agSuppressClickUntil = Date.now() + 350;
      toggleTriggerMenu();
    };
    triggerBtn.addEventListener('contextmenu', triggerContextMenuHandler);
    triggerDragCleanup = bindTriggerSelfDrag(triggerBtn);

    syncDockOrder({ container });

    railRoot?.classList?.toggle?.('needs-fallback-search', false);
    try {
      onTriggerChange?.(triggerBtn);
    } catch {}
    return true;
  }

  function mountDom() {
    if (!document.body || typeof document.createElement !== 'function') return;
    if (railHost && railHost.isConnected && modalHost && modalHost.isConnected) {
      mountFooterTrigger();
      return;
    }

    ensureFlashStyle();

    // 1. 时间轴 Host (Shadow DOM) —— 无底座裸刻度，边缘悬停隐现
    railHost = document.createElement('div');
    railHost.setAttribute(RAIL_ATTR, '1');
    railHost.setAttribute(FINDER_UI_ATTR, '1');
    railHost.setAttribute('data-ag-zh-ui', '1');
    railHost.setAttribute('translate', 'no');
    applyExtraRootAttrs(railHost);
    railHost.style.position = 'fixed';
    railHost.style.top = '0';
    railHost.style.right = '0';
    railHost.style.width = '0';
    railHost.style.height = '0';
    railHost.style.zIndex = '2147483635';
    railHost.style.pointerEvents = 'none';

    railShadow = typeof railHost.attachShadow === 'function' ? railHost.attachShadow({ mode: 'open' }) : railHost;
    const railStyle = document.createElement('style');
    railStyle.textContent = getRailCss();
    railShadow.appendChild(railStyle);

    railRoot = document.createElement('div');
    railRoot.className = 'nav-rail';
    railRoot.addEventListener('mouseenter', (e) => {
      isPointerOverRail = true;
      cancelRailHide();
      if (enabled && !isAnnotatorPanelOpen?.()) setRailRevealed(true);
      if (enabled && !isAnnotatorPanelOpen?.() && Number.isFinite(e?.clientY)) {
        lastRailPointerY = e.clientY;
        updateRailDockWave(e.clientY);
      }
    });
    railRootMouseMoveHandler = (e) => {
      if (
        railBottomBtn &&
        e?.target &&
        (e.target === railBottomBtn ||
          railBottomBtn.contains?.(e.target) ||
          e.target.closest?.('[data-nav-scroll-bottom="1"]') === railBottomBtn)
      ) {
        isPointerOverRail = true;
        cancelRailHide();
        return;
      }
      const clientY = Number(e?.clientY);
      if (!Number.isFinite(clientY)) return;
      isPointerOverRail = true;
      cancelRailHide();
      if (bgBulgeTarget === 1 && lastRailPointerY !== null && Math.abs(clientY - lastRailPointerY) < 1.5) {
        return;
      }
      lastRailPointerY = clientY;
      updateRailDockWave(clientY);
    };
    railRoot.addEventListener('mousemove', railRootMouseMoveHandler);
    railRoot.addEventListener('mouseleave', () => {
      isPointerOverRail = false;
      lastRailPointerY = null;
      hidePreview();
      resetRailDockWave();
      scheduleRailHide();
    });

    const svgNs = 'http://www.w3.org/2000/svg';
    const makeSvgEl = (tag) =>
      typeof document.createElementNS === 'function'
        ? document.createElementNS(svgNs, tag)
        : document.createElement(tag);
    railBgSvg = makeSvgEl('svg');
    railBgSvg.setAttribute?.('class', 'nav-rail-bg');
    railBgSvg.classList?.add?.('nav-rail-bg');
    railBgSvg.setAttribute?.('aria-hidden', 'true');
    railBgPath = makeSvgEl('path');
    railBgPath.setAttribute?.('class', 'nav-rail-bg-path');
    railBgPath.classList?.add?.('nav-rail-bg-path');
    railBgSvg.appendChild(railBgPath);

    // 兜底放大镜：仅在找不到 .agy-composer-footer 时随边缘热区显现
    railSearchBtn = document.createElement('button');
    railSearchBtn.type = 'button';
    railSearchBtn.className = 'nav-search-btn';
    railSearchBtn.setAttribute('aria-label', getTextLabels().searchTip);
    railSearchBtn.setAttribute('title', getTextLabels().searchTip);
    railSearchBtn.innerHTML =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.2" y2="16.2"></line></svg>';
    railSearchBtn.addEventListener('click', (e) => {
      e.stopPropagation?.();
      openSearch('current');
    });

    railTicksEl = document.createElement('div');
    railTicksEl.className = 'nav-ticks';
    railTicksScrollHandler = () => {
      if (isPointerOverRail && lastRailPointerY !== null) {
        updateRailDockWave(lastRailPointerY);
      }
    };
    railTicksEl.addEventListener('scroll', railTicksScrollHandler);

    railDividerEl = document.createElement('div');
    railDividerEl.className = 'nav-rail-divider';
    railDividerEl.setAttribute('aria-hidden', 'true');

    railBottomBtn = document.createElement('button');
    railBottomBtn.type = 'button';
    railBottomBtn.className = 'nav-bottom-btn';
    railBottomBtn.setAttribute('data-nav-scroll-bottom', '1');
    railBottomBtn.setAttribute('aria-label', getTextLabels().scrollBottomTip);
    railBottomBtn.setAttribute('title', getTextLabels().scrollBottomTip);
    railBottomBtn.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="4" x2="12" y2="16"></line><polyline points="7 11 12 16 17 11"></polyline><line x1="5" y1="20" x2="19" y2="20"></line></svg>';
    railBottomBtn.addEventListener('mouseenter', () => {
      isPointerOverRail = true;
      cancelRailHide();
      hidePreview();
    });
    railBottomBtn.addEventListener('click', (e) => {
      e.stopPropagation?.();
      scrollToConversationBottom();
    });

    previewEl = document.createElement('div');
    previewEl.className = 'nav-preview';
    previewEl.addEventListener('mouseenter', () => {
      isPointerOverRail = true;
      cancelRailHide();
    });
    previewEl.addEventListener('mouseleave', () => {
      isPointerOverRail = false;
      scheduleRailHide();
    });

    toastEl = document.createElement('div');
    toastEl.className = 'nav-toast';

    railRoot.appendChild(railBgSvg);
    railRoot.appendChild(railSearchBtn);
    railRoot.appendChild(railTicksEl);
    railRoot.appendChild(railDividerEl);
    railRoot.appendChild(railBottomBtn);
    railShadow.appendChild(railRoot);
    railShadow.appendChild(previewEl);
    railShadow.appendChild(toastEl);
    document.body.appendChild(railHost);

    // 2. 搜索浮层 Host (Shadow DOM)
    modalHost = document.createElement('div');
    modalHost.setAttribute(MODAL_ATTR, '1');
    modalHost.setAttribute(FINDER_UI_ATTR, '1');
    modalHost.setAttribute('data-ag-zh-ui', '1');
    modalHost.setAttribute('translate', 'no');
    applyExtraRootAttrs(modalHost);
    modalHost.style.position = 'fixed';
    modalHost.style.top = '0';
    modalHost.style.left = '0';
    modalHost.style.width = '0';
    modalHost.style.height = '0';
    modalHost.style.zIndex = '2147483644';

    modalShadow = typeof modalHost.attachShadow === 'function' ? modalHost.attachShadow({ mode: 'open' }) : modalHost;
    const modalStyle = document.createElement('style');
    modalStyle.textContent = getModalCss();
    modalShadow.appendChild(modalStyle);

    modalRoot = document.createElement('div');
    modalRoot.className = 'nav-modal-wrap';

    modalBackdrop = document.createElement('div');
    modalBackdrop.className = 'nav-backdrop';
    modalBackdrop.addEventListener('click', () => closeSearch());

    const panel = document.createElement('div');
    panel.className = 'nav-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.addEventListener('click', (e) => e.stopPropagation?.());

    const head = document.createElement('div');
    head.className = 'nav-search-head';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'nav-search-icon';
    iconWrap.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.2" y2="16.2"></line></svg>';

    modalInput = document.createElement('input');
    modalInput.type = 'text';
    modalInput.className = 'nav-search-input';
    modalInput.setAttribute('autocomplete', 'off');
    modalInput.addEventListener('input', () => {
      searchQuery = String(modalInput.value || '');
      selectedIdx = 0;
      renderedLimit = PAGE_SIZE;
      annotatingItemId = null;
      renderModalResults();
    });
    modalInput.addEventListener('keydown', onModalInputKeyDown);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'nav-close-btn';
    closeBtn.textContent = 'ESC';
    closeBtn.addEventListener('click', () => closeSearch());

    head.appendChild(iconWrap);
    head.appendChild(modalInput);
    head.appendChild(closeBtn);

    const tabsBar = document.createElement('div');
    tabsBar.className = 'nav-tabs-bar';

    const tabsGroup = document.createElement('div');
    tabsGroup.className = 'nav-tabs-group';

    tabCurrentBtn = document.createElement('button');
    tabCurrentBtn.type = 'button';
    tabCurrentBtn.className = 'nav-tab-btn is-active';
    tabCurrentBtn.addEventListener('click', () => switchTab('current'));

    tabHistoryBtn = document.createElement('button');
    tabHistoryBtn.type = 'button';
    tabHistoryBtn.className = 'nav-tab-btn';
    tabHistoryBtn.addEventListener('click', () => switchTab('history'));

    tabsGroup.appendChild(tabCurrentBtn);
    tabsGroup.appendChild(tabHistoryBtn);

    const metaWrap = document.createElement('div');
    metaWrap.className = 'nav-meta-wrap';

    historyMetaEl = document.createElement('span');
    historyMetaEl.className = 'nav-history-meta';

    compactBadgeEl = document.createElement('span');
    compactBadgeEl.className = 'nav-compact-badge';

    metaWrap.appendChild(historyMetaEl);
    metaWrap.appendChild(compactBadgeEl);

    tabsBar.appendChild(tabsGroup);
    tabsBar.appendChild(metaWrap);

    filterWrap = document.createElement('div');
    filterWrap.className = 'nav-filters-bar';

    resultsEl = document.createElement('div');
    resultsEl.className = 'nav-results';
    resultsScrollHandler = () => {
      lastModalScrollAt = Date.now();
    };
    resultsEl.addEventListener('scroll', resultsScrollHandler);

    const foot = document.createElement('div');
    foot.className = 'nav-foot';
    const footHint = document.createElement('span');
    footHint.className = 'nav-foot-hint';

    const footActions = document.createElement('div');
    footActions.className = 'nav-foot-actions';

    themeBtn = document.createElement('button');
    themeBtn.type = 'button';
    themeBtn.className = 'nav-setting-btn nav-theme-btn';
    themeBtn.setAttribute('data-nav-theme-btn', '1');
    themeBtn.addEventListener('click', (e) => {
      e.stopPropagation?.();
      cycleUiTheme();
    });

    langBtn = document.createElement('button');
    langBtn.type = 'button';
    langBtn.className = 'nav-setting-btn nav-lang-btn';
    langBtn.setAttribute('data-nav-lang-btn', '1');
    langBtn.addEventListener('click', (e) => {
      e.stopPropagation?.();
      cycleLangMode();
    });

    shortcutBtn = document.createElement('button');
    shortcutBtn.type = 'button';
    shortcutBtn.className = 'nav-shortcut-btn';
    shortcutBtn.addEventListener('click', (e) => {
      e.stopPropagation?.();
      recordingShortcut = !recordingShortcut;
      updateShortcutButtonText();
    });

    footActions.appendChild(themeBtn);
    footActions.appendChild(langBtn);
    footActions.appendChild(shortcutBtn);
    foot.appendChild(footHint);
    foot.appendChild(footActions);

    modalToastEl = document.createElement('div');
    modalToastEl.className = 'nav-modal-toast';

    panel.appendChild(head);
    panel.appendChild(tabsBar);
    panel.appendChild(filterWrap);
    panel.appendChild(resultsEl);
    panel.appendChild(foot);
    panel.appendChild(modalToastEl);

    modalRoot.appendChild(modalBackdrop);
    modalRoot.appendChild(panel);
    modalShadow.appendChild(modalRoot);
    document.body.appendChild(modalHost);

    syncTheme();
    updateLocalizedStaticTexts();
    renderFilters();
    mountFooterTrigger();
  }

  function getThemeShortLabel(themeId, curLang) {
    if (curLang === 'en') {
      const enMap = { apollo: 'Apollo', mint: 'Mint', sky: 'Sky', glass: 'System' };
      return enMap[themeId] || enMap.apollo;
    }
    const zhMap = { apollo: '阿波罗', mint: '薄荷', sky: '晴空', glass: '系统' };
    return zhMap[themeId] || zhMap.apollo;
  }

  function getThemeDotBg(themeId, dark) {
    if (themeId === 'apollo') return dark ? '#6CE8A4' : '#2D6E96';
    if (themeId === 'mint') return dark ? '#7EC5A9' : '#4F8C7C';
    if (themeId === 'sky') return dark ? '#F06449' : '#DD4F22';
    return dark ? '#64D2FF' : '#0A7AFF';
  }

  function updateSettingsControlsText() {
    const t = getTextLabels();
    const themeLabel = getThemeDisplayLabel(uiTheme, lang);
    const langLabel = getLangModeDisplayLabel(langMode, lang);
    if (themeBtn) {
      themeBtn.textContent = t.themePill(themeLabel);
    }
    if (langBtn) {
      langBtn.textContent = t.langPill(langLabel);
    }
    if (triggerMenuThemeVal) {
      triggerMenuThemeVal.textContent = themeLabel;
    }
    if (triggerMenuLangVal) {
      triggerMenuLangVal.textContent = langLabel;
    }
    if (triggerMenuRoot) {
      const themeLblEl = triggerMenuRoot.querySelector?.('[data-menu-lbl="theme"]');
      const langLblEl = triggerMenuRoot.querySelector?.('[data-menu-lbl="lang"]');
      const railLblEl = triggerMenuRoot.querySelector?.('[data-menu-lbl="rail"]');
      const scLblEl = triggerMenuRoot.querySelector?.('[data-menu-lbl="shortcut"]');
      const scValEl = triggerMenuRoot.querySelector?.('[data-menu-val="shortcut"]');
      if (themeLblEl) themeLblEl.textContent = t.menuTheme;
      if (langLblEl) langLblEl.textContent = t.menuLang;
      if (railLblEl) railLblEl.textContent = t.menuRail;
      if (scLblEl) scLblEl.textContent = t.menuShortcut;
      if (scValEl) scValEl.textContent = formatShortcutLabelSafe(currentShortcut);
      const isDarkNow = triggerMenuRoot.classList?.contains?.('is-dark') === true;
      const swatchBtns = triggerMenuRoot.querySelectorAll?.('[data-theme-swatch]') || [];
      for (const sBtn of swatchBtns) {
        const tid = sBtn.getAttribute?.('data-theme-swatch');
        const active = tid === uiTheme;
        sBtn.classList?.toggle?.('is-active', active);
        sBtn.setAttribute?.('aria-pressed', active ? 'true' : 'false');
        sBtn.setAttribute?.('title', getThemeDisplayLabel(tid, lang));
        const dotEl = sBtn.querySelector?.('.af-theme-dot');
        if (dotEl) dotEl.style.background = getThemeDotBg(tid, isDarkNow);
        const lblEl = sBtn.querySelector?.('.af-theme-name');
        if (lblEl) lblEl.textContent = getThemeShortLabel(tid, lang);
      }
    }
    if (triggerMenuRailTrack && triggerMenuRailKnob) {
      triggerMenuRailTrack.classList?.toggle?.('is-on', railVisible);
      triggerMenuRailKnob.style.transform = railVisible ? 'translateX(12px)' : 'translateX(0px)';
    }
  }

  function updateShortcutButtonText() {
    const t = getTextLabels();
    if (shortcutBtn) {
      shortcutBtn.classList?.toggle?.('is-recording', recordingShortcut);
      shortcutBtn.textContent = recordingShortcut
        ? t.shortcutRecording
        : t.shortcutBadge(formatShortcutLabelSafe(currentShortcut));
    }
    if (railSearchBtn) {
      railSearchBtn.setAttribute('aria-label', t.searchTip);
      railSearchBtn.setAttribute('title', t.searchTip);
    }
    if (triggerBtn) {
      triggerBtn.setAttribute('aria-label', t.searchTip);
      triggerBtn.setAttribute('title', t.searchTip);
      const labelEl = triggerLabelEl || triggerBtn.querySelector?.('.ag-nav-trigger-label');
      if (labelEl) labelEl.textContent = t.triggerLabel;
    }
    updateSettingsControlsText();
  }

  function updateLocalizedStaticTexts() {
    const t = getTextLabels();
    updateShortcutButtonText();
    if (railBottomBtn) {
      railBottomBtn.setAttribute('aria-label', t.scrollBottomTip);
      railBottomBtn.setAttribute('title', t.scrollBottomTip);
    }
    if (modalInput) {
      modalInput.setAttribute('placeholder', t.searchPlaceholder);
    }
    if (tabCurrentBtn) {
      tabCurrentBtn.textContent = t.tabCurrent;
    }
    if (tabHistoryBtn) {
      tabHistoryBtn.textContent = t.tabHistory;
    }
    const hint = modalRoot?.querySelector?.('.nav-foot-hint');
    if (hint) {
      hint.textContent = t.hintNav;
    }
    updateHistoryMeta();
  }

  function updateHistoryMeta() {
    if (!historyMetaEl) return;
    const t = getTextLabels();
    const hasQuery = Boolean(String(searchQuery || '').trim());
    const totalMatches = hasQuery
      ? visibleResults.reduce((acc, it) => acc + (Number(it?.matchCount) || 0), 0)
      : 0;

    if (activeTab === 'current') {
      const hasCompact =
        currentHistoryState.compactedCount > 0 || currentMessages.some((m) => m.beforeCompact);
      if (compactBadgeEl) {
        compactBadgeEl.textContent = t.compactBadge;
        compactBadgeEl.classList?.toggle?.('is-visible', hasCompact);
      }
      if (hasQuery) {
        historyMetaEl.textContent =
          lang === 'en'
            ? `${visibleResults.length} results · ${totalMatches} matches`
            : `共 ${visibleResults.length} 条 · ${totalMatches} 处匹配`;
      } else {
        historyMetaEl.textContent =
          lang === 'en' ? `${currentMessages.length} msgs` : `共 ${currentMessages.length} 条`;
      }
      return;
    }

    if (compactBadgeEl) {
      compactBadgeEl.classList?.remove?.('is-visible');
    }
    const count = historyState.items.length || historyState.totalCount || 0;
    const label = historyState.projectLabel || '';
    if (hasQuery && count > 0) {
      const prefix = label ? `${label} · ` : '';
      historyMetaEl.textContent =
        lang === 'en'
          ? `${prefix}${visibleResults.length} results · ${totalMatches} matches`
          : `${prefix}共 ${visibleResults.length} 条 · ${totalMatches} 处匹配`;
    } else if (label) {
      historyMetaEl.textContent = lang === 'en' ? `${label} · ${count} items` : `${label} · ${count} 条`;
    } else if (count > 0) {
      historyMetaEl.textContent = lang === 'en' ? `${count} items` : `${count} 条历史`;
    } else {
      historyMetaEl.textContent = t.historyWaiting;
    }
  }

  function syncTheme() {
    try {
      isDark = typeof detectDarkTheme === 'function' ? Boolean(detectDarkTheme()) : false;
    } catch {
      isDark = false;
    }
    const railTheme = getRailTheme();
    const modalTheme = getModalTheme();
    railRoot?.classList?.toggle?.('is-dark', isDark);
    previewEl?.classList?.toggle?.('is-dark', isDark);
    modalRoot?.classList?.toggle?.('is-dark', isDark);
    triggerMenuRoot?.classList?.toggle?.('is-dark', isDark);
    railRoot?.setAttribute?.('data-theme', railTheme);
    previewEl?.setAttribute?.('data-theme', railTheme);
    modalRoot?.setAttribute?.('data-theme', modalTheme);
    triggerMenuRoot?.setAttribute?.('data-theme', modalTheme);
    renderRailBg(bgBulgeCur, bgCyCur);
    updateSettingsControlsText();
    try {
      document.documentElement?.setAttribute?.(DARK_ROOT_ATTR, isDark ? '1' : '0');
      document.documentElement?.setAttribute?.(THEME_ROOT_ATTR, modalTheme);
    } catch {}
  }

  function setUiTheme(nextTheme, notify = false) {
    uiTheme = normalizeNavTheme(nextTheme);
    if (notify) {
      try {
        onSetUiTheme?.(uiTheme);
      } catch {}
    }
    syncTheme();
  }

  function cycleUiTheme() {
    const idx = UI_THEME_ORDER.indexOf(uiTheme);
    const next = UI_THEME_ORDER[(idx + 1) % UI_THEME_ORDER.length];
    setUiTheme(next, true);
  }

  function setLangMode(nextMode, notify = false) {
    const normalized = normalizeLangMode(nextMode);
    langMode = normalized;
    if (notify) {
      try {
        onSetLangMode?.(normalized);
      } catch {}
    }
    if (normalized === 'zh' || normalized === 'en') {
      setLang(normalized);
    } else if (typeof getLang === 'function') {
      try {
        setLang(getLang() === 'en' ? 'en' : 'zh');
      } catch {}
    }
    updateSettingsControlsText();
  }

  function cycleLangMode() {
    const order = ['auto', 'zh', 'en'];
    const idx = order.indexOf(langMode);
    setLangMode(order[(idx + 1) % order.length], true);
  }

  function setRailVisible(nextVisible, notify = false) {
    railVisible = Boolean(nextVisible);
    if (notify) {
      try {
        onSetRailVisible?.(railVisible);
      } catch {}
    }
    if (!railVisible) {
      hidePreview();
      cancelRailHide();
      isPointerInEdge = false;
      isPointerOverRail = false;
      setRailRevealed(false);
    }
    updateSettingsControlsText();
    syncLayout();
  }

  function getTriggerMenuCss() {
    return `
      .af-menu {
        position: fixed;
        min-width: 236px;
        padding: 6px;
        border-radius: 12px;
        border: 1px solid rgba(120, 128, 140, 0.28);
        background: rgba(248, 250, 252, 0.94);
        backdrop-filter: blur(18px) saturate(160%);
        -webkit-backdrop-filter: blur(18px) saturate(160%);
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.18);
        color: #1e293b;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
        font-size: 12px;
        display: none;
        flex-direction: column;
        gap: 2px;
        user-select: none;
      }
      .af-menu.is-open { display: flex; }
      .af-menu.is-dark {
        background: rgba(20, 28, 36, 0.94);
        border-color: rgba(203, 213, 225, 0.22);
        color: #f1f5f9;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.48);
      }
      .af-menu[data-theme="apollo"] { background: #EBE6D8; border-color: #3C3A34; color: #232D30; box-shadow: 0 4px 0 #3C3A34; }
      .af-menu.is-dark[data-theme="apollo"] { background: #192124; border-color: rgba(108, 232, 164, 0.44); color: #F6F2E4; }
      .af-menu[data-theme="mint"] { background: #FAF6E6; border-color: #234A42; color: #1D3B35; box-shadow: 0 4px 0 rgba(35, 74, 66, 0.34); }
      .af-menu.is-dark[data-theme="mint"] { background: #132622; border-color: #7EC5A9; color: #F6F2DF; }
      .af-menu[data-theme="sky"] { background: #FAF5E8; border-color: #B8733B; color: #1C3A4E; box-shadow: 0 4px 0 rgba(184, 115, 59, 0.36); }
      .af-menu.is-dark[data-theme="sky"] { background: #13242E; border-color: #C98449; color: #FAF5E8; }
      .af-menu-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        width: 100%;
        padding: 7px 10px;
        border: none;
        border-radius: 8px;
        background: transparent;
        color: inherit;
        font: inherit;
        font-weight: 500;
        cursor: pointer;
        text-align: left;
      }
      .af-menu-row:hover { background: rgba(15, 23, 42, 0.06); }
      .af-menu.is-dark .af-menu-row:hover { background: rgba(255, 255, 255, 0.08); }
      .af-menu-val {
        font-size: 11px;
        opacity: 0.78;
        font-weight: 600;
      }
      .af-theme-swatches {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 4px;
        padding: 2px 6px 6px;
        box-sizing: border-box;
      }
      .af-theme-swatch {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 3px;
        padding: 5px 2px;
        border-radius: 8px;
        border: 1px solid rgba(15, 23, 42, 0.14);
        background: transparent;
        color: inherit;
        font: inherit;
        font-size: 10px;
        font-weight: 500;
        line-height: 1.1;
        cursor: pointer;
        user-select: none;
        transition: border-color 0.14s ease, background 0.14s ease;
      }
      .af-menu.is-dark .af-theme-swatch { border-color: rgba(255, 255, 255, 0.14); }
      .af-theme-swatch:hover { background: rgba(15, 23, 42, 0.06); }
      .af-menu.is-dark .af-theme-swatch:hover { background: rgba(255, 255, 255, 0.08); }
      .af-theme-swatch.is-active {
        border-color: #0A7AFF;
        background: rgba(15, 23, 42, 0.08);
      }
      .af-menu.is-dark .af-theme-swatch.is-active {
        border-color: #64D2FF;
        background: rgba(255, 255, 255, 0.12);
      }
      .af-menu[data-theme="apollo"] .af-theme-swatch.is-active { border-color: #2D6E96; }
      .af-menu.is-dark[data-theme="apollo"] .af-theme-swatch.is-active { border-color: #6CE8A4; }
      .af-menu[data-theme="mint"] .af-theme-swatch.is-active { border-color: #4F8C7C; }
      .af-menu.is-dark[data-theme="mint"] .af-theme-swatch.is-active { border-color: #7EC5A9; }
      .af-menu[data-theme="sky"] .af-theme-swatch.is-active { border-color: #DD4F22; }
      .af-menu.is-dark[data-theme="sky"] .af-theme-swatch.is-active { border-color: #F06449; }
      .af-theme-dot {
        width: 10px;
        height: 10px;
        border-radius: 50%;
        box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.14);
        flex-shrink: 0;
      }
      .af-menu-switch {
        width: 28px;
        height: 16px;
        border-radius: 9999px;
        background: rgba(148, 163, 184, 0.55);
        position: relative;
        flex-shrink: 0;
        transition: background 0.16s ease;
      }
      .af-menu-switch.is-on { background: #0A7AFF; }
      .af-menu-knob {
        position: absolute;
        top: 2px;
        left: 2px;
        width: 12px;
        height: 12px;
        border-radius: 50%;
        background: #fff;
        box-shadow: 0 1px 2px rgba(0,0,0,0.22);
        transition: transform 0.16s ease;
      }
    `;
  }

  function ensureTriggerMenu() {
    if (triggerMenuHost && triggerMenuHost.isConnected !== false) return;
    if (!document.body || typeof document.createElement !== 'function') return;
    triggerMenuHost = document.createElement('div');
    triggerMenuHost.setAttribute('data-ag-nav-menu', '1');
    triggerMenuHost.setAttribute(FINDER_UI_ATTR, '1');
    triggerMenuHost.setAttribute('data-ag-zh-ui', '1');
    triggerMenuHost.setAttribute('translate', 'no');
    applyExtraRootAttrs(triggerMenuHost);
    triggerMenuHost.style.position = 'fixed';
    triggerMenuHost.style.top = '0';
    triggerMenuHost.style.left = '0';
    triggerMenuHost.style.width = '0';
    triggerMenuHost.style.height = '0';
    triggerMenuHost.style.zIndex = '2147483645';

    triggerMenuShadow =
      typeof triggerMenuHost.attachShadow === 'function'
        ? triggerMenuHost.attachShadow({ mode: 'open' })
        : triggerMenuHost;
    const style = document.createElement('style');
    style.textContent = getTriggerMenuCss();
    triggerMenuShadow.appendChild(style);

    triggerMenuRoot = document.createElement('div');
    triggerMenuRoot.className = 'af-menu';
    triggerMenuRoot.setAttribute('role', 'menu');
    triggerMenuRoot.addEventListener('click', (e) => e.stopPropagation?.());

    const makeRow = (lblKey, onClick, rightEl) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'af-menu-row';
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('data-menu-row', lblKey);
      const lbl = document.createElement('span');
      lbl.setAttribute('data-menu-lbl', lblKey);
      btn.appendChild(lbl);
      btn.appendChild(rightEl);
      btn.addEventListener('click', (e) => {
        e.stopPropagation?.();
        onClick();
      });
      return btn;
    };

    triggerMenuThemeVal = document.createElement('span');
    triggerMenuThemeVal.className = 'af-menu-val';
    triggerMenuThemeVal.setAttribute('data-menu-val', 'theme');

    triggerMenuLangVal = document.createElement('span');
    triggerMenuLangVal.className = 'af-menu-val';
    triggerMenuLangVal.setAttribute('data-menu-val', 'lang');

    triggerMenuRailTrack = document.createElement('span');
    triggerMenuRailTrack.className = 'af-menu-switch';
    triggerMenuRailKnob = document.createElement('span');
    triggerMenuRailKnob.className = 'af-menu-knob';
    triggerMenuRailTrack.appendChild(triggerMenuRailKnob);

    const scVal = document.createElement('span');
    scVal.className = 'af-menu-val';
    scVal.setAttribute('data-menu-val', 'shortcut');

    const swatchesWrap = document.createElement('div');
    swatchesWrap.className = 'af-theme-swatches';
    swatchesWrap.setAttribute('data-menu-swatches', 'theme');
    for (const themeId of UI_THEME_ORDER) {
      const sBtn = document.createElement('button');
      sBtn.type = 'button';
      sBtn.className = 'af-theme-swatch';
      sBtn.setAttribute('data-theme-swatch', themeId);
      sBtn.setAttribute('title', getThemeDisplayLabel(themeId, lang));
      sBtn.setAttribute('aria-pressed', themeId === uiTheme ? 'true' : 'false');
      const dot = document.createElement('span');
      dot.className = 'af-theme-dot';
      dot.style.background = getThemeDotBg(themeId, false);
      const nameEl = document.createElement('span');
      nameEl.className = 'af-theme-name';
      nameEl.textContent = getThemeShortLabel(themeId, lang);
      sBtn.appendChild(dot);
      sBtn.appendChild(nameEl);
      sBtn.addEventListener('click', (e) => {
        e.stopPropagation?.();
        setUiTheme(themeId, true);
      });
      swatchesWrap.appendChild(sBtn);
    }

    triggerMenuRoot.appendChild(makeRow('theme', () => cycleUiTheme(), triggerMenuThemeVal));
    triggerMenuRoot.appendChild(swatchesWrap);
    triggerMenuRoot.appendChild(makeRow('lang', () => cycleLangMode(), triggerMenuLangVal));
    triggerMenuRoot.appendChild(makeRow('rail', () => setRailVisible(!railVisible, true), triggerMenuRailTrack));
    triggerMenuRoot.appendChild(
      makeRow(
        'shortcut',
        () => {
          closeTriggerMenu();
          openSearch('current');
          recordingShortcut = true;
          updateShortcutButtonText();
        },
        scVal
      )
    );

    triggerMenuShadow.appendChild(triggerMenuRoot);
    document.body.appendChild(triggerMenuHost);
    syncTheme();
    updateSettingsControlsText();
  }

  function positionTriggerMenu() {
    if (!triggerMenuRoot || !triggerBtn) return;
    const pad = 12;
    const gap = 8;
    let left = 24;
    let topVal = 'auto';
    let bottomVal = '56px';
    let placement = 'top';
    try {
      const rect = triggerBtn.getBoundingClientRect?.();
      const menuRect = triggerMenuRoot.getBoundingClientRect?.();
      const vw = Number(window.innerWidth) || 1280;
      const vh = Number(window.innerHeight) || 800;
      const menuW = menuRect && Number(menuRect.width) > 0 && Number(menuRect.width) < vw ? Number(menuRect.width) : 248;
      const menuH = menuRect && Number(menuRect.height) > 0 && Number(menuRect.height) < vh ? Number(menuRect.height) : 220;
      if (rect && Number(rect.width) > 0) {
        const maxLeft = Math.max(pad, vw - menuW - pad);
        left = Math.max(pad, Math.min(maxLeft, Number(rect.left) || 0));
        const rectTop = Number(rect.top) || 0;
        const rectHeight = Number(rect.height) > 0 ? Number(rect.height) : 27;
        const rectBottom = Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : rectTop + rectHeight;
        const spaceAbove = rectTop - pad;
        const spaceBelow = vh - rectBottom - pad;
        const openDown =
          spaceAbove < menuH + gap
            ? spaceBelow >= spaceAbove
            : rectTop + rectHeight / 2 < vh / 2 && spaceBelow >= menuH + gap;
        if (openDown) {
          const maxTop = Math.max(pad, vh - menuH - pad);
          const clampedTop = Math.max(pad, Math.min(maxTop, rectBottom + gap));
          topVal = `${Math.round(clampedTop)}px`;
          bottomVal = 'auto';
          placement = 'bottom';
        } else {
          const maxBottom = Math.max(pad, vh - menuH - pad);
          const clampedBottom = Math.max(pad, Math.min(maxBottom, vh - rectTop + gap));
          topVal = 'auto';
          bottomVal = `${Math.round(clampedBottom)}px`;
          placement = 'top';
        }
      }
    } catch {}
    triggerMenuRoot.style.left = `${Math.round(left)}px`;
    triggerMenuRoot.style.top = topVal;
    triggerMenuRoot.style.bottom = bottomVal;
    triggerMenuRoot.setAttribute?.('data-menu-placement', placement);
  }

  function openTriggerMenu() {
    if (!enabled) return;
    closeSearch();
    ensureTriggerMenu();
    if (!triggerMenuRoot) return;
    syncTheme();
    updateSettingsControlsText();
    triggerMenuOpen = true;
    triggerMenuRoot.classList?.add?.('is-open');
    positionTriggerMenu();
  }

  function closeTriggerMenu() {
    if (!triggerMenuOpen) return;
    triggerMenuOpen = false;
    triggerMenuRoot?.classList?.remove?.('is-open');
  }

  function toggleTriggerMenu() {
    if (triggerMenuOpen) closeTriggerMenu();
    else openTriggerMenu();
  }

  function isTransientFallbackConvId(id) {
    const val = String(id || '').trim();
    return !val || val === '__default__' || val.startsWith('dom-');
  }

  function clearHistoryIfConversationChanged(
    nextConvId = resolveConversationId(),
    nextScrollHost = resolveActiveScrollHost()
  ) {
    const prevConvId = lastConvId;
    const convChanged = nextConvId !== prevConvId;
    const prevScrollHost = lastScrollHost;
    const hostChanged = nextScrollHost !== prevScrollHost;
    if (!convChanged && !hostChanged) return false;
    lastConvId = nextConvId;
    lastScrollHost = nextScrollHost;

    // Same conversation with remounted/updated scroll host: refresh DOM references & UI
    // without clearing history snapshots or in-progress annotation drafts.
    if (!convChanged) {
      lastRailRenderKey = '';
      lastModalRenderKey = '';
      if (mounted) {
        collectCurrentMessages();
        activeUserIndex = computeActiveUserIndex();
        renderRail();
        if (modalOpen && activeTab === 'current') {
          renderFilters();
          renderModalResults();
        }
      }
      return false;
    }

    // Transitioning from a real conversation ID to a transient fallback ID
    // (e.g. sidebar + scrollHost temporarily unmounted, or dom-* before real ID resolves):
    // stash & hide the active annotation draft so it cannot leak to another conversation,
    // and restore it immediately if the same real conversation ID returns.
    const prevIsTransient = isTransientFallbackConvId(prevConvId);
    const nextIsTransient = isTransientFallbackConvId(nextConvId);
    if (!prevIsTransient && nextIsTransient) {
      if (annotatingItemId) {
        stashedAnnotationDraft = {
          convId: prevConvId,
          itemId: annotatingItemId,
          draft: annotatingDraft,
        };
      }
      annotatingItemId = null;
      annotatingDraft = '';
    } else if (prevIsTransient && nextIsTransient) {
      annotatingItemId = null;
      annotatingDraft = '';
    } else if (prevIsTransient && !nextIsTransient) {
      if (stashedAnnotationDraft && stashedAnnotationDraft.convId === nextConvId) {
        annotatingItemId = stashedAnnotationDraft.itemId;
        annotatingDraft = stashedAnnotationDraft.draft;
      } else {
        annotatingItemId = null;
        annotatingDraft = '';
      }
      stashedAnnotationDraft = null;
    } else {
      stashedAnnotationDraft = null;
      annotatingItemId = null;
      annotatingDraft = '';
    }

    lastRailRenderKey = '';
    lastModalRenderKey = '';
    lastModalFilterKey = '';
    railBaseMetrics = null;
    activeUserIndex = 0;
    renderedLimit = PAGE_SIZE;
    expandedItemId = null;
    locatingItemId = null;
    currentMessages = [];
    userNodes = [];
    visibleResults = [];
    cancelPendingScrollSteps();
    clearKeywordHighlights();
    hidePreview();
    historyState = {
      revision: '',
      projectLabel: '',
      totalCount: 0,
      items: [],
      status: 'empty',
    };
    currentHistoryState = {
      revision: '',
      itemCount: 0,
      compactedCount: 0,
      items: [],
      status: 'empty',
    };
    if (mounted) {
      collectCurrentMessages();
      activeUserIndex = computeActiveUserIndex();
      renderRail();
    }
    updateHistoryMeta();
    if (modalOpen) {
      renderFilters();
      renderModalResults();
    }
    return true;
  }

  function buildRailBgPathD(H, baseW, bulgeRatio, pointerRelY) {
    const rightX = 63;
    const x0 = rightX - baseW;
    const bulgePx = 22 * Math.max(0, Math.min(1, bulgeRatio));
    const r = Math.min(12, Math.floor((H - 2) / 2));
    if (bulgePx < 0.3 || !Number.isFinite(pointerRelY)) {
      return `M ${x0 + r} 1 L ${rightX - r} 1 Q ${rightX} 1 ${rightX} ${1 + r} L ${rightX} ${H - 1 - r} Q ${rightX} ${H - 1} ${rightX - r} ${H - 1} L ${x0 + r} ${H - 1} Q ${x0} ${H - 1} ${x0} ${H - 1 - r} L ${x0} ${1 + r} Q ${x0} 1 ${x0 + r} 1 Z`;
    }
    const cy = Math.min(Math.max(pointerRelY, 1 + r + 8), H - 1 - r - 8);
    const halfSpan = 66;
    const yBot = Math.min(H - 1 - r, cy + halfSpan);
    const yTop = Math.max(1 + r, cy - halfSpan);
    const xPeak = Math.max(2, x0 - bulgePx);
    const cBot = (yBot - cy) * 0.48;
    const cTop = (cy - yTop) * 0.48;
    return [
      `M ${x0 + r} 1`,
      `L ${rightX - r} 1`,
      `Q ${rightX} 1 ${rightX} ${1 + r}`,
      `L ${rightX} ${H - 1 - r}`,
      `Q ${rightX} ${H - 1} ${rightX - r} ${H - 1}`,
      `L ${x0 + r} ${H - 1}`,
      `Q ${x0} ${H - 1} ${x0} ${H - 1 - r}`,
      `L ${x0} ${yBot.toFixed(1)}`,
      `C ${x0.toFixed(1)} ${(yBot - cBot).toFixed(1)} ${xPeak.toFixed(1)} ${(cy + cBot).toFixed(1)} ${xPeak.toFixed(1)} ${cy.toFixed(1)}`,
      `C ${xPeak.toFixed(1)} ${(cy - cTop).toFixed(1)} ${x0.toFixed(1)} ${(yTop + cTop).toFixed(1)} ${x0.toFixed(1)} ${yTop.toFixed(1)}`,
      `L ${x0} ${1 + r}`,
      `Q ${x0} 1 ${x0 + r} 1 Z`,
    ].join(' ');
  }

  function getRailHeightPx() {
    const fallbackH = railTickElements.length * 20 + 20;
    const h = Number(railRoot?.offsetHeight) || Number(railRoot?.getBoundingClientRect?.()?.height) || fallbackH;
    return Math.max(40, Math.round(h));
  }

  function renderRailBg(bulgeRatio = bgBulgeCur, pointerRelY = bgCyCur) {
    if (!railBgSvg || !railBgPath) return;
    const H = getRailHeightPx();
    const baseW = getRailTheme() === 'glass' ? 24 : 28;
    const d = buildRailBgPathD(H, baseW, bulgeRatio, pointerRelY);
    railBgSvg.setAttribute?.('viewBox', `0 0 64 ${H}`);
    railBgSvg.setAttribute?.('width', '64');
    railBgSvg.setAttribute?.('height', String(H));
    railBgPath.setAttribute?.('d', d);
  }

  function cancelRailBgAnim() {
    if (bgRafId !== null) {
      try {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(bgRafId);
      } catch {}
      bgRafId = null;
    }
  }

  function scheduleRailBgAnim(immediate = false) {
    if (!railBgSvg || !railBgPath) return;
    if (immediate || typeof requestAnimationFrame !== 'function') {
      cancelRailBgAnim();
      bgBulgeCur = bgBulgeTarget;
      if (Number.isFinite(bgCyTarget)) bgCyCur = bgCyTarget;
      renderRailBg(bgBulgeCur, bgCyCur);
      return;
    }
    if (bgRafId !== null) return;
    const step = () => {
      bgRafId = null;
      if (!railBgSvg || !railBgPath) return;
      const diffBulge = bgBulgeTarget - bgBulgeCur;
      const hasCyTarget = Number.isFinite(bgCyTarget);
      if (!Number.isFinite(bgCyCur) && hasCyTarget) bgCyCur = bgCyTarget;
      const diffCy = hasCyTarget && Number.isFinite(bgCyCur) ? bgCyTarget - bgCyCur : 0;
      if (Math.abs(diffBulge) < 0.01 && Math.abs(diffCy) < 0.2) {
        bgBulgeCur = bgBulgeTarget;
        if (hasCyTarget) bgCyCur = bgCyTarget;
        renderRailBg(bgBulgeCur, bgCyCur);
        return;
      }
      bgBulgeCur += diffBulge * 0.28;
      if (hasCyTarget && Number.isFinite(bgCyCur)) {
        bgCyCur += diffCy * 0.38;
      }
      renderRailBg(bgBulgeCur, bgCyCur);
      bgRafId = requestAnimationFrame(step);
    };
    bgRafId = requestAnimationFrame(step);
  }

  function resetRailDockWave(immediate = false) {
    railRoot?.classList?.remove?.('is-dock-active');
    for (let i = 0; i < railTickElements.length; i += 1) {
      const tick = railTickElements[i];
      if (!tick) continue;
      if (tick.style) tick.style.transform = '';
      tick.classList?.remove?.('is-dock-peak');
    }
    activeDockPeakIdx = -1;
    bgBulgeTarget = 0;
    const noRafOrLayout = immediate || typeof requestAnimationFrame !== 'function' || !(Number(railRoot?.offsetHeight) > 0);
    scheduleRailBgAnim(noRafOrLayout);
  }

  function updateRailDockWave(clientY) {
    if (!railTicksEl || !railTickElements.length || !Number.isFinite(clientY)) {
      resetRailDockWave();
      return;
    }
    const wasDormant = bgBulgeCur < 0.05;
    railRoot?.classList?.add?.('is-dock-active');
    const ticksRect = railTicksEl.getBoundingClientRect?.();
    const hasTicksBox = Boolean(ticksRect && ticksRect.height > 0);
    const localY = hasTicksBox
      ? clientY - ticksRect.top + (Number(railTicksEl.scrollTop) || 0)
      : clientY - (ticksRect?.top || 0);
    const RADIUS = 54;
    if (!railBaseMetrics) {
      const t0 = railTickElements[0];
      const t1 = railTickElements[1];
      if (t0 && Number(t0.offsetHeight) > 0 && !t0.style?.transform) {
        const h0 = Number(t0.offsetHeight);
        const top0 = Number(t0.offsetTop) || 0;
        const step = t1 && Number(t1.offsetTop) > top0 ? Number(t1.offsetTop) - top0 : h0 + 5;
        railBaseMetrics = { firstCenter: top0 + h0 / 2, step };
      }
    }
    let peakIdx = -1;
    let peakBaseY = null;
    let bestW = -1;

    for (let i = 0; i < railTickElements.length; i += 1) {
      const tick = railTickElements[i];
      if (!tick) continue;
      const baseY = railBaseMetrics ? railBaseMetrics.firstCenter + i * railBaseMetrics.step : i * 20 + 7.5;
      const d = Math.abs(localY - baseY);
      if (d < RADIUS) {
        const w = 0.5 * (1 + Math.cos((Math.PI * d) / RADIUS));
        const scale = 1 + 0.42 * w;
        const popX = -2 * w;
        const norm = (baseY - localY) / RADIUS;
        const pushY = 5.0 * Math.sin(Math.PI * norm);
        if (tick.style) {
          tick.style.transform =
            'translate3d(' + popX.toFixed(1) + 'px, ' + pushY.toFixed(1) + 'px, 0) scale(' + scale.toFixed(3) + ')';
        }
        if (w >= 0.65 && w > bestW) {
          bestW = w;
          peakIdx = i;
          peakBaseY = baseY;
        }
      } else if (tick.style) {
        tick.style.transform = '';
      }
    }

    for (let i = 0; i < railTickElements.length; i += 1) {
      railTickElements[i]?.classList?.toggle?.('is-dock-peak', i === peakIdx);
    }

    const railRect = railRoot?.getBoundingClientRect?.();
    const hasRailBox = Boolean(railRect && railRect.height > 0);
    const relY = hasRailBox
      ? clientY - railRect.top
      : hasTicksBox
        ? clientY - ticksRect.top + 8
        : Math.round(getRailHeightPx() / 2);

    bgBulgeTarget = 1;
    bgCyTarget = relY;
    const noRafOrLayout = typeof requestAnimationFrame !== 'function' || !(Number(railRoot?.offsetHeight) > 0);
    if (wasDormant || noRafOrLayout) {
      cancelRailBgAnim();
      bgBulgeCur = 1;
      bgCyCur = relY;
      renderRailBg(1, relY);
    } else {
      scheduleRailBgAnim(false);
    }

    const isHidden = Boolean(railRoot?.classList?.contains?.('is-hidden')) || !enabled;
    if (peakIdx >= 0 && userNodes[peakIdx] && !isHidden) {
      const baseScreenY =
        hasTicksBox && peakBaseY !== null
          ? ticksRect.top + peakBaseY - (Number(railTicksEl.scrollTop) || 0)
          : null;
      if (
        peakIdx !== activeDockPeakIdx ||
        !previewEl?.classList?.contains?.('is-visible') ||
        hoveredNodeId !== userNodes[peakIdx].id
      ) {
        showPreview(userNodes[peakIdx], railTickElements[peakIdx], baseScreenY);
      }
    }
    activeDockPeakIdx = peakIdx;
  }

  function syncLayout() {
    clearHistoryIfConversationChanged();
    mountFooterTrigger();
    if (!railRoot) return;
    let hideByAnnot = false;
    try {
      hideByAnnot = Boolean(isAnnotatorPanelOpen?.());
    } catch {
      hideByAnnot = false;
    }
    const shouldHide = !enabled || !railVisible || hideByAnnot;
    railRoot.classList?.toggle?.('is-hidden', shouldHide);
    if (shouldHide) {
      cancelRailHide();
      isPointerOverRail = false;
      isPointerInEdge = false;
      lastRailPointerY = null;
      resetRailDockWave();
      setRailRevealed(false);
      previewEl?.classList?.remove?.('is-visible');
      hoveredNodeId = null;
    }
  }

  function showPreview(item, tickEl, baseScreenY = null, forceRefresh = false) {
    if (!previewEl || !item) return;
    if (!forceRefresh && hoveredNodeId === item.id && previewEl?.classList?.contains?.('is-visible')) {
      return;
    }
    hoveredNodeId = item.id;
    const convId = resolveConversationId();
    const starred = starStore.isStarred(convId, item.id);
    const t = getTextLabels();

    previewEl.textContent = '';
    const head = document.createElement('div');
    head.className = 'nav-preview-head';
    const numSpan = document.createElement('span');
    numSpan.textContent = `#${item.userIndex || 1}`;
    head.appendChild(numSpan);
    if (starred) {
      const starSpan = document.createElement('span');
      starSpan.className = 'nav-preview-star';
      starSpan.textContent = `★ ${t.starredBadge}`;
      head.appendChild(starSpan);
    } else {
      const hintSpan = document.createElement('span');
      hintSpan.className = 'nav-preview-star-hint';
      hintSpan.style.fontSize = '10px';
      hintSpan.style.opacity = '0.65';
      hintSpan.style.fontWeight = '500';
      hintSpan.textContent = t.previewStarHint;
      head.appendChild(hintSpan);
    }
    previewEl.appendChild(head);

    const textDiv = document.createElement('div');
    textDiv.className = 'nav-preview-text';
    textDiv.textContent = item.text || (item.urls?.[0] ?? '');
    previewEl.appendChild(textDiv);

    if ((item.urls?.length || 0) > 0 || (item.attachments?.length || 0) > 0 || item.inDom === false || item.beforeCompact) {
      const meta = document.createElement('div');
      meta.className = 'nav-preview-meta';
      if (item.inDom === false || item.beforeCompact) {
        const b = document.createElement('span');
        b.className = 'nav-mini-badge';
        b.textContent = item.beforeCompact ? t.preCompactBadge : t.earlyBadge;
        meta.appendChild(b);
      }
      if (item.urls?.length > 0) {
        const b = document.createElement('span');
        b.className = 'nav-mini-badge';
        b.textContent = `URL ×${item.urls.length}`;
        meta.appendChild(b);
      }
      if (item.attachments?.length > 0) {
        const b = document.createElement('span');
        b.className = 'nav-mini-badge';
        b.textContent = lang === 'en' ? `Files ×${item.attachments.length}` : `附件 ×${item.attachments.length}`;
        meta.appendChild(b);
      }
      previewEl.appendChild(meta);
    }

    const vh = Number(window.innerHeight) || 800;
    let targetTop = Number.isFinite(baseScreenY) ? baseScreenY : null;
    if (targetTop === null && !(forceRefresh && previewEl.style?.top) && tickEl && typeof tickEl.getBoundingClientRect === 'function') {
      const rect = tickEl.getBoundingClientRect();
      targetTop = rect.top + rect.height / 2;
    }
    if (targetTop !== null) {
      const clampedTop = Math.min(Math.max(58, targetTop), vh - 64);
      previewEl.style.top = `${Math.round(clampedTop)}px`;
    }
    previewEl.classList?.add?.('is-visible');
  }

  function hidePreview() {
    hoveredNodeId = null;
    previewEl?.classList?.remove?.('is-visible');
  }

  function updateActiveTickVisual() {
    if (!railTickElements.length) return;
    for (let i = 0; i < railTickElements.length; i += 1) {
      railTickElements[i]?.classList?.toggle?.('is-active', i === activeUserIndex);
    }
  }

  function renderRail() {
    if (!railTicksEl) return;
    const convId = resolveConversationId();
    const stars = starStore.getStars(convId);
    const nextKey = `${convId}|${lang}|${userNodes.map((n) => `${n.id}:${n.userIndex || 0}:${stars.has(n.id) ? 1 : 0}:${n.inDom === false || n.beforeCompact ? 1 : 0}`).join(',')}`;
    if (nextKey === lastRailRenderKey && railTickElements.length === userNodes.length) {
      updateActiveTickVisual();
      return;
    }
    lastRailRenderKey = nextKey;
    railBaseMetrics = null;
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    longPressFired = false;
    if (hoveredNodeId && !userNodes.some((n) => n.id === hoveredNodeId)) {
      hidePreview();
    }
    railTicksEl.textContent = '';
    railTickElements = [];

    for (let i = 0; i < userNodes.length; i += 1) {
      const item = userNodes[i];
      const tick = document.createElement('button');
      tick.type = 'button';
      tick.className = 'nav-tick';
      if (i === activeUserIndex) tick.classList?.add?.('is-active');
      if (stars.has(item.id)) tick.classList?.add?.('is-starred');
      if (item.inDom === false || item.beforeCompact) tick.classList?.add?.('is-archived');
      tick.setAttribute('aria-label', `#${item.userIndex}`);

      const num = document.createElement('span');
      num.className = 'nav-tick-num';
      num.textContent = String(item.userIndex || i + 1).padStart(2, '0');
      tick.appendChild(num);

      const bar = document.createElement('span');
      bar.className = 'nav-tick-bar';
      tick.appendChild(bar);

      tick.addEventListener('mouseenter', (e) => {
        if (lastRailPointerY !== null) return;
        if (Number.isFinite(e?.clientY)) {
          lastRailPointerY = e.clientY;
          updateRailDockWave(e.clientY);
          if (hoveredNodeId !== item.id) {
            showPreview(item, tick);
          }
        } else {
          showPreview(item, tick);
        }
      });

      const cancelLongPress = () => {
        if (longPressTimer) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
        }
      };

      tick.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        const pressConvId = resolveConversationId();
        longPressFired = false;
        cancelLongPress();
        longPressTimer = setTimeout(() => {
          longPressTimer = null;
          if (!mounted || resolveConversationId() !== pressConvId) return;
          longPressFired = true;
          const nowStarred = starStore.toggleStar(pressConvId, item.id);
          tick.classList?.toggle?.('is-starred', nowStarred);
          showToast(nowStarred ? getTextLabels().toastStarred : getTextLabels().toastUnstarred);
          if (hoveredNodeId === item.id) showPreview(item, tick, null, true);
        }, LONG_PRESS_MS);
      });
      tick.addEventListener('pointerup', cancelLongPress);
      tick.addEventListener('pointerleave', cancelLongPress);
      tick.addEventListener('pointercancel', cancelLongPress);

      tick.addEventListener('click', (e) => {
        e.stopPropagation?.();
        if (longPressFired) {
          longPressFired = false;
          return;
        }
        activeUserIndex = i;
        updateActiveTickVisual();
        if (item.inDom === false || !item.el) {
          locateItemWithScrollAndFallback(item, '');
        } else {
          locateItem(item, '');
        }
      });

      tick.addEventListener('contextmenu', (e) => {
        e.preventDefault?.();
        e.stopPropagation?.();
        cancelLongPress();
        const nowStarred = starStore.toggleStar(resolveConversationId(), item.id);
        tick.classList?.toggle?.('is-starred', nowStarred);
        showToast(nowStarred ? getTextLabels().toastStarred : getTextLabels().toastUnstarred);
        if (hoveredNodeId === item.id) showPreview(item, tick, null, true);
      });

      railTicksEl.appendChild(tick);
      railTickElements.push(tick);
    }

    syncLayout();
    if (isPointerOverRail && lastRailPointerY !== null) {
      updateRailDockWave(lastRailPointerY);
    } else {
      resetRailDockWave(true);
    }
  }

  function renderFilters() {
    if (!filterWrap) return;
    const t = getTextLabels();
    filterWrap.textContent = '';

    const defs = [
      { key: 'all', label: t.filterAll },
      { key: 'user', label: t.filterUser },
      { key: 'url', label: t.filterUrl },
      { key: 'media', label: t.filterMedia },
    ];
    for (const def of defs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `nav-chip${activeFilter === def.key ? ' is-active' : ''}`;
      btn.textContent = def.label;
      btn.addEventListener('click', () => {
        activeFilter = def.key;
        selectedIdx = 0;
        renderedLimit = PAGE_SIZE;
        annotatingItemId = null;
        renderFilters();
        renderModalResults();
      });
      filterWrap.appendChild(btn);
    }

    if (activeTab === 'current') {
      starOnlyBtn = document.createElement('button');
      starOnlyBtn.type = 'button';
      starOnlyBtn.className = `nav-chip is-star${onlyStarred ? ' is-active' : ''}`;
      starOnlyBtn.textContent = `★ ${t.onlyStarred}`;
      starOnlyBtn.addEventListener('click', () => {
        onlyStarred = !onlyStarred;
        selectedIdx = 0;
        renderedLimit = PAGE_SIZE;
        annotatingItemId = null;
        renderFilters();
        renderModalResults();
      });
      filterWrap.appendChild(starOnlyBtn);
    } else {
      starOnlyBtn = null;
    }
  }

  function switchTab(nextTab) {
    activeTab = nextTab === 'history' ? 'history' : 'current';
    selectedIdx = 0;
    renderedLimit = PAGE_SIZE;
    annotatingItemId = null;
    if (activeTab === 'history') onlyStarred = false;
    tabCurrentBtn?.classList?.toggle?.('is-active', activeTab === 'current');
    tabHistoryBtn?.classList?.toggle?.('is-active', activeTab === 'history');
    updateHistoryMeta();
    renderFilters();
    renderModalResults();
  }

  async function submitInlineAnnotation(item, commentText) {
    const t = getTextLabels();
    const quote = String(item.text || (item.urls?.[0] ?? '') || item.convTitle || '').trim();
    if (!quote) return false;
    const rawComment = String(commentText ?? '').trim();
    const comment = rawComment || t.defaultAnnotComment;
    const blockKey = activeTab === 'history'
      ? `hist:${item.convId || 'proj'}:${item.id}`
      : `nav:${item.id}`;

    let ok = false;
    try {
      ok = Boolean(
        addToAnnotator?.({
          quote,
          comment,
          blockKey,
          quoteMode: 'anchor',
        })
      );
    } catch {
      ok = false;
    }

    if (ok) {
      showToast(t.toastAddedNote, true);
      annotatingItemId = null;
      annotatingDraft = '';
      renderModalResults();
      return true;
    }

    const copied = await copyText(`${quote}\n${comment}`);
    if (copied) {
      showToast(t.toastCopiedQuote, true);
      annotatingItemId = null;
      annotatingDraft = '';
      renderModalResults();
      return true;
    }
    annotatingDraft = String(commentText ?? '');
    showToast(t.toastCopyFailed, true);
    return false;
  }

  function renderModalResults() {
    if (!resultsEl) return;
    const t = getTextLabels();
    const convId = resolveConversationId();
    const stars = starStore.getStars(convId);
    const sourceItems = activeTab === 'history' ? historyState.items : currentMessages;

    visibleResults =
      typeof filterAndRankSearchItems === 'function'
        ? filterAndRankSearchItems(sourceItems, {
            query: searchQuery,
            filter: activeFilter,
            starredIds: activeTab === 'current' ? stars : null,
            onlyStarred: activeTab === 'current' && onlyStarred,
          })
        : sourceItems;

    const maxRender = Math.min(visibleResults.length, renderedLimit);
    if (selectedIdx >= maxRender) {
      selectedIdx = Math.max(0, maxRender - 1);
    }

    const nextFilterKey = `${convId}|${activeTab}|${searchQuery}|${activeFilter}|${onlyStarred ? 1 : 0}`;
    const itemFingerprints = [];
    for (let i = 0; i < maxRender; i += 1) {
      const it = visibleResults[i];
      const id = String(it?.id || '');
      itemFingerprints.push(
        `${id}:${stars.has(id) ? 1 : 0}:${Number(it?.matchCount) || 0}:${String(it?.text || '').length}`
      );
    }
    const nextModalKey = `${nextFilterKey}|${lang}|${maxRender}|${visibleResults.length}|${locatingItemId || ''}|${expandedItemId || ''}|${annotatingItemId || ''}|${itemFingerprints.join(',')}`;

    if (nextModalKey === lastModalRenderKey && resultsEl.children && resultsEl.children.length > 0) {
      updateHistoryMeta();
      updateSelectedCardVisual({ scrollIntoView: false });
      return;
    }

    const preserveScroll = nextFilterKey === lastModalFilterKey;
    const prevScrollTop = preserveScroll ? Number(resultsEl.scrollTop) || 0 : 0;
    lastModalRenderKey = nextModalKey;
    lastModalFilterKey = nextFilterKey;

    updateHistoryMeta();
    resultsEl.textContent = '';

    if (visibleResults.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'nav-empty';
      if (activeTab === 'history') {
        empty.textContent = t.emptyHistory;
      } else if (onlyStarred) {
        empty.textContent = t.emptyStarred;
      } else {
        empty.textContent = t.emptyCurrent;
      }
      resultsEl.appendChild(empty);
      resultsEl.scrollTop = prevScrollTop;
      return;
    }

    const hasQuery = Boolean(String(searchQuery || '').trim());

    for (let i = 0; i < maxRender; i += 1) {
      const item = visibleResults[i];
      const card = document.createElement('div');
      card.className = `nav-item${i === selectedIdx ? ' is-selected' : ''}`;
      card.setAttribute('data-nav-idx', String(i));
      card.addEventListener('mouseenter', (e) => {
        if (Date.now() - lastModalScrollAt < 140) return;
        const hasCoords = Number.isFinite(e?.clientX) && Number.isFinite(e?.clientY);
        if (hasCoords) {
          if (
            lastModalPointerX !== null &&
            lastModalPointerY !== null &&
            Math.hypot(e.clientX - lastModalPointerX, e.clientY - lastModalPointerY) < 1.5
          ) {
            return;
          }
          lastModalPointerX = e.clientX;
          lastModalPointerY = e.clientY;
        }
        if (selectedIdx === i) return;
        selectedIdx = i;
        updateSelectedCardVisual({ scrollIntoView: false });
      });

      const top = document.createElement('div');
      top.className = 'nav-item-top';

      const meta = document.createElement('div');
      meta.className = 'nav-item-meta';

      const roleBadge = document.createElement('span');
      roleBadge.className = `nav-role${item.role === 'user' ? '' : ' is-ai'}`;
      roleBadge.textContent = item.role === 'user' ? t.roleUser : t.roleAi;
      meta.appendChild(roleBadge);

      if (activeTab === 'current' && stars.has(item.id)) {
        const starBadge = document.createElement('span');
        starBadge.style.color = '#F59E0B';
        starBadge.textContent = '★';
        meta.appendChild(starBadge);
      }

      if (activeTab === 'current' && (item.inDom === false || item.beforeCompact)) {
        const earlyBadge = document.createElement('span');
        earlyBadge.className = 'nav-early-badge';
        earlyBadge.textContent = item.beforeCompact ? t.preCompactBadge : t.earlyBadge;
        meta.appendChild(earlyBadge);
      }

      if (hasQuery && Number(item.matchCount) > 0) {
        const matchBadge = document.createElement('span');
        matchBadge.className = 'nav-match-badge';
        matchBadge.textContent = t.matchCountBadge(Number(item.matchCount));
        meta.appendChild(matchBadge);
      }

      if (activeTab === 'history') {
        const titleSpan = document.createElement('span');
        titleSpan.className = 'nav-conv-title';
        titleSpan.textContent = item.convTitle || t.untitledConv;
        meta.appendChild(titleSpan);

        if (item.branch) {
          const branchSpan = document.createElement('span');
          branchSpan.className = 'nav-branch';
          branchSpan.textContent = item.branch;
          meta.appendChild(branchSpan);
        }

        const rel = formatRelativeTime(item.timestampMs);
        if (rel) {
          const timeSpan = document.createElement('span');
          timeSpan.textContent = rel;
          meta.appendChild(timeSpan);
        }
      }

      const actions = document.createElement('div');
      actions.className = 'nav-item-actions';

      const primaryBtn = document.createElement('button');
      primaryBtn.type = 'button';
      primaryBtn.className = 'nav-act-btn';
      const isLocating = activeTab === 'current' && locatingItemId === item.id;
      const canOpenHistoryConv = Boolean(activeTab === 'history' && onOpenConversation && item.convId);
      primaryBtn.textContent =
        activeTab === 'current'
          ? isLocating
            ? t.actionLocating
            : t.actionLocate
          : canOpenHistoryConv
            ? t.actionOpen
            : t.actionCopy;
      if (isLocating) {
        primaryBtn.disabled = true;
      }
      primaryBtn.addEventListener('click', (e) => {
        e.stopPropagation?.();
        if (isLocating) return;
        executePrimaryAction(item);
      });

      const annotBtn = document.createElement('button');
      annotBtn.type = 'button';
      annotBtn.className = 'nav-act-btn';
      annotBtn.textContent = t.actionAnnotate;
      annotBtn.addEventListener('click', (e) => {
        e.stopPropagation?.();
        selectedIdx = i;
        if (annotatingItemId === item.id) {
          annotatingItemId = null;
          annotatingDraft = '';
        } else {
          annotatingItemId = item.id;
          annotatingDraft = '';
        }
        renderModalResults();
      });

      actions.appendChild(primaryBtn);
      if (canOpenHistoryConv) {
        const copyHistBtn = document.createElement('button');
        copyHistBtn.type = 'button';
        copyHistBtn.className = 'nav-act-btn';
        copyHistBtn.textContent = t.actionCopy;
        copyHistBtn.addEventListener('click', async (e) => {
          e.stopPropagation?.();
          const copyPayload = item.text || (item.urls?.[0] ?? '');
          const copied = await copyText(copyPayload);
          showToast(copied ? t.toastCopiedText : t.toastCopyFailed, true);
        });
        actions.appendChild(copyHistBtn);
      }
      if (canAnnotateSafe()) {
        actions.appendChild(annotBtn);
      }

      if (activeTab === 'current') {
        const isStarred = stars.has(item.id);
        const starBtn = document.createElement('button');
        starBtn.type = 'button';
        starBtn.className = 'nav-act-btn nav-star-btn' + (isStarred ? ' is-starred' : '');
        starBtn.setAttribute('data-nav-star', '1');
        starBtn.setAttribute('aria-pressed', isStarred ? 'true' : 'false');
        starBtn.setAttribute('title', isStarred ? t.unstarTip : t.starTip);
        starBtn.textContent = isStarred ? t.actionStarred : t.actionStar;
        starBtn.addEventListener('click', (e) => {
          e.stopPropagation?.();
          const nowStarred = starStore.toggleStar(convId, item.id);
          lastRailRenderKey = '';
          renderRail();
          showToast(nowStarred ? t.toastStarred : t.toastUnstarred, true);
          renderModalResults();
        });
        actions.appendChild(starBtn);
      }

      top.appendChild(meta);
      top.appendChild(actions);
      card.appendChild(top);

      const snippetText =
        typeof formatNavigatorSnippet === 'function'
          ? formatNavigatorSnippet(item.text || '', searchQuery, 140)
          : String(item.text || '').slice(0, 140);
      if (snippetText && expandedItemId !== item.id) {
        const snippetDiv = document.createElement('div');
        snippetDiv.className = 'nav-snippet';
        appendHighlightedText(snippetDiv, snippetText, searchQuery);
        card.appendChild(snippetDiv);
      }

      if (activeTab === 'current' && expandedItemId === item.id) {
        const expBox = document.createElement('div');
        expBox.className = 'nav-expanded-view';

        const expHead = document.createElement('div');
        expHead.className = 'nav-expanded-head';

        const expLabel = document.createElement('span');
        expLabel.className = 'nav-expanded-label';
        expLabel.textContent = item.beforeCompact ? t.collapsedPreCompactLabel : t.collapsedEarlyLabel;

        const expBtns = document.createElement('div');
        expBtns.className = 'nav-item-actions';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'nav-act-btn';
        copyBtn.textContent = t.actionCopy;
        copyBtn.addEventListener('click', async (e) => {
          e.stopPropagation?.();
          const copied = await copyText(item.text || (item.urls?.[0] ?? ''));
          showToast(copied ? t.toastCopiedText : t.toastCopyFailed, true);
        });

        const expAnnotBtn = document.createElement('button');
        expAnnotBtn.type = 'button';
        expAnnotBtn.className = 'nav-act-btn';
        expAnnotBtn.textContent = t.actionAnnotate;
        expAnnotBtn.addEventListener('click', (e) => {
          e.stopPropagation?.();
          selectedIdx = i;
          annotatingItemId = item.id;
          annotatingDraft = '';
          renderModalResults();
        });

        const collapseBtn = document.createElement('button');
        collapseBtn.type = 'button';
        collapseBtn.className = 'nav-act-btn';
        collapseBtn.textContent = t.actionCollapse;
        collapseBtn.addEventListener('click', (e) => {
          e.stopPropagation?.();
          expandedItemId = null;
          renderModalResults();
        });

        expBtns.appendChild(copyBtn);
        if (canAnnotateSafe()) {
          expBtns.appendChild(expAnnotBtn);
        }
        expBtns.appendChild(collapseBtn);
        expHead.appendChild(expLabel);
        expHead.appendChild(expBtns);

        const expBody = document.createElement('div');
        expBody.className = 'nav-expanded-body';
        appendHighlightedText(expBody, item.text || (item.urls?.[0] ?? ''), searchQuery);

        expBox.appendChild(expHead);
        expBox.appendChild(expBody);
        card.appendChild(expBox);
      }

      const urlList = Array.isArray(item.urls) ? item.urls.slice(0, 3) : [];
      const attList = Array.isArray(item.attachments) ? item.attachments.slice(0, 4) : [];
      if (urlList.length > 0 || attList.length > 0) {
        const chipsRow = document.createElement('div');
        chipsRow.className = 'nav-chips-row';
        for (const u of urlList) {
          const uBtn = document.createElement('button');
          uBtn.type = 'button';
          uBtn.className = 'nav-link-chip';
          uBtn.textContent = u.replace(/^https?:\/\//i, '');
          uBtn.setAttribute('title', u);
          uBtn.addEventListener('click', async (e) => {
            e.stopPropagation?.();
            const copied = await copyText(u);
            showToast(copied ? t.toastCopiedUrl : t.toastCopyFailed, true);
          });
          chipsRow.appendChild(uBtn);
        }
        for (const att of attList) {
          const attName = typeof att === 'string' ? att : att?.name;
          if (!attName) continue;
          const aSpan = document.createElement('span');
          aSpan.className = 'nav-att-chip';
          aSpan.textContent = attName;
          chipsRow.appendChild(aSpan);
        }
        card.appendChild(chipsRow);
      }

      if (annotatingItemId === item.id) {
        const inlineBox = document.createElement('div');
        inlineBox.className = 'nav-inline-annot';

        const inlineInput = document.createElement('input');
        inlineInput.type = 'text';
        inlineInput.className = 'nav-inline-input';
        inlineInput.setAttribute('placeholder', t.annotPlaceholder);
        inlineInput.value = annotatingDraft;
        inlineInput.addEventListener('input', () => {
          annotatingDraft = String(inlineInput.value || '');
        });
        inlineInput.addEventListener('keydown', (e) => {
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault?.();
            e.stopPropagation?.();
            submitInlineAnnotation(item, inlineInput.value);
          } else if (e.key === 'Escape') {
            e.preventDefault?.();
            e.stopPropagation?.();
            annotatingItemId = null;
            annotatingDraft = '';
            renderModalResults();
            modalInput?.focus?.();
          }
        });

        const submitBtn = document.createElement('button');
        submitBtn.type = 'button';
        submitBtn.className = 'nav-inline-submit';
        submitBtn.textContent = t.actionAddNote;
        submitBtn.addEventListener('click', (e) => {
          e.stopPropagation?.();
          submitInlineAnnotation(item, inlineInput.value);
        });

        inlineBox.appendChild(inlineInput);
        inlineBox.appendChild(submitBtn);
        card.appendChild(inlineBox);

        setTimeout(() => {
          if (modalOpen && annotatingItemId === item.id) {
            inlineInput.focus?.();
          }
        }, 0);
      }

      resultsEl.appendChild(card);
    }

    if (visibleResults.length > maxRender) {
      const remaining = visibleResults.length - maxRender;
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'nav-load-more';
      moreBtn.textContent = t.loadMore(remaining);
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation?.();
        renderedLimit += PAGE_SIZE;
        renderModalResults();
      });
      resultsEl.appendChild(moreBtn);
    }
    resultsEl.scrollTop = prevScrollTop;
  }

  function updateSelectedCardVisual({ scrollIntoView = false } = {}) {
    if (!resultsEl || !resultsEl.children) return;
    const children = resultsEl.children;
    let cardIdx = 0;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (!child.classList?.contains?.('nav-item')) continue;
      const active = cardIdx === selectedIdx;
      cardIdx += 1;
      child.classList?.toggle?.('is-selected', active);
      if (active && scrollIntoView === true) {
        child.scrollIntoView?.({ block: 'nearest' });
      }
    }
  }

  async function executePrimaryAction(item) {
    if (!item) return;
    if (activeTab === 'current') {
      await locateItemWithScrollAndFallback(item, searchQuery, { focusFilter: activeFilter });
    } else if (onOpenConversation && item.convId) {
      const t = getTextLabels();
      let opened = false;
      try {
        const res = await onOpenConversation(item);
        opened = res === true || res?.navigated === true;
      } catch {
        opened = false;
      }
      if (opened) {
        showToast(t.toastOpenedConv, false);
        closeSearch();
        return;
      }
      const copyPayload = item.text || (item.urls?.[0] ?? '');
      const copied = await copyText(copyPayload);
      showToast(copied ? t.toastOpenFallbackCopied : t.toastCopyFailed, true);
    } else {
      const copyPayload = item.text || (item.urls?.[0] ?? '');
      const copied = await copyText(copyPayload);
      const t = getTextLabels();
      showToast(copied ? t.toastCopiedText : t.toastCopyFailed, true);
    }
  }

  function onModalInputKeyDown(e) {
    if (!modalOpen) return;
    if (recordingShortcut) return;
    if (e.isComposing || e.keyCode === 229) return;
    const maxRender = Math.min(visibleResults.length, renderedLimit);
    if (e.key === 'ArrowDown') {
      e.preventDefault?.();
      if (maxRender > 0) {
        selectedIdx = Math.min(maxRender - 1, selectedIdx + 1);
        updateSelectedCardVisual({ scrollIntoView: true });
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault?.();
      if (maxRender > 0) {
        selectedIdx = Math.max(0, Math.min(selectedIdx, maxRender - 1) - 1);
        updateSelectedCardVisual({ scrollIntoView: true });
      }
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      if (!canAnnotateSafe()) return;
      e.preventDefault?.();
      const target = visibleResults[selectedIdx];
      if (target) {
        annotatingItemId = annotatingItemId === target.id ? null : target.id;
        annotatingDraft = '';
        renderModalResults();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault?.();
      executePrimaryAction(visibleResults[selectedIdx]);
    } else if (e.key === 'Escape') {
      e.preventDefault?.();
      if (annotatingItemId) {
        annotatingItemId = null;
        annotatingDraft = '';
        renderModalResults();
      } else {
        clearKeywordHighlights();
        closeSearch();
      }
    }
  }

  function onGlobalKeyDown(e) {
    if (!enabled || !mounted) return;
    if (e.isComposing || e.keyCode === 229) return;

    // 快捷键录制模式优先拦截按键
    if (modalOpen && recordingShortcut) {
      e.preventDefault?.();
      e.stopPropagation?.();
      if (e.key === 'Escape') {
        recordingShortcut = false;
        updateShortcutButtonText();
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        currentShortcut = shortcutStore.reset();
        recordingShortcut = false;
        updateShortcutButtonText();
        showToast(getTextLabels().toastShortcutReset(formatShortcutLabelSafe(currentShortcut)), true);
        return;
      }
      const keyLower = String(e.key || '').toLowerCase();
      const isModifierOnly =
        keyLower === 'meta' ||
        keyLower === 'control' ||
        keyLower === 'ctrl' ||
        keyLower === 'alt' ||
        keyLower === 'option' ||
        keyLower === 'shift' ||
        keyLower === 'capslock';
      if (isModifierOnly) return;

      const normalized =
        typeof normalizeShortcutEvent === 'function' ? normalizeShortcutEvent(e) : null;
      if (!normalized) {
        showToast(getTextLabels().toastShortcutNeedMod, true);
        return;
      }
      const saved = shortcutStore.set(normalized);
      if (saved) {
        currentShortcut = saved;
        recordingShortcut = false;
        updateShortcutButtonText();
        showToast(getTextLabels().toastShortcutSaved(formatShortcutLabelSafe(currentShortcut)), true);
      }
      return;
    }

    currentShortcut = shortcutStore.get();
    const matchedShortcut =
      typeof matchesShortcutEvent === 'function'
        ? matchesShortcutEvent(e, currentShortcut)
        : (e.metaKey || e.ctrlKey) && e.shiftKey && String(e.key || '').toLowerCase() === 'k';
    if (matchedShortcut) {
      e.preventDefault?.();
      e.stopPropagation?.();
      if (modalOpen) closeSearch();
      else openSearch('current');
      return;
    }
    if (e.key === 'Escape') {
      if (triggerMenuOpen) {
        e.preventDefault?.();
        closeTriggerMenu();
        return;
      }
      if (modalOpen) {
        e.preventDefault?.();
        if (annotatingItemId) {
          annotatingItemId = null;
          annotatingDraft = '';
          renderModalResults();
          modalInput?.focus?.();
        } else {
          clearKeywordHighlights();
          closeSearch();
        }
      } else {
        clearKeywordHighlights();
      }
    }
  }

  function onGlobalMouseMove(e) {
    if (!enabled || !railVisible || !mounted || !railRoot) return;
    let hideByAnnot = false;
    try {
      hideByAnnot = Boolean(isAnnotatorPanelOpen?.());
    } catch {
      hideByAnnot = false;
    }
    if (hideByAnnot) {
      cancelRailHide();
      setRailRevealed(false);
      return;
    }
    const vw = Number(window.innerWidth) || 0;
    const clientX = Number(e?.clientX);
    if (!(vw > 0) || !Number.isFinite(clientX)) return;
    const inEdge = vw - clientX <= EDGE_REVEAL_PX;
    isPointerInEdge = inEdge;
    if (inEdge || isPointerOverRail) {
      cancelRailHide();
      setRailRevealed(true);
    } else if (isRailRevealed) {
      scheduleRailHide();
    }
  }

  function onViewportScroll() {
    if (!enabled || !mounted) return;
    if (scrollRaf) return;
    const schedule =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (cb) => setTimeout(cb, 32);
    scrollRaf = schedule(() => {
      scrollRaf = null;
      const nextIdx = computeActiveUserIndex();
      if (nextIdx !== activeUserIndex) {
        activeUserIndex = nextIdx;
        updateActiveTickVisual();
      }
      if (hasActiveHighlights()) {
        renderHighlightOverlayRects();
      }
    });
  }

  function onWindowFocus() {
    if (!enabled || !mounted) return;
    syncLayout();
  }

  function onVisibilityChange() {
    if (!enabled || !mounted) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    syncLayout();
  }

  function onViewportResize() {
    if (!enabled || !mounted) return;
    syncLayout();
    onViewportScroll();
    if (hasActiveHighlights()) {
      renderHighlightOverlayRects();
    }
  }

  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (!mounted) return;
      clearHistoryIfConversationChanged(resolveConversationId(), resolveActiveScrollHost());
      mountFooterTrigger();
      collectCurrentMessages();
      activeUserIndex = computeActiveUserIndex();
      renderRail();
      if (modalOpen && activeTab === 'current' && !locatingItemId && !annotatingItemId) {
        renderModalResults();
      }
    }, 140);
  }

  function openSearch(tab = 'current') {
    if (!enabled) return;
    closeTriggerMenu();
    if (!mounted) start();
    if (!modalRoot) return;
    clearHistoryIfConversationChanged();
    currentShortcut = shortcutStore.get();
    recordingShortcut = false;
    collectCurrentMessages();
    syncTheme();
    updateLocalizedStaticTexts();
    modalOpen = true;
    activeTab = tab === 'history' ? 'history' : 'current';
    annotatingItemId = null;
    annotatingDraft = '';
    stashedAnnotationDraft = null;
    expandedItemId = null;
    locatingItemId = null;
    selectedIdx = 0;
    renderedLimit = PAGE_SIZE;
    lastModalScrollAt = 0;
    lastModalPointerX = null;
    lastModalPointerY = null;
    tabCurrentBtn?.classList?.toggle?.('is-active', activeTab === 'current');
    tabHistoryBtn?.classList?.toggle?.('is-active', activeTab === 'history');
    updateHistoryMeta();
    renderFilters();
    renderModalResults();
    modalRoot.classList?.add?.('is-open');
    setTimeout(() => {
      if (modalOpen) modalInput?.focus?.();
    }, 0);
  }

  function closeSearch() {
    if (!modalOpen) return;
    modalOpen = false;
    locatingItemId = null;
    annotatingItemId = null;
    annotatingDraft = '';
    stashedAnnotationDraft = null;
    expandedItemId = null;
    recordingShortcut = false;
    lastModalScrollAt = 0;
    lastModalPointerX = null;
    lastModalPointerY = null;
    lastModalRenderKey = '';
    lastModalFilterKey = '';
    cancelPendingScrollSteps();
    updateShortcutButtonText();
    modalRoot?.classList?.remove?.('is-open');
  }

  function normalizeArchiveItem(it, i, fallbackPrefix) {
    const text = String(it.text ?? '');
    const urls = Array.isArray(it.urls)
      ? it.urls.filter((u) => typeof u === 'string' && u)
      : typeof extractUrlsFromText === 'function'
        ? extractUrlsFromText(text, 10)
        : [];
    const attachments = Array.isArray(it.attachments) ? it.attachments : [];
    const rawIdx = Number(it.idx);
    return {
      id: String(it.id || `${fallbackPrefix}-${i}`),
      idx: Number.isFinite(rawIdx) ? rawIdx : i,
      role: it.role === 'user' ? 'user' : 'assistant',
      text,
      urls,
      attachments,
      timestampMs: Number.isFinite(Number(it.timestampMs)) ? Number(it.timestampMs) : null,
      beforeCompact: Boolean(it.beforeCompact),
    };
  }

  function updateProjectHistory(payload) {
    if (!payload || typeof payload !== 'object') return false;
    const convChanged = clearHistoryIfConversationChanged();

    // 同步当前会话的 SQLite 完整历史（含压缩前未渲染消息）
    if (payload.current && typeof payload.current === 'object') {
      const cur = payload.current;
      let shouldRefreshCurrent = true;
      if (cur.unchanged === true) {
        const prevRev = currentHistoryState.revision;
        const prevCount = currentHistoryState.itemCount;
        const prevCompacted = currentHistoryState.compactedCount;
        const prevStatus = currentHistoryState.status;
        if (typeof cur.revision === 'string') currentHistoryState.revision = cur.revision;
        if (cur.itemCount !== undefined && cur.itemCount !== null && Number.isFinite(Number(cur.itemCount))) {
          currentHistoryState.itemCount = Number(cur.itemCount);
        }
        if (cur.compactedCount !== undefined && cur.compactedCount !== null && Number.isFinite(Number(cur.compactedCount))) {
          currentHistoryState.compactedCount = Number(cur.compactedCount);
        }
        if (typeof cur.status === 'string') currentHistoryState.status = cur.status;
        const metaChanged =
          convChanged ||
          currentHistoryState.revision !== prevRev ||
          currentHistoryState.itemCount !== prevCount ||
          currentHistoryState.compactedCount !== prevCompacted ||
          currentHistoryState.status !== prevStatus;
        const railNeedsFill =
          railTickElements.length === 0 &&
          (userNodes.length > 0 || currentHistoryState.itemCount > 0 || currentHistoryState.items.length > 0);
        shouldRefreshCurrent = metaChanged || railNeedsFill;
      } else {
        const rawCurItems = Array.isArray(cur.items) ? cur.items : [];
        const normalizedCur = [];
        for (let i = 0; i < rawCurItems.length; i += 1) {
          const it = rawCurItems[i];
          if (!it || typeof it !== 'object') continue;
          normalizedCur.push(normalizeArchiveItem(it, i, 'cur'));
        }
        normalizedCur.sort((a, b) => a.idx - b.idx);
        currentHistoryState = {
          revision: typeof cur.revision === 'string' ? cur.revision : currentHistoryState.revision,
          itemCount:
            cur.itemCount !== undefined && cur.itemCount !== null && Number.isFinite(Number(cur.itemCount))
              ? Number(cur.itemCount)
              : normalizedCur.length,
          compactedCount:
            cur.compactedCount !== undefined && cur.compactedCount !== null && Number.isFinite(Number(cur.compactedCount))
              ? Number(cur.compactedCount)
              : normalizedCur.filter((m) => m.beforeCompact).length,
          items: normalizedCur,
          status: typeof cur.status === 'string' ? cur.status : normalizedCur.length > 0 ? 'ok' : 'empty',
        };
      }
      if (mounted && shouldRefreshCurrent) {
        collectCurrentMessages();
        renderRail();
        if (modalOpen && activeTab === 'current') {
          renderModalResults();
        }
      }
    }

    if (payload.unchanged === true) {
      if (typeof payload.revision === 'string') historyState.revision = payload.revision;
      if (typeof payload.projectLabel === 'string') historyState.projectLabel = payload.projectLabel;
      const rawCount = payload.itemCount ?? payload.totalCount;
      if (rawCount !== undefined && rawCount !== null && rawCount !== '' && Number.isFinite(Number(rawCount))) {
        historyState.totalCount = Number(rawCount);
      }
      if (typeof payload.status === 'string') historyState.status = payload.status;
      updateHistoryMeta();
      return true;
    }

    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const normalized = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      const it = rawItems[i];
      if (!it || typeof it !== 'object') continue;
      const text = String(it.text ?? '');
      const urls = Array.isArray(it.urls)
        ? it.urls.filter((u) => typeof u === 'string' && u)
        : typeof extractUrlsFromText === 'function'
          ? extractUrlsFromText(text, 10)
          : [];
      const attachments = Array.isArray(it.attachments) ? it.attachments : [];
      normalized.push({
        id: String(it.id || `hist-${i}`),
        role: it.role === 'user' ? 'user' : 'assistant',
        text,
        convId: String(it.conversationId || it.convId || ''),
        convTitle: String(it.convTitle || ''),
        branch: String(it.branch || ''),
        timestampMs: Number.isFinite(Number(it.timestampMs)) ? Number(it.timestampMs) : null,
        urls,
        attachments,
      });
    }

    const rawTotalCount = payload.itemCount ?? payload.totalCount;
    historyState = {
      revision: typeof payload.revision === 'string' ? payload.revision : historyState.revision,
      projectLabel: typeof payload.projectLabel === 'string' ? payload.projectLabel : '',
      totalCount:
        rawTotalCount !== undefined && rawTotalCount !== null && rawTotalCount !== '' && Number.isFinite(Number(rawTotalCount))
          ? Number(rawTotalCount)
          : normalized.length,
      items: normalized,
      status: typeof payload.status === 'string' ? payload.status : 'ready',
    };
    updateHistoryMeta();
    if (modalOpen && activeTab === 'history') {
      renderModalResults();
    }
    return true;
  }

  function getHistoryRevision() {
    return historyState.revision || '';
  }

  function getCurrentHistoryRevision() {
    return currentHistoryState.revision || '';
  }

  function onDomMutations(mutations) {
    if (!mounted || !enabled) return;
    if (!Array.isArray(mutations) || mutations.length === 0) return;
    let relevant = false;
    for (const m of mutations) {
      const target = m.target;
      if (target?.closest?.(`[data-ag-zh-ui="1"], [${FINDER_UI_ATTR}="1"]`)) continue;
      if (m.type === 'childList' || m.type === 'attributes') {
        relevant = true;
        break;
      }
    }
    if (!relevant) return;
    if (clearHistoryIfConversationChanged()) {
      mountFooterTrigger();
    }
    scheduleRefresh();
  }

  function setEnabled(next) {
    enabled = Boolean(next);
    if (!enabled) {
      closeTriggerMenu();
      closeSearch();
      hidePreview();
      cancelRailHide();
      isPointerInEdge = false;
      isPointerOverRail = false;
      setRailRevealed(false);
    } else if (mounted) {
      collectCurrentMessages();
      renderRail();
    }
    if (triggerBtn) {
      triggerBtn.style.display = enabled ? 'inline-flex' : 'none';
    }
    syncLayout();
    if (isPointerOverRail && lastRailPointerY !== null) {
      updateRailDockWave(lastRailPointerY);
    } else {
      resetRailDockWave(true);
    }
  }

  function setLang(nextLang) {
    const normalized = nextLang === 'en' ? 'en' : 'zh';
    if (normalized === lang) return;
    lang = normalized;
    lastRailRenderKey = '';
    railBaseMetrics = null;
    updateLocalizedStaticTexts();
    renderFilters();
    if (modalOpen) renderModalResults();
    renderRail();
  }

  function start() {
    if (mounted || !isDesktopTopWindow()) return;
    mounted = true;
    triggerDocked = loadTriggerPref(DOCKED_STORAGE_KEY) !== '0';
    floatingPos = parseStoredFloatingPos(loadTriggerPref(POS_STORAGE_KEY));
    dockOrder = loadInitialDockOrder();
    lastConvId = resolveConversationId();
    lastScrollHost = resolveActiveScrollHost();
    mountDom();
    collectCurrentMessages();
    activeUserIndex = computeActiveUserIndex();
    renderRail();

    window.addEventListener?.('scroll', onViewportScroll, true);
    window.addEventListener?.('resize', onViewportResize);
    window.addEventListener?.('focus', onWindowFocus);
    document.addEventListener?.('visibilitychange', onVisibilityChange);
    document.addEventListener?.('keydown', onGlobalKeyDown, true);
    document.addEventListener?.('mousemove', onGlobalMouseMove, true);
    triggerMenuOutsideHandler = (e) => {
      if (!triggerMenuOpen) return;
      const t = e?.target;
      if (
        triggerMenuHost &&
        (t === triggerMenuHost || triggerMenuHost.contains?.(t) || e?.composedPath?.()?.includes?.(triggerMenuHost))
      ) {
        return;
      }
      if (
        triggerBtn &&
        (t === triggerBtn || triggerBtn.contains?.(t) || e?.composedPath?.()?.includes?.(triggerBtn))
      ) {
        return;
      }
      closeTriggerMenu();
    };
    triggerMenuResizeHandler = () => {
      if (triggerMenuOpen) positionTriggerMenu();
    };
    triggerStorageHandler = (e) => {
      if (!e || !e.key) return;
      if (e.key === DOCKED_STORAGE_KEY) {
        const nextDocked = e.newValue !== '0';
        if (nextDocked !== triggerDocked) {
          triggerDocked = nextDocked;
          mountFooterTrigger();
        }
      } else if (e.key === POS_STORAGE_KEY) {
        const parsed = parseStoredFloatingPos(e.newValue);
        if (parsed) {
          floatingPos = parsed;
          if (!triggerDocked && triggerBtn && !triggerDragging) {
            applyFloatingTriggerLayout(parsed);
          }
        }
      } else if (e.key === DOCK_ORDER_STORAGE_KEY) {
        let nextOrder;
        if (e.newValue !== null && e.newValue !== undefined && e.newValue !== '') {
          nextOrder = normalizeDockOrder(e.newValue);
        } else {
          const legacy = loadTriggerPref(LEGACY_DOCK_ORDER_KEY);
          nextOrder = legacy !== null && legacy !== '' ? normalizeDockOrder(legacy) : [...DEFAULT_DOCK_ORDER];
        }
        if (nextOrder.join(',') !== dockOrder.join(',')) {
          dockOrder = nextOrder;
          syncDockOrder();
        }
      } else if (e.key === LEGACY_DOCK_ORDER_KEY) {
        const primary = loadTriggerPref(DOCK_ORDER_STORAGE_KEY);
        if (primary === null || primary === '') {
          const nextOrder =
            e.newValue !== null && e.newValue !== undefined && e.newValue !== ''
              ? normalizeDockOrder(e.newValue)
              : [...DEFAULT_DOCK_ORDER];
          if (nextOrder.join(',') !== dockOrder.join(',')) {
            dockOrder = nextOrder;
            syncDockOrder();
          }
        }
      }
    };
    triggerDockSyncHandler = (e) => {
      const detailOrder = e?.detail?.order;
      if (detailOrder !== undefined && detailOrder !== null) {
        dockOrder = normalizeDockOrder(detailOrder);
      } else {
        dockOrder = loadInitialDockOrder();
      }
      syncDockOrder();
    };
    document.addEventListener?.('pointerdown', triggerMenuOutsideHandler, true);
    window.addEventListener?.('resize', triggerMenuResizeHandler);
    window.addEventListener?.('storage', triggerStorageHandler);
    window.addEventListener?.(DOCK_SYNC_EVENT, triggerDockSyncHandler);
  }

  function cleanup() {
    if (scrollRaf) {
      try {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollRaf);
        else clearTimeout(scrollRaf);
      } catch {}
      scrollRaf = null;
    }
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    cancelRailHide();
    cancelRailBgAnim();
    cancelPendingScrollSteps();
    clearKeywordHighlights();
    clearFlash();

    try {
      window.removeEventListener?.('scroll', onViewportScroll, true);
      window.removeEventListener?.('resize', onViewportResize);
      window.removeEventListener?.('focus', onWindowFocus);
      document.removeEventListener?.('visibilitychange', onVisibilityChange);
      document.removeEventListener?.('keydown', onGlobalKeyDown, true);
      document.removeEventListener?.('mousemove', onGlobalMouseMove, true);
      if (triggerMenuOutsideHandler) {
        document.removeEventListener?.('pointerdown', triggerMenuOutsideHandler, true);
      }
      if (triggerMenuResizeHandler) {
        window.removeEventListener?.('resize', triggerMenuResizeHandler);
      }
      if (triggerStorageHandler) {
        window.removeEventListener?.('storage', triggerStorageHandler);
      }
      if (triggerDockSyncHandler) {
        window.removeEventListener?.(DOCK_SYNC_EVENT, triggerDockSyncHandler);
      }
      if (triggerDragCleanup) {
        triggerDragCleanup();
      }
      if (triggerBtn && triggerContextMenuHandler) {
        triggerBtn.removeEventListener?.('contextmenu', triggerContextMenuHandler);
      }
      if (railTicksEl && railTicksScrollHandler) {
        railTicksEl.removeEventListener?.('scroll', railTicksScrollHandler);
      }
      if (railRoot && railRootMouseMoveHandler) {
        railRoot.removeEventListener?.('mousemove', railRootMouseMoveHandler);
      }
      if (resultsEl && resultsScrollHandler) {
        resultsEl.removeEventListener?.('scroll', resultsScrollHandler);
      }
    } catch {}
    railTicksScrollHandler = null;
    railRootMouseMoveHandler = null;
    resultsScrollHandler = null;
    triggerContextMenuHandler = null;
    triggerMenuOutsideHandler = null;
    triggerMenuResizeHandler = null;
    triggerStorageHandler = null;
    triggerDockSyncHandler = null;
    triggerDragCleanup = null;
    triggerDragging = false;
    isTriggerCurrentlyDocked = false;
    floatingPos = null;
    lastModalScrollAt = 0;
    lastModalPointerX = null;
    lastModalPointerY = null;
    lastModalRenderKey = '';
    lastModalFilterKey = '';
    lastRailPointerY = null;
    lastRailRenderKey = '';
    railBaseMetrics = null;
    activeDockPeakIdx = -1;
    bgBulgeCur = 0;
    bgBulgeTarget = 0;
    bgCyCur = null;
    bgCyTarget = null;

    try {
      document.documentElement?.removeAttribute?.(DARK_ROOT_ATTR);
      document.documentElement?.removeAttribute?.(THEME_ROOT_ATTR);
      railHost?.remove?.();
      modalHost?.remove?.();
      triggerMenuHost?.remove?.();
      triggerBtn?.remove?.();
      dockSlotIndicator?.remove?.();
      hlLayerEl?.remove?.();
      styleEl?.remove?.();
    } catch {}
    dockSlotIndicator = null;

    mounted = false;
    modalOpen = false;
    recordingShortcut = false;
    expandedItemId = null;
    locatingItemId = null;
    isRailRevealed = false;
    isPointerInEdge = false;
    isPointerOverRail = false;
    railHost = null;
    railShadow = null;
    railRoot = null;
    railBgSvg = null;
    railBgPath = null;
    railSearchBtn = null;
    railTicksEl = null;
    railDividerEl = null;
    railBottomBtn = null;
    previewEl = null;
    toastEl = null;
    triggerBtn = null;
    triggerLabelEl = null;
    triggerFooter = null;
    hlLayerEl = null;
    modalHost = null;
    modalShadow = null;
    modalRoot = null;
    modalBackdrop = null;
    modalInput = null;
    tabCurrentBtn = null;
    tabHistoryBtn = null;
    historyMetaEl = null;
    compactBadgeEl = null;
    filterWrap = null;
    starOnlyBtn = null;
    resultsEl = null;
    themeBtn = null;
    langBtn = null;
    shortcutBtn = null;
    modalToastEl = null;
    triggerMenuHost = null;
    triggerMenuShadow = null;
    triggerMenuRoot = null;
    triggerMenuThemeVal = null;
    triggerMenuLangVal = null;
    triggerMenuRailTrack = null;
    triggerMenuRailKnob = null;
    triggerMenuOpen = false;
    styleEl = null;
    railTickElements = [];
    currentMessages = [];
    userNodes = [];
    visibleResults = [];
    annotatingItemId = null;
    annotatingDraft = '';
    stashedAnnotationDraft = null;
    lastConvId = '__default__';
    lastScrollHost = null;
  }

  return {
    start,
    setEnabled,
    setLang,
    setLangMode,
    setUiTheme,
    setRailVisible,
    syncTheme,
    syncLayout,
    onDomMutations,
    openSearch,
    closeSearch,
    openTriggerMenu,
    closeTriggerMenu,
    updateProjectHistory,
    getHistoryRevision,
    getCurrentHistoryRevision,
    getTriggerElement: () => (enabled && triggerBtn?.isConnected ? triggerBtn : null),
    cleanup,
  };
}
