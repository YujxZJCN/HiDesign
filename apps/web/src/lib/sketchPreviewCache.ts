export const SKETCH_PREVIEW_STORAGE_KEY = 'hidesign:sketch-preview:v1';
export const SKETCH_PREVIEW_STYLE_ATTR = 'data-hidesign-sketch-preview-style';
export const SKETCH_PREVIEW_MAX_DATA_URL_LEN = 650_000;
export const SKETCH_PREVIEW_DIMENSION_TOLERANCE_PX = 4;

const SAFE_PREVIEW_DATA_URL_RE = /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/;
const SAFE_BACKDROP_TOKEN_RE = /^[a-z0-9_-]{4,64}$/i;

export interface SketchPreviewCacheEntry {
  projectId: string;
  rev: string;
  w: number;
  h: number;
  bg: string;
  dataUrl: string;
}

export function isSafeSketchPreviewDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 32 &&
    value.length <= SKETCH_PREVIEW_MAX_DATA_URL_LEN &&
    SAFE_PREVIEW_DATA_URL_RE.test(value)
  );
}

export function buildSketchBackdropToken(projectId: string, rev: string): string {
  const input = `${projectId}|${rev}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
  }
  return `sk${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
}

export function dimensionsMatchSketchPreview(
  cachedW: number,
  cachedH: number,
  actualW: number,
  actualH: number
): boolean {
  if (
    !Number.isFinite(cachedW) ||
    !Number.isFinite(cachedH) ||
    !Number.isFinite(actualW) ||
    !Number.isFinite(actualH)
  ) {
    return false;
  }
  if (cachedW <= 0 || cachedH <= 0 || actualW <= 0 || actualH <= 0) {
    return false;
  }
  return (
    Math.abs(cachedW - actualW) <= SKETCH_PREVIEW_DIMENSION_TOLERANCE_PX &&
    Math.abs(cachedH - actualH) <= SKETCH_PREVIEW_DIMENSION_TOLERANCE_PX
  );
}

export function parseSketchPreviewCacheEntry(raw: string | null): SketchPreviewCacheEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SketchPreviewCacheEntry> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.projectId !== 'string' || !parsed.projectId) return null;
    if (typeof parsed.rev !== 'string' || !parsed.rev) return null;
    if (typeof parsed.w !== 'number' || typeof parsed.h !== 'number') return null;
    if (!Number.isFinite(parsed.w) || !Number.isFinite(parsed.h) || parsed.w <= 0 || parsed.h <= 0) {
      return null;
    }
    if (!isSafeSketchPreviewDataUrl(parsed.dataUrl)) return null;
    return {
      projectId: parsed.projectId,
      rev: parsed.rev,
      w: Math.round(parsed.w),
      h: Math.round(parsed.h),
      bg: typeof parsed.bg === 'string' && parsed.bg.trim() ? parsed.bg.trim() : '#ffffff',
      dataUrl: parsed.dataUrl,
    };
  } catch {
    return null;
  }
}

export function readMatchingSketchPreview(
  projectId: string,
  rev: string,
  actualSize?: { width: number; height: number } | null,
  storage?: Pick<Storage, 'getItem'> | null
): SketchPreviewCacheEntry | null {
  const store =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? (() => {
            try {
              return window.sessionStorage;
            } catch {
              return null;
            }
          })()
        : null;
  if (!store) return null;
  try {
    const entry = parseSketchPreviewCacheEntry(store.getItem(SKETCH_PREVIEW_STORAGE_KEY));
    if (!entry) return null;
    if (entry.projectId !== projectId || entry.rev !== rev) return null;
    if (
      actualSize &&
      !dimensionsMatchSketchPreview(
        entry.w,
        entry.h,
        Math.round(actualSize.width),
        Math.round(actualSize.height)
      )
    ) {
      return null;
    }
    return entry;
  } catch {
    return null;
  }
}

let previewScratchCanvas: HTMLCanvasElement | null = null;
let previewScratchBusy = false;

function acquirePreviewScratchCanvas(
  width: number,
  height: number
): { canvas: HTMLCanvasElement; release: () => void } | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  if (!previewScratchBusy) {
    previewScratchBusy = true;
    if (!previewScratchCanvas) {
      previewScratchCanvas = document.createElement('canvas');
    }
    if (previewScratchCanvas.width !== width) {
      previewScratchCanvas.width = width;
    }
    if (previewScratchCanvas.height !== height) {
      previewScratchCanvas.height = height;
    }
    return {
      canvas: previewScratchCanvas,
      release: () => {
        previewScratchBusy = false;
      },
    };
  }
  const ephemeral = document.createElement('canvas');
  ephemeral.width = width;
  ephemeral.height = height;
  return {
    canvas: ephemeral,
    release: () => {},
  };
}

function resolvePreviewSourceCanvas(
  canvas: HTMLCanvasElement,
  cssW: number,
  cssH: number
): { source: HTMLCanvasElement; release: () => void } {
  if (canvas.width > cssW || canvas.height > cssH) {
    const acquired = acquirePreviewScratchCanvas(cssW, cssH);
    const ctx = acquired?.canvas.getContext('2d');
    if (acquired && ctx) {
      ctx.clearRect(0, 0, cssW, cssH);
      ctx.drawImage(canvas, 0, 0, cssW, cssH);
      return { source: acquired.canvas, release: acquired.release };
    }
    acquired?.release();
  }
  return { source: canvas, release: () => {} };
}

export function encodeSketchCanvasForPreview(
  canvas: HTMLCanvasElement,
  hostSize: { width: number; height: number }
): string | null {
  const cssW = Math.round(hostSize.width);
  const cssH = Math.round(hostSize.height);
  if (canvas.width <= 0 || canvas.height <= 0 || cssW <= 0 || cssH <= 0) {
    return null;
  }
  const { source, release } = resolvePreviewSourceCanvas(canvas, cssW, cssH);
  try {
    const webp = source.toDataURL('image/webp', 0.86);
    if (isSafeSketchPreviewDataUrl(webp)) {
      return webp;
    }
    const png = source.toDataURL('image/png');
    if (isSafeSketchPreviewDataUrl(png)) {
      return png;
    }
  } catch {
    // tainted canvas or encoding failure
  } finally {
    release();
  }
  return null;
}

function blobToDataUrlAsync(blob: Blob): Promise<string | null> {
  if (typeof FileReader === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      resolve(typeof reader.result === 'string' ? reader.result : null);
    };
    reader.onerror = () => resolve(null);
    reader.onabort = () => resolve(null);
    try {
      reader.readAsDataURL(blob);
    } catch {
      resolve(null);
    }
  });
}

function canvasToBlobAsync(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number
): Promise<Blob | null> {
  if (typeof canvas.toBlob !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      canvas.toBlob(
        (blob) => resolve(blob ?? null),
        mimeType,
        quality
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Downscales a Retina 2x/3x Excalidraw canvas to 1x CSS dimensions on a reusable scratch canvas
 * (~1ms GPU blit) and encodes to WebP asynchronously off the main thread via `canvas.toBlob`,
 * eliminating the 40ms~130ms synchronous `toDataURL` main-thread freeze.
 */
export async function encodeSketchCanvasForPreviewAsync(
  canvas: HTMLCanvasElement,
  hostSize: { width: number; height: number }
): Promise<string | null> {
  const cssW = Math.round(hostSize.width);
  const cssH = Math.round(hostSize.height);
  if (canvas.width <= 0 || canvas.height <= 0 || cssW <= 0 || cssH <= 0) {
    return null;
  }
  const { source, release } = resolvePreviewSourceCanvas(canvas, cssW, cssH);
  try {
    if (typeof source.toBlob === 'function' && typeof FileReader !== 'undefined') {
      const webpBlob = await canvasToBlobAsync(source, 'image/webp', 0.86);
      if (webpBlob && webpBlob.size > 0) {
        const webpUrl = await blobToDataUrlAsync(webpBlob);
        if (isSafeSketchPreviewDataUrl(webpUrl)) {
          return webpUrl;
        }
      }
      const pngBlob = await canvasToBlobAsync(source, 'image/png');
      if (pngBlob && pngBlob.size > 0) {
        const pngUrl = await blobToDataUrlAsync(pngBlob);
        if (isSafeSketchPreviewDataUrl(pngUrl)) {
          return pngUrl;
        }
      }
      return null;
    }
    const webp = source.toDataURL('image/webp', 0.86);
    if (isSafeSketchPreviewDataUrl(webp)) {
      return webp;
    }
    const png = source.toDataURL('image/png');
    if (isSafeSketchPreviewDataUrl(png)) {
      return png;
    }
    return null;
  } catch {
    return null;
  } finally {
    release();
  }
}

export function writeSketchPreviewCache(
  entry: SketchPreviewCacheEntry,
  storage?: Pick<Storage, 'setItem'> | null
): boolean {
  if (!isSafeSketchPreviewDataUrl(entry.dataUrl)) return false;
  if (!entry.projectId || !entry.rev || entry.w <= 0 || entry.h <= 0) return false;
  const store =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? (() => {
            try {
              return window.sessionStorage;
            } catch {
              return null;
            }
          })()
        : null;
  if (!store) return false;
  try {
    store.setItem(
      SKETCH_PREVIEW_STORAGE_KEY,
      JSON.stringify({
        projectId: entry.projectId,
        rev: entry.rev,
        w: Math.round(entry.w),
        h: Math.round(entry.h),
        bg: entry.bg || '#ffffff',
        dataUrl: entry.dataUrl,
      })
    );
    return true;
  } catch {
    return false;
  }
}

export function applySketchPreviewStyle(token: string, dataUrl: string): boolean {
  if (typeof document === 'undefined' || !document.head) return false;
  if (!SAFE_BACKDROP_TOKEN_RE.test(token) || !isSafeSketchPreviewDataUrl(dataUrl)) return false;
  let styleEl = document.head.querySelector(
    `style[${SKETCH_PREVIEW_STYLE_ATTR}="1"]`
  ) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.setAttribute(SKETCH_PREVIEW_STYLE_ATTR, '1');
    document.head.appendChild(styleEl);
  }
  styleEl.textContent = `[data-hidesign-sketch-backdrop="true"][data-sketch-token="${token}"]{background-image:url("${dataUrl}");background-size:100% 100%;background-repeat:no-repeat;}`;
  return true;
}

export function clearSketchPreviewStyle(): void {
  if (typeof document === 'undefined' || !document.head) return;
  const existing = document.head.querySelector(`style[${SKETCH_PREVIEW_STYLE_ATTR}="1"]`);
  if (existing) existing.remove();
}

/**
 * Static, zero-interpolation inline script executed synchronously during SSR HTML parse
 * BEFORE first paint. Reads any exact-revision, exact-viewport cached canvas bitmap from
 * sessionStorage and binds it to the sketch backdrop via a <style> tag in <head>, so the
 * image survives React hydration and the Shell -> HiDesignSketchCanvas mount swap without
 * a single blank frame or hydration mismatch.
 */
export const SKETCH_PREVIEW_PREPAINT_SCRIPT = `(() => {
  try {
    var el = document.querySelector('[data-hidesign-sketch-backdrop="true"]');
    if (!el) return;
    var pid = el.getAttribute('data-sketch-project-id') || '';
    var rev = el.getAttribute('data-sketch-rev') || '';
    var tok = el.getAttribute('data-sketch-token') || '';
    if (!pid || !rev || !/^[a-z0-9_-]{4,64}$/i.test(tok)) return;
    var raw = window.sessionStorage.getItem('${SKETCH_PREVIEW_STORAGE_KEY}');
    if (!raw) return;
    var entry = JSON.parse(raw);
    if (!entry || entry.projectId !== pid || entry.rev !== rev) return;
    var url = entry.dataUrl;
    if (typeof url !== 'string' || url.length <= 32 || url.length > ${SKETCH_PREVIEW_MAX_DATA_URL_LEN} || !/^data:image\\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(url)) return;
    var r = el.getBoundingClientRect();
    var w = Math.round(r.width);
    var h = Math.round(r.height);
    if (w <= 0 || h <= 0) return;
    if (Math.abs(Math.round(entry.w) - w) > ${SKETCH_PREVIEW_DIMENSION_TOLERANCE_PX} || Math.abs(Math.round(entry.h) - h) > ${SKETCH_PREVIEW_DIMENSION_TOLERANCE_PX}) return;
    var head = document.head;
    if (!head) return;
    var st = head.querySelector('style[${SKETCH_PREVIEW_STYLE_ATTR}="1"]');
    if (!st) {
      st = document.createElement('style');
      st.setAttribute('${SKETCH_PREVIEW_STYLE_ATTR}', '1');
      head.appendChild(st);
    }
    st.textContent = '[data-hidesign-sketch-backdrop="true"][data-sketch-token="' + tok + '"]{background-image:url("' + url + '");background-size:100% 100%;background-repeat:no-repeat;}';
  } catch (e) {}
})();`;
