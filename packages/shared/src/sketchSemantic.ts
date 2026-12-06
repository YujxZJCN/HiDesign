/**
 * Shared Excalidraw Sketch semantic extraction, canonical revision fingerprinting,
 * hydration-tolerant equivalence, text measurement/wrapping, and spatial diff core.
 *
 * Pure leaf module (zero sibling runtime imports) so `stageWorkflow.ts`, `sketchSanitizer.ts`,
 * and `versionDiff.ts` all share one single source of truth with zero circular dependencies.
 */

export interface RawSketchLabelObject {
  text?: string;
  fontSize?: number;
  fontFamily?: number;
  textAlign?: string;
  verticalAlign?: string;
  strokeColor?: string;
}

export interface RawSketchElement {
  id?: string;
  type?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  text?: string;
  originalText?: string;
  label?: string | RawSketchLabelObject;
  containerId?: string | null;
  points?: unknown[];
  strokeColor?: string;
  strokeStyle?: string;
  strokeWidth?: number;
  backgroundColor?: string;
  fillStyle?: string;
  opacity?: number;
  roundness?: unknown;
  fontSize?: number;
  fontFamily?: number;
  textAlign?: string;
  verticalAlign?: string;
  startArrowhead?: string | null;
  endArrowhead?: string | null;
  angle?: number;
  isDeleted?: boolean;
  versionNonce?: number;
}

export interface NormalizedSketchItem {
  key: string;
  id: string;
  kind: 'rect' | 'ellipse' | 'diamond' | 'line' | 'arrow' | 'text' | 'freedraw';
  x: number;
  y: number;
  w: number;
  h: number;
  x2?: number;
  y2?: number;
  /** Absolute canvas coordinates for line, arrow, and freedraw paths */
  points?: Array<[number, number]>;
  /** Single-line whitespace-collapsed label for diff matching & compact summaries */
  label: string;
  /** Label preserving intentional author newlines (\n) for multi-line SVG rendering */
  rawLabel?: string;
  stroke: string;
  fill: string;
  fillStyle?: 'solid' | 'hachure' | 'cross-hatch' | 'zigzag';
  dashed?: boolean;
  strokeStyle?: 'solid' | 'dashed' | 'dotted';
  strokeWidth?: number;
  /** Normalized opacity in [0, 1] (Excalidraw stores 0..100) */
  opacity?: number;
  /** True when the element uses Excalidraw rounded corners (`roundness != null`) */
  roundness?: boolean;
  /** Rotation angle in radians in (-π, π], omitted when 0 */
  angle?: number;
  /** Explicit text/label stroke color (e.g. #ffffff on dark CTA buttons) */
  labelColor?: string;
  /** Font size in canvas pixels */
  fontSize?: number;
  textAlign?: 'left' | 'center' | 'right';
  verticalAlign?: 'top' | 'middle' | 'bottom';
  startArrowhead?: string | null;
  endArrowhead?: string | null;
  /** Alignment-invariant horizontal anchor for standalone text (raw vs hydrated parity) */
  textAnchorX?: number;
}

export interface SketchModifiedItem {
  before: NormalizedSketchItem;
  after: NormalizedSketchItem;
  changeKinds: Array<'label' | 'moved' | 'resized' | 'path'>;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

export interface SketchSemanticDiff {
  identical: boolean;
  viewBox: string;
  beforeCount: number;
  afterCount: number;
  beforeShapes: NormalizedSketchItem[];
  afterShapes: NormalizedSketchItem[];
  unchanged: NormalizedSketchItem[];
  added: NormalizedSketchItem[];
  removed: NormalizedSketchItem[];
  modified: SketchModifiedItem[];
  summaryHighlights: string[];
}

export const SKETCH_KIND_LABELS: Record<NormalizedSketchItem['kind'], string> = {
  rect: '矩形',
  ellipse: '椭圆',
  diamond: '菱形',
  line: '线条',
  arrow: '箭头',
  text: '文本',
  freedraw: '手绘',
};

export const SKETCH_KIND_LABELS_EN: Record<NormalizedSketchItem['kind'], string> = {
  rect: 'Rect',
  ellipse: 'Ellipse',
  diamond: 'Diamond',
  line: 'Line',
  arrow: 'Arrow',
  text: 'Text',
  freedraw: 'Freedraw',
};

function fnv1aHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function quantizeCoord(n: unknown): number {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  // 2px quantization absorbs tiny sub-pixel float drift from Excalidraw hydration/rendering
  return Math.round(num / 2) * 2;
}

export function normalizeSketchTextSingleLine(raw: string | undefined): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim();
}

export function normalizeSketchRawLabel(raw: string | undefined): string {
  if (!raw) return '';
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n').map((line) => line.trimEnd());
  // Trim leading/trailing empty lines while preserving intentional paragraph breaks
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

function parseRawLabelObj(label: RawSketchElement['label']): RawSketchLabelObject | null {
  if (typeof label === 'string') {
    return { text: label };
  }
  if (label && typeof label === 'object') {
    return label;
  }
  return null;
}

function normalizeAlign(raw: unknown): 'left' | 'center' | 'right' | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'left' || v === 'center' || v === 'right') return v;
  return undefined;
}

function normalizeVerticalAlign(raw: unknown): 'top' | 'middle' | 'bottom' | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'top' || v === 'middle' || v === 'bottom') return v;
  return undefined;
}

function normalizeFillStyle(
  raw: unknown
): NormalizedSketchItem['fillStyle'] | undefined {
  if (raw === 'solid' || raw === 'hachure' || raw === 'cross-hatch' || raw === 'zigzag') {
    return raw;
  }
  return undefined;
}

function normalizeStrokeStyle(
  raw: unknown
): NormalizedSketchItem['strokeStyle'] | undefined {
  if (raw === 'solid' || raw === 'dashed' || raw === 'dotted') return raw;
  return undefined;
}

function normalizeArrowhead(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed === 'none') return null;
    return trimmed;
  }
  return undefined;
}

function normalizeColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'transparent' || lower === 'none') return undefined;
  return trimmed;
}

function normalizeFontSize(raw: unknown): number | undefined {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.max(8, Math.min(96, Math.round(n * 10) / 10));
}

function normalizeOpacity(raw: unknown): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  const clamped = Math.max(0, Math.min(100, n));
  return Math.round((clamped / 100) * 1000) / 1000;
}

function normalizeAngle(raw: unknown): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  const twoPi = Math.PI * 2;
  let wrapped = ((n + Math.PI) % twoPi + twoPi) % twoPi - Math.PI;
  if (wrapped <= -Math.PI) wrapped += twoPi;
  if (Math.abs(wrapped) < 0.005) return undefined;
  return Math.round(wrapped * 1000) / 1000;
}

/* ============================================================================
   CJK + Latin Text Width Estimation & Multi-Line Wrapping (pure, SVG-safe)
   ============================================================================ */

export function estimateSketchCharWidthEm(ch: string): number {
  const code = ch.codePointAt(0) ?? 32;
  // Space & thin punctuation
  if (ch === ' ') return 0.3;
  if (ch === '\t') return 1.2;
  if ('ilI1|!.,:;\'`·‹›'.includes(ch)) return 0.34;
  if ('()[]{}fjrt-/\\'.includes(ch)) return 0.42;
  if ('MW@#%&'.includes(ch)) return 0.82;
  // Small geometric / UI symbols (▾, ▸, ▷, ♡, ♥, ★, →, ＋, etc.)
  if ('▾▴▸◂▷▶◀◁‹›♡♥★☆•●○⏸→←↑↓＋×✓✕'.includes(ch)) return 0.66;
  // Fullwidth / CJK ideographs, kana, hangul, CJK punctuation & symbols
  if (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    code >= 0x1f000
  ) {
    return 1.0;
  }
  // Uppercase Latin & digits
  if ((code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39)) {
    return 0.64;
  }
  // Lowercase Latin & standard ASCII symbols
  if (code >= 0x20 && code <= 0x7e) {
    return 0.54;
  }
  // Other Unicode symbols
  return 0.78;
}

export function estimateSketchTextWidthPx(text: string, fontSize: number): number {
  if (!text) return 0;
  let totalEm = 0;
  for (const ch of text) {
    totalEm += estimateSketchCharWidthEm(ch);
  }
  return totalEm * fontSize;
}

function truncateLineToFit(line: string, maxWidthPx: number, fontSize: number): string {
  const ellipsis = '…';
  const ellipsisW = estimateSketchTextWidthPx(ellipsis, fontSize);
  const budget = Math.max(0, maxWidthPx - ellipsisW);
  let acc = '';
  let w = 0;
  for (const ch of line) {
    const cw = estimateSketchCharWidthEm(ch) * fontSize;
    if (acc.length > 0 && w + cw > budget) break;
    acc += ch;
    w += cw;
  }
  return acc ? `${acc.trimEnd()}${ellipsis}` : ellipsis;
}

function isAsciiWordChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    ch === '_' ||
    ch === '-' ||
    ch === '.' ||
    ch === '/'
  );
}

/**
 * Wraps mixed CJK / Latin text into display lines that fit within `maxWidthPx`,
 * strictly preserving explicit `\n` paragraph breaks and never overflowing container width.
 */
export function wrapSketchLabelLines(
  rawText: string,
  maxWidthPx: number,
  fontSize: number,
  maxLines = 24
): string[] {
  const clean = normalizeSketchRawLabel(rawText);
  if (!clean) return [];
  const safeMaxW = Math.max(fontSize * 0.9, maxWidthPx);
  const safeMaxLines = Math.max(1, Math.floor(maxLines));
  const paragraphs = clean.split('\n');
  const lines: string[] = [];
  let overflowed = false;

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    const para = paragraphs[pIdx].trim();
    if (!para) {
      if (lines.length < safeMaxLines) {
        lines.push('');
      } else {
        overflowed = true;
      }
      continue;
    }

    // Tokenize into ASCII words, whitespace runs, and individual CJK/symbol chars
    const tokens: string[] = [];
    let i = 0;
    const chars = Array.from(para);
    while (i < chars.length) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\t') {
        let j = i + 1;
        while (j < chars.length && (chars[j] === ' ' || chars[j] === '\t')) j += 1;
        tokens.push(chars.slice(i, j).join(''));
        i = j;
      } else if (isAsciiWordChar(ch)) {
        let j = i + 1;
        while (j < chars.length && isAsciiWordChar(chars[j])) j += 1;
        tokens.push(chars.slice(i, j).join(''));
        i = j;
      } else {
        tokens.push(ch);
        i += 1;
      }
    }

    let current = '';
    let currentW = 0;

    const pushLine = (textLine: string): boolean => {
      if (lines.length >= safeMaxLines) {
        overflowed = true;
        return false;
      }
      lines.push(textLine.trimEnd());
      return true;
    };

    for (const tok of tokens) {
      const isSpace = /^\s+$/.test(tok);
      if (isSpace && current === '') continue;
      const tokW = estimateSketchTextWidthPx(tok, fontSize);

      if (current !== '' && currentW + tokW > safeMaxW) {
        if (!pushLine(current)) {
          current = '';
          break;
        }
        current = '';
        currentW = 0;
        if (isSpace) continue;
      }

      if (tokW > safeMaxW && tok.length > 1) {
        // Hard-break an overly long single ASCII word / URL across lines
        for (const ch of tok) {
          const cw = estimateSketchCharWidthEm(ch) * fontSize;
          if (current !== '' && currentW + cw > safeMaxW) {
            if (!pushLine(current)) {
              current = '';
              break;
            }
            current = '';
            currentW = 0;
          }
          current += ch;
          currentW += cw;
        }
        if (overflowed) break;
      } else {
        current += tok;
        currentW += tokW;
      }
    }

    if (overflowed) break;
    if (current.trim().length > 0) {
      if (!pushLine(current)) break;
    }
  }

  if (overflowed && lines.length > 0) {
    const lastIdx = lines.length - 1;
    lines[lastIdx] = truncateLineToFit(lines[lastIdx], safeMaxW, fontSize);
  }

  return lines.length > 0 ? lines : [truncateLineToFit(clean, safeMaxW, fontSize)];
}

/* ============================================================================
   Element Extraction & Canonical Revision Fingerprinting
   ============================================================================ */

const LIVE_ELEMENTS_CACHE_MAX = 32;
const liveElementsCache = new Map<string, readonly RawSketchElement[]>();

function getCachedLiveSketchElements(
  sketchSceneJson: string | null | undefined
): readonly RawSketchElement[] {
  if (!sketchSceneJson) return [];
  const hit = liveElementsCache.get(sketchSceneJson);
  if (hit !== undefined) {
    liveElementsCache.delete(sketchSceneJson);
    liveElementsCache.set(sketchSceneJson, hit);
    return hit;
  }
  let live: RawSketchElement[] = [];
  try {
    const parsed = JSON.parse(sketchSceneJson) as { elements?: unknown[] };
    if (Array.isArray(parsed.elements)) {
      live = parsed.elements.filter(
        (el): el is RawSketchElement =>
          Boolean(el && typeof el === 'object' && !(el as RawSketchElement).isDeleted)
      );
    }
  } catch {
    live = [];
  }
  if (liveElementsCache.size >= LIVE_ELEMENTS_CACHE_MAX) {
    const oldest = liveElementsCache.keys().next().value;
    if (oldest !== undefined) liveElementsCache.delete(oldest);
  }
  liveElementsCache.set(sketchSceneJson, live);
  return live;
}

/**
 * Pre-populates `liveElementsCache` directly from an in-memory Excalidraw element array right after
 * `JSON.stringify`, eliminating the reverse `JSON.parse(serialized)` on every `+180ms` sketch sync
 * and `+1280ms` auto-save when computing content revisions and stage workflow counts.
 */
export function primeLiveSketchElementsCache(
  sketchSceneJson: string | null | undefined,
  elements: readonly unknown[]
): void {
  if (!sketchSceneJson || !Array.isArray(elements)) return;
  const live: RawSketchElement[] = [];
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (el && typeof el === 'object' && !(el as RawSketchElement).isDeleted) {
      live.push({ ...(el as RawSketchElement) });
    }
  }
  if (liveElementsCache.has(sketchSceneJson)) {
    liveElementsCache.delete(sketchSceneJson);
  } else if (liveElementsCache.size >= LIVE_ELEMENTS_CACHE_MAX) {
    const oldest = liveElementsCache.keys().next().value;
    if (oldest !== undefined) liveElementsCache.delete(oldest);
  }
  liveElementsCache.set(sketchSceneJson, live);
}

export function extractLiveSketchElements(
  sketchSceneJson: string | null | undefined
): RawSketchElement[] {
  const cached = getCachedLiveSketchElements(sketchSceneJson);
  if (cached.length === 0) return [];
  return cached.map((el) => ({ ...el }));
}

function getStandaloneTextRaw(el: RawSketchElement): string {
  const lblObj = parseRawLabelObj(el.label);
  const raw =
    typeof el.originalText === 'string'
      ? el.originalText
      : typeof el.text === 'string'
        ? el.text
        : lblObj?.text;
  return typeof raw === 'string' ? raw : '';
}

/**
 * Counts semantic/logical sketch elements from a raw element array,
 * folding Excalidraw's internal bound-text child elements (`type === 'text' && containerId`)
 * into their parent containers and excluding deleted / blank standalone text nodes.
 */
export function countSemanticSketchElementsFromArray(elements: readonly unknown[]): number {
  if (!Array.isArray(elements) || elements.length === 0) return 0;
  let count = 0;
  for (const item of elements) {
    if (!item || typeof item !== 'object') continue;
    const el = item as RawSketchElement;
    if (el.isDeleted) continue;
    const rawType = String(el.type || 'rectangle').toLowerCase();
    if (rawType === 'text') {
      if (el.containerId) continue;
      if (!normalizeSketchTextSingleLine(getStandaloneTextRaw(el))) continue;
    }
    count += 1;
  }
  return count;
}

const SKETCH_METRIC_CACHE_MAX = 48;
const semanticCountCache = new Map<string, number>();
const sketchRevCache = new Map<string, string>();
const legacySketchRevCache = new Map<string, string>();
const rawSkeletonCache = new Map<string, boolean>();
const sketchEquivCache = new Map<string, { a: string; b: string; result: boolean }>();

function readBoundedCache<T>(cache: Map<string, T>, key: string): T | undefined {
  if (!cache.has(key)) return undefined;
  const val = cache.get(key)!;
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function writeBoundedCache<T>(cache: Map<string, T>, key: string, value: T): T {
  if (cache.size >= SKETCH_METRIC_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

export function countSemanticSketchElements(
  sketchSceneJson: string | null | undefined
): number {
  if (!sketchSceneJson) return 0;
  const hit = readBoundedCache(semanticCountCache, sketchSceneJson);
  if (hit !== undefined) return hit;
  return writeBoundedCache(
    semanticCountCache,
    sketchSceneJson,
    countSemanticSketchElementsFromArray(getCachedLiveSketchElements(sketchSceneJson))
  );
}

/**
 * Returns true when `sketchSceneJson` contains unhydrated Agent skeleton elements
 * (lacking Excalidraw's `versionNonce` or linear `points`).
 */
export function isRawSketchSkeleton(sketchSceneJson: string | null | undefined): boolean {
  if (!sketchSceneJson) return false;
  const hit = readBoundedCache(rawSkeletonCache, sketchSceneJson);
  if (hit !== undefined) return hit;
  const live = getCachedLiveSketchElements(sketchSceneJson);
  const res =
    live.length > 0 &&
    live.some(
      (el) =>
        typeof el.versionNonce !== 'number' ||
        ((el.type === 'arrow' || el.type === 'line') && !Array.isArray(el.points))
    );
  return writeBoundedCache(rawSkeletonCache, sketchSceneJson, res);
}

function extractLinearAbsPoints(el: RawSketchElement): Array<[number, number]> {
  const baseX = Number.isFinite(Number(el.x)) ? Number(el.x) : 0;
  const baseY = Number.isFinite(Number(el.y)) ? Number(el.y) : 0;
  const absPoints: Array<[number, number]> = [];
  if (Array.isArray(el.points) && el.points.length >= 2) {
    for (const pt of el.points) {
      if (Array.isArray(pt) && pt.length >= 2) {
        const px = Number(pt[0]);
        const py = Number(pt[1]);
        if (Number.isFinite(px) && Number.isFinite(py)) {
          absPoints.push([baseX + px, baseY + py]);
        }
      }
    }
  }
  if (absPoints.length >= 2) return absPoints;
  // Fallback for raw skeletons without `points` (preserve signed width/height!)
  const rawW = Number.isFinite(Number(el.width)) ? Number(el.width) : 0;
  const rawH = Number.isFinite(Number(el.height)) ? Number(el.height) : 0;
  const dx = rawW === 0 && rawH === 0 ? 40 : rawW;
  const dy = rawH;
  return [
    [baseX, baseY],
    [baseX + dx, baseY + dy],
  ];
}

function extractFreedrawAbsPoints(el: RawSketchElement): Array<[number, number]> | undefined {
  if (!Array.isArray(el.points) || el.points.length === 0) return undefined;
  const baseX = Number.isFinite(Number(el.x)) ? Number(el.x) : 0;
  const baseY = Number.isFinite(Number(el.y)) ? Number(el.y) : 0;
  const absPoints: Array<[number, number]> = [];
  for (const pt of el.points) {
    if (Array.isArray(pt) && pt.length >= 2) {
      const px = Number(pt[0]);
      const py = Number(pt[1]);
      if (Number.isFinite(px) && Number.isFinite(py)) {
        absPoints.push([baseX + px, baseY + py]);
      }
    }
  }
  return absPoints.length > 0 ? absPoints : undefined;
}

/**
 * Canonical semantic fingerprint of the Sketch canvas.
 * - Returns '' when the canvas has 0 live elements.
 * - Ignores `appState` (pan/zoom/selection/grid), random seeds, versionNonce, and deleted elements.
 * - Prefers `originalText` over wrapped `text` and normalizes whitespace so Excalidraw line-wrapping
 *   never creates false drift.
 * - Canonicalizes standalone `text` by alignment anchor (`left` / `center` / `right`) so Excalidraw's
 *   `-width/2` / `-width` hydration shift hashes identically.
 * - Captures linear non-zero start offsets, signed direction, intermediate bend points, and arrowheads.
 */
export function computeSketchContentRev(sketchSceneJson: string | null | undefined): string {
  if (!sketchSceneJson) return '';
  const hit = readBoundedCache(sketchRevCache, sketchSceneJson);
  if (hit !== undefined) return hit;

  const live = getCachedLiveSketchElements(sketchSceneJson);
  if (live.length === 0) return writeBoundedCache(sketchRevCache, sketchSceneJson, '');

  const boundTextByContainer = new Map<string, string>();
  for (const el of live) {
    if (el.type === 'text' && el.containerId) {
      const rawTxt = typeof el.originalText === 'string' ? el.originalText : el.text;
      const cleaned = normalizeSketchTextSingleLine(typeof rawTxt === 'string' ? rawTxt : '');
      if (cleaned) {
        const prev = boundTextByContainer.get(el.containerId);
        boundTextByContainer.set(el.containerId, prev ? `${prev} ${cleaned}` : cleaned);
      }
    }
  }

  const canonicalTokens: string[] = [];
  for (const el of live) {
    if (el.type === 'text' && el.containerId) {
      continue;
    }

    const type = String(el.type || 'rectangle').toLowerCase();
    const normAng = normalizeAngle(el.angle);
    const angDeg = normAng !== undefined ? Math.round((normAng * 180) / Math.PI) : 0;
    const angPart = angDeg !== 0 ? `@${angDeg}` : '';

    if (type === 'text') {
      const txt = normalizeSketchTextSingleLine(getStandaloneTextRaw(el));
      if (!txt) continue;
      const align = normalizeAlign(el.textAlign) || 'left';
      const rawX = Number.isFinite(Number(el.x)) ? Number(el.x) : 0;
      const measuredW =
        typeof el.width === 'number' && Number.isFinite(el.width) && el.width > 0 ? el.width : 0;
      const anchorX =
        align === 'center' && measuredW > 0
          ? rawX + measuredW / 2
          : align === 'right' && measuredW > 0
            ? rawX + measuredW
            : rawX;
      canonicalTokens.push(`text:${quantizeCoord(anchorX)},${quantizeCoord(el.y)}${angPart}:${txt}`);
      continue;
    }

    const lblObj = parseRawLabelObj(el.label);
    const labelText = normalizeSketchTextSingleLine(
      (el.id ? boundTextByContainer.get(el.id) : undefined) ||
        lblObj?.text ||
        (typeof el.originalText === 'string' ? el.originalText : undefined) ||
        (typeof el.text === 'string' ? el.text : '')
    );

    if (type === 'arrow' || type === 'line') {
      const pts = extractLinearAbsPoints(el);
      const first = pts[0];
      const last = pts[pts.length - 1];
      const sx = quantizeCoord(first[0]);
      const sy = quantizeCoord(first[1]);
      const dx = quantizeCoord(last[0] - first[0]);
      const dy = quantizeCoord(last[1] - first[1]);
      const midPart =
        pts.length > 2
          ? `;${pts
              .slice(1, -1)
              .map(([px, py]) => `${quantizeCoord(px - first[0])},${quantizeCoord(py - first[1])}`)
              .join('|')}`
          : '';
      const headPart =
        type === 'arrow'
          ? `;${normalizeArrowhead(el.startArrowhead) || 'none'}>${
              el.endArrowhead === undefined ? 'arrow' : normalizeArrowhead(el.endArrowhead) || 'none'
            }`
          : '';
      canonicalTokens.push(`${type}:${sx},${sy},${dx},${dy}${midPart}${headPart}${angPart}:${labelText}`);
      continue;
    }

    const x = quantizeCoord(el.x);
    const y = quantizeCoord(el.y);

    if (type === 'freedraw') {
      const absPts = extractFreedrawAbsPoints(el);
      const ptCount = absPts ? absPts.length : Array.isArray(el.points) ? el.points.length : 0;
      let samplePart = '';
      if (absPts && absPts.length >= 2) {
        const [x0, y0] = absPts[0];
        const sampleIdxs = Array.from(
          new Set([
            0,
            Math.floor((absPts.length - 1) * 0.25),
            Math.floor((absPts.length - 1) * 0.5),
            Math.floor((absPts.length - 1) * 0.75),
            absPts.length - 1,
          ])
        );
        samplePart = `;${sampleIdxs
          .map((idx) => `${quantizeCoord(absPts[idx][0] - x0)},${quantizeCoord(absPts[idx][1] - y0)}`)
          .join('|')}`;
      }
      canonicalTokens.push(
        `freedraw:${x},${y},${quantizeCoord(el.width)},${quantizeCoord(el.height)},${ptCount}${samplePart}${angPart}`
      );
      continue;
    }

    const w = quantizeCoord(el.width);
    const h = quantizeCoord(el.height);
    canonicalTokens.push(`${type}:${x},${y},${w},${h}${angPart}:${labelText}`);
  }

  if (canonicalTokens.length === 0) return writeBoundedCache(sketchRevCache, sketchSceneJson, '');
  canonicalTokens.sort();
  return writeBoundedCache(sketchRevCache, sketchSceneJson, fnv1aHash(canonicalTokens.join('\n')));
}

/**
 * Legacy v1 Sketch content fingerprint kept solely for backwards-compatible matching
 * against `stageSync.prototypeSyncedSketchRev` / `dismissedPrototypeDriftKey` persisted
 * in historical projects prior to the canonical anchor/polyline fingerprint upgrade.
 */
export function computeLegacySketchContentRev(sketchSceneJson: string | null | undefined): string {
  if (!sketchSceneJson) return '';
  const hit = readBoundedCache(legacySketchRevCache, sketchSceneJson);
  if (hit !== undefined) return hit;

  const live = getCachedLiveSketchElements(sketchSceneJson);
  if (live.length === 0) return writeBoundedCache(legacySketchRevCache, sketchSceneJson, '');

  const boundTextByContainer = new Map<string, string>();
  for (const el of live) {
    if (el.type === 'text' && el.containerId) {
      const rawTxt = typeof el.originalText === 'string' ? el.originalText : el.text;
      const cleaned = normalizeSketchTextSingleLine(typeof rawTxt === 'string' ? rawTxt : '');
      if (cleaned) {
        const prev = boundTextByContainer.get(el.containerId);
        boundTextByContainer.set(el.containerId, prev ? `${prev} ${cleaned}` : cleaned);
      }
    }
  }

  const legacyTokens: string[] = [];
  for (const el of live) {
    if (el.type === 'text' && el.containerId) continue;
    const type = String(el.type || 'rectangle').toLowerCase();
    const x = quantizeCoord(el.x);
    const y = quantizeCoord(el.y);
    const lblObj = parseRawLabelObj(el.label);
    const labelText = normalizeSketchTextSingleLine(
      (el.id ? boundTextByContainer.get(el.id) : undefined) ||
        lblObj?.text ||
        (typeof el.originalText === 'string' ? el.originalText : undefined) ||
        (typeof el.text === 'string' ? el.text : '')
    );

    if (type === 'text') {
      if (!labelText) continue;
      legacyTokens.push(`text:${x},${y}:${labelText}`);
      continue;
    }
    if (type === 'arrow' || type === 'line') {
      let dx = quantizeCoord(el.width);
      let dy = quantizeCoord(el.height);
      if (Array.isArray(el.points) && el.points.length >= 2) {
        const last = el.points[el.points.length - 1];
        if (Array.isArray(last) && last.length >= 2) {
          dx = quantizeCoord(last[0]);
          dy = quantizeCoord(last[1]);
        }
      }
      legacyTokens.push(`${type}:${x},${y},${dx},${dy}:${labelText}`);
      continue;
    }
    if (type === 'freedraw') {
      const ptCount = Array.isArray(el.points) ? el.points.length : 0;
      legacyTokens.push(
        `freedraw:${x},${y},${quantizeCoord(el.width)},${quantizeCoord(el.height)},${ptCount}`
      );
      continue;
    }
    legacyTokens.push(`${type}:${x},${y},${quantizeCoord(el.width)},${quantizeCoord(el.height)}:${labelText}`);
  }

  if (legacyTokens.length === 0) return writeBoundedCache(legacySketchRevCache, sketchSceneJson, '');
  legacyTokens.sort();
  return writeBoundedCache(legacySketchRevCache, sketchSceneJson, fnv1aHash(legacyTokens.join('\n')));
}

/* ============================================================================
   Normalized Sketch Item Extraction (full style, geometry, Z-order preserved)
   ============================================================================ */

interface BoundTextMeta {
  rawText: string;
  normalizedText: string;
  strokeColor?: string;
  fontSize?: number;
  textAlign?: 'left' | 'center' | 'right';
  verticalAlign?: 'top' | 'middle' | 'bottom';
}

export function extractNormalizedSketchItemsRaw(sketchJson?: string): NormalizedSketchItem[] {
  if (!sketchJson) return [];
  const live = getCachedLiveSketchElements(sketchJson);
  if (live.length === 0) return [];

  const boundTextByContainer = new Map<string, BoundTextMeta>();
  for (const el of live) {
    if (el.type === 'text' && el.containerId) {
      const rawSrc = typeof el.originalText === 'string' ? el.originalText : el.text;
      const rawText = normalizeSketchRawLabel(typeof rawSrc === 'string' ? rawSrc : '');
      const normalizedText = normalizeSketchTextSingleLine(rawText);
      if (normalizedText) {
        const prev = boundTextByContainer.get(el.containerId);
        if (prev) {
          prev.rawText = `${prev.rawText}\n${rawText}`;
          prev.normalizedText = `${prev.normalizedText} ${normalizedText}`;
        } else {
          boundTextByContainer.set(el.containerId, {
            rawText,
            normalizedText,
            strokeColor: normalizeColor(el.strokeColor),
            fontSize: normalizeFontSize(el.fontSize),
            textAlign: normalizeAlign(el.textAlign),
            verticalAlign: normalizeVerticalAlign(el.verticalAlign),
          });
        }
      }
    }
  }

  const out: NormalizedSketchItem[] = [];
  let seq = 0;

  for (const el of live) {
    if (out.length >= 1000) break;
    if (el.type === 'text' && el.containerId) continue;

    const rawType = String(el.type || 'rectangle').toLowerCase();
    const rawX = Number.isFinite(Number(el.x)) ? Number(el.x) : 0;
    const rawY = Number.isFinite(Number(el.y)) ? Number(el.y) : 0;
    const signedW = Number.isFinite(Number(el.width)) ? Number(el.width) : 0;
    const signedH = Number.isFinite(Number(el.height)) ? Number(el.height) : 0;
    const rawW = Math.abs(signedW);
    const rawH = Math.abs(signedH);
    const x = Math.round(rawX);
    const y = Math.round(rawY);
    const w = Math.round(rawW);
    const h = Math.round(rawH);

    const rawStrokeTrimmed = typeof el.strokeColor === 'string' ? el.strokeColor.trim() : '';
    const rawStrokeLower = rawStrokeTrimmed.toLowerCase();
    const stroke =
      rawStrokeLower === 'transparent' || rawStrokeLower === 'none'
        ? 'transparent'
        : normalizeColor(rawStrokeTrimmed) || '#3d3d3a';
    const strokeStyle = normalizeStrokeStyle(el.strokeStyle);
    const dashed = strokeStyle === 'dashed' || strokeStyle === 'dotted';
    const fill = normalizeColor(el.backgroundColor) || 'none';
    const fillStyle = normalizeFillStyle(el.fillStyle);
    const strokeWidthNum = Number(el.strokeWidth);
    const strokeWidth =
      Number.isFinite(strokeWidthNum) && strokeWidthNum > 0
        ? Math.max(0.5, Math.min(8, Math.round(strokeWidthNum * 2) / 2))
        : undefined;
    const opacity = normalizeOpacity(el.opacity);
    const roundness = Boolean(el.roundness);
    const angle = normalizeAngle(el.angle);
    const id = typeof el.id === 'string' ? el.id : '';

    const boundMeta = id ? boundTextByContainer.get(id) : undefined;
    const rawLabelObj = parseRawLabelObj(el.label);

    const rawLabelText = normalizeSketchRawLabel(
      boundMeta?.rawText ||
        rawLabelObj?.text ||
        (typeof el.originalText === 'string' ? el.originalText : undefined) ||
        (typeof el.text === 'string' ? el.text : '')
    );
    const label = normalizeSketchTextSingleLine(rawLabelText);

    seq += 1;

    if (rawType === 'arrow' || rawType === 'line') {
      const absPoints = extractLinearAbsPoints(el);
      const roundedPoints: Array<[number, number]> = absPoints.map(([px, py]) => [
        Math.round(px * 10) / 10,
        Math.round(py * 10) / 10,
      ]);
      const first = roundedPoints[0];
      const last = roundedPoints[roundedPoints.length - 1];
      let minPx = Infinity;
      let minPy = Infinity;
      let maxPx = -Infinity;
      let maxPy = -Infinity;
      for (const [px, py] of roundedPoints) {
        if (px < minPx) minPx = px;
        if (py < minPy) minPy = py;
        if (px > maxPx) maxPx = px;
        if (py > maxPy) maxPy = py;
      }

      const startArrowhead =
        rawType === 'arrow' ? normalizeArrowhead(el.startArrowhead) ?? null : null;
      const endArrowhead =
        rawType === 'arrow'
          ? el.endArrowhead === undefined
            ? 'arrow'
            : normalizeArrowhead(el.endArrowhead) ?? null
          : null;
      const labelColor = boundMeta?.strokeColor || normalizeColor(rawLabelObj?.strokeColor);
      // Match Excalidraw 0.18.1 DEFAULT_FONT_SIZE (20) & centered alignment for labeled arrows
      // so raw skeletons without label.fontSize match hydrated scenes with zero font-size jump.
      const fontSize = label
        ? boundMeta?.fontSize || normalizeFontSize(rawLabelObj?.fontSize) || 20
        : undefined;
      const textAlign = label
        ? boundMeta?.textAlign || normalizeAlign(rawLabelObj?.textAlign) || 'center'
        : undefined;

      out.push({
        key: id || `el-${seq}`,
        id,
        kind: rawType === 'arrow' ? 'arrow' : 'line',
        x: Math.round(first[0]),
        y: Math.round(first[1]),
        w: Math.round(maxPx - minPx),
        h: Math.round(maxPy - minPy),
        x2: Math.round(last[0]),
        y2: Math.round(last[1]),
        points: roundedPoints,
        label,
        ...(rawLabelText && rawLabelText !== label ? { rawLabel: rawLabelText } : {}),
        stroke,
        fill: 'none',
        ...(dashed ? { dashed: true } : {}),
        ...(strokeStyle ? { strokeStyle } : {}),
        ...(strokeWidth !== undefined ? { strokeWidth } : {}),
        ...(opacity !== undefined && opacity < 1 ? { opacity } : {}),
        ...(angle !== undefined ? { angle } : {}),
        ...(labelColor ? { labelColor } : {}),
        ...(fontSize !== undefined ? { fontSize } : {}),
        ...(textAlign ? { textAlign } : {}),
        ...(rawType === 'arrow' ? { startArrowhead, endArrowhead } : {}),
      });
      continue;
    }

    if (rawType === 'text') {
      if (!label) continue;
      // Match Excalidraw 0.18.1 DEFAULT_FONT_SIZE (20) so raw text without fontSize matches hydrated text
      const fontSize = normalizeFontSize(el.fontSize) ?? 20;
      const textAlign = normalizeAlign(el.textAlign) || 'left';
      const verticalAlign = normalizeVerticalAlign(el.verticalAlign) || 'top';
      const explicitLines = (rawLabelText || label).split('\n');
      const hasMeasuredW = typeof el.width === 'number' && Number.isFinite(el.width) && el.width > 0;
      const hasMeasuredH =
        typeof el.height === 'number' && Number.isFinite(el.height) && el.height > 0;
      const estW = Math.max(
        16,
        Math.round(
          Math.max(...explicitLines.map((ln) => estimateSketchTextWidthPx(ln, fontSize)))
        )
      );
      const estH = Math.max(12, Math.round(explicitLines.length * fontSize * 1.25));
      const boxW = hasMeasuredW ? Math.max(12, Math.round(el.width!)) : estW;
      const boxH = hasMeasuredH ? Math.max(12, Math.round(el.height!)) : estH;

      // Raw skeletons omit width and encode alignment anchor directly in el.x;
      // hydrated Excalidraw elements encode top-left in el.x and measured width in el.width.
      const textAnchorX = hasMeasuredW
        ? textAlign === 'center'
          ? Math.round(rawX + el.width! / 2)
          : textAlign === 'right'
            ? Math.round(rawX + el.width!)
            : Math.round(rawX)
        : Math.round(rawX);
      const topLeftX = hasMeasuredW
        ? Math.round(rawX)
        : textAlign === 'center'
          ? Math.round(rawX - boxW / 2)
          : textAlign === 'right'
            ? Math.round(rawX - boxW)
            : Math.round(rawX);

      out.push({
        key: id || `el-${seq}`,
        id,
        kind: 'text',
        x: topLeftX,
        y,
        w: boxW,
        h: boxH,
        label,
        ...(rawLabelText && rawLabelText !== label ? { rawLabel: rawLabelText } : {}),
        stroke,
        fill: 'none',
        ...(opacity !== undefined && opacity < 1 ? { opacity } : {}),
        ...(angle !== undefined ? { angle } : {}),
        labelColor: stroke,
        fontSize,
        textAlign,
        verticalAlign,
        textAnchorX,
      });
      continue;
    }

    if (rawType === 'freedraw') {
      const absPoints = extractFreedrawAbsPoints(el);
      let fx = x;
      let fy = y;
      let fw = Math.max(4, w || 20);
      let fh = Math.max(4, h || 20);
      if (absPoints && absPoints.length > 0) {
        let minPx = Infinity;
        let minPy = Infinity;
        let maxPx = -Infinity;
        let maxPy = -Infinity;
        for (const [px, py] of absPoints) {
          if (px < minPx) minPx = px;
          if (py < minPy) minPy = py;
          if (px > maxPx) maxPx = px;
          if (py > maxPy) maxPy = py;
        }
        fx = Math.round(minPx);
        fy = Math.round(minPy);
        fw = Math.max(4, Math.round(maxPx - minPx));
        fh = Math.max(4, Math.round(maxPy - minPy));
      }
      out.push({
        key: id || `el-${seq}`,
        id,
        kind: 'freedraw',
        x: fx,
        y: fy,
        w: fw,
        h: fh,
        ...(absPoints
          ? {
              points: absPoints.map(([px, py]) => [
                Math.round(px * 10) / 10,
                Math.round(py * 10) / 10,
              ]),
            }
          : {}),
        label,
        stroke,
        fill,
        ...(dashed ? { dashed: true } : {}),
        ...(strokeStyle ? { strokeStyle } : {}),
        ...(strokeWidth !== undefined ? { strokeWidth } : {}),
        ...(opacity !== undefined && opacity < 1 ? { opacity } : {}),
        ...(angle !== undefined ? { angle } : {}),
      });
      continue;
    }

    const kind: NormalizedSketchItem['kind'] =
      rawType === 'ellipse' ? 'ellipse' : rawType === 'diamond' ? 'diamond' : 'rect';
    // Normalize negative width/height shapes (e.g. flipped drag boxes) so top-left (x, y) is accurate
    const shapeX = Math.round(signedW < 0 ? rawX + signedW : rawX);
    const shapeY = Math.round(signedH < 0 ? rawY + signedH : rawY);
    const labelColor = boundMeta?.strokeColor || normalizeColor(rawLabelObj?.strokeColor);
    const fontSize = label
      ? boundMeta?.fontSize || normalizeFontSize(rawLabelObj?.fontSize) || 20
      : undefined;
    const textAlign = label
      ? boundMeta?.textAlign || normalizeAlign(rawLabelObj?.textAlign) || 'center'
      : undefined;
    const verticalAlign = label
      ? boundMeta?.verticalAlign || normalizeVerticalAlign(rawLabelObj?.verticalAlign) || 'middle'
      : undefined;

    out.push({
      key: id || `el-${seq}`,
      id,
      kind,
      x: shapeX,
      y: shapeY,
      w: Math.max(4, w || 80),
      h: Math.max(4, h || 40),
      label,
      ...(rawLabelText && rawLabelText !== label ? { rawLabel: rawLabelText } : {}),
      stroke,
      fill,
      ...(fillStyle ? { fillStyle } : {}),
      ...(dashed ? { dashed: true } : {}),
      ...(strokeStyle ? { strokeStyle } : {}),
      ...(strokeWidth !== undefined ? { strokeWidth } : {}),
      ...(opacity !== undefined && opacity < 1 ? { opacity } : {}),
      ...(roundness ? { roundness: true } : {}),
      ...(angle !== undefined ? { angle } : {}),
      ...(labelColor ? { labelColor } : {}),
      ...(fontSize !== undefined ? { fontSize } : {}),
      ...(textAlign ? { textAlign } : {}),
      ...(verticalAlign ? { verticalAlign } : {}),
    });
  }

  return out;
}

/* ============================================================================
   Geometry Helpers, Spatial Diff & Hydration-Tolerant Equivalence
   ============================================================================ */

export function getSketchItemCenter(s: NormalizedSketchItem): { cx: number; cy: number } {
  if (s.kind === 'line' || s.kind === 'arrow' || s.kind === 'freedraw') {
    if (s.points && s.points.length >= 2) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [px, py] of s.points) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
      if (Number.isFinite(minX)) {
        return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
      }
    }
    const x2 = s.x2 ?? s.x;
    const y2 = s.y2 ?? s.y;
    return { cx: (s.x + x2) / 2, cy: (s.y + y2) / 2 };
  }
  if (s.kind === 'text' && s.textAnchorX !== undefined) {
    return { cx: s.textAnchorX, cy: s.y + s.h / 2 };
  }
  return { cx: s.x + s.w / 2, cy: s.y + s.h / 2 };
}

export function computeUnifiedSketchViewBox(items: NormalizedSketchItem[]): string {
  if (items.length === 0) return '0 0 800 500';
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const s of items) {
    if (s.points && s.points.length >= 2) {
      for (const [px, py] of s.points) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
    } else if (s.kind === 'line' || s.kind === 'arrow') {
      const x2 = s.x2 ?? s.x;
      const y2 = s.y2 ?? s.y;
      minX = Math.min(minX, s.x, x2);
      minY = Math.min(minY, s.y, y2);
      maxX = Math.max(maxX, s.x, x2);
      maxY = Math.max(maxY, s.y, y2);
    } else {
      minX = Math.min(minX, s.x);
      minY = Math.min(minY, s.y);
      maxX = Math.max(maxX, s.x + s.w);
      maxY = Math.max(maxY, s.y + s.h);
    }
  }

  if (!Number.isFinite(minX)) return '0 0 800 500';
  const spanW = Math.max(160, maxX - minX);
  const spanH = Math.max(100, maxY - minY);
  const padX = Math.round(spanW * 0.08);
  const padY = Math.round(spanH * 0.1);
  return `${Math.round(minX - padX)} ${Math.round(minY - padY)} ${Math.round(spanW + padX * 2)} ${Math.round(spanH + padY * 2)}`;
}

function sketchDistance(a: NormalizedSketchItem, b: NormalizedSketchItem): number {
  const ca = getSketchItemCenter(a);
  const cb = getSketchItemCenter(b);
  return Math.hypot(ca.cx - cb.cx, ca.cy - cb.cy);
}

function getLinearRelativePoints(s: NormalizedSketchItem): Array<[number, number]> {
  if (s.points && s.points.length >= 2) {
    const [x0, y0] = s.points[0];
    return s.points.map(([px, py]) => [px - x0, py - y0]);
  }
  return [
    [0, 0],
    [(s.x2 ?? s.x) - s.x, (s.y2 ?? s.y) - s.y],
  ];
}

function hasAngleChanged(a?: number, b?: number): boolean {
  const angA = a ?? 0;
  const angB = b ?? 0;
  let diff = Math.abs(angA - angB) % (Math.PI * 2);
  if (diff > Math.PI) diff = Math.PI * 2 - diff;
  return diff > 0.052; // > ~3 degrees
}

function haveFreedrawPointsChanged(a: NormalizedSketchItem, b: NormalizedSketchItem): boolean {
  const ptsA = a.points;
  const ptsB = b.points;
  if (!ptsA && !ptsB) return false;
  if (!ptsA || !ptsB) return true;
  if (ptsA.length !== ptsB.length) return true;
  if (ptsA.length < 2) return false;
  const [ax0, ay0] = ptsA[0];
  const [bx0, by0] = ptsB[0];
  for (let i = 1; i < ptsA.length; i += 1) {
    const daX = ptsA[i][0] - ax0;
    const daY = ptsA[i][1] - ay0;
    const dbX = ptsB[i][0] - bx0;
    const dbY = ptsB[i][1] - by0;
    if (Math.abs(daX - dbX) > 6 || Math.abs(daY - dbY) > 6) {
      return true;
    }
  }
  return false;
}

function haveLinearPointsChanged(a: NormalizedSketchItem, b: NormalizedSketchItem): boolean {
  const ptsA = getLinearRelativePoints(a);
  const ptsB = getLinearRelativePoints(b);
  if (ptsA.length !== ptsB.length) return true;
  for (let i = 0; i < ptsA.length; i += 1) {
    if (Math.abs(ptsA[i][0] - ptsB[i][0]) > 6 || Math.abs(ptsA[i][1] - ptsB[i][1]) > 6) {
      return true;
    }
  }
  if (a.kind === 'arrow' && b.kind === 'arrow') {
    const sA = a.startArrowhead ?? null;
    const sB = b.startArrowhead ?? null;
    const eA = a.endArrowhead === undefined ? 'arrow' : a.endArrowhead;
    const eB = b.endArrowhead === undefined ? 'arrow' : b.endArrowhead;
    if (sA !== sB || eA !== eB) return true;
  }
  return false;
}

function isExcalidrawContainerHydrationAutoGrow(
  rawItem: NormalizedSketchItem,
  hydItem: NormalizedSketchItem,
  dx: number,
  dy: number
): boolean {
  if (rawItem.kind !== 'rect' && rawItem.kind !== 'ellipse' && rawItem.kind !== 'diamond') {
    return false;
  }
  if (!rawItem.label || rawItem.label !== hydItem.label) return false;
  if (Math.abs(dx) > 4 || Math.abs(dy) > 4) return false;
  // Width stays identical (or grows minimally on tight ellipses, e.g. 40 -> 42)
  const wGrowth = hydItem.w - rawItem.w;
  if (wGrowth < -4 || wGrowth > 8) return false;
  // Excalidraw only auto-GROWS container height to fit wrapped bound text + padding (never shrinks)
  const hGrowth = hydItem.h - rawItem.h;
  if (hGrowth < -4 || hGrowth > 96) return false;
  return true;
}

export function analyzeSketchItemsDiff(opts: {
  beforeShapes: NormalizedSketchItem[];
  afterShapes: NormalizedSketchItem[];
  revA?: string;
  revB?: string;
  isRawA?: boolean;
  isRawB?: boolean;
}): SketchSemanticDiff {
  const { beforeShapes, afterShapes, revA, revB, isRawA = false, isRawB = false } = opts;
  const viewBox = computeUnifiedSketchViewBox([...beforeShapes, ...afterShapes]);

  if (
    revA !== undefined &&
    revB !== undefined &&
    revA === revB &&
    beforeShapes.length === afterShapes.length
  ) {
    return {
      identical: true,
      viewBox,
      beforeCount: beforeShapes.length,
      afterCount: afterShapes.length,
      beforeShapes,
      afterShapes,
      unchanged: afterShapes,
      added: [],
      removed: [],
      modified: [],
      summaryHighlights: ['两个草图版本结构完全一致'],
    };
  }

  const isCrossHydration = isRawA !== isRawB;
  const matchedBefore = new Set<number>();
  const matchedAfter = new Set<number>();
  const pairs: Array<{ a: NormalizedSketchItem; b: NormalizedSketchItem; aIdx: number; bIdx: number }> = [];

  // Pass 1: exact non-empty ID + compatible kind
  const afterById = new Map<string, number>();
  afterShapes.forEach((s, idx) => {
    if (s.id) afterById.set(s.id, idx);
  });
  beforeShapes.forEach((a, i) => {
    if (!a.id) return;
    const j = afterById.get(a.id);
    if (j !== undefined && !matchedAfter.has(j) && afterShapes[j].kind === a.kind) {
      matchedBefore.add(i);
      matchedAfter.add(j);
      pairs.push({ a, b: afterShapes[j], aIdx: i, bIdx: j });
    }
  });

  // Pass 2: exact kind + exact non-empty label (globally closest pairs first so deleted duplicates never steal exact matches)
  const labelCandidates: Array<{ i: number; j: number; dist: number }> = [];
  beforeShapes.forEach((a, i) => {
    if (matchedBefore.has(i) || !a.label) return;
    afterShapes.forEach((b, j) => {
      if (matchedAfter.has(j) || b.kind !== a.kind || b.label !== a.label) return;
      labelCandidates.push({ i, j, dist: sketchDistance(a, b) });
    });
  });
  labelCandidates.sort((p, q) => p.dist - q.dist || p.i - q.i || p.j - q.j);
  for (const cand of labelCandidates) {
    if (matchedBefore.has(cand.i) || matchedAfter.has(cand.j)) continue;
    matchedBefore.add(cand.i);
    matchedAfter.add(cand.j);
    pairs.push({ a: beforeShapes[cand.i], b: afterShapes[cand.j], aIdx: cand.i, bIdx: cand.j });
  }

  // Pass 3: geometric proximity match for unlabeled / relabeled shapes (closest pairs first)
  const proxCandidates: Array<{ i: number; j: number; dist: number; sizeDiff: number }> = [];
  beforeShapes.forEach((a, i) => {
    if (matchedBefore.has(i)) return;
    afterShapes.forEach((b, j) => {
      if (matchedAfter.has(j) || b.kind !== a.kind) return;
      const dist = sketchDistance(a, b);
      const sizeDiff = Math.abs(a.w - b.w) + Math.abs(a.h - b.h);
      if (dist < 48 && sizeDiff < 120) {
        proxCandidates.push({ i, j, dist, sizeDiff });
      }
    });
  });
  proxCandidates.sort(
    (p, q) => p.dist - q.dist || p.sizeDiff - q.sizeDiff || p.i - q.i || p.j - q.j
  );
  for (const cand of proxCandidates) {
    if (matchedBefore.has(cand.i) || matchedAfter.has(cand.j)) continue;
    matchedBefore.add(cand.i);
    matchedAfter.add(cand.j);
    pairs.push({ a: beforeShapes[cand.i], b: afterShapes[cand.j], aIdx: cand.i, bIdx: cand.j });
  }

  // CRITICAL: Restore original drawing Z-order (`afterShapes` order) so background frames/drawers
  // NEVER get sorted on top of foreground text & controls!
  pairs.sort((p, q) => p.bIdx - q.bIdx);

  const unchanged: NormalizedSketchItem[] = [];
  const modified: SketchModifiedItem[] = [];

  for (const { a, b } of pairs) {
    const dx =
      a.kind === 'text' && a.textAnchorX !== undefined && b.textAnchorX !== undefined
        ? b.textAnchorX - a.textAnchorX
        : b.x - a.x;
    const dy = b.y - a.y;
    const dw = b.w - a.w;
    const dh = b.h - a.h;
    const changeKinds: SketchModifiedItem['changeKinds'] = [];

    if (a.label !== b.label) changeKinds.push('label');

    if (a.kind === 'line' || a.kind === 'arrow') {
      const movedStart = Math.abs(dx) > 6 || Math.abs(dy) > 6;
      const pathChanged = haveLinearPointsChanged(a, b) || hasAngleChanged(a.angle, b.angle);
      if (movedStart) changeKinds.push('moved');
      if (pathChanged) changeKinds.push('path');
    } else if (a.kind === 'freedraw') {
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) changeKinds.push('moved');
      if (Math.abs(dw) > 8 || Math.abs(dh) > 8) changeKinds.push('resized');
      if (haveFreedrawPointsChanged(a, b) || hasAngleChanged(a.angle, b.angle)) {
        changeKinds.push('path');
      }
    } else if (a.kind === 'text') {
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) changeKinds.push('moved');
      if (hasAngleChanged(a.angle, b.angle)) changeKinds.push('path');
      // Standalone text box width/height varies across browser font hydration without real edits
    } else {
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) changeKinds.push('moved');
      if (Math.abs(dw) > 8 || Math.abs(dh) > 8) {
        const isHydrationAutoGrow =
          isCrossHydration &&
          isExcalidrawContainerHydrationAutoGrow(
            isRawA ? a : b,
            isRawA ? b : a,
            dx,
            dy
          );
        if (!isHydrationAutoGrow) {
          changeKinds.push('resized');
        }
      }
      if (hasAngleChanged(a.angle, b.angle)) changeKinds.push('path');
    }

    if (changeKinds.length === 0) {
      unchanged.push(b);
    } else {
      modified.push({ before: a, after: b, changeKinds, dx, dy, dw, dh });
    }
  }

  const removed = beforeShapes.filter((_, i) => !matchedBefore.has(i));
  const added = afterShapes.filter((_, j) => !matchedAfter.has(j));
  const identical = added.length === 0 && removed.length === 0 && modified.length === 0;

  const summaryHighlights: string[] = [];
  if (added.length > 0) summaryHighlights.push(`新增 ${added.length} 个草图元素`);
  if (removed.length > 0) summaryHighlights.push(`移除 ${removed.length} 个元素`);
  if (modified.length > 0) summaryHighlights.push(`调整 ${modified.length} 处位置/文案`);
  if (identical) {
    summaryHighlights.push('两个草图版本结构完全一致');
  }

  return {
    identical,
    viewBox,
    beforeCount: beforeShapes.length,
    afterCount: afterShapes.length,
    beforeShapes,
    afterShapes,
    unchanged,
    added,
    removed,
    modified,
    summaryHighlights,
  };
}

/**
 * Hydration-tolerant semantic equivalence check for two already-sanitized sketch scenes.
 * Absorbs Excalidraw 0.18.1's deterministic 0.5-1px arrow insets, sub-pixel float jitter,
 * centered/right text alignment anchor conversion, and bound-text container height auto-grow
 * while strictly detecting any genuine user or AI edit.
 */
export function areRawSketchScenesEquivalent(
  beforeJson: string | null | undefined,
  afterJson: string | null | undefined
): boolean {
  const revA = computeSketchContentRev(beforeJson);
  const revB = computeSketchContentRev(afterJson);
  if (!revA && !revB) return true;
  if (!revA || !revB) return false;
  if (revA === revB) return true;

  const strA = beforeJson || '';
  const strB = afterJson || '';
  const cacheKey = `${revA}|${revB}`;
  const cached = readBoundedCache(sketchEquivCache, cacheKey);
  if (cached && cached.a === strA && cached.b === strB) {
    return cached.result;
  }

  const beforeShapes = extractNormalizedSketchItemsRaw(strA);
  const afterShapes = extractNormalizedSketchItemsRaw(strB);
  if (beforeShapes.length !== afterShapes.length) {
    writeBoundedCache(sketchEquivCache, cacheKey, { a: strA, b: strB, result: false });
    return false;
  }
  if (beforeShapes.length === 0) {
    writeBoundedCache(sketchEquivCache, cacheKey, { a: strA, b: strB, result: true });
    return true;
  }

  const diff = analyzeSketchItemsDiff({
    beforeShapes,
    afterShapes,
    revA,
    revB,
    isRawA: isRawSketchSkeleton(beforeJson),
    isRawB: isRawSketchSkeleton(afterJson),
  });
  writeBoundedCache(sketchEquivCache, cacheKey, { a: strA, b: strB, result: diff.identical });
  return diff.identical;
}

/**
 * Formats a single normalized sketch item into a deterministic human-readable manifest line.
 */
export function formatSingleSketchItemLine(
  s: NormalizedSketchItem,
  locale: 'zh' | 'en' = 'zh'
): string {
  const isEn = locale === 'en';
  const kindLabel = isEn ? SKETCH_KIND_LABELS_EN[s.kind] : SKETCH_KIND_LABELS[s.kind];
  const textPart = s.label ? (isEn ? `"${s.label}"` : `「${s.label}」`) : '';
  const deg = s.angle ? Math.round((s.angle * 180) / Math.PI) : 0;
  const rotPart = deg !== 0 ? ` ↻${deg}°` : '';
  if (s.kind === 'arrow' || s.kind === 'line') {
    const startHead = s.kind === 'arrow' ? s.startArrowhead ?? null : null;
    const endHead =
      s.kind === 'arrow' ? (s.endArrowhead === undefined ? 'arrow' : s.endArrowhead) : null;
    const headPart =
      s.kind === 'arrow' && (startHead || endHead !== 'arrow')
        ? ` [${startHead || 'none'}→${endHead || 'none'}]`
        : '';
    if (s.points && s.points.length > 2) {
      const pathStr = s.points
        .map(([px, py]) => `${Math.round(px)},${Math.round(py)}`)
        .join(' → ');
      return `[${kindLabel}] ${textPart} (${pathStr})${headPart}${rotPart}`.replace(/\s{2,}/g, ' ');
    }
    return `[${kindLabel}] ${textPart} (${s.x},${s.y} → ${s.x2 ?? s.x},${s.y2 ?? s.y})${headPart}${rotPart}`.replace(
      /\s{2,}/g,
      ' '
    );
  }
  if (s.kind === 'text') {
    const anchorX = s.textAnchorX ?? s.x;
    const sizePart = s.fontSize ? `${Math.round(s.fontSize)}px @ ` : '@ ';
    return `[${kindLabel}] ${textPart} (${sizePart}${anchorX},${s.y})${rotPart}`.replace(/\s{2,}/g, ' ');
  }
  if (s.kind === 'freedraw' && s.points && s.points.length > 0) {
    const ptsLabel = isEn ? `${s.points.length}pts` : `${s.points.length}点`;
    return `[${kindLabel}] ${textPart} (${s.w}×${s.h} @ ${s.x},${s.y}, ${ptsLabel})${rotPart}`.replace(
      /\s{2,}/g,
      ' '
    );
  }
  return `[${kindLabel}] ${textPart} (${s.w}×${s.h} @ ${s.x},${s.y})${rotPart}`.replace(/\s{2,}/g, ' ');
}

/**
 * Builds canonical manifest line pairs directly from a `SketchSemanticDiff` so unchanged
 * raw-vs-hydrated pairs (0.5px arrow jitter, auto-grown heights, text box metrics) emit
 * identical context lines and ONLY genuinely added/removed/modified items appear as diff hunks.
 */
export function formatSketchDiffReadablePair(
  diff: SketchSemanticDiff,
  locale: 'zh' | 'en' = 'zh'
): {
  beforeText: string;
  afterText: string;
} {
  const emptyCanvasLabel = locale === 'en' ? '(Empty wireframe canvas)' : '（空白草图画布）';
  if (diff.beforeCount === 0 && diff.afterCount === 0) {
    return { beforeText: emptyCanvasLabel, afterText: emptyCanvasLabel };
  }
  if (diff.identical) {
    const items = diff.afterShapes.length > 0 ? diff.afterShapes : diff.beforeShapes;
    const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
    const text =
      sorted.length === 0
        ? emptyCanvasLabel
        : sorted.map((it) => formatSingleSketchItemLine(it, locale)).join('\n');
    return { beforeText: text, afterText: text };
  }

  const beforeEntries: Array<{ y: number; x: number; line: string }> = [];
  const afterEntries: Array<{ y: number; x: number; line: string }> = [];

  for (const u of diff.unchanged) {
    const line = formatSingleSketchItemLine(u, locale);
    beforeEntries.push({ y: u.y, x: u.x, line });
    afterEntries.push({ y: u.y, x: u.x, line });
  }
  for (const r of diff.removed) {
    beforeEntries.push({ y: r.y, x: r.x, line: formatSingleSketchItemLine(r, locale) });
  }
  for (const a of diff.added) {
    afterEntries.push({ y: a.y, x: a.x, line: formatSingleSketchItemLine(a, locale) });
  }
  for (const m of diff.modified) {
    beforeEntries.push({ y: m.before.y, x: m.before.x, line: formatSingleSketchItemLine(m.before, locale) });
    afterEntries.push({ y: m.after.y, x: m.after.x, line: formatSingleSketchItemLine(m.after, locale) });
  }

  beforeEntries.sort((a, b) => a.y - b.y || a.x - b.x || a.line.localeCompare(b.line));
  afterEntries.sort((a, b) => a.y - b.y || a.x - b.x || a.line.localeCompare(b.line));

  return {
    beforeText:
      beforeEntries.length === 0 ? emptyCanvasLabel : beforeEntries.map((e) => e.line).join('\n'),
    afterText:
      afterEntries.length === 0 ? emptyCanvasLabel : afterEntries.map((e) => e.line).join('\n'),
  };
}
