/**
 * Adapted from nexu-io/open-design (Apache-2.0) for HiDesign Cloud Workspace.
 * Combines OpenDesign's manual DOM editing bridge + source patcher with
 * HiDesign's 0ms CSS Token Tweaks, Orthogonal View State & Theme Polarity Runtime,
 * Declarative State Slots, Cross-Page Nav/Store Bridge, DOM Comment Anchor
 * telemetry, and DrawOverlay region inspection runtime bridge.
 */
import '@hidesign/open-design-kit/manual-edit-preload';
import {
  getManualEditInjectorHooks,
  type ManualEditInjectorHooks,
} from './manualEditHooks';
import type {
  PrototypeFirstFrameTelemetry,
  StreamingPreviewShellOptions,
} from './types';
import {
  buildRuntimeDynamicWebFontLoaderJs,
  bumpSynchronousWebFontCacheEpoch,
  CURATED_GOOGLE_FONT_MAP,
  extractDeclaredCssFontFaceFamilies,
  getSynchronousWebFontCacheEpoch,
  hasInitialWebFontsToAwait,
  HIDESIGN_FONT_GATE_CSS,
  hoistCssImportsInHtmlStyles,
  hoistCssImportsInStyleText,
  registerSynchronousWebFontResolver,
  resolveAutoGoogleFontLinkTag,
  resolveAutoGoogleFontResolution,
  resolveAutoGoogleFontsHref,
  resolveSynchronousWebFontHeadBlock,
  stripPreInlinedCssImportsInHtmlStyles,
  stripPreInlinedCssImportsInStyleText,
  type AutoGoogleFontResolution,
  type GoogleFontEntry,
  type RuntimeDynamicWebFontLoaderOptions,
  type SynchronousWebFontResolveInput,
  type SynchronousWebFontResolver,
  type SynchronousWebFontResolveResult,
} from './fontRuntime';
import { buildPrototypeDesignSystemCompatCss } from './dsOverrideCompat';
import {
  buildHiDesignAssetsRuntimeJs,
  compilePrototypeResourceMarkup,
  TRANSPARENT_1X1_GIF_DATA_URI,
  type BuildHiDesignAssetsBridgeOptions,
  type CompileResourceMarkupOptions,
  type PreInlinedResourceEntry,
  type SandboxRenderProfile,
} from './resourceRuntime';

export {
  buildHiDesignAssetsRuntimeJs,
  buildPrototypeDesignSystemCompatCss,
  compilePrototypeResourceMarkup,
  TRANSPARENT_1X1_GIF_DATA_URI,
  type BuildHiDesignAssetsBridgeOptions,
  type CompileResourceMarkupOptions,
  type PreInlinedResourceEntry,
  type SandboxRenderProfile,
  buildRuntimeDynamicWebFontLoaderJs,
  bumpSynchronousWebFontCacheEpoch,
  CURATED_GOOGLE_FONT_MAP,
  extractDeclaredCssFontFaceFamilies,
  getSynchronousWebFontCacheEpoch,
  hasInitialWebFontsToAwait,
  HIDESIGN_FONT_GATE_CSS,
  hoistCssImportsInHtmlStyles,
  hoistCssImportsInStyleText,
  registerSynchronousWebFontResolver,
  resolveAutoGoogleFontLinkTag,
  resolveAutoGoogleFontResolution,
  resolveAutoGoogleFontsHref,
  resolveSynchronousWebFontHeadBlock,
  stripPreInlinedCssImportsInHtmlStyles,
  stripPreInlinedCssImportsInStyleText,
  type AutoGoogleFontResolution,
  type GoogleFontEntry,
  type RuntimeDynamicWebFontLoaderOptions,
  type SynchronousWebFontResolveInput,
  type SynchronousWebFontResolver,
  type SynchronousWebFontResolveResult,
};

export type { ManualEditInjectorHooks };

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
  /** Project-level escape hatch relaxing sandbox CSP to allow external HTTPS images, scripts, styles, fonts, and fetch */
  allowExternalAssets?: boolean;
  /** True when the project's Design System was switched or edited after the prototype HTML was built */
  designSystemOverride?: boolean;
  /** Disable browser RAM synchronous base64 `@font-face` inlining (e.g. for downloadable standalone HTML bundle exports) */
  disableSyncFontInlining?: boolean;
  /** 4-tier sandbox rendering profile ('live' | 'flow' | 'thumbnail' | 'pdf'); flow/thumbnail/pdf auto-mute audio & static-degrade video/sprites/motion */
  renderProfile?: SandboxRenderProfile;
  /** Optional version-pinned `res://... -> sha256` lock for historical snapshots & pinned shares */
  resourceLock?: Record<string, string>;
  /** Optional synchronously pre-resolved `res://...` entries (e.g. `<24KB` SVGs in RAM or offline exports) */
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
}

export const ALLOWED_PROTOTYPE_FONT_STYLE_ORIGINS: readonly string[] = [
  'https://fonts.googleapis.com',
  'https://fonts.bunny.net',
  'https://use.typekit.net',
  'https://fonts.font.im',
];

export const ALLOWED_PROTOTYPE_FONT_BINARY_ORIGINS: readonly string[] = [
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
  'https://fonts.bunny.net',
  'https://use.typekit.net',
  'https://p.typekit.net',
  'https://fonts.font.im',
  'https://fonts.gstatic.font.im',
];

/**
 * Builds the prototype sandbox `srcdoc` Content-Security-Policy directive string:
 * - Default strict mode blocks arbitrary network exfiltration (`connect-src 'none'`) and CSS `@font-face`
 *   side-channel leaks by restricting `style-src` and `font-src` strictly to the 4 supported font CDNs
 *   (and their paired static font binary hosts — never wildcard `font-src https:`).
 * - When `allowExternalAssets` is explicitly enabled on a project (`prototypeConfig.allowExternalAssets`),
 *   relaxes external HTTPS asset/module loading while keeping `object-src`, `base-uri`, `form-action`,
 *   and `frame-src` locked down.
 */
export function buildPrototypeSandboxCspContent(opts?: {
  allowExternalAssets?: boolean;
  extraTrustedOrigins?: readonly string[];
}): string {
  const extraOrigins = Array.isArray(opts?.extraTrustedOrigins)
    ? opts.extraTrustedOrigins
        .map((o) => (typeof o === 'string' ? o.trim() : ''))
        .filter((o) => /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(o))
    : [];
  const extraSuffix = extraOrigins.length > 0 ? ` ${extraOrigins.join(' ')}` : '';
  if (opts?.allowExternalAssets) {
    return [
      "default-src 'none'",
      "script-src 'unsafe-inline' 'unsafe-eval' blob: https: data:",
      'worker-src blob: data:',
      "style-src 'unsafe-inline' https:",
      'font-src data: blob: https:',
      'img-src data: blob: https: http:',
      'media-src data: blob: https: http:',
      'connect-src https: data: blob: wss:',
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; ');
  }
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' blob:",
    `style-src 'unsafe-inline' ${ALLOWED_PROTOTYPE_FONT_STYLE_ORIGINS.join(' ')}${extraSuffix}`,
    `font-src data: blob: ${ALLOWED_PROTOTYPE_FONT_BINARY_ORIGINS.join(' ')}${extraSuffix}`,
    `img-src data: blob:${extraSuffix}`,
    `media-src data: blob:${extraSuffix}`,
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

export function buildPrototypeSandboxCspMetaTag(opts?: {
  allowExternalAssets?: boolean;
  extraTrustedOrigins?: readonly string[];
}): string {
  const content = buildPrototypeSandboxCspContent(opts);
  return `<meta data-od-sandbox-shim id="hidesign-sandbox-csp" http-equiv="Content-Security-Policy" content="${content}">`;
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
  '--accent-ink',
  '--radius',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--pad-scale',
  '--font',
  '--font-body',
  '--font-display',
  '--font-sans',
  '--font-heading',
  '--font-sign',
  '--font-mono',
  '--mono',
] as const;

const HIDESIGN_TOKEN_ALIASES_STYLE = `<style data-od-sandbox-shim id="hidesign-token-aliases">
  /* Map standard OpenDesign tokens (--fg, --radius-md, --font-*) into artifact semantic aliases
     BEFORE the prototype's own <style> so custom prototype :root declarations always win. */
  :root {
    --ink: var(--fg, #141413);
    --radius: var(--radius-md, 6px);
    --font: var(--font-body);
    --font-sans: var(--font-body);
    --font-heading: var(--font-display);
    --mono: var(--font-mono);
  }
  ${HIDESIGN_FONT_GATE_CSS}
</style>`;

export const HIDESIGN_DECLARATIVE_STATE_CORE_CSS = `
  [data-hidesign-state-view][hidden] {
    display: none !important;
  }
  :has(> [data-hidesign-state-view="populated"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  :not([data-hidesign-state-view]):not(:has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="populated"][hidden])) > :not(:has(> [data-hidesign-state-view="populated"])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  html:not(:has(> [data-hidesign-state-view="populated"][hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]) {
    display: none !important;
  }
`;

const HIDESIGN_RUNTIME_BRIDGE_STYLE = `
<style data-od-sandbox-shim>
  /* Declarative-first business state slots: ONLY hide inactive slots so active slots keep their exact author display (flex/grid/block),
     while preserving author sub-panel / business empty states (both direct siblings and 1-level wrapped groups) when populated is [hidden]. */
  [data-hidesign-state-view][hidden] {
    display: none !important;
  }
  html:not([data-hidesign-state]) :has(> [data-hidesign-state-view="populated"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  html:not([data-hidesign-state]) :not([data-hidesign-state-view]):not(:has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="populated"][hidden])) > :not(:has(> [data-hidesign-state-view="populated"])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  html:not([data-hidesign-state]):not(:has(> [data-hidesign-state-view="populated"][hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  html[data-hidesign-state="populated"] :has(> [data-hidesign-state-view="populated"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  html[data-hidesign-state="populated"] :not([data-hidesign-state-view]):not(:has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="populated"][hidden])) > :not(:has(> [data-hidesign-state-view="populated"])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  html[data-hidesign-state="populated"]:not(:has(> [data-hidesign-state-view="populated"][hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
  html[data-hidesign-state="empty"][data-hidesign-state-native="true"] :has(> [data-hidesign-state-view="empty"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="empty"]),
  html[data-hidesign-state="empty"][data-hidesign-state-native="true"] :not([data-hidesign-state-view]):has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="empty"]:not([hidden])) > :not([data-hidesign-state-view]) > [data-hidesign-state-view]:not([data-hidesign-state-view="empty"]),
  html[data-hidesign-state="loading"][data-hidesign-state-native="true"] :has(> [data-hidesign-state-view="loading"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="loading"]),
  html[data-hidesign-state="loading"][data-hidesign-state-native="true"] :not([data-hidesign-state-view]):has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="loading"]:not([hidden])) > :not([data-hidesign-state-view]) > [data-hidesign-state-view]:not([data-hidesign-state-view="loading"]),
  html[data-hidesign-state="error"][data-hidesign-state-native="true"] :has(> [data-hidesign-state-view="error"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="error"]),
  html[data-hidesign-state="error"][data-hidesign-state-native="true"] :not([data-hidesign-state-view]):has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="error"]:not([hidden])) > :not([data-hidesign-state-view]) > [data-hidesign-state-view]:not([data-hidesign-state-view="error"]),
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

function buildHiDesignCoreBootstrapBody(
  safeFile: string,
  safeOrigin: string,
  safeQuery: string,
  safeHash: string,
  safeStore: string
): string {
  return `
  var bootEnv = (typeof window !== 'undefined' && window.__HD_BOOT_ENV__ && typeof window.__HD_BOOT_ENV__ === 'object')
    ? window.__HD_BOOT_ENV__
    : null;
  var ACTIVE_FILE = ${safeFile};
  var PARENT_ORIGIN = ${safeOrigin};
  var LS_PREFIX = '__hd_ls__:';
  var SS_PREFIX = '__hd_ss__:';

  function isInternalStorageKey(k) {
    return typeof k === 'string' && (k.indexOf(LS_PREFIX) === 0 || k.indexOf(SS_PREFIX) === 0);
  }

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

  // Safely wrap History pushState/replaceState/back/forward/go BEFORE any author script so sandboxed srcdoc
  // prototypes never throw SecurityError and never pop/pollute the top-level host browser route (/p/[id], /share/[slug])
  try {
    if (window.history && !window.history.__hdGuarded) {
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
      window.history.back = function () {
        if (window.HiDesignNav && typeof window.HiDesignNav.back === 'function') {
          window.HiDesignNav.back();
        }
      };
      window.history.forward = function () {
        if (window.HiDesignNav && typeof window.HiDesignNav.forward === 'function') {
          window.HiDesignNav.forward();
        }
      };
      window.history.go = function (delta) {
        var d = arguments.length === 0 || delta === undefined ? 0 : Number(delta);
        if (!isFinite(d) || d === 0) {
          if (window.__hdLocationProxy && typeof window.__hdLocationProxy.reload === 'function') {
            window.__hdLocationProxy.reload();
          }
          return;
        }
        if (d < 0) {
          if (window.HiDesignNav && typeof window.HiDesignNav.back === 'function') {
            window.HiDesignNav.back();
          }
        } else if (window.HiDesignNav && typeof window.HiDesignNav.forward === 'function') {
          window.HiDesignNav.forward();
        }
      };
      try { window.history.__hdGuarded = true; } catch (_) {}
    }
  } catch (e) {}

  var navState = {
    screen: ACTIVE_FILE,
    query: bootEnv && typeof bootEnv.query === 'string' ? bootEnv.query : ${safeQuery},
    hash: bootEnv && typeof bootEnv.hash === 'string' ? bootEnv.hash : ${safeHash},
  };
  var initialRawStore = (bootEnv && bootEnv.store && typeof bootEnv.store === 'object')
    ? bootEnv.store
    : ${safeStore};
  var sharedStore = Object.assign({}, initialRawStore || {});
  var storeListeners = [];
  var shimmedStorages = [];

  // Polyfill opaque-origin localStorage, sessionStorage & document.cookie BEFORE any author <script> runs
  // (keeping allow-same-origin disabled for security while syncing storage across multi-page sandbox flows)
  try {
    function makeSyncedMemStorage(prefix) {
      var mem = Object.create(null);
      function hydrateFromShared() {
        mem = Object.create(null);
        var keys = Object.keys(sharedStore);
        for (var i = 0; i < keys.length; i++) {
          var fk = keys[i];
          if (fk.indexOf(prefix) === 0 && sharedStore[fk] !== undefined && sharedStore[fk] !== null) {
            mem[fk.slice(prefix.length)] = String(sharedStore[fk]);
          }
        }
      }
      hydrateFromShared();
      var api = {
        getItem: function (k) {
          var sk = String(k);
          return Object.prototype.hasOwnProperty.call(mem, sk) ? mem[sk] : null;
        },
        setItem: function (k, v) {
          var sk = String(k);
          var sv = String(v);
          mem[sk] = sv;
          sharedStore[prefix + sk] = sv;
          postParent({ type: 'HIDESIGN_STORE_SET', key: prefix + sk, value: sv });
        },
        removeItem: function (k) {
          var sk = String(k);
          delete mem[sk];
          delete sharedStore[prefix + sk];
          postParent({ type: 'HIDESIGN_STORE_SET', key: prefix + sk, value: undefined });
        },
        clear: function () {
          var oldKeys = Object.keys(mem);
          mem = Object.create(null);
          for (var i = 0; i < oldKeys.length; i++) {
            var fk = prefix + oldKeys[i];
            delete sharedStore[fk];
            postParent({ type: 'HIDESIGN_STORE_SET', key: fk, value: undefined });
          }
        },
        key: function (i) {
          var ks = Object.keys(mem);
          return i >= 0 && i < ks.length ? ks[i] : null;
        },
        get length() {
          return Object.keys(mem).length;
        },
      };
      shimmedStorages.push(hydrateFromShared);
      return api;
    }

    [
      ['localStorage', LS_PREFIX],
      ['sessionStorage', SS_PREFIX],
    ].forEach(function (pair) {
      var prop = pair[0];
      var pfx = pair[1];
      var ok = false;
      try {
        var nativeS = window[prop];
        if (nativeS) {
          nativeS.getItem('__hd_probe__');
          ok = true;
        }
      } catch (err) {
        ok = false;
      }
      if (!ok) {
        try {
          Object.defineProperty(window, prop, {
            configurable: true,
            enumerable: true,
            value: makeSyncedMemStorage(pfx),
          });
        } catch (_) {}
      }
    });

    try {
      void document.cookie;
    } catch (err) {
      try {
        var memCookies = Object.create(null);
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          get: function () {
            return Object.keys(memCookies).map(function (k) { return memCookies[k]; }).join('; ');
          },
          set: function (v) {
            var rawCookie = String(v || '');
            var parts = rawCookie.split(';');
            var pair = (parts[0] || '').trim();
            if (!pair) return;
            var eq = pair.indexOf('=');
            var key = eq >= 0 ? pair.slice(0, eq).trim() : pair;
            if (!key) return;
            if (/max-age\\s*=\\s*0\\b/i.test(rawCookie)) {
              delete memCookies[key];
            } else {
              memCookies[key] = pair;
            }
          },
        });
      } catch (_) {}
    }

    ${buildOpaqueOriginBrowserApiShimsJs()}
  } catch (e) {}

  function syncShimmedStorages() {
    for (var i = 0; i < shimmedStorages.length; i++) {
      try { shimmedStorages[i](); } catch (e) {}
    }
  }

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
    str = str.replace(/^https?:\\/\\/hidesign\\.local\\//i, '');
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

  function getPublicStoreSnapshot() {
    var copy = {};
    var keys = Object.keys(sharedStore);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (!isInternalStorageKey(k) && sharedStore[k] !== undefined) {
        copy[k] = sharedStore[k];
      }
    }
    return copy;
  }

  function notifyStoreListeners(changedKey) {
    var pub = getPublicStoreSnapshot();
    for (var i = 0; i < storeListeners.length; i++) {
      try { storeListeners[i](pub, changedKey); } catch (e) {}
    }
    dispatchCustom('hidesign:storechange', { store: pub, key: changedKey });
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
        return Object.prototype.hasOwnProperty.call(sharedStore, key) && sharedStore[key] !== undefined
          ? sharedStore[key]
          : fallback;
      },
      set: function (key, value) {
        if (!key) return;
        var sk = String(key);
        if (value === undefined) {
          delete sharedStore[sk];
        } else {
          sharedStore[sk] = value;
        }
        postParent({ type: 'HIDESIGN_STORE_SET', key: sk, value: value });
        notifyStoreListeners(sk);
      },
      remove: function (key) {
        if (!key) return;
        var sk = String(key);
        delete sharedStore[sk];
        postParent({ type: 'HIDESIGN_STORE_SET', key: sk, value: undefined });
        notifyStoreListeners(sk);
      },
      getAll: function () {
        return getPublicStoreSnapshot();
      },
      clear: function () {
        var keepInternal = {};
        var keys = Object.keys(sharedStore);
        for (var i = 0; i < keys.length; i++) {
          if (isInternalStorageKey(keys[i])) keepInternal[keys[i]] = sharedStore[keys[i]];
        }
        sharedStore = keepInternal;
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

    var hdLocProxy = {
      get href() {
        var scr = String(navState.screen || 'index.html').replace(/^\\/+/, '');
        return 'https://hidesign.local/' + scr + (navState.query || '') + (navState.hash || '');
      },
      set href(val) {
        var raw = String(val == null ? '' : val).trim();
        if (!raw) return;
        if (raw.charAt(0) === '#') {
          navState.hash = raw;
          if (raw.length > 1 && typeof document.getElementById === 'function') {
            var hid = raw.slice(1);
            try { hid = decodeURIComponent(hid); } catch (_) {}
            var hel = document.getElementById(hid);
            if (hel) {
              if (typeof coreHandle.scrollToElement === 'function') {
                coreHandle.scrollToElement(hel);
              } else if (typeof hel.getBoundingClientRect === 'function' && typeof window.scrollTo === 'function') {
                var hRect = hel.getBoundingClientRect();
                window.scrollTo({ top: Math.max(0, hRect.top + (window.scrollY || window.pageYOffset || 0)), behavior: 'smooth' });
              }
            }
          }
          dispatchCustom('hidesign:navchange', { screen: navState.screen, query: navState.query, hash: navState.hash, params: parseQueryToParams(navState.query) });
          return;
        }
        if (raw.charAt(0) === '?') {
          window.HiDesignNav.go(navState.screen + raw);
          return;
        }
        window.HiDesignNav.go(raw);
      },
      get search() {
        return navState.query || (window.location && window.location.search) || '';
      },
      set search(val) {
        var q = String(val == null ? '' : val).trim();
        if (q && q.charAt(0) !== '?') q = '?' + q;
        window.HiDesignNav.go(navState.screen + q + (navState.hash || ''));
      },
      get hash() {
        return navState.hash || (window.location && window.location.hash) || '';
      },
      set hash(val) {
        var h = String(val == null ? '' : val).trim();
        if (h && h.charAt(0) !== '#') h = '#' + h;
        this.href = h || '#';
      },
      get pathname() {
        return '/' + String(navState.screen || 'index.html').replace(/^\\/+/, '');
      },
      set pathname(val) {
        this.href = val;
      },
      protocol: 'https:',
      host: 'hidesign.local',
      hostname: 'hidesign.local',
      port: '',
      origin: 'https://hidesign.local',
      assign: function (url) { hdLocProxy.href = url; },
      replace: function (url) { hdLocProxy.href = url; },
      reload: function () {
        postParent({
          type: 'HIDESIGN_NAVIGATE',
          targetScreen: navState.screen,
          query: navState.query || '',
          hash: navState.hash || '',
          rawTarget: navState.screen + (navState.query || '') + (navState.hash || ''),
          reload: true,
        });
      },
      toString: function () { return hdLocProxy.href; },
    };
    Object.defineProperty(window, '__hdLocationProxy', {
      configurable: true,
      get: function () { return hdLocProxy; },
      set: function (v) { hdLocProxy.href = v; },
    });
  } catch (e) {}

  // Surface uncaught prototype runtime errors (including synchronous <script> crashes) to workspace
  var reportedErrors = 0;
  var reportedErrorMessages = [];
  function reportRuntimeError(msg, line) {
    if (reportedErrors >= 5) return;
    var text = String(msg || '').trim();
    if (!text || /ResizeObserver/i.test(text)) return;
    var formatted = typeof line === 'number' && line > 0 ? text.slice(0, 220) + ' (line ' + line + ')' : text.slice(0, 240);
    if (reportedErrorMessages.indexOf(formatted) === -1) {
      reportedErrorMessages.push(formatted);
    }
    if (reportedErrors >= 3) return;
    reportedErrors += 1;
    postParent({
      type: 'HIDESIGN_PREVIEW_RUNTIME_ERROR',
      filePath: navState.screen,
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

  var cspViolationMessages = [];
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('securitypolicyviolation', function (ev) {
      if (!ev || cspViolationMessages.length >= 6) return;
      var dir = String(ev.effectiveDirective || ev.violatedDirective || 'resource').trim();
      var uri = String(ev.blockedURI || '').trim();
      if (!uri || uri === 'inline' || uri === 'eval' || uri === 'data' || uri === 'blob') return;
      var entry = 'CSP blocked ' + dir + ': ' + uri.slice(0, 180);
      if (cspViolationMessages.indexOf(entry) === -1) {
        cspViolationMessages.push(entry);
      }
    });
  }

  var coreHandle = {
    getActiveFile: function () { return navState.screen; },
    setActiveFile: function (fp) { ACTIVE_FILE = fp; navState.screen = fp; },
    navState: navState,
    getSharedStore: function () { return sharedStore; },
    replaceSharedStore: function (next) {
      sharedStore = Object.assign({}, next || {});
      syncShimmedStorages();
    },
    postParent: postParent,
    parseQueryToParams: parseQueryToParams,
    serializeParamsToQuery: serializeParamsToQuery,
    parseLocalNavTarget: parseLocalNavTarget,
    dispatchCustom: dispatchCustom,
    notifyStoreListeners: notifyStoreListeners,
    reportRuntimeError: reportRuntimeError,
    getReportedErrors: function () { return reportedErrorMessages.slice(); },
    getCspViolations: function () { return cspViolationMessages.slice(); },
  };
  try { window.__HIDESIGN_RUNTIME_BOOT__ = coreHandle; } catch (e) {}
`;
}

function buildHiDesignPreAuthorBootstrapScript(
  initialFilePath: string,
  parentOrigin: string,
  initialQuery: string,
  initialHash: string,
  initialStore: Record<string, unknown>,
  awaitInitialFonts = false,
  initialAliases: ReadonlyArray<readonly [string, string]> = []
): string {
  const safeFile = JSON.stringify(initialFilePath || 'index.html');
  const safeOrigin = JSON.stringify(parentOrigin || '*');
  const safeQuery = JSON.stringify(initialQuery || '');
  const safeHash = JSON.stringify(initialHash || '');
  const safeStore = JSON.stringify(initialStore || {}).replace(/</g, '\\u003c');
  const headFontRuntime = buildRuntimeDynamicWebFontLoaderJs({
    awaitInitialFonts,
    initialAliases,
    notifyParentFilePathExpr: safeFile,
  });
  return `<script data-od-sandbox-shim data-hidesign-preboot="true">\n(function () {${buildHiDesignCoreBootstrapBody(safeFile, safeOrigin, safeQuery, safeHash, safeStore)}\n${headFontRuntime}})();\n</script>`;
}

function buildHiDesignRuntimeBridgeScript(
  initialFilePath: string,
  parentOrigin: string,
  initialQuery: string,
  initialHash: string,
  initialStore: Record<string, unknown>,
  initialCollabPointerTracking = true,
  initialLocale: 'zh' | 'en' = 'zh',
  origThemeAttr = '',
  origModeAttr = '',
  origHasDarkClass = false
): string {
  const safeFile = JSON.stringify(initialFilePath || 'index.html');
  const safeOrigin = JSON.stringify(parentOrigin || '*');
  const safeQuery = JSON.stringify(initialQuery || '');
  const safeHash = JSON.stringify(initialHash || '');
  const safeStore = JSON.stringify(initialStore || {}).replace(/</g, '\\u003c');
  const safeManagedKeys = JSON.stringify(INJECT_MANAGED_TOKEN_KEYS);
  const safeLocale = JSON.stringify(initialLocale === 'en' ? 'en' : 'zh');
  const safeOrigTheme = JSON.stringify(origThemeAttr);
  const safeOrigMode = JSON.stringify(origModeAttr);
  const safeOrigDark = JSON.stringify(Boolean(origHasDarkClass));

  return `
<script data-od-sandbox-shim>
(function () {
  var MANAGED_TOKEN_KEYS = ${safeManagedKeys};
  var currentLocale = ${safeLocale};
  var ORIG_THEME_ATTR = ${safeOrigTheme};
  var ORIG_MODE_ATTR = ${safeOrigMode};
  var ORIG_HAS_DARK_CLASS = ${safeOrigDark};
  var core = (typeof window !== 'undefined' && window.__HIDESIGN_RUNTIME_BOOT__) ? window.__HIDESIGN_RUNTIME_BOOT__ : null;
  if (!core) {
    (function () {${buildHiDesignCoreBootstrapBody(safeFile, safeOrigin, safeQuery, safeHash, safeStore)}})();
    core = window.__HIDESIGN_RUNTIME_BOOT__;
  }
  var ACTIVE_FILE = core.getActiveFile();
  var navState = core.navState;
  var postParent = core.postParent;
  var parseQueryToParams = core.parseQueryToParams;
  var parseLocalNavTarget = core.parseLocalNavTarget;
  var dispatchCustom = core.dispatchCustom;
  var notifyStoreListeners = core.notifyStoreListeners;
  ${buildRuntimeDynamicWebFontLoaderJs()}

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

  function syncDeclarativeHiddenSlots(mode, hasHook) {
    try {
      var prevAuto = document.querySelectorAll('[data-od-auto-unhidden="true"]');
      for (var i = 0; i < prevAuto.length; i++) {
        var pel = prevAuto[i];
        if (typeof pel.removeAttribute === 'function') pel.removeAttribute('data-od-auto-unhidden');
        pel.hidden = true;
        if (typeof pel.setAttribute === 'function') pel.setAttribute('hidden', '');
      }
      if (!hasHook && mode !== 'populated') {
        var activeSlots = document.querySelectorAll('[data-hidesign-state-view="' + mode + '"]');
        for (var j = 0; j < activeSlots.length; j++) {
          var ael = activeSlots[j];
          var isHid = Boolean(ael.hidden || (typeof ael.hasAttribute === 'function' && ael.hasAttribute('hidden')));
          if (isHid) {
            if (typeof ael.setAttribute === 'function') ael.setAttribute('data-od-auto-unhidden', 'true');
            ael.hidden = false;
            if (typeof ael.removeAttribute === 'function') ael.removeAttribute('hidden');
          }
        }
      }
    } catch (e) {}
  }

  function renderStateOverlay(rawMode, forceInvokeHook) {
    ensureMainWrapper();
    var prevMode = currentViewState;
    var mode = normalizeStateMode(rawMode);
    var modeChanged = mode !== prevMode || Boolean(forceInvokeHook);
    currentViewState = mode;

    var caps = detectStateCapabilities();
    var isNative = mode === 'populated' || !!caps.nativeStates[mode];
    document.documentElement.setAttribute('data-hidesign-state', mode);
    document.documentElement.setAttribute('data-hidesign-state-native', isNative ? 'true' : 'false');
    if (modeChanged) {
      syncDeclarativeHiddenSlots(mode, caps.hasHook);
    }

    var box = document.getElementById('hidesign-runtime-state-overlay');
    if (box) {
      if (!isNative && mode !== 'populated') {
        box.innerHTML = buildFallbackMarkup(mode);
      } else {
        box.innerHTML = '';
      }
    }

    if (modeChanged && typeof window.__HIDESIGN_SET_STATE__ === 'function') {
      try { window.__HIDESIGN_SET_STATE__(mode); } catch (e) {}
    }
    if (modeChanged) {
      dispatchCustom('hidesign:statechange', { mode: mode, prevMode: prevMode, isNative: isNative });
    }
    reportStateCapabilities();
    scheduleAnchorSync(true);
  }

  function applyThemePolarityAttrs(polarity, effectivePolarity, designSystemOverride) {
    var docEl = document.documentElement;
    if (!docEl) return;
    var resolvedEffective = effectivePolarity || (polarity === 'dark' ? 'dark' : 'light');
    if (designSystemOverride) {
      docEl.setAttribute('data-hidesign-ds-override', 'true');
    } else if (typeof docEl.removeAttribute === 'function') {
      docEl.removeAttribute('data-hidesign-ds-override');
    }
    if (polarity === 'light' || polarity === 'dark') {
      docEl.setAttribute('data-theme', polarity);
      docEl.setAttribute('data-mode', polarity);
      if (docEl.style) docEl.style.colorScheme = polarity;
      if (docEl.classList) {
        if (polarity === 'dark') docEl.classList.add('dark');
        else docEl.classList.remove('dark');
      }
    } else if (designSystemOverride) {
      docEl.setAttribute('data-theme', resolvedEffective);
      docEl.setAttribute('data-mode', resolvedEffective);
      if (docEl.style) docEl.style.colorScheme = resolvedEffective;
      if (docEl.classList) {
        if (resolvedEffective === 'dark') docEl.classList.add('dark');
        else docEl.classList.remove('dark');
      }
    } else {
      if (ORIG_THEME_ATTR) docEl.setAttribute('data-theme', ORIG_THEME_ATTR);
      else if (typeof docEl.removeAttribute === 'function') docEl.removeAttribute('data-theme');
      if (ORIG_MODE_ATTR) docEl.setAttribute('data-mode', ORIG_MODE_ATTR);
      else if (typeof docEl.removeAttribute === 'function') docEl.removeAttribute('data-mode');
      if (docEl.style) docEl.style.colorScheme = '';
      if (docEl.classList) {
        if (effectivePolarity === 'dark' || ORIG_HAS_DARK_CLASS) docEl.classList.add('dark');
        else docEl.classList.remove('dark');
      }
    }
    dispatchCustom('hidesign:themechange', {
      polarity: polarity || 'auto',
      effectivePolarity: resolvedEffective,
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
  core.scrollToElement = function (target) {
    scrollElementIntoIframeView(target, 'smooth', true);
  };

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
    if (typeof __hdRevealFontsNow === 'function') __hdRevealFontsNow();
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

  var designTokensUpdateSeq = 0;
  var fontTokenUpdateSeq = 0;
  var dynamicAppliedTokenKeys = {};
  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.styles && typeof msg.styles === 'object' && typeof msg.styles.fontFamily === 'string') {
      ensureDynamicGoogleFonts(msg.styles.fontFamily);
    }
    if (msg.type === 'HIDESIGN_UPDATE_DESIGN_TOKENS' && typeof msg.css === 'string') {
      var nextDesignCss = msg.css;
      var existingTokensEl = document.getElementById('hidesign-design-tokens');
      if (existingTokensEl && (existingTokensEl.textContent || '').trim() === nextDesignCss.trim()) {
        return;
      }
      var curDsSeq = ++designTokensUpdateSeq;
      ensureDynamicGoogleFonts(nextDesignCss, function () {
        if (curDsSeq !== designTokensUpdateSeq) return;
        var styleEl = document.getElementById('hidesign-design-tokens');
        if (!styleEl && document.head) {
          styleEl = document.createElement('style');
          styleEl.id = 'hidesign-design-tokens';
          styleEl.setAttribute('data-od-sandbox-shim', 'true');
          document.head.insertBefore(styleEl, document.head.firstChild);
        }
        if (styleEl && styleEl.textContent !== nextDesignCss) {
          styleEl.textContent = nextDesignCss;
        }
        scheduleAnchorSync(false);
      });
    }
    if (msg.type === 'HIDESIGN_UPDATE_TOKENS' && msg.cssVars) {
      // Seed currently active initial font vars onto documentElement.style before clearing
      // static #hidesign-user-tweaks so deferred ensureDynamicGoogleFonts swaps atomically
      // without flashing base/system fallback fonts while the new typeface downloads.
      var tweaksEl = document.getElementById('hidesign-user-tweaks');
      if (tweaksEl && tweaksEl.textContent) {
        var initFontRe = /(?:^|[;{]\s*)(--(?:font(?:-[a-z0-9_-]+)?|mono))\s*:\s*([^;{}]+)/gi;
        var ifm;
        while ((ifm = initFontRe.exec(tweaksEl.textContent)) !== null) {
          var initFk = ifm[1].trim();
          var initFv = ifm[2].replace(/\s*!important\s*$/i, '').trim();
          if (initFk && initFv && !document.documentElement.style.getPropertyValue(initFk)) {
            document.documentElement.style.setProperty(initFk, initFv);
            dynamicAppliedTokenKeys[initFk] = true;
          }
        }
        tweaksEl.textContent = '';
      }
      var fontSamples = [];
      var deferredFontProps = [];
      var curFontSeq = ++fontTokenUpdateSeq;
      var seenKeys = {};
      var applySingleTokenKey = function (k) {
        seenKeys[k] = true;
        var isFontKey = k === '--font' || k === '--mono' || k.indexOf('--font-') === 0;
        if (!(k in msg.cssVars) || msg.cssVars[k] === '' || msg.cssVars[k] == null) {
          delete dynamicAppliedTokenKeys[k];
          if (isFontKey) {
            deferredFontProps.push([k, null]);
          } else {
            document.documentElement.style.removeProperty(k);
          }
        } else {
          var strVal = String(msg.cssVars[k]);
          dynamicAppliedTokenKeys[k] = true;
          if (isFontKey) {
            fontSamples.push(strVal);
            deferredFontProps.push([k, strVal]);
          } else {
            document.documentElement.style.setProperty(k, strVal);
          }
        }
      };
      MANAGED_TOKEN_KEYS.forEach(applySingleTokenKey);
      Object.keys(dynamicAppliedTokenKeys).forEach(function (k) {
        if (!seenKeys[k]) applySingleTokenKey(k);
      });
      Object.keys(msg.cssVars).forEach(function (k) {
        if (!seenKeys[k] && typeof k === 'string' && k.indexOf('--') === 0) {
          applySingleTokenKey(k);
        }
      });
      var commitFontProps = function () {
        if (curFontSeq !== fontTokenUpdateSeq) return;
        for (var fi = 0; fi < deferredFontProps.length; fi++) {
          var fp = deferredFontProps[fi];
          if (fp[1] === null) document.documentElement.style.removeProperty(fp[0]);
          else document.documentElement.style.setProperty(fp[0], fp[1]);
        }
        scheduleAnchorSync(false);
      };
      if (fontSamples.length > 0) {
        ensureDynamicGoogleFonts(fontSamples.join('; '), commitFontProps);
      } else {
        commitFontProps();
      }
      scheduleAnchorSync(false);
    }
    if (msg.type === 'HIDESIGN_SET_THEME') {
      applyThemePolarityAttrs(
        msg.polarity || 'auto',
        msg.effectivePolarity || 'light',
        Boolean(msg.designSystemOverride)
      );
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
      core.replaceSharedStore(msg.store);
      notifyStoreListeners('*');
    }
    if (msg.type === 'HIDESIGN_NAV_PARAMS') {
      navState.query = typeof msg.query === 'string' ? msg.query : '';
      navState.hash = typeof msg.hash === 'string' ? msg.hash : '';
      var navDetail = {
        screen: navState.screen,
        query: navState.query,
        params: parseQueryToParams(navState.query),
        hash: navState.hash,
      };
      dispatchCustom('hidesign:navchange', navDetail);
      dispatchCustom('hidesign:navparams', navDetail);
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
        core.setActiveFile(msg.filePath);
      }
      collectAnchorSnapshots(true);
    }
    if (msg.type === 'HIDESIGN_SCROLL_TO_ANCHOR') {
      if (typeof msg.filePath === 'string' && msg.filePath) {
        ACTIVE_FILE = msg.filePath;
        core.setActiveFile(msg.filePath);
      }
      scrollIframeToCommentAnchor(msg);
    }
    if (msg.type === 'HIDESIGN_INSPECT_REGION') {
      inspectRegion(msg.requestId, msg.bounds || null, msg.marks || []);
    }
    if (msg.type === 'HIDESIGN_RUN_FIRST_FRAME_AUDIT') {
      runFirstFrameAudit(msg.requestId, msg);
    }
  });

  function parseCssRgbaColor(str) {
    if (!str || str === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    var m = String(str).match(/rgba?\\(\\s*([\\d.]+)\\s*[,\\s]\\s*([\\d.]+)\\s*[,\\s]\\s*([\\d.]+)(?:\\s*[,/]\\s*([\\d.]+%?))?\\s*\\)/i);
    if (!m) return null;
    var r = Math.max(0, Math.min(255, parseFloat(m[1])));
    var g = Math.max(0, Math.min(255, parseFloat(m[2])));
    var b = Math.max(0, Math.min(255, parseFloat(m[3])));
    var a = 1;
    if (m[4] !== undefined && m[4] !== '') {
      a = String(m[4]).indexOf('%') !== -1 ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      a = Math.max(0, Math.min(1, isNaN(a) ? 1 : a));
    }
    return { r: r, g: g, b: b, a: a };
  }

  function compositeRgba(fg, bg) {
    var outA = fg.a + bg.a * (1 - fg.a);
    if (outA <= 0.0001) return { r: 255, g: 255, b: 255, a: 0 };
    return {
      r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / outA,
      g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / outA,
      b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / outA,
      a: outA,
    };
  }

  function srgbChannelLum(c) {
    var v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }

  function rgbaRelativeLum(rgb) {
    return 0.2126 * srgbChannelLum(rgb.r) + 0.7152 * srgbChannelLum(rgb.g) + 0.0722 * srgbChannelLum(rgb.b);
  }

  function formatRgbHex(rgb) {
    var toHex = function (n) {
      var h = Math.max(0, Math.min(255, Math.round(n))).toString(16);
      return h.length < 2 ? '0' + h : h;
    };
    return '#' + toHex(rgb.r) + toHex(rgb.g) + toHex(rgb.b);
  }

  function describeAuditSelector(el) {
    if (!el || !el.tagName) return 'unknown';
    var tag = el.tagName.toLowerCase();
    var odId = el.getAttribute && el.getAttribute('data-od-id');
    var id = el.id ? '#' + el.id : '';
    var cls = '';
    if (typeof el.className === 'string' && el.className.trim()) {
      cls = '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.');
    }
    return tag + id + cls + (odId ? '[data-od-id="' + odId + '"]' : '');
  }

  function isAuditElementVisible(el, cs) {
    if (!el || !cs) return false;
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.15) return false;
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
    var r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }

  function resolveEffectiveBackgroundRgba(el, fallbackDark) {
    var stack = [];
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var cs = window.getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') {
        return null;
      }
      var parsed = parseCssRgbaColor(cs.backgroundColor);
      if (parsed && parsed.a > 0.01) {
        stack.push(parsed);
        if (parsed.a >= 0.995) break;
      }
      cur = cur.parentElement;
    }
    var base = fallbackDark ? { r: 15, g: 15, b: 16, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
    for (var i = stack.length - 1; i >= 0; i--) {
      base = compositeRgba(stack[i], base);
    }
    return base;
  }

  function collectThemeContrastFailures(themeLabel) {
    var isDark = themeLabel === 'dark';
    var candidates = document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,span,a,button,label,li,td,th,small,strong,em,div');
    var failures = [];
    var seenKeys = {};
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (el.closest('[data-od-sandbox-shim],[data-od-edit-bridge],#hidesign-runtime-state-overlay')) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      var directText = '';
      for (var c = 0; c < el.childNodes.length; c++) {
        if (el.childNodes[c].nodeType === 3) {
          directText += el.childNodes[c].nodeValue || '';
        }
      }
      directText = directText.replace(/\\s+/g, ' ').trim();
      if (!directText) continue;
      var cs = window.getComputedStyle(el);
      if (!isAuditElementVisible(el, cs)) continue;
      var fgRaw = parseCssRgbaColor(cs.color);
      if (!fgRaw || fgRaw.a < 0.2) continue;
      var bg = resolveEffectiveBackgroundRgba(el, isDark);
      if (!bg) continue;
      var fg = compositeRgba(fgRaw, bg);
      var l1 = rgbaRelativeLum(fg);
      var l2 = rgbaRelativeLum(bg);
      var ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      var fontSize = parseFloat(cs.fontSize || '14') || 14;
      var fontWeight = parseInt(cs.fontWeight || '400', 10) || 400;
      var isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      var required = isLarge ? 3.0 : 4.5;
      if (ratio + 0.08 < required) {
        var sel = describeAuditSelector(el);
        var dedupKey = themeLabel + '::' + formatRgbHex(fg) + '::' + formatRgbHex(bg) + '::' + sel;
        if (seenKeys[dedupKey]) continue;
        seenKeys[dedupKey] = true;
        failures.push({
          theme: themeLabel,
          selector: sel,
          text: directText.slice(0, 48),
          fg: formatRgbHex(fg),
          bg: formatRgbHex(bg),
          ratio: Number(ratio.toFixed(2)),
          required: required,
          deficit: required - ratio,
        });
      }
      if (failures.length >= 24) break;
    }
    failures.sort(function (a, b) { return b.deficit - a.deficit; });
    return failures.slice(0, 4).map(function (f) {
      return {
        theme: f.theme,
        selector: f.selector,
        text: f.text,
        fg: f.fg,
        bg: f.bg,
        ratio: f.ratio,
        required: f.required,
      };
    });
  }

  function hasDualThemeRulesInDocument() {
    for (var i = 0; i < document.styleSheets.length; i++) {
      try {
        var sheet = document.styleSheets[i];
        var owner = sheet && sheet.ownerNode;
        if (
          owner &&
          owner.hasAttribute &&
          owner.hasAttribute('data-od-sandbox-shim') &&
          owner.id !== 'hidesign-design-tokens'
        ) {
          continue;
        }
        var rules = sheet.cssRules;
        if (!rules) continue;
        for (var j = 0; j < rules.length; j++) {
          var txt = rules[j].selectorText || rules[j].cssText || '';
          if (/data-theme|data-mode|\\.dark\\b/i.test(txt)) return true;
        }
      } catch (e) {}
    }
    return false;
  }

  function runFirstFrameAudit(requestId, opts) {
    try {
      if (typeof __hdRevealFontsNow === 'function') __hdRevealFontsNow();
      ensureStableIds();
      var runtimeErrors = core && typeof core.getReportedErrors === 'function' ? core.getReportedErrors() : [];

      // 1. Unlabeled icon-only buttons / links
      var unlabeledButtons = [];
      var interactive = document.querySelectorAll('button, a[href], [role="button"]');
      for (var i = 0; i < interactive.length && unlabeledButtons.length < 6; i++) {
        var btn = interactive[i];
        if (btn.closest('[data-od-sandbox-shim],[data-od-edit-bridge],#hidesign-runtime-state-overlay')) continue;
        var bcs = window.getComputedStyle(btn);
        if (!isAuditElementVisible(btn, bcs)) continue;
        var visibleTxt = (btn.textContent || '').replace(/\\s+/g, '').trim();
        var ariaLabel = (btn.getAttribute('aria-label') || '').trim();
        var ariaLabelledBy = (btn.getAttribute('aria-labelledby') || '').trim();
        var titleAttr = (btn.getAttribute('title') || '').trim();
        if (visibleTxt || ariaLabel || ariaLabelledBy || titleAttr) continue;
        var imgAlt = btn.querySelector('img[alt]');
        if (imgAlt && (imgAlt.getAttribute('alt') || '').trim()) continue;
        var svgTitle = btn.querySelector('svg title');
        if (svgTitle && (svgTitle.textContent || '').trim()) continue;
        unlabeledButtons.push({
          selector: describeAuditSelector(btn),
          tag: btn.tagName.toLowerCase(),
          htmlSnippet: (btn.outerHTML || '').replace(/\\s+/g, ' ').slice(0, 180),
        });
      }

      // 2. Light & Dark WCAG AA contrast audit (synchronous non-painting dual-theme sample)
      var root = document.documentElement;
      var curHasDark = root.classList.contains('dark') || root.getAttribute('data-theme') === 'dark' || root.getAttribute('data-mode') === 'dark';
      var activeTheme = curHasDark ? 'dark' : 'light';
      var contrastFailures = collectThemeContrastFailures(activeTheme);

      if ((!opts || opts.checkDualTheme !== false) && hasDualThemeRulesInDocument()) {
        var prevDataTheme = root.getAttribute('data-theme');
        var prevDataMode = root.getAttribute('data-mode');
        var prevHadDarkClass = root.classList.contains('dark');
        var freezeEl = document.createElement('style');
        freezeEl.setAttribute('data-od-sandbox-shim', 'true');
        freezeEl.textContent = '*,*::before,*::after{transition:none!important;animation:none!important;}';
        if (document.head) document.head.appendChild(freezeEl);
        try {
          var altTheme = activeTheme === 'dark' ? 'light' : 'dark';
          root.setAttribute('data-theme', altTheme);
          root.setAttribute('data-mode', altTheme);
          if (altTheme === 'dark') root.classList.add('dark');
          else root.classList.remove('dark');
          var altFailures = collectThemeContrastFailures(altTheme);
          contrastFailures = contrastFailures.concat(altFailures).slice(0, 6);
        } finally {
          if (prevDataTheme === null) root.removeAttribute('data-theme');
          else root.setAttribute('data-theme', prevDataTheme);
          if (prevDataMode === null) root.removeAttribute('data-mode');
          else root.setAttribute('data-mode', prevDataMode);
          if (prevHadDarkClass) root.classList.add('dark');
          else root.classList.remove('dark');
          if (freezeEl.parentNode) freezeEl.parentNode.removeChild(freezeEl);
        }
      }

      // 3. Horizontal overflow check (authoritative at <= 400px mobile viewport or when requested; skipped for fullscreen/stage <canvas> games)
      var mobileOverflow = null;
      var vw = Math.round(window.innerWidth || root.clientWidth || 0);
      var vh = Math.round(window.innerHeight || root.clientHeight || 0);
      var isCanvasGameDom = (function () {
        var canvases = document.body ? document.body.querySelectorAll('canvas') : [];
        if (!canvases || !canvases.length) return false;
        var rootOv = window.getComputedStyle(root).overflow;
        var bodyOv = document.body ? window.getComputedStyle(document.body).overflow : '';
        var lockedVp = rootOv === 'hidden' || bodyOv === 'hidden';
        var tables = document.body ? document.body.querySelectorAll('table') : [];
        for (var ci = 0; ci < canvases.length; ci++) {
          var cv = canvases[ci];
          var ccs = window.getComputedStyle(cv);
          if (!isAuditElementVisible(cv, ccs)) continue;
          var cr = cv.getBoundingClientRect();
          if (cr.width <= 0 || cr.height <= 0) continue;
          if (vw > 0 && vh > 0 && cr.width >= vw * 0.7 && cr.height >= Math.min(vh * 0.5, 280) && tables.length === 0) return true;
          if (vw > 0 && vh > 0 && cr.width >= vw * 0.85 && cr.height >= vh * 0.5) return true;
          if (lockedVp && cr.width >= 240 && cr.height >= 200 && tables.length === 0) return true;
          var attrW = parseInt(cv.getAttribute('width') || '0', 10) || 0;
          var attrH = parseInt(cv.getAttribute('height') || '0', 10) || 0;
          if (attrW >= 280 && attrH >= 240 && tables.length === 0 && (lockedVp || cr.width > vw || cr.right > vw + 4)) return true;
        }
        return false;
      })();
      var shouldCheckOverflow =
        opts && opts.checkOverflow === false
          ? false
          : vw > 0 && (vw <= 400 || Boolean(opts && opts.checkOverflow)) && !isCanvasGameDom;
      if (shouldCheckOverflow) {
        var sw = Math.max(root.scrollWidth || 0, document.body ? document.body.scrollWidth || 0 : 0);
        if (sw - vw > 4) {
          var offenders = [];
          var allEls = document.body ? document.body.querySelectorAll('*') : [];
          for (var k = 0; k < allEls.length && offenders.length < 5; k++) {
            var node = allEls[k];
            if (node.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) continue;
            var nr = node.getBoundingClientRect();
            if (nr.width > 0 && nr.right > vw + 4) {
              var osel = describeAuditSelector(node);
              if (offenders.indexOf(osel) === -1) offenders.push(osel);
            }
          }
          mobileOverflow = {
            viewportWidth: vw,
            scrollWidth: sw,
            overflowPx: Math.round(sw - vw),
            offendingSelectors: offenders,
          };
        }
      }

      // 4. CSP-blocked external assets, unresolved res:// resources & broken visible images
      var blockedOrBrokenAssets = core && typeof core.getCspViolations === 'function' ? core.getCspViolations() : [];
      var imgs = document.body ? document.body.querySelectorAll('img[src]') : [];
      for (var im = 0; im < imgs.length && blockedOrBrokenAssets.length < 6; im++) {
        var imgEl = imgs[im];
        if (imgEl.closest('[data-od-sandbox-shim],[data-od-edit-bridge],#hidesign-runtime-state-overlay')) continue;
        var ics = window.getComputedStyle(imgEl);
        if (!isAuditElementVisible(imgEl, ics)) continue;
        var hdResUri = (imgEl.getAttribute('data-hd-res') || '').trim();
        if (hdResUri) {
          if (imgEl.getAttribute('data-hd-res-loading') === '1') continue;
          if (imgEl.getAttribute('data-hd-res-error') === '1') {
            var hdErrMsg = 'Unresolved workspace resource URI on ' + describeAuditSelector(imgEl) + ': ' + hdResUri.slice(0, 120);
            if (blockedOrBrokenAssets.indexOf(hdErrMsg) === -1) blockedOrBrokenAssets.push(hdErrMsg);
          }
          continue;
        }
        var rawImgSrc = (imgEl.getAttribute('src') || '').trim();
        if (!rawImgSrc) continue;
        if (/^brand-asset:\\/\\//i.test(rawImgSrc)) {
          var unresolvedMsg = 'Unresolved brand asset URI on ' + describeAuditSelector(imgEl) + ': ' + rawImgSrc.slice(0, 120);
          if (blockedOrBrokenAssets.indexOf(unresolvedMsg) === -1) blockedOrBrokenAssets.push(unresolvedMsg);
        } else if (/^res:\\/\\//i.test(rawImgSrc)) {
          var rawResMsg = 'Unresolved workspace resource URI on ' + describeAuditSelector(imgEl) + ': ' + rawImgSrc.slice(0, 120);
          if (blockedOrBrokenAssets.indexOf(rawResMsg) === -1) blockedOrBrokenAssets.push(rawResMsg);
        } else if (imgEl.complete && imgEl.naturalWidth === 0 && !/^data:image\\/svg\\+xml/i.test(rawImgSrc)) {
          var brokenMsg = 'Broken image failed to render on ' + describeAuditSelector(imgEl) + ': ' + rawImgSrc.slice(0, 140);
          if (blockedOrBrokenAssets.indexOf(brokenMsg) === -1) blockedOrBrokenAssets.push(brokenMsg);
        }
      }
      var resErrNodes = document.body ? document.body.querySelectorAll('[data-hd-res-error="1"]') : [];
      for (var reIdx = 0; reIdx < resErrNodes.length && blockedOrBrokenAssets.length < 6; reIdx++) {
        var errNode = resErrNodes[reIdx];
        if ((errNode.tagName || '').toLowerCase() === 'img') continue;
        if (errNode.closest('[data-od-sandbox-shim],[data-od-edit-bridge],#hidesign-runtime-state-overlay')) continue;
        var failedUri = (
          errNode.getAttribute('data-hd-res') ||
          errNode.getAttribute('data-hd-sprite') ||
          errNode.getAttribute('data-hd-motion') ||
          errNode.getAttribute('data-hd-dataset') ||
          ''
        ).trim();
        if (!failedUri) continue;
        var nodeErrMsg = 'Unresolved workspace resource URI on ' + describeAuditSelector(errNode) + ': ' + failedUri.slice(0, 120);
        if (blockedOrBrokenAssets.indexOf(nodeErrMsg) === -1) blockedOrBrokenAssets.push(nodeErrMsg);
      }

      postParent({
        type: 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY',
        requestId: requestId || '',
        filePath: navState.screen,
        telemetry: {
          runtimeErrors: runtimeErrors,
          contrastFailures: contrastFailures,
          unlabeledButtons: unlabeledButtons,
          mobileOverflow: mobileOverflow,
          blockedOrBrokenAssets: blockedOrBrokenAssets,
        },
      });
    } catch (err) {
      postParent({
        type: 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY',
        requestId: requestId || '',
        filePath: navState.screen,
        telemetry: {
          runtimeErrors: [],
          contrastFailures: [],
          unlabeledButtons: [],
          mobileOverflow: null,
          blockedOrBrokenAssets: [],
        },
      });
    }
  }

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

  function isOdEditModeActive() {
    if (!document.documentElement || typeof document.documentElement.getAttribute !== 'function') {
      return false;
    }
    var v = document.documentElement.getAttribute('data-od-edit-mode');
    return v !== null && v !== 'false';
  }

  // Forward Escape from inside sandboxed iframe to parent so tool modes & deck exit work seamlessly without hijacking game/canvas Undo/Redo shortcuts
  var lastIframeLockOrFsExitAt = 0;
  function onIframeLockOrFsChange() {
    if (!document.pointerLockElement && !document.fullscreenElement && !document.webkitFullscreenElement) {
      lastIframeLockOrFsExitAt = Date.now();
    }
  }
  document.addEventListener('pointerlockchange', onIframeLockOrFsChange, true);
  document.addEventListener('fullscreenchange', onIframeLockOrFsChange, true);
  document.addEventListener('webkitfullscreenchange', onIframeLockOrFsChange, true);

  window.addEventListener('keydown', function (ev) {
    if (ev.isComposing || ev.keyCode === 229) return;
    var t = ev.target;
    var inInput = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    if (ev.key === 'Escape') {
      if (inInput || ev.defaultPrevented) return;
      if (document.pointerLockElement || document.fullscreenElement || document.webkitFullscreenElement) return;
      if (lastIframeLockOrFsExitAt > 0 && Date.now() - lastIframeLockOrFsExitAt < 180) return;
      postParent({ type: 'HIDESIGN_IFRAME_ESCAPE' });
    }
  });

  // Capture-phase [data-nav-target] intercept runs BEFORE any prototype bubble listener (e.g. stray window.location.href)
  document.addEventListener('click', function (e) {
    if (document.documentElement.getAttribute('data-hidesign-comment-mode') === 'true') return;
    if (isOdEditModeActive()) return;
    var nav = e.target && e.target.closest ? e.target.closest('[data-nav-target]') : null;
    if (nav && !nav.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      var recoverOnNav = e.target && e.target.closest ? e.target.closest('[data-hidesign-recover]') : null;
      if (recoverOnNav && !recoverOnNav.closest('[data-od-sandbox-shim],[data-od-edit-bridge]')) {
        var navRecoverMode = recoverOnNav.getAttribute('data-hidesign-recover') || 'populated';
        if (window.parent === window) {
          renderStateOverlay(navRecoverMode, true);
        } else {
          postParent({ type: 'HIDESIGN_STATE_RECOVERED', mode: navRecoverMode });
        }
      }
      var rawNav = nav.getAttribute('data-nav-target') || '';
      var parsedNav = parseLocalNavTarget(rawNav);
      var navQuery = parsedNav ? parsedNav.query : '';
      var navHash = parsedNav ? parsedNav.hash : '';
      if (parsedNav && (!navQuery || !navHash)) {
        var hostAnchor =
          typeof nav.getAttribute === 'function' && nav.getAttribute('href')
            ? nav
            : (e.target && e.target.closest ? e.target.closest('a[href]') : null) ||
              (nav.closest ? nav.closest('a[href]') : null) ||
              (nav.querySelector ? nav.querySelector('a[href]') : null);
        if (hostAnchor && typeof hostAnchor.getAttribute === 'function') {
          var rawHostHref = (hostAnchor.getAttribute('href') || '').trim();
          var parsedHostHref = rawHostHref ? parseLocalNavTarget(rawHostHref) : null;
          if (parsedHostHref && parsedHostHref.targetScreen === parsedNav.targetScreen) {
            if (!navQuery && parsedHostHref.query) navQuery = parsedHostHref.query;
            if (!navHash && parsedHostHref.hash) navHash = parsedHostHref.hash;
          }
        }
      }
      postParent({
        type: 'HIDESIGN_NAVIGATE',
        targetScreen: parsedNav ? parsedNav.targetScreen : rawNav,
        query: navQuery,
        hash: navHash,
        rawTarget:
          parsedNav && (navQuery !== parsedNav.query || navHash !== parsedNav.hash)
            ? parsedNav.targetScreen + navQuery + navHash
            : rawNav,
      });
    }
  }, true);

  document.addEventListener('click', function (e) {
    var inCommentMode = document.documentElement.getAttribute('data-hidesign-comment-mode') === 'true';
    var inEditMode = isOdEditModeActive();
    var recoverBtn = e.target && e.target.closest ? e.target.closest('[data-hidesign-recover]') : null;
    if (recoverBtn && !inCommentMode && !inEditMode) {
      e.preventDefault();
      var targetRecoverMode = recoverBtn.getAttribute('data-hidesign-recover') || 'populated';
      if (window.parent === window) {
        renderStateOverlay(targetRecoverMode, true);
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

  // Bulletproof form sandbox: preserve native <dialog><form method="dialog"> closing, route local *.html
  // action forms through HiDesign multi-screen navigation (with GET FormData serialized), and prevent host escapes.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    var submitter = e.submitter || null;
    var effectiveMethod = (
      (submitter && typeof submitter.getAttribute === 'function' && submitter.getAttribute('formmethod')) ||
      (form && typeof form.getAttribute === 'function' && form.getAttribute('method')) ||
      ''
    ).trim().toLowerCase();
    if (effectiveMethod === 'dialog') return;
    if (e.defaultPrevented) return;
    e.preventDefault();
    if (isOdEditModeActive()) return;
    var rawAction = (
      (submitter && typeof submitter.getAttribute === 'function' && submitter.getAttribute('formaction')) ||
      (form && typeof form.getAttribute === 'function' && form.getAttribute('action')) ||
      ''
    ).trim();
    if (rawAction && /\\.html?(?:[?#]|$)/i.test(rawAction)) {
      var parsedAction = parseLocalNavTarget(rawAction);
      if (parsedAction && parsedAction.targetScreen) {
        var finalQuery = parsedAction.query || '';
        if (!effectiveMethod || effectiveMethod === 'get') {
          try {
            var pairs = [];
            if (typeof FormData === 'function' && form) {
              var fd = new FormData(form);
              fd.forEach(function (val, key) {
                if (typeof val === 'string') {
                  pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(val));
                }
              });
            }
            if (pairs.length > 0) {
              var baseQ = finalQuery ? finalQuery.replace(/^\\?/, '') : '';
              finalQuery = '?' + (baseQ ? baseQ + '&' : '') + pairs.join('&');
            }
          } catch (_) {}
        }
        postParent({
          type: 'HIDESIGN_NAVIGATE',
          targetScreen: parsedAction.targetScreen,
          query: finalQuery,
          hash: parsedAction.hash,
          rawTarget: rawAction,
        });
        return;
      }
    }
    showSandboxToast(currentLocale === 'en' ? 'Form submitted (prototype preview)' : '表单已提交（原型交互预览）');
  });

  window.addEventListener('scroll', function () { scheduleAnchorSync(false); }, true);
  window.addEventListener('resize', function () { scheduleAnchorSync(false); });

  function boot() {
    ensureStableIds();
    ensureMainWrapper();
    var initMode = normalizeStateMode(document.documentElement.getAttribute('data-hidesign-state'));
    if (initMode !== 'populated') {
      renderStateOverlay(initMode, true);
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
  const seenIds = new Set<string>();
  const hasSandboxShim = (rawAttrs: string) => {
    const strippedVals = rawAttrs.replace(/=\s*(?:"[^"]*"|'[^']*')/g, '=1');
    return /\bdata-od-sandbox-shim\b/i.test(strippedVals);
  };
  const readRealOdId = (rawAttrs: string): string | null => {
    const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      if (am[1]!.toLowerCase() === 'data-od-id') {
        return (am[2] ?? am[3] ?? am[4] ?? '').trim();
      }
    }
    return null;
  };
  const replaceRealOdId = (rawAttrs: string, replacementId: string): string => {
    let replaced = false;
    return rawAttrs.replace(
      /([^\s=/>]+)(\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)?/g,
      (fullAttr, name: string) => {
        if (!replaced && name.toLowerCase() === 'data-od-id') {
          replaced = true;
          return `data-od-id="${replacementId}"`;
        }
        return fullAttr;
      }
    );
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
        if (hasSandboxShim(attrs)) return full;
        const explicitId = readRealOdId(attrs);
        if (explicitId !== null) {
          if (explicitId && !seenIds.has(explicitId)) {
            seenIds.add(explicitId);
            return full;
          }
          const fresh = nextId();
          seenIds.add(fresh);
          return `<${taTag}${replaceRealOdId(attrs, fresh)}>${taBodyAndClose || ''}`;
        }
        const fresh = nextId();
        seenIds.add(fresh);
        return `<${taTag} data-od-id="${fresh}"${attrs}>${taBodyAndClose || ''}`;
      }
      if (!rawTag) return full; // comment, <script>...</script>, or <style>...</style>
      const tag = rawTag.toLowerCase();
      const attrs = rawAttrs || '';
      if (hasSandboxShim(attrs)) return full;
      const explicitId = readRealOdId(attrs);
      if (explicitId !== null) {
        if (explicitId && !seenIds.has(explicitId)) {
          seenIds.add(explicitId);
          return full;
        }
        const fresh = nextId();
        seenIds.add(fresh);
        return `<${rawTag}${replaceRealOdId(attrs, fresh)}${selfClose || ''}>`;
      }
      if (!STAMPABLE_TAGS.has(tag)) return full;
      const fresh = nextId();
      seenIds.add(fresh);
      return `<${rawTag} data-od-id="${fresh}"${attrs}${selfClose || ''}>`;
    }
  );
}

const INJECT_RAW_OR_COMMENT_RE =
  /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<textarea\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/textarea\s*>|$)|<title\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/title\s*>|$)/gi;

const INJECT_ATTR_TOKEN_RE = /(\s*)([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

interface InjectHtmlSegment {
  text: string;
  isRaw: boolean;
  start: number;
  end: number;
}

function splitInjectRawBlocks(html: string): InjectHtmlSegment[] {
  const segments: InjectHtmlSegment[] = [];
  INJECT_RAW_OR_COMMENT_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INJECT_RAW_OR_COMMENT_RE.exec(html)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        text: html.slice(lastIndex, match.index),
        isRaw: false,
        start: lastIndex,
        end: match.index,
      });
    }
    const end = match.index + match[0].length;
    segments.push({ text: match[0], isRaw: true, start: match.index, end });
    lastIndex = end;
    if (match[0].length === 0) INJECT_RAW_OR_COMMENT_RE.lastIndex += 1;
  }
  if (lastIndex < html.length) {
    segments.push({
      text: html.slice(lastIndex),
      isRaw: false,
      start: lastIndex,
      end: html.length,
    });
  }
  return segments;
}

function findFirstTagOutsideRaw(
  html: string,
  pattern: RegExp
): { start: number; end: number; match: RegExpExecArray } | null {
  const re = new RegExp(pattern.source, pattern.flags.replace(/g/g, ''));
  for (const seg of splitInjectRawBlocks(html)) {
    if (seg.isRaw) continue;
    const m = re.exec(seg.text);
    if (m) {
      return { start: seg.start + m.index, end: seg.start + m.index + m[0].length, match: m };
    }
  }
  return null;
}

function findLastTagOutsideRaw(
  html: string,
  pattern: RegExp
): { start: number; end: number; text: string } | null {
  const re = new RegExp(pattern.source, `${pattern.flags.replace(/g/g, '')}g`);
  let found: { start: number; end: number; text: string } | null = null;
  for (const seg of splitInjectRawBlocks(html)) {
    if (seg.isRaw) continue;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(seg.text)) !== null) {
      found = { start: seg.start + m.index, end: seg.start + m.index + m[0].length, text: m[0] };
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  return found;
}

function isMetaRefreshAttrs(attrs: string): boolean {
  INJECT_ATTR_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INJECT_ATTR_TOKEN_RE.exec(attrs)) !== null) {
    if (m[2].toLowerCase() === 'http-equiv') {
      const val = (m[3] ?? m[4] ?? m[5] ?? '').trim().toLowerCase();
      if (val === 'refresh') return true;
    }
  }
  return false;
}

export function buildOpaqueOriginBrowserApiShimsJs(): string {
  return `
    var cachesOk = false;
    try { void window.caches; cachesOk = true; } catch (_) { cachesOk = false; }
    if (!cachesOk) {
      try {
        var hdDummyCache = {
          match: function () { return Promise.resolve(undefined); },
          matchAll: function () { return Promise.resolve([]); },
          add: function () { return Promise.resolve(); },
          addAll: function () { return Promise.resolve(); },
          put: function () { return Promise.resolve(); },
          delete: function () { return Promise.resolve(false); },
          keys: function () { return Promise.resolve([]); }
        };
        Object.defineProperty(window, 'caches', {
          configurable: true,
          enumerable: true,
          value: {
            open: function () { return Promise.resolve(hdDummyCache); },
            match: function () { return Promise.resolve(undefined); },
            has: function () { return Promise.resolve(false); },
            delete: function () { return Promise.resolve(false); },
            keys: function () { return Promise.resolve([]); }
          }
        });
      } catch (_) {}
    }
    try {
      if (typeof navigator !== 'undefined') void navigator.serviceWorker;
    } catch (_) {
      try {
        Object.defineProperty(navigator, 'serviceWorker', {
          configurable: true,
          get: function () { return undefined; }
        });
      } catch (__) {}
    }
    var idbOk = true;
    try {
      if (
        window.indexedDB &&
        typeof window.indexedDB.open === 'function' &&
        (window.origin === 'null' || (window.location && window.location.protocol === 'about:'))
      ) {
        window.indexedDB.open('__hd_idb_probe__', 1);
      }
    } catch (_) {
      idbOk = false;
    }
    if (!idbOk) {
      try {
        var makeIdbReq = function () {
          var listeners = {};
          var req = {
            result: null,
            error: new Error('IndexedDB unavailable in sandbox preview'),
            source: null,
            transaction: null,
            readyState: 'pending',
            onsuccess: null,
            onerror: null,
            onupgradeneeded: null,
            onblocked: null,
            addEventListener: function (t, fn) {
              if (typeof fn !== 'function') return;
              (listeners[t] = listeners[t] || []).push(fn);
            },
            removeEventListener: function (t, fn) {
              var arr = listeners[t];
              if (!arr) return;
              var idx = arr.indexOf(fn);
              if (idx >= 0) arr.splice(idx, 1);
            }
          };
          setTimeout(function () {
            req.readyState = 'done';
            var ev = { type: 'error', target: req, currentTarget: req, preventDefault: function () {}, stopPropagation: function () {} };
            if (typeof req.onerror === 'function') { try { req.onerror(ev); } catch (__) {} }
            var arr = listeners.error || [];
            for (var k = 0; k < arr.length; k++) { try { arr[k](ev); } catch (__) {} }
          }, 0);
          return req;
        };
        Object.defineProperty(window, 'indexedDB', {
          configurable: true,
          enumerable: true,
          value: {
            open: function () { return makeIdbReq(); },
            deleteDatabase: function () { return makeIdbReq(); },
            databases: function () { return Promise.resolve([]); },
            cmp: function (a, b) { return a < b ? -1 : a > b ? 1 : 0; }
          }
        });
      } catch (_) {}
    }
  `;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof',
  'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do',
]);

function canStartRegexAfterToken(prevToken: string): boolean {
  if (!prevToken) return true;
  if (prevToken === '}') return true;
  if (REGEX_PRECEDING_KEYWORDS.has(prevToken)) return true;
  if (
    prevToken === ')' ||
    prevToken === '})' ||
    prevToken === ']' ||
    prevToken === '++' ||
    prevToken === '--'
  ) {
    return false;
  }
  const lastChar = prevToken[prevToken.length - 1];
  return /[({[;:?,=!&|^~+\-*%<>]/.test(lastChar);
}

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'with']);

function canEndJsExpressionToken(tok: string): boolean {
  if (!tok) return false;
  if (
    tok === ')' ||
    tok === '})' ||
    tok === ']' ||
    tok === '}' ||
    tok === '"' ||
    tok === '`' ||
    tok === '/re/' ||
    tok === '++' ||
    tok === '--'
  ) {
    return true;
  }
  if (/^[0-9]/.test(tok)) return true;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tok)) {
    return !REGEX_PRECEDING_KEYWORDS.has(tok) && tok !== 'function' && tok !== 'class' && tok !== 'var' && tok !== 'let' && tok !== 'const';
  }
  return false;
}

function skipTemplateLiteralInScan(code: string, startAfterBacktick: number): number {
  const n = code.length;
  let j = startAfterBacktick;
  while (j < n) {
    const ch = code[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '`') {
      return j + 1;
    }
    if (ch === '$' && code[j + 1] === '{') {
      const closeBrace = findMatchingDelimiterInJs(code, j + 1, '{', '}');
      if (closeBrace < 0) return n;
      j = closeBrace + 1;
      continue;
    }
    j += 1;
  }
  return n;
}

function findMatchingDelimiterInJs(
  code: string,
  openIdx: number,
  openCh: '(' | '[' | '{',
  closeCh: ')' | ']' | '}'
): number {
  const n = code.length;
  let depth = 1;
  let j = openIdx + 1;
  let prevTok: string = openCh;
  while (j < n) {
    const c = code[j];
    if (/\s/.test(c)) {
      j += 1;
      continue;
    }
    if (c === '/' && code[j + 1] === '/') {
      j += 2;
      while (j < n && code[j] !== '\n' && code[j] !== '\r') j += 1;
      continue;
    }
    if (c === '/' && code[j + 1] === '*') {
      j += 2;
      while (j < n && !(code[j] === '*' && code[j + 1] === '/')) j += 1;
      if (j < n) j += 2;
      continue;
    }
    if (c === '/' && canStartRegexAfterToken(prevTok)) {
      j += 1;
      let inClass = false;
      while (j < n) {
        const rc = code[j];
        if (rc === '\\') {
          j += 2;
          continue;
        }
        if (rc === '\n' || rc === '\r') break;
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          j += 1;
          while (j < n && /[A-Za-z]/.test(code[j])) j += 1;
          break;
        }
        j += 1;
      }
      prevTok = '/re/';
      continue;
    }
    if (c === "'" || c === '"') {
      const q = c;
      j += 1;
      while (j < n) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === q) {
          j += 1;
          break;
        }
        j += 1;
      }
      prevTok = '"';
      continue;
    }
    if (c === '`') {
      j = skipTemplateLiteralInScan(code, j + 1);
      prevTok = '`';
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const s = j;
      j += 1;
      while (j < n && /[A-Za-z0-9_$]/.test(code[j])) j += 1;
      prevTok = code.slice(s, j);
      continue;
    }
    if (c === openCh) depth += 1;
    else if (c === closeCh) {
      depth -= 1;
      if (depth === 0) return j;
    }
    prevTok = c;
    j += 1;
  }
  return -1;
}

function decodeHtmlAttrEntitiesForScript(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&#([0-9]{1,7});?/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&amp;/gi, '&');
}

function encodeHtmlAttrEntitiesForScript(raw: string, quote: '"' | "'"): string {
  let encoded = raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  if (quote === '"') {
    encoded = encoded.replace(/"/g, '&quot;');
  } else {
    encoded = encoded.replace(/'/g, '&#39;');
  }
  return encoded;
}

/**
 * Safely rewrites `(window|self|globalThis|document|top|parent).location` (including chained qualifiers & optional chaining `?.location`),
 * unshadowed bare `location = ...`, and unshadowed `location.(href|search|hash|pathname|origin|host|hostname|protocol|port|assign|replace|reload|toString)`
 * inside author inline `<script>` bodies and HTML `on*` event attributes to route through `window.__hdLocationProxy`,
 * without ever touching string literals, comments, regex literals, template literal text, object properties, or local bindings.
 */
export function rewriteInlineScriptForSandboxLocation(code: string, isModule = false): string {
  if (!/\blocation\b/.test(code)) return code;
  const n = code.length;
  const out: string[] = [];
  let i = 0;
  let prevToken = '';
  let prevPrevToken = '';
  let sawNewline = false;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let pendingClassBrace = false;
  let pendingBodyShadowLocation = false;
  const tplBraceStack: number[] = [];
  const braceKindStack: Array<'block' | 'object' | 'class' | 'tpl'> = [];
  const funcBraceDepthStack: number[] = [0];
  const paramStack: Array<{
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    inDefaultInit: boolean;
  }> = [];
  const patternStack: Array<{
    kind: 'object' | 'array';
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    inDefaultInit: boolean;
    afterColon: boolean;
  }> = [];
  const classStack: Array<{
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    inFieldInit: boolean;
  }> = [];
  const shadowedLocationBraceDepths: number[] = [];
  const conciseArrowShadowFloors: Array<{
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    sawBodyToken: boolean;
  }> = [];
  const declStack: Array<{
    kind: 'var' | 'let' | 'const';
    braceDepth: number;
    parenDepth: number;
    bracketDepth: number;
    inInit: boolean;
    sawBindingIdent: boolean;
  }> = [];

  const setPrevToken = (tok: string): void => {
    prevPrevToken = prevToken;
    prevToken = tok;
    sawNewline = false;
    if (tok !== '=>' && conciseArrowShadowFloors.length > 0) {
      conciseArrowShadowFloors[conciseArrowShadowFloors.length - 1].sawBodyToken = true;
    }
  };

  const popExpiredConciseArrows = (onTerminatorChar?: string): void => {
    while (conciseArrowShadowFloors.length > 0) {
      const top = conciseArrowShadowFloors[conciseArrowShadowFloors.length - 1];
      const belowDepth =
        braceDepth < top.braceDepth ||
        parenDepth < top.parenDepth ||
        bracketDepth < top.bracketDepth;
      const atFloorTerminator =
        braceDepth === top.braceDepth &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth &&
        (onTerminatorChar === ',' || onTerminatorChar === ';' || onTerminatorChar === 'asi');
      if (belowDepth || atFloorTerminator) {
        conciseArrowShadowFloors.pop();
      } else {
        break;
      }
    }
  };

  const applyAsiLineBreakIfEnded = (nextIdent?: string): void => {
    if (!sawNewline) return;
    const isBinaryContinuationKeyword =
      nextIdent === 'in' || nextIdent === 'of' || nextIdent === 'instanceof';
    if (isBinaryContinuationKeyword) return;
    if (canEndJsExpressionToken(prevToken)) {
      while (conciseArrowShadowFloors.length > 0) {
        const topArrow = conciseArrowShadowFloors[conciseArrowShadowFloors.length - 1];
        if (
          topArrow.sawBodyToken &&
          braceDepth === topArrow.braceDepth &&
          parenDepth === topArrow.parenDepth &&
          bracketDepth === topArrow.bracketDepth
        ) {
          conciseArrowShadowFloors.pop();
        } else {
          break;
        }
      }
      const topClass = classStack[classStack.length - 1];
      if (
        topClass &&
        topClass.inFieldInit &&
        braceDepth === topClass.braceDepth &&
        parenDepth === topClass.parenDepth &&
        bracketDepth === topClass.bracketDepth
      ) {
        topClass.inFieldInit = false;
      }
    }
    const topDeclBefore = declStack[declStack.length - 1];
    if (
      topDeclBefore &&
      braceDepth === topDeclBefore.braceDepth &&
      parenDepth === topDeclBefore.parenDepth &&
      bracketDepth === topDeclBefore.bracketDepth &&
      ((topDeclBefore.inInit && canEndJsExpressionToken(prevToken)) ||
        (!topDeclBefore.inInit &&
          topDeclBefore.sawBindingIdent &&
          prevToken !== ',' &&
          prevToken !== '{' &&
          prevToken !== '[' &&
          prevToken !== ':'))
    ) {
      declStack.pop();
    }
  };

  const isAtDirectBindingOrTargetSlot = (): boolean => {
    const topPattern = patternStack[patternStack.length - 1];
    if (
      topPattern &&
      braceDepth === topPattern.braceDepth &&
      parenDepth === topPattern.parenDepth &&
      bracketDepth === topPattern.bracketDepth
    ) {
      if (topPattern.inDefaultInit) return false;
      return topPattern.kind === 'array' || topPattern.afterColon;
    }
    const topParam = paramStack[paramStack.length - 1];
    if (
      topParam &&
      braceDepth === topParam.braceDepth &&
      parenDepth === topParam.parenDepth &&
      bracketDepth === topParam.bracketDepth
    ) {
      return !topParam.inDefaultInit;
    }
    const topDecl = declStack[declStack.length - 1];
    if (
      topDecl &&
      !topDecl.inInit &&
      braceDepth === topDecl.braceDepth &&
      parenDepth === topDecl.parenDepth &&
      bracketDepth === topDecl.bracketDepth
    ) {
      return true;
    }
    return false;
  };

  const isInsideActiveBindingScope = (): {
    inDeclaratorTarget: boolean;
    inParamTarget: boolean;
    inDestructuringTarget: boolean;
  } => {
    const topPattern = patternStack[patternStack.length - 1];
    const atPatternTarget = Boolean(
      topPattern &&
        !topPattern.inDefaultInit &&
        braceDepth === topPattern.braceDepth &&
        parenDepth === topPattern.parenDepth &&
        bracketDepth === topPattern.bracketDepth
    );
    const topParam = paramStack[paramStack.length - 1];
    const atTopParamTarget = Boolean(
      topParam &&
        !topParam.inDefaultInit &&
        braceDepth === topParam.braceDepth &&
        parenDepth === topParam.parenDepth &&
        bracketDepth === topParam.bracketDepth
    );
    const withinOpenParam = Boolean(
      topParam &&
        !topParam.inDefaultInit &&
        parenDepth === topParam.parenDepth &&
        braceDepth >= topParam.braceDepth &&
        bracketDepth >= topParam.bracketDepth
    );
    const topDecl = declStack[declStack.length - 1];
    const atTopDeclTarget = Boolean(
      topDecl &&
        !topDecl.inInit &&
        braceDepth === topDecl.braceDepth &&
        parenDepth === topDecl.parenDepth &&
        bracketDepth === topDecl.bracketDepth
    );
    const withinOpenDecl = Boolean(
      topDecl &&
        !topDecl.inInit &&
        parenDepth === topDecl.parenDepth &&
        braceDepth >= topDecl.braceDepth &&
        bracketDepth >= topDecl.bracketDepth
    );
    return {
      inDeclaratorTarget: atTopDeclTarget || (withinOpenDecl && atPatternTarget),
      inParamTarget: atTopParamTarget || (withinOpenParam && atPatternTarget),
      inDestructuringTarget: atPatternTarget,
    };
  };

  const isLocationLocallyShadowed = (): boolean =>
    shadowedLocationBraceDepths.length > 0 || conciseArrowShadowFloors.length > 0;

  const consumeTemplateSegment = (): void => {
    while (i < n) {
      const ch = code[i];
      if (ch === '\\') {
        out.push(code.slice(i, Math.min(n, i + 2)));
        i += 2;
        continue;
      }
      if (ch === '$' && code[i + 1] === '{') {
        out.push('${');
        i += 2;
        braceDepth += 1;
        tplBraceStack.push(braceDepth);
        braceKindStack.push('tpl');
        setPrevToken('${');
        return;
      }
      out.push(ch);
      i += 1;
      if (ch === '`') {
        setPrevToken('`');
        return;
      }
    }
  };

  while (i < n) {
    const ch = code[i];
    if (/\s/.test(ch)) {
      const start = i;
      while (i < n && /\s/.test(code[i])) {
        if (code[i] === '\n' || code[i] === '\r') sawNewline = true;
        i += 1;
      }
      out.push(code.slice(start, i));
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < n && code[i] !== '\n' && code[i] !== '\r') i += 1;
      out.push(code.slice(start, i));
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n' || code[i] === '\r') sawNewline = true;
        i += 1;
      }
      if (i < n) i += 2;
      out.push(code.slice(start, i));
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < n) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(code.slice(start, i));
      setPrevToken('"');
      continue;
    }
    if (ch === '`') {
      out.push('`');
      i += 1;
      consumeTemplateSegment();
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      const closeIdx = findMatchingDelimiterInJs(code, i, '(', ')');
      const afterClose = closeIdx >= 0 ? code.slice(closeIdx + 1) : '';
      const parentBraceKind = braceKindStack[braceKindStack.length - 1];
      const isFuncOrCatchHeader =
        prevToken === 'function' ||
        prevToken === 'catch' ||
        (prevPrevToken === 'function' && (prevToken === '*' || /^[A-Za-z_$]/.test(prevToken))) ||
        (prevToken &&
          /^[A-Za-z_$]/.test(prevToken) &&
          !CONTROL_PAREN_KEYWORDS.has(prevToken) &&
          (parentBraceKind === 'object' || parentBraceKind === 'class') &&
          /^\s*\{/.test(afterClose));
      const isArrowParams = /^\s*=>/.test(afterClose);
      if (isFuncOrCatchHeader || isArrowParams) {
        paramStack.push({
          braceDepth,
          parenDepth,
          bracketDepth,
          inDefaultInit: false,
        });
      }
      out.push('(');
      i += 1;
      setPrevToken('(');
      continue;
    }
    if (ch === ')') {
      while (paramStack.length > 0 && paramStack[paramStack.length - 1].parenDepth >= parenDepth) {
        paramStack.pop();
      }
      while (patternStack.length > 0 && patternStack[patternStack.length - 1].parenDepth >= parenDepth) {
        patternStack.pop();
      }
      while (declStack.length > 0 && declStack[declStack.length - 1].parenDepth >= parenDepth) {
        declStack.pop();
      }
      if (parenDepth > 0) parenDepth -= 1;
      popExpiredConciseArrows();
      out.push(')');
      i += 1;
      setPrevToken(')');
      continue;
    }
    if (ch === '[') {
      const topClass = classStack[classStack.length - 1];
      if (
        sawNewline &&
        topClass &&
        topClass.inFieldInit &&
        braceDepth === topClass.braceDepth &&
        parenDepth === topClass.parenDepth &&
        bracketDepth === topClass.bracketDepth &&
        canEndJsExpressionToken(prevToken)
      ) {
        topClass.inFieldInit = false;
      }
      let isArrayPattern = isAtDirectBindingOrTargetSlot();
      if (!isArrayPattern && !canEndJsExpressionToken(prevToken)) {
        const closeIdx = findMatchingDelimiterInJs(code, i, '[', ']');
        if (closeIdx >= 0) {
          const afterBracket = code.slice(closeIdx + 1);
          if (
            /^\s*=(?![=>])/.test(afterBracket) ||
            (parenDepth > 0 && /^\s*(?:in|of)\b/.test(afterBracket))
          ) {
            isArrayPattern = true;
          }
        }
      }
      bracketDepth += 1;
      if (isArrayPattern) {
        patternStack.push({
          kind: 'array',
          braceDepth,
          parenDepth,
          bracketDepth,
          inDefaultInit: false,
          afterColon: false,
        });
      }
      out.push('[');
      i += 1;
      setPrevToken('[');
      continue;
    }
    if (ch === ']') {
      while (
        patternStack.length > 0 &&
        patternStack[patternStack.length - 1].kind === 'array' &&
        patternStack[patternStack.length - 1].bracketDepth >= bracketDepth
      ) {
        patternStack.pop();
      }
      if (bracketDepth > 0) bracketDepth -= 1;
      popExpiredConciseArrows();
      out.push(']');
      i += 1;
      setPrevToken(']');
      continue;
    }
    if (ch === '{') {
      applyAsiLineBreakIfEnded();
      const parentKind = braceKindStack[braceKindStack.length - 1];
      let nextKind: 'block' | 'object' | 'class' = 'object';
      if (pendingClassBrace) {
        nextKind = 'class';
        pendingClassBrace = false;
      } else if (
        prevToken === '' ||
        prevToken === ';' ||
        prevToken === ')' ||
        prevToken === '=>' ||
        prevToken === 'else' ||
        prevToken === 'do' ||
        prevToken === 'try' ||
        prevToken === 'finally' ||
        ((prevToken === '{' || prevToken === '}' || prevToken === ':') && parentKind !== 'object')
      ) {
        nextKind = 'block';
      }
      let isObjectPattern = false;
      if (nextKind === 'object') {
        isObjectPattern = isAtDirectBindingOrTargetSlot();
        if (!isObjectPattern) {
          const closeIdx = findMatchingDelimiterInJs(code, i, '{', '}');
          if (closeIdx >= 0) {
            const afterBrace = code.slice(closeIdx + 1);
            if (
              /^\s*=(?![=>])/.test(afterBrace) ||
              (parenDepth > 0 && /^\s*(?:in|of)\b/.test(afterBrace))
            ) {
              isObjectPattern = true;
            }
          }
        }
      }
      braceDepth += 1;
      braceKindStack.push(nextKind);
      if (nextKind === 'class') {
        classStack.push({
          braceDepth,
          parenDepth,
          bracketDepth,
          inFieldInit: false,
        });
      } else if (isObjectPattern) {
        patternStack.push({
          kind: 'object',
          braceDepth,
          parenDepth,
          bracketDepth,
          inDefaultInit: false,
          afterColon: false,
        });
      }
      if (nextKind === 'block' && (prevToken === ')' || prevToken === '=>')) {
        funcBraceDepthStack.push(braceDepth);
      }
      if (pendingBodyShadowLocation && nextKind === 'block') {
        shadowedLocationBraceDepths.push(braceDepth);
        pendingBodyShadowLocation = false;
      }
      out.push('{');
      i += 1;
      setPrevToken('{');
      continue;
    }
    if (ch === '}') {
      if (tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === braceDepth) {
        tplBraceStack.pop();
        braceKindStack.pop();
        while (patternStack.length > 0 && patternStack[patternStack.length - 1].braceDepth >= braceDepth) {
          patternStack.pop();
        }
        while (classStack.length > 0 && classStack[classStack.length - 1].braceDepth >= braceDepth) {
          classStack.pop();
        }
        while (declStack.length > 0 && declStack[declStack.length - 1].braceDepth >= braceDepth) {
          declStack.pop();
        }
        while (
          shadowedLocationBraceDepths.length > 0 &&
          shadowedLocationBraceDepths[shadowedLocationBraceDepths.length - 1] >= braceDepth
        ) {
          shadowedLocationBraceDepths.pop();
        }
        braceDepth -= 1;
        popExpiredConciseArrows();
        out.push('}');
        i += 1;
        consumeTemplateSegment();
        continue;
      }
      const closedKind = braceKindStack.pop();
      while (patternStack.length > 0 && patternStack[patternStack.length - 1].braceDepth >= braceDepth) {
        patternStack.pop();
      }
      while (classStack.length > 0 && classStack[classStack.length - 1].braceDepth >= braceDepth) {
        classStack.pop();
      }
      while (declStack.length > 0 && declStack[declStack.length - 1].braceDepth >= braceDepth) {
        declStack.pop();
      }
      while (
        shadowedLocationBraceDepths.length > 0 &&
        shadowedLocationBraceDepths[shadowedLocationBraceDepths.length - 1] >= braceDepth
      ) {
        shadowedLocationBraceDepths.pop();
      }
      if (
        funcBraceDepthStack.length > 1 &&
        funcBraceDepthStack[funcBraceDepthStack.length - 1] === braceDepth
      ) {
        funcBraceDepthStack.pop();
      }
      if (braceDepth > 0) braceDepth -= 1;
      popExpiredConciseArrows();
      out.push('}');
      i += 1;
      setPrevToken(closedKind === 'object' ? '})' : '}');
      continue;
    }
    if (ch === '/' && canStartRegexAfterToken(prevToken)) {
      const start = i;
      i += 1;
      let inCharClass = false;
      while (i < n) {
        const rc = code[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '\n' || rc === '\r') break;
        if (rc === '[') inCharClass = true;
        else if (rc === ']') inCharClass = false;
        else if (rc === '/' && !inCharClass) {
          i += 1;
          while (i < n && /[A-Za-z]/.test(code[i])) i += 1;
          break;
        }
        i += 1;
      }
      out.push(code.slice(start, i));
      setPrevToken('/re/');
      continue;
    }
    if (/^[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[0-9a-fA-FxXoObBeE._n]/.test(code[i])) i += 1;
      out.push(code.slice(start, i));
      setPrevToken('0');
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(code[i])) i += 1;
      const ident = code.slice(start, i);
      const rest = code.slice(i);

      applyAsiLineBreakIfEnded(ident);

      if (prevToken !== '.' && prevToken !== '?.') {
        if (ident === 'class') {
          pendingClassBrace = true;
        } else if (ident === 'var' || ident === 'let' || ident === 'const') {
          declStack.push({
            kind: ident,
            braceDepth,
            parenDepth,
            bracketDepth,
            inInit: false,
            sawBindingIdent: false,
          });
          out.push(ident);
          setPrevToken(ident);
          continue;
        } else if (
          (ident === 'in' || ident === 'of') &&
          declStack.length > 0 &&
          declStack[declStack.length - 1].braceDepth === braceDepth &&
          declStack[declStack.length - 1].parenDepth === parenDepth
        ) {
          declStack[declStack.length - 1].inInit = true;
          out.push(ident);
          setPrevToken(ident);
          continue;
        }
      }

      const activeDecl = declStack[declStack.length - 1];
      if (
        activeDecl &&
        !activeDecl.inInit &&
        braceDepth === activeDecl.braceDepth &&
        parenDepth === activeDecl.parenDepth &&
        bracketDepth === activeDecl.bracketDepth
      ) {
        activeDecl.sawBindingIdent = true;
      }

      const bindingState = isInsideActiveBindingScope();
      const topPatternNow = patternStack[patternStack.length - 1];
      const isObjectPropertyKey =
        braceKindStack[braceKindStack.length - 1] === 'object' &&
        (!topPatternNow || (!topPatternNow.inDefaultInit && !topPatternNow.afterColon)) &&
        /^\s*:/.test(rest);
      const topClassNow = classStack[classStack.length - 1];
      const isClassFieldMemberName = Boolean(
        topClassNow &&
          !topClassNow.inFieldInit &&
          braceDepth === topClassNow.braceDepth &&
          parenDepth === topClassNow.parenDepth &&
          bracketDepth === topClassNow.bracketDepth
      );
      const isSingleArrowParam = prevToken !== '.' && prevToken !== '?.' && /^\s*=>/.test(rest);

      if (ident === 'location' && prevToken !== '.' && prevToken !== '?.') {
        if (prevToken === 'function' || prevToken === 'class') {
          shadowedLocationBraceDepths.push(braceDepth);
          out.push(ident);
          setPrevToken(ident);
          continue;
        }
        if (bindingState.inDeclaratorTarget && !isObjectPropertyKey) {
          const targetScope =
            activeDecl?.kind === 'var'
              ? funcBraceDepthStack[funcBraceDepthStack.length - 1] ?? 0
              : activeDecl?.braceDepth ?? braceDepth;
          shadowedLocationBraceDepths.push(targetScope);
          out.push(ident);
          setPrevToken(ident);
          continue;
        }
        if ((bindingState.inParamTarget && !isObjectPropertyKey) || isSingleArrowParam) {
          pendingBodyShadowLocation = true;
          out.push(ident);
          setPrevToken(ident);
          continue;
        }
      }

      if (
        (ident === 'window' ||
          ident === 'self' ||
          ident === 'globalThis' ||
          ident === 'document' ||
          ident === 'top' ||
          ident === 'parent') &&
        prevToken !== '.' &&
        prevToken !== '?.' &&
        !bindingState.inDeclaratorTarget &&
        !bindingState.inParamTarget &&
        !bindingState.inDestructuringTarget &&
        !isObjectPropertyKey &&
        !isClassFieldMemberName
      ) {
        const wm = rest.match(
          /^((?:\s*(?:\.|\?\.)\s*(?:window|self|globalThis|document|top|parent))*\s*(?:\.|\?\.)\s*location)\b(?![A-Za-z0-9_$])/
        );
        if (wm) {
          out.push('window.__hdLocationProxy');
          i += wm[1].length;
          setPrevToken('ident');
          continue;
        }
      }

      const inNonAssignmentPattern =
        bindingState.inDeclaratorTarget ||
        bindingState.inParamTarget ||
        bindingState.inDestructuringTarget ||
        isObjectPropertyKey ||
        isClassFieldMemberName;

      if (
        ident === 'location' &&
        prevToken !== '.' &&
        prevToken !== '?.' &&
        prevToken !== 'function' &&
        prevToken !== 'var' &&
        prevToken !== 'let' &&
        prevToken !== 'const' &&
        prevToken !== 'class'
      ) {
        if (
          /^\s*(?:\.\s*|\?\.\s*)(?:href|search|hash|pathname|origin|host|hostname|protocol|port|assign|replace|reload|toString)\b/.test(
            rest
          )
        ) {
          out.push(
            '(typeof __hdLocationProxy!=="undefined"&&location===window.location?window.__hdLocationProxy:location)'
          );
          setPrevToken(')');
          continue;
        }
        if (
          !inNonAssignmentPattern &&
          !isLocationLocallyShadowed() &&
          /^\s*=(?![=>])/.test(rest)
        ) {
          out.push('window.__hdLocationProxy');
          setPrevToken('ident');
          continue;
        }
      }

      out.push(ident);
      setPrevToken(ident);
      continue;
    }
    if (ch === '=' && code[i + 1] === '>') {
      if (pendingBodyShadowLocation && !/^\s*\{/.test(code.slice(i + 2))) {
        conciseArrowShadowFloors.push({
          braceDepth,
          parenDepth,
          bracketDepth,
          sawBodyToken: false,
        });
        pendingBodyShadowLocation = false;
      }
      out.push('=>');
      i += 2;
      setPrevToken('=>');
      continue;
    }
    if (
      (ch === '?' && code[i + 1] === '.') ||
      (ch === '+' && code[i + 1] === '+') ||
      (ch === '-' && code[i + 1] === '-') ||
      (ch === '=' && code[i + 1] === '=') ||
      (ch === '!' && code[i + 1] === '=')
    ) {
      const len = (ch === '=' || ch === '!') && code[i + 2] === '=' ? 3 : 2;
      const tok = code.slice(i, i + len);
      out.push(tok);
      i += len;
      setPrevToken(tok);
      continue;
    }
    if (ch === ':') {
      const topPattern = patternStack[patternStack.length - 1];
      if (
        topPattern &&
        topPattern.kind === 'object' &&
        !topPattern.inDefaultInit &&
        !topPattern.afterColon &&
        braceDepth === topPattern.braceDepth &&
        parenDepth === topPattern.parenDepth &&
        bracketDepth === topPattern.bracketDepth
      ) {
        topPattern.afterColon = true;
      }
      out.push(':');
      i += 1;
      setPrevToken(':');
      continue;
    }
    if (ch === '=') {
      const topPattern = patternStack[patternStack.length - 1];
      const topParam = paramStack[paramStack.length - 1];
      const topDecl = declStack[declStack.length - 1];
      const topClass = classStack[classStack.length - 1];
      if (
        topPattern &&
        !topPattern.inDefaultInit &&
        braceDepth === topPattern.braceDepth &&
        parenDepth === topPattern.parenDepth &&
        bracketDepth === topPattern.bracketDepth
      ) {
        topPattern.inDefaultInit = true;
      } else if (
        topParam &&
        !topParam.inDefaultInit &&
        braceDepth === topParam.braceDepth &&
        parenDepth === topParam.parenDepth &&
        bracketDepth === topParam.bracketDepth
      ) {
        topParam.inDefaultInit = true;
      } else if (
        topDecl &&
        !topDecl.inInit &&
        braceDepth === topDecl.braceDepth &&
        parenDepth === topDecl.parenDepth &&
        bracketDepth === topDecl.bracketDepth
      ) {
        topDecl.inInit = true;
      } else if (
        topClass &&
        !topClass.inFieldInit &&
        braceDepth === topClass.braceDepth &&
        parenDepth === topClass.parenDepth &&
        bracketDepth === topClass.bracketDepth
      ) {
        topClass.inFieldInit = true;
      }
      out.push('=');
      i += 1;
      setPrevToken('=');
      continue;
    }
    if (ch === ',') {
      popExpiredConciseArrows(',');
      const topPattern = patternStack[patternStack.length - 1];
      const topParam = paramStack[paramStack.length - 1];
      const topDecl = declStack[declStack.length - 1];
      if (
        topPattern &&
        braceDepth === topPattern.braceDepth &&
        parenDepth === topPattern.parenDepth &&
        bracketDepth === topPattern.bracketDepth
      ) {
        topPattern.inDefaultInit = false;
        topPattern.afterColon = false;
      } else if (
        topParam &&
        braceDepth === topParam.braceDepth &&
        parenDepth === topParam.parenDepth &&
        bracketDepth === topParam.bracketDepth
      ) {
        topParam.inDefaultInit = false;
      } else if (
        topDecl &&
        braceDepth === topDecl.braceDepth &&
        parenDepth === topDecl.parenDepth &&
        bracketDepth === topDecl.bracketDepth
      ) {
        topDecl.inInit = false;
        topDecl.sawBindingIdent = false;
      }
      out.push(',');
      i += 1;
      setPrevToken(',');
      continue;
    }
    if (ch === ';') {
      popExpiredConciseArrows(';');
      const topClass = classStack[classStack.length - 1];
      if (
        topClass &&
        braceDepth === topClass.braceDepth &&
        parenDepth === topClass.parenDepth &&
        bracketDepth === topClass.bracketDepth
      ) {
        topClass.inFieldInit = false;
      }
      while (
        declStack.length > 0 &&
        declStack[declStack.length - 1].braceDepth === braceDepth &&
        declStack[declStack.length - 1].parenDepth === parenDepth &&
        declStack[declStack.length - 1].bracketDepth === bracketDepth
      ) {
        declStack.pop();
      }
      out.push(';');
      i += 1;
      setPrevToken(';');
      continue;
    }
    out.push(ch);
    setPrevToken(ch);
    i += 1;
  }

  const rewritten = out.join('');
  if (rewritten === code) return code;
  if (!isModule) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      new Function(rewritten);
    } catch {
      return code;
    }
  }
  return rewritten;
}

const INLINE_EVENT_ATTR_SCAN_RE =
  /(\s*)([^\s=/>"']+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;

function rewriteInlineEventHandlersInMarkupChunk(markup: string): string {
  if (!/on[a-z]+\s*=/i.test(markup) || (!/\blocation\b/.test(markup) && !/&#/i.test(markup))) {
    return markup;
  }
  return markup.replace(
    /<([A-Za-z][A-Za-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g,
    (fullTag, tagName: string, attrs: string) => {
      if (!/on[a-z]+\s*=/i.test(attrs) || (!/\blocation\b/.test(attrs) && !/&#/i.test(attrs))) {
        return fullTag;
      }
      INLINE_EVENT_ATTR_SCAN_RE.lastIndex = 0;
      let changed = false;
      let cursor = 0;
      const parts: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = INLINE_EVENT_ATTR_SCAN_RE.exec(attrs)) !== null) {
        if (m[0].length === 0) {
          INLINE_EVENT_ATTR_SCAN_RE.lastIndex += 1;
          continue;
        }
        const attrName = m[2] || '';
        const eqPart = m[3];
        if (eqPart && /^on[a-z]+$/i.test(attrName)) {
          const dqVal = m[4];
          const sqVal = m[5];
          const unqVal = m[6];
          let rawVal = dqVal ?? sqVal ?? unqVal ?? '';
          let trailingSlash = '';
          if (
            unqVal !== undefined &&
            rawVal.endsWith('/') &&
            m.index + m[0].length === attrs.length
          ) {
            rawVal = rawVal.slice(0, -1);
            trailingSlash = '/';
          }
          const decoded = decodeHtmlAttrEntitiesForScript(rawVal);
          if (/\blocation\b/.test(decoded)) {
            const rewritten = rewriteInlineScriptForSandboxLocation(decoded, false);
            if (rewritten !== decoded) {
              changed = true;
              if (m.index > cursor) parts.push(attrs.slice(cursor, m.index));
              const outQuote: '"' | "'" = sqVal !== undefined && dqVal === undefined ? "'" : '"';
              parts.push(
                `${m[1] || ''}${attrName}${eqPart}${outQuote}${encodeHtmlAttrEntitiesForScript(rewritten, outQuote)}${outQuote}${trailingSlash}`
              );
              cursor = m.index + m[0].length;
            }
          }
        }
      }
      if (!changed) return fullTag;
      if (cursor < attrs.length) parts.push(attrs.slice(cursor));
      return `<${tagName}${parts.join('')}>`;
    }
  );
}

export function rewriteHtmlScriptsForSandboxLocation(html: string): string {
  if (!/\blocation\b/.test(html) && !/&#/i.test(html)) return html;
  return splitInjectRawBlocks(html)
    .map((seg) => {
      if (!seg.isRaw) {
        return rewriteInlineEventHandlersInMarkupChunk(seg.text);
      }
      if (!/^<script\b/i.test(seg.text)) return seg.text;
      const openEnd = seg.text.indexOf('>');
      if (openEnd < 0) return seg.text;
      const openTag = seg.text.slice(0, openEnd + 1);
      if (
        /\bsrc\s*=/i.test(openTag) ||
        /\bdata-od-sandbox-shim\b/i.test(openTag) ||
        /\bdata-hidesign-/i.test(openTag) ||
        /\bid\s*=\s*["']hidesign-/i.test(openTag)
      ) {
        return seg.text;
      }
      const typeMatch = openTag.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? '').trim().toLowerCase();
      if (
        scriptType &&
        scriptType !== 'module' &&
        scriptType !== 'text/javascript' &&
        scriptType !== 'application/javascript'
      ) {
        return seg.text;
      }
      const closeMatch = seg.text.match(/<\/script\s*>$/i);
      if (!closeMatch) return seg.text;
      const closeTag = closeMatch[0];
      const body = seg.text.slice(openEnd + 1, seg.text.length - closeTag.length);
      const nextBody = rewriteInlineScriptForSandboxLocation(body, scriptType === 'module');
      return nextBody === body ? seg.text : `${openTag}${nextBody}${closeTag}`;
    })
    .join('');
}

function sanitizePrototypeMarkupOutsideRaw(html: string): string {
  return splitInjectRawBlocks(html)
    .map((seg) => {
      if (seg.isRaw) return seg.text;
      return seg.text
        .replace(/<base\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi, '')
        .replace(/<meta\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi, (full, attrs: string) =>
          isMetaRefreshAttrs(attrs) ? '' : full
        )
        .replace(/<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi, (full, attrs: string) => {
          if (!/\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)/i.test(attrs)) return full;
          if (
            !/\bhref\s*=\s*["']?https?:\/\/(?:fonts\.googleapis\.com|fonts\.bunny\.net|use\.typekit\.net|fonts\.font\.im)\b/i.test(
              attrs
            )
          ) {
            return full;
          }
          const trimmed = attrs.replace(/\s*\/\s*$/, '');
          const corsAttr = /\bcrossorigin\b/i.test(trimmed) ? '' : ' crossorigin="anonymous"';
          const selfClosing = /\/\s*$/.test(attrs) ? ' /' : '';
          if (/\b(?:media|onload)\s*=/i.test(trimmed)) {
            if (corsAttr) {
              const mediaMatch = /\bmedia\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(trimmed);
              const mediaVal = (mediaMatch?.[1] ?? mediaMatch?.[2] ?? mediaMatch?.[3] ?? '')
                .trim()
                .toLowerCase();
              if (!mediaVal || mediaVal === 'all' || /\bonload\s*=/i.test(trimmed)) {
                return `<link${trimmed}${corsAttr}${selfClosing}>`;
              }
            }
            return full;
          }
          return `<link${trimmed}${corsAttr} media="print" onload="this.media='all'"${selfClosing}>`;
        });
    })
    .join('');
}

function mutePreInlinedFontLinksOutsideRaw(
  html: string,
  inlinedHrefs?: ReadonlySet<string>
): string {
  if (!inlinedHrefs || inlinedHrefs.size === 0) return html;
  return splitInjectRawBlocks(html)
    .map((seg) => {
      if (seg.isRaw) return seg.text;
      return seg.text.replace(/<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi, (full, attrs: string) => {
        if (!/\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)/i.test(attrs)) return full;
        const hm = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
        const decodedHref = (hm?.[1] || hm?.[2] || '').replace(/&amp;/gi, '&').trim();
        if (!decodedHref || !inlinedHrefs.has(decodedHref)) return full;
        const trimmed = attrs.replace(/\s*\/\s*$/, '');
        const selfClosing = /\/\s*$/.test(attrs) ? ' /' : '';
        const corsAttr = /\bcrossorigin\b/i.test(trimmed) ? '' : ' crossorigin="anonymous"';
        const cleaned = trimmed
          .replace(/\s+onload\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
          .replace(/\s+onerror\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
          .replace(/\s+media\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
        return `<link${cleaned}${corsAttr} data-hd-font-inlined="1" media="print"${selfClosing}>`;
      });
    })
    .join('');
}

function escapeInjectCssStyleClose(css: string): string {
  return css.replace(/<\/(style)/gi, '<\\/$1');
}

function hasNativeViewStateSupportInMarkup(
  html: string,
  stateMode: 'populated' | 'empty' | 'loading' | 'error'
): boolean {
  if (stateMode === 'populated') return true;
  if (/__HIDESIGN_SET_STATE__/.test(html)) return true;
  const re = new RegExp(
    `\\bdata-hidesign-state-view\\s*=\\s*(?:"${stateMode}"|'${stateMode}'|${stateMode}\\b)`,
    'i'
  );
  for (const seg of splitInjectRawBlocks(html)) {
    if (!seg.isRaw && re.test(seg.text)) return true;
  }
  return false;
}

function applyInitialHtmlTagAttributes(
  htmlTagAttrs: string,
  stateMode: 'populated' | 'empty' | 'loading' | 'error',
  stateIsNative: boolean,
  themePolarity?: 'auto' | 'light' | 'dark',
  effectiveTheme?: 'light' | 'dark',
  designSystemOverride?: boolean
): string {
  let attrs = htmlTagAttrs
    .replace(/\sdata-hidesign-state\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\sdata-hidesign-state-native\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\sdata-hidesign-ds-override\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');

  attrs += ` data-hidesign-state="${stateMode}" data-hidesign-state-native="${stateIsNative ? 'true' : 'false'}"`;
  if (designSystemOverride) {
    attrs += ' data-hidesign-ds-override="true"';
  }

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

  const stripDarkClass = (raw: string): string =>
    raw.replace(/\bclass\s*=\s*(["'])([^"']*)\1/i, (_m, q: string, cls: string) => {
      const cleaned = cls
        .split(/\s+/)
        .filter((c) => c && c !== 'dark')
        .join(' ');
      return `class=${q}${cleaned}${q}`;
    });

  const forcedPolarity =
    themePolarity === 'dark' || themePolarity === 'light'
      ? themePolarity
      : designSystemOverride && (effectiveTheme === 'dark' || effectiveTheme === 'light')
        ? effectiveTheme
        : undefined;

  if (forcedPolarity === 'dark' || forcedPolarity === 'light') {
    attrs = attrs
      .replace(/\sdata-theme\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\sdata-mode\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
    attrs += ` data-theme="${forcedPolarity}" data-mode="${forcedPolarity}"`;
    if (forcedPolarity === 'dark') {
      attrs = ensureDarkClass(attrs);
    } else {
      attrs = stripDarkClass(attrs);
    }
  } else if (effectiveTheme === 'dark') {
    // Native-dark design system in 'auto' polarity: keep Tailwind .dark class synced on first paint
    attrs = ensureDarkClass(attrs);
  }
  return attrs;
}

/**
 * Injects OpenDesign's Manual Edit Bridge + HiDesign's 0ms Tweaks, Orthogonal View State & Theme
 * Polarity Runtime, Cross-Page Nav/Store Bridge, Opaque-Origin Storage/Cookie/History Shims,
 * DOM Comment Anchoring telemetry, and Region Inspection into any HTML prototype string.
 */
export function injectPreviewBridgesWithHooks(
  rawHtml: string,
  options: InjectPreviewRuntimeOptions = {},
  manualEditHooks?: ManualEditInjectorHooks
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
    allowExternalAssets = false,
    designSystemOverride = false,
    disableSyncFontInlining = false,
    renderProfile = 'live',
    resourceLock,
    resourceInlineMap,
  } = options;

  // Backward compatibility: legacy `stateMode: 'dark'` maps to view state 'populated' + themePolarity 'dark'
  const normalizedState: 'populated' | 'empty' | 'loading' | 'error' =
    stateMode === 'empty' || stateMode === 'loading' || stateMode === 'error'
      ? stateMode
      : 'populated';
  const resolvedThemePolarity =
    themePolarity ?? (stateMode === 'dark' ? 'dark' : undefined);

  // Strip <base> / <meta http-equiv="refresh">, hoist misplaced CSS @import rules, compile res:// zero-race placeholders/inline vectors, and make external font CDNs non-blocking ONLY outside raw <script>/<style>/<textarea>/comments
  const cleanedHtml = compilePrototypeResourceMarkup(
    hoistCssImportsInHtmlStyles(
      rewriteHtmlScriptsForSandboxLocation(sanitizePrototypeMarkupOutsideRaw(rawHtml))
    ),
    {
      renderProfile,
      effectiveTheme,
      resourceInlineMap,
      resourceLock,
    }
  );
  let html = alreadyStamped ? cleanedHtml : stampSourceIds(cleanedHtml);
  const initialStateIsNative = hasNativeViewStateSupportInMarkup(html, normalizedState);

  const htmlOpenMatch = findFirstTagOutsideRaw(html, /<html\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i);
  const rawHtmlAttrs = htmlOpenMatch ? htmlOpenMatch.match[1] || '' : '';
  const origThemeMatch = rawHtmlAttrs.match(/\bdata-theme\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const origThemeAttr = (origThemeMatch?.[1] ?? origThemeMatch?.[2] ?? '').trim();
  const origModeMatch = rawHtmlAttrs.match(/\bdata-mode\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const origModeAttr = (origModeMatch?.[1] ?? origModeMatch?.[2] ?? '').trim();
  const origClassMatch = rawHtmlAttrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const origHasDarkClass = /\bdark\b/.test((origClassMatch?.[1] ?? origClassMatch?.[2] ?? '').trim());

  // Prepend strict sandbox CSP + auto-resolved Google Fonts + base Design System tokens + semantic aliases + pre-author runtime bootstrap BEFORE any prototype <style> or <script>
  const cspMetaTag = buildPrototypeSandboxCspMetaTag({ allowExternalAssets });
  const autoFontResolution = resolveAutoGoogleFontResolution(html, [
    explicitTweaksCss,
    designTokensCss,
  ]);
  const extraStoreSample =
    initialStore && Object.keys(initialStore).length > 0 ? JSON.stringify(initialStore) : '';
  const syncWebFonts = disableSyncFontInlining
    ? null
    : resolveSynchronousWebFontHeadBlock({
        html,
        extraCssList: [explicitTweaksCss, designTokensCss],
        extraSampleText: extraStoreSample,
        autoResolution: autoFontResolution,
      });
  if (syncWebFonts && syncWebFonts.inlinedHrefs.size > 0) {
    html = stripPreInlinedCssImportsInHtmlStyles(
      mutePreInlinedFontLinksOutsideRaw(html, syncWebFonts.inlinedHrefs),
      syncWebFonts.inlinedHrefs
    );
  }
  const autoWebFontLink = resolveAutoGoogleFontLinkTag(
    html,
    [explicitTweaksCss, designTokensCss],
    {
      preInlined: Boolean(
        autoFontResolution.href && syncWebFonts?.inlinedHrefs.has(autoFontResolution.href)
      ),
      preResolved: autoFontResolution,
    }
  );
  const shouldAwaitInitialFonts = hasInitialWebFontsToAwait(
    html,
    [explicitTweaksCss, designTokensCss],
    autoWebFontLink
  );
  const safeTokensCss = stripPreInlinedCssImportsInStyleText(
    hoistCssImportsInStyleText(escapeInjectCssStyleClose(designTokensCss)),
    syncWebFonts?.inlinedHrefs
  );
  const tokenTag = `<style data-od-sandbox-shim id="hidesign-design-tokens">\n${safeTokensCss}\n</style>`;
  const preAuthorBootstrap = buildHiDesignPreAuthorBootstrapScript(
    filePath,
    parentOrigin,
    initialQuery,
    initialHash,
    initialStore,
    shouldAwaitInitialFonts,
    autoFontResolution.aliases
  );
  const assetsRuntimeScriptTag = `<script data-od-sandbox-shim id="hidesign-assets-bridge">\n${buildHiDesignAssetsRuntimeJs({
    renderProfile,
    parentOrigin,
    resourceLock,
    resourceInlineMap,
  })}\n</script>`;
  const preAuthorScripts = manualEditHooks
    ? `${assetsRuntimeScriptTag}\n${preAuthorBootstrap}\n${manualEditHooks.buildManualEditKeyboardGuard()}`
    : `${assetsRuntimeScriptTag}\n${preAuthorBootstrap}`;
  const fallbackForcedPolarity =
    resolvedThemePolarity === 'dark' || resolvedThemePolarity === 'light'
      ? resolvedThemePolarity
      : designSystemOverride && (effectiveTheme === 'dark' || effectiveTheme === 'light')
        ? effectiveTheme
        : undefined;
  const htmlLessAttrSyncScript =
    !htmlOpenMatch &&
    (designSystemOverride ||
      fallbackForcedPolarity === 'dark' ||
      fallbackForcedPolarity === 'light' ||
      effectiveTheme === 'dark')
      ? `<script data-od-sandbox-shim>(function(){var d=document.documentElement;if(!d)return;d.setAttribute('data-hidesign-state',${JSON.stringify(normalizedState)});d.setAttribute('data-hidesign-state-native',${JSON.stringify(initialStateIsNative ? 'true' : 'false')});${
          designSystemOverride ? "d.setAttribute('data-hidesign-ds-override','true');" : ''
        }${
          fallbackForcedPolarity
            ? `d.setAttribute('data-theme',${JSON.stringify(fallbackForcedPolarity)});d.setAttribute('data-mode',${JSON.stringify(fallbackForcedPolarity)});${
                fallbackForcedPolarity === 'dark'
                  ? "d.classList&&d.classList.add('dark');"
                  : "d.classList&&d.classList.remove('dark');"
              }`
            : effectiveTheme === 'dark'
              ? "d.classList&&d.classList.add('dark');"
              : ''
        }})();</script>`
      : '';
  const baseHeadInject = [
    cspMetaTag,
    htmlLessAttrSyncScript,
    autoWebFontLink,
    syncWebFonts?.styleTagsHtml || '',
    tokenTag,
    HIDESIGN_TOKEN_ALIASES_STYLE,
    preAuthorScripts,
  ]
    .filter(Boolean)
    .join('\n');

  const safeCompatCss = escapeInjectCssStyleClose(buildPrototypeDesignSystemCompatCss(html));
  const compatTag = safeCompatCss.trim()
    ? `<style data-od-sandbox-shim id="hidesign-ds-compat">\n${safeCompatCss}\n</style>\n`
    : '';
  const safeTweaksCss = escapeInjectCssStyleClose(explicitTweaksCss);
  const tweaksTag = safeTweaksCss.trim()
    ? `<style data-od-sandbox-shim id="hidesign-user-tweaks">\n${safeTweaksCss}\n</style>\n`
    : '';
  const tailHeadInject = manualEditHooks
    ? `${compatTag}${tweaksTag}${HIDESIGN_RUNTIME_BRIDGE_STYLE}\n${manualEditHooks.buildManualEditBridgeStyle()}`
    : `${compatTag}${tweaksTag}${HIDESIGN_RUNTIME_BRIDGE_STYLE}`;
  const runtimeBridgeScript = buildHiDesignRuntimeBridgeScript(
    filePath,
    parentOrigin,
    initialQuery,
    initialHash,
    initialStore,
    collabPointerTracking,
    locale === 'en' ? 'en' : 'zh',
    origThemeAttr,
    origModeAttr,
    origHasDarkClass
  );
  const bodyInject = manualEditHooks
    ? `${manualEditHooks.buildManualEditBridge(editModeEnabled, parentOrigin)}\n${runtimeBridgeScript}`
    : runtimeBridgeScript;

  if (htmlOpenMatch) {
    const updatedTag = `<html${applyInitialHtmlTagAttributes(rawHtmlAttrs, normalizedState, initialStateIsNative, resolvedThemePolarity, effectiveTheme, designSystemOverride)}>`;
    html = `${html.slice(0, htmlOpenMatch.start)}${updatedTag}${html.slice(htmlOpenMatch.end)}`;
  }

  let hadRealHead = false;
  const headOpenMatch = findFirstTagOutsideRaw(html, /<head\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
  if (headOpenMatch) {
    hadRealHead = true;
    html = `${html.slice(0, headOpenMatch.end)}\n${baseHeadInject}${html.slice(headOpenMatch.end)}`;
  } else {
    const htmlMatchAfter = findFirstTagOutsideRaw(html, /<html\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
    if (htmlMatchAfter) {
      html = `${html.slice(0, htmlMatchAfter.end)}\n<head>\n${baseHeadInject}\n</head>${html.slice(htmlMatchAfter.end)}`;
    } else {
      const doctypeMatch = findFirstTagOutsideRaw(html, /<!doctype\b[^>]*>/i);
      if (
        doctypeMatch &&
        /^\s*$/.test(html.slice(0, doctypeMatch.start).replace(/<!--[\s\S]*?-->/g, ''))
      ) {
        html = `${html.slice(0, doctypeMatch.end)}\n<head>\n${baseHeadInject}\n</head>${html.slice(doctypeMatch.end)}`;
      } else {
        html = `${baseHeadInject}\n${html}`;
      }
    }
  }

  const headCloseMatch = findFirstTagOutsideRaw(html, /<\/head\s*>/i);
  let lastPostHeadAuthorStyleEnd = -1;
  for (const seg of splitInjectRawBlocks(html)) {
    if (!seg.isRaw || !/^<style\b/i.test(seg.text)) continue;
    if (/\bdata-od-sandbox-shim\b/i.test(seg.text)) continue;
    if (hadRealHead && headCloseMatch && seg.start < headCloseMatch.start) continue;
    lastPostHeadAuthorStyleEnd = seg.end;
  }

  if (lastPostHeadAuthorStyleEnd >= 0) {
    html = `${html.slice(0, lastPostHeadAuthorStyleEnd)}\n${tailHeadInject}${html.slice(lastPostHeadAuthorStyleEnd)}`;
  } else if (headCloseMatch) {
    html = `${html.slice(0, headCloseMatch.start)}${tailHeadInject}\n${html.slice(headCloseMatch.start)}`;
  } else {
    html = `${html}\n${tailHeadInject}`;
  }

  const bodyCloseMatch = findLastTagOutsideRaw(html, /<\/body\s*>/i);
  if (bodyCloseMatch) {
    html = `${html.slice(0, bodyCloseMatch.start)}${bodyInject}\n${html.slice(bodyCloseMatch.start)}`;
  } else {
    html = `${html}\n${bodyInject}`;
  }

  return html;
}

export function injectHiDesignPreviewBridges(
  rawHtml: string,
  options: InjectPreviewRuntimeOptions = {}
): string {
  return injectPreviewBridgesWithHooks(rawHtml, options, getManualEditInjectorHooks());
}

/**
 * Lightweight read-only preview runtime injector for `/share/[slug]` and standalone HTML exports.
 * Provides 100% of Design System tokens, CSP, view states, theme polarity, cross-page navigation,
 * and comment pin anchoring WITHOUT bundling the 340 KB Direct Edit `bridge.ts` kernel.
 */
export function injectReadOnlyPreviewBridges(
  rawHtml: string,
  options: InjectPreviewRuntimeOptions = {}
): string {
  return injectPreviewBridgesWithHooks(rawHtml, { ...options, editModeEnabled: false });
}

function parsePureHexOrRgb(css: string): { r: number; g: number; b: number; a: number } | null {
  const trimmed = (css || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: 1,
      };
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }
  const m = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i
  );
  if (!m) return null;
  const r = Math.max(0, Math.min(255, Number(m[1])));
  const g = Math.max(0, Math.min(255, Number(m[2])));
  const b = Math.max(0, Math.min(255, Number(m[3])));
  let a = 1;
  if (m[4]) {
    a = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
    a = Math.max(0, Math.min(1, Number.isFinite(a) ? a : 1));
  }
  return { r, g, b, a };
}

/**
 * Pure WCAG 2.1 contrast ratio calculator for hex (`#rgb` / `#rrggbb`) or `rgb()`/`rgba()` pairs.
 */
export function evaluateWcagContrastRatio(fgCss: string, bgCss: string): number | null {
  const fgRaw = parsePureHexOrRgb(fgCss);
  const bg = parsePureHexOrRgb(bgCss);
  if (!fgRaw || !bg) return null;
  const outA = fgRaw.a + bg.a * (1 - fgRaw.a);
  const fg =
    outA > 0
      ? {
          r: (fgRaw.r * fgRaw.a + bg.r * bg.a * (1 - fgRaw.a)) / outA,
          g: (fgRaw.g * fgRaw.a + bg.g * bg.a * (1 - fgRaw.a)) / outA,
          b: (fgRaw.b * fgRaw.a + bg.b * bg.a * (1 - fgRaw.a)) / outA,
        }
      : { r: 255, g: 255, b: 255 };
  const chan = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const l1 = 0.2126 * chan(fg.r) + 0.7152 * chan(fg.g) + 0.0722 * chan(fg.b);
  const l2 = 0.2126 * chan(bg.r) + 0.7152 * chan(bg.g) + 0.0722 * chan(bg.b);
  return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
}

export function hasActionableFirstFrameTelemetry(
  telemetry: PrototypeFirstFrameTelemetry | null | undefined
): boolean {
  if (!telemetry) return false;
  if (telemetry.runtimeErrors.length > 0) return true;
  if (telemetry.contrastFailures.length > 0) return true;
  if (telemetry.unlabeledButtons.length > 0) return true;
  if (telemetry.mobileOverflow && telemetry.mobileOverflow.overflowPx > 4) return true;
  if (telemetry.blockedOrBrokenAssets && telemetry.blockedOrBrokenAssets.length > 0) return true;
  return false;
}

export function countFirstFrameTelemetryIssues(
  telemetry: PrototypeFirstFrameTelemetry | null | undefined
): number {
  if (!telemetry) return 0;
  return (
    telemetry.runtimeErrors.length +
    telemetry.contrastFailures.length +
    telemetry.unlabeledButtons.length +
    (telemetry.mobileOverflow && telemetry.mobileOverflow.overflowPx > 4 ? 1 : 0) +
    (telemetry.blockedOrBrokenAssets ? telemetry.blockedOrBrokenAssets.length : 0)
  );
}

export function formatSelfHealPromptFromTelemetry(
  filePath: string,
  telemetry: PrototypeFirstFrameTelemetry,
  locale: 'zh' | 'en' = 'zh',
  options?: { allowExternalAssets?: boolean }
): { displayContent: string; prompt: string } {
  const total = countFirstFrameTelemetryIssues(telemetry);
  const sections: string[] = [];

  if (telemetry.runtimeErrors.length > 0) {
    sections.push(
      locale === 'en'
        ? `1. Runtime Script Errors:\n${telemetry.runtimeErrors.map((e) => `   - ${e}`).join('\n')}`
        : `1. 运行时脚本异常：\n${telemetry.runtimeErrors.map((e) => `   - ${e}`).join('\n')}`
    );
  }
  if (telemetry.contrastFailures.length > 0) {
    sections.push(
      locale === 'en'
        ? `2. WCAG AA Contrast Failures (Light/Dark theme):\n${telemetry.contrastFailures
            .map(
              (c) =>
                `   - [${c.theme}] ${c.selector} ("${c.text}"): fg ${c.fg} on bg ${c.bg} = ${c.ratio}:1 (requires >= ${c.required}:1)`
            )
            .join('\n')}`
        : `2. 明暗双主题 WCAG AA 对比度失格：\n${telemetry.contrastFailures
            .map(
              (c) =>
                `   - [${c.theme === 'dark' ? '暗色' : '亮色'}] ${c.selector}（「${c.text}」）：前景色 ${c.fg} / 背景色 ${c.bg} 对比度仅 ${c.ratio}:1（需 >= ${c.required}:1）`
            )
            .join('\n')}`
    );
  }
  if (telemetry.unlabeledButtons.length > 0) {
    sections.push(
      locale === 'en'
        ? `3. Unlabeled Icon-Only Controls (add descriptive aria-label):\n${telemetry.unlabeledButtons
            .map((b) => `   - ${b.selector}: ${b.htmlSnippet}`)
            .join('\n')}`
        : `3. 无标签纯图标交互按钮（需补充清晰的 aria-label）：\n${telemetry.unlabeledButtons
            .map((b) => `   - ${b.selector}: ${b.htmlSnippet}`)
            .join('\n')}`
    );
  }
  if (telemetry.mobileOverflow && telemetry.mobileOverflow.overflowPx > 4) {
    const m = telemetry.mobileOverflow;
    sections.push(
      locale === 'en'
        ? `4. ${m.viewportWidth}px Mobile Horizontal Overflow (+${m.overflowPx}px, scrollWidth=${m.scrollWidth}px):${
            m.offendingSelectors.length > 0
              ? `\n   - Overflowing selectors: ${m.offendingSelectors.join(', ')}`
              : ''
          }`
        : `4. ${m.viewportWidth}px 移动端视口横向溢出（超出 +${m.overflowPx}px，scrollWidth=${m.scrollWidth}px）：${
            m.offendingSelectors.length > 0
              ? `\n   - 溢出节点：${m.offendingSelectors.join(', ')}`
              : ''
          }`
    );
  }
  if (telemetry.blockedOrBrokenAssets && telemetry.blockedOrBrokenAssets.length > 0) {
    const assetHeading = options?.allowExternalAssets
      ? locale === 'en'
        ? `5. Broken or Unreachable Assets (call \`search_resources\` for valid workspace \`res://...\` URIs, fix invalid URLs, or replace with working HTTPS CDN / inline SVG/Canvas):`
        : `5. 加载失败或无效的资源地址（空间资源请调用 \`search_resources\` 核对有效 \`res://...\` URI，或修正失效 URL / 替换为可用的 HTTPS CDN / 内联 SVG/Canvas）：`
      : locale === 'en'
        ? `5. Sandbox CSP Blocked or Broken Assets (call \`search_resources\` for valid workspace \`res://...\` URIs, use https://fonts.googleapis.com for web fonts, and use inline SVG/Canvas instead of external CDN URLs):`
        : `5. 沙箱拦截或加载失败的外部与空间资源（空间资产请调用 \`search_resources\` 核对有效 \`res://...\` URI，Web 字体请改用 https://fonts.googleapis.com，其余图标与配图请改用内联 SVG/Canvas）：`;
    sections.push(
      `${assetHeading}\n${telemetry.blockedOrBrokenAssets.map((a) => `   - ${a}`).join('\n')}`
    );
  }

  if (locale === 'en') {
    const hasMobileOverflow = Boolean(telemetry.mobileOverflow && telemetry.mobileOverflow.overflowPx > 4);
    return {
      displayContent: hasMobileOverflow
        ? `Auto-healing ${total} first-frame runtime / WCAG / 390px layout ${total === 1 ? 'issue' : 'issues'} in ${filePath}`
        : `Auto-healing ${total} first-frame runtime / WCAG ${total === 1 ? 'issue' : 'issues'} in ${filePath}`,
      prompt: [
        `First-frame sandbox telemetry detected ${total} issue(s) on \`${filePath}\`. Apply targeted fixes using \`patch_html\` (do NOT strip existing interactive features or design tokens):`,
        '',
        ...sections,
      ].join('\n\n'),
    };
  }
  return {
    displayContent: `首帧自检发现 ${total} 项体验/可访问性问题，正在自动修补 ${filePath}`,
    prompt: [
      `首帧沙箱遥测在 \`${filePath}\` 检测到以下 ${total} 项问题。请优先使用 \`patch_html\` 精准修复（保留全部既有交互逻辑与设计规范 Token）：`,
      '',
      ...sections,
    ].join('\n\n'),
  };
}

/**
 * Sanitizes an incremental / truncated `write_html` HTML fragment for script-suspended progressive
 * streaming preview:
 * - Strips all complete AND trailing unclosed `<script>` blocks so partial JS never executes or throws.
 * - Neutralizes inline `on*` event attributes outside `<style>`.
 * - Trims any trailing half-open HTML tag (`<div class="...`) at the stream tail.
 * - Cleanly closes any trailing unclosed `<style>` block after the last complete CSS rule `}` so
 *   progressive CSS rules take effect immediately without swallowing subsequent DOM markup.
 */
export function prepareStreamingPreviewHtml(partialHtml: string): string {
  if (!partialHtml) return '';
  // 1. Strip complete <script>...</script> and any trailing unclosed <script...
  let cleaned = partialHtml
    .replace(/<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[\s\S]*$/i, '');

  // 2. Strip <base> and meta refresh
  cleaned = cleaned
    .replace(/<base\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi, '')
    .replace(/<meta\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi, (full, attrs: string) =>
      isMetaRefreshAttrs(attrs) ? '' : full
    );

  // 3. Handle trailing unclosed <style> block: keep up to last complete `}` and close `</style>`
  const lower = cleaned.toLowerCase();
  const lastStyleOpen = lower.lastIndexOf('<style');
  const lastStyleClose = lower.lastIndexOf('</style');
  if (lastStyleOpen !== -1 && lastStyleOpen > lastStyleClose) {
    const openEnd = cleaned.indexOf('>', lastStyleOpen);
    if (openEnd === -1) {
      cleaned = cleaned.slice(0, lastStyleOpen);
    } else {
      const cssTail = cleaned.slice(openEnd + 1);
      const lastBrace = cssTail.lastIndexOf('}');
      const safeCss = lastBrace >= 0 ? cssTail.slice(0, lastBrace + 1) : '';
      cleaned = `${cleaned.slice(0, openEnd + 1)}${safeCss}</style>`;
    }
  }

  // 4. Trim trailing incomplete HTML tag `<...` at the very end of the buffer
  const lastLt = cleaned.lastIndexOf('<');
  const lastGt = cleaned.lastIndexOf('>');
  if (lastLt > lastGt) {
    cleaned = cleaned.slice(0, lastLt);
  }

  // 5. Strip inline event handler attributes (`onclick=...`, `onload=...`, etc.) outside raw `<style>`
  cleaned = splitInjectRawBlocks(cleaned)
    .map((seg) => {
      if (seg.isRaw) return seg.text;
      return seg.text.replace(
        /<([A-Za-z][A-Za-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g,
        (full, tag: string, attrs: string) => {
          if (!/\son[a-z]+\s*=/i.test(attrs)) return full;
          const stripped = attrs.replace(
            /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+)/gi,
            ''
          );
          return `<${tag}${stripped}>`;
        }
      );
    })
    .join('');

  return compilePrototypeResourceMarkup(cleaned, { renderProfile: 'live' });
}

/**
 * Builds the zero-flicker, script-suspended streaming preview iframe shell:
 * - Pre-renders the initial sanitized partial HTML/CSS immediately on first paint.
 * - Listens for `HIDESIGN_STREAM_HTML_UPDATE` messages from the parent workspace and morphs
 *   `<head>` styles + `<body>` DOM via `DOMParser` (which never executes `<script>`) at 60fps
 *   without tearing down the iframe or reloading fonts.
 */
export function buildStreamingPreviewShellHtml(
  initialPartialHtml: string,
  options: StreamingPreviewShellOptions = {}
): string {
  const {
    designTokensCss = '',
    explicitTweaksCss = '',
    themePolarity,
    effectiveTheme,
    parentOrigin = '*',
    allowExternalAssets = false,
    designSystemOverride = false,
    renderProfile = 'live',
    resourceLock,
  } = options;

  const cspMetaTag = buildPrototypeSandboxCspMetaTag({ allowExternalAssets });
  const safeTokensCss = hoistCssImportsInStyleText(escapeInjectCssStyleClose(designTokensCss));
  const safeTweaksCss = escapeInjectCssStyleClose(explicitTweaksCss);
  const sanitizedInitial = prepareStreamingPreviewHtml(initialPartialHtml);
  const streamFontResolution = resolveAutoGoogleFontResolution(sanitizedInitial, [
    explicitTweaksCss,
    designTokensCss,
  ]);
  const syncStreamWebFonts = resolveSynchronousWebFontHeadBlock({
    html: sanitizedInitial,
    extraCssList: [explicitTweaksCss, designTokensCss],
    autoResolution: streamFontResolution,
  });
  const autoStreamFontLink = resolveAutoGoogleFontLinkTag(
    sanitizedInitial,
    [explicitTweaksCss, designTokensCss],
    {
      preInlined: Boolean(
        streamFontResolution.href && syncStreamWebFonts?.inlinedHrefs.has(streamFontResolution.href)
      ),
      preResolved: streamFontResolution,
    }
  );

  // Extract initial author <style> blocks, allowed font <link> tags, and <body> content if present
  const authorStyles: string[] = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = styleRe.exec(sanitizedInitial)) !== null) {
    authorStyles.push(escapeInjectCssStyleClose(sm[1] || ''));
  }

  const initialFontLinkTags: string[] = [];
  const seenInitialFontHrefs = new Set<string>();
  const linkTagRe = /<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkTagRe.exec(sanitizedInitial)) !== null) {
    const attrs = lm[1] || '';
    if (!/\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    const href = (hrefMatch?.[1] || hrefMatch?.[2] || '').trim();
    if (
      !href ||
      seenInitialFontHrefs.has(href) ||
      !/^https:\/\/(?:fonts\.googleapis\.com|fonts\.bunny\.net|use\.typekit\.net|fonts\.font\.im)\b/i.test(
        href
      )
    ) {
      continue;
    }
    seenInitialFontHrefs.add(href);
    const decodedHref = href.replace(/&amp;/gi, '&');
    const escHref = href.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    if (syncStreamWebFonts?.inlinedHrefs.has(decodedHref)) {
      initialFontLinkTags.push(
        `<link rel="stylesheet" crossorigin="anonymous" href="${escHref}" data-hidesign-stream-font="${escHref}" data-hd-font-inlined="1" media="print">`
      );
    } else {
      initialFontLinkTags.push(
        `<link rel="stylesheet" crossorigin="anonymous" href="${escHref}" data-hidesign-stream-font="${escHref}" onload="window.__hdSyncFontAliases&&window.__hdSyncFontAliases(this)">`
      );
    }
  }

  const htmlOpen = findFirstTagOutsideRaw(
    sanitizedInitial,
    /<html\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i
  );
  const rawHtmlAttrs = htmlOpen ? htmlOpen.match[1] || '' : '';
  const htmlAttrs = applyInitialHtmlTagAttributes(
    rawHtmlAttrs,
    'populated',
    true,
    themePolarity,
    effectiveTheme,
    designSystemOverride
  );

  let initialBodyAttrs = '';
  let initialBodyInner = '';
  const bodyOpen = findFirstTagOutsideRaw(
    sanitizedInitial,
    /<body\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i
  );
  if (bodyOpen) {
    initialBodyAttrs = bodyOpen.match[1] || '';
    const afterBody = sanitizedInitial.slice(bodyOpen.end);
    const bodyClose = findLastTagOutsideRaw(afterBody, /<\/body\s*>/i);
    initialBodyInner = bodyClose ? afterBody.slice(0, bodyClose.start) : afterBody;
  } else if (/<head\b/i.test(sanitizedInitial) && !/<\/head\s*>/i.test(sanitizedInitial)) {
    // Stream is currently inside an unclosed <head> block before <body>; do not leak head tags into <body>
    initialBodyInner = '';
  } else {
    // Model may output raw markup or have closed </head> before opening <body>; strip head/meta/style wrappers
    initialBodyInner = sanitizedInitial
      .replace(/<!doctype\b[^>]*>/gi, '')
      .replace(/<head\b[\s\S]*?<\/head\s*>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
      .replace(/<title\b[^>]*>[\s\S]*?(?:<\/title\s*>|$)/gi, '')
      .replace(/<(?:meta|link)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi, '')
      .replace(/<\/?(?:html|head|body)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi, '');
  }

  const safeOriginJson = JSON.stringify(parentOrigin || '*');
  const streamAssetsBridgeJs = buildHiDesignAssetsRuntimeJs({
    renderProfile,
    parentOrigin,
    resourceLock,
  });
  const receiverScript = `<script data-od-sandbox-shim id="hidesign-stream-receiver">
(function () {
  var EXPECTED_ORIGIN = ${safeOriginJson};
  ${streamAssetsBridgeJs}
  ${buildRuntimeDynamicWebFontLoaderJs({ initialAliases: streamFontResolution.aliases })}
  function hoistStreamImports(css) {
    if (!css || css.indexOf('@import') === -1) return css;
    var imports = [];
    var out = '';
    var i = 0;
    var len = css.length;
    var braceDepth = 0;
    var parenDepth = 0;
    function skipQ(pos) {
      var q = css.charAt(pos);
      var k = pos + 1;
      while (k < len) {
        if (css.charAt(k) === '\\\\') { k += 2; continue; }
        if (css.charAt(k) === q) return k + 1;
        k++;
      }
      return len;
    }
    while (i < len) {
      var ch = css.charAt(i);
      if (ch === '/' && css.charAt(i + 1) === '*') {
        var ce = css.indexOf('*/', i + 2);
        var nextEnd = ce === -1 ? len : ce + 2;
        out += css.slice(i, nextEnd);
        i = nextEnd;
        continue;
      }
      if (ch === '"' || ch === "'") {
        var qe = skipQ(i);
        out += css.slice(i, qe);
        i = qe;
        continue;
      }
      if (ch === '{') { braceDepth++; out += ch; i++; continue; }
      if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); out += ch; i++; continue; }
      if (ch === '(') { parenDepth++; out += ch; i++; continue; }
      if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); out += ch; i++; continue; }
      if (braceDepth === 0 && parenDepth === 0 && ch === '@' && /^@import(?:\\s|["'(])/i.test(css.slice(i, i + 12))) {
        var p = i + 7;
        var pp = 0;
        var ok = false;
        while (p < len) {
          var c = css.charAt(p);
          if (c === '/' && css.charAt(p + 1) === '*') { var cEnd = css.indexOf('*/', p + 2); p = cEnd === -1 ? len : cEnd + 2; continue; }
          if (c === '"' || c === "'") { p = skipQ(p); continue; }
          if (c === '(') pp++;
          else if (c === ')') pp = Math.max(0, pp - 1);
          else if (c === '{' && pp === 0) break;
          else if (c === ';' && pp === 0) { p++; ok = true; break; }
          p++;
        }
        if (ok) {
          imports.push(css.slice(i, p).trim());
          i = p;
          continue;
        }
      }
      out += ch;
      i++;
    }
    return imports.length ? imports.join('\\n') + '\\n' + out : css;
  }
  function scrubNodeTree(root) {
    if (!root || !root.querySelectorAll) return;
    var scripts = root.querySelectorAll('script,base');
    for (var i = 0; i < scripts.length; i++) {
      if (scripts[i].parentNode) scripts[i].parentNode.removeChild(scripts[i]);
    }
    var all = root.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      var el = all[j];
      var attrs = el.attributes;
      if (!attrs) continue;
      for (var k = attrs.length - 1; k >= 0; k--) {
        if (/^on/i.test(attrs[k].name)) {
          el.removeAttribute(attrs[k].name);
        }
      }
    }
  }
  function applyStreamingHtml(rawHtml) {
    if (typeof rawHtml !== 'string') return;
    var parser = new DOMParser();
    var parsed = parser.parseFromString(rawHtml, 'text/html');
    if (!parsed) return;
    scrubNodeTree(parsed);

    // Sync author <style> blocks into single streaming style container
    var cssChunks = [];
    var styles = parsed.querySelectorAll('style');
    for (var i = 0; i < styles.length; i++) {
      cssChunks.push(styles[i].textContent || '');
    }
    var authorStyleEl = document.getElementById('hidesign-stream-author-styles');
    if (authorStyleEl) {
      var joinedCss = hoistStreamImports(cssChunks.join('\\n'));
      if (authorStyleEl.textContent !== joinedCss) {
        authorStyleEl.textContent = joinedCss;
        ensureDynamicGoogleFonts(joinedCss);
      }
    }

    // Sync allowed font <link rel="stylesheet"> tags without re-inserting existing hrefs
    var links = parsed.querySelectorAll('link[rel="stylesheet"][href]');
    for (var l = 0; l < links.length; l++) {
      var href = links[l].getAttribute('href') || '';
      if (!/^https:\\/\\/(?:fonts\\.googleapis\\.com|fonts\\.bunny\\.net|use\\.typekit\\.net|fonts\\.font\\.im)\\b/i.test(href)) continue;
      if (!document.head.querySelector('link[data-hidesign-stream-font="' + CSS.escape(href) + '"]')) {
        var linkEl = document.createElement('link');
        linkEl.rel = 'stylesheet';
        linkEl.crossOrigin = 'anonymous';
        linkEl.onload = function () { __hdSyncFontAliases(linkEl); };
        linkEl.href = href;
        linkEl.setAttribute('data-hidesign-stream-font', href);
        document.head.appendChild(linkEl);
      }
    }

    if (parsed.body && document.body) {
      var nextBodyCls = parsed.body.className || '';
      if (document.body.className !== nextBodyCls) {
        document.body.className = nextBodyCls;
      }
      var inlineStyle = parsed.body.getAttribute('style');
      if (inlineStyle !== null) {
        if (document.body.getAttribute('style') !== inlineStyle) {
          document.body.setAttribute('style', inlineStyle);
        }
      } else if (document.body.hasAttribute('style')) {
        document.body.removeAttribute('style');
      }
      var pBodyAttrs = parsed.body.attributes;
      if (pBodyAttrs) {
        for (var ba = 0; ba < pBodyAttrs.length; ba++) {
          var attrName = pBodyAttrs[ba].name;
          if (attrName.indexOf('data-') === 0 && document.body.getAttribute(attrName) !== pBodyAttrs[ba].value) {
            document.body.setAttribute(attrName, pBodyAttrs[ba].value);
          }
        }
      }
      document.body.innerHTML = parsed.body.innerHTML;
    }
  }
  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return;
    if (EXPECTED_ORIGIN !== '*' && ev.origin !== EXPECTED_ORIGIN && ev.origin !== 'null') return;
    var msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'HIDESIGN_STREAM_HTML_UPDATE' && typeof msg.html === 'string') {
      applyStreamingHtml(msg.html);
      if (typeof msg.compatCss === 'string') {
        var compatStyleEl = document.getElementById('hidesign-ds-compat');
        if (compatStyleEl && compatStyleEl.textContent !== msg.compatCss) {
          compatStyleEl.textContent = msg.compatCss;
        }
      }
    }
  });
})();
</script>`;

  const safeStreamCompatCss = escapeInjectCssStyleClose(
    buildPrototypeDesignSystemCompatCss(authorStyles.join('\n'))
  );

  return [
    '<!DOCTYPE html>',
    `<html${htmlAttrs} data-hidesign-streaming-preview="true">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    cspMetaTag,
    autoStreamFontLink,
    ...initialFontLinkTags,
    syncStreamWebFonts?.styleTagsHtml || '',
    `<style data-od-sandbox-shim id="hidesign-design-tokens">\n${stripPreInlinedCssImportsInStyleText(safeTokensCss, syncStreamWebFonts?.inlinedHrefs)}\n</style>`,
    HIDESIGN_TOKEN_ALIASES_STYLE,
    `<style data-od-sandbox-shim id="hidesign-stream-author-styles">\n${stripPreInlinedCssImportsInStyleText(hoistCssImportsInStyleText(authorStyles.join('\n')), syncStreamWebFonts?.inlinedHrefs)}\n</style>`,
    `<style data-od-sandbox-shim id="hidesign-ds-compat">\n${safeStreamCompatCss}\n</style>`,
    safeTweaksCss.trim()
      ? `<style data-od-sandbox-shim id="hidesign-user-tweaks">\n${safeTweaksCss}\n</style>`
      : '',
    receiverScript,
    '</head>',
    `<body${initialBodyAttrs}>`,
    initialBodyInner,
    '</body>',
    '</html>',
  ]
    .filter((line) => line !== '')
    .join('\n');
}
