import {
  buildExplicitTweaksCss as sharedBuildExplicitTweaksCss,
  buildExplicitTweaksVars,
  buildPrototypeDesignSystemCompatCss,
  getHtmlThemeAttributes,
  isPrototypeDesignSystemOverridden,
  normalizeProjectScreens,
  resolveEntryScreenFilePath,
  type BuildExplicitTweaksOptions,
  type DesignTweaks,
  type ProjectRecord,
  type ThemePolarity,
  type UiLocale,
} from '@hidesign/shared';
import {
  buildHiDesignAssetsRuntimeJs,
  buildOpaqueOriginBrowserApiShimsJs,
  buildRuntimeDynamicWebFontLoaderJs,
  compilePrototypeResourceMarkup,
  hasInitialWebFontsToAwait,
  HIDESIGN_DECLARATIVE_STATE_CORE_CSS,
  HIDESIGN_FONT_GATE_CSS,
  hoistCssImportsInHtmlStyles,
  hoistCssImportsInStyleText,
  injectReadOnlyPreviewBridges as injectHiDesignPreviewBridges,
  resolveAutoGoogleFontLinkTag,
  resolveAutoGoogleFontResolution,
  resolveAutoGoogleFontsHref,
  type PreInlinedResourceEntry,
} from '@hidesign/open-design-kit/preview-runtime';

/**
 * Minimal, zero-dependency CRC32 + STORE ZIP archive builder for cloud SaaS project exports.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface BuildZipArchiveOptions {
  /**
   * Optional raw DEFLATE compressor (e.g. Node `zlib.deflateRawSync`) for server-side exports.
   * When provided and compressed output is smaller than raw bytes, writes ZIP method 8 (DEFLATE);
   * otherwise falls back cleanly to method 0 (STORE) for full browser/isomorphic compatibility.
   */
  deflateRaw?: (data: Uint8Array) => Uint8Array;
}

export function buildZipArchive(
  entries: Array<{ name: string; content: string | Uint8Array }>,
  options?: BuildZipArchiveOptions
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const rawBytes =
      typeof entry.content === 'string'
        ? encoder.encode(entry.content)
        : entry.content;
    const crc = crc32(rawBytes);

    let payloadBytes: Uint8Array = rawBytes;
    let compressionMethod = 0; // STORE
    if (options?.deflateRaw && rawBytes.length > 0) {
      try {
        const deflated = options.deflateRaw(rawBytes);
        if (deflated && deflated.length < rawBytes.length) {
          payloadBytes = deflated;
          compressionMethod = 8; // DEFLATE
        }
      } catch {
        // Fallback to STORE if compressor fails
      }
    }

    const local = new Uint8Array(30 + nameBytes.length + payloadBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 flag
    lv.setUint16(8, compressionMethod, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payloadBytes.length, true);
    lv.setUint32(22, rawBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    local.set(payloadBytes, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, compressionMethod, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payloadBytes.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const out = new Uint8Array(offset + centralSize + eocd.length);
  let cursor = 0;
  for (const p of localParts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  for (const p of centralParts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  out.set(eocd, cursor);
  return out;
}

export const BASE_TOKEN_ALIASES_CSS =
  ':root { --ink: var(--fg, #141413); --radius: var(--radius-md, 6px); --font: var(--font-body); --font-sans: var(--font-body); --font-heading: var(--font-display); --mono: var(--font-mono); }';

export const DECLARATIVE_STATE_DEFAULT_CSS = HIDESIGN_DECLARATIVE_STATE_CORE_CSS.trim();

/**
 * Emits CSS variable overrides ONLY for explicitly customized user Tweaks / Theme Polarity
 * so default settings never clobber a prototype's own `:root` theme, palette, or border radius.
 */
export function buildExplicitTweaksCss(
  tweaks: DesignTweaks,
  tokensCss?: string,
  overridePolarity?: ThemePolarity,
  options?: BuildExplicitTweaksOptions
): string {
  return sharedBuildExplicitTweaksCss(tweaks, tokensCss, overridePolarity, options);
}

const OFFLINE_MULTI_PAGE_NAV_SCRIPT_TEMPLATE = `<script id="hidesign-offline-nav">(function(){
  __HD_STANDALONE_FONT_LOADER_PLACEHOLDER__
  try {
    function makeMemStorage(){
      var store = Object.create(null);
      return {
        getItem: function(k){ k = String(k); return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
        setItem: function(k, v){ store[String(k)] = String(v); },
        removeItem: function(k){ delete store[String(k)]; },
        clear: function(){ store = Object.create(null); },
        key: function(i){ var ks = Object.keys(store); return (i >= 0 && i < ks.length) ? ks[i] : null; },
        get length(){ return Object.keys(store).length; }
      };
    }
    ['localStorage', 'sessionStorage'].forEach(function(name){
      var ok = false;
      try { var s = window[name]; if (s) { s.getItem('__hd_probe__'); ok = true; } } catch(e){ ok = false; }
      if (!ok) {
        try { Object.defineProperty(window, name, { configurable: true, enumerable: true, value: makeMemStorage() }); } catch(_){}
      }
    });
    try { void document.cookie; } catch(e) {
      try {
        var memCookies = Object.create(null);
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          get: function(){ return Object.keys(memCookies).map(function(k){ return memCookies[k]; }).join('; '); },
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
      } catch(_){}
    }
    ${buildOpaqueOriginBrowserApiShimsJs()}
    if (window.history) {
      var p = history.pushState, r = history.replaceState;
      if (p) history.pushState = function(){ try { return p.apply(history, arguments); } catch(e){} };
      if (r) history.replaceState = function(){ try { return r.apply(history, arguments); } catch(e){} };
    }
  } catch(e){}

  function parseOfflineTarget(raw) {
    var s = String(raw || '').trim();
    s = s.replace(/^https?:\\/\\/hidesign\\.local\\//i, '');
    if (!s || s.charAt(0) === '#' || /^(?:[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(s)) return null;
    var hash = '', query = '';
    var hi = s.indexOf('#');
    if (hi >= 0) { hash = s.slice(hi); s = s.slice(0, hi); }
    var qi = s.indexOf('?');
    if (qi >= 0) { query = s.slice(qi); s = s.slice(0, qi); }
    var clean = s.trim();
    while (clean.indexOf('./') === 0 || clean.indexOf('/') === 0) {
      clean = clean.indexOf('./') === 0 ? clean.slice(2) : clean.slice(1);
    }
    if (!clean || clean.indexOf('..') >= 0) return null;
    if (/\\.htm$/i.test(clean)) clean = clean.slice(0, -4) + '.html';
    else if (!/\\.html$/i.test(clean)) {
      if (/\\.[a-z0-9]{1,8}$/i.test(clean)) return null;
      clean += '.html';
    }
    return { targetScreen: clean, query: query, hash: hash };
  }

  function normalizeOfflineTarget(raw) {
    var parsed = parseOfflineTarget(raw);
    return parsed ? ('./' + parsed.targetScreen + parsed.query + parsed.hash) : null;
  }

  // Offline HiDesignNav & HiDesignStore shims (using sessionStorage when running standalone)
  var STORE_KEY = '__hidesign_offline_store__';
  var memStore = {};
  function readStore() {
    try {
      var raw = window.sessionStorage && window.sessionStorage.getItem(STORE_KEY);
      return raw ? JSON.parse(raw) : Object.assign({}, memStore);
    } catch (e) { return Object.assign({}, memStore); }
  }
  function writeStore(next) {
    memStore = Object.assign({}, next);
    try {
      if (window.sessionStorage) window.sessionStorage.setItem(STORE_KEY, JSON.stringify(memStore));
    } catch (e) {}
  }

  if (!window.HiDesignNav) {
    window.HiDesignNav = {
      go: function(target, params) {
        var href = normalizeOfflineTarget(target);
        if (!href) return false;
        if (params && typeof params === 'object') {
          var qs = Object.keys(params)
            .filter(function(k){ return params[k] !== undefined && params[k] !== null && params[k] !== ''; })
            .map(function(k){ return encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])); })
            .join('&');
          if (qs) {
            var hashIdx = href.indexOf('#');
            var h = hashIdx >= 0 ? href.slice(hashIdx) : '';
            var base = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
            href = base + (base.indexOf('?') >= 0 ? '&' : '?') + qs + h;
          }
        }
        window.location.href = href;
        return true;
      },
      back: function(){ try { window.history.back(); } catch(e){} },
      forward: function(){ try { window.history.forward(); } catch(e){} },
      getCurrentScreen: function(){ return (window.location.pathname.split('/').pop() || 'index.html'); },
      getQuery: function(){ return window.location.search || ''; },
      getParams: function(){
        var out = {};
        try {
          new URLSearchParams(window.location.search || '').forEach(function(v, k){ out[k] = v; });
        } catch(e){}
        return out;
      },
      getHash: function(){ return window.location.hash || ''; }
    };
  }

  if (!window.HiDesignStore) {
    var subs = [];
    window.HiDesignStore = {
      get: function(k, fb){ var s = readStore(); return Object.prototype.hasOwnProperty.call(s, k) && s[k] !== undefined ? s[k] : fb; },
      set: function(k, v){
        if (!k) return;
        var sk = String(k);
        var s = readStore();
        if (v === undefined) delete s[sk];
        else s[sk] = v;
        writeStore(s);
        subs.forEach(function(fn){ try{ fn(s, sk); }catch(e){} });
      },
      remove: function(k){
        if (!k) return;
        var sk = String(k);
        var s = readStore();
        delete s[sk];
        writeStore(s);
        subs.forEach(function(fn){ try{ fn(s, sk); }catch(e){} });
      },
      getAll: function(){ return readStore(); },
      clear: function(){ writeStore({}); subs.forEach(function(fn){ try{ fn({}, '*'); }catch(e){} }); },
      subscribe: function(fn){ if (typeof fn !== 'function') return function(){}; subs.push(fn); return function(){ var i = subs.indexOf(fn); if (i >= 0) subs.splice(i, 1); }; }
    };
  }

  document.addEventListener('click', function(e){
    var el = e.target && e.target.closest ? e.target.closest('[data-nav-target]') : null;
    if (el) {
      var parsedNav = parseOfflineTarget(el.getAttribute('data-nav-target'));
      if (parsedNav) {
        var navQuery = parsedNav.query || '';
        var navHash = parsedNav.hash || '';
        if (!navQuery || !navHash) {
          var hostAnchor = (typeof el.getAttribute === 'function' && el.getAttribute('href'))
            ? el
            : (e.target && e.target.closest ? e.target.closest('a[href]') : null) ||
              (el.closest ? el.closest('a[href]') : null) ||
              (el.querySelector ? el.querySelector('a[href]') : null);
          if (hostAnchor && typeof hostAnchor.getAttribute === 'function') {
            var parsedHost = parseOfflineTarget(hostAnchor.getAttribute('href'));
            if (parsedHost && parsedHost.targetScreen === parsedNav.targetScreen) {
              if (!navQuery && parsedHost.query) navQuery = parsedHost.query;
              if (!navHash && parsedHost.hash) navHash = parsedHost.hash;
            }
          }
        }
        e.preventDefault();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
        window.location.href = './' + parsedNav.targetScreen + navQuery + navHash;
      }
      return;
    }
    var anchor = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (anchor) {
      var rawHref = (anchor.getAttribute('href') || '').trim();
      if (/^\\/.+\\.html?(?:[?#]|$)/i.test(rawHref)) {
        var relHref = normalizeOfflineTarget(rawHref);
        if (relHref) {
          e.preventDefault();
          window.location.href = relHref;
        }
      }
    }
  }, true);
})();</script>`;

function syncExportedHtmlTagTheme(
  html: string,
  themeAttrs: ReturnType<typeof getHtmlThemeAttributes>
): string {
  if (!/<html[^>]*>/i.test(html)) return html;
  if (!themeAttrs.isOverridingPolarity && !themeAttrs.hasDarkClass) return html;
  return html.replace(/<html([^>]*)>/i, (_m, attrs: string) => {
    let nextAttrs = attrs.replace(/\sdata-hidesign-ds-override\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
    if (themeAttrs.designSystemOverride) {
      nextAttrs += ' data-hidesign-ds-override="true"';
    }
    const ensureDark = (raw: string): string => {
      if (/\bclass\s*=\s*"([^"]*)"/i.test(raw)) {
        return raw.replace(/\bclass\s*=\s*"([^"]*)"/i, (_cm, cls: string) =>
          /\bdark\b/.test(cls) ? `class="${cls}"` : `class="${cls} dark"`
        );
      }
      if (/\bclass\s*=\s*'([^']*)'/i.test(raw)) {
        return raw.replace(/\bclass\s*=\s*'([^']*)'/i, (_cm, cls: string) =>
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
        nextAttrs = nextAttrs.replace(/\bclass\s*=\s*(["'])([^"']*)\1/i, (_cm, q: string, cls: string) => {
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
    return `<html${nextAttrs}>`;
  });
}

export interface StandaloneInlinedHtmlOptions extends BuildExplicitTweaksOptions {
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  resourceLock?: Record<string, string>;
}

export function buildStandaloneInlinedHtml(
  html: string,
  tokensCss: string,
  tweaks: DesignTweaks,
  options?: StandaloneInlinedHtmlOptions
): string {
  const safeTokens = hoistCssImportsInStyleText(tokensCss.replace(/<\/(style)/gi, '<\\/$1'));
  const compatCss = options?.designSystemOverride
    ? buildPrototypeDesignSystemCompatCss(html).replace(/<\/(style)/gi, '<\\/$1')
    : '';
  const compatBlock = compatCss
    ? `<style id="hidesign-ds-compat">\n${compatCss}\n</style>`
    : '';
  const explicitTweaks = buildExplicitTweaksCss(tweaks, tokensCss, undefined, options).replace(
    /<\/(style)/gi,
    '<\\/$1'
  );
  const tweaksBlock = [
    compatBlock,
    explicitTweaks ? `<style id="hidesign-user-tweaks">\n${explicitTweaks}\n</style>` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const themeAttrs = getHtmlThemeAttributes(tweaks, tokensCss, undefined, options);

  let out = compilePrototypeResourceMarkup(
    hoistCssImportsInHtmlStyles(syncExportedHtmlTagTheme(html, themeAttrs)).replace(
      /<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi,
      (full, attrs: string) => {
        if (!/\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)/i.test(attrs)) return full;
        if (
          !/\bhref\s*=\s*["']?https?:\/\/(?:fonts\.googleapis\.com|fonts\.bunny\.net|use\.typekit\.net|fonts\.font\.im)\b/i.test(
            attrs
          )
        ) {
          return full;
        }
        if (/\bcrossorigin\b/i.test(attrs)) return full;
        const trimmed = attrs.replace(/\s*\/\s*$/, '');
        const selfClosing = /\/\s*$/.test(attrs) ? ' /' : '';
        return `<link${trimmed} crossorigin="anonymous"${selfClosing}>`;
      }
    ),
    {
      renderProfile: 'live',
      effectiveTheme: themeAttrs.effectivePolarity,
      resourceInlineMap: options?.resourceInlineMap,
      resourceLock: options?.resourceLock,
    }
  );
  const autoFontResolution = resolveAutoGoogleFontResolution(out, [explicitTweaks, tokensCss]);
  const autoFontLink = resolveAutoGoogleFontLinkTag(out, [explicitTweaks, tokensCss], {
    includeSandboxShimAttr: false,
  });
  const awaitInitialFonts = hasInitialWebFontsToAwait(
    out,
    [explicitTweaks, tokensCss],
    autoFontLink
  );
  const standaloneAssetsRuntime =
    html.includes('res://') ||
    (options?.resourceInlineMap && Object.keys(options.resourceInlineMap).length > 0)
      ? `${buildHiDesignAssetsRuntimeJs({
          renderProfile: 'live',
          resourceLock: options?.resourceLock,
          resourceInlineMap: options?.resourceInlineMap,
        })}\n  `
      : '';
  const offlineNavScript = OFFLINE_MULTI_PAGE_NAV_SCRIPT_TEMPLATE.replace(
    '__HD_STANDALONE_FONT_LOADER_PLACEHOLDER__',
    () =>
      `${standaloneAssetsRuntime}${buildRuntimeDynamicWebFontLoaderJs({
        includeSandboxShimAttr: false,
        awaitInitialFonts,
        initialAliases: autoFontResolution.aliases,
      })}`
  );
  const htmlLessExportAttrScript =
    !/<html\b[^>]*>/i.test(out) &&
    (themeAttrs.isOverridingPolarity || themeAttrs.hasDarkClass || themeAttrs.designSystemOverride)
      ? `<script>(function(){var d=document.documentElement;if(!d)return;${
          themeAttrs.designSystemOverride ? "d.setAttribute('data-hidesign-ds-override','true');" : ''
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
  const baseBlock = [
    htmlLessExportAttrScript,
    autoFontLink,
    `<style id="hidesign-inlined-tokens">\n${safeTokens}\n${BASE_TOKEN_ALIASES_CSS}\n${HIDESIGN_FONT_GATE_CSS}\n${DECLARATIVE_STATE_DEFAULT_CSS}\n</style>`,
    offlineNavScript,
  ]
    .filter(Boolean)
    .join('\n');

  if (/<head\b[^>]*>/i.test(out)) {
    out = out.replace(/<head\b[^>]*>/i, (openTag) => `${openTag}\n${baseBlock}`);
  } else if (/<html\b[^>]*>/i.test(out)) {
    out = out.replace(/<html\b[^>]*>/i, (openTag) => `${openTag}\n<head>\n${baseBlock}\n</head>`);
  } else if (/^\s*<!doctype\b[^>]*>/i.test(out)) {
    out = out.replace(/^\s*<!doctype\b[^>]*>/i, (dt) => `${dt}\n<head>\n${baseBlock}\n</head>`);
  } else {
    out = `${baseBlock}\n${out}`;
  }

  if (!tweaksBlock) return out;
  if (/<\/head>/i.test(out)) {
    return out.replace(/<\/head>/i, () => `${tweaksBlock}\n</head>`);
  }
  return `${out}\n${tweaksBlock}`;
}

function toPascalComponentName(raw: string): string {
  return (
    raw
      .replace(/[^a-zA-Z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join('')
      .replace(/^[^A-Za-z]/, 'Screen') || 'HiDesignScreen'
  );
}

function toCamelCaseCssProp(prop: string): { key: string; needsCssCast: boolean } {
  const trimmed = prop.trim();
  if (trimmed.startsWith('--')) {
    return { key: JSON.stringify(trimmed), needsCssCast: true };
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('-ms-')) {
    const camel = `ms${lower.slice(3).replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())}`;
    return { key: camel, needsCssCast: false };
  }
  const camel = lower.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
  if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(camel)) {
    return { key: camel, needsCssCast: false };
  }
  return { key: JSON.stringify(trimmed), needsCssCast: true };
}

function splitCssDeclarations(styleText: string): string[] {
  const decls: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  for (let i = 0; i < styleText.length; i += 1) {
    const ch = styleText[i];
    if (quote) {
      cur += ch;
      if (ch === quote && styleText[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '(') {
      parenDepth += 1;
      cur += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      cur += ch;
    } else if (ch === ';' && parenDepth === 0) {
      if (cur.trim()) decls.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) decls.push(cur.trim());
  return decls;
}

function inlineStyleToJsxObject(styleText: string): string | null {
  let needsCssCast = false;
  const entries = splitCssDeclarations(styleText)
    .map((decl) => {
      const idx = decl.indexOf(':');
      if (idx < 0) return '';
      const rawKey = decl.slice(0, idx).trim();
      const rawVal = decl.slice(idx + 1).trim();
      if (!rawKey || !rawVal) return '';
      const mapped = toCamelCaseCssProp(rawKey);
      if (mapped.needsCssCast) needsCssCast = true;
      return `${mapped.key}: ${JSON.stringify(rawVal)}`;
    })
    .filter(Boolean);
  if (entries.length === 0) return null;
  return needsCssCast
    ? `{{ ${entries.join(', ')} } as React.CSSProperties}`
    : `{{ ${entries.join(', ')} }}`;
}

const HTML_TO_JSX_ATTR_NAMES: ReadonlyMap<string, string> = new Map([
  ['class', 'className'],
  ['for', 'htmlFor'],
  ['tabindex', 'tabIndex'],
  ['readonly', 'readOnly'],
  ['autocomplete', 'autoComplete'],
  ['autofocus', 'autoFocus'],
  ['autoplay', 'autoPlay'],
  ['colspan', 'colSpan'],
  ['rowspan', 'rowSpan'],
  ['maxlength', 'maxLength'],
  ['minlength', 'minLength'],
  ['novalidate', 'noValidate'],
  ['crossorigin', 'crossOrigin'],
  ['contenteditable', 'contentEditable'],
  ['spellcheck', 'spellCheck'],
  ['srcset', 'srcSet'],
  ['datetime', 'dateTime'],
  ['enctype', 'encType'],
  ['frameborder', 'frameBorder'],
  ['allowfullscreen', 'allowFullScreen'],
  ['playsinline', 'playsInline'],
  ['inputmode', 'inputMode'],
  ['enterkeyhint', 'enterKeyHint'],
  ['referrerpolicy', 'referrerPolicy'],
  ['charset', 'charSet'],
  ['http-equiv', 'httpEquiv'],
  ['cellpadding', 'cellPadding'],
  ['cellspacing', 'cellSpacing'],
  ['usemap', 'useMap'],
  ['accesskey', 'accessKey'],
  ['srcdoc', 'srcDoc'],
  ['itemscope', 'itemScope'],
  // SVG attributes
  ['stroke-width', 'strokeWidth'],
  ['stroke-linecap', 'strokeLinecap'],
  ['stroke-linejoin', 'strokeLinejoin'],
  ['stroke-dasharray', 'strokeDasharray'],
  ['stroke-dashoffset', 'strokeDashoffset'],
  ['stroke-miterlimit', 'strokeMiterlimit'],
  ['stroke-opacity', 'strokeOpacity'],
  ['fill-rule', 'fillRule'],
  ['fill-opacity', 'fillOpacity'],
  ['clip-rule', 'clipRule'],
  ['clip-path', 'clipPath'],
  ['stop-color', 'stopColor'],
  ['stop-opacity', 'stopOpacity'],
  ['text-anchor', 'textAnchor'],
  ['dominant-baseline', 'dominantBaseline'],
  ['font-size', 'fontSize'],
  ['font-weight', 'fontWeight'],
  ['font-family', 'fontFamily'],
  ['letter-spacing', 'letterSpacing'],
  ['text-decoration', 'textDecoration'],
  ['marker-start', 'markerStart'],
  ['marker-mid', 'markerMid'],
  ['marker-end', 'markerEnd'],
  ['viewbox', 'viewBox'],
  ['preserveaspectratio', 'preserveAspectRatio'],
  ['gradientunits', 'gradientUnits'],
  ['gradienttransform', 'gradientTransform'],
  ['spreadmethod', 'spreadMethod'],
  ['patternunits', 'patternUnits'],
  ['maskunits', 'maskUnits'],
  ['clippathunits', 'clipPathUnits'],
  ['filterunits', 'filterUnits'],
  ['stddeviation', 'stdDeviation'],
  ['flood-color', 'floodColor'],
  ['flood-opacity', 'floodOpacity'],
  ['color-interpolation-filters', 'colorInterpolationFilters'],
  ['shape-rendering', 'shapeRendering'],
  ['vector-effect', 'vectorEffect'],
  ['pointer-events', 'pointerEvents'],
  ['paint-order', 'paintOrder'],
  ['xmlns:xlink', 'xmlnsXlink'],
  ['xlink:href', 'xlinkHref'],
  ['xml:space', 'xmlSpace'],
]);

const NUMERIC_JSX_ATTRS = new Set([
  'tabIndex',
  'colSpan',
  'rowSpan',
  'maxLength',
  'minLength',
  'rows',
  'cols',
  'size',
  'span',
  'start',
]);

const BOOLEAN_JSX_ATTRS = new Set([
  'disabled',
  'readOnly',
  'checked',
  'defaultChecked',
  'required',
  'multiple',
  'hidden',
  'autoFocus',
  'noValidate',
  'allowFullScreen',
  'playsInline',
  'loop',
  'muted',
  'autoPlay',
  'controls',
  'open',
  'reversed',
  'default',
  'defer',
  'async',
  'itemScope',
]);

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

interface TranspiledHtmlFragment {
  jsx: string;
  strippedScriptCount: number;
  strippedHandlers: string[];
}

function escapeTextNodeForJsx(text: string): string {
  if (!/[{}<>]/.test(text)) return text;
  return text.replace(/[{}<>]/g, (ch) => {
    if (ch === '{') return "{'{'}";
    if (ch === '}') return "{'}'}";
    if (ch === '<') return "{'<'}";
    return "{'>'}";
  });
}

function formatJsxStringValue(raw: string): string {
  if (!raw.includes('"') && !raw.includes('\n') && !raw.includes('\r')) {
    return `"${raw}"`;
  }
  return `{${JSON.stringify(raw)}}`;
}

function transformOpeningTagToJsx(tag: string, strippedHandlers: string[]): string {
  // Closing tags or doctype/comments stay untouched
  if (tag.startsWith('</') || tag.startsWith('<!')) return tag;

  const openMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*?)(\/?)>$/.exec(tag);
  if (!openMatch) return tag;

  const [, rawTagName, rawAttrText, rawSelfClose] = openMatch;
  const tagLower = rawTagName.toLowerCase();
  const isVoid = VOID_HTML_TAGS.has(tagLower);
  const selfClosing = isVoid || rawSelfClose === '/';

  const attrs: string[] = [];
  const attrRe =
    /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = attrRe.exec(rawAttrText)) !== null) {
    const rawName = attrMatch[1];
    const lower = rawName.toLowerCase();
    const hasValue =
      attrMatch[2] !== undefined || attrMatch[3] !== undefined || attrMatch[4] !== undefined;
    const rawVal = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';

    // Strip inline DOM event handlers and log for migration notes
    if (/^on[a-z]+$/.test(lower)) {
      if (!strippedHandlers.includes(lower)) {
        strippedHandlers.push(lower);
      }
      continue;
    }

    // Legacy HTML attributes invalid in React 18 strict TypeScript DOM typings
    if (tagLower === 'option' && lower === 'selected') continue;
    if (tagLower === 'table' && lower === 'border') continue;

    // Inline CSS style string -> React CSSProperties object
    if (lower === 'style') {
      if (!hasValue) continue;
      const jsxStyle = inlineStyleToJsxObject(rawVal);
      if (jsxStyle) attrs.push(`style=${jsxStyle}`);
      continue;
    }

    // Preserve data-* and aria-* verbatim without renaming
    if (lower.startsWith('data-') || lower.startsWith('aria-')) {
      attrs.push(hasValue ? `${rawName}=${formatJsxStringValue(rawVal)}` : rawName);
      continue;
    }

    let jsxName = HTML_TO_JSX_ATTR_NAMES.get(lower) || rawName;
    if (tagLower === 'input' && jsxName === 'checked') {
      jsxName = 'defaultChecked';
    }

    if (NUMERIC_JSX_ATTRS.has(jsxName)) {
      if (!hasValue) continue;
      const num = Number(rawVal.trim());
      if (Number.isFinite(num)) {
        attrs.push(`${jsxName}={${num}}`);
      }
      continue;
    }

    if (BOOLEAN_JSX_ATTRS.has(jsxName)) {
      if (!hasValue) {
        attrs.push(jsxName);
      } else {
        const norm = rawVal.trim().toLowerCase();
        if (norm === 'false') {
          attrs.push(`${jsxName}={false}`);
        } else {
          attrs.push(jsxName);
        }
      }
      continue;
    }

    if (!hasValue) {
      attrs.push(jsxName);
    } else {
      attrs.push(`${jsxName}=${formatJsxStringValue(rawVal)}`);
    }
  }

  const attrPart = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
  return selfClosing ? `<${rawTagName}${attrPart} />` : `<${rawTagName}${attrPart}>`;
}

function htmlFragmentToJsx(bodyHtml: string): TranspiledHtmlFragment {
  let strippedScriptCount = 0;
  const strippedHandlers: string[] = [];

  const cleaned = bodyHtml
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, (_full, attrs: string) => {
      if (!/\bdata-od-direct-edits\b/i.test(attrs || '')) {
        strippedScriptCount += 1;
      }
      return '';
    })
    // `<style>` blocks are already hoisted into DESIGN_CSS by buildReactTailwindComponent
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    // Guard fragment inputs lacking `<body>` that still carry document wrapper tags
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<head\b[\s\S]*?<\/head>/gi, '')
    .replace(/<\/?html\b[^>]*>/gi, '');

  // Tokenize real HTML tags (must begin with `<tagName` or `</tagName`) vs raw text nodes
  // so `{`, `}`, `<`, `>` in text nodes are escaped without colliding with JSX attributes.
  const parts: string[] = [];
  const tagRe = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      parts.push(escapeTextNodeForJsx(cleaned.slice(lastIndex, match.index)));
    }
    parts.push(transformOpeningTagToJsx(match[0], strippedHandlers));
    lastIndex = tagRe.lastIndex;
  }
  if (lastIndex < cleaned.length) {
    parts.push(escapeTextNodeForJsx(cleaned.slice(lastIndex)));
  }

  return {
    jsx: parts.join('').trim(),
    strippedScriptCount,
    strippedHandlers,
  };
}

/**
 * Deterministic HTML5 + OpenDesign tokens.css → React 18/19 + Tailwind CSS v4 component transpiler.
 */
export function buildReactTailwindComponent(opts: {
  componentName: string;
  html: string;
  tokensCss: string;
  tweaks: DesignTweaks;
  designSystemSlug: string;
  designSystemLabel?: string;
  designSystemOverride?: boolean;
}): string {
  const safeCompName = toPascalComponentName(opts.componentName);

  const styleMatches = Array.from(opts.html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)).map((m) =>
    m[1].trim()
  );
  const bodyMatch = opts.html.match(/<body([^>]*)>([\s\S]*?)<\/body>/i);
  const bodyOpenAttrs = bodyMatch ? bodyMatch[1] : '';
  const bodyClassMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(bodyOpenAttrs);
  const bodyClasses = (bodyClassMatch?.[1] ?? bodyClassMatch?.[2] ?? '').trim();
  const bodyHtml = bodyMatch ? bodyMatch[2] : opts.html;
  const { jsx: jsxBody, strippedScriptCount, strippedHandlers } = htmlFragmentToJsx(bodyHtml);
  const dsHeaderLabel = (opts.designSystemLabel?.trim() || opts.designSystemSlug || 'default').replace(
    /\*\//g,
    '* /'
  );

  const themeAttrs = getHtmlThemeAttributes(opts.tweaks, opts.tokensCss, undefined, {
    designSystemOverride: opts.designSystemOverride,
  });
  const explicitTweaksForReact = buildExplicitTweaksCss(opts.tweaks, opts.tokensCss, undefined, {
    designSystemOverride: opts.designSystemOverride,
  });
  const authorFontImports: string[] = [];
  const linkHrefRe = /<link\b[^>]*?\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)[^>]*>/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkHrefRe.exec(opts.html)) !== null) {
    const hm = linkMatch[0].match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    const href = (hm?.[1] || hm?.[2] || '').trim().replace(/&amp;/gi, '&');
    if (/^https:\/\/(?:fonts\.googleapis\.com|fonts\.bunny\.net|use\.typekit\.net|fonts\.font\.im)\b/i.test(href)) {
      authorFontImports.push(`@import url("${href.replace(/"/g, '%22')}");`);
    }
  }
  const autoReactFontsHref = resolveAutoGoogleFontsHref(opts.html, [
    explicitTweaksForReact,
    opts.tokensCss,
  ]);
  if (autoReactFontsHref) {
    authorFontImports.push(`@import url("${autoReactFontsHref}");`);
  }
  const dsCompatForReact = opts.designSystemOverride
    ? buildPrototypeDesignSystemCompatCss(styleMatches.join('\n\n'))
    : '';
  const combinedCss = hoistCssImportsInStyleText(
    [
      ...authorFontImports,
      `/* Design System: ${dsHeaderLabel} */`,
      opts.tokensCss.trim(),
      BASE_TOKEN_ALIASES_CSS,
      DECLARATIVE_STATE_DEFAULT_CSS,
      ...styleMatches,
      dsCompatForReact,
      explicitTweaksForReact,
    ]
      .filter(Boolean)
      .join('\n\n')
  );

  const escapedCss = combinedCss
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${');
  const wrapperClass = [
    'min-h-screen w-full bg-[var(--bg)] text-[var(--fg,var(--ink))]',
    bodyClasses,
    themeAttrs.hasDarkClass ? 'dark' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const wrapperThemeAttrs = [
    themeAttrs.isOverridingPolarity
      ? ` data-theme="${themeAttrs.effectivePolarity}" data-mode="${themeAttrs.effectivePolarity}"`
      : '',
    themeAttrs.designSystemOverride ? ' data-hidesign-ds-override="true"' : '',
  ].join('');

  const hasStrippedInteractivity = strippedScriptCount > 0 || strippedHandlers.length > 0;
  const migrationNotes: string[] = [];
  if (strippedScriptCount > 0) {
    migrationNotes.push(
      ` * - ${strippedScriptCount} inline <script> block(s) from the HTML prototype were omitted; port imperative behavior into React state / useEffect.`
    );
  }
  if (strippedHandlers.length > 0) {
    migrationNotes.push(
      ` * - Inline DOM event handler attribute(s) (${strippedHandlers.join(', ')}) were stripped; bind React event callbacks (e.g. onClick / onChange) on the corresponding elements.`
    );
  }

  const reactImport = hasStrippedInteractivity
    ? "import React, { useEffect } from 'react';"
    : "import React from 'react';";
  const interactivityStub = hasStrippedInteractivity
    ? `
  // Prototype interactivity migration hook: port inline <script> / DOM handlers from the source HTML here.
  useEffect(() => {
    // Wire interactive state & event listeners as needed for production.
  }, []);
`
    : '';

  return `'use client';

${reactImport}

/**
 * Generated by HiDesign Handoff Exporter (React + Tailwind v4 + Design Tokens).
 * Design System: ${dsHeaderLabel}
 * Tip: Move DESIGN_CSS into your global tokens.css / Tailwind @theme file for production reuse.${
   migrationNotes.length > 0 ? `\n * Migration Notes:\n${migrationNotes.join('\n')}` : ''
 }
 */
const DESIGN_CSS = \`
${escapedCss}
\`;

export function ${safeCompName}() {${interactivityStub}
  return (
    <div className="${wrapperClass.replace(/"/g, '&quot;')}"${wrapperThemeAttrs}>
      <style dangerouslySetInnerHTML={{ __html: DESIGN_CSS }} />
      ${jsxBody
        .split('\n')
        .map((line, i) => (i === 0 ? line : `      ${line}`))
        .join('\n')}
    </div>
  );
}

export default ${safeCompName};
`;
}

/**
 * Builds a minimal runnable Vite + React + TypeScript + Tailwind CSS v4 project scaffold inside `react/`
 * so exported ZIP archives can be launched locally via `cd react && npm install && npm run dev`.
 */
export function buildReactZipStarterFiles(opts: {
  projectName: string;
  projectSlug: string;
  entryBaseName: string;
  hasMultiPageRouter: boolean;
}): Array<{ name: string; content: string }> {
  const safePkgName =
    opts.projectSlug
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/(^-|-$)/g, '') || 'hidesign-export';
  const entryImport = opts.hasMultiPageRouter
    ? `import App from './AppRouter';`
    : `import App from './${opts.entryBaseName}';`;

  return [
    {
      name: 'react/package.json',
      content: JSON.stringify(
        {
          name: `${safePkgName}-react`,
          private: true,
          version: '0.1.0',
          type: 'module',
          scripts: {
            dev: 'vite',
            build: 'tsc --noEmit && vite build',
            preview: 'vite preview',
          },
          dependencies: {
            react: '^18.3.1',
            'react-dom': '^18.3.1',
          },
          devDependencies: {
            '@tailwindcss/vite': '^4.1.0',
            '@types/react': '^18.3.12',
            '@types/react-dom': '^18.3.1',
            '@vitejs/plugin-react': '^4.3.4',
            tailwindcss: '^4.1.0',
            typescript: '^5.8.3',
            vite: '^6.0.0',
          },
        },
        null,
        2
      ),
    },
    {
      name: 'react/tsconfig.json',
      content: JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2020',
            lib: ['ES2020', 'DOM', 'DOM.Iterable'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            jsx: 'react-jsx',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
          },
          include: ['*.ts', '*.tsx'],
          exclude: ['vite.config.ts'],
        },
        null,
        2
      ),
    },
    {
      name: 'react/vite.config.ts',
      content: `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
});
`,
    },
    {
      name: 'react/index.css',
      content: `@import "tailwindcss";\n`,
    },
    {
      name: 'react/index.html',
      content: `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtmlAttr(opts.projectName)}</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/main.tsx"></script>
  </body>
</html>
`,
    },
    {
      name: 'react/main.tsx',
      content: `import React from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
${entryImport}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
`,
    },
    {
      name: 'react/README.md',
      content: `# ${opts.projectName} — React Export

Generated by **HiDesign** (React 18 + TypeScript + Vite + Tailwind CSS v4).

## Quickstart

\`\`\`bash
cd react
npm install
npm run dev
\`\`\`

## Production Build

\`\`\`bash
npm run build
\`\`\`
`,
    },
  ];
}

/**
 * Generates a lightweight `react/AppRouter.tsx` inside multi-screen React ZIP exports that
 * links all generated screen components and intercepts `[data-nav-target]` clicks cleanly.
 */
export function buildReactAppRouter(project: ProjectRecord): string {
  const normalized = normalizeProjectScreens(project);
  const existingScreens = normalized.productGraph.screens.filter(
    (scr) => scr.filePath in normalized.files
  );
  const screens =
    existingScreens.length > 0
      ? existingScreens
      : Object.keys(normalized.files).map((filePath) => ({
          filePath,
          title: filePath.replace(/\.html$/i, '') || 'screen',
        }));
  const rawEntryFp = resolveEntryScreenFilePath(normalized);
  const entryFp = screens.some((s) => s.filePath === rawEntryFp)
    ? rawEntryFp
    : screens[0]?.filePath || 'index.html';

  const entries = screens.map((scr, idx) => {
    const baseName = scr.filePath.replace(/\.html$/i, '') || `screen-${idx + 1}`;
    const compName = toPascalComponentName(`${normalized.slug}-${baseName}`);
    const importName = `Screen${idx + 1}_${compName}`;
    return {
      filePath: scr.filePath,
      title: scr.title || baseName,
      baseName,
      importName,
    };
  });

  const imports = entries
    .map((e) => `import ${e.importName} from './${e.baseName}';`)
    .join('\n');

  const routeMap = entries
    .map(
      (e) =>
        `  ${JSON.stringify(e.filePath)}: { title: ${JSON.stringify(e.title)}, Component: ${e.importName} },`
    )
    .join('\n');

  return `'use client';

import React, { useCallback, useEffect, useState } from 'react';
${imports}

const SCREENS = {
${routeMap}
} as const;

type ScreenKey = keyof typeof SCREENS;

function normalizeTarget(raw: string | null): ScreenKey | null {
  if (!raw) return null;
  let cleaned = raw.trim().split('#')[0].split('?')[0];
  while (cleaned.startsWith('./') || cleaned.startsWith('/')) {
    cleaned = cleaned.startsWith('./') ? cleaned.slice(2) : cleaned.slice(1);
  }
  if (!cleaned || cleaned.includes('..')) return null;
  if (/\\.htm$/i.test(cleaned)) cleaned = cleaned.slice(0, -4) + '.html';
  else if (!/\\.html$/i.test(cleaned)) {
    if (/\\.[a-z0-9]{1,8}$/i.test(cleaned)) return null;
    cleaned += '.html';
  }
  return cleaned in SCREENS ? (cleaned as ScreenKey) : null;
}

export function AppRouter() {
  const [active, setActive] = useState<ScreenKey>(${JSON.stringify(entryFp)} as ScreenKey);

  const handleContainerClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement | null)?.closest?.('[data-nav-target], a[href]');
    if (!target) return;
    const raw = target.getAttribute('data-nav-target') || target.getAttribute('href');
    const resolved = normalizeTarget(raw);
    if (resolved) {
      e.preventDefault();
      setActive(resolved);
    }
  }, []);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, [active]);

  const ActiveComp = SCREENS[active]?.Component || Object.values(SCREENS)[0]?.Component;

  return (
    <div className="min-h-screen w-full" onClick={handleContainerClick}>
      <nav className="sticky top-0 z-50 flex items-center gap-2 overflow-x-auto border-b border-black/10 bg-white/95 px-4 py-2 text-xs backdrop-blur">
        {(Object.keys(SCREENS) as ScreenKey[]).map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => setActive(key)}
            className={
              key === active
                ? 'rounded-md bg-neutral-900 px-2.5 py-1 font-medium text-white'
                : 'rounded-md px-2.5 py-1 text-neutral-600 hover:bg-neutral-100'
            }
          >
            {SCREENS[key].title}
          </button>
        ))}
      </nav>
      {ActiveComp ? <ActiveComp /> : null}
    </div>
  );
}

export default AppRouter;
`;
}

function escapeHtmlAttr(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Generates a Single-File Interactive Multi-Page HTML Bundle that embeds every normalized screen
 * and runs fully offline in any browser with instant screen switching, back/forward history,
 * shared in-memory `HiDesignStore`, View State preview, and Theme Polarity switching.
 */
export function buildInteractiveMultiPageBundleHtml(
  project: ProjectRecord,
  tokensCss: string,
  locale: UiLocale = 'zh',
  bundleOpts?: {
    resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
    resourceLock?: Record<string, string>;
  }
): string {
  const isEn = locale === 'en';
  const normalized = normalizeProjectScreens(project);
  const entryFp = resolveEntryScreenFilePath(normalized);
  const dsOverride = isPrototypeDesignSystemOverridden(normalized);
  const explicitTweaksCss = buildExplicitTweaksCss(
    normalized.productGraph.tweaks,
    tokensCss,
    undefined,
    { designSystemOverride: dsOverride }
  );
  const themeAttrs = getHtmlThemeAttributes(
    normalized.productGraph.tweaks,
    tokensCss,
    undefined,
    { designSystemOverride: dsOverride }
  );
  const initialPolarity: ThemePolarity =
    normalized.productGraph.tweaks.themePolarity ||
    (normalized.productGraph.tweaks.darkMode ? 'dark' : 'auto');

  const polarities: ThemePolarity[] = ['auto', 'light', 'dark'];
  const themePresets = Object.fromEntries(
    polarities.map((pol) => {
      const attrs = getHtmlThemeAttributes(normalized.productGraph.tweaks, tokensCss, pol, {
        designSystemOverride: dsOverride,
      });
      return [
        pol,
        {
          polarity: pol,
          effectivePolarity: attrs.effectivePolarity,
          designSystemOverride: dsOverride,
          cssVars: buildExplicitTweaksVars(normalized.productGraph.tweaks, tokensCss, pol, {
            designSystemOverride: dsOverride,
          }),
        },
      ];
    })
  );

  const screensPayload = normalized.productGraph.screens.map((scr) => {
    const rawHtml = normalized.files[scr.filePath] || '';
    const srcDoc = injectHiDesignPreviewBridges(rawHtml, {
      editModeEnabled: false,
      stateMode: 'populated',
      themePolarity: initialPolarity,
      effectiveTheme: themeAttrs.effectivePolarity,
      designTokensCss: tokensCss,
      explicitTweaksCss,
      filePath: scr.filePath,
      parentOrigin: '*',
      locale,
      allowExternalAssets: Boolean(normalized.productGraph.prototypeConfig?.allowExternalAssets),
      designSystemOverride: dsOverride,
      disableSyncFontInlining: true,
      resourceInlineMap: bundleOpts?.resourceInlineMap,
      resourceLock: bundleOpts?.resourceLock ?? normalized.resourceLock,
    });
    return {
      filePath: scr.filePath,
      title: scr.title || scr.filePath.replace(/\.html$/i, ''),
      code: scr.code,
      srcDoc,
    };
  });

  const payloadJson = JSON.stringify({
    projectName: normalized.name,
    entryFilePath: entryFp,
    initialTheme: initialPolarity,
    themePresets,
    screens: screensPayload,
  }).replace(/<\/script/gi, '<\\/script');

  return `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtmlAttr(normalized.name)} — ${isEn ? 'Interactive Prototype Bundle' : '交互原型演示包'}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; font-family: "PingFang SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, sans-serif; background: #f4f4f5; color: #18181b; }
    .shell { display: flex; flex-direction: column; height: 100vh; width: 100vw; }
    .topbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; height: 44px; padding: 0 14px; background: #ffffff; border-bottom: 1px solid rgba(24,24,27,0.1); flex-shrink: 0; }
    .group { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .divider { width: 1px; height: 16px; background: rgba(24,24,27,0.12); margin: 0 2px; flex-shrink: 0; }
    .brand { font-size: 13px; font-weight: 600; white-space: nowrap; }
    .tabs { display: flex; align-items: center; gap: 4px; overflow-x: auto; max-width: 44vw; padding: 4px; margin: -4px 0; scroll-padding-inline: 4px; scrollbar-width: none; }
    .tabs::-webkit-scrollbar { display: none; }
    .tabs .btn { flex-shrink: 0; }
    .btn { height: 28px; padding: 0 10px; border-radius: 7px; border: 1px solid rgba(24,24,27,0.12); background: #ffffff; color: #3f3f46; font-size: 12px; cursor: pointer; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px; }
    .btn:hover:not(:disabled) { background: #f4f4f5; color: #18181b; }
    .btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .btn.active { background: #18181b; color: #ffffff; border-color: #18181b; }
    .stage { flex: 1; position: relative; background: #ffffff; }
    iframe { width: 100%; height: 100%; border: 0; display: block; background: #ffffff; }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="group">
        <button id="btn-back" class="btn" type="button" title="${isEn ? 'Back' : '后退'}" disabled>←</button>
        <button id="btn-fwd" class="btn" type="button" title="${isEn ? 'Forward' : '前进'}" disabled>→</button>
        <span class="brand">${escapeHtmlAttr(normalized.name)}</span>
      </div>
      <nav id="screen-tabs" class="tabs" aria-label="${isEn ? 'Prototype Screens' : '原型页面'}"></nav>
      <div class="group">
        <button class="btn active" data-state-btn="populated" type="button">${isEn ? 'Populated' : '正常态'}</button>
        <button class="btn" data-state-btn="empty" type="button">${isEn ? 'Empty' : '空态'}</button>
        <button class="btn" data-state-btn="loading" type="button">${isEn ? 'Loading' : '加载态'}</button>
        <button class="btn" data-state-btn="error" type="button">${isEn ? 'Error' : '报错态'}</button>
        <span class="divider" aria-hidden="true"></span>
        <button class="btn" data-theme-btn="auto" type="button" title="${isEn ? 'Follow design system default polarity' : '跟随设计规范默认极性'}">${isEn ? 'Auto' : '自动'}</button>
        <button class="btn" data-theme-btn="light" type="button" title="${isEn ? 'Light preview' : '浅色预览'}">${isEn ? 'Light' : '浅色'}</button>
        <button class="btn" data-theme-btn="dark" type="button" title="${isEn ? 'Dark preview' : '深色预览'}">${isEn ? 'Dark' : '深色'}</button>
      </div>
    </header>
    <main class="stage">
      <iframe id="preview-frame" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock" allow="fullscreen" title="${isEn ? 'Interactive Prototype Preview' : '原型交互预览'}"></iframe>
    </main>
  </div>
  <script id="hidesign-bundle-data" type="application/json">${payloadJson}</script>
  <script>
    (function () {
      var data = JSON.parse(document.getElementById('hidesign-bundle-data').textContent || '{}');
      var screens = data.screens || [];
      var themePresets = data.themePresets || {};
      var byPath = {};
      screens.forEach(function (s) { byPath[s.filePath] = s; });

      var frame = document.getElementById('preview-frame');
      var tabsEl = document.getElementById('screen-tabs');
      var backBtn = document.getElementById('btn-back');
      var fwdBtn = document.getElementById('btn-fwd');
      var stateBtns = Array.prototype.slice.call(document.querySelectorAll('[data-state-btn]'));
      var themeBtns = Array.prototype.slice.call(document.querySelectorAll('[data-theme-btn]'));

      var navHistory = [{ filePath: data.entryFilePath || (screens[0] && screens[0].filePath) || 'index.html', query: '', hash: '' }];
      var histIdx = 0;
      var activeState = 'populated';
      var activeTheme = data.initialTheme || 'auto';
      var sharedStore = {};

      function currentEntry() { return navHistory[histIdx] || navHistory[0]; }

      function renderTabs() {
        var cur = currentEntry().filePath;
        var isMulti = screens.length > 1;
        backBtn.style.display = isMulti ? '' : 'none';
        fwdBtn.style.display = isMulti ? '' : 'none';
        tabsEl.style.display = isMulti ? '' : 'none';
        tabsEl.innerHTML = '';
        if (isMulti) {
          screens.forEach(function (s) {
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'btn' + (s.filePath === cur ? ' active' : '');
            b.textContent = s.title;
            b.title = s.filePath;
            b.onclick = function () { navigateTo(s.filePath, '', ''); };
            tabsEl.appendChild(b);
          });
        }
        backBtn.disabled = histIdx <= 0;
        fwdBtn.disabled = histIdx >= navHistory.length - 1;
      }

      function renderStateBtns() {
        stateBtns.forEach(function (b) {
          b.className = 'btn' + (b.getAttribute('data-state-btn') === activeState ? ' active' : '');
        });
      }

      function renderThemeBtns() {
        themeBtns.forEach(function (b) {
          b.className = 'btn' + (b.getAttribute('data-theme-btn') === activeTheme ? ' active' : '');
        });
      }

      function applyThemeToFrame() {
        var preset = themePresets[activeTheme] || themePresets.auto;
        if (!preset || !frame.contentWindow) return;
        try {
          frame.contentWindow.postMessage({
            type: 'HIDESIGN_SET_THEME',
            polarity: preset.polarity,
            effectivePolarity: preset.effectivePolarity,
            designSystemOverride: Boolean(preset.designSystemOverride),
          }, '*');
          frame.contentWindow.postMessage({
            type: 'HIDESIGN_UPDATE_TOKENS',
            cssVars: preset.cssVars || {},
          }, '*');
        } catch (e) {}
      }

      function syncFrame() {
        var cur = currentEntry();
        try {
          if (frame.contentWindow) {
            frame.contentWindow.postMessage({ type: 'HIDESIGN_STORE_SYNC', store: sharedStore }, '*');
            frame.contentWindow.postMessage({ type: 'HIDESIGN_NAV_PARAMS', query: cur.query || '', hash: cur.hash || '' }, '*');
            applyThemeToFrame();
            frame.contentWindow.postMessage({ type: 'HIDESIGN_SET_STATE', mode: activeState }, '*');
          }
        } catch (e) {}
      }

      var bundleLoadSeq = 0;

      function loadCurrent() {
        var cur = currentEntry();
        var scr = byPath[cur.filePath] || screens[0];
        if (!scr) return;
        bundleLoadSeq += 1;
        var bootJson = JSON.stringify({
          store: sharedStore,
          query: cur.query || '',
          hash: cur.hash || '',
        }).replace(/</g, '\\u003c');
        var bootTag = '<script data-od-sandbox-shim>window.__HD_BOOT_ENV__=' + bootJson + ';<' + '/script>';
        var tokenMarker = '<style data-od-sandbox-shim id="hidesign-design-tokens">';
        var nextDoc = scr.srcDoc.indexOf(tokenMarker) >= 0
          ? scr.srcDoc.replace(tokenMarker, function (m) { return bootTag + m; })
          : (bootTag + scr.srcDoc);
        frame.srcdoc = nextDoc + '\\n<!-- hd-bundle-seq:' + bundleLoadSeq + ' -->';
        renderTabs();
      }

      function normalizeBundleTarget(raw) {
        var s = String(raw || '').trim();
        s = s.replace(/^https?:\\/\\/hidesign\\.local\\//i, '');
        if (!s || s.charAt(0) === '#' || /^(?:[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(s)) return null;
        var hi = s.indexOf('#');
        if (hi >= 0) s = s.slice(0, hi);
        var qi = s.indexOf('?');
        if (qi >= 0) s = s.slice(0, qi);
        s = s.trim();
        while (s.indexOf('./') === 0 || s.indexOf('/') === 0) {
          s = s.indexOf('./') === 0 ? s.slice(2) : s.slice(1);
        }
        if (!s || s.indexOf('..') >= 0) return null;
        if (/\\.htm$/i.test(s)) s = s.slice(0, -4) + '.html';
        else if (!/\\.html$/i.test(s)) {
          if (/\\.[a-z0-9]{1,8}$/i.test(s)) return null;
          s += '.html';
        }
        return s;
      }

      function navigateTo(targetScreen, query, hash, isReload) {
        var norm = byPath[targetScreen] ? targetScreen : normalizeBundleTarget(targetScreen);
        if (!norm || !byPath[norm]) return;
        if (isReload && currentEntry().filePath === norm) {
          currentEntry().query = query || '';
          currentEntry().hash = hash || '';
          loadCurrent();
          return;
        }
        navHistory = navHistory.slice(0, histIdx + 1);
        navHistory.push({ filePath: norm, query: query || '', hash: hash || '' });
        histIdx = navHistory.length - 1;
        loadCurrent();
      }

      frame.addEventListener('load', syncFrame);

      backBtn.onclick = function () { if (histIdx > 0) { histIdx -= 1; loadCurrent(); } };
      fwdBtn.onclick = function () { if (histIdx < navHistory.length - 1) { histIdx += 1; loadCurrent(); } };

      stateBtns.forEach(function (b) {
        b.onclick = function () {
          activeState = b.getAttribute('data-state-btn') || 'populated';
          renderStateBtns();
          try { if (frame.contentWindow) frame.contentWindow.postMessage({ type: 'HIDESIGN_SET_STATE', mode: activeState }, '*'); } catch (e) {}
        };
      });

      themeBtns.forEach(function (b) {
        b.onclick = function () {
          activeTheme = b.getAttribute('data-theme-btn') || 'auto';
          renderThemeBtns();
          applyThemeToFrame();
        };
      });

      window.addEventListener('message', function (ev) {
        if (frame.contentWindow && ev.source !== frame.contentWindow) return;
        var msg = ev.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'HIDESIGN_NAVIGATE' && msg.targetScreen) {
          navigateTo(msg.targetScreen, msg.query || '', msg.hash || '', Boolean(msg.reload));
        } else if (msg.type === 'HIDESIGN_HISTORY_NAV') {
          if (msg.direction === 'back' && histIdx > 0) { histIdx -= 1; loadCurrent(); }
          if (msg.direction === 'forward' && histIdx < navHistory.length - 1) { histIdx += 1; loadCurrent(); }
        } else if (msg.type === 'HIDESIGN_STORE_SET' && msg.key) {
          if (msg.value === undefined) delete sharedStore[msg.key];
          else sharedStore[msg.key] = msg.value;
        } else if (msg.type === 'HIDESIGN_STORE_CLEAR') {
          var keep = {};
          Object.keys(sharedStore).forEach(function (k) {
            if (k.indexOf('__hd_ls__:') === 0 || k.indexOf('__hd_ss__:') === 0) keep[k] = sharedStore[k];
          });
          sharedStore = keep;
        } else if (msg.type === 'HIDESIGN_STATE_RECOVERED') {
          activeState = msg.mode || 'populated';
          renderStateBtns();
          syncFrame();
        }
      });

      renderStateBtns();
      renderThemeBtns();
      loadCurrent();
    })();
  </script>
</body>
</html>`;
}
