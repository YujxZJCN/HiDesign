import type { DesignSystemCatalogItem } from './index';
import { translateUiText, type UiLocale } from './i18nRuntime';

export type DesignSystemStyleMood = 'minimal' | 'editorial' | 'bold' | 'dark' | 'soft';

export interface CustomDesignTokenSet {
  name: string;
  slug: string;
  bg: string;
  surface: string;
  fg: string;
  muted: string;
  border: string;
  accent: string;
  accentOn: string;
  fontDisplay: string;
  fontBody: string;
  fontMono?: string;
  radius: number;
  isDark: boolean;
}

export interface StructuredDesignSystemTokens {
  name: string;
  category: string;
  description: string;
  styleMood: DesignSystemStyleMood;
  accentColor: string;
  bgColor: string;
  surfaceColor: string;
  inkColor: string;
  mutedColor: string;
  borderColor: string;
  radiusPx: number;
  fontDisplay: string;
  fontBody: string;
}

export interface FontStackPreset {
  id: string;
  label: string;
  stack: string;
}

export const DESIGN_SYSTEM_MOOD_OPTIONS: ReadonlyArray<{
  value: DesignSystemStyleMood;
  label: string;
}> = [
  { value: 'minimal', label: '极简中性 (Minimal)' },
  { value: 'editorial', label: '编辑衬线 (Editorial)' },
  { value: 'soft', label: '柔和圆润 (Soft)' },
  { value: 'bold', label: '高对比硬朗 (Bold)' },
  { value: 'dark', label: '深色界面 (Dark)' },
];

export const COMMON_ACCENT_SWATCHES: readonly string[] = [
  '#181715',
  '#b84a27',
  '#1d4ed8',
  '#0f766e',
  '#d97706',
  '#15803d',
  '#315b47',
  '#6d28d9',
];

export const DESIGN_SYSTEM_DISPLAY_FONT_PRESETS: readonly FontStackPreset[] = [
  {
    id: 'cjk-sans',
    label: '现代中文无衬线（苹方 / 思源黑体）',
    stack:
      'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif',
  },
  {
    id: 'cjk-serif',
    label: '人文编辑衬线（宋体 / 思源宋体 / Georgia）',
    stack:
      '"Source Serif 4", Georgia, "Noto Serif SC", "Songti SC", "STSong", SimSun, serif',
  },
  {
    id: 'geometric-bold',
    label: '几何硬朗标题（Space Grotesk / 苹方）',
    stack: '"Space Grotesk", "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
  },
  {
    id: 'artistic-sign',
    label: '艺术手写招牌（站酷小薇 / 马善政 / Fraunces）',
    stack:
      'Fraunces, "ZCOOL XiaoWei", "Kaiti SC", STKaiti, KaiTi, Georgia, serif',
  },
  {
    id: 'rounded-friendly',
    label: '圆润亲和标题（Nunito / 站酷快乐体）',
    stack:
      'Nunito, "ZCOOL KuaiLe", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
  },
  {
    id: 'system-ui',
    label: '系统界面字体（SF Pro / Segoe UI）',
    stack: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  {
    id: 'mono-tech',
    label: '技术等宽（SF Mono / Menlo）',
    stack: '"JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, "PingFang SC", monospace',
  },
];

export const DESIGN_SYSTEM_BODY_FONT_PRESETS: readonly FontStackPreset[] = [
  {
    id: 'cjk-sans',
    label: '现代中文无衬线（苹方 / 思源黑体）',
    stack:
      'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif',
  },
  {
    id: 'cjk-serif',
    label: '舒缓阅读衬线（思源宋体 / Georgia）',
    stack: '"Source Serif 4", Georgia, "Noto Serif SC", "Songti SC", "STSong", SimSun, serif',
  },
  {
    id: 'system-ui',
    label: '系统界面字体（SF Pro / Segoe UI）',
    stack: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  {
    id: 'mono-tech',
    label: '技术等宽（SF Mono / Menlo）',
    stack: '"JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, "PingFang SC", monospace',
  },
];

export const FALLBACK_DESIGN_MD_HEADER_RE =
  /^# .+ — (?:自定义视觉设计规范|Custom Visual Design System)\r?\n/;
export const ENGLISH_FALLBACK_DESIGN_MD_HEADER_RE =
  /^# .+ — Custom Visual Design System\r?\n/;

const STRICT_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const INLINE_HEX_EXTRACT_RE = /(?<![0-9a-zA-Z_-])(#(?:[0-9a-f]{6}|[0-9a-f]{3}))(?![0-9a-fA-F])/i;
const INLINE_FUNC_EXTRACT_RE =
  /\b((?:rgb|rgba|hsl|hsla|oklch|oklab)\(\s*[^;{}<>\\()]{3,96}\s*\))/i;
const FORBIDDEN_COLOR_SYNTAX_RE = /[;{}<>\\]|\/\*|\*\/|\burl\b|\bexpression\b/i;

function escapeHtmlText(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeCssForStyleTag(css: string): string {
  return String(css || '').replace(/<\/style/gi, '<\\/style');
}

function unwrapMarkdownCodeTicks(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length > 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length > 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseCssAngleDeg(token: string): number | null {
  const m = token.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = (m[2] || 'deg').toLowerCase();
  if (unit === 'rad') return (n * 180) / Math.PI;
  if (unit === 'grad') return n * 0.9;
  if (unit === 'turn') return n * 360;
  return n;
}

function parseCssNumberOrPercent(
  token: string,
  percentScale: number
): { value: number; isPercent: boolean } | null {
  const m = token.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const isPercent = m[2] === '%';
  return { value: isPercent ? (n / 100) * percentScale : n, isPercent };
}

function parseCssAlpha(token: string): number | null {
  const parsed = parseCssNumberOrPercent(token, 1);
  if (!parsed) return null;
  return Math.max(0, Math.min(1, parsed.value));
}

function splitFuncColorArgs(rawInner: string): { channels: string[]; alpha: string | null } | null {
  const trimmed = rawInner.trim();
  if (!trimmed) return null;
  const hasComma = trimmed.includes(',');
  const hasSlash = trimmed.includes('/');
  if (hasComma && hasSlash) return null;
  if (hasComma) {
    const parts = trimmed.split(',').map((p) => p.trim());
    if (parts.some((p) => !p)) return null;
    if (parts.length === 3) return { channels: parts, alpha: null };
    if (parts.length === 4) return { channels: parts.slice(0, 3), alpha: parts[3] };
    return null;
  }
  const slashParts = trimmed.split('/');
  if (slashParts.length > 2) return null;
  const channels = slashParts[0].trim().split(/\s+/).filter(Boolean);
  if (channels.length !== 3) return null;
  if (slashParts.length === 2) {
    const alpha = slashParts[1].trim();
    if (!alpha) return null;
    return { channels, alpha };
  }
  return { channels, alpha: null };
}

function hslToRgb(hDeg: number, sFrac: number, lFrac: number): [number, number, number] {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = Math.max(0, Math.min(1, sFrac));
  const l = Math.max(0, Math.min(1, lFrac));
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [
    Math.round(hue2rgb(h + 1 / 3) * 255),
    Math.round(hue2rgb(h) * 255),
    Math.round(hue2rgb(h - 1 / 3) * 255),
  ];
}

function oklabToSrgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  const toSrgbByte = (lin: number) => {
    const clamped = Math.max(0, Math.min(1, lin));
    const gamma =
      clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, gamma)) * 255);
  };
  return [toSrgbByte(rLin), toSrgbByte(gLin), toSrgbByte(bLin)];
}

function parseColorToRgb(color: string): [number, number, number] | null {
  const raw = color.trim();
  if (!raw || FORBIDDEN_COLOR_SYNTAX_RE.test(raw)) return null;

  if (raw.startsWith('#')) {
    if (!STRICT_HEX_COLOR_RE.test(raw)) return null;
    const hex = raw.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      if ([r, g, b].some(Number.isNaN)) return null;
      return [r, g, b];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if ([r, g, b].some(Number.isNaN)) return null;
      return [r, g, b];
    }
    return null;
  }

  const fnMatch = raw.match(/^(rgb|rgba|hsl|hsla|oklch|oklab)\(([^()]+)\)$/i);
  if (!fnMatch) return null;
  const fn = fnMatch[1].toLowerCase();
  const split = splitFuncColorArgs(fnMatch[2]);
  if (!split) return null;
  if (split.alpha !== null && parseCssAlpha(split.alpha) === null) return null;

  if (fn === 'rgb' || fn === 'rgba') {
    const r = parseCssNumberOrPercent(split.channels[0], 255);
    const g = parseCssNumberOrPercent(split.channels[1], 255);
    const b = parseCssNumberOrPercent(split.channels[2], 255);
    if (!r || !g || !b) return null;
    return [
      Math.round(Math.max(0, Math.min(255, r.value))),
      Math.round(Math.max(0, Math.min(255, g.value))),
      Math.round(Math.max(0, Math.min(255, b.value))),
    ];
  }

  if (fn === 'hsl' || fn === 'hsla') {
    const h = parseCssAngleDeg(split.channels[0]);
    const s = parseCssNumberOrPercent(split.channels[1], 1);
    const l = parseCssNumberOrPercent(split.channels[2], 1);
    if (h === null || !s || !l || !s.isPercent || !l.isPercent) return null;
    return hslToRgb(h, s.value, l.value);
  }

  if (fn === 'oklch') {
    if (fnMatch[2].includes(',')) return null;
    const L = parseCssNumberOrPercent(split.channels[0], 1);
    const C = parseCssNumberOrPercent(split.channels[1], 0.4);
    const H = parseCssAngleDeg(split.channels[2]);
    if (!L || !C || H === null || C.value < 0) return null;
    const rad = (H * Math.PI) / 180;
    return oklabToSrgb(Math.max(0, Math.min(1, L.value)), C.value * Math.cos(rad), C.value * Math.sin(rad));
  }

  if (fn === 'oklab') {
    if (fnMatch[2].includes(',')) return null;
    const L = parseCssNumberOrPercent(split.channels[0], 1);
    const a = parseCssNumberOrPercent(split.channels[1], 0.4);
    const b = parseCssNumberOrPercent(split.channels[2], 0.4);
    if (!L || !a || !b) return null;
    return oklabToSrgb(Math.max(0, Math.min(1, L.value)), a.value, b.value);
  }

  return null;
}

/**
 * Returns true when a user-entered string is strictly a valid CSS color
 * (#RGB/#RGBA/#RRGGBB/#RRGGBBAA or rgb/rgba/hsl/hsla/oklch/oklab without control characters).
 */
export function isValidCssColorInput(value: string | undefined | null): boolean {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return false;
  return parseColorToRgb(raw) !== null;
}

/**
 * Strictly validates CSS color inputs (hex / rgb / rgba / hsl / hsla / oklch / oklab) to block CSS/HTML injection
 * while gracefully extracting a clean color if an LLM wraps prose or markdown ticks around it
 * (e.g. "墨绿 #315B47", "暖白#F7F6F2", "#315B47（墨绿）", "`#315B47`").
 */
export function sanitizeCssColor(value: string | undefined, fallback: string): string {
  const safeFallback = isValidCssColorInput(fallback) ? fallback.trim() : '#181715';
  const raw = typeof value === 'string' ? unwrapMarkdownCodeTicks(value) : '';
  if (!raw) return safeFallback;
  if (isValidCssColorInput(raw)) return raw;
  // Never extract from payloads containing CSS/HTML control syntax
  if (FORBIDDEN_COLOR_SYNTAX_RE.test(raw)) return safeFallback;
  const extractedHex = raw.match(INLINE_HEX_EXTRACT_RE)?.[1];
  if (extractedHex && isValidCssColorInput(extractedHex)) return extractedHex;
  const extractedFunc = raw.match(INLINE_FUNC_EXTRACT_RE)?.[1];
  if (extractedFunc && isValidCssColorInput(extractedFunc)) return extractedFunc;
  return safeFallback;
}

/**
 * Converts #RGB / #RGBA / #RRGGBB / #RRGGBBAA / rgb() / rgba() to a 6-digit #rrggbb string
 * suitable for `<input type="color">`.
 */
export function normalizeToHex6(color: string | undefined | null, fallback: string): string {
  const safeFallback = /^#[0-9a-f]{6}$/i.test(fallback) ? fallback : '#181715';
  if (!color) return safeFallback;
  const rgb = parseColorToRgb(color);
  if (!rgb) return safeFallback;
  const toHex = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
}

function hexRelativeLuminance(color: string): number | null {
  const rgb = parseColorToRgb(color);
  if (!rgb) return null;
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
}

export function isDarkHexColor(color: string): boolean {
  const lum = hexRelativeLuminance(color);
  return lum !== null && lum < 0.2;
}

export function computeContrastOnColor(color: string): '#111111' | '#ffffff' {
  const lum = hexRelativeLuminance(color);
  if (lum === null) return '#ffffff';
  return lum > 0.22 ? '#111111' : '#ffffff';
}

export function computeContrastRatio(colorA: string, colorB: string): number | null {
  const lumA = hexRelativeLuminance(colorA);
  const lumB = hexRelativeLuminance(colorB);
  if (lumA === null || lumB === null) return null;
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

export function sanitizeCssFontStack(value: string | undefined, fallback: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const unwrapped =
    trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length > 2
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  // Collapse embedded newlines/tabs (e.g. multi-line built-in font stacks) and allow benign trailing CSS semicolon
  const raw = unwrapped.replace(/\s+/g, ' ').replace(/;\s*$/, '').trim();
  if (!raw || raw.length > 220) return fallback;
  if (/[;{}<>()\\@]|\/\*|\*\/|\burl\b|\bexpression\b/i.test(raw)) {
    return fallback;
  }
  return raw;
}

export function getDefaultFontsForMood(
  mood: DesignSystemStyleMood | undefined
): { fontDisplay: string; fontBody: string } {
  const fontDisplay =
    mood === 'editorial'
      ? '"Source Serif 4", Newsreader, Georgia, "Noto Serif SC", "Songti SC", "STSong", SimSun, serif'
      : mood === 'bold'
        ? '"Space Grotesk", "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
        : mood === 'soft'
          ? 'Nunito, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
          : 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif';
  const fontBody =
    mood === 'editorial'
      ? '"Source Serif 4", Georgia, "Noto Serif SC", "Songti SC", "STSong", SimSun, serif'
      : mood === 'soft'
        ? 'Nunito, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
        : 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif';
  return { fontDisplay, fontBody };
}

export function normalizeRadiusPx(
  radiusPx: number | undefined,
  mood: DesignSystemStyleMood | undefined
): number {
  if (typeof radiusPx === 'number' && Number.isFinite(radiusPx)) {
    return Math.max(0, Math.min(32, Math.round(radiusPx)));
  }
  return mood === 'bold' ? 4 : mood === 'soft' ? 16 : 10;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function skipCssString(css: string, start: number): number {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    if (css[i] === '\\') {
      i += 2;
      continue;
    }
    if (css[i] === quote) return i + 1;
    i += 1;
  }
  return css.length;
}

function findRootBlockRange(css: string): { openBrace: number; closeBrace: number } | null {
  const len = css.length;
  let outerDepth = 0;
  let i = 0;
  while (i < len) {
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (css[i] === '"' || css[i] === "'") {
      i = skipCssString(css, i);
      continue;
    }
    if (outerDepth === 0 && css.slice(i, i + 5) === ':root') {
      const prev = i > 0 ? css[i - 1] : '';
      if (!/[a-zA-Z0-9_-]/.test(prev)) {
        let j = i + 5;
        while (j < len) {
          if (css[j] === '/' && css[j + 1] === '*') {
            const end = css.indexOf('*/', j + 2);
            j = end === -1 ? len : end + 2;
            continue;
          }
          if (!/\s/.test(css[j])) break;
          j += 1;
        }
        if (css[j] === '{') {
          let depth = 1;
          let k = j + 1;
          while (k < len && depth > 0) {
            if (css[k] === '/' && css[k + 1] === '*') {
              const end = css.indexOf('*/', k + 2);
              k = end === -1 ? len : end + 2;
              continue;
            }
            if (css[k] === '"' || css[k] === "'") {
              k = skipCssString(css, k);
              continue;
            }
            if (css[k] === '{') depth += 1;
            else if (css[k] === '}') depth -= 1;
            if (depth === 0) return { openBrace: j, closeBrace: k };
            k += 1;
          }
        }
      }
    }
    if (css[i] === '{') outerDepth += 1;
    else if (css[i] === '}' && outerDepth > 0) outerDepth -= 1;
    i += 1;
  }
  return null;
}

interface CssCustomPropDecl {
  name: string;
  valueStart: number;
  valueEnd: number;
  declEnd: number;
  hasSemicolon: boolean;
  rawValue: string;
}

/**
 * Scans CSS custom property declarations (`--prop: value;`) inside a `:root` body,
 * safely skipping comments & quoted strings and handling multi-line values, inline
 * comments, duplicate properties, and missing trailing semicolons before `}`.
 */
function scanCssCustomPropDeclarations(body: string): CssCustomPropDecl[] {
  const decls: CssCustomPropDecl[] = [];
  const len = body.length;
  let i = 0;

  const skipWsAndComments = (pos: number): number => {
    let p = pos;
    while (p < len) {
      if (body[p] === '/' && body[p + 1] === '*') {
        const end = body.indexOf('*/', p + 2);
        p = end === -1 ? len : end + 2;
        continue;
      }
      if (/\s/.test(body[p])) {
        p += 1;
        continue;
      }
      break;
    }
    return p;
  };

  while (i < len) {
    i = skipWsAndComments(i);
    if (i >= len) break;
    if (body[i] === ';') {
      i += 1;
      continue;
    }

    // Parse property name up to ':' or ';' or '}'
    const nameStart = i;
    let colonPos = -1;
    let p = i;
    while (p < len) {
      if (body[p] === '/' && body[p + 1] === '*') {
        const end = body.indexOf('*/', p + 2);
        p = end === -1 ? len : end + 2;
        continue;
      }
      if (body[p] === '"' || body[p] === "'") {
        p = skipCssString(body, p);
        continue;
      }
      if (body[p] === ':') {
        colonPos = p;
        break;
      }
      if (body[p] === ';' || body[p] === '{' || body[p] === '}') {
        break;
      }
      p += 1;
    }

    if (colonPos === -1) {
      i = p < len ? p + 1 : len;
      continue;
    }

    const propName = stripCssComments(body.slice(nameStart, colonPos)).trim().toLowerCase();
    // Advance value to ';' or end of body, respecting strings, comments, and parentheses
    let valCursor = colonPos + 1;
    while (valCursor < len && (body[valCursor] === ' ' || body[valCursor] === '\t')) {
      valCursor += 1;
    }
    const valueStart = valCursor;
    let parenDepth = 0;
    let q = colonPos + 1;
    let hasSemicolon = false;
    while (q < len) {
      if (body[q] === '/' && body[q + 1] === '*') {
        const end = body.indexOf('*/', q + 2);
        q = end === -1 ? len : end + 2;
        continue;
      }
      if (body[q] === '"' || body[q] === "'") {
        q = skipCssString(body, q);
        continue;
      }
      if (body[q] === '(') parenDepth += 1;
      else if (body[q] === ')' && parenDepth > 0) parenDepth -= 1;
      else if (body[q] === ';' && parenDepth === 0) {
        hasSemicolon = true;
        break;
      } else if ((body[q] === '{' || body[q] === '}') && parenDepth === 0) {
        break;
      }
      q += 1;
    }

    let valueEnd = q;
    while (valueEnd > valueStart && /\s/.test(body[valueEnd - 1])) {
      valueEnd -= 1;
    }
    const declEnd = hasSemicolon ? q + 1 : valueEnd;
    if (/^--[a-z0-9-]+$/i.test(propName)) {
      const cleanedVal = stripCssComments(body.slice(valueStart, valueEnd)).trim();
      if (cleanedVal) {
        decls.push({
          name: propName,
          valueStart,
          valueEnd,
          declEnd,
          hasSemicolon,
          rawValue: cleanedVal,
        });
      }
    }
    i = hasSemicolon ? q + 1 : q < len ? q + 1 : len;
  }

  return decls;
}

export function parseTokensCssVars(tokensCss: string): Record<string, string> {
  const out: Record<string, string> = {};
  const rootRange = findRootBlockRange(tokensCss);
  const scope = rootRange
    ? tokensCss.slice(rootRange.openBrace + 1, rootRange.closeBrace)
    : tokensCss;
  for (const decl of scanCssCustomPropDeclarations(scope)) {
    out[decl.name] = decl.rawValue;
  }
  return out;
}

export function updateTokensCssCommentHeader(
  existingCss: string,
  name: string,
  slug: string
): string {
  const safeCommentName = name
    .replace(/[\r\n<>]/g, '')
    .replace(/\/\*|\*\//g, '')
    .slice(0, 60);
  return existingCss.replace(
    /\/\*\s*Custom Brand Design System:[^*]*\*\//,
    `/* Custom Brand Design System: ${safeCommentName} (${slug}) */`
  );
}

export function buildCustomDesignTokensCss(t: CustomDesignTokenSet): string {
  const safeCommentName = t.name
    .replace(/[\r\n<>]/g, '')
    .replace(/\/\*|\*\//g, '')
    .slice(0, 60);
  const surfaceSubtle = t.isDark
    ? `color-mix(in srgb, ${t.surface}, white 6%)`
    : `color-mix(in srgb, ${t.bg}, ${t.fg} 4%)`;
  const elevRaised = t.isDark
    ? '0 1px 2px rgba(0, 0, 0, 0.28), 0 8px 24px rgba(0, 0, 0, 0.35)'
    : '0 1px 2px rgba(0, 0, 0, 0.05), 0 8px 24px rgba(0, 0, 0, 0.06)';
  return `/* Custom Brand Design System: ${safeCommentName} (${t.slug}) */
:root {
  --bg: ${t.bg};
  --surface: ${t.surface};
  --surface-warm: ${t.surface};
  --surface-subtle: ${surfaceSubtle};
  --fg: ${t.fg};
  --fg-2: ${t.muted};
  --ink: ${t.fg};
  --muted: ${t.muted};
  --meta: ${t.muted};
  --border: ${t.border};
  --border-soft: ${t.border};
  --accent: ${t.accent};
  --accent-on: ${t.accentOn};
  --accent-hover: color-mix(in srgb, ${t.accent}, ${t.isDark ? 'white 12%' : 'black 10%'});
  --font-display: ${t.fontDisplay};
  --font-body: ${t.fontBody};
  --font-mono: ${t.fontMono || 'ui-monospace, "SFMono-Regular", Menlo, monospace'};
  --radius: ${t.radius}px;
  --radius-sm: ${Math.max(2, t.radius - 2)}px;
  --radius-md: ${t.radius}px;
  --radius-lg: ${t.radius + 4}px;
  --radius-pill: 9999px;
  --elev-ring: 0 0 0 1px ${t.border};
  --elev-raised: ${elevRaised};
}
`;
}

function buildManagedTokenEntries(t: CustomDesignTokenSet): Array<[string, string]> {
  const surfaceSubtle = t.isDark
    ? `color-mix(in srgb, ${t.surface}, white 6%)`
    : `color-mix(in srgb, ${t.bg}, ${t.fg} 4%)`;
  const elevRaised = t.isDark
    ? '0 1px 2px rgba(0, 0, 0, 0.28), 0 8px 24px rgba(0, 0, 0, 0.35)'
    : '0 1px 2px rgba(0, 0, 0, 0.05), 0 8px 24px rgba(0, 0, 0, 0.06)';
  return [
    ['--bg', t.bg],
    ['--surface', t.surface],
    ['--surface-warm', t.surface],
    ['--surface-subtle', surfaceSubtle],
    ['--fg', t.fg],
    ['--fg-2', t.muted],
    ['--ink', t.fg],
    ['--muted', t.muted],
    ['--meta', t.muted],
    ['--border', t.border],
    ['--border-soft', t.border],
    ['--accent', t.accent],
    ['--accent-on', t.accentOn],
    ['--accent-hover', `color-mix(in srgb, ${t.accent}, ${t.isDark ? 'white 12%' : 'black 10%'})`],
    ['--font-display', t.fontDisplay],
    ['--font-body', t.fontBody],
    ...(t.fontMono ? ([['--font-mono', t.fontMono]] as Array<[string, string]>) : []),
    ['--radius', `${t.radius}px`],
    ['--radius-sm', `${Math.max(2, t.radius - 2)}px`],
    ['--radius-md', `${t.radius}px`],
    ['--radius-lg', `${t.radius + 4}px`],
    ['--elev-ring', `0 0 0 1px ${t.border}`],
    ['--elev-raised', elevRaised],
  ];
}

function ensureTrailingSemicolonBeforeAppend(rootBody: string): string {
  const decls = scanCssCustomPropDeclarations(rootBody);
  if (decls.length === 0) return rootBody;
  const last = decls[decls.length - 1];
  if (last.hasSemicolon) return rootBody;
  return `${rootBody.slice(0, last.valueEnd)};${rootBody.slice(last.valueEnd)}`;
}

/**
 * Patches managed CSS custom properties inside an existing top-level `:root { ... }` block while
 * preserving any user-authored extra custom properties (e.g. `--cover-radius`) and extra
 * CSS selectors outside `:root`. Updates duplicate occurrences, normalizes missing trailing
 * semicolons, and falls back to full generation if no top-level `:root` block exists.
 */
export function patchTokensCssPreservingExtras(
  existingCss: string,
  t: CustomDesignTokenSet
): string {
  const range = findRootBlockRange(existingCss);
  if (!range) {
    return buildCustomDesignTokensCss(t);
  }
  const beforeRoot = updateTokensCssCommentHeader(
    existingCss.slice(0, range.openBrace + 1),
    t.name,
    t.slug
  );
  let rootBody = existingCss.slice(range.openBrace + 1, range.closeBrace);
  const afterRoot = existingCss.slice(range.closeBrace);

  const managedEntries = buildManagedTokenEntries(t);
  const managedMap = new Map<string, string>(managedEntries);
  const matchedProps = new Set<string>();

  // Replace every declaration of a managed property inside :root from right to left so offsets stay exact
  const decls = scanCssCustomPropDeclarations(rootBody);
  for (let idx = decls.length - 1; idx >= 0; idx -= 1) {
    const d = decls[idx];
    const nextVal = managedMap.get(d.name);
    if (nextVal === undefined) continue;
    matchedProps.add(d.name);
    const replacement = d.hasSemicolon ? nextVal : `${nextVal};`;
    rootBody = `${rootBody.slice(0, d.valueStart)}${replacement}${rootBody.slice(d.valueEnd)}`;
  }

  const missingLines: string[] = [];
  for (const [prop, val] of managedEntries) {
    if (!matchedProps.has(prop)) {
      missingLines.push(`  ${prop}: ${val};`);
    }
  }

  if (missingLines.length > 0) {
    rootBody = ensureTrailingSemicolonBeforeAppend(rootBody);
    const needsLeadingNewline = rootBody.length > 0 && !rootBody.endsWith('\n');
    rootBody = `${rootBody}${needsLeadingNewline ? '\n' : ''}${missingLines.join('\n')}\n`;
  }

  return `${beforeRoot}${rootBody}${afterRoot}`;
}

function cleanSingleLineMeta(text: string): string {
  return String(text || '').replace(/[\r\n]+/g, ' ').trim();
}

export function buildFallbackDesignMd(opts: {
  name: string;
  category: string;
  mood: string;
  description: string;
  bg: string;
  surface: string;
  fg: string;
  muted: string;
  accent: string;
  accentOn: string;
  border: string;
  radius: number;
  fontDisplay: string;
  fontBody: string;
  locale?: UiLocale;
}): string {
  const isEn = opts.locale === 'en';
  const name = cleanSingleLineMeta(opts.name) || (isEn ? 'Custom Design System' : '自定义规范');
  const rawCategory = cleanSingleLineMeta(opts.category) || (isEn ? 'Custom Brand' : '自定义品牌');
  const category = isEn ? translateUiText(rawCategory, 'en') : rawCategory;
  const mood = cleanSingleLineMeta(opts.mood) || 'minimal';
  const description = cleanSingleLineMeta(opts.description);
  const fontDisplay = cleanSingleLineMeta(opts.fontDisplay);
  const fontBody = cleanSingleLineMeta(opts.fontBody);
  if (isEn) {
    return `# ${name} — Custom Visual Design System

## 1. Style Positioning
- **Category**: ${category}
- **Mood**: ${mood}
- **Summary**: ${description}

## 2. Color System (70–90% Neutral Surfaces + Restrained Single Accent)
- **Canvas Background (\`--bg\`)**: \`${opts.bg}\`
- **Elevated Surface (\`--surface\`)**: \`${opts.surface}\`
- **Primary Foreground (\`--fg\`)**: \`${opts.fg}\`
- **Secondary Muted (\`--muted\`)**: \`${opts.muted}\`
- **Accent (\`--accent\`)**: \`${opts.accent}\` (Foreground on accent \`--accent-on\`: \`${opts.accentOn}\`, reserved for primary actions & active states)
- **Divider / Border (\`--border\`)**: \`${opts.border}\`

## 3. Radius & Elevation
- **Default Radius (\`--radius-md\`)**: \`${opts.radius}px\` (compact controls \`${Math.max(2, opts.radius - 2)}px\`, containers \`${opts.radius + 4}px\`)
- **Borders & Shadows**: Separate hierarchy primarily with hairline \`${opts.border}\` dividers and restrained elevation.

## 4. Typography
- **Display Font (\`--font-display\`)**: \`${fontDisplay}\` (\`line-height: 1.2–1.35\`)
- **Body Font (\`--font-body\`)**: \`${fontBody}\` (\`line-height: 1.55–1.7\`, \`tabular-nums\` for metrics & timestamps)
`;
  }
  return `# ${name} — 自定义视觉设计规范

## 1. 风格定位
- **分类**：${category}
- **气质**：${mood}
- **说明**：${description}

## 2. 色彩系统（70–90% 中性色 + 克制单一强调色）
- **画布底色 (\`--bg\`)**：\`${opts.bg}\`
- **表面卡片 (\`--surface\`)**：\`${opts.surface}\`
- **主文字 (\`--fg\`)**：\`${opts.fg}\`
- **次级文字 (\`--muted\`)**：\`${opts.muted}\`
- **强调色 (\`--accent\`)**：\`${opts.accent}\`（强调色文字 \`--accent-on\`：\`${opts.accentOn}\`，仅用于核心操作与选中态）
- **分割线 (\`--border\`)**：\`${opts.border}\`

## 3. 圆角与层级
- **标准圆角 (\`--radius-md\`)**：\`${opts.radius}px\`（小控件 \`${Math.max(2, opts.radius - 2)}px\`，大容器 \`${opts.radius + 4}px\`）
- **描边与阴影**：以细分割线 \`${opts.border}\` 划分信息层次，克制使用阴影。

## 4. 字体与排版
- **标题字体 (\`--font-display\`)**：\`${fontDisplay}\`（中文标题 \`line-height: 1.3–1.4\`、\`letter-spacing: 0\`）
- **正文字体 (\`--font-body\`)**：\`${fontBody}\`（正文 \`line-height: 1.65–1.75\`，数字与时间使用 \`tabular-nums\`）
`;
}

export function syncDesignMdAfterTokenPatch(
  existingMd: string,
  prev: {
    bg: string;
    surface: string;
    fg: string;
    muted: string;
    accent: string;
    border: string;
    radius: number;
  },
  next: {
    name: string;
    category: string;
    mood: string;
    description: string;
    bg: string;
    surface: string;
    fg: string;
    muted: string;
    accent: string;
    accentOn: string;
    border: string;
    radius: number;
    fontDisplay: string;
    fontBody: string;
  }
): string {
  if (!existingMd.trim() || FALLBACK_DESIGN_MD_HEADER_RE.test(existingMd)) {
    return buildFallbackDesignMd({
      ...next,
      locale: ENGLISH_FALLBACK_DESIGN_MD_HEADER_RE.test(existingMd) ? 'en' : 'zh',
    });
  }
  // For custom-authored DESIGN.md, conservatively update unambiguous changed hex tokens
  const prevHexEntries: Array<[string, string]> = [
    [prev.bg, next.bg],
    [prev.surface, next.surface],
    [prev.fg, next.fg],
    [prev.muted, next.muted],
    [prev.accent, next.accent],
    [prev.border, next.border],
  ];
  const prevHexCounts = new Map<string, number>();
  for (const [oldHex] of prevHexEntries) {
    if (STRICT_HEX_COLOR_RE.test(oldHex)) {
      const k = oldHex.toLowerCase();
      prevHexCounts.set(k, (prevHexCounts.get(k) || 0) + 1);
    }
  }
  let synced = existingMd;
  for (const [oldHex, newHex] of prevHexEntries) {
    if (!STRICT_HEX_COLOR_RE.test(oldHex) || !STRICT_HEX_COLOR_RE.test(newHex)) continue;
    const key = oldHex.toLowerCase();
    if (key === newHex.toLowerCase()) continue;
    if ((prevHexCounts.get(key) || 0) !== 1) continue;
    const escaped = oldHex.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    synced = synced.replace(new RegExp(`(?<![0-9a-fA-F])${escaped}(?![0-9a-fA-F])`, 'gi'), newHex);
  }
  if (prev.radius !== next.radius) {
    synced = synced.replace(
      new RegExp(`(--radius(?:-md)?[^\\n]{0,20})\\b${prev.radius}px\\b`, 'gi'),
      `$1${next.radius}px`
    );
  }
  return synced;
}

const VALID_MOODS = new Set<DesignSystemStyleMood>(['minimal', 'editorial', 'bold', 'dark', 'soft']);

function isSerifFontStack(fontStack: string | undefined): boolean {
  if (!fontStack) return false;
  // Strip `sans-serif` (and `ui-sans-serif`) BEFORE checking for `serif` so sans-serif stacks never false-match!
  const withoutSans = fontStack.replace(/\b(?:ui-)?sans-serif\b/gi, '');
  return /\bserif\b|songti|georgia|garamond|times new roman|palatino|merriweather|playfair/i.test(
    withoutSans
  );
}

export function haveStructuredVisualTokensChanged(
  a: StructuredDesignSystemTokens,
  b: StructuredDesignSystemTokens
): boolean {
  return (
    a.styleMood !== b.styleMood ||
    a.accentColor !== b.accentColor ||
    a.bgColor !== b.bgColor ||
    a.surfaceColor !== b.surfaceColor ||
    a.inkColor !== b.inkColor ||
    a.mutedColor !== b.mutedColor ||
    a.borderColor !== b.borderColor ||
    a.radiusPx !== b.radiusPx ||
    a.fontDisplay !== b.fontDisplay ||
    a.fontBody !== b.fontBody
  );
}

export function extractStructuredTokensFromBundle(
  manifest: Pick<DesignSystemCatalogItem, 'name' | 'category' | 'description' | 'swatch'>,
  tokensCss: string,
  designMd = ''
): StructuredDesignSystemTokens {
  const vars = parseTokensCssVars(tokensCss);
  const bgColor = sanitizeCssColor(vars['--bg'], manifest.swatch?.bg || '#ffffff');
  const isDark = isDarkHexColor(bgColor);
  const defaultSurface = isDark
    ? '#1c1c20'
    : bgColor.toLowerCase() === '#ffffff' || bgColor.toLowerCase() === '#fff'
      ? '#fafafa'
      : '#ffffff';
  const surfaceColor = sanitizeCssColor(vars['--surface'], defaultSurface);
  const inkColor = sanitizeCssColor(
    vars['--fg'] || vars['--ink'],
    manifest.swatch?.ink || (isDark ? '#f4f4f5' : '#171717')
  );
  const mutedColor = sanitizeCssColor(
    vars['--muted'] || vars['--fg-2'],
    isDark ? '#a1a1aa' : '#5c5c5c'
  );
  const borderColor = sanitizeCssColor(
    vars['--border'],
    isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
  );
  const accentColor = sanitizeCssColor(
    vars['--accent'],
    manifest.swatch?.accent || (isDark ? '#e4e4e7' : '#141413')
  );

  const radiusMatch = (vars['--radius-md'] || vars['--radius'] || '').match(/(\d+(?:\.\d+)?)/);
  const radiusPx = radiusMatch
    ? Math.max(0, Math.min(32, Math.round(Number(radiusMatch[1]))))
    : 10;

  const mdMoodMatch = designMd.match(/-\s*\*\*(?:气质|Mood)\*\*[：:]\s*([a-z]+)/i);
  const mdMood = mdMoodMatch?.[1]?.toLowerCase() as DesignSystemStyleMood | undefined;
  let styleMood: DesignSystemStyleMood;
  if (mdMood && VALID_MOODS.has(mdMood) && (mdMood === 'dark') === isDark) {
    styleMood = mdMood;
  } else if (isDark) {
    styleMood = 'dark';
  } else if (isSerifFontStack(vars['--font-display'])) {
    styleMood = 'editorial';
  } else if (radiusPx >= 14) {
    styleMood = 'soft';
  } else if (radiusPx <= 4) {
    styleMood = 'bold';
  } else {
    styleMood = 'minimal';
  }

  const defaultFonts = getDefaultFontsForMood(styleMood);
  const fontDisplay = sanitizeCssFontStack(vars['--font-display'], defaultFonts.fontDisplay);
  const fontBody = sanitizeCssFontStack(vars['--font-body'], defaultFonts.fontBody);

  return {
    name: manifest.name || '',
    category: manifest.category || '自定义品牌',
    description: manifest.description || '',
    styleMood,
    accentColor,
    bgColor,
    surfaceColor,
    inkColor,
    mutedColor,
    borderColor,
    radiusPx,
    fontDisplay,
    fontBody,
  };
}

/**
 * Applies a mood change to structured tokens while adapting light/dark polarity,
 * rescuing near-invisible monochrome accents across polarity flips, and setting
 * mood typography and sensible radius defaults cleanly.
 */
export function applyMoodChangeToStructuredTokens(
  prev: StructuredDesignSystemTokens,
  nextMood: DesignSystemStyleMood
): StructuredDesignSystemTokens {
  const wasDark = isDarkHexColor(prev.bgColor);
  const nextFonts = getDefaultFontsForMood(nextMood);

  let bgColor = prev.bgColor;
  let surfaceColor = prev.surfaceColor;
  let inkColor = prev.inkColor;
  let mutedColor = prev.mutedColor;
  let borderColor = prev.borderColor;
  let accentColor = prev.accentColor;
  let radiusPx = prev.radiusPx;

  if (nextMood === 'dark' && !wasDark) {
    bgColor = '#111113';
    surfaceColor = '#1c1c20';
    inkColor = '#f4f4f5';
    mutedColor = '#a1a1aa';
    borderColor = 'rgba(255, 255, 255, 0.12)';
    const contrast = computeContrastRatio(accentColor, bgColor);
    if (contrast !== null && contrast < 1.8) {
      accentColor = '#e4e4e7';
    }
  } else if (nextMood !== 'dark' && wasDark) {
    bgColor = nextMood === 'editorial' ? '#fbf8f3' : '#ffffff';
    surfaceColor = nextMood === 'editorial' ? '#ffffff' : '#fafafa';
    inkColor = '#181715';
    mutedColor = '#5c5c5c';
    borderColor = 'rgba(0, 0, 0, 0.09)';
    const contrast = computeContrastRatio(accentColor, bgColor);
    if (contrast !== null && contrast < 1.8) {
      accentColor = '#181715';
    }
  }

  if (nextMood === 'bold') {
    radiusPx = 4;
  } else if (nextMood === 'soft') {
    radiusPx = 16;
  } else if (nextMood === 'minimal' || nextMood === 'editorial') {
    radiusPx = 8;
  }

  return {
    ...prev,
    styleMood: nextMood,
    accentColor,
    bgColor,
    surfaceColor,
    inkColor,
    mutedColor,
    borderColor,
    radiusPx,
    fontDisplay: nextFonts.fontDisplay,
    fontBody: nextFonts.fontBody,
  };
}

/**
 * Applies structured visual token edits onto existing tokens.css (preserving extras)
 * and optionally syncs DESIGN.md when the user has not hand-edited DESIGN.md.
 * When only metadata (name/category/description) changes, leaves existing CSS tokens intact.
 */
export function applyStructuredTokensToDrafts(opts: {
  slug: string;
  prev: StructuredDesignSystemTokens;
  next: StructuredDesignSystemTokens;
  existingTokensCss: string;
  existingDesignMd: string;
  syncDesignMd: boolean;
}): { tokensCss: string; designMd: string } {
  const { slug, prev, next, existingTokensCss, existingDesignMd, syncDesignMd } = opts;
  const vars = parseTokensCssVars(existingTokensCss);
  const fallbackBg = isValidCssColorInput(prev.bgColor)
    ? prev.bgColor.trim()
    : sanitizeCssColor(vars['--bg'], '#ffffff');
  const bg = sanitizeCssColor(next.bgColor, fallbackBg);
  const isDark = isDarkHexColor(bg);
  const fallbackSurface = isValidCssColorInput(prev.surfaceColor)
    ? prev.surfaceColor.trim()
    : sanitizeCssColor(vars['--surface'], isDark ? '#1c1c20' : '#fafafa');
  const surface = sanitizeCssColor(next.surfaceColor, fallbackSurface);
  const fallbackFg = isValidCssColorInput(prev.inkColor)
    ? prev.inkColor.trim()
    : sanitizeCssColor(vars['--fg'] || vars['--ink'], isDark ? '#f4f4f5' : '#171717');
  const fg = sanitizeCssColor(next.inkColor, fallbackFg);
  const fallbackMuted = isValidCssColorInput(prev.mutedColor)
    ? prev.mutedColor.trim()
    : sanitizeCssColor(vars['--muted'] || vars['--fg-2'], isDark ? '#a1a1aa' : '#5c5c5c');
  const muted = sanitizeCssColor(next.mutedColor, fallbackMuted);
  const fallbackBorder = isValidCssColorInput(prev.borderColor)
    ? prev.borderColor.trim()
    : sanitizeCssColor(
        vars['--border'],
        isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
      );
  const border = sanitizeCssColor(next.borderColor, fallbackBorder);
  const fallbackAccent = isValidCssColorInput(prev.accentColor)
    ? prev.accentColor.trim()
    : sanitizeCssColor(vars['--accent'], isDark ? '#e4e4e7' : '#141413');
  const accent = sanitizeCssColor(next.accentColor, fallbackAccent);
  const accentChanged = accent.toLowerCase() !== fallbackAccent.toLowerCase();
  const accentOn = accentChanged
    ? computeContrastOnColor(accent)
    : sanitizeCssColor(vars['--accent-on'], computeContrastOnColor(accent));

  const defaultFonts = getDefaultFontsForMood(next.styleMood);
  const fontDisplay = sanitizeCssFontStack(next.fontDisplay, defaultFonts.fontDisplay);
  const fontBody = sanitizeCssFontStack(next.fontBody, defaultFonts.fontBody);
  const radius = normalizeRadiusPx(next.radiusPx, next.styleMood);
  const resolvedName = next.name.trim() || prev.name || slug;

  const visualChanged = haveStructuredVisualTokensChanged(prev, next);
  const tokensCss = visualChanged
    ? patchTokensCssPreservingExtras(existingTokensCss, {
        name: resolvedName,
        slug,
        bg,
        surface,
        fg,
        muted,
        border,
        accent,
        accentOn,
        fontDisplay,
        fontBody,
        radius,
        isDark,
      })
    : updateTokensCssCommentHeader(existingTokensCss, resolvedName, slug);

  const designMd = syncDesignMd
    ? syncDesignMdAfterTokenPatch(
        existingDesignMd,
        {
          bg: fallbackBg,
          surface: fallbackSurface,
          fg: fallbackFg,
          muted: fallbackMuted,
          accent: fallbackAccent,
          border: fallbackBorder,
          radius: prev.radiusPx,
        },
        {
          name: resolvedName,
          category: next.category.trim() || prev.category || '自定义品牌',
          mood: next.styleMood,
          description: next.description.trim(),
          bg,
          surface,
          fg,
          muted,
          accent,
          accentOn,
          border,
          radius,
          fontDisplay,
          fontBody,
        }
      )
    : existingDesignMd;

  return { tokensCss, designMd };
}

export function buildCustomSpecimenHtml(opts: {
  name: string;
  description: string;
  tokensCss: string;
  category?: string;
  locale?: UiLocale;
}): string {
  const isEn = opts.locale === 'en';
  const safeName = escapeHtmlText(opts.name);
  const safeDesc = escapeHtmlText(opts.description);
  const rawCat = (opts.category || '').trim() || (isEn ? 'Custom Visual System' : '自定义视觉规范');
  const safeCategory = escapeHtmlText(isEn ? translateUiText(rawCat, 'en') : rawCat);
  const safeCss = sanitizeCssForStyleTag(opts.tokensCss);
  const vars = parseTokensCssVars(opts.tokensCss);
  const bgLabel = escapeHtmlText(vars['--bg'] || '--bg');
  const surfaceLabel = escapeHtmlText(vars['--surface'] || '--surface');
  const fgLabel = escapeHtmlText(vars['--fg'] || vars['--ink'] || '--fg');
  const accentLabel = escapeHtmlText(vars['--accent'] || '--accent');
  const radiusLabel = escapeHtmlText(vars['--radius-md'] || vars['--radius'] || '10px');
  return `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} — Design System Specimen</title>
  <style id="hidesign-specimen-tokens">
${safeCss}
  </style>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg, #ffffff);
      color: var(--fg, var(--ink, #171717));
      font-family: var(--font-body, system-ui, sans-serif);
      line-height: var(--leading-body, 1.6);
      padding: 24px;
    }
    .wrap { max-width: 920px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
    .hero {
      padding: 24px 26px;
      border-radius: var(--radius-lg, 14px);
      background: var(--surface, #fafafa);
      border: 1px solid var(--border, rgba(0,0,0,0.08));
      box-shadow: var(--elev-raised, none);
    }
    .hero-top {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      margin-bottom: 10px;
    }
    .badge {
      display: inline-block; padding: 3px 10px; border-radius: var(--radius-pill, 999px);
      font-size: 11px; font-weight: 600;
      background: color-mix(in srgb, var(--accent, #202020) 14%, transparent);
      color: var(--accent, #202020);
    }
    .radius-chip {
      font-family: var(--font-mono, monospace); font-size: 11px; color: var(--muted, #666);
      border: 1px solid var(--border, rgba(0,0,0,0.08)); border-radius: var(--radius-sm, 6px);
      padding: 2px 8px; background: var(--bg, #fff);
    }
    h1 { font-family: var(--font-display, inherit); font-size: 28px; line-height: 1.35; letter-spacing: 0; margin-bottom: 8px; }
    .sub { font-size: 13.5px; color: var(--muted, #666); max-width: 620px; line-height: 1.65; }
    .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    .swatch {
      border-radius: var(--radius-md, 10px);
      border: 1px solid var(--border, rgba(0,0,0,0.08));
      overflow: hidden; background: var(--surface, #fff);
    }
    .swatch-top { height: 48px; border-bottom: 1px solid var(--border, rgba(0,0,0,0.06)); }
    .swatch-meta { padding: 8px 10px; font-size: 11.5px; display: flex; flex-direction: column; gap: 2px; }
    .swatch-meta code { font-family: var(--font-mono, monospace); font-size: 10.5px; color: var(--muted, #666); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .card {
      padding: 20px; border-radius: var(--radius-md, 10px);
      background: var(--surface, #fafafa);
      border: 1px solid var(--border, rgba(0,0,0,0.08));
      display: flex; flex-direction: column; gap: 14px;
    }
    .card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
    .meta-num { font-family: var(--font-mono, monospace); font-variant-numeric: tabular-nums; font-size: 12px; color: var(--muted, #666); }
    .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .btn {
      padding: 8px 15px; border-radius: var(--radius-sm, 8px); font-size: 13px;
      font-weight: 600; cursor: pointer; border: 1px solid transparent; transition: opacity 0.15s ease;
      font-family: var(--font-body, inherit);
    }
    .btn:focus-visible, .input:focus-visible { outline: 2px solid var(--accent, #202020); outline-offset: 2px; }
    .btn-primary { background: var(--accent, #202020); color: var(--accent-on, #fff); }
    .btn-dark { background: var(--fg, var(--ink, #171717)); color: var(--bg, #fff); }
    .btn-ghost { background: transparent; color: var(--fg, var(--ink, #171717)); border-color: var(--border, #e5e5e5); }
    .input {
      flex: 1; min-width: 180px; padding: 8px 12px;
      border-radius: var(--radius-sm, 8px);
      border: 1px solid var(--border, #e5e5e5);
      background: var(--bg, #fff); color: var(--fg, var(--ink, #171717)); font-size: 13px;
      font-family: var(--font-body, inherit);
    }
    .type-sample {
      padding-top: 12px; border-top: 1px solid var(--border, rgba(0,0,0,0.08));
      display: flex; flex-direction: column; gap: 4px;
    }
    .type-title { font-family: var(--font-display, inherit); font-size: 17px; font-weight: 600; line-height: 1.35; }
    .type-body { font-size: 13px; color: var(--muted, #666); line-height: 1.65; }
    @media (max-width: 600px) { .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  </style>
</head>
<body>
  <div class="wrap">
    <section class="hero">
      <div class="hero-top">
        <span class="badge" data-specimen-field="category">${safeCategory}</span>
        <span class="radius-chip" data-specimen-field="radius" data-radius-val="${radiusLabel}">${isEn ? `Radius ${radiusLabel}` : `圆角 ${radiusLabel}`}</span>
      </div>
      <h1 data-specimen-field="name">${safeName}</h1>
      <p class="sub" data-specimen-field="description">${safeDesc}</p>
    </section>

    <section class="grid">
      <div class="swatch"><div class="swatch-top" style="background:var(--bg)"></div><div class="swatch-meta"><strong data-specimen-i18n="swatch-bg">${isEn ? 'Canvas' : '画布底色'}</strong><code data-specimen-field="bg">${bgLabel}</code></div></div>
      <div class="swatch"><div class="swatch-top" style="background:var(--surface)"></div><div class="swatch-meta"><strong data-specimen-i18n="swatch-surface">${isEn ? 'Surface' : '表面层'}</strong><code data-specimen-field="surface">${surfaceLabel}</code></div></div>
      <div class="swatch"><div class="swatch-top" style="background:var(--fg, var(--ink, #171717))"></div><div class="swatch-meta"><strong data-specimen-i18n="swatch-fg">${isEn ? 'Foreground' : '主文字'}</strong><code data-specimen-field="fg">${fgLabel}</code></div></div>
      <div class="swatch"><div class="swatch-top" style="background:var(--accent)"></div><div class="swatch-meta"><strong data-specimen-i18n="swatch-accent">${isEn ? 'Accent' : '强调色'}</strong><code data-specimen-field="accent">${accentLabel}</code></div></div>
    </section>

    <section class="card">
      <div class="card-head">
        <strong style="font-size:14px" data-specimen-i18n="card-head">${isEn ? 'Component & Interactive State Specimen' : '组件与交互状态预览'}</strong>
        <span class="meta-num">03:42 / 05:18</span>
      </div>
      <div class="row">
        <button type="button" class="btn btn-primary" data-specimen-i18n="btn-primary">${isEn ? 'Primary Action' : '主操作按钮'}</button>
        <button type="button" class="btn btn-dark" data-specimen-i18n="btn-dark">${isEn ? 'High Contrast' : '高对比操作'}</button>
        <button type="button" class="btn btn-ghost" data-specimen-i18n="btn-ghost">${isEn ? 'Secondary Outline' : '次级线框按钮'}</button>
      </div>
      <div class="row">
        <input class="input" data-specimen-i18n-placeholder="input" placeholder="${isEn ? 'Test form focus ring, border radius & typography...' : '输入测试表单样式、圆角与焦点描边...'}" />
      </div>
      <div class="type-sample">
        <div class="type-title" data-specimen-i18n="type-title">${isEn ? 'Display Heading & Typography Hierarchy' : '标题字体与中文排版层次预览'}</div>
        <div class="type-body" data-specimen-i18n="type-body">${isEn ? 'Secondary copy uses --muted, dividers & borders use --border, keeping 70–90% neutral surfaces with restrained accent usage.' : '次级文字使用 --muted，分割线与边框使用 --border，保持 70–90% 中性画布比例与克制强调色。'}</div>
      </div>
    </section>
  </div>
  <script>
    (function () {
      var curLoc = ${isEn ? "'en'" : "'zh'"};
      var primaryBtn = document.querySelector('[data-specimen-i18n="btn-primary"]');
      if (primaryBtn) {
        primaryBtn.addEventListener('click', function () {
          var en = curLoc === 'en';
          var a = en ? 'Primary Action' : '主操作按钮';
          var b = en ? 'Activated' : '已激活';
          primaryBtn.textContent = primaryBtn.textContent === a ? b : a;
        });
      }
      var applyLocale = function (loc) {
        curLoc = loc === 'en' ? 'en' : 'zh';
        var en = curLoc === 'en';
        document.documentElement.lang = en ? 'en' : 'zh-CN';
        var map = en
          ? {
              'swatch-bg': 'Canvas',
              'swatch-surface': 'Surface',
              'swatch-fg': 'Foreground',
              'swatch-accent': 'Accent',
              'card-head': 'Component & Interactive State Specimen',
              'btn-primary': 'Primary Action',
              'btn-dark': 'High Contrast',
              'btn-ghost': 'Secondary Outline',
              'type-title': 'Display Heading & Typography Hierarchy',
              'type-body': 'Secondary copy uses --muted, dividers & borders use --border, keeping 70–90% neutral surfaces with restrained accent usage.'
            }
          : {
              'swatch-bg': '画布底色',
              'swatch-surface': '表面层',
              'swatch-fg': '主文字',
              'swatch-accent': '强调色',
              'card-head': '组件与交互状态预览',
              'btn-primary': '主操作按钮',
              'btn-dark': '高对比操作',
              'btn-ghost': '次级线框按钮',
              'type-title': '标题字体与中文排版层次预览',
              'type-body': '次级文字使用 --muted，分割线与边框使用 --border，保持 70–90% 中性画布比例与克制强调色。'
            };
        Object.keys(map).forEach(function (k) {
          var el = document.querySelector('[data-specimen-i18n="' + k + '"]');
          if (el) el.textContent = map[k];
        });
        var inp = document.querySelector('[data-specimen-i18n-placeholder="input"]');
        if (inp) {
          inp.setAttribute('placeholder', en ? 'Test form focus ring, border radius & typography...' : '输入测试表单样式、圆角与焦点描边...');
        }
        var radEl = document.querySelector('[data-specimen-field="radius"]');
        if (radEl) {
          var rv = radEl.getAttribute('data-radius-val') || '10px';
          radEl.textContent = (en ? 'Radius ' : '圆角 ') + rv;
        }
      };
      var specimenTokenUpdateSeq = 0;
      window.addEventListener('message', function (ev) {
        var d = ev && ev.data;
        if (!d) return;
        if (d.type === 'HIDESIGN_SET_LOCALE' && typeof d.locale === 'string') {
          applyLocale(d.locale);
          return;
        }
        if (d.type !== 'HIDESIGN_SPECIMEN_LIVE_UPDATE') return;
        if (typeof d.locale === 'string') {
          applyLocale(d.locale);
        }
        if (typeof d.tokensCss === 'string') {
          var nextTokensCss = d.tokensCss;
          var curSeq = ++specimenTokenUpdateSeq;
          var rt = typeof window !== 'undefined' ? window.__HD_WEBFONT_RUNTIME__ : null;
          if (rt && typeof rt.ensureDynamicGoogleFonts === 'function') {
            rt.ensureDynamicGoogleFonts(nextTokensCss, function () {
              if (curSeq !== specimenTokenUpdateSeq) return;
              var styleEl = document.getElementById('hidesign-specimen-tokens');
              if (styleEl && styleEl.textContent !== nextTokensCss) {
                styleEl.textContent = nextTokensCss;
              }
            });
          } else {
            var styleEl = document.getElementById('hidesign-specimen-tokens');
            if (styleEl) styleEl.textContent = nextTokensCss;
          }
        }
        var setField = function (field, val) {
          if (typeof val !== 'string') return;
          var el = document.querySelector('[data-specimen-field="' + field + '"]');
          if (el) el.textContent = val;
        };
        setField('name', d.name);
        setField('description', d.description);
        if (typeof d.category === 'string' && d.category.trim()) {
          setField('category', d.category.trim());
        }
        if (d.labels) {
          setField('bg', d.labels.bg);
          setField('surface', d.labels.surface);
          setField('fg', d.labels.fg);
          setField('accent', d.labels.accent);
          if (typeof d.labels.radius === 'string') {
            var radEl = document.querySelector('[data-specimen-field="radius"]');
            if (radEl) radEl.setAttribute('data-radius-val', d.labels.radius);
            setField('radius', (curLoc === 'en' ? 'Radius ' : '圆角 ') + d.labels.radius);
          }
        }
      });
    })();
  </script>
</body>
</html>`;
}
