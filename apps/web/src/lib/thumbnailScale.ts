import {
  buildPrototypeDesignSystemCompatCss,
  computeUnifiedSketchViewBox,
  countSemanticSketchElementsFromArray,
  extractLiveSketchElements,
  extractNormalizedSketchItemsRaw,
  getHtmlThemeAttributes,
  normalizePrototypeViewState,
  rehydrateBrandAssetUrisInHtml,
  sanitizeExcalidrawSceneJson,
  type DesignTweaks,
  type NormalizedSketchItem,
  type PrototypeViewState,
  type StageMode,
  type ThemePolarity,
  type UiLocale,
  type WorkspaceBrandAssetRecord,
} from '@hidesign/shared';
import {
  BASE_TOKEN_ALIASES_CSS,
  buildExplicitTweaksCss,
  DECLARATIVE_STATE_DEFAULT_CSS,
} from './exporters';
import {
  makeExternalFontLinksNonBlocking,
  upgradeExternalFontLinksOutsideRawHtml,
} from './versionPreviewDoc';
import {
  buildHiDesignAssetsRuntimeJs,
  buildOpaqueOriginBrowserApiShimsJs,
  buildPrototypeSandboxCspMetaTag,
  buildRuntimeDynamicWebFontLoaderJs,
  compilePrototypeResourceMarkup,
  getSynchronousWebFontCacheEpoch,
  hasInitialWebFontsToAwait,
  HIDESIGN_FONT_GATE_CSS,
  hoistCssImportsInHtmlStyles,
  hoistCssImportsInStyleText,
  resolveAutoGoogleFontLinkTag,
  resolveAutoGoogleFontResolution,
  resolveSynchronousWebFontHeadBlock,
  rewriteHtmlScriptsForSandboxLocation,
  stripPreInlinedCssImportsInHtmlStyles,
  stripPreInlinedCssImportsInStyleText,
} from '@hidesign/open-design-kit/preview-runtime';

export const THUMBNAIL_VIRTUAL_WIDTH = 1280;
export const THUMBNAIL_MIN_VIRTUAL_HEIGHT = 720;
export const MAX_THUMBNAIL_TOKEN_BATCH = 20;

const DARK_HTML_TAG_RE =
  /<html\b[^>]*(?:\bdata-(?:theme|mode)\s*=\s*(?:"dark"|'dark')|\bclass\s*=\s*(?:"[^"]*\bdark\b[^"]*"|'[^']*\bdark\b[^']*'))/i;
const LIGHT_HTML_TAG_RE =
  /<html\b[^>]*(?:\bdata-(?:theme|mode)\s*=\s*(?:"light"|'light'))/i;
const ROOT_BG_VAR_HEX_RE =
  /:root\s*\{[^}]*?(?:^|[;{\s])--(?:bg|background)\s*:\s*(#[0-9a-fA-F]{3,8})\b/i;
const BODY_BG_HEX_RE =
  /\bbody\s*\{[^}]*?\bbackground(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,8})\b/i;

function parseHexBrightness(rawHex: string): number | null {
  const hex = rawHex.replace(/^#/, '').trim();
  let r = 255;
  let g = 255;
  let b = 255;
  if (hex.length === 3 || hex.length === 4) {
    r = parseInt(hex[0] + hex[0], 16);
    g = parseInt(hex[1] + hex[1], 16);
    b = parseInt(hex[2] + hex[2], 16);
  } else if (hex.length === 6 || hex.length === 8) {
    r = parseInt(hex.slice(0, 2), 16);
    g = parseInt(hex.slice(2, 4), 16);
    b = parseInt(hex.slice(4, 6), 16);
  } else {
    return null;
  }
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

/**
 * Fast O(1) check on the leading `<html ...>` opening tag and top-level `:root` / `body` canvas
 * background of a prototype `srcDoc` or raw HTML string so host `<iframe>` surfaces can match
 * dark vs. light background from Frame 0 (preventing any white OOPIF flash on dark prototypes).
 */
export function isDarkHtmlSrcDoc(srcDoc: string): boolean {
  if (!srcDoc) return false;
  const headSlice = srcDoc.slice(0, 900);
  if (DARK_HTML_TAG_RE.test(headSlice)) return true;
  if (LIGHT_HTML_TAG_RE.test(headSlice)) return false;
  const styleSlice = srcDoc.slice(0, 4800);
  const rootMatch = ROOT_BG_VAR_HEX_RE.exec(styleSlice);
  if (rootMatch?.[1]) {
    const luma = parseHexBrightness(rootMatch[1]);
    if (luma !== null) return luma < 0.25;
  }
  const bodyMatch = BODY_BG_HEX_RE.exec(styleSlice);
  if (bodyMatch?.[1]) {
    const luma = parseHexBrightness(bodyMatch[1]);
    if (luma !== null) return luma < 0.25;
  }
  return false;
}

export interface ThumbnailScaleMetrics {
  virtualWidth: number;
  virtualHeight: number;
  scale: number;
  renderedWidth: number;
  renderedHeight: number;
}

/**
 * Computes exact full-bleed iframe scaling so the miniature preview ALWAYS fills 100% of
 * the card cover width and height — zero right-side whitespace gap on wide cards and zero
 * horizontal clipping on narrow cards.
 */
export function computeThumbnailViewportScale(
  containerWidth: number,
  containerHeight: number,
  virtualWidth = THUMBNAIL_VIRTUAL_WIDTH
): ThumbnailScaleMetrics {
  const safeW = Number.isFinite(containerWidth) && containerWidth > 16 ? containerWidth : 360;
  const safeH = Number.isFinite(containerHeight) && containerHeight > 16 ? containerHeight : 225;
  const scale = safeW / virtualWidth;
  const virtualHeight = Math.max(
    THUMBNAIL_MIN_VIRTUAL_HEIGHT,
    Math.ceil(safeH / scale)
  );
  return {
    virtualWidth,
    virtualHeight,
    scale,
    renderedWidth: virtualWidth * scale,
    renderedHeight: virtualHeight * scale,
  };
}

export type ThumbnailCoverKind = 'prototype' | 'sketch' | 'idea' | 'blank';

/**
 * Resolves which preview surface a Home project card should render.
 * When `activeStage` is provided, strictly follows the project's active stage
 * (gracefully falling back to `blank` if the active stage has no content yet).
 * When `activeStage` is omitted, cascades prototype -> sketch -> idea -> blank.
 */
export function resolveThumbnailCoverMode(
  activeStage: StageMode | undefined,
  availability: { hasHtml: boolean; hasSketch: boolean; hasIdea: boolean }
): ThumbnailCoverKind {
  if (activeStage === 'prototype') {
    return availability.hasHtml ? 'prototype' : 'blank';
  }
  if (activeStage === 'sketch') {
    return availability.hasSketch ? 'sketch' : 'blank';
  }
  if (activeStage === 'idea') {
    return availability.hasIdea ? 'idea' : 'blank';
  }
  if (availability.hasHtml) return 'prototype';
  if (availability.hasSketch) return 'sketch';
  if (availability.hasIdea) return 'idea';
  return 'blank';
}

export type SketchThumbShape = NormalizedSketchItem;

export interface SketchThumbPreview {
  viewBox: string;
  elementCount: number;
  shapes: NormalizedSketchItem[];
}

const SKETCH_THUMB_CACHE_LIMIT = 48;
const sketchThumbCache = new Map<string, SketchThumbPreview | null>();

/**
 * Builds a high-fidelity lightweight SVG wireframe preview directly from a project's persisted
 * Excalidraw scene using the exact same semantic extractor & viewBox geometry as Version Studio.
 * Cached in a bounded LRU map so switching home tabs or filtering never re-parses 100KB+ JSON.
 */
export function buildSketchThumbnailPreview(sketchSceneJson?: string): SketchThumbPreview | null {
  const raw = sketchSceneJson || '';
  if (!raw.trim()) return null;

  if (sketchThumbCache.has(raw)) {
    const cached = sketchThumbCache.get(raw) ?? null;
    sketchThumbCache.delete(raw);
    sketchThumbCache.set(raw, cached);
    return cached ? { viewBox: cached.viewBox, elementCount: cached.elementCount, shapes: cached.shapes } : null;
  }

  const cleanedJson = sanitizeExcalidrawSceneJson(raw).json;
  const shapes = extractNormalizedSketchItemsRaw(cleanedJson);
  const built: SketchThumbPreview | null =
    shapes.length === 0
      ? null
      : {
          viewBox: computeUnifiedSketchViewBox(shapes),
          elementCount: countSemanticSketchElementsFromArray(extractLiveSketchElements(cleanedJson)),
          shapes,
        };

  if (sketchThumbCache.size >= SKETCH_THUMB_CACHE_LIMIT) {
    const oldestKey = sketchThumbCache.keys().next().value;
    if (oldestKey !== undefined) sketchThumbCache.delete(oldestKey);
  }
  sketchThumbCache.set(raw, built);
  return built ? { viewBox: built.viewBox, elementCount: built.elementCount, shapes: built.shapes } : null;
}

const HTML_RAW_OR_COMMENT_RE =
  /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<textarea\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/textarea\s*>|$)|<title\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/title\s*>|$)/gi;

const HTML_ATTR_TOKEN_RE = /(\s*)([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

interface HtmlSegment {
  text: string;
  isRaw: boolean;
  start: number;
  end: number;
}

function splitHtmlRawBlocks(html: string): HtmlSegment[] {
  const segments: HtmlSegment[] = [];
  HTML_RAW_OR_COMMENT_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_RAW_OR_COMMENT_RE.exec(html)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        text: html.slice(lastIndex, match.index),
        isRaw: false,
        start: lastIndex,
        end: match.index,
      });
    }
    const end = match.index + match[0].length;
    segments.push({
      text: match[0],
      isRaw: true,
      start: match.index,
      end,
    });
    lastIndex = end;
    if (match[0].length === 0) HTML_RAW_OR_COMMENT_RE.lastIndex += 1;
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

function transformHtmlOutsideRawText(html: string, transform: (chunk: string) => string): string {
  return splitHtmlRawBlocks(html)
    .map((seg) => (seg.isRaw ? seg.text : transform(seg.text)))
    .join('');
}

function isMetaRefreshTag(attrs: string): boolean {
  HTML_ATTR_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_ATTR_TOKEN_RE.exec(attrs)) !== null) {
    const name = m[2].toLowerCase();
    if (name === 'http-equiv') {
      const val = (m[3] ?? m[4] ?? m[5] ?? '').trim().toLowerCase();
      if (val === 'refresh') return true;
    }
  }
  return false;
}

function rewriteHtmlTagAttributes(
  attrs: string,
  opts: { stripAttrs: ReadonlySet<string>; ensureBooleanAttrs?: readonly string[] }
): string {
  const selfClosing = /\/\s*$/.test(attrs);
  const body = selfClosing ? attrs.replace(/\s*\/\s*$/, '') : attrs;
  const present = new Set<string>();
  let out = '';
  let lastEnd = 0;

  HTML_ATTR_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_ATTR_TOKEN_RE.exec(body)) !== null) {
    if (m.index > lastEnd) {
      out += body.slice(lastEnd, m.index);
    }
    const attrName = m[2].toLowerCase();
    if (!opts.stripAttrs.has(attrName)) {
      present.add(attrName);
      out += m[0];
    }
    lastEnd = m.index + m[0].length;
  }
  if (lastEnd < body.length) {
    out += body.slice(lastEnd);
  }
  if (opts.ensureBooleanAttrs) {
    for (const req of opts.ensureBooleanAttrs) {
      if (!present.has(req)) {
        out += ` ${req}`;
      }
    }
  }
  return `${out}${selfClosing ? ' /' : ''}`;
}

const MEDIA_STRIP_ATTRS = new Set(['autoplay', 'autofocus']);
const AUTOFOCUS_ONLY_STRIP_ATTRS = new Set(['autofocus']);

function sanitizeThumbnailHtmlChunk(chunk: string): string {
  const withoutBaseAndRefresh = chunk
    .replace(/<base\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi, '')
    .replace(/<meta\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi, (full, attrs: string) =>
      isMetaRefreshTag(attrs) ? '' : full
    );

  const nonBlockingFonts = makeExternalFontLinksNonBlocking(withoutBaseAndRefresh);

  return nonBlockingFonts.replace(
    /<([a-zA-Z][a-zA-Z0-9:-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g,
    (full, tag: string, attrs: string) => {
      const lowerTag = tag.toLowerCase();
      if (lowerTag === 'audio' || lowerTag === 'video') {
        const nextAttrs = rewriteHtmlTagAttributes(attrs, {
          stripAttrs: MEDIA_STRIP_ATTRS,
          ensureBooleanAttrs: ['muted'],
        });
        return `<${tag}${nextAttrs}>`;
      }
      if (/\bautofocus\b/i.test(attrs)) {
        const nextAttrs = rewriteHtmlTagAttributes(attrs, {
          stripAttrs: AUTOFOCUS_ONLY_STRIP_ATTRS,
        });
        return `<${tag}${nextAttrs}>`;
      }
      return full;
    }
  );
}

function escapeCssStyleClose(css: string): string {
  return css.replace(/<\/(style)/gi, '<\\/$1');
}

function findFirstMatchOutsideRawText(
  html: string,
  pattern: RegExp
): { start: number; end: number; text: string } | null {
  const re = new RegExp(pattern.source, pattern.flags.replace(/g/g, ''));
  for (const seg of splitHtmlRawBlocks(html)) {
    if (seg.isRaw) continue;
    const m = re.exec(seg.text);
    if (m) {
      const start = seg.start + m.index;
      return { start, end: start + m[0].length, text: m[0] };
    }
  }
  return null;
}

function safeInlineThumbJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function hasNativeThumbnailStateInMarkup(html: string, stateMode: PrototypeViewState): boolean {
  if (stateMode === 'populated') return true;
  if (/\b__HIDESIGN_SET_STATE__\b/.test(html) || /['"]hidesign:statechange['"]/.test(html)) {
    return true;
  }
  const re = new RegExp(
    `\\bdata-hidesign-state-view\\s*=\\s*(?:"${stateMode}"|'${stateMode}'|${stateMode}\\b)`,
    'i'
  );
  for (const seg of splitHtmlRawBlocks(html)) {
    if (!seg.isRaw && re.test(seg.text)) return true;
  }
  return false;
}

function buildThumbnailReadonlyShimScript(opts: {
  filePath: string;
  initialStore?: Record<string, unknown>;
  viewState: PrototypeViewState;
  stateIsNative: boolean;
  locale: UiLocale;
  awaitInitialFonts?: boolean;
  initialAliases?: ReadonlyArray<readonly [string, string]>;
  origThemeAttr?: string;
  origModeAttr?: string;
  origHasDarkClass?: boolean;
}): string {
  const cleanScreen = (opts.filePath || 'index.html').trim().replace(/^\/+/, '') || 'index.html';
  const hasSeedStore =
    Boolean(opts.initialStore) && Object.keys(opts.initialStore || {}).length > 0;
  const envJson = safeInlineThumbJson({
    screen: cleanScreen,
    store: hasSeedStore ? opts.initialStore : null,
    viewState: opts.viewState,
    stateIsNative: opts.stateIsNative,
    locale: opts.locale,
    origTheme: opts.origThemeAttr || '',
    origMode: opts.origModeAttr || '',
    origDark: Boolean(opts.origHasDarkClass),
  });

  return `<script data-hidesign-thumb-shim="true">
(function(){
  var ENV = ${envJson};
  var SCREEN = String((ENV && ENV.screen) || 'index.html').replace(/^\\/+/, '') || 'index.html';
  var SEED = (ENV && ENV.store && typeof ENV.store === 'object') ? ENV.store : null;
  var LS_PREFIX = '__hd_ls__:';
  var SS_PREFIX = '__hd_ss__:';
  var __hdShimmedStorages = [];
  var __hdReplaceSharedStore = null;
  try {
    function makeMemStorage(prefix){
      var store = Object.create(null);
      function hydrateSeed(nextSeed){
        store = Object.create(null);
        if (nextSeed && prefix && typeof nextSeed === 'object') {
          var sks = Object.keys(nextSeed);
          for (var i = 0; i < sks.length; i++) {
            var ik = sks[i];
            if (ik.indexOf(prefix) === 0 && nextSeed[ik] !== undefined && nextSeed[ik] !== null) {
              store[ik.slice(prefix.length)] = String(nextSeed[ik]);
            }
          }
        }
      }
      hydrateSeed(SEED);
      var api = {
        __hdHydrateSeed: hydrateSeed,
        getItem: function(k){ k = String(k); return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
        setItem: function(k, v){ store[String(k)] = String(v); },
        removeItem: function(k){ delete store[String(k)]; },
        clear: function(){ store = Object.create(null); },
        key: function(i){ return Object.keys(store)[i] || null; },
        get length(){ return Object.keys(store).length; }
      };
      __hdShimmedStorages.push(api);
      return api;
    }
    [['localStorage', LS_PREFIX], ['sessionStorage', SS_PREFIX]].forEach(function(pair){
      var name = pair[0], pfx = pair[1];
      try {
        Object.defineProperty(window, name, { configurable: true, value: makeMemStorage(pfx) });
      } catch (_) {}
    });
    try {
      void document.cookie;
    } catch (e) {
      try {
        var memCookies = Object.create(null);
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          get: function(){
            return Object.keys(memCookies).map(function(k){ return memCookies[k]; }).join('; ');
          },
          set: function(v){
            var rawCookie = String(v || '');
            var pair = (rawCookie.split(';')[0] || '').trim();
            if (!pair) return;
            var eq = pair.indexOf('=');
            var key = eq >= 0 ? pair.slice(0, eq).trim() : pair;
            if (!key) return;
            if (/max-age\\s*=\\s*0\\b/i.test(rawCookie)) delete memCookies[key];
            else memCookies[key] = pair;
          }
        });
      } catch (_) {}
    }
    ${buildOpaqueOriginBrowserApiShimsJs()}
    if (!window.__hdLocationProxy) {
      var fullHref = 'https://hidesign.local/' + SCREEN;
      var thumbLocProxy = {
        href: fullHref,
        search: '',
        hash: '',
        pathname: '/' + SCREEN,
        protocol: 'https:',
        host: 'hidesign.local',
        hostname: 'hidesign.local',
        port: '',
        origin: 'https://hidesign.local',
        assign: function(){},
        replace: function(){},
        reload: function(){},
        toString: function(){ return fullHref; }
      };
      Object.defineProperty(window, '__hdLocationProxy', {
        configurable: true,
        get: function(){ return thumbLocProxy; },
        set: function(){}
      });
    }
    if (!window.HiDesignNav) {
      window.HiDesignNav = {
        go: function(){ return false; },
        back: function(){},
        forward: function(){},
        getCurrentScreen: function(){ return SCREEN; },
        getQuery: function(){ return ''; },
        getParams: function(){ return {}; },
        getHash: function(){ return ''; }
      };
    }
    if (!window.HiDesignStore) {
      var thumbMemStore = Object.create(null);
      function hydrateThumbMemStore(nextSeed){
        thumbMemStore = Object.create(null);
        if (nextSeed && typeof nextSeed === 'object') {
          var initKeys = Object.keys(nextSeed);
          for (var si = 0; si < initKeys.length; si++) {
            var sik = initKeys[si];
            if (sik.indexOf(LS_PREFIX) !== 0 && sik.indexOf(SS_PREFIX) !== 0 && nextSeed[sik] !== undefined) {
              thumbMemStore[sik] = nextSeed[sik];
            }
          }
        }
      }
      hydrateThumbMemStore(SEED);
      var thumbListeners = [];
      __hdReplaceSharedStore = function(nextSeed){
        hydrateThumbMemStore(nextSeed);
        for (var i = 0; i < __hdShimmedStorages.length; i++) {
          try { __hdShimmedStorages[i].__hdHydrateSeed(nextSeed); } catch (_) {}
        }
        for (var li = 0; li < thumbListeners.length; li++) {
          try { thumbListeners[li](thumbMemStore, '*'); } catch (_) {}
        }
      };
      window.HiDesignStore = {
        get: function(k, fb){ return Object.prototype.hasOwnProperty.call(thumbMemStore, k) ? thumbMemStore[k] : fb; },
        set: function(k, v){
          if (!k) return;
          var sk = String(k);
          if (v === undefined) delete thumbMemStore[sk];
          else thumbMemStore[sk] = v;
          for (var i = 0; i < thumbListeners.length; i++) {
            try { thumbListeners[i](thumbMemStore, sk); } catch (_) {}
          }
        },
        remove: function(k){
          if (!k) return;
          delete thumbMemStore[String(k)];
        },
        getAll: function(){
          var copy = {};
          var ks = Object.keys(thumbMemStore);
          for (var i = 0; i < ks.length; i++) copy[ks[i]] = thumbMemStore[ks[i]];
          return copy;
        },
        clear: function(){ thumbMemStore = Object.create(null); },
        subscribe: function(fn){
          if (typeof fn !== 'function') return function(){};
          thumbListeners.push(fn);
          return function(){
            var idx = thumbListeners.indexOf(fn);
            if (idx >= 0) thumbListeners.splice(idx, 1);
          };
        }
      };
    }
  } catch (e) {}

  try {
    window.alert = function(){};
    window.confirm = function(){ return false; };
    window.prompt = function(){ return null; };
    window.print = function(){};
    window.open = function(){ return null; };
    window.close = function(){};
    window.focus = function(){};
    window.scrollTo = function(){};
    window.scrollBy = function(){};
    if (typeof HTMLElement !== 'undefined' && HTMLElement.prototype) {
      HTMLElement.prototype.focus = function(){};
      HTMLElement.prototype.scrollIntoView = function(){};
    }
    if (typeof Element !== 'undefined' && Element.prototype) {
      Element.prototype.scrollIntoView = function(){};
    }
    if (window.history) {
      history.pushState = function(){};
      history.replaceState = function(){};
      history.back = function(){};
      history.forward = function(){};
      history.go = function(){};
    }
    if (typeof HTMLFormElement !== 'undefined' && HTMLFormElement.prototype) {
      HTMLFormElement.prototype.submit = function(){};
      HTMLFormElement.prototype.requestSubmit = function(){};
    }
    if (typeof navigator !== 'undefined') {
      if (typeof navigator.sendBeacon === 'function') {
        navigator.sendBeacon = function(){ return false; };
      }
      if (typeof navigator.vibrate === 'function') {
        navigator.vibrate = function(){ return false; };
      }
    }
  } catch (e) {}

  document.addEventListener('submit', function(ev){
    ev.preventDefault();
    ev.stopImmediatePropagation();
  }, true);

  document.addEventListener('click', function(ev){
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (a) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  }, true);

  var detachedAudio = [];
  function silenceEl(el){
    try {
      el.muted = true;
      try { el.autoplay = false; } catch (_) {}
      try { el.pause(); } catch (_) {}
    } catch (_) {}
  }

  function silenceMedia(){
    try {
      var list = document.querySelectorAll('audio,video');
      for (var i = 0; i < list.length; i++) silenceEl(list[i]);
      for (var j = 0; j < detachedAudio.length; j++) silenceEl(detachedAudio[j]);
    } catch (_) {}
  }

  try {
    if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype) {
      HTMLMediaElement.prototype.play = function(){
        silenceEl(this);
        return Promise.resolve();
      };
      try {
        Object.defineProperty(HTMLMediaElement.prototype, 'autoplay', {
          configurable: true,
          get: function(){ return false; },
          set: function(){}
        });
      } catch (_) {}
    }
    if (typeof window.Audio === 'function') {
      var NativeAudio = window.Audio;
      function SilentHtmlAudio(src){
        var el = arguments.length > 0 ? new NativeAudio(src) : new NativeAudio();
        silenceEl(el);
        if (detachedAudio.length < 32) detachedAudio.push(el);
        return el;
      }
      SilentHtmlAudio.prototype = NativeAudio.prototype;
      try { window.Audio = SilentHtmlAudio; } catch (_) {}
    }
    function makeAudioParam(){
      return {
        value: 0,
        setValueAtTime: function(){ return this; },
        linearRampToValueAtTime: function(){ return this; },
        exponentialRampToValueAtTime: function(){ return this; },
        setTargetAtTime: function(){ return this; },
        cancelScheduledValues: function(){ return this; }
      };
    }
    function makeAudioNode(){
      return {
        connect: function(dest){ return dest || this; },
        disconnect: function(){},
        start: function(){},
        stop: function(){},
        addEventListener: function(){},
        removeEventListener: function(){},
        frequency: makeAudioParam(),
        detune: makeAudioParam(),
        gain: makeAudioParam(),
        Q: makeAudioParam(),
        threshold: makeAudioParam(),
        knee: makeAudioParam(),
        ratio: makeAudioParam(),
        attack: makeAudioParam(),
        release: makeAudioParam(),
        playbackRate: makeAudioParam(),
        fftSize: 256,
        frequencyBinCount: 128,
        getByteFrequencyData: function(){},
        getByteTimeDomainData: function(){},
        getFloatFrequencyData: function(){},
        type: 'sine',
        buffer: null,
        loop: false
      };
    }
    function SilentAudioContext(){
      this.state = 'suspended';
      this.currentTime = 0;
      this.sampleRate = 44100;
      this.destination = makeAudioNode();
    }
    SilentAudioContext.prototype = {
      resume: function(){ return Promise.resolve(); },
      suspend: function(){ return Promise.resolve(); },
      close: function(){ return Promise.resolve(); },
      addEventListener: function(){},
      removeEventListener: function(){},
      createOscillator: makeAudioNode,
      createGain: makeAudioNode,
      createBufferSource: makeAudioNode,
      createAnalyser: makeAudioNode,
      createBiquadFilter: makeAudioNode,
      createDynamicsCompressor: makeAudioNode,
      createMediaElementSource: makeAudioNode,
      createStereoPanner: makeAudioNode,
      createPanner: makeAudioNode,
      createChannelSplitter: makeAudioNode,
      createChannelMerger: makeAudioNode,
      createDelay: makeAudioNode,
      createConvolver: makeAudioNode,
      createWaveShaper: makeAudioNode,
      createBuffer: function(ch, len){
        return {
          numberOfChannels: ch || 1,
          length: len || 1,
          sampleRate: 44100,
          duration: 0,
          getChannelData: function(){ return new Float32Array(len || 1); }
        };
      },
      decodeAudioData: function(){ return Promise.resolve(this.createBuffer(1, 1)); }
    };
    try { window.AudioContext = SilentAudioContext; } catch (_) {}
    try { window.webkitAudioContext = SilentAudioContext; } catch (_) {}
    try {
      if (window.speechSynthesis && typeof window.speechSynthesis.speak === 'function') {
        window.speechSynthesis.speak = function(){};
      }
    } catch (_) {}
  } catch (e) {}

  function applyThumbViewState(explicitChanged){
    var mode = (ENV && ENV.viewState) || 'populated';
    try {
      var hasHook = typeof window.__HIDESIGN_SET_STATE__ === 'function';
      if (!mode || mode === 'populated') {
        if (!explicitChanged) return;
        if (document.documentElement && typeof document.documentElement.removeAttribute === 'function') {
          document.documentElement.removeAttribute('data-hidesign-state');
          document.documentElement.removeAttribute('data-hidesign-state-native');
        }
        var oldBox = document.getElementById ? document.getElementById('hidesign-thumb-state-overlay') : null;
        if (oldBox && oldBox.parentNode) oldBox.parentNode.removeChild(oldBox);
        if (hasHook) {
          try { window.__HIDESIGN_SET_STATE__('populated'); } catch (_) {}
        }
        if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
          window.dispatchEvent(new window.CustomEvent('hidesign:statechange', { detail: { mode: 'populated', state: 'populated' } }));
        }
        return;
      }
      var nativeSlots = document.querySelectorAll('[data-hidesign-state-view="' + mode + '"]');
      var isNative = Boolean(hasHook || (nativeSlots && nativeSlots.length > 0) || (ENV && ENV.stateIsNative));
      document.documentElement.setAttribute('data-hidesign-state', mode);
      document.documentElement.setAttribute('data-hidesign-state-native', isNative ? 'true' : 'false');
      if (hasHook) {
        try { window.__HIDESIGN_SET_STATE__(mode); } catch (_) {}
      } else if (nativeSlots && nativeSlots.length > 0) {
        for (var ni = 0; ni < nativeSlots.length; ni++) {
          nativeSlots[ni].hidden = false;
          nativeSlots[ni].removeAttribute('hidden');
        }
      }
      if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
        window.dispatchEvent(new window.CustomEvent('hidesign:statechange', { detail: { mode: mode, state: mode } }));
      }
      if (!isNative && document.body) {
        var mainEl = document.querySelector('[data-hidesign-main]') || document.querySelector('main');
        if (!mainEl && document.body.children) {
          for (var ci = 0; ci < document.body.children.length; ci++) {
            var ch = document.body.children[ci];
            var tg = (ch.tagName || '').toLowerCase();
            if (tg !== 'script' && tg !== 'style' && tg !== 'header' && tg !== 'nav' && tg !== 'aside' && tg !== 'footer' && ch.id !== 'hidesign-thumb-state-overlay') {
              mainEl = ch;
              break;
            }
          }
        }
        if (mainEl) mainEl.setAttribute('data-hidesign-main', 'true');
        var box = document.getElementById('hidesign-thumb-state-overlay');
        if (!box) {
          box = document.createElement('div');
          box.id = 'hidesign-thumb-state-overlay';
          if (mainEl && mainEl.parentNode) mainEl.parentNode.insertBefore(box, mainEl.nextSibling);
          else document.body.appendChild(box);
        }
        var isEn = ENV && ENV.locale === 'en';
        if (mode === 'loading') {
          box.innerHTML = '<div style="display:grid;gap:12px"><div style="height:22px;width:48%;border-radius:6px;background:rgba(128,128,128,0.16)"></div><div style="height:68px;border-radius:10px;background:rgba(128,128,128,0.12)"></div><div style="height:68px;border-radius:10px;background:rgba(128,128,128,0.12)"></div></div>';
        } else if (mode === 'error') {
          box.innerHTML = '<strong style="display:block;font-size:15px;margin-bottom:6px">' + (isEn ? 'Unable to load content' : '内容暂时无法加载') + '</strong><p style="margin:0;font-size:13px;opacity:0.72">' + (isEn ? 'Fallback error state preview' : '系统兜底异常态预览') + '</p>';
        } else {
          box.innerHTML = '<strong style="display:block;font-size:15px;margin-bottom:6px">' + (isEn ? 'No items yet' : '当前暂无内容') + '</strong><p style="margin:0;font-size:13px;opacity:0.72">' + (isEn ? 'Fallback empty state preview' : '系统兜底空状态预览') + '</p>';
        }
      }
    } catch (_) {}
  }

  document.addEventListener('DOMContentLoaded', function(){
    silenceMedia();
    applyThumbViewState();
  }, { once: true });

  try {
    var origSetInterval = window.setInterval.bind(window);
    var origClearInterval = window.clearInterval.bind(window);
    var origSetTimeout = window.setTimeout.bind(window);
    var origClearTimeout = window.clearTimeout.bind(window);
    var origRAF = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : null;
    var origCancelRAF = typeof window.cancelAnimationFrame === 'function' ? window.cancelAnimationFrame.bind(window) : null;
    var activeIntervals = [];
    var activeTimeouts = [];
    var activeRAFs = [];
    var frozen = false;
    var rafCount = 0;
    var fakeId = 100000;

    function freezeIdleTimers(){
      if (frozen) return;
      frozen = true;
      silenceMedia();
      for (var i = 0; i < activeIntervals.length; i++) {
        try { origClearInterval(activeIntervals[i]); } catch (_) {}
      }
      activeIntervals.length = 0;
      for (var j = 0; j < activeTimeouts.length; j++) {
        try { origClearTimeout(activeTimeouts[j]); } catch (_) {}
      }
      activeTimeouts.length = 0;
      if (origCancelRAF) {
        for (var k = 0; k < activeRAFs.length; k++) {
          try { origCancelRAF(activeRAFs[k]); } catch (_) {}
        }
      }
      activeRAFs.length = 0;
      if (typeof __hdRevealFontsNow === 'function') {
        try { __hdRevealFontsNow(); } catch (_) {}
      }
      try {
        if (typeof document.getAnimations === 'function') {
          var anims = document.getAnimations();
          for (var aIdx = 0; aIdx < anims.length; aIdx++) {
            try { anims[aIdx].finish(); } catch (_) {
              try { anims[aIdx].pause(); } catch (__) {}
            }
          }
        }
        if (!document.getElementById('hidesign-thumb-settled')) {
          var settleStyle = document.createElement('style');
          settleStyle.id = 'hidesign-thumb-settled';
          settleStyle.textContent = '*,*::before,*::after{animation-play-state:paused!important;transition:none!important;}';
          var targetRoot = document.head || document.documentElement || document.body;
          if (targetRoot) targetRoot.appendChild(settleStyle);
        }
      } catch (_) {}
    }

    ${buildRuntimeDynamicWebFontLoaderJs({
      awaitInitialFonts: Boolean(opts.awaitInitialFonts),
      initialAliases: opts.initialAliases,
      notifyParentFilePathExpr: 'SCREEN',
      extraReadyMessageType: 'HIDESIGN_THUMB_FONTS_READY',
    })}

    window.setInterval = function(fn, delay){
      if (frozen) return ++fakeId;
      var args = Array.prototype.slice.call(arguments, 2);
      var parsed = Number(delay);
      var safeDelay = isFinite(parsed) && parsed > 250 ? parsed : 250;
      var id = origSetInterval.apply(null, [fn, safeDelay].concat(args));
      activeIntervals.push(id);
      return id;
    };

    window.setTimeout = function(fn, delay){
      if (frozen) return ++fakeId;
      var args = Array.prototype.slice.call(arguments, 2);
      var ms = Number(delay);
      if (!isFinite(ms) || ms < 0) ms = 0;
      if (ms > 1200) return ++fakeId;
      var id = origSetTimeout.apply(null, [fn, ms].concat(args));
      activeTimeouts.push(id);
      return id;
    };

    if (origRAF) {
      window.requestAnimationFrame = function(cb){
        if (frozen || rafCount >= 24) return ++fakeId;
        rafCount += 1;
        var id = origRAF(cb);
        activeRAFs.push(id);
        return id;
      };
    }

    origSetTimeout(freezeIdleTimers, 4000);
    window.addEventListener('load', function(){
      silenceMedia();
      applyThumbViewState();
      var rt = window.__HD_WEBFONT_RUNTIME__;
      if (rt && typeof rt.whenInitialFontsReady === 'function') {
        rt.whenInitialFontsReady(function () {
          origSetTimeout(freezeIdleTimers, 350);
        });
      } else {
        origSetTimeout(freezeIdleTimers, 600);
      }
    }, { once: true });

    var __hdThumbSyncSeq = 0;
    var __hdLastStoreSig = SEED ? JSON.stringify(SEED) : '';
    window.addEventListener('message', function(ev){
      if (!window.parent || window.parent === window || ev.source !== window.parent) return;
      var msg = ev && ev.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'HIDESIGN_THUMB_SYNC_ENV') return;
      try {
        var didMutateDomOrStore = false;
        if (typeof msg.locale === 'string' && ENV.locale !== msg.locale) {
          ENV.locale = msg.locale;
          didMutateDomOrStore = true;
        }
        var nextStore = (msg.store && typeof msg.store === 'object') ? msg.store : null;
        var nextStoreSig = nextStore ? JSON.stringify(nextStore) : '';
        if (nextStoreSig !== __hdLastStoreSig) {
          __hdLastStoreSig = nextStoreSig;
          SEED = nextStore;
          if (__hdReplaceSharedStore) __hdReplaceSharedStore(nextStore);
          didMutateDomOrStore = true;
        }
        if (typeof msg.stateExtraCss === 'string') {
          var stStyle = document.getElementById('hidesign-thumb-state-css');
          if (msg.stateExtraCss) {
            if (!stStyle) {
              stStyle = document.createElement('style');
              stStyle.id = 'hidesign-thumb-state-css';
              (document.head || document.documentElement).appendChild(stStyle);
            }
            if (stStyle.textContent !== msg.stateExtraCss) stStyle.textContent = msg.stateExtraCss;
          } else if (stStyle && stStyle.textContent) {
            stStyle.textContent = '';
          }
        }
        if (typeof msg.viewState === 'string' && msg.viewState) {
          var prevMode = ENV.viewState || 'populated';
          ENV.viewState = msg.viewState;
          if (prevMode !== msg.viewState || didMutateDomOrStore) {
            applyThumbViewState(prevMode !== msg.viewState);
            didMutateDomOrStore = true;
          }
        }
        if (didMutateDomOrStore) {
          var settledEl = document.getElementById('hidesign-thumb-settled');
          if (settledEl && settledEl.parentNode) settledEl.parentNode.removeChild(settledEl);
          frozen = false;
          rafCount = 0;
          try {
            if (typeof window.dispatchEvent === 'function' && typeof window.Event === 'function') {
              window.dispatchEvent(new window.Event('hidesign:navchange'));
            }
          } catch (_) {}
          origSetTimeout(freezeIdleTimers, 180);
        }

        var curSeq = ++__hdThumbSyncSeq;
        var nextTokensBody = typeof msg.designTokensStyleBody === 'string' ? msg.designTokensStyleBody : null;
        var nextCompatCss = typeof msg.dsCompatCss === 'string' ? msg.dsCompatCss : '';
        var nextTweaksCss = typeof msg.tweaksCss === 'string' ? msg.tweaksCss : '';
        var rawTokensForFonts = typeof msg.rawTokensCss === 'string' ? msg.rawTokensCss : '';
        var applyThemeAndCompatImmediate = function(){
          var d = document.documentElement;
          if (d && msg.themeAttrs && typeof msg.themeAttrs === 'object') {
            var ta = msg.themeAttrs;
            if (ta.designSystemOverride) d.setAttribute('data-hidesign-ds-override', 'true');
            else if (d.removeAttribute) d.removeAttribute('data-hidesign-ds-override');
            if (ta.isOverridingPolarity) {
              var ep = ta.effectivePolarity === 'dark' ? 'dark' : 'light';
              d.setAttribute('data-theme', ep);
              d.setAttribute('data-mode', ep);
              if (d.classList) {
                if (ep === 'dark') d.classList.add('dark');
                else d.classList.remove('dark');
              }
            } else {
              if (ENV.origTheme) d.setAttribute('data-theme', ENV.origTheme);
              else if (d.removeAttribute) d.removeAttribute('data-theme');
              if (ENV.origMode) d.setAttribute('data-mode', ENV.origMode);
              else if (d.removeAttribute) d.removeAttribute('data-mode');
              if (d.classList) {
                if (ENV.origDark || ta.hasDarkClass) d.classList.add('dark');
                else d.classList.remove('dark');
              }
            }
          }
          var cmpEl = document.getElementById('hidesign-ds-compat');
          if (nextCompatCss) {
            if (!cmpEl) {
              cmpEl = document.createElement('style');
              cmpEl.id = 'hidesign-ds-compat';
              var layoutEl = document.getElementById('hidesign-thumb-layout');
              if (layoutEl && layoutEl.parentNode) layoutEl.parentNode.insertBefore(cmpEl, layoutEl);
              else (document.head || document.documentElement).appendChild(cmpEl);
            }
            if (cmpEl.textContent !== nextCompatCss) cmpEl.textContent = nextCompatCss;
          } else if (cmpEl && cmpEl.textContent) {
            cmpEl.textContent = '';
          }
        };
        var tokElCur = document.getElementById('hidesign-design-tokens');
        var twElCur = document.getElementById('hidesign-user-tweaks');
        var tokensChanged = nextTokensBody !== null && (!tokElCur || tokElCur.textContent !== nextTokensBody);
        var prevTwCss = twElCur ? (twElCur.textContent || '') : '';
        var tweaksChanged = prevTwCss !== nextTweaksCss;
        var tweaksHasNewFont = tweaksChanged && /--(?:font(?:-[a-z0-9_-]+)?|mono)\s*:/i.test(nextTweaksCss);
        var commitTokenAndTweaksStyles = function(){
          if (curSeq !== __hdThumbSyncSeq) return;
          applyThemeAndCompatImmediate();
          if (nextTokensBody !== null) {
            var tokEl = document.getElementById('hidesign-design-tokens');
            if (tokEl && tokEl.textContent !== nextTokensBody) tokEl.textContent = nextTokensBody;
          }
          var twEl = document.getElementById('hidesign-user-tweaks');
          if (nextTweaksCss) {
            if (!twEl) {
              twEl = document.createElement('style');
              twEl.id = 'hidesign-user-tweaks';
              var layoutEl2 = document.getElementById('hidesign-thumb-layout');
              if (layoutEl2 && layoutEl2.parentNode) layoutEl2.parentNode.insertBefore(twEl, layoutEl2);
              else (document.head || document.documentElement).appendChild(twEl);
            }
            if (twEl.textContent !== nextTweaksCss) twEl.textContent = nextTweaksCss;
          } else if (twEl && twEl.textContent) {
            twEl.textContent = '';
          }
        };
        var fontCssSample = [
          tweaksHasNewFont ? nextTweaksCss : '',
          tokensChanged ? rawTokensForFonts : '',
        ].filter(Boolean).join('\\n');
        if (typeof ensureDynamicGoogleFonts === 'function' && fontCssSample) {
          if (!tokensChanged) applyThemeAndCompatImmediate();
          ensureDynamicGoogleFonts(fontCssSample, commitTokenAndTweaksStyles);
        } else {
          commitTokenAndTweaksStyles();
        }
      } catch (_) {}
    });
  } catch (e) {}
})();
</script>`;
}

const THUMBNAIL_NON_POPULATED_STATE_CSS = `
html[data-hidesign-state="empty"][data-hidesign-state-native="true"] :has(> [data-hidesign-state-view="empty"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="empty"]),
html[data-hidesign-state="empty"][data-hidesign-state-native="true"] :not([data-hidesign-state-view]):has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="empty"]:not([hidden])) > :not([data-hidesign-state-view]) > [data-hidesign-state-view]:not([data-hidesign-state-view="empty"]),
html[data-hidesign-state="loading"][data-hidesign-state-native="true"] :has(> [data-hidesign-state-view="loading"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="loading"]),
html[data-hidesign-state="loading"][data-hidesign-state-native="true"] :not([data-hidesign-state-view]):has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="loading"]:not([hidden])) > :not([data-hidesign-state-view]) > [data-hidesign-state-view]:not([data-hidesign-state-view="loading"]),
html[data-hidesign-state="error"][data-hidesign-state-native="true"] :has(> [data-hidesign-state-view="error"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="error"]),
html[data-hidesign-state="error"][data-hidesign-state-native="true"] :not([data-hidesign-state-view]):has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="error"]:not([hidden])) > :not([data-hidesign-state-view]) > [data-hidesign-state-view]:not([data-hidesign-state-view="error"]),
html[data-hidesign-state="empty"][data-hidesign-state-native="false"] [data-hidesign-state-view],
html[data-hidesign-state="loading"][data-hidesign-state-native="false"] [data-hidesign-state-view],
html[data-hidesign-state="error"][data-hidesign-state-native="false"] [data-hidesign-state-view],
html[data-hidesign-state="empty"][data-hidesign-state-native="false"] [data-hidesign-main],
html[data-hidesign-state="loading"][data-hidesign-state-native="false"] [data-hidesign-main],
html[data-hidesign-state="error"][data-hidesign-state-native="false"] [data-hidesign-main] {
  display: none !important;
}
#hidesign-thumb-state-overlay {
  display: none;
  box-sizing: border-box;
  width: min(100%, 480px);
  margin: 36px auto;
  padding: 24px 20px;
  border-radius: var(--radius-lg, var(--radius, 12px));
  background: var(--surface, #ffffff);
  color: var(--fg, var(--ink, #18181b));
  border: 1px solid var(--border, rgba(24, 24, 27, 0.12));
  font-family: var(--font-body, "PingFang SC", system-ui, sans-serif);
}
html[data-hidesign-state="empty"][data-hidesign-state-native="false"] #hidesign-thumb-state-overlay,
html[data-hidesign-state="loading"][data-hidesign-state-native="false"] #hidesign-thumb-state-overlay,
html[data-hidesign-state="error"][data-hidesign-state-native="false"] #hidesign-thumb-state-overlay {
  display: block !important;
}`;

const THUMBNAIL_LAYOUT_GUARD_STYLE =
  `<style id="hidesign-thumb-layout">html{width:100%!important;height:100%!important;overflow:hidden!important;pointer-events:none!important;user-select:none!important;}body{width:100%!important;overflow-x:clip!important;pointer-events:none!important;user-select:none!important;}html[data-theme="dark"]{color-scheme:dark;}html[data-theme="light"]{color-scheme:light;}\n${DECLARATIVE_STATE_DEFAULT_CSS}</style>`;

function syncThumbnailHtmlTagTheme(
  doc: string,
  themeAttrs: ReturnType<typeof getHtmlThemeAttributes>,
  viewState: PrototypeViewState,
  stateIsNative: boolean
): string {
  const needsStateAttrs = viewState !== 'populated';
  if (!themeAttrs.isOverridingPolarity && !themeAttrs.hasDarkClass && !needsStateAttrs) return doc;
  const htmlMatch = findFirstMatchOutsideRawText(doc, /<html\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
  if (!htmlMatch) return doc;
  const openTag = htmlMatch.text;
  const attrsStart = openTag.toLowerCase().indexOf('<html') + 5;
  const rawAttrs = openTag.slice(attrsStart, -1);
  let nextAttrs = rawAttrs.replace(/\sdata-hidesign-ds-override\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  if (themeAttrs.designSystemOverride) {
    nextAttrs += ' data-hidesign-ds-override="true"';
  }
  if (needsStateAttrs) {
    nextAttrs = nextAttrs
      .replace(/\sdata-hidesign-state\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\sdata-hidesign-state-native\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
    nextAttrs += ` data-hidesign-state="${viewState}" data-hidesign-state-native="${stateIsNative ? 'true' : 'false'}"`;
  }
  const ensureDark = (raw: string): string => {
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
  if (themeAttrs.isOverridingPolarity) {
    const p = themeAttrs.effectivePolarity;
    nextAttrs = nextAttrs
      .replace(/\sdata-theme\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\sdata-mode\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
    nextAttrs += ` data-theme="${p}" data-mode="${p}"`;
    if (p === 'dark') {
      nextAttrs = ensureDark(nextAttrs);
    } else {
      nextAttrs = nextAttrs.replace(/\bclass\s*=\s*(["'])([^"']*)\1/i, (_m, q: string, cls: string) => {
        const cleaned = cls
          .split(/\s+/)
          .filter((c) => c && c !== 'dark')
          .join(' ');
        return `class=${q}${cleaned}${q}`;
      });
    }
  } else if (themeAttrs.hasDarkClass) {
    nextAttrs = ensureDark(nextAttrs);
  }
  return `${doc.slice(0, htmlMatch.start)}<html${nextAttrs}>${doc.slice(htmlMatch.end)}`;
}

const PROTO_SRCDOC_CACHE_LIMIT = 64;
const MAX_VARIANTS_PER_PROTO_HTML = 6;

interface CachedProtoSrcDocVariant {
  tokensCss: string;
  tweaksKey: string;
  allowExternalAssets: boolean;
  extraVariantKey: string;
  allFontsInlined: boolean;
  fontCacheEpoch: number;
  srcDoc: string;
}

export interface ThumbnailLiveEnvSyncOptions {
  html: string;
  tokensCss?: string;
  tweaks?: DesignTweaks;
  themePolarity?: ThemePolarity;
  viewState?: PrototypeViewState;
  initialStore?: Record<string, unknown>;
  locale?: UiLocale;
  designSystemOverride?: boolean;
}

export function buildThumbnailLiveEnvSyncPayload(
  opts: ThumbnailLiveEnvSyncOptions
): Record<string, unknown> {
  const normTokens = opts.tokensCss || '';
  const dsOverride = Boolean(opts.designSystemOverride);
  const viewState = normalizePrototypeViewState(opts.viewState);
  const locale: UiLocale = opts.locale === 'en' ? 'en' : 'zh';
  const themeAttrs = getHtmlThemeAttributes(opts.tweaks, normTokens, opts.themePolarity, {
    designSystemOverride: dsOverride,
  });
  const safeTokensCss = hoistCssImportsInStyleText(normTokens);
  const designTokensStyleBody = `${safeTokensCss}\n${BASE_TOKEN_ALIASES_CSS}\n${HIDESIGN_FONT_GATE_CSS}\nhtml{height:100%;}body{min-height:100%;}`;
  const tweaksCss =
    opts.tweaks || opts.themePolarity || dsOverride
      ? buildExplicitTweaksCss(
          opts.tweaks || { densityScale: 1, fontMood: 'design-system', darkMode: false },
          normTokens,
          opts.themePolarity,
          { designSystemOverride: dsOverride }
        )
      : '';
  const dsCompatCss = dsOverride
    ? buildPrototypeDesignSystemCompatCss(opts.html || '')
    : '';
  const stateExtraCss = viewState !== 'populated' ? THUMBNAIL_NON_POPULATED_STATE_CSS : '';
  return {
    type: 'HIDESIGN_THUMB_SYNC_ENV',
    locale,
    viewState,
    store:
      opts.initialStore && Object.keys(opts.initialStore).length > 0 ? opts.initialStore : null,
    themeAttrs,
    rawTokensCss: normTokens,
    designTokensStyleBody,
    dsCompatCss,
    tweaksCss,
    stateExtraCss,
  };
}

const protoSrcDocCache = new Map<string, CachedProtoSrcDocVariant[]>();

function serializeThumbnailTweaksKey(tweaks?: DesignTweaks): string {
  if (!tweaks) return '';
  const record = tweaks as unknown as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  let out = '';
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const v = record[k];
    if (v === undefined) continue;
    out += `${k}:${JSON.stringify(v)}|`;
  }
  return out;
}

export interface BuildPrototypeThumbnailSrcDocOptions {
  html: string;
  tokensCss?: string;
  tweaks?: DesignTweaks;
  themePolarity?: ThemePolarity;
  viewState?: PrototypeViewState;
  filePath?: string;
  initialStore?: Record<string, unknown>;
  brandAssets?: readonly WorkspaceBrandAssetRecord[];
  locale?: UiLocale;
  allowExternalAssets?: boolean;
  designSystemOverride?: boolean;
  extraCspOrigins?: readonly string[];
  extraCss?: string;
  renderProfile?: 'live' | 'flow' | 'thumbnail' | 'pdf';
  resourceLock?: Record<string, string>;
  resourceInlineMap?: Readonly<Record<string, import('@hidesign/open-design-kit/preview-runtime').PreInlinedResourceEntry>>;
  /**
   * When explicitly set to `false` (e.g. Multi-Page Flow Canvas cards), skips the `<head>`
   * `data-hd-fonts-loading="1"` body-opacity gate so multi-screen cards paint immediately on
   * Frame 0 while cached parent fonts inject in <5ms and uncached remote fonts swap smoothly.
   */
  awaitInitialFonts?: boolean;
}

/**
 * Builds a sandbox-ready (`sandbox="allow-scripts"`) srcDoc for read-only miniature hosts
 * (Home prototype thumbnails, Stage 3 Multi-Page Flow Canvas cards, and Product Spec dual-polarity frames):
 * - Preserves prototype scripts so dynamic UI/state initializes faithfully.
 * - Rewrites HTML markup ONLY outside `<script>`/`<style>`/`<textarea>`/`<title>`/comments
 *   so author JS expressions (`t <audio.duration`, `<head>` string templates, etc.) are never corrupted.
 * - Prepends base Design System tokens + read-only safety shim BEFORE any author script
 *   (blocking dialogs, media autoplay/detached `new Audio()`/AudioContext, form submits/navigation,
 *   focus-stealing/autofocus, polyfilling opaque-origin storage/cookies/HiDesignStore/HiDesignNav,
 *   and freezing idle timers + CSS animations).
 * - Converts blocking external font CDNs to non-blocking stylesheets and strips `<base>` / meta refresh.
 * - Sets definite `html { height: 100% !important }` + default pre-author `body { min-height: 100% }`
 *   so `body { min-height: 100vh }` / `100dvh` layouts never collapse, and places user tweaks +
 *   layout guard AFTER all author `<style>` blocks (even when `<head>` is absent or `<style>` is in `<body>`).
 * - Memoized in a bounded O(1) LRU cache so tab switches, searches, and offscreen remounts never re-parse 90KB HTML.
 */
export function buildPrototypeThumbnailSrcDoc(opts: BuildPrototypeThumbnailSrcDocOptions): string {
  const rawInput = opts.html || '';
  if (!rawInput.trim()) return '';
  const source =
    opts.brandAssets && opts.brandAssets.length > 0 && rawInput.includes('brand-asset://')
      ? rehydrateBrandAssetUrisInHtml(rawInput, opts.brandAssets)
      : rawInput;

  const normTokens = opts.tokensCss || '';
  const dsOverride = Boolean(opts.designSystemOverride);
  const tweaksKey = `${serializeThumbnailTweaksKey(opts.tweaks)}dsOv:${dsOverride ? '1' : '0'}`;
  const allowExternalAssets = Boolean(opts.allowExternalAssets);
  const viewState = normalizePrototypeViewState(opts.viewState);
  const filePath = (opts.filePath || 'index.html').trim() || 'index.html';
  const locale: UiLocale = opts.locale === 'en' ? 'en' : 'zh';
  const storeKey =
    opts.initialStore && Object.keys(opts.initialStore).length > 0
      ? JSON.stringify(opts.initialStore)
      : '';
  const fontGateModeKey = opts.awaitInitialFonts === false ? 'fg:0' : '';
  const profile = opts.renderProfile || 'thumbnail';
  const lockKey = opts.resourceLock ? JSON.stringify(opts.resourceLock) : '';
  const inlineCountKey = opts.resourceInlineMap ? String(Object.keys(opts.resourceInlineMap).length) : '';
  const extraVariantKey = `${filePath}|${viewState}|${opts.themePolarity || ''}|${locale}|${profile}|${lockKey}|${inlineCountKey}|${
    opts.extraCspOrigins?.join(',') || ''
  }|${opts.extraCss || ''}|${storeKey}${fontGateModeKey ? `|${fontGateModeKey}` : ''}`;

  const curFontEpoch = getSynchronousWebFontCacheEpoch();
  const existingVariants = protoSrcDocCache.get(source);
  if (existingVariants) {
    protoSrcDocCache.delete(source);
    protoSrcDocCache.set(source, existingVariants);
    for (let i = 0; i < existingVariants.length; i += 1) {
      const entry = existingVariants[i];
      if (
        entry.tokensCss === normTokens &&
        entry.tweaksKey === tweaksKey &&
        entry.allowExternalAssets === allowExternalAssets &&
        entry.extraVariantKey === extraVariantKey
      ) {
        if (entry.allFontsInlined || entry.fontCacheEpoch === curFontEpoch) {
          return entry.srcDoc;
        }
        // Font RAM cache warmed up since this entry was built cold -> rebuild once to inline fonts!
        existingVariants.splice(i, 1);
        break;
      }
    }
  }

  let doc = hoistCssImportsInHtmlStyles(
    rewriteHtmlScriptsForSandboxLocation(transformHtmlOutsideRawText(source, sanitizeThumbnailHtmlChunk))
  );
  const origHtmlTagMatch = findFirstMatchOutsideRawText(
    doc,
    /<html\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i
  );
  const origHtmlOpenText = origHtmlTagMatch ? origHtmlTagMatch.text : '';
  const origThemeMatch = origHtmlOpenText.match(/\bdata-theme\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const origThemeAttr = (origThemeMatch?.[1] ?? origThemeMatch?.[2] ?? '').trim();
  const origModeMatch = origHtmlOpenText.match(/\bdata-mode\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const origModeAttr = (origModeMatch?.[1] ?? origModeMatch?.[2] ?? '').trim();
  const origClassMatch = origHtmlOpenText.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const origHasDarkClass = /\bdark\b/.test(origClassMatch?.[1] ?? origClassMatch?.[2] ?? '');

  const stateIsNative = hasNativeThumbnailStateInMarkup(doc, viewState);
  const themeAttrs = getHtmlThemeAttributes(opts.tweaks, opts.tokensCss, opts.themePolarity, {
    designSystemOverride: dsOverride,
  });
  doc = syncThumbnailHtmlTagTheme(doc, themeAttrs, viewState, stateIsNative);
  doc = compilePrototypeResourceMarkup(doc, {
    renderProfile: profile,
    effectiveTheme: themeAttrs.effectivePolarity,
    resourceInlineMap: opts.resourceInlineMap,
    resourceLock: opts.resourceLock,
  });

  const cspMetaTag = buildPrototypeSandboxCspMetaTag({
    allowExternalAssets,
    extraTrustedOrigins: opts.extraCspOrigins,
  });
  const safeTokensCss = hoistCssImportsInStyleText(escapeCssStyleClose(normTokens));
  const explicitTweaks =
    opts.tweaks || opts.themePolarity || dsOverride
      ? escapeCssStyleClose(
          buildExplicitTweaksCss(
            opts.tweaks || { densityScale: 1, fontMood: 'design-system', darkMode: false },
            opts.tokensCss,
            opts.themePolarity,
            { designSystemOverride: dsOverride }
          )
        )
      : '';
  const autoFontResolution = resolveAutoGoogleFontResolution(doc, [explicitTweaks, normTokens]);
  const syncWebFonts = resolveSynchronousWebFontHeadBlock({
    html: doc,
    extraCssList: [explicitTweaks, normTokens],
    extraSampleText: storeKey,
    autoResolution: autoFontResolution,
  });
  if (syncWebFonts?.inlinedHrefs.size || autoFontResolution.aliases.length > 0) {
    doc = upgradeExternalFontLinksOutsideRawHtml(doc, {
      inlinedHrefs: syncWebFonts?.inlinedHrefs,
      requireCorsForAliases: autoFontResolution.aliases.length > 0,
    });
  }
  if (syncWebFonts?.inlinedHrefs.size) {
    doc = stripPreInlinedCssImportsInHtmlStyles(doc, syncWebFonts.inlinedHrefs);
  }
  const autoWebFontLink = resolveAutoGoogleFontLinkTag(doc, [explicitTweaks, normTokens], {
    preInlined: Boolean(
      autoFontResolution.href && syncWebFonts?.inlinedHrefs.has(autoFontResolution.href)
    ),
    preResolved: autoFontResolution,
  });
  const awaitInitialFonts =
    opts.awaitInitialFonts === false
      ? false
      : hasInitialWebFontsToAwait(doc, [explicitTweaks, normTokens], autoWebFontLink);
  const shimScript = buildThumbnailReadonlyShimScript({
    filePath,
    initialStore: opts.initialStore,
    viewState,
    stateIsNative,
    locale,
    awaitInitialFonts,
    initialAliases: autoFontResolution.aliases,
    origThemeAttr,
    origModeAttr,
    origHasDarkClass,
  });
  const hadHtmlOpenTag = Boolean(origHtmlTagMatch);
  const htmlLessThumbAttrScript =
    !hadHtmlOpenTag && (themeAttrs.isOverridingPolarity || themeAttrs.hasDarkClass || dsOverride)
      ? `<script>(function(){var d=document.documentElement;if(!d)return;${
          dsOverride ? "d.setAttribute('data-hidesign-ds-override','true');" : ''
        }${
          themeAttrs.isOverridingPolarity
            ? `d.setAttribute('data-theme',${JSON.stringify(themeAttrs.effectivePolarity)});d.setAttribute('data-mode',${JSON.stringify(themeAttrs.effectivePolarity)});${
                themeAttrs.effectivePolarity === 'dark'
                  ? "d.classList&&d.classList.add('dark');"
                  : "d.classList&&d.classList.remove('dark');"
              }`
            : themeAttrs.hasDarkClass
              ? "d.classList&&d.classList.add('dark');"
              : ''
        }})();</script>`
      : '';
  const dsCompatCss = dsOverride
    ? escapeCssStyleClose(buildPrototypeDesignSystemCompatCss(doc))
    : '';
  const thumbAssetsScript = `<script id="hidesign-assets-bridge">${buildHiDesignAssetsRuntimeJs({
    renderProfile: profile,
    resourceLock: opts.resourceLock,
    resourceInlineMap: opts.resourceInlineMap,
  })}</script>`;
  const baseTokenBlock = [
    cspMetaTag,
    htmlLessThumbAttrScript,
    autoWebFontLink,
    syncWebFonts?.styleTagsHtml || '',
    `<style id="hidesign-design-tokens">${stripPreInlinedCssImportsInStyleText(safeTokensCss, syncWebFonts?.inlinedHrefs)}\n${BASE_TOKEN_ALIASES_CSS}\n${HIDESIGN_FONT_GATE_CSS}\nhtml{height:100%;}body{min-height:100%;}</style>`,
    thumbAssetsScript,
    shimScript,
  ]
    .filter(Boolean)
    .join('\n');
  const stateExtraStyle =
    viewState !== 'populated'
      ? `<style id="hidesign-thumb-state-css">${THUMBNAIL_NON_POPULATED_STATE_CSS}</style>`
      : '';
  const extraCustomStyle = opts.extraCss
    ? `<style id="hidesign-thumb-extra-css">${escapeCssStyleClose(opts.extraCss)}</style>`
    : '';
  const tailBlock = `${dsCompatCss ? `<style id="hidesign-ds-compat">${dsCompatCss}</style>` : ''}${explicitTweaks ? `<style id="hidesign-user-tweaks">${explicitTweaks}</style>` : ''}${THUMBNAIL_LAYOUT_GUARD_STYLE}${stateExtraStyle}${extraCustomStyle}`;

  let hadRealHead = false;
  const headMatch = findFirstMatchOutsideRawText(doc, /<head\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
  if (headMatch) {
    hadRealHead = true;
    doc = `${doc.slice(0, headMatch.end)}\n${baseTokenBlock}${doc.slice(headMatch.end)}`;
  } else {
    const htmlMatch = findFirstMatchOutsideRawText(doc, /<html\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
    if (htmlMatch) {
      doc = `${doc.slice(0, htmlMatch.end)}\n<head>\n${baseTokenBlock}\n</head>${doc.slice(htmlMatch.end)}`;
    } else {
      const doctypeMatch = findFirstMatchOutsideRawText(doc, /<!doctype\b[^>]*>/i);
      if (doctypeMatch && /^\s*$/.test(doc.slice(0, doctypeMatch.start).replace(/<!--[\s\S]*?-->/g, ''))) {
        doc = `${doc.slice(0, doctypeMatch.end)}\n<head>\n${baseTokenBlock}\n</head>${doc.slice(doctypeMatch.end)}`;
      } else {
        doc = `${baseTokenBlock}\n${doc}`;
      }
    }
  }

  const closeHeadMatch = findFirstMatchOutsideRawText(doc, /<\/head\s*>/i);
  const rawSegments = splitHtmlRawBlocks(doc);
  let lastAuthorStyleEnd = -1;
  for (const seg of rawSegments) {
    if (!seg.isRaw) continue;
    if (!/^<style\b/i.test(seg.text)) continue;
    if (
      /^<style\b[^>]*id="hidesign-design-tokens"/i.test(seg.text) ||
      /\bdata-od-sandbox-shim\b/i.test(seg.text)
    ) {
      continue;
    }
    if (hadRealHead && closeHeadMatch && seg.start < closeHeadMatch.start) continue;
    lastAuthorStyleEnd = seg.end;
  }

  let built: string;
  if (lastAuthorStyleEnd >= 0) {
    built = `${doc.slice(0, lastAuthorStyleEnd)}\n${tailBlock}${doc.slice(lastAuthorStyleEnd)}`;
  } else if (closeHeadMatch) {
    built = `${doc.slice(0, closeHeadMatch.start)}${tailBlock}\n${doc.slice(closeHeadMatch.start)}`;
  } else {
    built = `${doc}\n${tailBlock}`;
  }

  const allFontsInlined = !awaitInitialFonts || Boolean(syncWebFonts?.allExternalFontsInlined);
  const postBuildEpoch = getSynchronousWebFontCacheEpoch();
  if (existingVariants) {
    if (existingVariants.length >= MAX_VARIANTS_PER_PROTO_HTML) {
      existingVariants.shift();
    }
    existingVariants.push({
      tokensCss: normTokens,
      tweaksKey,
      allowExternalAssets,
      extraVariantKey,
      allFontsInlined,
      fontCacheEpoch: postBuildEpoch,
      srcDoc: built,
    });
  } else {
    if (protoSrcDocCache.size >= PROTO_SRCDOC_CACHE_LIMIT) {
      const oldestKey = protoSrcDocCache.keys().next().value;
      if (oldestKey !== undefined) protoSrcDocCache.delete(oldestKey);
    }
    protoSrcDocCache.set(source, [
      {
        tokensCss: normTokens,
        tweaksKey,
        allowExternalAssets,
        extraVariantKey,
        allFontsInlined,
        fontCacheEpoch: postBuildEpoch,
        srcDoc: built,
      },
    ]);
  }

  return built;
}

/**
 * Selects the next bounded batch of Design System slugs that have neither been settled in
 * `tokensBySlug` nor are currently in-flight, staying within the `/api/assets?tokens=` cap.
 */
export function selectMissingTokenSlugs(
  projectSlugs: readonly string[],
  tokensBySlug: Record<string, string>,
  inFlightSlugs: ReadonlySet<string>,
  maxBatch = MAX_THUMBNAIL_TOKEN_BATCH
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawSlug of projectSlugs) {
    const slug = rawSlug.trim();
    if (!slug || seen.has(slug)) continue;
    if (Object.prototype.hasOwnProperty.call(tokensBySlug, slug)) continue;
    if (inFlightSlugs.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
    if (out.length >= maxBatch) break;
  }
  return out;
}

/**
 * Merges a batch `/api/assets?tokens=` response into `tokensBySlug`, settling missing/deleted
 * slugs to `''` so they are never refetched in an infinite loop, preserving any more-recent
 * already-settled entries (e.g. from `onUpdated`/`onDeleted`/`fetchDesignSystemBundle`), and
 * returning the exact previous object reference when nothing changed.
 */
export function mergeSettledDesignTokens(
  prev: Record<string, string>,
  requestedSlugs: readonly string[],
  returnedTokens: Record<string, string> | null | undefined
): Record<string, string> {
  if (requestedSlugs.length === 0) return prev;
  let changed = false;
  const next: Record<string, string> = { ...prev };
  for (const rawSlug of requestedSlugs) {
    const slug = rawSlug.trim();
    if (!slug) continue;
    if (Object.prototype.hasOwnProperty.call(next, slug)) continue;
    const css =
      returnedTokens && typeof returnedTokens[slug] === 'string'
        ? returnedTokens[slug]
        : '';
    next[slug] = css;
    changed = true;
  }
  return changed ? next : prev;
}

/* ============================================================================
   Scroll-Aware Bounded Warm LRU Pool for Prototype Thumbnail Iframes
   - Keeps up to `maxWarmIframes` (default 36) rendered thumbnail iframes warm
     in memory so back-and-forth scrolling across typical & medium workspaces
     (up to 36 prototype cards) has ZERO unmounts, ZERO reloads, and ZERO white flashes.
   - Defers mounting newly encountered iframes while scroll velocity exceeds
     `fastVelocityPxPerMs`, cancelling pass-through rows that leave the preload
     band before scrolling settles, and staggering mounts across rAF frames
     (`mountsPerIdleFrame`) so 6+ cards never mount on the same frame.
   - Evicts oldest offscreen (`!intersecting`) iframes in strict LRU order once
     mounted count exceeds `maxWarmIframes` and scrolling has settled.
   ============================================================================ */

export const MAX_WARM_THUMBNAIL_IFRAMES = 36;
export const THUMBNAIL_PRELOAD_ROOT_MARGIN = '900px 0px';
export const THUMBNAIL_VISIBLE_ROOT_MARGIN = '48px 0px';
export const THUMBNAIL_SCROLL_FAST_VELOCITY_PX_PER_MS = 0.22;
export const THUMBNAIL_SCROLL_IDLE_MS = 180;

export interface ThumbnailWarmPoolSlotCallbacks {
  onMount: () => void;
  onEvict: () => void;
}

export interface ThumbnailWarmPoolOptions {
  maxWarmIframes?: number;
  initialImmediateBudget?: number;
  mountsPerIdleFrame?: number;
  slowScrollFrameStride?: number;
  fastVelocityPxPerMs?: number;
  scrollIdleMs?: number;
  now?: () => number;
  requestFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

interface InternalPoolSlot {
  id: string;
  callbacks: ThumbnailWarmPoolSlotCallbacks;
  mounted: boolean;
  intersecting: boolean;
  visible: boolean;
  queued: boolean;
  lastOffscreenSeq: number;
}

export interface ThumbnailWarmPool {
  register: (id: string, callbacks: ThumbnailWarmPoolSlotCallbacks) => void;
  unregister: (id: string) => void;
  setIntersecting: (id: string, isIntersecting: boolean) => void;
  setVisible: (id: string, isVisible: boolean) => void;
  notifyScrollPosition: (scrollTop: number) => void;
  resetScrollState: (scrollTop?: number) => void;
  getStats: () => {
    registeredCount: number;
    mountedCount: number;
    queuedCount: number;
    scrollState: 'idle' | 'slow' | 'fast';
  };
  dispose: () => void;
}

export function createThumbnailWarmPool(opts: ThumbnailWarmPoolOptions = {}): ThumbnailWarmPool {
  const maxWarmIframes = Math.max(1, opts.maxWarmIframes ?? MAX_WARM_THUMBNAIL_IFRAMES);
  const initialImmediateBudget = Math.max(0, opts.initialImmediateBudget ?? 0);
  const mountsPerIdleFrame = Math.max(1, opts.mountsPerIdleFrame ?? 1);
  const slowScrollFrameStride = Math.max(1, opts.slowScrollFrameStride ?? 6);
  const fastVelocityPxPerMs = opts.fastVelocityPxPerMs ?? THUMBNAIL_SCROLL_FAST_VELOCITY_PX_PER_MS;
  const scrollIdleMs = Math.max(16, opts.scrollIdleMs ?? THUMBNAIL_SCROLL_IDLE_MS);

  const nowFn =
    opts.now ??
    (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const reqFrame =
    opts.requestFrame ??
    ((cb: () => void) =>
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(() => cb())
        : (setTimeout(cb, 16) as unknown as number));
  const cancelFrameFn =
    opts.cancelFrame ??
    ((id: number) => {
      if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(id);
      } else {
        clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
      }
    });
  const setTimerFn = opts.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimerFn = opts.clearTimer ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));

  const slots = new Map<string, InternalPoolSlot>();
  const mountQueue: string[] = [];
  let mountedCount = 0;
  let seq = 0;
  let immediateBurstUsed = 0;
  let immediateBurstResetQueued = false;

  let scrollState: 'idle' | 'slow' | 'fast' = 'idle';
  let lastScrollTop: number | null = null;
  let lastScrollAt = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let drainRafId = 0;
  let slowStrideCounter = 0;
  let slowSampleStreak = 0;
  let anyVisibleTracked = false;

  const cancelDrainRaf = () => {
    if (drainRafId) {
      cancelFrameFn(drainRafId);
      drainRafId = 0;
    }
  };

  const cancelIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimerFn(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleImmediateBurstReset = () => {
    if (immediateBurstResetQueued) return;
    immediateBurstResetQueued = true;
    queueMicrotask(() => {
      immediateBurstResetQueued = false;
      immediateBurstUsed = 0;
    });
  };

  const removeFromQueue = (id: string) => {
    const idx = mountQueue.indexOf(id);
    if (idx >= 0) mountQueue.splice(idx, 1);
  };

  const popNextQueuedSlot = (): InternalPoolSlot | null => {
    if (anyVisibleTracked) {
      for (let i = 0; i < mountQueue.length; i += 1) {
        const candidate = slots.get(mountQueue[i]);
        if (candidate && !candidate.mounted && candidate.intersecting && candidate.visible) {
          mountQueue.splice(i, 1);
          candidate.queued = false;
          return candidate;
        }
      }
    }
    while (mountQueue.length > 0) {
      const nextId = mountQueue.shift()!;
      const slot = slots.get(nextId);
      if (!slot) continue;
      slot.queued = false;
      if (slot.mounted || !slot.intersecting) continue;
      return slot;
    }
    return null;
  };

  const evictExcessOffscreen = (forceCap = maxWarmIframes) => {
    if (mountedCount <= forceCap) return;
    const candidates: InternalPoolSlot[] = [];
    for (const slot of slots.values()) {
      if (slot.mounted && !slot.intersecting && !slot.visible) {
        candidates.push(slot);
      }
    }
    if (candidates.length === 0) return;
    candidates.sort((a, b) => a.lastOffscreenSeq - b.lastOffscreenSeq);
    for (let i = 0; i < candidates.length && mountedCount > forceCap; i += 1) {
      const victim = candidates[i];
      victim.mounted = false;
      mountedCount = Math.max(0, mountedCount - 1);
      victim.callbacks.onEvict();
    }
  };

  const mountSlotNow = (slot: InternalPoolSlot) => {
    if (slot.mounted || !slot.intersecting) return;
    slot.queued = false;
    slot.mounted = true;
    mountedCount += 1;
    slot.callbacks.onMount();
  };

  const scheduleDrain = () => {
    if (drainRafId || mountQueue.length === 0 || scrollState === 'fast') return;
    drainRafId = reqFrame(() => {
      drainRafId = 0;
      if (scrollState === 'fast') return;

      let budget = mountsPerIdleFrame;
      if (scrollState === 'slow') {
        slowStrideCounter += 1;
        if (slowStrideCounter < slowScrollFrameStride) {
          scheduleDrain();
          return;
        }
        slowStrideCounter = 0;
        budget = 1;
      }

      let mountedThisFrame = 0;
      while (mountQueue.length > 0 && mountedThisFrame < budget) {
        const slot = popNextQueuedSlot();
        if (!slot) break;
        mountSlotNow(slot);
        mountedThisFrame += 1;
      }

      if (scrollState === 'idle') {
        evictExcessOffscreen(maxWarmIframes);
      } else if (mountedCount > maxWarmIframes + 8) {
        evictExcessOffscreen(maxWarmIframes + 4);
      }

      if (mountQueue.length > 0 && (scrollState as 'idle' | 'slow' | 'fast') !== 'fast') {
        scheduleDrain();
      }
    });
  };

  const enqueueSlot = (slot: InternalPoolSlot) => {
    if (slot.mounted || slot.queued) return;
    slot.queued = true;
    mountQueue.push(slot.id);
    scheduleDrain();
  };

  return {
    register(id, callbacks) {
      const existing = slots.get(id);
      if (existing) {
        existing.callbacks = callbacks;
        return;
      }
      slots.set(id, {
        id,
        callbacks,
        mounted: false,
        intersecting: false,
        visible: false,
        queued: false,
        lastOffscreenSeq: 0,
      });
    },

    unregister(id) {
      const slot = slots.get(id);
      if (!slot) return;
      if (slot.mounted) {
        mountedCount = Math.max(0, mountedCount - 1);
      }
      if (slot.queued) {
        slot.queued = false;
        removeFromQueue(id);
      }
      slots.delete(id);
      if (slots.size === 0) {
        cancelDrainRaf();
        cancelIdleTimer();
        mountQueue.length = 0;
        scrollState = 'idle';
        immediateBurstUsed = 0;
        slowSampleStreak = 0;
        anyVisibleTracked = false;
      }
    },

    setVisible(id, isVisible) {
      const slot = slots.get(id);
      if (!slot) return;
      anyVisibleTracked = true;
      slot.visible = isVisible;
      if (isVisible && slot.queued) {
        scheduleDrain();
      }
    },

    setIntersecting(id, isIntersecting) {
      const slot = slots.get(id);
      if (!slot) return;
      const wasIntersecting = slot.intersecting;
      slot.intersecting = isIntersecting;

      if (isIntersecting) {
        if (slot.mounted) return;
        // Immediate synchronous first-paint path when configured (skips offscreen preload cards when visibility is tracked)
        if (
          scrollState === 'idle' &&
          mountedCount < initialImmediateBudget &&
          immediateBurstUsed < initialImmediateBudget &&
          (!anyVisibleTracked || slot.visible)
        ) {
          immediateBurstUsed += 1;
          scheduleImmediateBurstReset();
          mountSlotNow(slot);
          evictExcessOffscreen(maxWarmIframes);
          return;
        }
        enqueueSlot(slot);
      } else {
        slot.visible = false;
        if (wasIntersecting) {
          slot.lastOffscreenSeq = ++seq;
        }
        if (slot.queued) {
          slot.queued = false;
          removeFromQueue(id);
        }
        if (slot.mounted) {
          if (scrollState === 'idle') {
            evictExcessOffscreen(maxWarmIframes);
          } else if (mountedCount > maxWarmIframes + 12) {
            // Hard safety ceiling during ultra-long continuous sweeps across 100+ projects
            evictExcessOffscreen(maxWarmIframes + 6);
          }
        }
      }
    },

    notifyScrollPosition(scrollTop) {
      const ts = nowFn();
      if (lastScrollTop === null) {
        lastScrollTop = scrollTop;
        lastScrollAt = ts;
        if (scrollState === 'idle') {
          scrollState = 'slow';
          slowSampleStreak = 0;
          scheduleDrain();
        }
      } else if (scrollState === 'idle') {
        const dt = Math.max(16, Math.min(64, ts - lastScrollAt || 16));
        const firstFrameVelocity = Math.abs(scrollTop - lastScrollTop) / dt;
        scrollState = firstFrameVelocity > fastVelocityPxPerMs ? 'fast' : 'slow';
        slowSampleStreak = 0;
        if (scrollState === 'fast') {
          cancelDrainRaf();
        } else {
          scheduleDrain();
        }
        lastScrollTop = scrollTop;
        lastScrollAt = ts;
      } else {
        const dt = Math.max(1, ts - lastScrollAt);
        const dy = Math.abs(scrollTop - lastScrollTop);
        const velocity = dy / dt;
        if (velocity > fastVelocityPxPerMs) {
          scrollState = 'fast';
          slowSampleStreak = 0;
          cancelDrainRaf();
        } else if (scrollState !== 'fast') {
          scrollState = 'slow';
          scheduleDrain();
        } else {
          slowSampleStreak += 1;
          if (slowSampleStreak >= 6) {
            scrollState = 'slow';
            slowSampleStreak = 0;
            scheduleDrain();
          }
        }
        lastScrollTop = scrollTop;
        lastScrollAt = ts;
      }

      cancelIdleTimer();
      idleTimer = setTimerFn(() => {
        idleTimer = null;
        scrollState = 'idle';
        slowStrideCounter = 0;
        slowSampleStreak = 0;
        evictExcessOffscreen(maxWarmIframes);
        scheduleDrain();
      }, scrollIdleMs);
    },

    resetScrollState(scrollTop) {
      cancelIdleTimer();
      scrollState = 'idle';
      slowStrideCounter = 0;
      slowSampleStreak = 0;
      lastScrollTop = typeof scrollTop === 'number' ? scrollTop : null;
      lastScrollAt = nowFn();
      evictExcessOffscreen(maxWarmIframes);
      scheduleDrain();
    },

    getStats() {
      return {
        registeredCount: slots.size,
        mountedCount,
        queuedCount: mountQueue.length,
        scrollState,
      };
    },

    dispose() {
      cancelDrainRaf();
      cancelIdleTimer();
      mountQueue.length = 0;
      slots.clear();
      mountedCount = 0;
      scrollState = 'idle';
      lastScrollTop = null;
      immediateBurstUsed = 0;
      slowSampleStreak = 0;
      anyVisibleTracked = false;
    },
  };
}
