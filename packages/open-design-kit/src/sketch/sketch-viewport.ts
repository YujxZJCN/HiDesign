export type SketchBounds = readonly [minX: number, minY: number, maxX: number, maxY: number];

export interface SketchViewportDimensions {
  width: number;
  height: number;
}

export interface SketchViewportState {
  zoom: { value: number };
  scrollX: number;
  scrollY: number;
}

export interface FitSketchViewportOptions {
  /**
   * Optional exact bounds extractor (such as Excalidraw's `getCommonBounds` on non-deleted
   * elements) for 1:1 parity with curved arrows and arrowheads. Falls back to pure geometry if
   * omitted, null, or throwing.
   */
  getBounds?: (elements: readonly unknown[]) => SketchBounds | null;
  /** Viewport coverage ratio clamped to [0.1, 1] (matches Excalidraw fitToContent default 1). */
  viewportZoomFactor?: number;
  minZoom?: number;
  maxZoom?: number;
}

const EXCALIDRAW_ZOOM_STEP = 0.1;
const EXCALIDRAW_MIN_ZOOM = 0.1;
const EXCALIDRAW_MAX_ZOOM = 30;

/**
 * Snaps CSS viewport dimensions downward to an integer CSS-pixel multiple whose product with
 * `dpr` (`window.devicePixelRatio`) is an exact IEEE-754 integer (e.g. step 1 for DPR 1/2/3,
 * step 2 for DPR 1.5/2.5, step 4 for DPR 1.25/1.75).
 *
 * Excalidraw 0.18's StaticCanvas compares `canvas.width !== appState.width * dpr` and
 * `canvas.height !== appState.height * dpr`. Because HTMLCanvasElement dimensions truncate to
 * unsigned integers, fractional container heights (e.g. 842.59375px * 2 = 1685.1875 !== 1685)
 * otherwise cause Excalidraw to reassign `canvas.height` on EVERY pan/drag/wheel frame,
 * reallocating the Retina GPU backing store and forcing synchronous layout reflow every frame.
 */
export function snapViewportDimensionsForDpr(
  width: number,
  height: number,
  dpr = 1
): SketchViewportDimensions | null {
  if (!isFiniteNumber(width) || !isFiniteNumber(height) || width < 1 || height < 1) {
    return null;
  }
  const safeDpr = isFiniteNumber(dpr) && dpr > 0 ? dpr : 1;
  let cssStep = 1;
  for (const candidate of [1, 2, 3, 4, 5, 6, 8, 10, 16]) {
    const prod = candidate * safeDpr;
    if (Number.isInteger(prod) || Math.abs(prod - Math.round(prod)) < 1e-9) {
      cssStep = candidate;
      break;
    }
  }
  const snappedW = Math.floor(width / cssStep) * cssStep;
  const snappedH = Math.floor(height / cssStep) * cssStep;
  const finalW = snappedW >= 1 ? snappedW : Math.floor(width);
  const finalH = snappedH >= 1 ? snappedH : Math.floor(height);
  if (finalW < 1 || finalH < 1) return null;
  return { width: finalW, height: finalH };
}

const guardedStaticCanvases = new WeakSet<object>();

/**
 * Guards an Excalidraw StaticCanvas element against redundant GPU backing-store reallocation
 * under fractional browser zoom levels (e.g. 67%, 80%, 90%, 110%, 133%, 175%) where Chromium
 * exposes `devicePixelRatio` as a `float32`-promoted double (e.g. `Math.fround(2.2) === 2.200000047683716`).
 *
 * Excalidraw 0.18 runs `if (canvas.width !== appState.width * scale) canvas.width = appState.width * scale`
 * on every render. Because `HTMLCanvasElement.width`/`height` are WebIDL `unsigned long` (truncated),
 * non-integer products ALWAYS fail `!==` and reallocate the canvas texture + trigger synchronous layout
 * every single pan/drag frame.
 *
 * This guard ONLY skips non-integer writes whose truncated unsigned-long value equals the current
 * backing-store dimension; exact-integer writes (including intentional `canvas.width = canvas.width`
 * clears) and real resizes always pass through untouched.
 */
export function guardExcalidrawStaticCanvasBackingStore(
  canvas: HTMLCanvasElement | { width: number; height: number } | null | undefined
): () => void {
  if (!canvas || typeof canvas !== 'object' || guardedStaticCanvases.has(canvas)) {
    return () => {};
  }

  const findDescriptor = (
    prop: 'width' | 'height'
  ): PropertyDescriptor | undefined => {
    let proto: object | null = Object.getPrototypeOf(canvas);
    while (proto) {
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (desc && typeof desc.get === 'function' && typeof desc.set === 'function') {
        return desc;
      }
      proto = Object.getPrototypeOf(proto);
    }
    return undefined;
  };

  const widthDesc = findDescriptor('width');
  const heightDesc = findDescriptor('height');
  if (!widthDesc?.get || !widthDesc?.set || !heightDesc?.get || !heightDesc?.set) {
    return () => {};
  }

  const ownWidthBefore = Object.getOwnPropertyDescriptor(canvas, 'width');
  const ownHeightBefore = Object.getOwnPropertyDescriptor(canvas, 'height');
  if (ownWidthBefore?.configurable === false || ownHeightBefore?.configurable === false) {
    return () => {};
  }

  const defineGuardedProp = (
    prop: 'width' | 'height',
    nativeGet: () => number,
    nativeSet: (value: number) => void
  ) => {
    Object.defineProperty(canvas, prop, {
      configurable: true,
      enumerable: true,
      get() {
        return nativeGet.call(this);
      },
      set(nextValue: number) {
        if (
          typeof nextValue === 'number' &&
          Number.isFinite(nextValue) &&
          nextValue >= 0 &&
          nextValue < 0x100000000 &&
          !Number.isInteger(nextValue) &&
          Math.floor(nextValue) === nativeGet.call(this)
        ) {
          return;
        }
        nativeSet.call(this, nextValue);
      },
    });
  };

  try {
    defineGuardedProp('width', widthDesc.get, widthDesc.set);
    defineGuardedProp('height', heightDesc.get, heightDesc.set);
    guardedStaticCanvases.add(canvas);
  } catch {
    return () => {};
  }

  return () => {
    guardedStaticCanvases.delete(canvas);
    try {
      if (ownWidthBefore) {
        Object.defineProperty(canvas, 'width', ownWidthBefore);
      } else {
        delete (canvas as Record<string, unknown>).width;
      }
      if (ownHeightBefore) {
        Object.defineProperty(canvas, 'height', ownHeightBefore);
      } else {
        delete (canvas as Record<string, unknown>).height;
      }
    } catch {
      // Ignore cleanup failures on detached host objects
    }
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function rotatePoint(
  px: number,
  py: number,
  cx: number,
  cy: number,
  cos: number,
  sin: number
): [number, number] {
  const dx = px - cx;
  const dy = py - cy;
  return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
}

/**
 * Pure geometric bounding-box estimator for Excalidraw elements (rectangles, ellipses,
 * diamonds, text, frames, images, rotated shapes, and linear/arrow/freedraw `points`).
 */
export function computeBoundsFromExcalidrawElements(
  elements: readonly unknown[]
): SketchBounds | null {
  if (!Array.isArray(elements) || elements.length === 0) return null;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const includePoint = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  for (const raw of elements) {
    if (!raw || typeof raw !== 'object') continue;
    const el = raw as Record<string, unknown>;
    if (el.isDeleted === true) continue;
    if (!isFiniteNumber(el.x) || !isFiniteNumber(el.y)) continue;

    const x = el.x;
    const y = el.y;
    const angle = isFiniteNumber(el.angle) ? el.angle : 0;
    const hasRotation = Math.abs(angle) > 1e-6;

    if (Array.isArray(el.points) && el.points.length > 0) {
      const absPoints: Array<[number, number]> = [];
      let pMinX = Number.POSITIVE_INFINITY;
      let pMinY = Number.POSITIVE_INFINITY;
      let pMaxX = Number.NEGATIVE_INFINITY;
      let pMaxY = Number.NEGATIVE_INFINITY;

      for (const pt of el.points) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const dx = pt[0];
        const dy = pt[1];
        if (!isFiniteNumber(dx) || !isFiniteNumber(dy)) continue;
        const ax = x + dx;
        const ay = y + dy;
        absPoints.push([ax, ay]);
        if (ax < pMinX) pMinX = ax;
        if (ay < pMinY) pMinY = ay;
        if (ax > pMaxX) pMaxX = ax;
        if (ay > pMaxY) pMaxY = ay;
      }

      if (absPoints.length > 0) {
        if (hasRotation) {
          const cx = (pMinX + pMaxX) / 2;
          const cy = (pMinY + pMaxY) / 2;
          const cos = Math.cos(angle);
          const sin = Math.sin(angle);
          for (const [ax, ay] of absPoints) {
            const [rx, ry] = rotatePoint(ax, ay, cx, cy, cos, sin);
            includePoint(rx, ry);
          }
        } else {
          includePoint(pMinX, pMinY);
          includePoint(pMaxX, pMaxY);
        }
        continue;
      }
    }

    const w = isFiniteNumber(el.width) ? el.width : 0;
    const h = isFiniteNumber(el.height) ? el.height : 0;
    const x2 = x + w;
    const y2 = y + h;

    if (hasRotation) {
      const cx = (x + x2) / 2;
      const cy = (y + y2) / 2;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      if (el.type === 'ellipse') {
        const rx = Math.abs(w) / 2;
        const ry = Math.abs(h) / 2;
        const halfW = Math.hypot(rx * cos, ry * sin);
        const halfH = Math.hypot(rx * sin, ry * cos);
        includePoint(cx - halfW, cy - halfH);
        includePoint(cx + halfW, cy + halfH);
      } else if (el.type === 'diamond') {
        const vertices: Array<[number, number]> = [
          [cx, y],
          [x2, cy],
          [cx, y2],
          [x, cy],
        ];
        for (const [px, py] of vertices) {
          const [rx, ry] = rotatePoint(px, py, cx, cy, cos, sin);
          includePoint(rx, ry);
        }
      } else {
        const corners: Array<[number, number]> = [
          [x, y],
          [x2, y],
          [x2, y2],
          [x, y2],
        ];
        for (const [px, py] of corners) {
          const [rx, ry] = rotatePoint(px, py, cx, cy, cos, sin);
          includePoint(rx, ry);
        }
      }
    } else {
      includePoint(Math.min(x, x2), Math.min(y, y2));
      includePoint(Math.max(x, x2), Math.max(y, y2));
    }
  }

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    return null;
  }

  return [minX, minY, maxX, maxY];
}

/**
 * Computes Excalidraw's exact `fitToContent: true` zoom & centered scroll offsets synchronously
 * for a known canvas viewport size so the very first rendered frame is already fitted.
 */
export function computeFittedViewportFromBounds(
  bounds: SketchBounds,
  viewport: SketchViewportDimensions | null | undefined,
  opts?: Omit<FitSketchViewportOptions, 'getBounds'>
): SketchViewportState | null {
  if (
    !viewport ||
    !isFiniteNumber(viewport.width) ||
    !isFiniteNumber(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null;
  }

  if (
    !Array.isArray(bounds) ||
    bounds.length !== 4 ||
    !bounds.every((n) => isFiniteNumber(n))
  ) {
    return null;
  }

  const minX = Math.min(bounds[0], bounds[2]);
  const maxX = Math.max(bounds[0], bounds[2]);
  const minY = Math.min(bounds[1], bounds[3]);
  const maxY = Math.max(bounds[1], bounds[3]);

  const contentWidth = maxX - minX;
  const contentHeight = maxY - minY;
  const zoomFactor = clamp(
    isFiniteNumber(opts?.viewportZoomFactor) ? opts.viewportZoomFactor : 1,
    0.1,
    1
  );

  const zoomX = contentWidth > 0 ? viewport.width / contentWidth : Number.POSITIVE_INFINITY;
  const zoomY = contentHeight > 0 ? viewport.height / contentHeight : Number.POSITIVE_INFINITY;
  const candidateZoom = Math.min(zoomX, zoomY) * zoomFactor;
  const fitZoom = Number.isFinite(candidateZoom) ? Math.min(candidateZoom, 1) : 1;

  const invStep = 1 / EXCALIDRAW_ZOOM_STEP;
  const steppedZoom = Math.floor(fitZoom * invStep) / invStep;
  const minZoom = isFiniteNumber(opts?.minZoom) ? opts.minZoom : Number.NEGATIVE_INFINITY;
  const maxZoom = isFiniteNumber(opts?.maxZoom) ? opts.maxZoom : Number.POSITIVE_INFINITY;
  const boundedZoom = clamp(steppedZoom, minZoom, maxZoom);
  const zoomValue = clamp(Number(boundedZoom.toFixed(6)), EXCALIDRAW_MIN_ZOOM, EXCALIDRAW_MAX_ZOOM);

  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const scrollX = viewport.width / 2 / zoomValue - centerX;
  const scrollY = viewport.height / 2 / zoomValue - centerY;

  if (!Number.isFinite(zoomValue) || !Number.isFinite(scrollX) || !Number.isFinite(scrollY)) {
    return null;
  }

  return {
    zoom: { value: zoomValue },
    scrollX,
    scrollY,
  };
}

/**
 * Computes initial fitted `{ zoom, scrollX, scrollY }` for an Excalidraw scene and live canvas
 * container dimensions so `<Excalidraw initialData={...}>` renders fitted on frame 1 without
 * flashing at zoom=1 or stale saved zoom and jumping later.
 */
export function computeInitialFittedViewport(
  elements: readonly unknown[],
  viewport: SketchViewportDimensions | null | undefined,
  opts?: FitSketchViewportOptions
): SketchViewportState | null {
  if (!Array.isArray(elements) || elements.length === 0) return null;
  if (
    !viewport ||
    !isFiniteNumber(viewport.width) ||
    !isFiniteNumber(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null;
  }

  let bounds: SketchBounds | null = null;
  if (opts?.getBounds) {
    try {
      const candidate = opts.getBounds(elements);
      if (
        Array.isArray(candidate) &&
        candidate.length === 4 &&
        candidate.every((n) => isFiniteNumber(n))
      ) {
        bounds = candidate;
      }
    } catch {
      bounds = null;
    }
  }

  if (!bounds) {
    bounds = computeBoundsFromExcalidrawElements(elements);
  }
  if (!bounds) return null;

  return computeFittedViewportFromBounds(bounds, viewport, opts);
}
