import type { NormalizedSketchItem } from '@hidesign/shared';

export type RgbTuple = [number, number, number];
export type RgbaTuple = [number, number, number, number];

/** Warm drafting-paper backdrop (#fcfbf9) behind SketchSingleBoard & SketchSpatialOverlaySvg. */
export const SKETCH_PAPER_RGB: readonly [number, number, number] = [
  252 / 255,
  251 / 255,
  249 / 255,
];

/** Default dark ink fallback (#242320) relative luminance. */
const DARK_INK_RGB: readonly [number, number, number] = [
  0x24 / 255,
  0x23 / 255,
  0x20 / 255,
];

const CSS_NAMED_COLORS: Record<string, readonly [number, number, number]> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  silver: [192, 192, 192],
  darkgray: [169, 169, 169],
  darkgrey: [169, 169, 169],
  dimgray: [105, 105, 105],
  dimgrey: [105, 105, 105],
  lightgray: [211, 211, 211],
  lightgrey: [211, 211, 211],
  whitesmoke: [245, 245, 245],
  ivory: [255, 255, 240],
  beige: [245, 245, 220],
  red: [255, 0, 0],
  maroon: [128, 0, 0],
  darkred: [139, 0, 0],
  crimson: [220, 20, 60],
  coral: [255, 127, 80],
  tomato: [255, 99, 71],
  salmon: [250, 128, 114],
  orange: [255, 165, 0],
  gold: [255, 215, 0],
  yellow: [255, 255, 0],
  olive: [128, 128, 0],
  lime: [0, 255, 0],
  green: [0, 128, 0],
  darkgreen: [0, 100, 0],
  lightgreen: [144, 238, 144],
  teal: [0, 128, 128],
  aqua: [0, 255, 255],
  cyan: [0, 255, 255],
  skyblue: [135, 206, 235],
  lightblue: [173, 216, 230],
  blue: [0, 0, 255],
  darkblue: [0, 0, 139],
  navy: [0, 0, 128],
  indigo: [75, 0, 130],
  purple: [128, 0, 128],
  fuchsia: [255, 0, 255],
  magenta: [255, 0, 255],
  violet: [238, 130, 238],
  pink: [255, 192, 203],
  brown: [165, 42, 42],
  slategray: [112, 128, 144],
  slategrey: [112, 128, 144],
};

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

const STRICT_CSS_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)%?$/;
const STRICT_CSS_HUE_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/;

function parseCssChannel(tok: string, isAlpha: boolean): number | null {
  const clean = tok.trim();
  if (!STRICT_CSS_NUM_RE.test(clean)) return null;
  const isPct = clean.endsWith('%');
  const num = parseFloat(clean);
  if (!Number.isFinite(num)) return null;
  if (isPct) return clamp01(num / 100);
  return isAlpha ? clamp01(num) : clamp01(num / 255);
}

function parseCssPercent(tok: string): number | null {
  const clean = tok.trim();
  if (!clean.endsWith('%') || !STRICT_CSS_NUM_RE.test(clean)) return null;
  const num = parseFloat(clean);
  if (!Number.isFinite(num)) return null;
  return clamp01(num / 100);
}

function parseCssHueDegrees(tok: string): number | null {
  const m = STRICT_CSS_HUE_RE.exec(tok.trim());
  if (!m) return null;
  const num = parseFloat(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = m[2] || 'deg';
  let deg = num;
  if (unit === 'rad') deg = (num * 180) / Math.PI;
  else if (unit === 'grad') deg = num * 0.9;
  else if (unit === 'turn') deg = num * 360;
  return ((deg % 360) + 360) % 360;
}

function splitCssFunctionalArgs(
  body: string
): { channels: [string, string, string]; alphaTok?: string } | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/')) {
    if (trimmed.includes(',')) return null;
    const slashParts = trimmed.split('/');
    if (slashParts.length !== 2) return null;
    const spaceParts = slashParts[0].trim().split(/\s+/).filter(Boolean);
    const alphaTok = slashParts[1].trim();
    if (spaceParts.length !== 3 || !alphaTok) return null;
    return { channels: [spaceParts[0], spaceParts[1], spaceParts[2]], alphaTok };
  }
  if (trimmed.includes(',')) {
    const commaParts = trimmed.split(',').map((p) => p.trim());
    if (commaParts.some((p) => !p)) return null;
    if (commaParts.length === 3) {
      return { channels: [commaParts[0], commaParts[1], commaParts[2]] };
    }
    if (commaParts.length === 4) {
      return {
        channels: [commaParts[0], commaParts[1], commaParts[2]],
        alphaTok: commaParts[3],
      };
    }
    return null;
  }
  const spaceParts = trimmed.split(/\s+/).filter(Boolean);
  if (spaceParts.length !== 3) return null;
  return { channels: [spaceParts[0], spaceParts[1], spaceParts[2]] };
}

function hslToRgb(hDeg: number, s: number, l: number): RgbTuple {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hDeg / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hDeg < 60) {
    r = c;
    g = x;
  } else if (hDeg < 120) {
    r = x;
    g = c;
  } else if (hDeg < 180) {
    g = c;
    b = x;
  } else if (hDeg < 240) {
    g = x;
    b = c;
  } else if (hDeg < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return [clamp01(r + m), clamp01(g + m), clamp01(b + m)];
}

/**
 * Parses hex (#rgb, #rgba, #rrggbb, #rrggbbaa), rgb()/rgba(), hsl()/hsla(),
 * transparent, and common CSS named keywords into normalized [r, g, b, a] in [0, 1].
 * Returns null for 'none', empty strings, or unrecognized CSS colors (e.g. var(), oklch()).
 */
export function parseSketchColorRgba(raw: string | undefined): RgbaTuple | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === 'none') return null;
  if (clean === 'transparent') return [0, 0, 0, 0];

  const named = CSS_NAMED_COLORS[clean];
  if (named) {
    return [named[0] / 255, named[1] / 255, named[2] / 255, 1];
  }

  if (clean.startsWith('#')) {
    const hex = clean.slice(1);
    if ((hex.length === 3 || hex.length === 4) && /^[0-9a-f]+$/.test(hex)) {
      const r = parseInt(hex[0] + hex[0], 16) / 255;
      const g = parseInt(hex[1] + hex[1], 16) / 255;
      const b = parseInt(hex[2] + hex[2], 16) / 255;
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return [r, g, b, a];
    }
    if ((hex.length === 6 || hex.length === 8) && /^[0-9a-f]+$/.test(hex)) {
      const r = parseInt(hex.slice(0, 2), 16) / 255;
      const g = parseInt(hex.slice(2, 4), 16) / 255;
      const b = parseInt(hex.slice(4, 6), 16) / 255;
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/.exec(clean);
  if (rgbMatch) {
    const parsed = splitCssFunctionalArgs(rgbMatch[1]);
    if (!parsed) return null;
    const r = parseCssChannel(parsed.channels[0], false);
    const g = parseCssChannel(parsed.channels[1], false);
    const b = parseCssChannel(parsed.channels[2], false);
    const a = parsed.alphaTok !== undefined ? parseCssChannel(parsed.alphaTok, true) : 1;
    if (r === null || g === null || b === null || a === null) return null;
    return [r, g, b, a];
  }

  const hslMatch = /^hsla?\(\s*([^)]+)\s*\)$/.exec(clean);
  if (hslMatch) {
    const parsed = splitCssFunctionalArgs(hslMatch[1]);
    if (!parsed) return null;
    const h = parseCssHueDegrees(parsed.channels[0]);
    const s = parseCssPercent(parsed.channels[1]);
    const l = parseCssPercent(parsed.channels[2]);
    const a = parsed.alphaTok !== undefined ? parseCssChannel(parsed.alphaTok, true) : 1;
    if (h === null || s === null || l === null || a === null) return null;
    const [r, g, b] = hslToRgb(h, s, l);
    return [r, g, b, a];
  }

  return null;
}

export function rgbToLuminance([r, g, b]: readonly [number, number, number]): number {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

const DARK_INK_LUM = rgbToLuminance(DARK_INK_RGB);

function luminanceToApproxSrgbGray(lum: number): number {
  const clamped = clamp01(lum);
  return clamped <= 0.0031308
    ? clamped * 12.92
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

export function parseSketchColorLuminance(raw: string | undefined): number | null {
  const rgba = parseSketchColorRgba(raw);
  if (!rgba || rgba[3] <= 0.001) return null;
  return rgbToLuminance([rgba[0], rgba[1], rgba[2]]);
}

export function sketchContrastRatio(l1: number, l2: number): number {
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function rotatePointAround(
  px: number,
  py: number,
  cx: number,
  cy: number,
  angle: number | undefined
): [number, number] {
  if (!angle || Math.abs(angle) < 0.005 || (px === cx && py === cy)) {
    return [px, py];
  }
  const dx = px - cx;
  const dy = py - cy;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
}

/**
 * Returns representative canvas points along `s`'s rendered label glyphs (20% / 50% / 80% span),
 * accounting for standalone text boxes, container text alignment, and SVG rotation around box center.
 */
export function getSketchLabelSamplePoints(s: NormalizedSketchItem): Array<[number, number]> {
  const cx = s.x + s.w / 2;
  const cy = s.y + s.h / 2;

  if (s.kind === 'text') {
    const localPts: Array<[number, number]> =
      s.w > 20
        ? [
            [s.x + s.w * 0.2, cy],
            [cx, cy],
            [s.x + s.w * 0.8, cy],
          ]
        : [[cx, cy]];
    return localPts.map(([px, py]) => rotatePointAround(px, py, cx, cy, s.angle));
  }

  const align = s.textAlign || 'center';
  const vAlign = s.verticalAlign || 'middle';
  const fs = Math.min(s.fontSize ?? 20, Math.max(8, Math.floor(Math.max(8, s.h - 4) * 0.85)));

  const localY =
    vAlign === 'top'
      ? s.y + Math.min(s.h / 2, Math.max(8, fs * 0.8))
      : vAlign === 'bottom'
        ? s.y + s.h - Math.min(s.h / 2, Math.max(8, fs * 0.8))
        : cy;

  const pad = Math.min(s.w / 2, Math.max(6, fs * 0.6));
  const innerW = Math.max(0, s.w - pad * 2);
  const estSpan = s.label
    ? Math.min(innerW, Math.max(fs, s.label.length * fs * 0.65))
    : innerW * 0.6;

  let localXs: number[];
  if (estSpan <= 20 || innerW <= 20) {
    const singleX =
      align === 'left'
        ? s.x + Math.min(s.w / 2, Math.max(10, fs * 1.2))
        : align === 'right'
          ? s.x + s.w - Math.min(s.w / 2, Math.max(10, fs * 1.2))
          : cx;
    localXs = [singleX];
  } else if (align === 'left') {
    localXs = [
      s.x + pad + estSpan * 0.2,
      s.x + pad + estSpan * 0.5,
      s.x + pad + estSpan * 0.8,
    ];
  } else if (align === 'right') {
    localXs = [
      s.x + s.w - pad - estSpan * 0.8,
      s.x + s.w - pad - estSpan * 0.5,
      s.x + s.w - pad - estSpan * 0.2,
    ];
  } else {
    localXs = [cx - estSpan * 0.3, cx, cx + estSpan * 0.3];
  }

  return localXs.map((lx) => rotatePointAround(lx, localY, cx, cy, s.angle));
}

/**
 * Returns the primary representative canvas point where `s`'s label glyphs sit,
 * accounting for standalone text bounding boxes, container text alignment, and rotation.
 */
export function getSketchLabelSamplePoint(s: NormalizedSketchItem): [number, number] {
  const pts = getSketchLabelSamplePoints(s);
  return pts[Math.floor(pts.length / 2)];
}

/**
 * Exact geometric hit test for rect (including rounded corners), ellipse, and diamond shapes,
 * with full rotation support matching VersionVisualStage SVG rendering.
 */
export function pointInSketchShape(
  px: number,
  py: number,
  shape: NormalizedSketchItem
): boolean {
  if (shape.kind !== 'rect' && shape.kind !== 'ellipse' && shape.kind !== 'diamond') {
    return false;
  }
  if (!(shape.w > 0 && shape.h > 0)) return false;

  const isRotated = Boolean(shape.angle && Math.abs(shape.angle) >= 0.005);
  if (!isRotated) {
    if (px < shape.x || px > shape.x + shape.w || py < shape.y || py > shape.y + shape.h) {
      return false;
    }
    if (shape.kind === 'rect' && !shape.roundness) return true;
  }

  const hw = shape.w / 2;
  const hh = shape.h / 2;
  const cx = shape.x + hw;
  const cy = shape.y + hh;
  let dx = px - cx;
  let dy = py - cy;

  if (isRotated) {
    const bound = hw + hh;
    if (Math.abs(dx) > bound || Math.abs(dy) > bound) return false;
    const cos = Math.cos(shape.angle!);
    const sin = Math.sin(shape.angle!);
    const ldx = dx * cos + dy * sin;
    const ldy = -dx * sin + dy * cos;
    dx = ldx;
    dy = ldy;
  }

  if (shape.kind === 'rect') {
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    if (ax > hw || ay > hh) return false;
    if (shape.roundness) {
      const rx = Math.min(20, Math.round(Math.min(shape.w, shape.h) * 0.22 * 10) / 10);
      if (rx > 0) {
        const ox = ax - (hw - rx);
        const oy = ay - (hh - rx);
        if (ox > 0 && oy > 0) {
          return ox * ox + oy * oy <= rx * rx;
        }
      }
    }
    return true;
  }
  if (shape.kind === 'ellipse') {
    return (dx * dx) / (hw * hw) + (dy * dy) / (hh * hh) <= 1;
  }
  return Math.abs(dx) / hw + Math.abs(dy) / hh <= 1;
}

function sampleSketchBackdropRgbAtPoint(
  px: number,
  py: number,
  shapes: readonly NormalizedSketchItem[],
  upper: number
): RgbTuple | null {
  let baseRgb: readonly [number, number, number] = SKETCH_PAPER_RGB;
  const translucentLayers: Array<{ r: number; g: number; b: number; a: number }> = [];

  for (let j = upper - 1; j >= 0; j -= 1) {
    const u = shapes[j];
    if (u.kind !== 'rect' && u.kind !== 'ellipse' && u.kind !== 'diamond') continue;
    if (!u.fill || u.fill === 'none') continue;
    if (!pointInSketchShape(px, py, u)) continue;

    const rgba = parseSketchColorRgba(u.fill);
    if (!rgba) {
      // A visible covering layer has an unrecognized CSS color; do not guess paper luminance.
      return null;
    }

    const fillOpacity = u.fillStyle === 'hachure' || u.fillStyle === 'cross-hatch' ? 0.45 : 1;
    const groupOpacity = u.opacity !== undefined && u.opacity < 1 ? Math.max(0.05, u.opacity) : 1;
    const alpha = rgba[3] * fillOpacity * groupOpacity;
    if (alpha <= 0.001) continue;

    if (alpha >= 0.999) {
      baseRgb = [rgba[0], rgba[1], rgba[2]];
      break;
    }
    translucentLayers.push({ r: rgba[0], g: rgba[1], b: rgba[2], a: alpha });
  }

  let r = baseRgb[0];
  let g = baseRgb[1];
  let b = baseRgb[2];
  for (let k = translucentLayers.length - 1; k >= 0; k -= 1) {
    const layer = translucentLayers[k];
    r = layer.r * layer.a + r * (1 - layer.a);
    g = layer.g * layer.a + g * (1 - layer.a);
    b = layer.b * layer.a + b * (1 - layer.a);
  }
  return [r, g, b];
}

/**
 * Composites the actual rendered backdrop RGB beneath `s` from preceding z-order shapes
 * (`shapes[0 .. shapeIndex - 1]`) over `#fcfbf9` paper.
 *
 * Samples along `getSketchLabelSamplePoints(s)` and takes the median-luminance RGB tuple so
 * small overlapping decorative marks at exact box center cannot flip contrast for a wide label.
 * Returns `null` if a visible covering shape uses an unparseable non-transparent CSS color.
 */
export function sampleSketchBackdropRgb(
  s: NormalizedSketchItem,
  shapes: readonly NormalizedSketchItem[],
  shapeIndex: number
): RgbTuple | null {
  const upper = Math.min(shapeIndex, shapes.length);
  if (upper <= 0) {
    return [SKETCH_PAPER_RGB[0], SKETCH_PAPER_RGB[1], SKETCH_PAPER_RGB[2]];
  }

  const samplePts = getSketchLabelSamplePoints(s);
  if (samplePts.length === 1) {
    return sampleSketchBackdropRgbAtPoint(samplePts[0][0], samplePts[0][1], shapes, upper);
  }

  const samples: Array<{ rgb: RgbTuple; lum: number }> = [];
  for (const [px, py] of samplePts) {
    const rgb = sampleSketchBackdropRgbAtPoint(px, py, shapes, upper);
    if (!rgb) return null;
    samples.push({ rgb, lum: rgbToLuminance(rgb) });
  }
  samples.sort((a, b) => a.lum - b.lum);
  return samples[Math.floor(samples.length / 2)].rgb;
}

export interface SketchLabelSurfaceOptions {
  fill: string;
  fillOpacity?: number;
  preserveStyle?: boolean;
  backdropShapes?: readonly NormalizedSketchItem[];
  shapeIndex?: number;
}

/**
 * Computes the true rendered background RGB behind `s`'s text glyphs,
 * combining `s`'s own fill (if any) with the composited underlying z-order shapes.
 */
export function computeSketchLabelSurfaceRgb(
  s: NormalizedSketchItem,
  opts: SketchLabelSurfaceOptions
): RgbTuple | null {
  // Linear/arrow labels always render with a #fcfbf9 paint-order stroke halo directly behind text.
  if (s.kind === 'line' || s.kind === 'arrow') {
    return [SKETCH_PAPER_RGB[0], SKETCH_PAPER_RGB[1], SKETCH_PAPER_RGB[2]];
  }

  const isTransparentFill = opts.fill === 'none' || opts.fillOpacity === 0;
  if (isTransparentFill) {
    if (opts.backdropShapes && opts.shapeIndex !== undefined) {
      return sampleSketchBackdropRgb(s, opts.backdropShapes, opts.shapeIndex);
    }
    // Without scene backdrop context, do not assume transparent/standalone text sits on white paper.
    return null;
  }

  const fillRgba = parseSketchColorRgba(opts.fill);
  if (!fillRgba) return null;

  const isHatch =
    (opts.preserveStyle ?? true) &&
    (s.fillStyle === 'hachure' || s.fillStyle === 'cross-hatch');
  const shapeFillOpacity = isHatch ? Math.min(opts.fillOpacity ?? 1, 0.45) : opts.fillOpacity ?? 1;
  const ownAlpha = fillRgba[3] * shapeFillOpacity;

  if (ownAlpha <= 0.001) {
    if (opts.backdropShapes && opts.shapeIndex !== undefined) {
      return sampleSketchBackdropRgb(s, opts.backdropShapes, opts.shapeIndex);
    }
    return null;
  }

  if (ownAlpha >= 0.999) {
    return [fillRgba[0], fillRgba[1], fillRgba[2]];
  }

  const backdropRgb =
    opts.backdropShapes && opts.shapeIndex !== undefined
      ? sampleSketchBackdropRgb(s, opts.backdropShapes, opts.shapeIndex)
      : SKETCH_PAPER_RGB;
  if (!backdropRgb) return null;

  return [
    fillRgba[0] * ownAlpha + backdropRgb[0] * (1 - ownAlpha),
    fillRgba[1] * ownAlpha + backdropRgb[1] * (1 - ownAlpha),
    fillRgba[2] * ownAlpha + backdropRgb[2] * (1 - ownAlpha),
  ];
}

/**
 * Computes the true rendered background luminance behind `s`'s text glyphs,
 * combining `s`'s own fill (if any) with the composited underlying z-order shapes.
 */
export function computeSketchLabelSurfaceLuminance(
  s: NormalizedSketchItem,
  opts: SketchLabelSurfaceOptions
): number | null {
  const rgb = computeSketchLabelSurfaceRgb(s, opts);
  return rgb ? rgbToLuminance(rgb) : null;
}

/**
 * Guards label contrast against the actual composited surface luminance:
 * - Unrecognized CSS color candidates (e.g. var(), oklch()) are preserved untouched.
 * - Translucent/transparent candidates are alpha-composited over the surface before checking contrast.
 * - On dark surfaces (bgLum < 0.25): guards toward #ffffff when contrast < 4.5 AND #ffffff genuinely
 *   improves contrast (preventing downgrades on mid-dark surfaces like #808080 where #1e1e1e beats #ffffff).
 * - On light surfaces (bgLum >= 0.25): enforces >= 3.0 on container-bound labels (catching
 *   inherited low-contrast border strokes) and >= 2.0 on standalone text (preserving intentional
 *   muted gray captions like #9ca3af/#999999 while rescuing invisible white-on-paper text).
 */
export function guardSketchLabelColorContrast(
  s: NormalizedSketchItem,
  candidate: string,
  bgLum: number | null,
  bgRgb?: readonly [number, number, number] | null
): string {
  const lowerCand = (candidate || '').trim().toLowerCase();
  const isNoPaint = lowerCand === 'none' || lowerCand === 'transparent';
  if (bgLum === null) return isNoPaint ? '#242320' : candidate;
  const candRgba = lowerCand === 'none' ? ([0, 0, 0, 0] as RgbaTuple) : parseSketchColorRgba(candidate);
  if (!candRgba) return candidate;

  let candLum: number;
  if (candRgba[3] <= 0.001) {
    candLum = bgLum;
  } else if (candRgba[3] >= 0.999) {
    candLum = rgbToLuminance([candRgba[0], candRgba[1], candRgba[2]]);
  } else {
    const a = candRgba[3];
    const base: readonly [number, number, number] =
      bgRgb ??
      (() => {
        const c = luminanceToApproxSrgbGray(bgLum);
        return [c, c, c] as const;
      })();
    candLum = rgbToLuminance([
      candRgba[0] * a + base[0] * (1 - a),
      candRgba[1] * a + base[1] * (1 - a),
      candRgba[2] * a + base[2] * (1 - a),
    ]);
  }

  const candContrast = sketchContrastRatio(candLum, bgLum);
  if (bgLum < 0.25) {
    const whiteContrast = sketchContrastRatio(1, bgLum);
    if (candContrast < 4.5 && whiteContrast > candContrast + 0.05) {
      return '#ffffff';
    }
    return candidate;
  }

  const minLightContrast = s.kind === 'text' ? 2.0 : 3.0;
  const darkContrast = sketchContrastRatio(DARK_INK_LUM, bgLum);
  if (candContrast < minLightContrast && darkContrast > candContrast + 0.05) {
    return '#242320';
  }
  return candidate;
}

export interface ResolveSketchLabelColorOptions extends SketchLabelSurfaceOptions {
  stroke: string;
  forceLabelColor?: string;
}

export function resolveSketchLabelColor(
  s: NormalizedSketchItem,
  opts: ResolveSketchLabelColorOptions
): string {
  if (opts.forceLabelColor) return opts.forceLabelColor;
  const candidate = s.labelColor || opts.stroke;
  const bgRgb = computeSketchLabelSurfaceRgb(s, opts);
  const bgLum = bgRgb ? rgbToLuminance(bgRgb) : null;
  return guardSketchLabelColorContrast(s, candidate, bgLum, bgRgb);
}
