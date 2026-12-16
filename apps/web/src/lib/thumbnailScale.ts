import {
  computeUnifiedSketchViewBox,
  countSemanticSketchElementsFromArray,
  extractLiveSketchElements,
  extractNormalizedSketchItemsRaw,
  getHtmlThemeAttributes,
  sanitizeExcalidrawSceneJson,
  type DesignTweaks,
  type NormalizedSketchItem,
  type StageMode,
} from '@hidesign/shared';
import {
  BASE_TOKEN_ALIASES_CSS,
  buildExplicitTweaksCss,
  DECLARATIVE_STATE_DEFAULT_CSS,
} from './exporters';
import { makeExternalFontLinksNonBlocking } from './versionPreviewDoc';
import {
  buildOpaqueOriginBrowserApiShimsJs,
  rewriteHtmlScriptsForSandboxLocation,
} from '@hidesign/open-design-kit/edit-mode';

export const THUMBNAIL_VIRTUAL_WIDTH = 1280;
export const THUMBNAIL_MIN_VIRTUAL_HEIGHT = 720;
export const MAX_THUMBNAIL_TOKEN_BATCH = 20;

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

/**
 * Builds a high-fidelity lightweight SVG wireframe preview directly from a project's persisted
 * Excalidraw scene using the exact same semantic extractor & viewBox geometry as Version Studio.
 */
export function buildSketchThumbnailPreview(sketchSceneJson?: string): SketchThumbPreview | null {
  const cleanedJson = sanitizeExcalidrawSceneJson(sketchSceneJson).json;
  const shapes = extractNormalizedSketchItemsRaw(cleanedJson);
  if (shapes.length === 0) return null;

  const live = extractLiveSketchElements(cleanedJson);
  return {
    viewBox: computeUnifiedSketchViewBox(shapes),
    elementCount: countSemanticSketchElementsFromArray(live),
    shapes,
  };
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

const THUMBNAIL_READONLY_SHIM_SCRIPT = `<script data-hidesign-thumb-shim="true">
(function(){
  try {
    function makeMemStorage(){
      var store = Object.create(null);
      return {
        getItem: function(k){ k = String(k); return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
        setItem: function(k, v){ store[String(k)] = String(v); },
        removeItem: function(k){ delete store[String(k)]; },
        clear: function(){ store = Object.create(null); },
        key: function(i){ return Object.keys(store)[i] || null; },
        get length(){ return Object.keys(store).length; }
      };
    }
    ['localStorage', 'sessionStorage'].forEach(function(name){
      try {
        var s = window[name];
        if (s) s.getItem('__hd_thumb_probe__');
      } catch (e) {
        try {
          Object.defineProperty(window, name, { configurable: true, value: makeMemStorage() });
        } catch (_) {}
      }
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
      var thumbLocProxy = {
        href: 'https://hidesign.local/index.html',
        search: '',
        hash: '',
        pathname: '/index.html',
        protocol: 'https:',
        host: 'hidesign.local',
        hostname: 'hidesign.local',
        port: '',
        origin: 'https://hidesign.local',
        assign: function(){},
        replace: function(){},
        reload: function(){},
        toString: function(){ return 'https://hidesign.local/index.html'; }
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
        getCurrentScreen: function(){ return 'index.html'; },
        getQuery: function(){ return ''; },
        getParams: function(){ return {}; },
        getHash: function(){ return ''; }
      };
    }
    if (!window.HiDesignStore) {
      var thumbMemStore = Object.create(null);
      var thumbListeners = [];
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

  document.addEventListener('DOMContentLoaded', silenceMedia, { once: true });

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
    }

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

    origSetTimeout(freezeIdleTimers, 2200);
    window.addEventListener('load', function(){
      silenceMedia();
      origSetTimeout(freezeIdleTimers, 600);
    }, { once: true });
  } catch (e) {}
})();
</script>`;

const THUMBNAIL_LAYOUT_GUARD_STYLE =
  `<style id="hidesign-thumb-layout">html{width:100%!important;height:100%!important;overflow:hidden!important;pointer-events:none!important;user-select:none!important;}body{width:100%!important;overflow:hidden!important;pointer-events:none!important;user-select:none!important;}html[data-theme="dark"]{color-scheme:dark;}html[data-theme="light"]{color-scheme:light;}\n${DECLARATIVE_STATE_DEFAULT_CSS}</style>`;

function syncThumbnailHtmlTagTheme(
  doc: string,
  themeAttrs: ReturnType<typeof getHtmlThemeAttributes>
): string {
  if (!themeAttrs.isOverridingPolarity && !themeAttrs.hasDarkClass) return doc;
  const htmlMatch = findFirstMatchOutsideRawText(doc, /<html\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
  if (!htmlMatch) return doc;
  const openTag = htmlMatch.text;
  const attrsStart = openTag.toLowerCase().indexOf('<html') + 5;
  const rawAttrs = openTag.slice(attrsStart, -1);
  let nextAttrs = rawAttrs;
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

/**
 * Builds a sandbox-ready (`sandbox="allow-scripts"`) srcDoc for Home prototype thumbnails:
 * - Preserves prototype scripts so dynamic UI/state initializes faithfully.
 * - Rewrites HTML markup ONLY outside `<script>`/`<style>`/`<textarea>`/`<title>`/comments
 *   so author JS expressions (`t <audio.duration`, `<head>` string templates, etc.) are never corrupted.
 * - Prepends base Design System tokens + read-only safety shim BEFORE any author script
 *   (blocking dialogs, media autoplay/detached `new Audio()`/AudioContext, form submits/navigation,
 *   focus-stealing/autofocus, polyfilling opaque-origin storage/cookies, and freezing idle timers).
 * - Converts blocking external font CDNs to non-blocking stylesheets and strips `<base>` / meta refresh.
 * - Sets definite `html { height: 100% !important }` + default pre-author `body { min-height: 100% }`
 *   so `body { min-height: 100vh }` / `100dvh` layouts never collapse, and places user tweaks +
 *   layout guard AFTER all author `<style>` blocks (even when `<head>` is absent or `<style>` is in `<body>`).
 */
export function buildPrototypeThumbnailSrcDoc(opts: {
  html: string;
  tokensCss?: string;
  tweaks?: DesignTweaks;
}): string {
  const source = opts.html || '';
  if (!source.trim()) return '';

  let doc = rewriteHtmlScriptsForSandboxLocation(
    transformHtmlOutsideRawText(source, sanitizeThumbnailHtmlChunk)
  );
  const themeAttrs = getHtmlThemeAttributes(opts.tweaks, opts.tokensCss);
  doc = syncThumbnailHtmlTagTheme(doc, themeAttrs);

  const safeTokensCss = escapeCssStyleClose(opts.tokensCss || '');
  const baseTokenBlock = `<style id="hidesign-design-tokens">${safeTokensCss}\n${BASE_TOKEN_ALIASES_CSS}\nhtml{height:100%;}body{min-height:100%;}</style>\n${THUMBNAIL_READONLY_SHIM_SCRIPT}`;
  const explicitTweaks = opts.tweaks
    ? escapeCssStyleClose(buildExplicitTweaksCss(opts.tweaks, opts.tokensCss))
    : '';
  const tailBlock = `${explicitTweaks ? `<style id="hidesign-user-tweaks">${explicitTweaks}</style>` : ''}${THUMBNAIL_LAYOUT_GUARD_STYLE}`;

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
    if (/^<style\b[^>]*id="hidesign-design-tokens"/i.test(seg.text)) continue;
    if (hadRealHead && closeHeadMatch && seg.start < closeHeadMatch.start) continue;
    lastAuthorStyleEnd = seg.end;
  }

  if (lastAuthorStyleEnd >= 0) {
    return `${doc.slice(0, lastAuthorStyleEnd)}\n${tailBlock}${doc.slice(lastAuthorStyleEnd)}`;
  }
  if (closeHeadMatch) {
    return `${doc.slice(0, closeHeadMatch.start)}${tailBlock}\n${doc.slice(closeHeadMatch.start)}`;
  }
  return `${doc}\n${tailBlock}`;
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
