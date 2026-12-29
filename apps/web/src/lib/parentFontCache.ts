/**
 * Parent-Origin Persistent WebFont Cache & Sandbox `srcdoc` Accelerator.
 *
 * Why this exists:
 * Sandboxed `<iframe sandbox="allow-scripts" srcdoc="...">` frames run in an opaque origin (`null`)
 * with an ephemeral per-document nonce in Chromium's HTTP Cache Partitioning (`NetworkIsolationKey`).
 * Without parent-origin caching, Chromium treats every page reload, screen switch, Flow Canvas card,
 * Version Studio pane, and Home thumbnail as a brand-new cold network fetch to `fonts.googleapis.com`
 * and `fonts.gstatic.com` (taking 1.5s–3.5s on high-latency networks).
 *
 * By resolving allowlisted Google / Bunny Font CSS and active `unicode-range` `.woff2` slices in the
 * real parent origin (`CacheStorage` + in-memory deduplicated LRU maps) and delivering compact
 * `data:font/woff2;base64,...` `@font-face` rules via `postMessage`, every reload and multi-iframe
 * view renders in ~5–15ms directly in the target typeface with zero FOUT and zero CSP relaxation.
 */

import {
  bumpSynchronousWebFontCacheEpoch,
  extractDeclaredCssFontFaceFamilies,
  registerSynchronousWebFontResolver,
  resolveAutoGoogleFontResolution,
  type AutoGoogleFontResolution,
  type SynchronousWebFontResolveInput,
  type SynchronousWebFontResolveResult,
} from '@hidesign/open-design-kit/preview-runtime';

const FONT_CACHE_NAME = 'hidesign-webfont-v1';
const FONT_CACHE_STORAGE_MARKER_KEY = 'hidesign:webfont-cache-v1';
const ALLOWED_CSS_URL_RE = /^https:\/\/(?:fonts\.googleapis\.com|fonts\.bunny\.net)\/css2?\?/i;
const EXTERNAL_NON_CACHEABLE_FONT_URL_RE =
  /^https:\/\/(?:use\.typekit\.net|fonts\.font\.im)\b/i;
const ALLOWED_BINARY_URL_RE =
  /^https:\/\/(?:fonts\.gstatic\.com|fonts\.bunny\.net|fonts\.googleapis\.com)\//i;

const MAX_SLICES_PER_REQUEST = 240;
const MAX_IN_MEMORY_STYLESHEETS = 64;
const MAX_IN_MEMORY_BINARIES = 240;
const MAX_SAMPLE_CHARS = 1600;

const cssTextPromiseByHref = new Map<string, Promise<string | null>>();
const dataUriPromiseByBinaryUrl = new Map<string, Promise<string | null>>();
const resolvedCssTextByHref = new Map<string, string>();
const resolvedDataUriByBinaryUrl = new Map<string, string>();
let storageHydrationPromise: Promise<void> | null = null;
let storageHydrationSettled = false;
const storageHydrationListeners = new Set<() => void>();

function setPersistentFontCachePresenceMarker(present: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (present) {
      window.localStorage.setItem(FONT_CACHE_STORAGE_MARKER_KEY, '1');
    } else {
      window.localStorage.removeItem(FONT_CACHE_STORAGE_MARKER_KEY);
    }
  } catch {
    // ignore restricted storage environments
  }
}

function hasPersistentFontCachePresenceMarker(): boolean {
  try {
    if (typeof window === 'undefined' || !('caches' in window) || !window.caches) {
      return false;
    }
    return window.localStorage?.getItem(FONT_CACHE_STORAGE_MARKER_KEY) === '1';
  } catch {
    return false;
  }
}

function notifyStorageHydrationSettled(): void {
  if (storageHydrationSettled) return;
  storageHydrationSettled = true;
  if (storageHydrationListeners.size === 0) return;
  const copy = Array.from(storageHydrationListeners);
  storageHydrationListeners.clear();
  for (const listener of copy) {
    try {
      listener();
    } catch {
      // ignore
    }
  }
}

/**
 * Returns `true` on browser reload when persistent `CacheStorage` is known to hold cached webfont
 * entries and `hydrateMemoryFontCacheFromStorage()` is still hydrating them into synchronous RAM
 * (~5–15ms). Returns `false` on SSR, cold profiles, and once RAM hydration has settled.
 */
export function isParentFontCacheHydrating(): boolean {
  if (storageHydrationSettled) return false;
  return hasPersistentFontCachePresenceMarker();
}

/**
 * Subscribes to completion of initial `CacheStorage` -> RAM font cache hydration (with a 150ms
 * fail-safe cap so degraded browser storage backends can never stall preview mounting).
 */
export function subscribeParentFontCacheHydration(onSettled: () => void): () => void {
  if (!isParentFontCacheHydrating()) {
    onSettled();
    return () => undefined;
  }
  void hydrateMemoryFontCacheFromStorage();
  let fired = false;
  const fire = () => {
    if (fired) return;
    fired = true;
    clearTimeout(safetyTimer);
    storageHydrationListeners.delete(fire);
    onSettled();
  };
  const safetyTimer = setTimeout(() => {
    notifyStorageHydrationSettled();
    fire();
  }, 150);
  storageHydrationListeners.add(fire);
  return () => {
    clearTimeout(safetyTimer);
    storageHydrationListeners.delete(fire);
  };
}

function recordResolvedFontStylesheet(href: string, cssText: string): void {
  if (!href || !cssText) return;
  const had = resolvedCssTextByHref.get(href) === cssText;
  if (resolvedCssTextByHref.has(href)) {
    resolvedCssTextByHref.delete(href);
  } else if (resolvedCssTextByHref.size >= MAX_IN_MEMORY_STYLESHEETS) {
    const oldest = resolvedCssTextByHref.keys().next().value;
    if (oldest !== undefined) resolvedCssTextByHref.delete(oldest);
  }
  resolvedCssTextByHref.set(href, cssText);
  if (!had) bumpSynchronousWebFontCacheEpoch();
}

function recordResolvedFontBinaryDataUri(binaryUrl: string, dataUri: string): void {
  if (!binaryUrl || !dataUri) return;
  const had = resolvedDataUriByBinaryUrl.get(binaryUrl) === dataUri;
  if (resolvedDataUriByBinaryUrl.has(binaryUrl)) {
    resolvedDataUriByBinaryUrl.delete(binaryUrl);
  } else if (resolvedDataUriByBinaryUrl.size >= MAX_IN_MEMORY_BINARIES) {
    const oldest = resolvedDataUriByBinaryUrl.keys().next().value;
    if (oldest !== undefined) resolvedDataUriByBinaryUrl.delete(oldest);
  }
  resolvedDataUriByBinaryUrl.set(binaryUrl, dataUri);
  if (!had) bumpSynchronousWebFontCacheEpoch();
}

const BASE_CODE_POINTS: readonly number[] = (() => {
  const pts: number[] = [];
  for (let cp = 0x20; cp <= 0x7e; cp += 1) pts.push(cp);
  // Keep unconditional base codepoints strictly within Google Fonts' `latin` unicode-range
  // (U+0000-00FF, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212) so pure English/CJK pages
  // never download unused `latin-ext` (U+0100+) or `cyrillic` (U+2116) .woff2 files unless the
  // document's actual sampleText contains characters from those subsets.
  for (const ch of '−¥€£¢·•—–…‘’“”‹›«»°±×÷↑↓™®©§¶‰é') {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) pts.push(cp);
  }
  return pts;
})();

function buildSampleCodePointSet(sampleText: string, includeBase = true): Set<number> {
  const set = includeBase ? new Set<number>(BASE_CODE_POINTS) : new Set<number>();
  if (!sampleText) return set;
  let count = 0;
  for (const ch of sampleText) {
    if (count >= MAX_SAMPLE_CHARS) break;
    const cp = ch.codePointAt(0);
    if (cp !== undefined && cp > 0x20) {
      set.add(cp);
      count += 1;
    }
  }
  return set;
}

export function doesUnicodeRangeIntersectCodePoints(
  rangeValue: string,
  codePoints: ReadonlySet<number>
): boolean {
  const trimmed = rangeValue.trim();
  if (!trimmed) return true;
  const parts = trimmed.split(',');
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i].trim();
    const m = /^U\+([0-9A-Fa-f?]{1,6})(?:-([0-9A-Fa-f]{1,6}))?$/i.exec(token);
    if (!m) continue;
    let start: number;
    let end: number;
    if (m[1].includes('?')) {
      start = parseInt(m[1].replace(/\?/g, '0'), 16);
      end = parseInt(m[1].replace(/\?/g, 'F'), 16);
    } else {
      start = parseInt(m[1], 16);
      end = m[2] ? parseInt(m[2], 16) : start;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    for (const cp of codePoints) {
      if (cp >= start && cp <= end) return true;
    }
  }
  return false;
}

async function openFontCacheStorage(): Promise<Cache | null> {
  try {
    if (typeof window === 'undefined' || !('caches' in window) || !window.caches) {
      return null;
    }
    return await window.caches.open(FONT_CACHE_NAME);
  } catch {
    return null;
  }
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return typeof btoa === 'function' ? btoa(binary) : '';
}

async function fetchFontStylesheetCached(href: string): Promise<string | null> {
  if (!ALLOWED_CSS_URL_RE.test(href)) return null;
  const memCss = resolvedCssTextByHref.get(href);
  if (memCss) return memCss;
  const existing = cssTextPromiseByHref.get(href);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    const cache = await openFontCacheStorage();
    if (cache) {
      try {
        const hit = await cache.match(href);
        if (hit && hit.ok) {
          const txt = await hit.text();
          if (txt.includes('@font-face')) {
            recordResolvedFontStylesheet(href, txt);
            return txt;
          }
        }
      } catch {
        // ignore cache read failure
      }
    }
    try {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 5000) : null;
      try {
        const res = await fetch(href, {
          mode: 'cors',
          credentials: 'omit',
          signal: ctrl?.signal,
        });
        if (!res.ok) return null;
        const txt = await res.text();
        if (!txt.includes('@font-face')) return null;
        if (cache) {
          try {
            await cache.put(
              href,
              new Response(txt, {
                headers: { 'Content-Type': 'text/css; charset=utf-8' },
              })
            );
            setPersistentFontCachePresenceMarker(true);
          } catch {
            // ignore quota failure
          }
        }
        recordResolvedFontStylesheet(href, txt);
        return txt;
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch {
      return null;
    }
  })();

  cssTextPromiseByHref.set(href, task);
  task.then((res) => {
    if (!res) cssTextPromiseByHref.delete(href);
  });
  return task;
}

async function fetchFontBinaryDataUriCached(binaryUrl: string): Promise<string | null> {
  if (!ALLOWED_BINARY_URL_RE.test(binaryUrl)) return null;
  const memUri = resolvedDataUriByBinaryUrl.get(binaryUrl);
  if (memUri) return memUri;
  const existing = dataUriPromiseByBinaryUrl.get(binaryUrl);
  if (existing) return existing;

  if (dataUriPromiseByBinaryUrl.size >= MAX_IN_MEMORY_BINARIES) {
    const oldest = dataUriPromiseByBinaryUrl.keys().next().value;
    if (oldest !== undefined) dataUriPromiseByBinaryUrl.delete(oldest);
  }

  const task = (async (): Promise<string | null> => {
    const cache = await openFontCacheStorage();
    if (cache) {
      try {
        const hit = await cache.match(binaryUrl);
        if (hit && hit.ok) {
          const buf = await hit.arrayBuffer();
          if (buf.byteLength > 0) {
            const mime = binaryUrl.includes('.woff2')
              ? 'font/woff2'
              : hit.headers.get('Content-Type') || 'font/woff2';
            const b64 = arrayBufferToBase64(buf);
            if (b64) {
              const uri = `data:${mime};base64,${b64}`;
              recordResolvedFontBinaryDataUri(binaryUrl, uri);
              return uri;
            }
          }
        }
      } catch {
        // ignore cache read failure
      }
    }
    try {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 6000) : null;
      try {
        const res = await fetch(binaryUrl, {
          mode: 'cors',
          credentials: 'omit',
          signal: ctrl?.signal,
        });
        if (!res.ok) return null;
        const buf = await res.arrayBuffer();
        if (buf.byteLength === 0 || buf.byteLength > 1_500_000) return null;
        const mime = binaryUrl.includes('.woff2')
          ? 'font/woff2'
          : res.headers.get('Content-Type') || 'font/woff2';
        if (cache) {
          try {
            await cache.put(
              binaryUrl,
              new Response(buf.slice(0), {
                headers: { 'Content-Type': mime },
              })
            );
            setPersistentFontCachePresenceMarker(true);
          } catch {
            // ignore quota failure
          }
        }
        const b64 = arrayBufferToBase64(buf);
        if (!b64) return null;
        const uri = `data:${mime};base64,${b64}`;
        recordResolvedFontBinaryDataUri(binaryUrl, uri);
        return uri;
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch {
      return null;
    }
  })();

  dataUriPromiseByBinaryUrl.set(binaryUrl, task);
  task.then((res) => {
    if (!res) dataUriPromiseByBinaryUrl.delete(binaryUrl);
  });
  return task;
}

/**
 * Hydrates synchronous in-memory font stylesheet & binary maps from persistent `CacheStorage`
 * on studio/share boot so even after a full browser reload, `srcDoc` builders can inline
 * `@font-face` (`data:font/woff2;base64,...`) rules synchronously in <1ms on Frame 0.
 */
export function hydrateMemoryFontCacheFromStorage(): Promise<void> {
  if (storageHydrationPromise) return storageHydrationPromise;
  storageHydrationPromise = (async () => {
    try {
      const cache = await openFontCacheStorage();
      if (!cache || typeof cache.keys !== 'function') return;
      const keys = await cache.keys();
      const slice = keys.slice(0, MAX_IN_MEMORY_BINARIES + MAX_IN_MEMORY_STYLESHEETS);
      const stagedSheets: Array<[string, string]> = [];
      const stagedBinaries: Array<[string, string]> = [];
      await Promise.all(
        slice.map(async (req) => {
          const url = req?.url || '';
          if (!url) return;
          try {
            if (ALLOWED_CSS_URL_RE.test(url)) {
              if (resolvedCssTextByHref.has(url)) return;
              const hit = await cache.match(req);
              if (hit && hit.ok) {
                const txt = await hit.text();
                if (txt.includes('@font-face')) {
                  stagedSheets.push([url, txt]);
                }
              }
            } else if (ALLOWED_BINARY_URL_RE.test(url)) {
              if (resolvedDataUriByBinaryUrl.has(url)) return;
              const hit = await cache.match(req);
              if (hit && hit.ok) {
                const buf = await hit.arrayBuffer();
                if (buf.byteLength > 0 && buf.byteLength <= 1_500_000) {
                  const mime = url.includes('.woff2')
                    ? 'font/woff2'
                    : hit.headers.get('Content-Type') || 'font/woff2';
                  const b64 = arrayBufferToBase64(buf);
                  if (b64) {
                    stagedBinaries.push([url, `data:${mime};base64,${b64}`]);
                  }
                }
              }
            }
          } catch {
            // ignore corrupted entry
          }
        })
      );
      for (const [binUrl, dataUri] of stagedBinaries) {
        recordResolvedFontBinaryDataUri(binUrl, dataUri);
      }
      for (const [cssUrl, cssTxt] of stagedSheets) {
        recordResolvedFontStylesheet(cssUrl, cssTxt);
      }
      if (resolvedCssTextByHref.size > 0 && resolvedDataUriByBinaryUrl.size > 0) {
        setPersistentFontCachePresenceMarker(true);
      } else if (keys.length === 0) {
        setPersistentFontCachePresenceMarker(false);
      }
    } catch {
      // ignore CacheStorage enumeration failure
    } finally {
      notifyStorageHydrationSettled();
    }
  })();
  return storageHydrationPromise;
}

interface CandidateFontFaceBlock {
  body: string;
  binaryUrl: string;
}

/**
 * Collapses multi-weight `@font-face` blocks that share the exact same variable-font `binaryUrl`,
 * `font-family`, `font-style`, `font-stretch`, and `unicode-range` into a single CSS Fonts Level 4
 * weight-range `@font-face` rule (`font-weight: <min> <max>;`), eliminating 4x–10x duplicate base64
 * `.woff2` strings per card while enabling true intermediate variable weights (e.g. `750`).
 */
function mergeVariableFontFaceCandidateBlocks(
  blocks: readonly CandidateFontFaceBlock[]
): CandidateFontFaceBlock[] {
  if (blocks.length <= 1) return [...blocks];
  const merged: Array<
    CandidateFontFaceBlock & {
      minWeight: number | null;
      maxWeight: number | null;
    }
  > = [];
  const indexByKey = new Map<string, number>();

  for (const blk of blocks) {
    const fam =
      (/\bfont-family\s*:\s*["']?([^;"']+)["']?\s*;/i.exec(blk.body)?.[1] || '')
        .trim()
        .toLowerCase();
    const style =
      (/\bfont-style\s*:\s*([^;]+);/i.exec(blk.body)?.[1] || 'normal')
        .trim()
        .toLowerCase();
    const stretch =
      (/\bfont-stretch\s*:\s*([^;]+);/i.exec(blk.body)?.[1] || '100%')
        .trim()
        .toLowerCase();
    const range = (/\bunicode-range\s*:\s*([^;]+);?/i.exec(blk.body)?.[1] || '').trim();
    const weightMatch = /\bfont-weight\s*:\s*(\d{2,4})(?:\s+(\d{2,4}))?\s*;/i.exec(blk.body);

    if (!fam || !weightMatch) {
      merged.push({ ...blk, minWeight: null, maxWeight: null });
      continue;
    }
    const w1 = Number(weightMatch[1]);
    const w2 = weightMatch[2] ? Number(weightMatch[2]) : w1;
    const minW = Math.min(w1, w2);
    const maxW = Math.max(w1, w2);
    const key = `${fam}|${style}|${stretch}|${range}|${blk.binaryUrl}`;
    const existingIdx = indexByKey.get(key);
    if (existingIdx === undefined) {
      indexByKey.set(key, merged.length);
      merged.push({ ...blk, minWeight: minW, maxWeight: maxW });
    } else {
      const target = merged[existingIdx];
      target.minWeight = Math.min(target.minWeight ?? minW, minW);
      target.maxWeight = Math.max(target.maxWeight ?? maxW, maxW);
      const nextWeightStr =
        target.minWeight === target.maxWeight
          ? String(target.minWeight)
          : `${target.minWeight} ${target.maxWeight}`;
      target.body = target.body.replace(
        /\bfont-weight\s*:\s*[^;]+;/i,
        `font-weight: ${nextWeightStr};`
      );
    }
  }
  return merged.map(({ body, binaryUrl }) => ({ body, binaryUrl }));
}

/**
 * Compiles an allowlisted Google/Bunny Fonts stylesheet URL into an inline `@font-face` stylesheet
 * containing `data:font/woff2;base64,...` URIs for all `unicode-range` slices matching `sampleText`.
 */
export async function resolveInlinedWebFontCssForSandbox(
  href: string,
  sampleText: string,
  usedFamilies?: readonly string[],
  opts?: { isDelta?: boolean }
): Promise<string | null> {
  const isDelta = Boolean(opts?.isDelta);
  if (isDelta && !sampleText.trim()) return null;
  const rawCss = await fetchFontStylesheetCached(href);
  if (!rawCss) return null;

  const codePoints = buildSampleCodePointSet(sampleText, !isDelta);
  if (codePoints.size === 0) return null;
  const allowedFamilySet =
    Array.isArray(usedFamilies) && usedFamilies.length > 0
      ? new Set(
          usedFamilies
            .map((f) =>
              String(f || '')
                .replace(/^["']+|["']+$/g, '')
                .trim()
                .toLowerCase()
            )
            .filter(Boolean)
        )
      : null;

  const collectCandidates = (filterByFamily: boolean) => {
    const faceRe = /@font-face\s*\{([^}]*)\}/gi;
    const blocks: Array<{ body: string; binaryUrl: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = faceRe.exec(rawCss)) !== null) {
      const body = m[1] || '';
      if (filterByFamily && allowedFamilySet && allowedFamilySet.size > 0) {
        const famMatch = /\bfont-family\s*:\s*["']?([^;"']+)["']?\s*;/i.exec(body);
        const famName = famMatch?.[1]?.trim().toLowerCase() || '';
        if (famName && !allowedFamilySet.has(famName)) {
          continue;
        }
      }
      const rangeMatch = /\bunicode-range\s*:\s*([^;]+)/i.exec(body);
      if (isDelta && !rangeMatch) {
        continue;
      }
      if (rangeMatch && !doesUnicodeRangeIntersectCodePoints(rangeMatch[1], codePoints)) {
        continue;
      }
      const urlMatch = /\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)/i.exec(body);
      const binUrl = (urlMatch?.[1] || urlMatch?.[2] || urlMatch?.[3] || '').trim();
      if (!binUrl || !ALLOWED_BINARY_URL_RE.test(binUrl)) continue;
      blocks.push({ body, binaryUrl: binUrl });
      if (blocks.length >= MAX_SLICES_PER_REQUEST) break;
    }
    return blocks;
  };

  let candidateBlocks = collectCandidates(Boolean(allowedFamilySet && allowedFamilySet.size > 0));
  if (candidateBlocks.length === 0 && allowedFamilySet && allowedFamilySet.size > 0) {
    candidateBlocks = collectCandidates(false);
  }

  if (candidateBlocks.length === 0) return null;
  candidateBlocks = mergeVariableFontFaceCandidateBlocks(candidateBlocks);

  const resolvedBlocks = await Promise.all(
    candidateBlocks.map(async ({ body, binaryUrl }) => {
      const dataUri = await fetchFontBinaryDataUriCached(binaryUrl);
      if (!dataUri) return null;
      const inlinedBody = body
        .replace(
          /\burl\(\s*(?:"[^"]+"|'[^']+'|[^)\s'"]+)\s*\)/i,
          `url("${dataUri}")`
        )
        .replace(/\bfont-display\s*:\s*[^;]+;?/i, 'font-display: block;');
      return `@font-face {${inlinedBody}}`;
    })
  );

  const validRules = resolvedBlocks.filter((r): r is string => Boolean(r));
  return validRules.length > 0 ? validRules.join('\n') : null;
}

const STATIC_HTML_RAW_BLOCK_RE =
  /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)(?:<\/style\s*>|$)/gi;

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  lsaquo: '‹',
  rsaquo: '›',
  laquo: '«',
  raquo: '»',
  times: '×',
  divide: '÷',
  middot: '·',
  bull: '•',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  yen: '¥',
  euro: '€',
  pound: '£',
  cent: '¢',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  plusmn: '±',
  minus: '−',
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓',
  harr: '↔',
  hearts: '♥',
  diams: '♦',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  aacute: 'á',
  agrave: 'à',
  acirc: 'â',
  auml: 'ä',
  atilde: 'ã',
  aring: 'å',
  iacute: 'í',
  oacute: 'ó',
  ouml: 'ö',
  uacute: 'ú',
  uuml: 'ü',
  ntilde: 'ñ',
  ccedil: 'ç',
  szlig: 'ß',
  oelig: 'œ',
  aelig: 'æ',
};

function safeFromCodePoint(cp: number, fallback: string): string {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return fallback;
  }
  try {
    return String.fromCodePoint(cp);
  } catch {
    return fallback;
  }
}

function decodeHtmlEntitiesForFontSample(raw: string): string {
  if (!raw || raw.indexOf('&') === -1) return raw;
  return raw.replace(
    /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z]{2,10}));/g,
    (full, dec?: string, hex?: string, named?: string) => {
      if (dec) return safeFromCodePoint(parseInt(dec, 10), full);
      if (hex) return safeFromCodePoint(parseInt(hex, 16), full);
      if (named) {
        const hit = NAMED_HTML_ENTITIES[named.toLowerCase()];
        if (hit) return hit;
      }
      return full;
    }
  );
}

function decodeJsEscapesForFontSample(raw: string): string {
  if (!raw || raw.indexOf('\\u') === -1) return raw;
  return raw.replace(
    /\\u(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/g,
    (full, braced?: string, fixed?: string) =>
      safeFromCodePoint(parseInt(braced || fixed || '0', 16), full)
  );
}

function decodeCssContentEscapesForFontSample(raw: string): string {
  if (!raw || raw.indexOf('\\') === -1) return raw;
  return raw.replace(/\\([0-9a-fA-F]{1,6})\s?/g, (full, hex: string) =>
    safeFromCodePoint(parseInt(hex, 16), full)
  );
}

/**
 * Extracts up to `MAX_SAMPLE_CHARS` unique visible characters from raw HTML (including attribute
 * labels, decoded HTML entities, CSS `content: "..."` pseudo-element glyphs, and non-ASCII /
 * `\uXXXX`-escaped glyphs inside `<script>` string literals for JS-rendered prototypes).
 */
export function extractStaticWebFontSampleText(html: string, extraSampleText = ''): string {
  const seen = new Set<string>();
  let out = '';
  const pushUnique = (str: string, nonAsciiOnly = false) => {
    if (!str || out.length >= MAX_SAMPLE_CHARS) return;
    for (const ch of str) {
      if (out.length >= MAX_SAMPLE_CHARS) break;
      const cp = ch.codePointAt(0);
      if (cp === undefined || cp <= 0x20) continue;
      if (nonAsciiOnly && cp <= 0x7e) continue;
      if (!seen.has(ch)) {
        seen.add(ch);
        out += ch;
      }
    }
  };

  if (html) {
    STATIC_HTML_RAW_BLOCK_RE.lastIndex = 0;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    const scanMarkupChunk = (chunk: string) => {
      if (!chunk || out.length >= MAX_SAMPLE_CHARS) return;
      const attrRe = /\b(?:placeholder|aria-label|title|value)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(chunk)) !== null && out.length < MAX_SAMPLE_CHARS) {
        pushUnique(decodeHtmlEntitiesForFontSample(am[1] || am[2] || ''));
      }
      const textOnly = decodeHtmlEntitiesForFontSample(chunk.replace(/<[^>]+>/g, ' '));
      pushUnique(textOnly);
    };

    while ((m = STATIC_HTML_RAW_BLOCK_RE.exec(html)) !== null && out.length < MAX_SAMPLE_CHARS) {
      if (m.index > lastIdx) {
        scanMarkupChunk(html.slice(lastIdx, m.index));
      }
      const scriptBody = m[1];
      const styleBody = m[2];
      if (scriptBody) {
        // Capture all CJK & typographic non-ASCII glyphs (including \uXXXX escapes) rendered dynamically by author <script>
        pushUnique(decodeJsEscapesForFontSample(scriptBody), true);
      } else if (styleBody && /\bcontent\s*:/i.test(styleBody)) {
        const contentRe = /\bcontent\s*:\s*(?:"((?:\\.|[^"\\])+)"|'((?:\\.|[^'\\])+)')/gi;
        let cm: RegExpExecArray | null;
        while ((cm = contentRe.exec(styleBody)) !== null && out.length < MAX_SAMPLE_CHARS) {
          pushUnique(decodeCssContentEscapesForFontSample(cm[1] || cm[2] || ''));
        }
      }
      lastIdx = m.index + m[0].length;
      if (m[0].length === 0) STATIC_HTML_RAW_BLOCK_RE.lastIndex += 1;
    }
    if (lastIdx < html.length && out.length < MAX_SAMPLE_CHARS) {
      scanMarkupChunk(html.slice(lastIdx));
    }
  }

  if (extraSampleText) {
    pushUnique(decodeJsEscapesForFontSample(decodeHtmlEntitiesForFontSample(extraSampleText)));
  }
  return out;
}

function escapeAttrForHeadStyle(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function collectDocumentFontHrefsAndAliases(
  html: string,
  extraCssList: readonly string[] = [],
  preAutoResolution?: AutoGoogleFontResolution
): {
  cacheableHrefs: string[];
  nonCacheableExternalCount: number;
  aliases: Array<[string, string]>;
} {
  const autoRes = preAutoResolution ?? resolveAutoGoogleFontResolution(html, extraCssList);
  const cacheableHrefs: string[] = [];
  let nonCacheableExternalCount = 0;
  const aliasMap = new Map<string, [string, string]>();

  for (const pair of autoRes.aliases) {
    if (pair[0] && pair[1]) {
      aliasMap.set(pair[0].toLowerCase(), [pair[0], pair[1]]);
    }
  }

  const addHref = (rawHref: string) => {
    const decoded = rawHref.replace(/&amp;/gi, '&').trim();
    if (!decoded) return;
    if (ALLOWED_CSS_URL_RE.test(decoded)) {
      if (!cacheableHrefs.includes(decoded)) cacheableHrefs.push(decoded);
    } else if (EXTERNAL_NON_CACHEABLE_FONT_URL_RE.test(decoded)) {
      nonCacheableExternalCount += 1;
    }
  };

  if (autoRes.href) {
    addHref(autoRes.href);
  }

  const styleChunks: string[] = [...extraCssList.filter(Boolean)];
  if (html) {
    STATIC_HTML_RAW_BLOCK_RE.lastIndex = 0;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    const scanMarkupLinks = (chunk: string) => {
      if (!chunk || chunk.indexOf('<link') === -1) return;
      const linkRe = /<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
      let lm: RegExpExecArray | null;
      while ((lm = linkRe.exec(chunk)) !== null) {
        const attrs = lm[1] || '';
        if (!/\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)/i.test(attrs)) continue;
        const hm = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
        if (hm) addHref(hm[1] || hm[2] || '');
        const am = /\bdata-hd-font-aliases\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
        const aliasRaw = (am?.[1] || am?.[2] || '').trim();
        if (aliasRaw) {
          for (const part of aliasRaw.split('|')) {
            const eq = part.indexOf('=');
            if (eq > 0) {
              const aName = part.slice(0, eq).trim();
              const cName = part.slice(eq + 1).trim();
              if (aName && cName && !aliasMap.has(aName.toLowerCase())) {
                aliasMap.set(aName.toLowerCase(), [aName, cName]);
              }
            }
          }
        }
      }
    };

    while ((m = STATIC_HTML_RAW_BLOCK_RE.exec(html)) !== null) {
      if (m.index > lastIdx) {
        scanMarkupLinks(html.slice(lastIdx, m.index));
      }
      if (m[2]) {
        styleChunks.push(m[2]);
      }
      lastIdx = m.index + m[0].length;
      if (m[0].length === 0) STATIC_HTML_RAW_BLOCK_RE.lastIndex += 1;
    }
    if (lastIdx < html.length) {
      scanMarkupLinks(html.slice(lastIdx));
    }
  }

  const importRe =
    /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')/gi;
  for (const css of styleChunks) {
    if (!css || css.indexOf('@import') === -1) continue;
    importRe.lastIndex = 0;
    let im: RegExpExecArray | null;
    while ((im = importRe.exec(css)) !== null) {
      addHref(im[1] || im[2] || im[3] || im[4] || im[5] || '');
    }
  }

  return {
    cacheableHrefs,
    nonCacheableExternalCount,
    aliases: Array.from(aliasMap.values()),
  };
}

const TOKEN_ALIAS_DEPS: Readonly<Record<string, string>> = {
  '--font': '--font-body',
  '--font-sans': '--font-body',
  '--font-heading': '--font-display',
  '--mono': '--font-mono',
};

/**
 * Filters base `tokens.css` custom-property declarations down to only those NOT shadowed by
 * author `<style>` / explicit Tweaks AND actually referenced by the document, preventing unused
 * base tokens (such as `:root { --font-mono: "JetBrains Mono" }` on a prototype that overrides
 * `--font-mono: ui-monospace` or never uses monospace) from blocking synchronous RAM font hits
 * or triggering unnecessary `.woff2` binary downloads.
 */
function filterActiveExtraCssForDocument(
  html: string,
  extraCssList: readonly string[]
): string[] {
  if (extraCssList.length === 0) return [];
  const tweaksCss = extraCssList[0] || '';
  const baseTokensList = extraCssList.slice(1).filter(Boolean);
  if (baseTokensList.length === 0) return tweaksCss ? [tweaksCss] : [];

  const authorCssChunks: string[] = tweaksCss ? [tweaksCss] : [];
  if (html) {
    STATIC_HTML_RAW_BLOCK_RE.lastIndex = 0;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    const collectInlineStyles = (seg: string) => {
      const inlineRe = /\bstyle\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
      let sm: RegExpExecArray | null;
      while ((sm = inlineRe.exec(seg)) !== null) {
        const sv = sm[1] || sm[2] || '';
        if (sv) authorCssChunks.push(sv);
      }
    };
    while ((m = STATIC_HTML_RAW_BLOCK_RE.exec(html)) !== null) {
      if (m.index > lastIdx) collectInlineStyles(html.slice(lastIdx, m.index));
      if (m[2]) authorCssChunks.push(m[2]);
      lastIdx = m.index + m[0].length;
      if (m[0].length === 0) STATIC_HTML_RAW_BLOCK_RE.lastIndex += 1;
    }
    if (lastIdx < html.length) collectInlineStyles(html.slice(lastIdx));
  }

  const authorCombined = authorCssChunks.join('\n');
  const overriddenVars = new Set<string>();
  const varDefRe = /(?:^|[;{]\s*)(--[a-z0-9_-]+)\s*:/gi;
  let dm: RegExpExecArray | null;
  while ((dm = varDefRe.exec(authorCombined)) !== null) {
    overriddenVars.add(dm[1].toLowerCase());
  }

  const referencedVars = new Set<string>();
  const varRefRe = /\bvar\(\s*(--[a-z0-9_-]+)/gi;
  let rm: RegExpExecArray | null;
  while ((rm = varRefRe.exec(authorCombined)) !== null) {
    const v = rm[1].toLowerCase();
    referencedVars.add(v);
    const mapped = TOKEN_ALIAS_DEPS[v];
    if (mapped && !overriddenVars.has(v)) {
      referencedVars.add(mapped);
    }
  }
  const baseCombined = baseTokensList.join('\n');
  // Also preserve vars referenced by non-:root element rules inside tokens.css itself
  const nonRootBase = baseCombined.replace(/:root\s*\{[^}]*\}/gi, ' ');
  while ((rm = varRefRe.exec(nonRootBase)) !== null) {
    const v = rm[1].toLowerCase();
    referencedVars.add(v);
    const mapped = TOKEN_ALIAS_DEPS[v];
    if (mapped) referencedVars.add(mapped);
  }
  // If author HTML has no explicit font-family declarations at all, keep --font-body & --font-display active
  if (!/\bfont(?:-family)?\s*:/i.test(authorCombined)) {
    referencedVars.add('--font-body');
    referencedVars.add('--font-display');
  }

  const filteredBase = baseTokensList.map((css) =>
    css.replace(
      /(--(?:font(?:-[a-z0-9_-]+)?|[a-z0-9_-]+-font|ff-[a-z0-9_-]+|mono|sans|serif))\s*:\s*[^;{}]+;?/gi,
      (full, rawVar: string) => {
        const v = rawVar.toLowerCase();
        if (overriddenVars.has(v)) return '';
        if (!referencedVars.has(v)) return '';
        return full;
      }
    )
  );
  return [tweaksCss, ...filteredBase].filter(Boolean);
}

function collectActiveCanonicalFamilies(
  html: string,
  activeExtraCss: readonly string[]
): Set<string> | null {
  const res = resolveAutoGoogleFontResolution(html, activeExtraCss);
  const fams = new Set<string>();
  for (const [, canon] of res.aliases) {
    if (canon) fams.add(canon.trim().toLowerCase());
  }
  const addFromHref = (href: string) => {
    const re = /[?&]family=([^&#"'\s)]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(href)) !== null) {
      for (const seg of m[1].split('|')) {
        const base = decodeURIComponent(seg.split(':')[0].replace(/\+/g, ' '))
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        if (base) fams.add(base);
      }
    }
  };
  if (res.href) addFromHref(res.href);
  const { cacheableHrefs } = collectDocumentFontHrefsAndAliases(html, activeExtraCss, res);
  for (const h of cacheableHrefs) {
    if (h !== res.href) addFromHref(h);
  }
  return fams.size > 0 ? fams : null;
}

function resolveSynchronousWebFontHeadBlockFromRam(
  input: SynchronousWebFontResolveInput
): SynchronousWebFontResolveResult | null {
  const isBrowser = typeof window !== 'undefined';
  if (!isBrowser && resolvedCssTextByHref.size === 0) return null;

  const extraCssList = input.extraCssList || [];
  const { cacheableHrefs, nonCacheableExternalCount, aliases } = collectDocumentFontHrefsAndAliases(
    input.html,
    extraCssList,
    input.autoResolution
  );
  if (cacheableHrefs.length === 0) return null;

  const activeExtraCss = filterActiveExtraCssForDocument(input.html, extraCssList);
  const activeCanonicalSet = collectActiveCanonicalFamilies(input.html, activeExtraCss);
  const activeFamilyList = activeCanonicalSet ? Array.from(activeCanonicalSet) : undefined;

  const sampleText = extractStaticWebFontSampleText(input.html, input.extraSampleText || '');
  const codePoints = buildSampleCodePointSet(sampleText, true);

  const inlinedHrefs = new Set<string>();
  const inlinedRules: string[] = [];

  for (const href of cacheableHrefs) {
    const rawCss = resolvedCssTextByHref.get(href);
    if (!rawCss) {
      if (isBrowser) {
        void resolveInlinedWebFontCssForSandbox(href, sampleText, activeFamilyList);
      }
      continue;
    }
    const faceRe = /@font-face\s*\{([^}]*)\}/gi;
    const rawCandidatesForHref: CandidateFontFaceBlock[] = [];
    let missingSlice = false;
    let sawCandidate = false;
    let m: RegExpExecArray | null;
    while ((m = faceRe.exec(rawCss)) !== null) {
      const body = m[1] || '';
      if (activeCanonicalSet && activeCanonicalSet.size > 0) {
        const famMatch = /\bfont-family\s*:\s*["']?([^;"']+)["']?\s*;/i.exec(body);
        const famName = famMatch?.[1]?.trim().toLowerCase() || '';
        if (famName && !activeCanonicalSet.has(famName)) {
          continue;
        }
      }
      const rangeMatch = /\bunicode-range\s*:\s*([^;]+)/i.exec(body);
      if (rangeMatch && !doesUnicodeRangeIntersectCodePoints(rangeMatch[1], codePoints)) {
        continue;
      }
      const urlMatch = /\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)/i.exec(body);
      const binUrl = (urlMatch?.[1] || urlMatch?.[2] || urlMatch?.[3] || '').trim();
      if (!binUrl || !ALLOWED_BINARY_URL_RE.test(binUrl)) continue;
      sawCandidate = true;
      if (!resolvedDataUriByBinaryUrl.has(binUrl)) {
        missingSlice = true;
        break;
      }
      rawCandidatesForHref.push({ body, binaryUrl: binUrl });
      if (rawCandidatesForHref.length >= MAX_SLICES_PER_REQUEST) break;
    }

    if (missingSlice || !sawCandidate || rawCandidatesForHref.length === 0) {
      if (isBrowser && missingSlice) {
        void resolveInlinedWebFontCssForSandbox(href, sampleText, activeFamilyList);
      }
      continue;
    }

    const mergedCandidates = mergeVariableFontFaceCandidateBlocks(rawCandidatesForHref);
    const matchingRulesForHref: string[] = [];
    for (const { body, binaryUrl } of mergedCandidates) {
      const dataUri = resolvedDataUriByBinaryUrl.get(binaryUrl);
      if (!dataUri) continue;
      const inlinedBody = body
        .replace(/\burl\(\s*(?:"[^"]+"|'[^']+'|[^)\s'"]+)\s*\)/i, `url("${dataUri}")`)
        .replace(/\bfont-display\s*:\s*[^;]+;?/i, 'font-display: block;');
      matchingRulesForHref.push(
        `@font-face {${inlinedBody}}`.replace(/<\/(style)/gi, '<\\/$1')
      );
      if (inlinedRules.length + matchingRulesForHref.length >= MAX_SLICES_PER_REQUEST) break;
    }
    if (matchingRulesForHref.length === 0) continue;

    inlinedHrefs.add(href);
    inlinedRules.push(...matchingRulesForHref);
  }

  if (inlinedHrefs.size === 0 || inlinedRules.length === 0) return null;

  const useShimAttr = input.includeSandboxShimAttr !== false;
  const shimAttr = useShimAttr ? ' data-od-sandbox-shim' : '';
  let nonAsciiSample = '';
  for (const ch of sampleText) {
    if ((ch.codePointAt(0) ?? 0) > 127) nonAsciiSample += ch;
  }
  const hrefsAttr = escapeAttrForHeadStyle(Array.from(inlinedHrefs).join(' '));
  const sampleAttr = nonAsciiSample
    ? ` data-hd-inlined-sample="${escapeAttrForHeadStyle(nonAsciiSample)}"`
    : '';
  const cachedStyleTag = `<style${shimAttr} id="hidesign-cached-webfonts" data-hd-inlined-hrefs="${hrefsAttr}"${sampleAttr}>\n${inlinedRules.join('\n')}\n</style>`;

  let aliasStyleTag = '';
  if (aliases.length > 0) {
    const authorDeclaredFaces = extractDeclaredCssFontFaceFamilies(input.html, extraCssList);
    const aliasRules: string[] = [];
    const appliedAliasKeys: string[] = [];
    for (const [aliasFam, canonFam] of aliases) {
      const lowerAlias = aliasFam.trim().toLowerCase();
      const lowerCanon = canonFam.trim().toLowerCase();
      if (!lowerAlias || !lowerCanon || authorDeclaredFaces.has(lowerAlias)) continue;
      const safeAlias = aliasFam.replace(/["\\]/g, '').trim();
      if (!safeAlias) continue;
      let matched = false;
      for (const ruleStr of inlinedRules) {
        const fm = /\bfont-family\s*:\s*["']?([^;"']+)["']?\s*;/i.exec(ruleStr);
        if (fm?.[1]?.trim().toLowerCase() === lowerCanon) {
          aliasRules.push(
            ruleStr.replace(/\bfont-family\s*:\s*[^;]+;/i, `font-family: "${safeAlias}";`)
          );
          matched = true;
        }
      }
      if (matched) appliedAliasKeys.push(lowerAlias);
    }
    if (aliasRules.length > 0) {
      const appliedAttr = escapeAttrForHeadStyle(appliedAliasKeys.join('|'));
      aliasStyleTag = `\n<style${shimAttr} id="hidesign-webfont-aliases" data-hd-applied-aliases="${appliedAttr}">\n${aliasRules.join('\n')}\n</style>`;
    }
  }

  return {
    styleTagsHtml: `${cachedStyleTag}${aliasStyleTag}`,
    inlinedHrefs,
    allExternalFontsInlined:
      inlinedHrefs.size === cacheableHrefs.length && nonCacheableExternalCount === 0,
  };
}

registerSynchronousWebFontResolver(resolveSynchronousWebFontHeadBlockFromRam);

export interface PrewarmWebFontDocumentInput {
  html: string;
  extraCssList?: readonly string[];
  extraSampleText?: string;
}

/**
 * Proactively deduplicates and warms allowlisted Google / Bunny Font stylesheets + active `.woff2`
 * subset binaries across one or more prototype HTML screens into both `CacheStorage` and
 * synchronous in-memory maps (`resolvedCssTextByHref` + `resolvedDataUriByBinaryUrl`).
 */
export async function prewarmWebFontsForHtml(
  documents: readonly PrewarmWebFontDocumentInput[]
): Promise<void> {
  if (!documents || documents.length === 0) return;
  const entryByHref = new Map<string, { sample: string; families: Set<string> | null }>();
  for (const doc of documents) {
    if (!doc || !doc.html) continue;
    const extraCss = doc.extraCssList || [];
    const { cacheableHrefs } = collectDocumentFontHrefsAndAliases(doc.html, extraCss);
    if (cacheableHrefs.length === 0) continue;
    const activeExtra = filterActiveExtraCssForDocument(doc.html, extraCss);
    const activeFams = collectActiveCanonicalFamilies(doc.html, activeExtra);
    const sample = extractStaticWebFontSampleText(doc.html, doc.extraSampleText || '');
    for (const href of cacheableHrefs) {
      const prev = entryByHref.get(href);
      const mergedSample =
        prev && prev.sample.length >= MAX_SAMPLE_CHARS
          ? prev.sample
          : extractStaticWebFontSampleText('', `${prev?.sample || ''}${sample}`);
      let mergedFams: Set<string> | null = null;
      if (prev && prev.families === null) {
        mergedFams = null;
      } else if (activeFams === null) {
        mergedFams = null;
      } else {
        mergedFams = new Set<string>(prev?.families || []);
        for (const f of activeFams) mergedFams.add(f);
      }
      entryByHref.set(href, { sample: mergedSample, families: mergedFams });
    }
  }
  if (entryByHref.size === 0) return;
  await Promise.all(
    Array.from(entryByHref.entries()).map(async ([href, { sample, families }]) => {
      await resolveInlinedWebFontCssForSandbox(
        href,
        sample,
        families && families.size > 0 ? Array.from(families) : undefined
      );
    })
  );
}

/**
 * Test/diagnostic helper allowing isolated unit tests to clear or seed in-memory cached fonts.
 */
export function resetInMemoryParentFontCacheForTests(): void {
  cssTextPromiseByHref.clear();
  dataUriPromiseByBinaryUrl.clear();
  resolvedCssTextByHref.clear();
  resolvedDataUriByBinaryUrl.clear();
  storageHydrationPromise = null;
  storageHydrationSettled = false;
  storageHydrationListeners.clear();
  setPersistentFontCachePresenceMarker(false);
  bumpSynchronousWebFontCacheEpoch();
}

let responderRefCount = 0;
let activeCleanup: (() => void) | null = null;

function notifyMountedSandboxFramesHostReady(): void {
  try {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
      return;
    }
    const frames = document.querySelectorAll('iframe');
    for (let i = 0; i < frames.length; i += 1) {
      try {
        frames[i].contentWindow?.postMessage({ type: 'HIDESIGN_FONT_CACHE_HOST_READY' }, '*');
      } catch {
        // ignore detached or cross-origin frame
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Installs a singleton `window` message responder on the parent studio / share host that answers
 * `HIDESIGN_REQUEST_FONT_CACHE` requests from sandboxed `srcdoc` preview iframes using persistent
 * `CacheStorage` + in-memory deduplicated font binary caches.
 */
export function installParentWebFontCacheResponder(): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined;
  }
  responderRefCount += 1;
  if (!activeCleanup) {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: unknown;
        hrefs?: unknown;
        sampleText?: unknown;
        usedFamilies?: unknown;
        isDelta?: unknown;
      } | null;
      if (!data || data.type !== 'HIDESIGN_REQUEST_FONT_CACHE') return;
      const sourceWin = event.source as WindowProxy | null;
      if (!sourceWin || sourceWin === window || typeof sourceWin.postMessage !== 'function') {
        return;
      }
      const rawHrefs = Array.isArray(data.hrefs) ? data.hrefs : [];
      const hrefs = rawHrefs
        .filter((h): h is string => typeof h === 'string' && ALLOWED_CSS_URL_RE.test(h))
        .slice(0, 6);
      if (hrefs.length === 0) return;
      const isDelta = Boolean(data.isDelta);
      const sampleText = typeof data.sampleText === 'string' ? data.sampleText.slice(0, 2000) : '';
      const usedFamilies = Array.isArray(data.usedFamilies)
        ? data.usedFamilies
            .filter((f): f is string => typeof f === 'string' && f.length > 0 && f.length <= 80)
            .slice(0, 16)
        : undefined;

      void Promise.all(
        hrefs.map(async (href) => {
          const cssText = await resolveInlinedWebFontCssForSandbox(href, sampleText, usedFamilies, {
            isDelta,
          });
          return cssText ? { href, cssText } : null;
        })
      ).then((entries) => {
        const hits = entries.filter(
          (e): e is { href: string; cssText: string } => e !== null
        );
        try {
          if (hits.length === 0) {
            sourceWin.postMessage(
              {
                type: 'HIDESIGN_FONT_CACHE_MISS',
                hrefs,
                isDelta,
              },
              '*'
            );
            return;
          }
          sourceWin.postMessage(
            {
              type: 'HIDESIGN_FONT_CACHE_HIT',
              hits,
              isDelta,
            },
            '*'
          );
        } catch {
          // frame already unmounted
        }
      });
    };
    window.addEventListener('message', onMessage);
    activeCleanup = () => {
      window.removeEventListener('message', onMessage);
      activeCleanup = null;
    };
  }

  void hydrateMemoryFontCacheFromStorage();

  // Handshake with any SSR-rendered <iframe srcdoc> that booted before React hydration finished
  notifyMountedSandboxFramesHostReady();
  const earlyHandshakeTimer = setTimeout(notifyMountedSandboxFramesHostReady, 80);

  let released = false;
  return () => {
    clearTimeout(earlyHandshakeTimer);
    if (released) return;
    released = true;
    responderRefCount = Math.max(0, responderRefCount - 1);
    if (responderRefCount === 0 && activeCleanup) {
      activeCleanup();
    }
  };
}

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function' &&
  typeof document !== 'undefined'
) {
  installParentWebFontCacheResponder();
}
