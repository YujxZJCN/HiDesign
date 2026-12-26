import { sanitizeExcalidrawSceneJson } from './sketchSanitizer';

export interface FreedrawNormalizeOptions {
  /**
   * Optional subset of element IDs selected on the canvas.
   * When non-empty and matching at least one live `freedraw` stroke, only those selected
   * `freedraw` strokes are normalized; otherwise all live `freedraw` strokes are normalized.
   */
  selectedElementIds?: ReadonlyArray<string>;
  /** Grid snap step in canvas pixels (default: 8) */
  gridStep?: number;
  /** Co-alignment tolerance in canvas pixels for shared edges/sizes (default: 14) */
  alignTolerance?: number;
  now?: Date;
}

export interface FreedrawNormalizeResult {
  changed: boolean;
  sceneJson: string;
  normalizedStrokeCount: number;
  createdShapeCount: number;
  recognizedCounts: {
    rectangle: number;
    ellipse: number;
    diamond: number;
    arrow: number;
    line: number;
  };
  normalizedElementIds: string[];
}

interface Point2D {
  x: number;
  y: number;
}

interface ExtractedFreedraw {
  index: number;
  id: string;
  raw: Record<string, unknown>;
  points: Point2D[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  pathLength: number;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function nextDeterministicNonce(seed: string, step: number): number {
  let h = 0x811c9dc5 ^ step;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ((h >>> 0) % 2_000_000_000) + 1;
}

function snapToGrid(value: number, step: number): number {
  if (step <= 1) return Math.round(value);
  return Math.round(value / step) * step;
}

function distance(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function pointToSegmentDistance(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return distance(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function extractFreedrawWorldPoints(el: Record<string, unknown>): Point2D[] {
  const ox = Number(el.x) || 0;
  const oy = Number(el.y) || 0;
  const rawPts = Array.isArray(el.points) ? el.points : [];
  const out: Point2D[] = [];
  for (const pt of rawPts) {
    if (Array.isArray(pt) && pt.length >= 2) {
      const px = Number(pt[0]);
      const py = Number(pt[1]);
      if (Number.isFinite(px) && Number.isFinite(py)) {
        const world = { x: ox + px, y: oy + py };
        const prev = out[out.length - 1];
        if (!prev || distance(prev, world) >= 0.5) {
          out.push(world);
        }
      }
    }
  }
  if (out.length === 0) {
    const w = Number(el.width) || 0;
    const h = Number(el.height) || 0;
    if (Math.abs(w) > 1 || Math.abs(h) > 1) {
      out.push({ x: ox, y: oy }, { x: ox + w, y: oy + h });
    }
  }
  return out;
}

function buildFreedrawEntry(el: Record<string, unknown>, index: number): ExtractedFreedraw | null {
  if (el.isDeleted === true) return null;
  if (String(el.type || '').toLowerCase() !== 'freedraw') return null;
  const id = typeof el.id === 'string' && el.id.trim() ? el.id.trim() : `fd-${index}`;
  const points = extractFreedrawWorldPoints(el);
  if (points.length < 2) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let pathLength = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (i > 0) {
      pathLength += distance(points[i - 1], p);
    }
  }
  const width = maxX - minX;
  const height = maxY - minY;
  // Ignore tiny accidental pencil taps (< 6px extent and < 10px stroke length)
  if (width < 6 && height < 6 && pathLength < 10) {
    return null;
  }
  return {
    index,
    id,
    raw: el,
    points,
    minX,
    minY,
    maxX,
    maxY,
    width,
    height,
    pathLength,
  };
}

/**
 * Counts non-deleted `freedraw` elements in an Excalidraw scene JSON (or restricted to `selectedIds`).
 */
export function countLiveFreedrawElements(
  sketchSceneJson: string | null | undefined,
  selectedIds?: ReadonlyArray<string>
): number {
  if (!sketchSceneJson) return 0;
  try {
    const parsed = JSON.parse(sketchSceneJson) as { elements?: unknown[] };
    if (!Array.isArray(parsed?.elements)) return 0;
    const filterSet =
      selectedIds && selectedIds.length > 0 ? new Set(selectedIds) : null;
    let count = 0;
    for (let i = 0; i < parsed.elements.length; i += 1) {
      const el = parsed.elements[i];
      if (!isPlainRecord(el) || el.isDeleted === true) continue;
      if (String(el.type || '').toLowerCase() !== 'freedraw') continue;
      if (filterSet && (typeof el.id !== 'string' || !filterSet.has(el.id))) continue;
      if (buildFreedrawEntry(el, i)) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function classifyClosedShapeKind(
  entry: ExtractedFreedraw
): 'rectangle' | 'ellipse' | 'diamond' {
  const { points, minX, minY, maxX, maxY, width, height } = entry;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const rx = Math.max(width / 2, 1);
  const ry = Math.max(height / 2, 1);

  // Measure normalized mean residual to:
  // 1) Axis-aligned rectangle edges: max(|x - cx|/rx, |y - cy|/ry) == 1
  // 2) Axis-aligned ellipse boundary: sqrt(((x - cx)/rx)^2 + ((y - cy)/ry)^2) == 1
  // 3) Axis-aligned diamond edges: |x - cx|/rx + |y - cy|/ry == 1
  let rectErr = 0;
  let ellipseErr = 0;
  let diamondErr = 0;

  for (const p of points) {
    const nx = Math.abs(p.x - cx) / rx;
    const ny = Math.abs(p.y - cy) / ry;
    rectErr += Math.abs(Math.max(nx, ny) - 1);
    ellipseErr += Math.abs(Math.hypot(nx, ny) - 1);
    diamondErr += Math.abs(nx + ny - 1);
  }
  const n = points.length;
  rectErr /= n;
  ellipseErr /= n;
  diamondErr /= n;

  // Diamonds require reasonably balanced aspect ratio and clear diagonal dominance
  const aspect = Math.max(width, height) / Math.max(1, Math.min(width, height));
  if (
    aspect <= 2.4 &&
    diamondErr + 0.035 < rectErr &&
    diamondErr + 0.025 < ellipseErr
  ) {
    return 'diamond';
  }
  // Ellipses / circles / pills beat rectangles when corners are rounded away cleanly
  if (aspect <= 3.2 && ellipseErr + 0.022 < rectErr) {
    return 'ellipse';
  }
  return 'rectangle';
}

function isClosedLoopStroke(entry: ExtractedFreedraw): boolean {
  const { points, width, height, pathLength } = entry;
  if (points.length < 5) return false;
  if (width < 18 || height < 14) return false;
  const diag = Math.hypot(width, height);
  if (diag < 22) return false;
  const start = points[0];
  const end = points[points.length - 1];
  const gap = distance(start, end);
  const approxPerim = 2 * (width + height);
  // Either endpoints nearly meet, or stroke wraps >= 72% around perimeter with modest endpoint gap
  if (gap <= Math.max(26, diag * 0.28) && pathLength >= approxPerim * 0.62) {
    return true;
  }
  if (gap <= diag * 0.4 && pathLength >= approxPerim * 0.82) {
    return true;
  }
  return false;
}

function isDarkCanvasBackground(rawBg: unknown): boolean {
  if (typeof rawBg !== 'string') return false;
  const trimmed = rawBg.trim();
  if (!trimmed.startsWith('#')) return false;
  const hex = trimmed.slice(1);
  let r = 255;
  let g = 255;
  let b = 255;
  if (hex.length === 3) {
    r = parseInt(hex[0] + hex[0], 16);
    g = parseInt(hex[1] + hex[1], 16);
    b = parseInt(hex[2] + hex[2], 16);
  } else if (hex.length === 6 || hex.length === 8) {
    r = parseInt(hex.slice(0, 2), 16);
    g = parseInt(hex.slice(2, 4), 16);
    b = parseInt(hex.slice(4, 6), 16);
  } else {
    return false;
  }
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return false;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.38;
}

function detectSingleStrokeContinuousArrowShaft(entry: ExtractedFreedraw): Point2D[] | null {
  const { points, width, height } = entry;
  if (points.length < 4) return null;
  if (Math.hypot(width, height) < 32) return null;
  if (isClosedLoopStroke(entry)) return null;

  const start = points[0];
  let tipIdx = -1;
  let tipDist = 0;
  for (let i = 1; i < points.length - 1; i += 1) {
    const d = distance(start, points[i]);
    if (d > tipDist) {
      tipDist = d;
      tipIdx = i;
    }
  }
  if (tipIdx < 1 || tipDist < 28) return null;

  let prefixLen = 0;
  for (let i = 1; i <= tipIdx; i += 1) {
    prefixLen += distance(points[i - 1], points[i]);
  }
  if (prefixLen > tipDist * 1.45) return null;

  const tip = points[tipIdx];
  let tailLen = 0;
  let maxTailDistFromTip = 0;
  for (let i = tipIdx + 1; i < points.length; i += 1) {
    tailLen += distance(points[i - 1], points[i]);
    const dTip = distance(tip, points[i]);
    if (dTip > maxTailDistFromTip) maxTailDistFromTip = dTip;
  }
  if (
    tailLen < 7 ||
    tailLen > Math.min(160, tipDist * 1.4) ||
    maxTailDistFromTip > Math.min(56, tipDist * 0.6)
  ) {
    return null;
  }

  const ux = (tip.x - start.x) / tipDist;
  const uy = (tip.y - start.y) / tipDist;

  // Require at least one post-tip barb point reversing sharply back against the shaft (>= ~110 deg)
  // with clear lateral barb spread so 90-degree L-bends (dot ~= 0) never false-positive.
  let hasBackwardBarb = false;
  for (let i = tipIdx + 1; i < points.length; i += 1) {
    const vx = points[i].x - tip.x;
    const vy = points[i].y - tip.y;
    const vLen = Math.hypot(vx, vy);
    if (vLen < 6) continue;
    const dot = (vx * ux + vy * uy) / vLen;
    const lateral = Math.abs(vx * -uy + vy * ux);
    if (dot <= -0.35 && lateral >= 2.5 && lateral <= 40) {
      hasBackwardBarb = true;
      break;
    }
  }
  if (!hasBackwardBarb) return null;
  return points.slice(0, tipIdx + 1);
}

function detectChevronArrowheadMatch(
  shaft: ExtractedFreedraw,
  candidate: ExtractedFreedraw
): 'end' | 'start' | null {
  if (shaft.id === candidate.id) return null;
  const shaftDiag = Math.hypot(shaft.width, shaft.height);
  const headDiag = Math.hypot(candidate.width, candidate.height);
  if (shaftDiag < 28) return null;
  if (
    headDiag < 8 ||
    headDiag > Math.min(96, Math.max(32, shaftDiag * 0.72)) ||
    headDiag >= shaftDiag * 0.95
  ) {
    return null;
  }
  if (isClosedLoopStroke(candidate)) return null;
  if (detectSingleStrokeContinuousArrowShaft(candidate)) return null;

  // A chevron/V arrowhead bends near its middle vertex (path length > chord, with 1 clear apex)
  const hPts = candidate.points;
  if (hPts.length < 3) return null;
  const chord = distance(hPts[0], hPts[hPts.length - 1]);
  if (chord < 5 || candidate.pathLength < chord * 1.08 || candidate.pathLength > headDiag * 3.4) {
    return null;
  }

  let apex = hPts[Math.floor(hPts.length / 2)];
  let maxDev = -1;
  for (let i = 1; i < hPts.length - 1; i += 1) {
    const dev = pointToSegmentDistance(hPts[i], hPts[0], hPts[hPts.length - 1]);
    if (dev > maxDev) {
      maxDev = dev;
      apex = hPts[i];
    }
  }
  if (maxDev < 3) return null;

  const headCenter = {
    x: (candidate.minX + candidate.maxX) / 2,
    y: (candidate.minY + candidate.maxY) / 2,
  };
  const shaftStart = shaft.points[0];
  const shaftEnd = shaft.points[shaft.points.length - 1];
  const tol = Math.max(24, headDiag * 0.85);

  const distEnd = Math.min(distance(apex, shaftEnd), distance(headCenter, shaftEnd));
  const distStart = Math.min(distance(apex, shaftStart), distance(headCenter, shaftStart));
  if (distEnd <= tol && distEnd <= distStart) return 'end';
  if (distStart <= tol) return 'start';
  return null;
}

function buildOrthogonalOrStraightConnectorPoints(
  points: Point2D[],
  gridStep: number
): { origin: Point2D; relPoints: Array<[number, number]> } {
  const rawStart = points[0];
  const rawEnd = points[points.length - 1];
  const start = {
    x: snapToGrid(rawStart.x, gridStep),
    y: snapToGrid(rawStart.y, gridStep),
  };
  let end = {
    x: snapToGrid(rawEnd.x, gridStep),
    y: snapToGrid(rawEnd.y, gridStep),
  };

  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const chordLen = Math.hypot(dx, dy);

  // Measure max deviation from straight start->end chord
  let maxDev = 0;
  let cornerIdx = -1;
  for (let i = 1; i < points.length - 1; i += 1) {
    const dev = pointToSegmentDistance(points[i], rawStart, rawEnd);
    if (dev > maxDev) {
      maxDev = dev;
      cornerIdx = i;
    }
  }

  // Snap near-horizontal or near-vertical straight lines cleanly onto axis
  if (maxDev <= Math.max(14, chordLen * 0.14)) {
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    if (absDx >= 16 && absDy <= Math.max(12, absDx * 0.18)) {
      end = { x: end.x, y: start.y };
    } else if (absDy >= 16 && absDx <= Math.max(12, absDy * 0.18)) {
      end = { x: start.x, y: end.y };
    }
    if (end.x === start.x && end.y === start.y) {
      end = absDx >= absDy ? { x: start.x + Math.max(gridStep * 2, 16), y: start.y } : { x: start.x, y: start.y + Math.max(gridStep * 2, 16) };
    }
    return {
      origin: start,
      relPoints: [
        [0, 0],
        [end.x - start.x, end.y - start.y],
      ],
    };
  }

  // L-bend orthogonal connector when user drew a clear 90-degree corner
  if (cornerIdx > 0) {
    const corner = points[cornerIdx];
    const candA = { x: end.x, y: start.y }; // horizontal then vertical
    const candB = { x: start.x, y: end.y }; // vertical then horizontal
    const errA = distance(corner, candA);
    const errB = distance(corner, candB);
    const elbow = errA <= errB ? candA : candB;
    if (
      (elbow.x !== start.x || elbow.y !== start.y) &&
      (elbow.x !== end.x || elbow.y !== end.y) &&
      Math.min(errA, errB) <= Math.max(36, chordLen * 0.38)
    ) {
      return {
        origin: start,
        relPoints: [
          [0, 0],
          [elbow.x - start.x, elbow.y - start.y],
          [end.x - start.x, end.y - start.y],
        ],
      };
    }
  }

  return {
    origin: start,
    relPoints: [
      [0, 0],
      [end.x - start.x, end.y - start.y],
    ],
  };
}

function clusterAxisValues(values: number[], tolerance: number, gridStep: number): Map<number, number> {
  const mapping = new Map<number, number>();
  if (values.length === 0) return mapping;
  const sorted = Array.from(new Set(values)).sort((a, b) => a - b);
  let cluster: number[] = [sorted[0]];
  const flush = (group: number[]) => {
    const avg = group.reduce((acc, v) => acc + v, 0) / group.length;
    const snapped = snapToGrid(avg, gridStep);
    for (const v of group) {
      mapping.set(v, snapped);
    }
  };
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] - cluster[0] <= tolerance) {
      cluster.push(sorted[i]);
    } else {
      flush(cluster);
      cluster = [sorted[i]];
    }
  }
  flush(cluster);
  return mapping;
}

function buildNormalizedExcalidrawBase(
  source: Record<string, unknown>,
  overrides: Record<string, unknown>,
  nowMs: number,
  step: number
): Record<string, unknown> {
  const id = String(overrides.id || source.id || `norm-${nowMs}-${step}`);
  const prevVersion =
    typeof source.version === 'number' && Number.isFinite(source.version)
      ? Math.max(1, Math.trunc(source.version))
      : 1;
  const strokeColor =
    typeof source.strokeColor === 'string' && source.strokeColor.trim()
      ? source.strokeColor.trim()
      : '#1e1e1e';
  const strokeWidth =
    typeof source.strokeWidth === 'number' && Number.isFinite(source.strokeWidth)
      ? Math.max(1, Math.min(4, Math.round(source.strokeWidth)))
      : 2;
  const opacity =
    typeof source.opacity === 'number' && Number.isFinite(source.opacity)
      ? Math.max(10, Math.min(100, Math.round(source.opacity)))
      : 100;

  return {
    id,
    fillStyle: 'solid',
    strokeWidth,
    strokeStyle:
      source.strokeStyle === 'dashed' || source.strokeStyle === 'dotted'
        ? source.strokeStyle
        : 'solid',
    roughness: 0,
    opacity,
    angle: 0,
    strokeColor,
    backgroundColor:
      typeof source.backgroundColor === 'string' && source.backgroundColor.trim()
        ? source.backgroundColor.trim()
        : 'transparent',
    seed: nextDeterministicNonce(id, step + 7),
    version: prevVersion + 1,
    versionNonce: nextDeterministicNonce(id, nowMs + step),
    updated: nowMs,
    isDeleted: false,
    groupIds: Array.isArray(source.groupIds) ? source.groupIds : [],
    frameId: source.frameId ?? null,
    boundElements: null,
    link: null,
    locked: Boolean(source.locked),
    ...overrides,
  };
}

/**
 * Normalizes hand-drawn (`freedraw`) Apple Pencil / stylus / mouse strokes in an Excalidraw scene
 * into clean, 8px-grid-snapped, sibling-co-aligned wireframe primitives (`rectangle`, `ellipse`,
 * `diamond`, `arrow`, `line`) while leaving unselected / non-freedraw elements intact.
 */
export function normalizeFreedrawSketchScene(
  sketchSceneJson: string | null | undefined,
  options?: FreedrawNormalizeOptions
): FreedrawNormalizeResult {
  const emptyCounts = { rectangle: 0, ellipse: 0, diamond: 0, arrow: 0, line: 0 };
  const cleanedInput = sanitizeExcalidrawSceneJson(sketchSceneJson, options?.now).json;

  let doc: Record<string, unknown>;
  try {
    const parsed = JSON.parse(cleanedInput) as unknown;
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.elements)) {
      return {
        changed: false,
        sceneJson: cleanedInput,
        normalizedStrokeCount: 0,
        createdShapeCount: 0,
        recognizedCounts: emptyCounts,
        normalizedElementIds: [],
      };
    }
    doc = parsed;
  } catch {
    return {
      changed: false,
      sceneJson: cleanedInput,
      normalizedStrokeCount: 0,
      createdShapeCount: 0,
      recognizedCounts: emptyCounts,
      normalizedElementIds: [],
    };
  }

  const elements = doc.elements as unknown[];
  const gridStep = Math.max(1, Math.trunc(options?.gridStep ?? 8));
  const alignTolerance = Math.max(2, Math.trunc(options?.alignTolerance ?? 14));
  const nowMs = (options?.now ?? new Date()).getTime();

  const allFreedraws: ExtractedFreedraw[] = [];
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (!isPlainRecord(el)) continue;
    const entry = buildFreedrawEntry(el, i);
    if (entry) allFreedraws.push(entry);
  }

  if (allFreedraws.length === 0) {
    return {
      changed: false,
      sceneJson: cleanedInput,
      normalizedStrokeCount: 0,
      createdShapeCount: 0,
      recognizedCounts: emptyCounts,
      normalizedElementIds: [],
    };
  }

  const selectedSet =
    options?.selectedElementIds && options.selectedElementIds.length > 0
      ? new Set(options.selectedElementIds)
      : null;
  const selectedFreedraws = selectedSet
    ? allFreedraws.filter((f) => selectedSet.has(f.id))
    : [];
  const targetFreedraws = selectedFreedraws.length > 0 ? selectedFreedraws : allFreedraws;

  // Step 1a: Merge 4-stroke disconnected hand-drawn rectangles FIRST so box edges aren't mispaired as arrow shafts
  const consumedHeadIds = new Set<string>();
  const arrowHeadByShaftId = new Map<string, { head: ExtractedFreedraw; end: 'start' | 'end' }>();
  const openCandidates = targetFreedraws.filter((f) => !isClosedLoopStroke(f));

  interface MergedFourStrokeBox {
    primary: ExtractedFreedraw;
    minX: number;
    minY: number;
    width: number;
    height: number;
  }
  const mergedFourStrokeBoxes = new Map<string, MergedFourStrokeBox>();
  {
    const straightOpen = openCandidates.filter(
      (f) => !detectSingleStrokeContinuousArrowShaft(f)
    );
    const horizontals = straightOpen.filter(
      (f) => f.width >= 28 && f.height <= Math.max(16, f.width * 0.22) && f.pathLength <= f.width * 1.35
    );
    const verticals = straightOpen.filter(
      (f) => f.height >= 24 && f.width <= Math.max(16, f.height * 0.22) && f.pathLength <= f.height * 1.35
    );
    const usedInBox = new Set<string>();
    for (let hi = 0; hi < horizontals.length; hi += 1) {
      const h1 = horizontals[hi];
      if (usedInBox.has(h1.id)) continue;
      for (let hj = hi + 1; hj < horizontals.length; hj += 1) {
        const h2 = horizontals[hj];
        if (usedInBox.has(h2.id)) continue;
        const top = (h1.minY + h1.maxY) / 2 <= (h2.minY + h2.maxY) / 2 ? h1 : h2;
        const bottom = top === h1 ? h2 : h1;
        const topY = (top.minY + top.maxY) / 2;
        const bottomY = (bottom.minY + bottom.maxY) / 2;
        const approxH = bottomY - topY;
        if (approxH < 20) continue;

        let matchedQuad: [ExtractedFreedraw, ExtractedFreedraw] | null = null;
        for (let vi = 0; vi < verticals.length && !matchedQuad; vi += 1) {
          const v1 = verticals[vi];
          if (usedInBox.has(v1.id) || v1.id === top.id || v1.id === bottom.id) continue;
          for (let vj = vi + 1; vj < verticals.length; vj += 1) {
            const v2 = verticals[vj];
            if (usedInBox.has(v2.id) || v2.id === top.id || v2.id === bottom.id) continue;
            const left = (v1.minX + v1.maxX) / 2 <= (v2.minX + v2.maxX) / 2 ? v1 : v2;
            const right = left === v1 ? v2 : v1;
            const leftX = (left.minX + left.maxX) / 2;
            const rightX = (right.minX + right.maxX) / 2;
            const approxW = rightX - leftX;
            if (approxW < 28) continue;
            const tol = Math.max(22, Math.min(approxW, approxH) * 0.26);
            if (
              Math.abs(top.minX - leftX) <= tol &&
              Math.abs(top.maxX - rightX) <= tol &&
              Math.abs(bottom.minX - leftX) <= tol &&
              Math.abs(bottom.maxX - rightX) <= tol &&
              Math.abs(left.minY - topY) <= tol &&
              Math.abs(left.maxY - bottomY) <= tol &&
              Math.abs(right.minY - topY) <= tol &&
              Math.abs(right.maxY - bottomY) <= tol
            ) {
              matchedQuad = [left, right];
              break;
            }
          }
        }

        if (matchedQuad) {
          const [left, right] = matchedQuad;
          const quad = [top, bottom, left, right].sort((a, b) => a.index - b.index);
          const primary = quad[0];
          for (const member of quad) {
            usedInBox.add(member.id);
            if (member.id !== primary.id) {
              consumedHeadIds.add(member.id);
            }
          }
          const minX = Math.min(left.minX, top.minX, bottom.minX);
          const maxX = Math.max(right.maxX, top.maxX, bottom.maxX);
          const minY = Math.min(top.minY, left.minY, right.minY);
          const maxY = Math.max(bottom.maxY, left.maxY, right.maxY);
          mergedFourStrokeBoxes.set(primary.id, {
            primary,
            minX,
            minY,
            width: maxX - minX,
            height: maxY - minY,
          });
          break;
        }
      }
    }
  }

  // Step 1b: Pair two-stroke arrows (open shaft stroke + nearby chevron V-head stroke)
  for (const shaft of openCandidates) {
    if (consumedHeadIds.has(shaft.id) || mergedFourStrokeBoxes.has(shaft.id)) continue;
    for (const candHead of openCandidates) {
      if (
        candHead.id === shaft.id ||
        consumedHeadIds.has(candHead.id) ||
        mergedFourStrokeBoxes.has(candHead.id)
      ) {
        continue;
      }
      if (arrowHeadByShaftId.has(candHead.id)) continue;
      const matchEnd = detectChevronArrowheadMatch(shaft, candHead);
      if (matchEnd) {
        consumedHeadIds.add(candHead.id);
        arrowHeadByShaftId.set(shaft.id, { head: candHead, end: matchEnd });
        break;
      }
    }
  }

  // Step 2: Classify remaining target strokes into closed boxes vs linear connectors
  interface PendingBoxShape {
    entry: ExtractedFreedraw;
    kind: 'rectangle' | 'ellipse' | 'diamond';
    x: number;
    y: number;
    width: number;
    height: number;
  }
  interface PendingLinearShape {
    entry: ExtractedFreedraw;
    kind: 'arrow' | 'line';
    arrowEnd?: 'start' | 'end';
    origin: Point2D;
    relPoints: Array<[number, number]>;
  }

  const pendingBoxes: PendingBoxShape[] = [];
  const pendingLinears: PendingLinearShape[] = [];

  // Gather existing non-freedraw box edges so hand-drawn shapes also co-align with existing frames/cards!
  const existingXs: number[] = [];
  const existingYs: number[] = [];
  const existingWs: number[] = [];
  const existingHs: number[] = [];
  for (const el of elements) {
    if (!isPlainRecord(el) || el.isDeleted === true) continue;
    const t = String(el.type || '').toLowerCase();
    if (t === 'rectangle' || t === 'ellipse' || t === 'diamond' || t === 'frame') {
      const ex = Number(el.x);
      const ey = Number(el.y);
      const ew = Number(el.width);
      const eh = Number(el.height);
      if (Number.isFinite(ex) && Number.isFinite(ey) && ew >= 20 && eh >= 16) {
        existingXs.push(Math.round(ex));
        existingYs.push(Math.round(ey));
        existingWs.push(Math.round(ew));
        existingHs.push(Math.round(eh));
      }
    }
  }

  for (const entry of targetFreedraws) {
    if (consumedHeadIds.has(entry.id)) continue;
    const pairedArrow = arrowHeadByShaftId.get(entry.id);
    if (pairedArrow) {
      const conn = buildOrthogonalOrStraightConnectorPoints(entry.points, gridStep);
      pendingLinears.push({
        entry,
        kind: 'arrow',
        arrowEnd: pairedArrow.end,
        origin: conn.origin,
        relPoints: conn.relPoints,
      });
      continue;
    }

    const mergedQuadBox = mergedFourStrokeBoxes.get(entry.id);
    if (mergedQuadBox) {
      pendingBoxes.push({
        entry,
        kind: 'rectangle',
        x: Math.round(mergedQuadBox.minX),
        y: Math.round(mergedQuadBox.minY),
        width: Math.max(gridStep * 3, Math.round(mergedQuadBox.width)),
        height: Math.max(gridStep * 3, Math.round(mergedQuadBox.height)),
      });
      continue;
    }

    if (isClosedLoopStroke(entry)) {
      const kind = classifyClosedShapeKind(entry);
      pendingBoxes.push({
        entry,
        kind,
        x: Math.round(entry.minX),
        y: Math.round(entry.minY),
        width: Math.max(gridStep * 3, Math.round(entry.width)),
        height: Math.max(gridStep * 3, Math.round(entry.height)),
      });
      continue;
    }

    const singleStrokeArrowPts = detectSingleStrokeContinuousArrowShaft(entry);
    if (singleStrokeArrowPts) {
      const conn = buildOrthogonalOrStraightConnectorPoints(singleStrokeArrowPts, gridStep);
      pendingLinears.push({
        entry,
        kind: 'arrow',
        arrowEnd: 'end',
        origin: conn.origin,
        relPoints: conn.relPoints,
      });
      continue;
    }

    // Check wavy horizontal text-squiggle placeholder vs normal line
    const conn = buildOrthogonalOrStraightConnectorPoints(entry.points, gridStep);
    pendingLinears.push({
      entry,
      kind: 'line',
      origin: conn.origin,
      relPoints: conn.relPoints,
    });
  }

  // Step 3: Co-align box coordinates & dimensions within `alignTolerance` onto `gridStep`
  const xMap = clusterAxisValues(
    [...existingXs, ...pendingBoxes.map((b) => b.x)],
    alignTolerance,
    gridStep
  );
  const yMap = clusterAxisValues(
    [...existingYs, ...pendingBoxes.map((b) => b.y)],
    alignTolerance,
    gridStep
  );
  const wMap = clusterAxisValues(
    [...existingWs, ...pendingBoxes.map((b) => b.width)],
    alignTolerance,
    gridStep
  );
  const hMap = clusterAxisValues(
    [...existingHs, ...pendingBoxes.map((b) => b.height)],
    alignTolerance,
    gridStep
  );

  const replacementByIndex = new Map<number, Record<string, unknown> | null>();
  let stepCounter = 1;
  for (const headId of consumedHeadIds) {
    const headEntry = targetFreedraws.find((f) => f.id === headId);
    if (headEntry) {
      const prevVersion =
        typeof headEntry.raw.version === 'number' && Number.isFinite(headEntry.raw.version)
          ? Math.max(1, Math.trunc(headEntry.raw.version))
          : 1;
      // Emit an Excalidraw CvRDT tombstone (`isDeleted: true` + bumped `version`) so 3-way server
      // & multiplayer CRDT joins delete the merged chevron stroke instead of resurrecting it.
      replacementByIndex.set(headEntry.index, {
        ...headEntry.raw,
        id: headEntry.id,
        isDeleted: true,
        version: prevVersion + 1,
        versionNonce: nextDeterministicNonce(headEntry.id, nowMs + stepCounter++),
        updated: nowMs,
      });
    }
  }

  const recognizedCounts = { ...emptyCounts };
  const normalizedElementIds: string[] = [];

  const isDarkCanvas = isDarkCanvasBackground(
    isPlainRecord(doc.appState) ? doc.appState.viewBackgroundColor : undefined
  );
  const containerBoxes: Array<{ index: number; shape: Record<string, unknown>; area: number }> = [];

  for (const box of pendingBoxes) {
    const snappedX = xMap.get(box.x) ?? snapToGrid(box.x, gridStep);
    const snappedY = yMap.get(box.y) ?? snapToGrid(box.y, gridStep);
    const snappedW = Math.max(gridStep * 3, wMap.get(box.width) ?? snapToGrid(box.width, gridStep));
    const snappedH = Math.max(gridStep * 3, hMap.get(box.height) ?? snapToGrid(box.height, gridStep));
    const isLargeContainer = snappedW >= 200 && snappedH >= 140;
    const rawBg =
      typeof box.entry.raw.backgroundColor === 'string' &&
      box.entry.raw.backgroundColor.trim() &&
      box.entry.raw.backgroundColor.trim().toLowerCase() !== 'transparent'
        ? box.entry.raw.backgroundColor.trim()
        : isLargeContainer && box.kind === 'rectangle' && !isDarkCanvas
          ? '#ffffff'
          : 'transparent';

    const shape = buildNormalizedExcalidrawBase(
      box.entry.raw,
      {
        id: box.entry.id,
        type: box.kind,
        x: snappedX,
        y: snappedY,
        width: snappedW,
        height: snappedH,
        backgroundColor: rawBg,
        roundness: box.kind === 'rectangle' ? { type: 3 } : box.kind === 'diamond' ? { type: 2 } : null,
      },
      nowMs,
      stepCounter++
    );
    recognizedCounts[box.kind] += 1;
    normalizedElementIds.push(String(shape.id));
    replacementByIndex.set(box.entry.index, shape);
    containerBoxes.push({ index: box.entry.index, shape, area: snappedW * snappedH });
  }

  for (const lin of pendingLinears) {
    let minRelX = 0;
    let minRelY = 0;
    let maxRelX = 0;
    let maxRelY = 0;
    for (const [rx, ry] of lin.relPoints) {
      if (rx < minRelX) minRelX = rx;
      if (ry < minRelY) minRelY = ry;
      if (rx > maxRelX) maxRelX = rx;
      if (ry > maxRelY) maxRelY = ry;
    }
    const shape = buildNormalizedExcalidrawBase(
      lin.entry.raw,
      {
        id: lin.entry.id,
        type: lin.kind,
        x: lin.origin.x,
        y: lin.origin.y,
        width: Math.max(1, maxRelX - minRelX),
        height: Math.max(1, maxRelY - minRelY),
        backgroundColor: 'transparent',
        points: lin.relPoints,
        roundness: { type: 2 },
        lastCommittedPoint: null,
        startBinding: null,
        endBinding: null,
        startArrowhead: lin.kind === 'arrow' && lin.arrowEnd === 'start' ? 'arrow' : null,
        endArrowhead: lin.kind === 'arrow' && lin.arrowEnd !== 'start' ? 'arrow' : null,
      },
      nowMs,
      stepCounter++
    );
    recognizedCounts[lin.kind] += 1;
    normalizedElementIds.push(String(shape.id));
    replacementByIndex.set(lin.entry.index, shape);
  }

  // Step 4: Rebuild elements array while keeping large normalized opaque containers behind
  // inner child elements (e.g. text drawn earlier before the user drew a frame around it!)
  const nextElements: unknown[] = [];
  const hoistedLargeContainers: Array<Record<string, unknown>> = [];
  const hoistedSet = new Set<Record<string, unknown>>();
  for (const c of containerBoxes.sort((a, b) => b.area - a.area)) {
    if (c.area >= 200 * 140 && c.shape.type === 'rectangle') {
      hoistedLargeContainers.push(c.shape);
      hoistedSet.add(c.shape);
    }
  }
  nextElements.push(...hoistedLargeContainers);

  for (let i = 0; i < elements.length; i += 1) {
    if (replacementByIndex.has(i)) {
      const rep = replacementByIndex.get(i);
      if (rep && !hoistedSet.has(rep)) {
        nextElements.push(rep);
      }
    } else {
      nextElements.push(elements[i]);
    }
  }

  const nextDoc = {
    ...doc,
    elements: nextElements,
  };

  return {
    changed: normalizedElementIds.length > 0,
    sceneJson: JSON.stringify(nextDoc),
    normalizedStrokeCount: targetFreedraws.length,
    createdShapeCount: normalizedElementIds.length,
    recognizedCounts,
    normalizedElementIds,
  };
}
