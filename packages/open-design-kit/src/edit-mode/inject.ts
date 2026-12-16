/**
 * Adapted from nexu-io/open-design (Apache-2.0) for HiDesign Cloud Workspace.
 * Combines OpenDesign's manual DOM editing bridge + source patcher with
 * HiDesign's 0ms CSS Token Tweaks, Orthogonal View State & Theme Polarity Runtime,
 * Declarative State Slots, Cross-Page Nav/Store Bridge, DOM Comment Anchor
 * telemetry, and DrawOverlay region inspection runtime bridge.
 */
import {
  buildManualEditBridge,
  buildManualEditBridgeStyle,
  buildManualEditKeyboardGuard,
} from './bridge';

export interface InjectPreviewRuntimeOptions {
  editModeEnabled?: boolean;
  stateMode?: 'populated' | 'empty' | 'loading' | 'error' | 'dark';
  /** Orthogonal theme polarity override ('auto' | 'light' | 'dark') */
  themePolarity?: 'auto' | 'light' | 'dark';
  /** Effective rendered polarity ('light' | 'dark') for initial html theme attrs */
  effectiveTheme?: 'light' | 'dark';
  designTokensCss?: string;
  /** Optional explicit user Tweaks overrides (applied AFTER prototype <style>) */
  explicitTweaksCss?: string;
  filePath?: string;
  /** Initial cross-page query string (e.g. '?id=42') */
  initialQuery?: string;
  /** Initial cross-page hash fragment (e.g. '#details') */
  initialHash?: string;
  /** Initial sandbox-safe shared in-memory store snapshot */
  initialStore?: Record<string, unknown>;
  /** Optional strict parent origin for isolated preview-edge deployment */
  parentOrigin?: string;
  /** Skip redundant stampSourceIds pass when caller already stamped rawHtml */
  alreadyStamped?: boolean;
  /** Initial state of iframe->parent collaborator pointer forwarding (defaults to true) */
  collabPointerTracking?: boolean;
  /** Active UI locale for runtime fallback state overlays and sandbox toasts (defaults to 'zh') */
  locale?: 'zh' | 'en';
}

export const INJECT_MANAGED_TOKEN_KEYS: readonly string[] = [
  '--bg',
  '--surface',
  '--surface-warm',
  '--surface-subtle',
  '--fg',
  '--fg-2',
  '--ink',
  '--muted',
  '--meta',
  '--border',
  '--border-soft',
  '--elev-ring',
  '--elev-raised',
  '--focus-ring',
  '--accent',
  '--accent-on',
  '--accent-hover',
  '--accent-active',
  '--radius',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--pad-scale',
  '--font-body',
  '--font-display',
] as const;

const HIDESIGN_TOKEN_ALIASES_STYLE = `<style data-od-sandbox-shim id="hidesign-token-aliases">
  /* Map standard OpenDesign tokens (--fg, --radius-md) into artifact semantic aliases
     BEFORE the prototype's own <style> so custom prototype :root declarations always win. */
  :root {
    --ink: var(--fg, #141413);
    --radius: var(--radius-md, 6px);
  }
</style>`;

const HIDESIGN_RUNTIME_BRIDGE_STYLE = `
<style data-od-sandbox-shim>
  /* Declarative-first business state slots: ONLY hide inactive slots so active slots keep their exact author display (flex/grid/block) */
  html:not([data-hidesign-state]) [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  html[data-hidesign-state="populated"] [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  html[data-hidesign-state="empty"][data-hidesign-state-native="true"] [data-hidesign-state-view]:not([data-hidesign-state-view="empty"]),
  html[data-hidesign-state="loading"][data-hidesign-state-native="true"] [data-hidesign-state-view]:not([data-hidesign-state-view="loading"]),
  html[data-hidesign-state="error"][data-hidesign-state-native="true"] [data-hidesign-state-view]:not([data-hidesign-state-view="error"]),
  html[data-hidesign-state="empty"][data-hidesign-state-native="false"] [data-hidesign-state-view],
  html[data-hidesign-state="loading"][data-hidesign-state-native="false"] [data-hidesign-state-view],
  html[data-hidesign-state="error"][data-hidesign-state-native="false"] [data-hidesign-state-view] {
    display: none !important;
  }

  /* In-place fallback: hides only [data-hidesign-main] (preserving header/nav/aside chrome) */
  html[data-hidesign-state="empty"][data-hidesign-state-native="false"] [data-hidesign-main],
  html[data-hidesign-state="loading"][data-hidesign-state-native="false"] [data-hidesign-main],
  html[data-hidesign-state="error"][data-hidesign-state-native="false"] [data-hidesign-main] {
    display: none !important;
  }

  /* Ensure explicit theme polarity sets browser scrollbars/form controls immediately on first paint */
  html[data-theme="dark"] { color-scheme: dark; }
  html[data-theme="light"] { color-scheme: light; }

  #hidesign-runtime-state-overlay {
    display: none;
    box-sizing: border-box;
    width: min(100%, 560px);
    align-self: flex-start;
    flex: 0 1 560px;
    margin: 48px auto;
    padding: 36px 28px;
    border-radius: var(--radius-lg, var(--radius, 12px));
    background: var(--surface, #ffffff);
    color: var(--fg, var(--ink, #18181b));
    border: 1px solid var(--border, rgba(24, 24, 27, 0.1));
    box-shadow: var(--elev-raised, 0 1px 2px rgba(0, 0, 0, 0.04));
    font-family: var(--font-body, "PingFang SC", "Noto Sans SC", system-ui, -apple-system, sans-serif);
  }
  html[data-hidesign-state="empty"][data-hidesign-state-native="false"] #hidesign-runtime-state-overlay,
  html[data-hidesign-state="loading"][data-hidesign-state-native="false"] #hidesign-runtime-state-overlay,
  html[data-hidesign-state="error"][data-hidesign-state-native="false"] #hidesign-runtime-state-overlay {
    display: block !important;
  }

  @keyframes hidesign-shimmer {
    0% { background-position: 200% 0; }
    100% { background-position: -200% 0; }
  }
  .hidesign-skel-bar {
    border-radius: var(--radius-sm, 6px);
    background: linear-gradient(
      90deg,
      var(--surface-subtle, rgba(128, 128, 128, 0.1)) 25%,
      var(--border-soft, rgba(128, 128, 128, 0.2)) 50%,
      var(--surface-subtle, rgba(128, 128, 128, 0.1)) 75%
    );
    background-size: 200% 100%;
    animation: hidesign-shimmer 1.6s ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .hidesign-skel-bar { animation: none; }
  }

  html[data-hidesign-comment-mode="true"] body * {
    cursor: crosshair !important;
  }
  html[data-hidesign-comment-mode="true"] [data-hidesign-comment-hover="true"] {
    outline: 1.5px solid var(--fg, #141413) !important;
    outline-offset: 2px !important;
    background-color: rgba(20, 20, 19, 0.04) !important;
  }
</style>
`;

function buildHiDesignRuntimeBridgeScript(
  initialFilePath: string,
  parentOrigin: string,
  initialQuery: string,
  initialHash: string,
  initialStore: Record<string, unknown>,
  initialCollabPointerTracking = true,
  initialLocale: 'zh' | 'en' = 'zh'
): string {
  const safeFile = JSON.stringify(initialFilePath || 'index.html');
  const safeOrigin = JSON.stringify(parentOrigin || '*');
  const safeQuery = JSON.stringify(initialQuery || '');
  const safeHash = JSON.stringify(initialHash || '');
  const safeStore = JSON.stringify(initialStore || {}).replace(/</g, '\\u003c');
  const safeManagedKeys = JSON.stringify(INJECT_MANAGED_TOKEN_KEYS);
  const safeLocale = JSON.stringify(initialLocale === 'en' ? 'en' : 'zh');

  return `
<script data-od-sandbox-shim>
(function () {
  var ACTIVE_FILE = ${safeFile};
  var PARENT_ORIGIN = ${safeOrigin};
  var MANAGED_TOKEN_KEYS = ${safeManagedKeys};
  var currentLocale = ${safeLocale};

  function postParent(payload) {
    if (!window.parent || window.parent === window || typeof window.parent.postMessage !== 'function') {
      return;
    }
    try {
      window.parent.postMessage(payload, PARENT_ORIGIN);
    } catch (e) {
      try { window.parent.postMessage(payload, '*'); } catch (err) {}
    }
  }

  // Safely wrap History pushState/replaceState so sandboxed srcdoc prototypes never throw SecurityError
  try {
    if (window.history) {
      var origPush = window.history.pushState;
      var origReplace = window.history.replaceState;
      if (typeof origPush === 'function') {
        window.history.pushState = function () {
          try { return origPush.apply(window.history, arguments); } catch (e) { return undefined; }
        };
      }
      if (typeof origReplace === 'function') {
        window.history.replaceState = function () {
          try { return origReplace.apply(window.history, arguments); } catch (e) { return undefined; }
        };
      }
    }
  } catch (e) {}

  // Cross-page navigation & sandbox-safe in-memory store bridge (keeps allow-same-origin disabled)
  var navState = {
    screen: ACTIVE_FILE,
    query: ${safeQuery},
    hash: ${safeHash},
  };
  var sharedStore = ${safeStore};
  var storeListeners = [];

  function parseQueryToParams(q) {
    var out = {};
    if (!q || typeof q !== 'string') return out;
    var raw = q.charAt(0) === '?' ? q.slice(1) : q;
    if (!raw) return out;
    var parts = raw.split('&');
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      var eq = part.indexOf('=');
      var k = eq >= 0 ? part.slice(0, eq) : part;
      var v = eq >= 0 ? part.slice(eq + 1) : '';
      try {
        k = decodeURIComponent(k.replace(/\\+/g, ' '));
        v = decodeURIComponent(v.replace(/\\+/g, ' '));
      } catch (e) {}
      if (k) out[k] = v;
    }
    return out;
  }

  function serializeParamsToQuery(params) {
    if (!params || typeof params !== 'object') return '';
    var keys = Object.keys(params);
    var pairs = [];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var val = params[k];
      if (val === undefined || val === null || val === '') continue;
      pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(val)));
    }
    return pairs.length ? ('?' + pairs.join('&')) : '';
  }

  function parseLocalNavTarget(raw) {
    var str = String(raw || '').trim();
    if (!str || str.charAt(0) === '#' || /^(?:[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(str)) {
      return null;
    }
    var hash = '';
    var hashIdx = str.indexOf('#');
    if (hashIdx >= 0) {
      hash = str.slice(hashIdx);
      str = str.slice(0, hashIdx);
    }
    var query = '';
    var queryIdx = str.indexOf('?');
    if (queryIdx >= 0) {
      query = str.slice(queryIdx);
      str = str.slice(0, queryIdx);
    }
    var clean = str.trim();
    while (clean.indexOf('./') === 0 || clean.indexOf('/') === 0) {
      clean = clean.indexOf('./') === 0 ? clean.slice(2) : clean.slice(1);
    }
    if (!clean || clean.indexOf('..') >= 0) return null;
    if (/\\.htm$/i.test(clean)) clean = clean.slice(0, -4) + '.html';
    else if (!/\\.html$/i.test(clean)) {
      if (/\\.[a-z0-9]{1,8}$/i.test(clean)) return null;
      clean = clean + '.html';
    }
    return { targetScreen: clean, query: query, hash: hash, rawTarget: String(raw || '').trim() };
  }

  function dispatchCustom(name, detail) {
    try {
      if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
        window.dispatchEvent(new window.CustomEvent(name, { detail: detail }));
      }
    } catch (e) {}
  }

  function notifyStoreListeners(changedKey) {
    for (var i = 0; i < storeListeners.length; i++) {
      try { storeListeners[i](sharedStore, changedKey); } catch (e) {}
    }
    dispatchCustom('hidesign:storechange', { store: sharedStore, key: changedKey });
  }

  try {
    window.HiDesignNav = {
      go: function (target, params) {
        var parsed = parseLocalNavTarget(target);
        if (!parsed) return false;
        var extraQuery = params ? serializeParamsToQuery(params) : '';
        var finalQuery = extraQuery || parsed.query;
        postParent({
          type: 'HIDESIGN_NAVIGATE',
          targetScreen: parsed.targetScreen,
          query: finalQuery,
          hash: parsed.hash,
          rawTarget: parsed.rawTarget,
        });
        return true;
      },
      back: function () {
        postParent({ type: 'HIDESIGN_HISTORY_NAV', direction: 'back' });
      },
      forward: function () {
        postParent({ type: 'HIDESIGN_HISTORY_NAV', direction: 'forward' });
      },
      getCurrentScreen: function () {
        return navState.screen;
      },
      getQuery: function () {
        return navState.query;
      },
      getParams: function () {
        return parseQueryToParams(navState.query);
      },
      getHash: function () {
        return navState.hash;
      },
    };

    window.HiDesignStore = {
      get: function (key, fallback) {
        return Object.prototype.hasOwnProperty.call(sharedStore, key) ? sharedStore[key] : fallback;
      },
      set: function (key, value) {
        if (!key) return;
        sharedStore[key] = value;
        postParent({ type: 'HIDESIGN_STORE_SET', key: String(key), value: value });
        notifyStoreListeners(String(key));
      },
      getAll: function () {
        var copy = {};
        var keys = Object.keys(sharedStore);
        for (var i = 0; i < keys.length; i++) copy[keys[i]] = sharedStore[keys[i]];
        return copy;
      },
      clear: function () {
        sharedStore = {};
        postParent({ type: 'HIDESIGN_STORE_CLEAR' });
        notifyStoreListeners('*');
      },
      subscribe: function (fn) {
        if (typeof fn !== 'function') return function () {};
        storeListeners.push(fn);
        return function () {
          var idx = storeListeners.indexOf(fn);
          if (idx >= 0) storeListeners.splice(idx, 1);
        };
      },
    };
  } catch (e) {}

  // Surface uncaught prototype runtime errors to workspace for 1-click AI self-healing
  var reportedErrors = 0;
  function reportRuntimeError(msg, line) {
    if (reportedErrors >= 3) return;
    var text = String(msg || '').trim();
    if (!text || /ResizeObserver/i.test(text)) return;
    reportedErrors += 1;
    postParent({
      type: 'HIDESIGN_PREVIEW_RUNTIME_ERROR',
      filePath: ACTIVE_FILE,
      message: text.slice(0, 240),
      line: typeof line === 'number' ? line : undefined,
    });
  }
  window.addEventListener('error', function (ev) {
    if (ev && ev.message) reportRuntimeError(ev.message, ev.lineno);
  });
  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev && ev.reason;
    reportRuntimeError(reason && reason.message ? reason.message : String(reason || 'Unhandled rejection'));
  });

  // Non-intrusive in-prototype toast helper for blocked external/fallback links & forms
  var toastTimer = 0;
  function showSandboxToast(msg) {
    if (!document.body) return;
    var el = document.getElementById('hidesign-sandbox-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'hidesign-sandbox-toast';
      el.setAttribute('data-od-sandbox-shim', 'true');
      el.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:2147483640;background:rgba(20,20,19,0.92);color:#fff;padding:7px 14px;border-radius:999px;font-size:12px;font-family:system-ui,-apple-system,sans-serif;pointer-events:none;box-shadow:0 8px 24px rgba(0,0,0,0.22);transition:opacity 180ms ease;opacity:0;';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = '1';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (el) el.style.opacity = '0';
    }, 2200);
  }

  // Fallback runtime stamping ONLY for dynamically JS-created nodes lacking source data-od-id
  function ensureStableIds() {
    var nodes = document.querySelectorAll('header, nav, main, section, article, aside, footer, h1, h2, h3, h4, h5, h6, p, span, a, button, img, li');
    var idx = 0;
    nodes.forEach(function (el) {
      if (el.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) return;
      if (!el.getAttribute('data-od-id')) {
        el.setAttribute('data-od-id', 'od-dyn-' + (++idx));
      }
    });
  }

  function findMainContentTarget() {
    var explicit = document.querySelector('[data-hidesign-main]');
    if (explicit) return explicit;
    var mainTag = document.querySelector('main');
    if (mainTag) {
      mainTag.setAttribute('data-hidesign-main', 'true');
      return mainTag;
    }
    if (!document.body) return null;
    // Preserve top-level navigation chrome (<header>, <nav>, <aside>) when picking fallback main container
    var children = document.body.children || [];
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (!child || child.id === 'hidesign-runtime-state-overlay') continue;
      if (child.getAttribute && (child.getAttribute('data-od-sandbox-shim') || child.getAttribute('data-od-edit-bridge'))) continue;
      var tag = (child.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'header' || tag === 'nav' || tag === 'aside' || tag === 'footer') continue;
      child.setAttribute('data-hidesign-main', 'true');
      return child;
    }
    var first = document.body.firstElementChild;
    if (first && first.id !== 'hidesign-runtime-state-overlay') {
      first.setAttribute('data-hidesign-main', 'true');
      return first;
    }
    return null;
  }

  function ensureMainWrapper() {
    var mainEl = findMainContentTarget();
    if (!document.getElementById('hidesign-runtime-state-overlay') && document.body) {
      var box = document.createElement('div');
      box.id = 'hidesign-runtime-state-overlay';
      box.setAttribute('data-od-sandbox-shim', 'true');
      if (mainEl && mainEl.parentNode && typeof mainEl.parentNode.insertBefore === 'function') {
        mainEl.parentNode.insertBefore(box, mainEl.nextSibling || null);
      } else {
        document.body.appendChild(box);
      }
    }
  }

  function normalizeStateMode(raw) {
    if (raw === 'empty' || raw === 'loading' || raw === 'error' || raw === 'populated') return raw;
    return 'populated';
  }

  function detectStateCapabilities() {
    var hasHook = typeof window.__HIDESIGN_SET_STATE__ === 'function';
    var hasEmpty = !!document.querySelector('[data-hidesign-state-view="empty"]');
    var hasLoading = !!document.querySelector('[data-hidesign-state-view="loading"]');
    var hasError = !!document.querySelector('[data-hidesign-state-view="error"]');
    return {
      nativeStates: {
        populated: true,
        empty: hasEmpty || hasHook,
        loading: hasLoading || hasHook,
        error: hasError || hasHook,
      },
      hasHook: hasHook,
    };
  }

  var currentViewState = normalizeStateMode(document.documentElement.getAttribute('data-hidesign-state'));

  function reportStateCapabilities() {
    var caps = detectStateCapabilities();
    var isNative = currentViewState === 'populated' || !!caps.nativeStates[currentViewState];
    postParent({
      type: 'HIDESIGN_STATE_CAPABILITIES',
      filePath: ACTIVE_FILE,
      nativeStates: caps.nativeStates,
      hasHook: caps.hasHook,
      activeState: currentViewState,
      activeIsNative: isNative,
    });
    return caps;
  }

  function buildFallbackMarkup(mode) {
    var isEn = currentLocale === 'en';
    if (mode === 'empty') {
      return (
        '<div style="display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px">' +
          '<div style="width:44px;height:44px;border-radius:12px;display:flex;align-items:center;justify-content:center;background:var(--surface-subtle,rgba(128,128,128,0.1));color:var(--muted,#6b7280)">' +
            '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>' +
          '</div>' +
          '<div style="font-size:11px;letter-spacing:0.04em;color:var(--muted,#6b7280);background:var(--surface-subtle,rgba(128,128,128,0.1));padding:2px 8px;border-radius:999px">' + (isEn ? 'Fallback Empty State' : '系统兜底空态预览') + '</div>' +
          '<h3 style="margin:2px 0 0;font-size:16px;font-weight:600;color:var(--fg,var(--ink,#18181b))">' + (isEn ? 'No Content on This Screen Yet' : '当前页面暂无内容') + '</h3>' +
          '<p style="margin:0;max-width:360px;font-size:13px;line-height:1.6;color:var(--muted,#6b7280)">' + (isEn ? 'This screen has not defined a native empty state yet. Review the layout proportions, or ask AI in the top banner to craft a domain-specific onboarding state.' : '当前页面尚未编写原生业务空态。可检查导航与主体留白比例，或在顶部提示条点击让 AI 补全贴合业务的冷启动引导。') + '</p>' +
          '<div style="margin-top:8px;display:flex;gap:8px">' +
            '<button data-hidesign-recover="populated" style="padding:8px 16px;border-radius:var(--radius-sm,var(--radius,8px));border:none;background:var(--accent,#18181b);color:var(--accent-on,#ffffff);font-size:12.5px;font-weight:500;cursor:pointer">' + (isEn ? 'Back to Populated' : '返回正常态') + '</button>' +
          '</div>' +
        '</div>'
      );
    }
    if (mode === 'loading') {
      return (
        '<div style="display:flex;flex-direction:column;gap:16px;text-align:left">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px">' +
            '<div class="hidesign-skel-bar" style="height:20px;width:42%"></div>' +
            '<div class="hidesign-skel-bar" style="height:28px;width:88px;border-radius:999px"></div>' +
          '</div>' +
          '<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px">' +
            '<div class="hidesign-skel-bar" style="height:68px"></div>' +
            '<div class="hidesign-skel-bar" style="height:68px"></div>' +
            '<div class="hidesign-skel-bar" style="height:68px"></div>' +
          '</div>' +
          '<div style="display:flex;flex-direction:column;gap:10px">' +
            '<div class="hidesign-skel-bar" style="height:54px;width:100%"></div>' +
            '<div class="hidesign-skel-bar" style="height:54px;width:100%"></div>' +
            '<div class="hidesign-skel-bar" style="height:14px;width:62%"></div>' +
          '</div>' +
          '<div style="display:flex;align-items:center;justify-content:space-between;padding-top:4px;font-size:12px;color:var(--muted,#6b7280)">' +
            '<span>' + (isEn ? 'Fallback Shimmer Preview' : '系统兜底加载骨架预览') + '</span>' +
            '<button data-hidesign-recover="populated" style="background:transparent;border:1px solid var(--border,rgba(128,128,128,0.24));color:var(--fg,var(--ink,#18181b));padding:4px 10px;border-radius:var(--radius-sm,6px);font-size:12px;cursor:pointer">' + (isEn ? 'Back to Populated' : '返回正常态') + '</button>' +
          '</div>' +
        '</div>'
      );
    }
    if (mode === 'error') {
      return (
        '<div style="display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px">' +
          '<div style="width:44px;height:44px;border-radius:12px;display:flex;align-items:center;justify-content:center;background:rgba(220,38,38,0.1);color:var(--danger,#dc2626)">' +
            '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>' +
          '</div>' +
          '<div style="font-size:11px;letter-spacing:0.04em;color:var(--danger,#dc2626);background:rgba(220,38,38,0.08);padding:2px 8px;border-radius:999px">' + (isEn ? 'Fallback Error State' : '系统兜底异常预览') + '</div>' +
          '<h3 style="margin:2px 0 0;font-size:16px;font-weight:600;color:var(--fg,var(--ink,#18181b))">' + (isEn ? 'Unable to Load Screen Data' : '数据加载暂时异常') + '</h3>' +
          '<p style="margin:0;max-width:360px;font-size:13px;line-height:1.6;color:var(--muted,#6b7280)">' + (isEn ? 'Request timed out or service is temporarily unavailable. Ask AI to implement a domain-matched error recovery flow.' : '网络请求超时或服务暂时不可用。当前为通用兜底异常卡片，可让 AI 补全符合业务语境的报错恢复流程。') + '</p>' +
          '<div style="margin-top:8px;display:flex;gap:8px">' +
            '<button data-hidesign-recover="populated" style="padding:8px 16px;border-radius:var(--radius-sm,var(--radius,8px));border:none;background:var(--accent,#18181b);color:var(--accent-on,#ffffff);font-size:12.5px;font-weight:500;cursor:pointer">' + (isEn ? 'Reload' : '重新加载') + '</button>' +
          '</div>' +
        '</div>'
      );
    }
    return '';
  }

  function renderStateOverlay(rawMode) {
    ensureMainWrapper();
    var prevMode = currentViewState;
    var mode = normalizeStateMode(rawMode);
    currentViewState = mode;

    var caps = detectStateCapabilities();
    var isNative = mode === 'populated' || !!caps.nativeStates[mode];
    document.documentElement.setAttribute('data-hidesign-state', mode);
    document.documentElement.setAttribute('data-hidesign-state-native', isNative ? 'true' : 'false');

    var box = document.getElementById('hidesign-runtime-state-overlay');
    if (box) {
      if (!isNative && mode !== 'populated') {
        box.innerHTML = buildFallbackMarkup(mode);
      } else {
        box.innerHTML = '';
      }
    }

    if (typeof window.__HIDESIGN_SET_STATE__ === 'function') {
      try { window.__HIDESIGN_SET_STATE__(mode); } catch (e) {}
    }
    dispatchCustom('hidesign:statechange', { mode: mode, prevMode: prevMode, isNative: isNative });
    reportStateCapabilities();
    scheduleAnchorSync(true);
  }

  function applyThemePolarityAttrs(polarity, effectivePolarity) {
    var docEl = document.documentElement;
    if (!docEl) return;
    if (polarity === 'light' || polarity === 'dark') {
      docEl.setAttribute('data-theme', polarity);
      docEl.setAttribute('data-mode', polarity);
      if (docEl.style) docEl.style.colorScheme = polarity;
      if (docEl.classList) {
        if (polarity === 'dark') docEl.classList.add('dark');
        else docEl.classList.remove('dark');
      }
    } else {
      if (typeof docEl.removeAttribute === 'function') {
        docEl.removeAttribute('data-theme');
        docEl.removeAttribute('data-mode');
      }
      if (docEl.style) docEl.style.colorScheme = '';
      if (docEl.classList) {
        if (effectivePolarity === 'dark') docEl.classList.add('dark');
        else docEl.classList.remove('dark');
      }
    }
    dispatchCustom('hidesign:themechange', {
      polarity: polarity || 'auto',
      effectivePolarity: effectivePolarity || (polarity === 'dark' ? 'dark' : 'light'),
    });
  }

  function buildElementSelector(el) {
    var tag = (el.tagName || 'div').toLowerCase();
    var id = el.getAttribute('id');
    if (id) return tag + '#' + id;
    var cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean)[0] : '';
    return cls ? (tag + '.' + cls) : tag;
  }

  var anchorTrackingEnabled = true;
  var anchorMetaCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;

  function readAnchorMeta(el, refreshMeta) {
    var elementId = el.getAttribute('data-od-id') || '';
    if (!refreshMeta && anchorMetaCache) {
      var cached = anchorMetaCache.get(el);
      if (cached && cached.elementId === elementId) {
        return cached;
      }
    }
    var selector = buildElementSelector(el);
    var txt = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 64);
    var tag = (el.tagName || 'div').toLowerCase();
    var meta = {
      elementId: elementId,
      selector: selector,
      label: txt ? ('<' + tag + '> ' + txt.slice(0, 32)) : ('<' + selector + '>'),
      text: txt,
      htmlHint: (el.outerHTML || '').slice(0, 140),
    };
    if (anchorMetaCache) anchorMetaCache.set(el, meta);
    return meta;
  }

  function collectAnchorSnapshots(refreshMeta) {
    var shouldRefresh = refreshMeta !== false;
    if (shouldRefresh) ensureStableIds();
    var vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
    var vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
    var nodes = document.querySelectorAll('[data-od-id]');
    var snapshots = [];
    for (var i = 0; i < nodes.length && snapshots.length < 900; i++) {
      var el = nodes[i];
      if (el.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) continue;
      var rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;
      var meta = readAnchorMeta(el, shouldRefresh);
      snapshots.push({
        filePath: ACTIVE_FILE,
        elementId: meta.elementId,
        selector: meta.selector,
        label: meta.label,
        text: meta.text,
        position: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        htmlHint: meta.htmlHint,
      });
    }
    postParent({
      type: 'HIDESIGN_ANCHOR_SNAPSHOTS',
      filePath: ACTIVE_FILE,
      viewport: { width: vw, height: vh },
      snapshots: snapshots,
    });
  }

  function findAnchorTargetElement(elementId, selector) {
    if (elementId && typeof elementId === 'string') {
      var byIdNodes = document.querySelectorAll('[data-od-id]');
      for (var i = 0; i < byIdNodes.length; i++) {
        var n = byIdNodes[i];
        if (
          n.getAttribute('data-od-id') === elementId &&
          !n.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')
        ) {
          return n;
        }
      }
    }
    if (selector && typeof selector === 'string') {
      try {
        var selNode = document.querySelector(selector);
        if (selNode && !selNode.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) {
          return selNode;
        }
      } catch (e) {}
    }
    return null;
  }

  function scrollElementIntoIframeView(target, behavior, alignStart) {
    if (!target || typeof target.getBoundingClientRect !== 'function') return false;
    var rawVh = window.innerHeight || document.documentElement.clientHeight || 0;
    var vh = Math.max(1, rawVh || 1);
    var parent = target.parentElement;
    while (parent && parent !== document.body && parent !== document.documentElement) {
      try {
        var cs = window.getComputedStyle(parent);
        var oy = cs ? cs.overflowY : '';
        if (
          (oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
          parent.scrollHeight > parent.clientHeight + 2 &&
          typeof parent.getBoundingClientRect === 'function'
        ) {
          var pRect = parent.getBoundingClientRect();
          var tRectInner = target.getBoundingClientRect();
          if (alignStart || tRectInner.top < pRect.top + 20 || tRectInner.top > pRect.bottom - 36) {
            var innerPad = alignStart ? 16 : Math.max(24, pRect.height * 0.32);
            var nextInnerTop = Math.max(
              0,
              parent.scrollTop + (tRectInner.top - pRect.top) - innerPad
            );
            if (typeof parent.scrollTo === 'function') {
              parent.scrollTo({ top: nextInnerTop, behavior: behavior });
            } else {
              parent.scrollTop = nextInnerTop;
            }
          }
        }
      } catch (e) {}
      parent = parent.parentElement;
    }

    var rect = target.getBoundingClientRect();
    if (alignStart || rect.top < 28 || rect.top > vh - 44) {
      var curY =
        window.scrollY ||
        window.pageYOffset ||
        (document.scrollingElement ? document.scrollingElement.scrollTop : 0) ||
        0;
      var topPad = alignStart ? 20 : Math.max(40, Math.min(180, vh * 0.3));
      var desiredTop = Math.max(0, curY + rect.top - topPad);
      try {
        window.scrollTo({ top: desiredTop, behavior: behavior });
      } catch (e) {
        window.scrollTo(0, desiredTop);
      }
    }
    return true;
  }

  function scrollIframeToCommentAnchor(msg) {
    ensureStableIds();
    var rawVh = window.innerHeight || document.documentElement.clientHeight || 0;
    var retries = (msg && typeof msg.__retryCount === 'number') ? msg.__retryCount : 0;
    if (rawVh < 24 && retries < 15 && typeof setTimeout === 'function') {
      setTimeout(function () {
        scrollIframeToCommentAnchor({
          filePath: msg && msg.filePath,
          elementId: msg && msg.elementId,
          selector: msg && msg.selector,
          yPct: msg && msg.yPct,
          behavior: msg && msg.behavior,
          __retryCount: retries + 1,
        });
      }, 24);
      return;
    }
    var vh = Math.max(1, rawVh || 1);
    var behavior = msg && msg.behavior === 'smooth' ? 'smooth' : 'instant';
    var target = findAnchorTargetElement(msg && msg.elementId, msg && msg.selector);
    if (target) {
      scrollElementIntoIframeView(target, behavior, false);
    } else if (msg && typeof msg.yPct === 'number' && isFinite(msg.yPct)) {
      var docEl = document.scrollingElement || document.documentElement || document.body;
      var totalH = docEl ? Math.max(vh, docEl.scrollHeight || vh) : vh;
      if (totalH > vh + 4) {
        var approxY = Math.max(0, (msg.yPct / 100) * totalH - vh * 0.35);
        try {
          window.scrollTo({ top: approxY, behavior: behavior });
        } catch (e) {
          window.scrollTo(0, approxY);
        }
      }
    }
    anchorTrackingEnabled = true;
    collectAnchorSnapshots(true);
    window.requestAnimationFrame(function () {
      collectAnchorSnapshots(false);
    });
  }

  var anchorTimer = 0;
  var anchorPendingRefreshMeta = false;
  function scheduleAnchorSync(refreshMeta) {
    if (!anchorTrackingEnabled) return;
    if (refreshMeta !== false) anchorPendingRefreshMeta = true;
    if (anchorTimer) return;
    anchorTimer = window.requestAnimationFrame(function () {
      anchorTimer = 0;
      var doRefresh = anchorPendingRefreshMeta;
      anchorPendingRefreshMeta = false;
      if (!anchorTrackingEnabled) return;
      collectAnchorSnapshots(doRefresh);
    });
  }

  function drawMarksOnCanvas(ctx, marks, vw, vh) {
    if (!Array.isArray(marks)) return;
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i];
      if (!m) continue;
      if (m.kind === 'box') {
        var bx = m.x * vw, by = m.y * vh, bw = m.width * vw, bh = m.height * vh;
        ctx.fillStyle = 'rgba(225, 29, 72, 0.12)';
        ctx.fillRect(bx, by, bw, bh);
        ctx.save();
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = '#e11d48';
        ctx.lineWidth = 2.5;
        ctx.strokeRect(bx, by, bw, bh);
        ctx.restore();
      } else if (m.kind === 'pen' && Array.isArray(m.points) && m.points.length > 1) {
        ctx.strokeStyle = '#e11d48';
        ctx.lineWidth = 3;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(m.points[0].x * vw, m.points[0].y * vh);
        for (var j = 1; j < m.points.length; j++) {
          ctx.lineTo(m.points[j].x * vw, m.points[j].y * vh);
        }
        ctx.stroke();
      } else if (m.kind === 'arrow') {
        var ax1 = m.x1 * vw, ay1 = m.y1 * vh, ax2 = m.x2 * vw, ay2 = m.y2 * vh;
        var ang = Math.atan2(ay2 - ay1, ax2 - ax1);
        var hLen = 13;
        ctx.strokeStyle = '#e11d48';
        ctx.fillStyle = '#e11d48';
        ctx.lineWidth = 2.75;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(ax1, ay1);
        ctx.lineTo(ax2, ay2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(ax2, ay2);
        ctx.lineTo(ax2 - hLen * Math.cos(ang - Math.PI / 6), ay2 - hLen * Math.sin(ang - Math.PI / 6));
        ctx.lineTo(ax2 - hLen * Math.cos(ang + Math.PI / 6), ay2 - hLen * Math.sin(ang + Math.PI / 6));
        ctx.closePath();
        ctx.fill();
      } else if (m.kind === 'text' && m.text) {
        var tx = m.x * vw, ty = m.y * vh;
        ctx.font = 'bold 13px sans-serif';
        var tw = ctx.measureText(m.text).width;
        ctx.fillStyle = '#141413';
        ctx.fillRect(tx, ty - 14, tw + 16, 24);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(m.text, tx + 8, ty + 2);
      }
    }
  }

  var VALID_XML_ATTR_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;
  var CSS_URL_FN_RE = /url\\(\\s*(['"]?)([^)'"]*)\\1\\s*\\)/gi;
  var CSS_IMPORT_RULE_RE = /@import\\s+(?:url\\([^)]*\\)|['"][^'"]*['"])[^;]*;/gi;
  var SNAPSHOT_INLINE_PROPS = [
    'display', 'position', 'top', 'right', 'bottom', 'left',
    'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height',
    'margin', 'padding', 'box-sizing',
    'flex', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'gap',
    'grid-template-columns', 'grid-template-rows',
    'background-color', 'background-image', 'background-size', 'background-position', 'background-repeat',
    'color', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-radius',
    'box-shadow', 'opacity', 'overflow', 'overflow-x', 'overflow-y',
    'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
    'text-align', 'text-decoration', 'text-transform', 'white-space',
    'transform', 'transform-origin', 'z-index', 'visibility',
    'fill', 'stroke', 'stroke-width'
  ];

  function sanitizeCssForForeignObject(cssText) {
    if (!cssText || typeof cssText !== 'string') return '';
    return cssText
      .replace(CSS_IMPORT_RULE_RE, '')
      .replace(CSS_URL_FN_RE, function (full, _q, rawTarget) {
        var target = (rawTarget || '').trim();
        if (!target || target.charAt(0) === '#' || /^data:/i.test(target)) {
          return full;
        }
        return 'none';
      });
  }

  function collectAccessibleStylesheetRules() {
    var chunks = [];
    var hasInaccessibleExternalSheet = false;
    var sheets = document.styleSheets;
    if (!sheets) return { css: '', hasInaccessibleExternalSheet: false };
    for (var i = 0; i < sheets.length; i++) {
      var sheet = sheets[i];
      if (!sheet) continue;
      var owner = sheet.ownerNode;
      if (owner && owner.nodeType === 1 && owner.getAttribute('data-od-edit-bridge') !== null) {
        continue;
      }
      try {
        var rules = sheet.cssRules;
        if (!rules) continue;
        // Capture external <link> sheets and runtime JS CSSOM sheets (e.g. Tailwind CDN insertRule)
        var isLinkOwner = owner && owner.tagName && owner.tagName.toLowerCase() === 'link';
        var isEmptyStyleOwner =
          owner &&
          owner.tagName &&
          owner.tagName.toLowerCase() === 'style' &&
          (!owner.textContent || owner.textContent.trim().length === 0) &&
          rules.length > 0;
        if (isLinkOwner || isEmptyStyleOwner) {
          var buf = [];
          for (var r = 0; r < rules.length; r++) {
            buf.push(rules[r].cssText);
          }
          if (buf.length > 0) {
            chunks.push(sanitizeCssForForeignObject(buf.join('\\n')));
          }
        }
      } catch (e) {
        hasInaccessibleExternalSheet = true;
      }
    }
    return { css: chunks.join('\\n'), hasInaccessibleExternalSheet: hasInaccessibleExternalSheet };
  }

  function syncLiveStateAndSanitizeClone(liveRoot, cloneRoot, inlineComputedFallback, vw, vh) {
    // 1. Strip all Comment nodes so "--" inside HTML comments never breaks XMLSerializer/SVG parser
    try {
      var walker = document.createTreeWalker(cloneRoot, 128 /* NodeFilter.SHOW_COMMENT */, null);
      var comments = [];
      var cNode;
      while ((cNode = walker.nextNode())) {
        comments.push(cNode);
      }
      for (var ci = 0; ci < comments.length; ci++) {
        if (comments[ci].parentNode) comments[ci].parentNode.removeChild(comments[ci]);
      }
    } catch (e) {}

    // 2. Pairwise sync live state (<canvas> bitmaps, form values, scroll offsets, Shadow DOM, optional computed styles)
    var liveEls = liveRoot.querySelectorAll('*');
    var cloneEls = cloneRoot.querySelectorAll('*');
    var count = Math.min(liveEls.length, cloneEls.length);
    var inlinedCount = 0;
    var scrollContainers = [];
    var shadowHosts = [];

    for (var i = 0; i < count; i++) {
      var liveEl = liveEls[i];
      var cloneEl = cloneEls[i];
      if (!liveEl || !cloneEl) continue;
      var tag = (liveEl.tagName || '').toLowerCase();
      if (!tag) continue;

      if (tag === 'canvas' && cloneEl.parentNode) {
        var cRect = liveEl.getBoundingClientRect();
        var replacement = document.createElement('img');
        var exportedData = '';
        try {
          if (liveEl.width > 0 && liveEl.height > 0) {
            exportedData = liveEl.toDataURL('image/png');
          }
        } catch (err) {
          exportedData = '';
        }
        if (exportedData && exportedData.indexOf('data:image/') === 0) {
          replacement.setAttribute('src', exportedData);
        } else {
          replacement.style.background = 'rgba(20,20,19,0.05)';
        }
        replacement.style.width = Math.max(1, Math.round(cRect.width || liveEl.width || 100)) + 'px';
        replacement.style.height = Math.max(1, Math.round(cRect.height || liveEl.height || 60)) + 'px';
        replacement.style.display = window.getComputedStyle(liveEl).display === 'inline' ? 'inline-block' : 'block';
        cloneEl.parentNode.replaceChild(replacement, cloneEl);
        continue;
      }

      if (tag === 'input') {
        var inType = (liveEl.getAttribute('type') || 'text').toLowerCase();
        if (inType === 'checkbox' || inType === 'radio') {
          if (liveEl.checked) cloneEl.setAttribute('checked', 'checked');
          else cloneEl.removeAttribute('checked');
        } else if (inType === 'password') {
          cloneEl.setAttribute('value', liveEl.value ? '••••••••' : '');
        } else if (typeof liveEl.value === 'string') {
          cloneEl.setAttribute('value', liveEl.value);
        }
      } else if (tag === 'textarea') {
        if (typeof liveEl.value === 'string') {
          cloneEl.textContent = liveEl.value;
        }
      } else if (tag === 'select') {
        var liveOpts = liveEl.options;
        var cloneOpts = cloneEl.querySelectorAll('option');
        if (liveOpts && cloneOpts.length === liveOpts.length) {
          for (var oi = 0; oi < liveOpts.length; oi++) {
            if (liveOpts[oi].selected) cloneOpts[oi].setAttribute('selected', 'selected');
            else cloneOpts[oi].removeAttribute('selected');
          }
        }
      }

      if (
        tag !== 'html' &&
        tag !== 'body' &&
        (liveEl.scrollTop > 0 || liveEl.scrollLeft > 0) &&
        cloneEl.childNodes.length > 0
      ) {
        scrollContainers.push({
          cloneEl: cloneEl,
          scrollTop: liveEl.scrollTop,
          scrollLeft: liveEl.scrollLeft,
        });
      }

      if (liveEl.shadowRoot && shadowHosts.length < 60) {
        shadowHosts.push({ liveEl: liveEl, cloneEl: cloneEl });
      }

      if (inlineComputedFallback && inlinedCount < 420 && tag !== 'style' && tag !== 'script' && tag !== 'head') {
        var r = liveEl.getBoundingClientRect();
        if (r.bottom >= -40 && r.top <= vh + 40 && r.right >= -40 && r.left <= vw + 40) {
          try {
            var comp = window.getComputedStyle(liveEl);
            var inlinePairs = [];
            for (var pi = 0; pi < SNAPSHOT_INLINE_PROPS.length; pi++) {
              var prop = SNAPSHOT_INLINE_PROPS[pi];
              var val = comp.getPropertyValue(prop);
              if (val) {
                inlinePairs.push(prop + ':' + sanitizeCssForForeignObject(val) + ';');
              }
            }
            if (inlinePairs.length > 0) {
              var prevStyle = sanitizeCssForForeignObject(cloneEl.getAttribute('style') || '');
              cloneEl.setAttribute('style', inlinePairs.join('') + prevStyle);
              inlinedCount++;
            }
          } catch (e) {}
        }
      }
    }

    for (var shi = 0; shi < shadowHosts.length; shi++) {
      var sh = shadowHosts[shi];
      try {
        var sr = sh.liveEl.shadowRoot;
        if (!sr) continue;
        var lightChildren = [];
        while (sh.cloneEl.firstChild) {
          lightChildren.push(sh.cloneEl.removeChild(sh.cloneEl.firstChild));
        }
        var shadowContainer = document.createElement('div');
        shadowContainer.setAttribute('data-od-shadow-flattened', 'true');
        for (var sni = 0; sni < sr.childNodes.length; sni++) {
          var sChild = sr.childNodes[sni];
          if (sChild.nodeType === 8) continue;
          var clonedShadowNode = sChild.cloneNode(true);
          if (
            clonedShadowNode.nodeType === 1 &&
            (clonedShadowNode.tagName || '').toLowerCase() === 'style' &&
            clonedShadowNode.textContent
          ) {
            clonedShadowNode.textContent = clonedShadowNode.textContent.replace(
              /:host(?:\\(([^)]*)\\))?/g,
              '[data-od-shadow-flattened="true"]$1'
            );
          }
          shadowContainer.appendChild(clonedShadowNode);
        }
        syncLiveStateAndSanitizeClone(sr, shadowContainer, true, vw, vh);
        var defaultSlot = shadowContainer.querySelector('slot:not([name])');
        if (defaultSlot && defaultSlot.parentNode) {
          for (var lci = 0; lci < lightChildren.length; lci++) {
            defaultSlot.parentNode.insertBefore(lightChildren[lci], defaultSlot);
          }
          defaultSlot.parentNode.removeChild(defaultSlot);
        }
        sh.cloneEl.appendChild(shadowContainer);
      } catch (e) {}
    }

    for (var sci = 0; sci < scrollContainers.length; sci++) {
      var sc = scrollContainers[sci];
      var wrap = document.createElement('div');
      wrap.setAttribute(
        'style',
        'transform:translate(' + (-Math.round(sc.scrollLeft)) + 'px,' + (-Math.round(sc.scrollTop)) + 'px);width:100%;'
      );
      while (sc.cloneEl.firstChild) {
        wrap.appendChild(sc.cloneEl.firstChild);
      }
      sc.cloneEl.appendChild(wrap);
    }
  }

  function sanitizeClonedSubtreeForSvg(clone, keepFallbackOverlay) {
    clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    var stripSel = keepFallbackOverlay
      ? 'script, link, audio, object, embed, [data-od-edit-bridge], [data-od-edit-guides-layer], #hidesign-sandbox-toast'
      : 'script, link, audio, object, embed, [data-od-edit-bridge], [data-od-edit-guides-layer], #hidesign-runtime-state-overlay, #hidesign-sandbox-toast';
    clone.querySelectorAll(stripSel).forEach(function (n) {
      if (n.parentNode) n.parentNode.removeChild(n);
    });

    // Replace nested iframes/videos with sized neutral placeholders so layout stays intact without tainting
    clone.querySelectorAll('iframe, video').forEach(function (media) {
      if (!media.parentNode) return;
      var box = document.createElement('div');
      var wAttr = media.getAttribute('width');
      var hAttr = media.getAttribute('height');
      box.setAttribute(
        'style',
        (sanitizeCssForForeignObject(media.getAttribute('style') || '') +
          ';background:rgba(20,20,19,0.06);' +
          (wAttr && /^\\d+$/.test(wAttr) ? 'width:' + wAttr + 'px;' : '') +
          (hAttr && /^\\d+$/.test(hAttr) ? 'height:' + hAttr + 'px;' : ''))
      );
      media.parentNode.replaceChild(box, media);
    });

    // Neutralize cross-origin external images & SVG external hrefs so canvas export never taints
    clone.querySelectorAll('img, source').forEach(function (img) {
      img.removeAttribute('srcset');
      var src = (img.getAttribute('src') || '').trim();
      if (src && !/^data:image\\//i.test(src)) {
        img.removeAttribute('src');
        if (img.style) {
          img.style.background = img.style.background || 'rgba(20,20,19,0.06)';
        }
      }
    });
    clone.querySelectorAll('image, use').forEach(function (svgRef) {
      var href = (svgRef.getAttribute('href') || svgRef.getAttribute('xlink:href') || '').trim();
      if (href && href.charAt(0) !== '#' && !/^data:image\\//i.test(href)) {
        svgRef.removeAttribute('href');
        svgRef.removeAttribute('xlink:href');
      }
    });

    // Sanitize <style> blocks and inline style attributes, and drop non-XML attribute names (@click, :class, etc.)
    clone.querySelectorAll('style').forEach(function (stEl) {
      if (stEl.textContent) {
        stEl.textContent = sanitizeCssForForeignObject(stEl.textContent);
      }
    });

    var allNodes = clone.querySelectorAll('*');
    for (var ni = 0; ni < allNodes.length; ni++) {
      var el = allNodes[ni];
      var styleAttr = el.getAttribute('style');
      if (styleAttr && (styleAttr.indexOf('url(') !== -1 || styleAttr.indexOf('@import') !== -1)) {
        el.setAttribute('style', sanitizeCssForForeignObject(styleAttr));
      }
      var attrs = el.attributes;
      if (!attrs) continue;
      for (var ai = attrs.length - 1; ai >= 0; ai--) {
        var attrName = attrs[ai].name;
        if (!attrName) continue;
        var isNamespacedOk =
          attrName === 'xmlns' ||
          attrName.indexOf('xmlns:') === 0 ||
          attrName.indexOf('xml:') === 0 ||
          attrName.indexOf('xlink:') === 0;
        if (!isNamespacedOk && !VALID_XML_ATTR_RE.test(attrName)) {
          el.removeAttribute(attrName);
        }
      }
    }
  }

  function collectAllRootCustomProperties(cs) {
    var map = Object.create(null);
    for (var mi = 0; mi < MANAGED_TOKEN_KEYS.length; mi++) {
      var mk = MANAGED_TOKEN_KEYS[mi];
      var mv = cs.getPropertyValue(mk);
      if (mv && mv.trim()) map[mk] = mv.trim();
    }
    try {
      for (var ci = 0; ci < cs.length; ci++) {
        var propName = cs[ci];
        if (propName && propName.indexOf('--') === 0) {
          var pv = cs.getPropertyValue(propName);
          if (pv && pv.trim()) map[propName] = sanitizeCssForForeignObject(pv.trim());
        }
      }
    } catch (e) {}
    var keys = Object.keys(map);
    var out = [];
    for (var ki = 0; ki < keys.length; ki++) {
      out.push(keys[ki] + ':' + map[keys[ki]] + ';');
    }
    return out.join('');
  }

  function captureRenderedPixelPng(vw, vh, marks, done) {
    try {
      var sheetInfo = collectAccessibleStylesheetRules();
      var clone = document.documentElement.cloneNode(true);
      var keepFallbackOverlay =
        currentViewState !== 'populated' &&
        document.documentElement.getAttribute('data-hidesign-state-native') === 'false';

      syncLiveStateAndSanitizeClone(
        document.documentElement,
        clone,
        sheetInfo.hasInaccessibleExternalSheet,
        vw,
        vh
      );
      sanitizeClonedSubtreeForSvg(clone, keepFallbackOverlay);

      var cs = window.getComputedStyle(document.documentElement);
      var bodyCs = document.body ? window.getComputedStyle(document.body) : null;
      var rootCss = collectAllRootCustomProperties(cs);
      var winScrollX = Math.max(0, Math.round(window.scrollX || window.pageXOffset || 0));
      var winScrollY = Math.max(0, Math.round(window.scrollY || window.pageYOffset || 0));

      var head = clone.querySelector('head');
      if (!head) {
        head = document.createElement('head');
        clone.insertBefore(head, clone.firstChild);
      }
      if (sheetInfo.css) {
        var inlinedSheetEl = document.createElement('style');
        inlinedSheetEl.textContent = sheetInfo.css;
        head.appendChild(inlinedSheetEl);
      }
      var snapStyleEl = document.createElement('style');
      snapStyleEl.textContent =
        (rootCss ? ':root{' + rootCss + '}' : '') +
        '*,*::before,*::after{animation-play-state:paused!important;transition:none!important;}' +
        'html{margin:0!important;padding:0!important;overflow:hidden!important;width:' + vw + 'px!important;height:' + vh + 'px!important;}' +
        'body{margin:0;width:' + vw + 'px;min-height:' + vh + 'px;' +
        (winScrollX || winScrollY
          ? 'transform:translate(' + (-winScrollX) + 'px,' + (-winScrollY) + 'px);transform-origin:0 0;'
          : '') +
        '}';
      head.appendChild(snapStyleEl);

      var xhtml = new XMLSerializer()
        .serializeToString(clone)
        .replace(/[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\uFFFE\\uFFFF]/g, '');
      var svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + vw + '" height="' + vh + '">' +
        '<foreignObject x="0" y="0" width="100%" height="100%">' + xhtml + '</foreignObject></svg>';

      var img = new Image();
      var settled = false;
      var finish = function (result) {
        if (settled) return;
        settled = true;
        done(result);
      };
      setTimeout(function () { finish(undefined); }, 850);
      img.onload = function () {
        try {
          var scale = vw > 1100 ? 1100 / vw : 1;
          var cw = Math.max(1, Math.round(vw * scale));
          var ch = Math.max(1, Math.round(vh * scale));
          var canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          var ctx = canvas.getContext('2d');
          if (!ctx) { finish(undefined); return; }
          var bgFill =
            (bodyCs && bodyCs.backgroundColor && bodyCs.backgroundColor !== 'rgba(0, 0, 0, 0)' && bodyCs.backgroundColor !== 'transparent'
              ? bodyCs.backgroundColor
              : '') ||
            cs.getPropertyValue('--bg').trim() ||
            '#ffffff';
          ctx.fillStyle = bgFill;
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          var viewportBasePng = canvas.toDataURL('image/png');
          ctx.save();
          ctx.scale(scale, scale);
          drawMarksOnCanvas(ctx, marks, vw, vh);
          ctx.restore();
          var compositedPng = canvas.toDataURL('image/png');
          finish({
            viewportScreenshotBase64: viewportBasePng,
            screenshotBase64: compositedPng,
          });
        } catch (e) {
          finish(undefined);
        }
      };
      img.onerror = function () { finish(undefined); };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    } catch (e) {
      done(undefined);
    }
  }

  function inspectRegion(requestId, bounds, marks) {
    ensureStableIds();
    var vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
    var vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
    var bx1 = (bounds ? bounds.x : 0) * vw;
    var by1 = (bounds ? bounds.y : 0) * vh;
    var bx2 = bx1 + (bounds ? bounds.width : 1) * vw;
    var by2 = by1 + (bounds ? bounds.height : 1) * vh;

    var nodes = document.querySelectorAll('[data-od-id]');
    var hits = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) continue;
      var r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      var ix = Math.max(0, Math.min(r.right, bx2) - Math.max(r.left, bx1));
      var iy = Math.max(0, Math.min(r.bottom, by2) - Math.max(r.top, by1));
      var overlap = ix * iy;
      if (overlap <= 0) continue;
      var area = Math.max(1, r.width * r.height);
      var ratio = overlap / area;
      var score = ratio * 100 - Math.min(40, (area / (vw * vh)) * 80);
      hits.push({
        score: score,
        id: el.getAttribute('data-od-id') || '',
        tag: (el.tagName || 'div').toLowerCase(),
        text: (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 120),
        htmlSnippet: (el.outerHTML || '').slice(0, 320),
        rect: {
          x: Number((r.left / vw).toFixed(3)),
          y: Number((r.top / vh).toFixed(3)),
          width: Number((r.width / vw).toFixed(3)),
          height: Number((r.height / vh).toFixed(3)),
        },
      });
    }
    hits.sort(function (a, b) { return b.score - a.score; });
    var topElements = hits.slice(0, 8).map(function (h) {
      return { id: h.id, tag: h.tag, text: h.text, htmlSnippet: h.htmlSnippet, rect: h.rect };
    });

    captureRenderedPixelPng(vw, vh, marks, function (captured) {
      postParent({
        type: 'HIDESIGN_REGION_INSPECTED',
        requestId: requestId,
        viewport: { width: vw, height: vh },
        elements: topElements,
        viewportScreenshotBase64: captured && captured.viewportScreenshotBase64 ? captured.viewportScreenshotBase64 : undefined,
        screenshotBase64: captured && captured.screenshotBase64 ? captured.screenshotBase64 : undefined,
      });
    });
  }

  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'HIDESIGN_UPDATE_DESIGN_TOKENS' && typeof msg.css === 'string') {
      var styleEl = document.getElementById('hidesign-design-tokens');
      if (!styleEl && document.head) {
        styleEl = document.createElement('style');
        styleEl.id = 'hidesign-design-tokens';
        styleEl.setAttribute('data-od-sandbox-shim', 'true');
        document.head.insertBefore(styleEl, document.head.firstChild);
      }
      if (styleEl) styleEl.textContent = msg.css;
      scheduleAnchorSync(false);
    }
    if (msg.type === 'HIDESIGN_UPDATE_TOKENS' && msg.cssVars) {
      // Clear initial static tweaks style block so removed properties truly revert
      // to the Design System + prototype defaults instead of being shadowed by initial mount tweaks.
      var tweaksEl = document.getElementById('hidesign-user-tweaks');
      if (tweaksEl) tweaksEl.textContent = '';
      MANAGED_TOKEN_KEYS.forEach(function (k) {
        if (!(k in msg.cssVars) || msg.cssVars[k] === '' || msg.cssVars[k] == null) {
          document.documentElement.style.removeProperty(k);
        } else {
          document.documentElement.style.setProperty(k, String(msg.cssVars[k]));
        }
      });
      scheduleAnchorSync(false);
    }
    if (msg.type === 'HIDESIGN_SET_THEME') {
      applyThemePolarityAttrs(msg.polarity || 'auto', msg.effectivePolarity || 'light');
      scheduleAnchorSync(false);
    }
    if (msg.type === 'HIDESIGN_SET_STATE' && msg.mode) {
      renderStateOverlay(msg.mode);
    }
    if (msg.type === 'HIDESIGN_SET_LOCALE') {
      currentLocale = msg.locale === 'en' ? 'en' : 'zh';
      if (
        currentViewState !== 'populated' &&
        document.documentElement.getAttribute('data-hidesign-state-native') === 'false'
      ) {
        var locBox = document.getElementById('hidesign-runtime-state-overlay');
        if (locBox) locBox.innerHTML = buildFallbackMarkup(currentViewState);
      }
    }
    if (msg.type === 'HIDESIGN_STORE_SYNC' && msg.store && typeof msg.store === 'object') {
      sharedStore = Object.assign({}, msg.store);
      notifyStoreListeners('*');
    }
    if (msg.type === 'HIDESIGN_NAV_PARAMS') {
      navState.query = typeof msg.query === 'string' ? msg.query : '';
      navState.hash = typeof msg.hash === 'string' ? msg.hash : '';
      dispatchCustom('hidesign:navparams', {
        screen: navState.screen,
        query: navState.query,
        params: parseQueryToParams(navState.query),
        hash: navState.hash,
      });
      if (navState.hash && navState.hash.length > 1) {
        var rawNavHashId = navState.hash.slice(1);
        try { rawNavHashId = decodeURIComponent(rawNavHashId); } catch (e) {}
        var targetNode = document.getElementById(rawNavHashId);
        if (targetNode) {
          scrollElementIntoIframeView(targetNode, 'smooth', true);
        }
      }
    }
    if (msg.type === 'HIDESIGN_COMMENT_MODE') {
      var on = !!msg.enabled;
      document.documentElement.setAttribute('data-hidesign-comment-mode', on ? 'true' : 'false');
      if (!on) {
        document.querySelectorAll('[data-hidesign-comment-hover="true"]').forEach(function (n) {
          if (typeof n.removeAttribute === 'function') n.removeAttribute('data-hidesign-comment-hover');
        });
      } else {
        anchorTrackingEnabled = true;
        scheduleAnchorSync(true);
      }
    }
    if (msg.type === 'HIDESIGN_ANCHOR_TRACKING') {
      var nextTrack = !!msg.enabled;
      var wasEnabled = anchorTrackingEnabled;
      anchorTrackingEnabled = nextTrack;
      if (!nextTrack && anchorTimer) {
        window.cancelAnimationFrame(anchorTimer);
        anchorTimer = 0;
        anchorPendingRefreshMeta = false;
      } else if (nextTrack && !wasEnabled) {
        scheduleAnchorSync(true);
      }
    }
    if (msg.type === 'HIDESIGN_COLLAB_POINTER_TRACKING') {
      collabPointerTrackingEnabled = !!msg.enabled;
      if (!collabPointerTrackingEnabled) {
        handleCollabPointerLeave();
      }
    }
    if (msg.type === 'HIDESIGN_SYNC_ANCHORS') {
      if (typeof msg.filePath === 'string' && msg.filePath) {
        ACTIVE_FILE = msg.filePath;
        navState.screen = msg.filePath;
      }
      collectAnchorSnapshots(true);
    }
    if (msg.type === 'HIDESIGN_SCROLL_TO_ANCHOR') {
      if (typeof msg.filePath === 'string' && msg.filePath) {
        ACTIVE_FILE = msg.filePath;
        navState.screen = msg.filePath;
      }
      scrollIframeToCommentAnchor(msg);
    }
    if (msg.type === 'HIDESIGN_INSPECT_REGION') {
      inspectRegion(msg.requestId, msg.bounds || null, msg.marks || []);
    }
  });

  var lastCommentHover = null;
  document.addEventListener('pointerover', function (e) {
    if (document.documentElement.getAttribute('data-hidesign-comment-mode') !== 'true') return;
    if (e && (e.pointerType === 'touch' || e.pointerType === 'pen')) return;
    var el = e.target && e.target.nodeType === 1 ? e.target : null;
    if (!el || el === document.body || el === document.documentElement) return;
    if (el.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) return;
    if (lastCommentHover && lastCommentHover !== el && typeof lastCommentHover.removeAttribute === 'function') {
      lastCommentHover.removeAttribute('data-hidesign-comment-hover');
    }
    el.setAttribute('data-hidesign-comment-hover', 'true');
    lastCommentHover = el;
  }, true);

  // Forward throttled (~45ms leading + trailing) pointer coordinates from inside sandboxed iframe to parent for real-time collaborator cursors
  var collabPointerTrackingEnabled = ${initialCollabPointerTracking ? 'true' : 'false'};
  var COLLAB_PTR_THROTTLE_MS = 45;
  var lastCollabPtrSent = 0;
  var collabPtrTimer = 0;
  var pendingCollabPtr = null;
  var lastCollabPtrKey = '';
  var collabPtrActive = false;
  var sawCollabPointerMove = false;
  var lastCollabTouchAt = 0;
  var activeCollabPointerIds = Object.create(null);
  var rawCollabTouches = 0;
  function isTouchOrPenCollabPointer(e) {
    return !!(e && (e.pointerType === 'touch' || e.pointerType === 'pen'));
  }
  function collabPointerIdKey(e) {
    return e && e.pointerId !== undefined && e.pointerId !== null
      ? String(e.pointerId)
      : 'default';
  }
  function hasActiveTouchOrPenCollabPointers() {
    for (var k in activeCollabPointerIds) {
      if (activeCollabPointerIds[k]) return true;
    }
    return rawCollabTouches > 0;
  }
  function flushCollabPointer(coords) {
    lastCollabPtrSent = Date.now();
    collabPtrActive = true;
    postParent({
      type: 'HIDESIGN_COLLAB_POINTER',
      active: true,
      xPct: coords.xPct,
      yPct: coords.yPct,
    });
  }
  function handleCollabPointerMove(e) {
    if (!collabPointerTrackingEnabled) return;
    if (window.parent === window) return;
    if (!e) return;
    if (isTouchOrPenCollabPointer(e)) {
      lastCollabTouchAt = Date.now();
    }
    if (e.type === 'pointermove') {
      sawCollabPointerMove = true;
    } else if (e.type === 'mousemove') {
      // Suppress post-tap synthetic compatibility mousemove on touch devices and double-post jitter when PointerEvent exists
      if (
        sawCollabPointerMove ||
        typeof window.PointerEvent === 'function' ||
        Date.now() - lastCollabTouchAt < 1000
      ) {
        return;
      }
    }
    if (typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return;
    var vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
    var vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
    var xPct = Number(Math.max(0, Math.min(100, (e.clientX / vw) * 100)).toFixed(2));
    var yPct = Number(Math.max(0, Math.min(100, (e.clientY / vh) * 100)).toFixed(2));
    var key = xPct + ',' + yPct;
    var now = Date.now();
    var elapsed = now - lastCollabPtrSent;
    if (collabPtrActive && key === lastCollabPtrKey && elapsed < 250) return;
    lastCollabPtrKey = key;
    var coords = { xPct: xPct, yPct: yPct };
    if (elapsed >= COLLAB_PTR_THROTTLE_MS) {
      if (collabPtrTimer) {
        clearTimeout(collabPtrTimer);
        collabPtrTimer = 0;
      }
      pendingCollabPtr = null;
      flushCollabPointer(coords);
    } else {
      pendingCollabPtr = coords;
      if (!collabPtrTimer) {
        collabPtrTimer = setTimeout(function () {
          collabPtrTimer = 0;
          var next = pendingCollabPtr;
          pendingCollabPtr = null;
          if (next) flushCollabPointer(next);
        }, Math.max(1, COLLAB_PTR_THROTTLE_MS - elapsed));
      }
    }
  }
  function handleCollabPointerLeave() {
    if (window.parent === window) return;
    if (collabPtrTimer) {
      clearTimeout(collabPtrTimer);
      collabPtrTimer = 0;
    }
    pendingCollabPtr = null;
    lastCollabPtrSent = 0;
    lastCollabPtrKey = '';
    if (!collabPtrActive) return;
    collabPtrActive = false;
    postParent({ type: 'HIDESIGN_COLLAB_POINTER', active: false });
  }
  function handleCollabPointerOut(e) {
    if (e && e.relatedTarget == null) {
      handleCollabPointerLeave();
    }
  }
  function handleCollabPointerEnter() {
    lastCollabPtrKey = '';
  }
  function handleCollabTouchPointerStart(e) {
    if (isTouchOrPenCollabPointer(e)) {
      lastCollabTouchAt = Date.now();
      activeCollabPointerIds[collabPointerIdKey(e)] = true;
    }
  }
  function handleCollabTouchPointerEnd(e) {
    if (isTouchOrPenCollabPointer(e)) {
      lastCollabTouchAt = Date.now();
      delete activeCollabPointerIds[collabPointerIdKey(e)];
      if (e.pointerType === 'pen') {
        // Lifting Apple Pencil ends pen contact even if no raw touchend fires
        if (!hasActiveTouchOrPenCollabPointers()) {
          handleCollabPointerLeave();
        }
        return;
      }
      if (!hasActiveTouchOrPenCollabPointers()) {
        handleCollabPointerLeave();
      }
    }
  }
  function handleCollabRawTouchStart(e) {
    lastCollabTouchAt = Date.now();
    rawCollabTouches = e && e.touches ? e.touches.length : 1;
  }
  function handleCollabRawTouchEnd(e) {
    lastCollabTouchAt = Date.now();
    var remaining = e && e.touches ? e.touches.length : 0;
    rawCollabTouches = remaining;
    if (remaining === 0) {
      activeCollabPointerIds = Object.create(null);
      handleCollabPointerLeave();
    }
  }
  document.addEventListener('pointerdown', handleCollabTouchPointerStart, { capture: true, passive: true });
  document.addEventListener('pointermove', handleCollabPointerMove, { capture: true, passive: true });
  document.addEventListener('mousemove', handleCollabPointerMove, { capture: true, passive: true });
  document.addEventListener('pointerout', handleCollabPointerOut, { capture: true, passive: true });
  document.addEventListener('mouseout', handleCollabPointerOut, { capture: true, passive: true });
  document.addEventListener('pointerup', handleCollabTouchPointerEnd, { capture: true, passive: true });
  document.addEventListener('pointercancel', handleCollabTouchPointerEnd, { capture: true, passive: true });
  document.addEventListener('touchstart', handleCollabRawTouchStart, { capture: true, passive: true });
  document.addEventListener('touchend', handleCollabRawTouchEnd, { capture: true, passive: true });
  document.addEventListener('touchcancel', handleCollabRawTouchEnd, { capture: true, passive: true });
  if (document.documentElement && typeof document.documentElement.addEventListener === 'function') {
    document.documentElement.addEventListener('mouseleave', handleCollabPointerLeave);
    document.documentElement.addEventListener('pointerleave', handleCollabPointerLeave);
    document.documentElement.addEventListener('pointerenter', handleCollabPointerEnter);
    document.documentElement.addEventListener('mouseenter', handleCollabPointerEnter);
  }
  document.addEventListener('mouseleave', handleCollabPointerLeave);
  document.addEventListener('pointerleave', handleCollabPointerLeave);
  window.addEventListener('blur', handleCollabPointerLeave);

  // Forward Escape and Undo/Redo shortcuts from inside sandboxed iframe to parent so tool modes & history work seamlessly when iframe has focus
  window.addEventListener('keydown', function (ev) {
    if (ev.isComposing || ev.keyCode === 229) return;
    var t = ev.target;
    var inInput = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    if (ev.key === 'Escape') {
      if (inInput) return;
      postParent({ type: 'HIDESIGN_IFRAME_ESCAPE' });
      return;
    }
    if (document.documentElement.getAttribute('data-od-edit-mode') === 'true') return;
    if (inInput) return;
    var key = (ev.key || '').toLowerCase();
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey) {
      if (key === 'z') {
        ev.preventDefault();
        postParent({ type: 'od-edit-history-hotkey', action: ev.shiftKey ? 'redo' : 'undo' });
      } else if (ev.ctrlKey && !ev.metaKey && !ev.shiftKey && key === 'y') {
        ev.preventDefault();
        postParent({ type: 'od-edit-history-hotkey', action: 'redo' });
      }
    }
  });

  // Capture-phase [data-nav-target] intercept runs BEFORE any prototype bubble listener (e.g. stray window.location.href)
  document.addEventListener('click', function (e) {
    if (document.documentElement.getAttribute('data-hidesign-comment-mode') === 'true') return;
    if (document.documentElement.getAttribute('data-od-edit-mode') === 'true') return;
    var nav = e.target && e.target.closest ? e.target.closest('[data-nav-target]') : null;
    if (nav && !nav.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      var rawNav = nav.getAttribute('data-nav-target') || '';
      var parsedNav = parseLocalNavTarget(rawNav);
      postParent({
        type: 'HIDESIGN_NAVIGATE',
        targetScreen: parsedNav ? parsedNav.targetScreen : rawNav,
        query: parsedNav ? parsedNav.query : '',
        hash: parsedNav ? parsedNav.hash : '',
        rawTarget: rawNav,
      });
    }
  }, true);

  document.addEventListener('click', function (e) {
    var inCommentMode = document.documentElement.getAttribute('data-hidesign-comment-mode') === 'true';
    var inEditMode = document.documentElement.getAttribute('data-od-edit-mode') === 'true';
    var recoverBtn = e.target && e.target.closest ? e.target.closest('[data-hidesign-recover]') : null;
    if (recoverBtn && !inCommentMode && !inEditMode) {
      e.preventDefault();
      var targetRecoverMode = recoverBtn.getAttribute('data-hidesign-recover') || 'populated';
      if (window.parent === window) {
        renderStateOverlay(targetRecoverMode);
      } else {
        postParent({ type: 'HIDESIGN_STATE_RECOVERED', mode: targetRecoverMode });
      }
      return;
    }
    if (inCommentMode) {
      var targetEl = e.target && e.target.nodeType === 1 ? e.target : null;
      if (targetEl && !targetEl.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) {
        e.preventDefault();
        e.stopPropagation();
        ensureStableIds();
        var pickedEl = targetEl.getAttribute('data-od-id')
          ? targetEl
          : (targetEl.closest ? targetEl.closest('[data-od-id]') : null) || targetEl;
        if (pickedEl.closest && pickedEl.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) {
          pickedEl = targetEl;
        }
        var rect = pickedEl.getBoundingClientRect();
        var vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
        var vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
        var clickX = e.clientX || (rect.left + rect.width / 2);
        var clickY = e.clientY || (rect.top + rect.height / 2);
        var xPct = Math.max(4, Math.min(96, (clickX / vw) * 100));
        var yPct = Math.max(4, Math.min(96, (clickY / vh) * 100));
        var relX = rect.width > 0 ? Math.max(0, Math.min(1, (clickX - rect.left) / rect.width)) : 0.5;
        var relY = rect.height > 0 ? Math.max(0, Math.min(1, (clickY - rect.top) / rect.height)) : 0.5;
        var tag = (pickedEl.tagName || 'div').toLowerCase();
        var selector = buildElementSelector(pickedEl);
        var odId = pickedEl.getAttribute('data-od-id') || selector;
        var txt = (pickedEl.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 36);
        var label = txt ? ('<' + tag + '> ' + txt) : ('<' + selector + '>');
        postParent({
          type: 'HIDESIGN_COMMENT_TARGET_PICKED',
          elementId: odId,
          elementLabel: label,
          selector: selector,
          htmlHint: (pickedEl.outerHTML || '').slice(0, 140),
          xPct: Number(xPct.toFixed(1)),
          yPct: Number(yPct.toFixed(1)),
          clickOffset: {
            rx: Number(relX.toFixed(4)),
            ry: Number(relY.toFixed(4)),
          },
          anchorRect: {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        });
        collectAnchorSnapshots();
        return;
      }
    }
    var nav = e.target && e.target.closest ? e.target.closest('[data-nav-target]') : null;
    if (nav) {
      e.preventDefault();
      return;
    }
    // Bulletproof anchor sandbox: NEVER let <a href="/">, <a href="/...">, or <a href=""> escape srcdoc into the host app!
    var anchor = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (anchor && !anchor.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) {
      if (inEditMode) {
        e.preventDefault();
        return;
      }
      var rawHref = (anchor.getAttribute('href') || '').trim();
      if (/^javascript:/i.test(rawHref)) {
        e.preventDefault();
        return;
      }
      if (/^https?:\\/\\//i.test(rawHref)) {
        e.preventDefault();
        try { window.open(rawHref, '_blank', 'noopener,noreferrer'); } catch (err) {}
        return;
      }
      // Relative/root .html screen links route through HiDesign multi-screen switcher (preserving ?query & #hash)
      if (/\\.html?(?:[?#]|$)/i.test(rawHref)) {
        var parsedHref = parseLocalNavTarget(rawHref);
        if (parsedHref && parsedHref.targetScreen) {
          e.preventDefault();
          postParent({
            type: 'HIDESIGN_NAVIGATE',
            targetScreen: parsedHref.targetScreen,
            query: parsedHref.query,
            hash: parsedHref.hash,
            rawTarget: rawHref,
          });
          return;
        }
      }
      if (rawHref.charAt(0) === '#') {
        e.preventDefault();
        if (rawHref.length > 1) {
          var rawAnchorId = rawHref.slice(1);
          try { rawAnchorId = decodeURIComponent(rawAnchorId); } catch (err) {}
          var anchorTarget = document.getElementById(rawAnchorId);
          if (anchorTarget) {
            scrollElementIntoIframeView(anchorTarget, 'smooth', true);
          }
        }
        return;
      }
      // Block bare "/", "", or root-relative paths like "/discover" from loading the host homepage inside the iframe!
      e.preventDefault();
      if (!e.defaultPrevented) return;
    }
  });

  // Bulletproof form sandbox: prevent unguarded <form> submits from reloading srcdoc into host homepage
  document.addEventListener('submit', function (e) {
    if (e.defaultPrevented) return;
    e.preventDefault();
    showSandboxToast(currentLocale === 'en' ? 'Form submitted (prototype preview)' : '表单已提交（原型交互预览）');
  });

  window.addEventListener('scroll', function () { scheduleAnchorSync(false); }, true);
  window.addEventListener('resize', function () { scheduleAnchorSync(false); });

  function boot() {
    ensureStableIds();
    ensureMainWrapper();
    var initMode = normalizeStateMode(document.documentElement.getAttribute('data-hidesign-state'));
    if (initMode !== 'populated') {
      renderStateOverlay(initMode);
    } else {
      document.documentElement.setAttribute('data-hidesign-state-native', 'true');
      reportStateCapabilities();
      if (navState.hash && navState.hash.length > 1 && typeof document.getElementById === 'function') {
        var initHashId = navState.hash.slice(1);
        try { initHashId = decodeURIComponent(initHashId); } catch (e) {}
        var initHashTarget = document.getElementById(initHashId);
        if (initHashTarget) {
          scrollElementIntoIframeView(initHashTarget, 'instant', true);
        }
      }
      scheduleAnchorSync();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
  window.addEventListener('load', function () {
    reportStateCapabilities();
  }, { once: true });
})();
</script>
`;
}

const STAMPABLE_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'span', 'strong', 'em', 'b', 'i', 'u', 's', 'small', 'mark', 'sub', 'sup',
  'code', 'pre', 'kbd', 'time', 'cite', 'q', 'abbr', 'address', 'del', 'ins',
  'button', 'a', 'img', 'svg', 'video', 'picture', 'canvas', 'hr',
  'section', 'header', 'nav', 'article', 'aside', 'main', 'footer',
  'div', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'figure', 'figcaption', 'blockquote', 'details', 'summary', 'dialog',
  'form', 'fieldset', 'legend', 'label', 'input', 'textarea', 'select', 'option',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
]);

/**
 * Deterministically stamps missing `data-od-id` attributes onto HTML elements outside
 * `<script>`, `<style>`, and HTML comments — preserving any existing `data-od-id` values.
 * Calling this on both source storage and preview rendering guarantees 100% ID parity for
 * `applyManualEditPatch` and DOM comment anchoring.
 */
export function stampSourceIds(html: string): string {
  if (!html) return html;

  const existingIds = new Set<string>();
  const existingRe = /\bdata-od-id\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = existingRe.exec(html)) !== null) {
    const val = (m[1] ?? m[2] ?? '').trim();
    if (val) existingIds.add(val);
  }

  let counter = 0;
  const nextId = () => {
    do {
      counter += 1;
    } while (existingIds.has(`od-el-${counter}`));
    const id = `od-el-${counter}`;
    existingIds.add(id);
    return id;
  };

  // Tokenize comments, <script>, <style>, <textarea> RCDATA, and quote-aware HTML tags so '>' or '<tag>'
  // inside quoted attributes or textarea values never split tags or corrupt attribute quotes.
  const hasRealAttr = (rawAttrs: string) => {
    const strippedVals = rawAttrs.replace(/=\s*(?:"[^"]*"|'[^']*')/g, '=1');
    return /\bdata-od-id\s*=/i.test(strippedVals) || /\bdata-od-sandbox-shim\b/i.test(strippedVals);
  };

  const tokenRe =
    /<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script>|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/style>|<(textarea)\b(\s(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?<\/textarea>)|<([a-zA-Z][a-zA-Z0-9-]*)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?(\/?)>/gi;

  return html.replace(
    tokenRe,
    (
      full,
      taTag?: string,
      taAttrs?: string,
      taBodyAndClose?: string,
      rawTag?: string,
      rawAttrs?: string,
      selfClose?: string
    ) => {
      if (taTag) {
        const attrs = taAttrs || '';
        if (hasRealAttr(attrs)) return full;
        return `<${taTag} data-od-id="${nextId()}"${attrs}>${taBodyAndClose || ''}`;
      }
      if (!rawTag) return full; // comment, <script>...</script>, or <style>...</style>
      const tag = rawTag.toLowerCase();
      if (!STAMPABLE_TAGS.has(tag)) return full;
      const attrs = rawAttrs || '';
      if (hasRealAttr(attrs)) {
        return full;
      }
      return `<${rawTag} data-od-id="${nextId()}"${attrs}${selfClose || ''}>`;
    }
  );
}

function applyInitialHtmlTagAttributes(
  htmlTagAttrs: string,
  stateMode: 'populated' | 'empty' | 'loading' | 'error',
  themePolarity?: 'auto' | 'light' | 'dark',
  effectiveTheme?: 'light' | 'dark'
): string {
  let attrs = htmlTagAttrs
    .replace(/\sdata-hidesign-state\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\sdata-theme\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\sdata-mode\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');

  attrs += ` data-hidesign-state="${stateMode}"`;

  const ensureDarkClass = (raw: string): string => {
    if (/\bclass\s*=\s*"([^"]*)"/i.test(raw)) {
      return raw.replace(/\bclass\s*=\s*"([^"]*)"/i, (_m, cls: string) =>
        /\bdark\b/.test(cls) ? `class="${cls}"` : `class="${cls} dark"`
      );
    }
    if (/\bclass\s*=\s*'([^']*)'/i.test(raw)) {
      return raw.replace(/\bclass\s*=\s*'([^']*)'/i, (_m, cls: string) =>
        /\bdark\b/.test(cls) ? `class='${cls}'` : `class='${cls} dark'`
      );
    }
    return `${raw} class="dark"`;
  };

  if (themePolarity === 'dark' || themePolarity === 'light') {
    attrs += ` data-theme="${themePolarity}" data-mode="${themePolarity}"`;
    if (themePolarity === 'dark') {
      attrs = ensureDarkClass(attrs);
    } else {
      // Remove dark class if present when forcing light polarity
      attrs = attrs.replace(/\bclass\s*=\s*(["'])([^"']*)\1/i, (_m, q: string, cls: string) => {
        const cleaned = cls
          .split(/\s+/)
          .filter((c) => c && c !== 'dark')
          .join(' ');
        return `class=${q}${cleaned}${q}`;
      });
    }
  } else if (effectiveTheme === 'dark') {
    // Native-dark design system in 'auto' polarity: keep Tailwind .dark class synced on first paint
    attrs = ensureDarkClass(attrs);
  }
  return attrs;
}

/**
 * Injects OpenDesign's Manual Edit Bridge + HiDesign's 0ms Tweaks, Orthogonal View State & Theme
 * Polarity Runtime, Cross-Page Nav/Store Bridge, DOM Comment Anchoring telemetry, and Region
 * Inspection into any HTML prototype string.
 */
export function injectHiDesignPreviewBridges(
  rawHtml: string,
  options: InjectPreviewRuntimeOptions = {}
): string {
  const {
    editModeEnabled = false,
    stateMode = 'populated',
    themePolarity,
    effectiveTheme,
    designTokensCss = '',
    explicitTweaksCss = '',
    filePath = 'index.html',
    initialQuery = '',
    initialHash = '',
    initialStore = {},
    parentOrigin = '*',
    alreadyStamped = false,
    collabPointerTracking = true,
    locale = 'zh',
  } = options;

  // Backward compatibility: legacy `stateMode: 'dark'` maps to view state 'populated' + themePolarity 'dark'
  const normalizedState: 'populated' | 'empty' | 'loading' | 'error' =
    stateMode === 'empty' || stateMode === 'loading' || stateMode === 'error'
      ? stateMode
      : 'populated';
  const resolvedThemePolarity =
    themePolarity ?? (stateMode === 'dark' ? 'dark' : undefined);

  // Strip <base> or <meta http-equiv="refresh"> tags that could hijack srcdoc iframe navigation to host origin
  const cleanedHtml = rawHtml
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '');
  let html = alreadyStamped ? cleanedHtml : stampSourceIds(cleanedHtml);

  // Prepend base Design System tokens + semantic aliases BEFORE the prototype's own <style> so
  // explicit palette/theme edits inside the prototype (e.g. warm white over a dark DS) always win.
  const tokenTag = `<style data-od-sandbox-shim id="hidesign-design-tokens">\n${designTokensCss}\n</style>`;
  const baseHeadInject = `${tokenTag}\n${HIDESIGN_TOKEN_ALIASES_STYLE}`;

  const tweaksTag = explicitTweaksCss.trim()
    ? `<style data-od-sandbox-shim id="hidesign-user-tweaks">\n${explicitTweaksCss}\n</style>\n`
    : '';
  const tailHeadInject = `${tweaksTag}${HIDESIGN_RUNTIME_BRIDGE_STYLE}\n${buildManualEditBridgeStyle()}`;
  const bodyInject = `${buildManualEditKeyboardGuard()}\n${buildManualEditBridge(editModeEnabled)}\n${buildHiDesignRuntimeBridgeScript(filePath, parentOrigin, initialQuery, initialHash, initialStore, collabPointerTracking, locale === 'en' ? 'en' : 'zh')}`;

  if (/<html[^>]*>/i.test(html)) {
    html = html.replace(
      /<html([^>]*)>/i,
      (_m, attrs: string) =>
        `<html${applyInitialHtmlTagAttributes(attrs, normalizedState, resolvedThemePolarity, effectiveTheme)}>`
    );
  }

  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (openTag) => `${openTag}\n${baseHeadInject}`);
  } else {
    html = `${baseHeadInject}\n${html}`;
  }

  if (/<\/head>/i.test(html)) {
    html = html.replace(/<\/head>/i, () => `${tailHeadInject}\n</head>`);
  } else {
    html = `${html}\n${tailHeadInject}`;
  }

  if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, () => `${bodyInject}\n</body>`);
  } else {
    html = `${html}\n${bodyInject}`;
  }

  return html;
}
