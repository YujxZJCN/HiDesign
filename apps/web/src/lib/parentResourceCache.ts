import {
  buildIconPackSymbolUri,
  buildResourcesFontFaceCss,
  resolveWorkspaceResourceByUri,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import type { PreInlinedResourceEntry } from '@hidesign/open-design-kit/preview-runtime';

const RESOURCE_CACHE_NAME = 'hidesign-resource-blobs-v1';
const MAX_RAM_RESOURCE_BLOBS = 128;

const ramBufferBySha = new Map<string, { buffer: ArrayBuffer; mimeType: string }>();
const inflightFetchByUrl = new Map<string, Promise<{ buffer: ArrayBuffer; mimeType: string } | null>>();

function recordRamBuffer(sha256: string, buffer: ArrayBuffer, mimeType: string): void {
  if (ramBufferBySha.has(sha256)) {
    ramBufferBySha.delete(sha256);
  } else if (ramBufferBySha.size >= MAX_RAM_RESOURCE_BLOBS) {
    const oldest = ramBufferBySha.keys().next().value;
    if (oldest !== undefined) ramBufferBySha.delete(oldest);
  }
  ramBufferBySha.set(sha256, { buffer, mimeType });
}

function encodeUtf8ToBase64(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  if (typeof btoa === 'function') {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) {
      bin += String.fromCharCode(bytes[i]!);
    }
    return btoa(bin);
  }
  return '';
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(buf).toString('base64');
  }
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    bin += String.fromCharCode(...slice);
  }
  return typeof btoa === 'function' ? btoa(bin) : '';
}

async function openResourceCacheStorage(): Promise<Cache | null> {
  try {
    if (typeof window === 'undefined' || !('caches' in window) || !window.caches) {
      return null;
    }
    return await window.caches.open(RESOURCE_CACHE_NAME);
  } catch {
    return null;
  }
}

export interface ParentResourceFetchTransport {
  /** Custom blob URL builder (e.g. `/api/share/<slug>/res?sha=<sha256>&token=<hmac>` on public share pages) */
  buildBlobFetchUrl?: (sha256: string, uri: string) => string;
  /** Optional lazy/in-flight resource metadata refresher invoked if a `res://` URI misses the current RAM snapshot */
  reloadResourcesOnMiss?: () => Promise<readonly WorkspaceResourceRecord[]>;
}

/**
 * Handshakes with any SSR-rendered `<iframe srcdoc>` that booted and posted `HIDESIGN_RES_FETCH`
 * before React finished hydrating the parent window responder.
 */
export function notifyMountedSandboxFramesResourceHostReady(): void {
  if (typeof document === 'undefined') return;
  try {
    const frames = document.querySelectorAll('iframe');
    for (let i = 0; i < frames.length; i += 1) {
      try {
        frames[i]?.contentWindow?.postMessage({ type: 'HIDESIGN_RES_HOST_READY' }, '*');
      } catch {
        // frame already unmounted
      }
    }
  } catch {
    // ignore DOM query errors
  }
}

export async function fetchCasBlobCached(
  sha256: string,
  uri: string,
  fallbackMime: string,
  transport?: ParentResourceFetchTransport
): Promise<{ buffer: ArrayBuffer; mimeType: string } | null> {
  const cleanSha = (sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanSha)) return null;

  const ramHit = ramBufferBySha.get(cleanSha);
  if (ramHit) return ramHit;

  const fetchUrl = transport?.buildBlobFetchUrl
    ? transport.buildBlobFetchUrl(cleanSha, uri)
    : `/api/resources/blob/${encodeURIComponent(cleanSha)}`;
  const cacheKeyUrl = `/__hidesign_cas_sha256__/${cleanSha}`;

  const existing = inflightFetchByUrl.get(fetchUrl);
  if (existing) return existing;

  const task = (async () => {
    const cache = await openResourceCacheStorage();
    if (cache) {
      try {
        const hit = await cache.match(cacheKeyUrl);
        if (hit && hit.ok) {
          const mime = hit.headers.get('content-type') || fallbackMime;
          const ab = await hit.arrayBuffer();
          recordRamBuffer(cleanSha, ab, mime);
          return { buffer: ab, mimeType: mime };
        }
      } catch {
        // fallback to network
      }
    }

    try {
      const res = await fetch(fetchUrl, { credentials: 'same-origin' });
      if (!res.ok) return null;
      const mime = res.headers.get('content-type') || fallbackMime;
      const ab = await res.arrayBuffer();
      recordRamBuffer(cleanSha, ab, mime);
      if (cache) {
        try {
          await cache.put(
            cacheKeyUrl,
            new Response(ab.slice(0), {
              status: 200,
              headers: { 'Content-Type': mime },
            })
          );
        } catch {
          // ignore CacheStorage quota errors
        }
      }
      return { buffer: ab, mimeType: mime };
    } catch {
      return null;
    } finally {
      inflightFetchByUrl.delete(fetchUrl);
    }
  })();

  inflightFetchByUrl.set(fetchUrl, task);
  return task;
}

/**
 * Synchronously builds `resourceInlineMap` from already-loaded lightweight `WorkspaceResourceRecord`
 * metadata (`inlinePreviewText` `<24KB` SVGs, dual-polarity dark SVGs, `icon-pack` individual icons,
 * `posterDataUrl` covers, and RAM-cached binary blobs) so frame-0 `srcdoc` compilation renders
 * vectors and icons in `0ms` without flashing or round-tripping.
 */
export function buildSynchronousResourceInlineMap(
  resources: readonly WorkspaceResourceRecord[] | undefined
): Record<string, PreInlinedResourceEntry> {
  const map: Record<string, PreInlinedResourceEntry> = {};
  if (!resources || resources.length === 0) return map;

  for (const res of resources) {
    if (res.kind === 'icon-pack' && res.metaJson.kind === 'icon-pack' && res.metaJson.icons) {
      for (const [iconName, svgText] of Object.entries(res.metaJson.icons)) {
        const iconUri = buildIconPackSymbolUri(res.slug, iconName);
        const b64 = encodeUtf8ToBase64(svgText);
        if (b64) {
          map[iconUri] = {
            uri: iconUri,
            mimeType: 'image/svg+xml',
            dataUrl: `data:image/svg+xml;base64,${b64}`,
            text: svgText,
          };
        }
      }
    }

    if (
      res.inlinePreviewText &&
      (res.kind === 'vector' || res.kind === 'image' || res.kind === 'motion')
    ) {
      const b64 = encodeUtf8ToBase64(res.inlinePreviewText);
      const darkB64 = res.darkInlinePreviewText
        ? encodeUtf8ToBase64(res.darkInlinePreviewText)
        : '';
      if (b64) {
        map[res.uri] = {
          uri: res.uri,
          mimeType: res.mimeType,
          sha256: res.sha256,
          dataUrl: `data:${res.mimeType};base64,${b64}`,
          text: res.inlinePreviewText,
          ...(darkB64
            ? {
                darkDataUrl: `data:${res.darkVariantMimeType || 'image/svg+xml'};base64,${darkB64}`,
                darkMimeType: res.darkVariantMimeType || 'image/svg+xml',
              }
            : {}),
          meta: res.metaJson as unknown as Record<string, unknown>,
        };
      }
      continue;
    }

    const ramHit = ramBufferBySha.get(res.sha256);
    if (ramHit && ramHit.buffer.byteLength <= 64 * 1024) {
      const b64 = arrayBufferToBase64(ramHit.buffer);
      const darkRam = res.darkVariantSha256 ? ramBufferBySha.get(res.darkVariantSha256) : undefined;
      map[res.uri] = {
        uri: res.uri,
        mimeType: ramHit.mimeType,
        sha256: res.sha256,
        dataUrl: `data:${ramHit.mimeType};base64,${b64}`,
        ...(darkRam
          ? {
              darkDataUrl: `data:${darkRam.mimeType};base64,${arrayBufferToBase64(darkRam.buffer)}`,
              darkMimeType: darkRam.mimeType,
            }
          : {}),
        ...(res.posterDataUrl ? { posterDataUrl: res.posterDataUrl } : {}),
        meta: res.metaJson as unknown as Record<string, unknown>,
      };
    } else if (res.posterDataUrl || res.kind === 'spritesheet') {
      map[res.uri] = {
        uri: res.uri,
        mimeType: res.mimeType,
        sha256: res.sha256,
        ...(res.posterDataUrl ? { posterDataUrl: res.posterDataUrl } : {}),
        meta: res.metaJson as unknown as Record<string, unknown>,
      };
    }
  }

  return map;
}

/**
 * Builds a `res://... -> <svg> | data:image/...` lookup map for `buildFigmaPasteableSvgFromTarget`
 * so copying `<img src="res://vector/...">` / `<img src="res://icon/...">` expands true vector paths
 * (honoring paired dark variants when `preferDarkVariant` is true) and copying `<img src="res://image/...">`
 * embeds a self-contained `data:image/...;base64,...` bitmap instead of a raw `res://` URI.
 */
export function buildFigmaResourceVectorLookup(
  resources: readonly WorkspaceResourceRecord[] | undefined,
  opts?: { preferDarkVariant?: boolean }
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!resources || resources.length === 0) return out;
  const preferDark = Boolean(opts?.preferDarkVariant);
  for (const res of resources) {
    if (preferDark && res.darkInlinePreviewText && /<svg\b/i.test(res.darkInlinePreviewText)) {
      out[res.uri] = res.darkInlinePreviewText;
    } else if (preferDark && res.darkVariantSha256) {
      const darkRam = ramBufferBySha.get(res.darkVariantSha256);
      if (darkRam) {
        try {
          const decodedDark = new TextDecoder().decode(darkRam.buffer);
          if (/<svg\b/i.test(decodedDark)) out[res.uri] = decodedDark;
        } catch {
          // ignore decode error
        }
      }
    }

    if (!out[res.uri]) {
      if (res.inlinePreviewText && /<svg\b/i.test(res.inlinePreviewText)) {
        out[res.uri] = res.inlinePreviewText;
      } else if (res.mimeType === 'image/svg+xml') {
        const ram = ramBufferBySha.get(res.sha256);
        if (ram) {
          try {
            const decoded = new TextDecoder().decode(ram.buffer);
            if (/<svg\b/i.test(decoded)) out[res.uri] = decoded;
          } catch {
            // ignore decode error
          }
        }
      } else if (/^image\//i.test(res.mimeType)) {
        const ram = ramBufferBySha.get(res.sha256);
        if (ram) {
          out[res.uri] = `data:${ram.mimeType};base64,${arrayBufferToBase64(ram.buffer)}`;
        } else if (res.posterDataUrl?.startsWith('data:image/')) {
          out[res.uri] = res.posterDataUrl;
        }
      }
    }

    if (res.kind === 'icon-pack' && res.metaJson.kind === 'icon-pack' && res.metaJson.icons) {
      for (const [iconName, svg] of Object.entries(res.metaJson.icons)) {
        out[buildIconPackSymbolUri(res.slug, iconName)] = svg;
      }
    }
  }
  return out;
}

/**
 * Builds `@font-face` CSS for workspace/project custom `font` resources:
 * - In the browser studio, uses RAM-cached `data:` URIs when already hydrated, or triggers
 *   background hydration into `CacheStorage` + RAM while providing immediate `/api/resources/blob/<sha256>`
 *   (when same-origin) or `data:` URLs for sandboxed `srcdoc` frames (`connect-src 'none'` allows `data:`/`blob:`).
 */
export function buildStudioFontResourcesCss(
  resources: readonly WorkspaceResourceRecord[] | undefined
): string {
  if (!resources || resources.length === 0) return '';
  const fonts = resources.filter((r) => r.kind === 'font');
  if (fonts.length === 0) return '';
  return buildResourcesFontFaceCss(fonts, (font) => {
    const ram = ramBufferBySha.get(font.sha256);
    if (!ram) return null;
    return `data:${ram.mimeType};base64,${arrayBufferToBase64(ram.buffer)}`;
  });
}

/**
 * Warms custom font binaries into `CacheStorage` + RAM and invokes `onFontHydrated` whenever a new
 * font binary finishes hydrating so sandbox `srcdoc` receives synchronous `0ms` `data:font/...` `@font-face`.
 */
export async function prewarmWorkspaceFontBinaries(
  resources: readonly WorkspaceResourceRecord[] | undefined,
  transport?: ParentResourceFetchTransport
): Promise<boolean> {
  if (!resources || resources.length === 0) return false;
  const missingFonts = resources.filter(
    (r) => r.kind === 'font' && !ramBufferBySha.has(r.sha256)
  );
  if (missingFonts.length === 0) return false;
  const results = await Promise.all(
    missingFonts.map((f) => fetchCasBlobCached(f.sha256, f.uri, f.mimeType, transport))
  );
  return results.some(Boolean);
}

/**
 * Attaches a global `window` message listener responding to `HIDESIGN_RES_FETCH` requests from
 * any sandboxed prototype `srcdoc` iframe with `HIDESIGN_RES_DATA` (`ArrayBuffer` + metadata).
 */
export function attachParentResourceFetchResponder(
  getResources: () => readonly WorkspaceResourceRecord[],
  transport?: ParentResourceFetchTransport
): () => void {
  if (typeof window === 'undefined') return () => undefined;

  const onMessage = (ev: MessageEvent) => {
    const msg = ev.data as
      | {
          type?: string;
          reqId?: string;
          uri?: string;
          sha256?: string;
        }
      | null
      | undefined;
    if (!msg || msg.type !== 'HIDESIGN_RES_FETCH' || !msg.reqId || !msg.uri) return;
    const replySource = ev.source as WindowProxy | null;
    if (!replySource || typeof replySource.postMessage !== 'function') return;

    const reqId = String(msg.reqId);
    const uri = String(msg.uri);
    const requestedSha = typeof msg.sha256 === 'string' ? msg.sha256.trim().toLowerCase() : '';

    void (async () => {
      let resources = getResources();
      let match = resolveWorkspaceResourceByUri(uri, resources);
      if (!match && transport?.reloadResourcesOnMiss) {
        try {
          resources = await transport.reloadResourcesOnMiss();
          match = resolveWorkspaceResourceByUri(uri, resources);
        } catch {
          // ignore reload failure
        }
      }
      if (!match) {
        replySource.postMessage({ type: 'HIDESIGN_RES_DATA', reqId, uri, ok: false }, '*');
        return;
      }

      if (match.iconSvg) {
        replySource.postMessage(
          {
            type: 'HIDESIGN_RES_DATA',
            reqId,
            uri,
            ok: true,
            mimeType: 'image/svg+xml',
            text: match.iconSvg,
          },
          '*'
        );
        return;
      }

      const res = match.resource;
      let targetSha = res.sha256;
      let targetMime = res.mimeType;
      let targetDarkSha = res.darkVariantSha256;
      let targetDarkMime = res.darkVariantMimeType;

      if (requestedSha && requestedSha !== res.sha256) {
        const histHit = (res.history || []).find((h) => h.sha256 === requestedSha);
        if (histHit) {
          targetSha = histHit.sha256;
          targetMime = histHit.mimeType;
          targetDarkSha = histHit.darkVariantSha256;
          targetDarkMime = histHit.darkVariantMimeType;
        }
      }

      const primary = await fetchCasBlobCached(targetSha, uri, targetMime, transport);
      if (!primary) {
        if (res.inlinePreviewText) {
          replySource.postMessage(
            {
              type: 'HIDESIGN_RES_DATA',
              reqId,
              uri,
              ok: true,
              mimeType: res.mimeType,
              text: res.inlinePreviewText,
              ...(res.posterDataUrl ? { posterDataUrl: res.posterDataUrl } : {}),
              meta: res.metaJson,
            },
            '*'
          );
          return;
        }
        replySource.postMessage({ type: 'HIDESIGN_RES_DATA', reqId, uri, ok: false }, '*');
        return;
      }

      const dark = targetDarkSha
        ? await fetchCasBlobCached(
            targetDarkSha,
            `${uri}#dark`,
            targetDarkMime || targetMime,
            transport
          )
        : null;

      // Clone ArrayBuffer slices so parent RAM cache retains ownership while transferring cleanly
      const copyPrimary = primary.buffer.slice(0);
      const copyDark = dark ? dark.buffer.slice(0) : undefined;
      const isTextMime =
        /^(?:application\/(?:json|javascript)|text\/|image\/svg\+xml)/i.test(primary.mimeType);
      const textDecoded = isTextMime ? new TextDecoder().decode(primary.buffer) : undefined;

      replySource.postMessage(
        {
          type: 'HIDESIGN_RES_DATA',
          reqId,
          uri,
          ok: true,
          mimeType: primary.mimeType,
          buffer: copyPrimary,
          ...(textDecoded !== undefined ? { text: textDecoded } : {}),
          ...(copyDark
            ? {
                darkBuffer: copyDark,
                darkMimeType: dark!.mimeType,
              }
            : {}),
          ...(res.posterDataUrl ? { posterDataUrl: res.posterDataUrl } : {}),
          meta: res.metaJson,
        },
        '*'
      );
    })();
  };

  window.addEventListener('message', onMessage);
  notifyMountedSandboxFramesResourceHostReady();
  const earlyHandshakeTimer = setTimeout(notifyMountedSandboxFramesResourceHostReady, 80);
  return () => {
    clearTimeout(earlyHandshakeTimer);
    window.removeEventListener('message', onMessage);
  };
}
