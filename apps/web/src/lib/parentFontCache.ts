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

const FONT_CACHE_NAME = 'hidesign-webfont-v1';
const ALLOWED_CSS_URL_RE = /^https:\/\/(?:fonts\.googleapis\.com|fonts\.bunny\.net)\/css2?\?/i;
const ALLOWED_BINARY_URL_RE =
  /^https:\/\/(?:fonts\.gstatic\.com|fonts\.bunny\.net|fonts\.googleapis\.com)\//i;

const MAX_SLICES_PER_REQUEST = 240;
const MAX_IN_MEMORY_BINARIES = 240;
const MAX_SAMPLE_CHARS = 1600;

const cssTextPromiseByHref = new Map<string, Promise<string | null>>();
const dataUriPromiseByBinaryUrl = new Map<string, Promise<string | null>>();

const BASE_CODE_POINTS: readonly number[] = (() => {
  const pts: number[] = [];
  for (let cp = 0x20; cp <= 0x7e; cp += 1) pts.push(cp);
  for (const ch of '−¥€£¢·•—–…‘’“”‹›«»°±×÷→←↑↓↗↘↙↖↔↕✓✔✕✖✗✘★☆♥♦⚡⚠⌘⌥⇧⏎↵⇥␣№℗™®©§¶†‡‰‱éĀ') {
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
  const existing = cssTextPromiseByHref.get(href);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    const cache = await openFontCacheStorage();
    if (cache) {
      try {
        const hit = await cache.match(href);
        if (hit && hit.ok) {
          const txt = await hit.text();
          if (txt.includes('@font-face')) return txt;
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
          } catch {
            // ignore quota failure
          }
        }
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
            if (b64) return `data:${mime};base64,${b64}`;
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
          } catch {
            // ignore quota failure
          }
        }
        const b64 = arrayBufferToBase64(buf);
        return b64 ? `data:${mime};base64,${b64}` : null;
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
        if (hits.length === 0) return;
        try {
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
