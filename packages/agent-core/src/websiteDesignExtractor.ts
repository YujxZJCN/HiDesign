import { generateText } from 'ai';
import {
  createWorkspaceResource,
  sanitizeBrandSvgMarkup,
  upsertWorkspaceBrandKit,
} from '@hidesign/db';
import {
  buildCustomDesignTokensCss,
  buildCustomSpecimenHtml,
  computeContrastOnColor,
  computeContrastRatio,
  DESIGN_SYSTEM_CATEGORIES,
  formatDesignSystemTag,
  getDefaultFontsForMood,
  getDesignSystemCategoryMeta,
  inferDesignSystemCategoryFromText,
  isDarkHexColor,
  isValidCssColorInput,
  localizeDesignSystemDescription,
  normalizeRadiusPx,
  normalizeToHex6,
  sanitizeCssColor,
  sanitizeCssFontStack,
  translateUiText,
  normalizeCssFontWeightDescriptor,
  type DesignSystemCatalogItem,
  type DesignSystemLinkedResources,
  type DesignSystemStyleMood,
  type ExtractWebsiteDesignSystemRequest,
  type UiLocale,
  type WebsiteDesignExtractionDraft,
  type WebsiteDesignExtractionEvidence,
  type WebsiteDetectedBrandAssets,
  type WebsiteDetectedSvgAsset,
  type WebsiteDetectedWebFontAsset,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import { createCustomDesignSystem, loadAssetCatalog, updateCustomDesignSystem } from './assetsLoader';
import { generateLocalCliText } from './localCliRunner';
import { isImageUnsupportedError, resolveModelRuntime } from './modelRouter';
import {
  assertSafeOutboundUrl,
  readResponseTextWithLimit,
  safeFetchExternalUrl,
  type OutboundUrlGuardOptions,
} from './urlGuard';
import {
  BrowserCaptureNonHtmlError,
  BrowserCaptureSsrfError,
  captureRenderedWebsiteDesign,
  type RenderedWebsiteCapture,
} from './websiteBrowserCapture';

const MAX_HTML_BYTES = 1_500_000;
const MAX_STYLESHEET_BYTES = 768_000;
const MAX_STYLESHEETS = 10;
const MAX_TOTAL_CSS_BYTES = 2_600_000;
const MAX_EXTRACTED_WEBFONT_BYTES = 8 * 1024 * 1024;

function slugifyExtractedAssetLabel(raw: string, fallback: string): string {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return clean || fallback;
}

function classifyAndSanitizeDetectedSvgs(
  candidates: Array<{
    svg: string;
    inHeader: boolean;
    hint: string;
    width?: number;
    height?: number;
  }>,
  hostname: string
): { logoSvg?: WebsiteDetectedSvgAsset; icons: WebsiteDetectedSvgAsset[] } {
  let logoSvg: WebsiteDetectedSvgAsset | undefined;
  const icons: WebsiteDetectedSvgAsset[] = [];
  const seenNormalizedBody = new Set<string>();
  const usedIconNames = new Set<string>();

  for (const cand of candidates) {
    if (!cand.svg || cand.svg.length > 48_000 || cand.svg.length < 32) continue;
    let sanitized = '';
    try {
      sanitized = sanitizeBrandSvgMarkup(cand.svg);
    } catch {
      continue;
    }
    if (!sanitized || !/<(?:path|rect|circle|polygon|polyline|line|ellipse|g)\b/i.test(sanitized)) {
      continue;
    }
    const vbMatch = sanitized.match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
    const viewBox = vbMatch?.[1]?.trim();
    let vbW = cand.width || 0;
    let vbH = cand.height || 0;
    if (viewBox) {
      const nums = viewBox
        .split(/[\s,]+/)
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n));
      if (nums.length === 4 && nums[2]! > 0 && nums[3]! > 0) {
        if (!vbW) vbW = nums[2]!;
        if (!vbH) vbH = nums[3]!;
      }
    }
    const normFingerprint = sanitized
      .replace(/\s+/g, ' ')
      .replace(/^<svg\b[^>]*>/i, '')
      .replace(/<\/svg>$/i, '')
      .trim();
    if (!normFingerprint || seenNormalizedBody.has(normFingerprint)) continue;

    const hintLow = (cand.hint || '').toLowerCase();
    const looksLikeLogo =
      !logoSvg &&
      (/logo|brand|wordmark|logotype|site-mark/.test(hintLow) ||
        (cand.inHeader && ((vbW > 0 && vbH > 0 && vbW / vbH >= 1.35) || vbW >= 72)));

    if (looksLikeLogo) {
      seenNormalizedBody.add(normFingerprint);
      const brandLabel = hostname.replace(/^www\./i, '').split('.')[0] || 'Brand';
      logoSvg = {
        name: `${brandLabel.charAt(0).toUpperCase()}${brandLabel.slice(1)} Logo`,
        svg: sanitized,
        ...(viewBox ? { viewBox } : {}),
      };
      continue;
    }

    const isCompactIcon =
      sanitized.length <= 10_000 &&
      (vbW === 0 || (vbW <= 80 && vbH <= 80 && Math.abs(vbW - vbH) <= 24));
    if (isCompactIcon && icons.length < 24) {
      seenNormalizedBody.add(normFingerprint);
      const hintToken =
        hintLow.match(/(?:icon|lucide|heroicon|tabler|bi)[-_]([a-z0-9-]{2,24})/)?.[1] ||
        hintLow
          .split(/\s+/)
          .map((t) => slugifyExtractedAssetLabel(t, ''))
          .find((t) => t.length >= 2 && t.length <= 20 && !/^(svg|w|h|shrink|text|fill|stroke)/.test(t)) ||
        `icon-${icons.length + 1}`;
      let iconName = slugifyExtractedAssetLabel(hintToken, `icon-${icons.length + 1}`);
      if (usedIconNames.has(iconName)) {
        iconName = `${iconName}-${icons.length + 1}`;
      }
      usedIconNames.add(iconName);
      icons.push({
        name: iconName,
        svg: sanitized,
        ...(viewBox ? { viewBox } : {}),
      });
    }
  }

  return { ...(logoSvg ? { logoSvg } : {}), icons };
}

function extractFontFaceWebFontsFromCss(
  cssList: ReadonlyArray<string | { css: string; baseUrl: string }>,
  defaultBaseUrl: string
): WebsiteDetectedWebFontAsset[] {
  const candidates: Array<WebsiteDetectedWebFontAsset & { score: number; order: number }> = [];
  const seen = new Set<string>();
  const ffBlockRe = /@font-face\s*\{([^}]{10,2400})\}/gi;
  let order = 0;

  for (const item of cssList) {
    const css = typeof item === 'string' ? item : item.css;
    const sheetBaseUrl = (typeof item === 'string' ? defaultBaseUrl : item.baseUrl) || defaultBaseUrl;
    if (!css || !css.includes('@font-face')) continue;
    ffBlockRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ffBlockRe.exec(css)) !== null && candidates.length < 36) {
      const body = m[1] || '';
      const famM = body.match(/font-family\s*:\s*["']?([^;"'}\r\n]+)["']?/i);
      const family = (famM?.[1] || '').replace(/["']/g, '').trim();
      if (!family) continue;

      const urlRe = /url\(\s*["']?([^"')]+?\.(woff2|woff|ttf|otf)(?:\?[^"')]*)?)["']?\s*\)/gi;
      const matchedUrls: Array<{ rawUrl: string; fmt: string }> = [];
      let um: RegExpExecArray | null;
      while ((um = urlRe.exec(body)) !== null) {
        if (um[1]) {
          matchedUrls.push({
            rawUrl: um[1].trim(),
            fmt: (um[2] || 'woff2').toLowerCase(),
          });
        }
      }
      if (matchedUrls.length === 0) continue;
      // Prefer woff2 over woff over ttf/otf when a single @font-face src lists multiple fallbacks
      const bestUrl =
        matchedUrls.find((u) => u.fmt === 'woff2') ||
        matchedUrls.find((u) => u.fmt === 'woff') ||
        matchedUrls[0]!;

      let resolvedUrl = '';
      try {
        const u = new URL(bestUrl.rawUrl, sheetBaseUrl);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          resolvedUrl = u.toString();
        }
      } catch {
        continue;
      }
      if (!resolvedUrl) continue;
      const key = `${family.toLowerCase()}::${resolvedUrl}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const rawWeight = body.match(/font-weight\s*:\s*([^;"'}\r\n]+)/i)?.[1]?.trim();
      const normalizedWeight = rawWeight
        ? normalizeCssFontWeightDescriptor(rawWeight, '400')
        : undefined;
      const rawStyle = body.match(/font-style\s*:\s*([^;"'}\r\n]+)/i)?.[1]?.trim().toLowerCase();
      const style: 'normal' | 'italic' =
        rawStyle && /italic|oblique/.test(rawStyle) ? 'italic' : 'normal';
      const unicodeRange = body.match(/unicode-range\s*:\s*([^;"'}\r\n]+)/i)?.[1]?.trim() || '';

      let score = 0;
      if (normalizedWeight?.includes(' ')) score += 32; // Variable WOFF2 multi-weight axis
      if (style === 'normal') score += 18;
      if (bestUrl.fmt === 'woff2') score += 14;
      else if (bestUrl.fmt === 'woff') score += 8;
      if (!unicodeRange) {
        score += 24;
      } else if (/U\+0{0,3}[0-9A-F]{1,2}(?:-|,|\b)|U\+4E00|U\+3000/i.test(unicodeRange)) {
        score += 22; // Basic Latin / ASCII or CJK range
      } else {
        score -= 24; // Narrow non-Latin/non-CJK subset (e.g. cyrillic-ext, greek, vietnamese)
      }
      if (!normalizedWeight || /\b(?:400|500|600|700)\b/.test(normalizedWeight)) {
        score += 10;
      } else if (normalizedWeight === '100' || normalizedWeight === '200') {
        score -= 8;
      }

      candidates.push({
        family: family.slice(0, 64),
        url: resolvedUrl,
        format: bestUrl.fmt,
        ...(normalizedWeight ? { weight: normalizedWeight } : {}),
        style,
        score,
        order: order++,
      });
    }
  }

  return candidates
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, 6)
    .map(({ score: _score, order: _order, ...asset }) => asset);
}

export function extractWebsiteBrandAssetsFromHtmlAndCss(opts: {
  html: string;
  stylesheets: readonly string[];
  stylesheetEntries?: ReadonlyArray<{ css: string; baseUrl: string }>;
  baseUrl: string;
  hostname: string;
}): WebsiteDetectedBrandAssets {
  const { html, stylesheets, stylesheetEntries, baseUrl, hostname } = opts;
  const effectiveHtmlBase = html ? resolveHtmlBaseUrl(html, baseUrl) : baseUrl;
  const headerRanges: Array<[number, number]> = [];
  const headerRe = /<(header|nav)\b[\s\S]*?<\/\1>/gi;
  let hm: RegExpExecArray | null;
  while ((hm = headerRe.exec(html)) !== null && headerRanges.length < 12) {
    headerRanges.push([hm.index, hm.index + hm[0].length]);
  }

  const rawSvgs: Array<{ svg: string; inHeader: boolean; hint: string }> = [];
  const svgRe = /<svg\b([^>]*)>[\s\S]*?<\/svg>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = svgRe.exec(html)) !== null && rawSvgs.length < 50) {
    const fullSvg = sm[0];
    if (fullSvg.length > 48_000) continue;
    const idx = sm.index;
    const inHeader =
      idx < 4500 || headerRanges.some(([start, end]) => idx >= start && idx <= end);
    const contextBefore = html.slice(Math.max(0, idx - 180), idx);
    const titleInner = fullSvg.match(/<title\b[^>]*>([^<]{1,48})<\/title>/i)?.[1] || '';
    const hint = `${sm[1] || ''} ${titleInner} ${contextBefore.replace(/<[^>]+$/g, '')}`;
    rawSvgs.push({ svg: fullSvg, inHeader, hint });
  }

  const inlineStyleEntries: Array<{ css: string; baseUrl: string }> = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let stm: RegExpExecArray | null;
  while ((stm = styleRe.exec(html)) !== null && inlineStyleEntries.length < 12) {
    if (stm[1]?.includes('@font-face')) {
      inlineStyleEntries.push({ css: stm[1], baseUrl: effectiveHtmlBase });
    }
  }

  const externalEntries: ReadonlyArray<{ css: string; baseUrl: string }> =
    stylesheetEntries && stylesheetEntries.length > 0
      ? stylesheetEntries
      : stylesheets.map((css) => ({ css, baseUrl: effectiveHtmlBase }));

  const { logoSvg, icons } = classifyAndSanitizeDetectedSvgs(rawSvgs, hostname);
  const webFonts = extractFontFaceWebFontsFromCss(
    [...inlineStyleEntries, ...externalEntries],
    effectiveHtmlBase
  );
  return {
    ...(logoSvg ? { logoSvg } : {}),
    icons,
    webFonts,
  };
}

function buildSvgSpriteFromDetectedIcons(icons: readonly WebsiteDetectedSvgAsset[]): string {
  const symbols = icons.map((ic) => {
    const vb =
      ic.viewBox ||
      ic.svg.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)?.[1] ||
      '0 0 24 24';
    const inner = ic.svg
      .replace(/^<svg\b[^>]*>/i, '')
      .replace(/<\/svg>\s*$/i, '')
      .trim();
    return `  <symbol id="${ic.name}" viewBox="${vb}">${inner}</symbol>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" style="display:none">\n${symbols.join('\n')}\n</svg>`;
}

async function readResponseBufferWithLimit(
  res: Response,
  maxBytes: number
): Promise<Buffer | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  }
  return total > 0 ? Buffer.concat(chunks) : null;
}

const CSS_NAMED_COLORS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  ivory: '#fffff0',
  snow: '#fffafa',
  ghostwhite: '#f8f8ff',
  whitesmoke: '#f5f5f5',
  linen: '#faf0e6',
  beige: '#f5f5dc',
  aliceblue: '#f0f8ff',
  seashell: '#fff5ee',
  gainsboro: '#dcdcdc',
  lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3',
  silver: '#c0c0c0',
  darkgray: '#a9a9a9',
  gray: '#808080',
  grey: '#808080',
  dimgray: '#696969',
  slategray: '#708090',
  darkslategray: '#2f4f4f',
  charcoal: '#222222',
  navy: '#000080',
  midnightblue: '#191970',
  royalblue: '#4169e1',
  dodgerblue: '#1e90ff',
  steelblue: '#4682b4',
  blue: '#0000ff',
  indigo: '#4b0082',
  purple: '#800080',
  rebeccapurple: '#663399',
  crimson: '#dc143c',
  red: '#ff0000',
  coral: '#ff7f50',
  tomato: '#ff6347',
  orangered: '#ff4500',
  orange: '#ffa500',
  gold: '#ffd700',
  amber: '#f59e0b',
  teal: '#008080',
  seagreen: '#2e8b57',
  forestgreen: '#228b22',
  green: '#008000',
  limegreen: '#32cd32',
};

const TAILWIND_COLOR_MAP: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  'slate-50': '#f8fafc',
  'slate-100': '#f1f5f9',
  'slate-200': '#e2e8f0',
  'slate-500': '#64748b',
  'slate-700': '#334155',
  'slate-800': '#1e293b',
  'slate-900': '#0f172a',
  'slate-950': '#020617',
  'gray-50': '#f9fafb',
  'gray-100': '#f3f4f6',
  'gray-200': '#e5e7eb',
  'gray-500': '#6b7280',
  'gray-800': '#1f2937',
  'gray-900': '#111827',
  'gray-950': '#030712',
  'zinc-50': '#fafafa',
  'zinc-100': '#f4f4f5',
  'zinc-800': '#27272a',
  'zinc-900': '#18181b',
  'zinc-950': '#09090b',
  'neutral-50': '#fafafa',
  'neutral-100': '#f5f5f5',
  'neutral-800': '#262626',
  'neutral-900': '#171717',
  'neutral-950': '#0a0a0a',
  'stone-50': '#fafaf9',
  'stone-100': '#f5f5f4',
  'stone-900': '#1c1917',
  'stone-950': '#0c0a09',
  'blue-500': '#3b82f6',
  'blue-600': '#2563eb',
  'blue-700': '#1d4ed8',
  'indigo-500': '#6366f1',
  'indigo-600': '#4f46e5',
  'violet-600': '#7c3aed',
  'purple-600': '#9333ea',
  'emerald-500': '#10b981',
  'emerald-600': '#059669',
  'teal-600': '#0d9488',
  'green-500': '#22c55e',
  'green-600': '#16a34a',
  'amber-500': '#f59e0b',
  'orange-500': '#f97316',
  'orange-600': '#ea580c',
  'rose-500': '#f43f5e',
  'rose-600': '#e11d48',
  'red-600': '#dc2626',
  'sky-500': '#0ea5e9',
  'cyan-500': '#06b6d4',
};

const TAILWIND_RADIUS_MAP: Record<string, number> = {
  none: 0,
  sm: 2,
  '': 4,
  md: 6,
  lg: 8,
  xl: 12,
  '2xl': 16,
  '3xl': 24,
};

export function normalizeWebsiteUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('请输入要提炼设计规范的网站网址');
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('仅支持 http:// 或 https:// 网站地址');
    }
    parsed.hash = '';
    return parsed.toString();
  }
  const withScheme = `https://${trimmed.replace(/^\/+/, '')}`;
  const parsed = new URL(withScheme);
  parsed.hash = '';
  return parsed.toString();
}

function decodeHtmlEntities(raw: string): string {
  return String(raw || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTagAttributes(tagHtml: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tagHtml)) !== null) {
    const key = m[1].toLowerCase();
    const val = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
    attrs[key] = val;
  }
  return attrs;
}

function normalizeBareCssColor(rawValue: string): string | null {
  const cleaned = String(rawValue || '')
    .replace(/!important\s*$/i, '')
    .trim();
  if (!cleaned) return null;
  const low = cleaned.toLowerCase();
  if (
    low === 'transparent' ||
    low === 'inherit' ||
    low === 'initial' ||
    low === 'unset' ||
    low === 'currentcolor' ||
    low === 'none'
  ) {
    return null;
  }
  if (CSS_NAMED_COLORS[low]) {
    return CSS_NAMED_COLORS[low];
  }
  if (isValidCssColorInput(cleaned)) {
    // Reject fully transparent rgba/hsla colors
    const alphaMatch = cleaned.match(/(?:,|\/)\s*([0-9.]+%?)\s*\)$/);
    if (alphaMatch) {
      const aStr = alphaMatch[1];
      const aNum = aStr.endsWith('%') ? parseFloat(aStr) / 100 : parseFloat(aStr);
      if (Number.isFinite(aNum) && aNum <= 0.03) return null;
    }
    return cleaned;
  }
  // Shadcn / Tailwind v3 bare HSL triplet: "222.2 84% 4.9%" or "0 0% 100%"
  const bareHsl = cleaned.match(
    /^([+-]?(?:\d+\.?\d*|\.\d+))\s+(\d+\.?\d*)%\s+(\d+\.?\d*)%(?:\s*\/\s*([0-9.]+%?))?$/
  );
  if (bareHsl) {
    const candidate = bareHsl[4]
      ? `hsl(${bareHsl[1]} ${bareHsl[2]}% ${bareHsl[3]}% / ${bareHsl[4]})`
      : `hsl(${bareHsl[1]} ${bareHsl[2]}% ${bareHsl[3]}%)`;
    if (isValidCssColorInput(candidate)) return candidate;
  }
  // Bare RGB triplet: "255 255 255" or "15, 23, 42"
  const bareRgb = cleaned.match(/^(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})$/);
  if (bareRgb) {
    const [r, g, b] = [Number(bareRgb[1]), Number(bareRgb[2]), Number(bareRgb[3])];
    if (r <= 255 && g <= 255 && b <= 255) {
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  return null;
}

function rgbSaturationAndLuminance(color: string): {
  hex: string;
  r: number;
  g: number;
  b: number;
  sat: number;
  lum: number;
} {
  const hex = normalizeToHex6(color, '#808080').toLowerCase();
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const l = (max + min) / 2;
  const d = max - min;
  const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  const toLin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  return { hex, r, g, b, sat, lum };
}

function colorDistance(hexA: string, hexB: string): number {
  const a = rgbSaturationAndLuminance(hexA);
  const b = rgbSaturationAndLuminance(hexB);
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function extractColorFromCssDeclValue(value: string): string | null {
  const direct = normalizeBareCssColor(value);
  if (direct) return direct;
  const hexMatch = value.match(/(?<![0-9a-zA-Z_-])#(?:[0-9a-f]{6}|[0-9a-f]{3}|[0-9a-f]{8})(?![0-9a-f])/i);
  if (hexMatch) return normalizeBareCssColor(hexMatch[0]);
  const fnMatch = value.match(/\b(?:rgba?|hsla?|oklch|oklab)\([^)]{3,96}\)/i);
  if (fnMatch) return normalizeBareCssColor(fnMatch[0]);
  const tokens = value.split(/[\s,]+/);
  for (const tok of tokens) {
    const low = tok.trim().toLowerCase();
    if (CSS_NAMED_COLORS[low]) return CSS_NAMED_COLORS[low];
  }
  return null;
}

function parsePxFromLength(raw: string): number | null {
  const cleaned = String(raw || '')
    .replace(/!important\s*$/i, '')
    .trim()
    .split(/\s+/)[0];
  if (!cleaned) return null;
  if (cleaned === '0') return 0;
  const m = cleaned.match(/^(\d+(?:\.\d+)?)(px|rem|em)$/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = m[2].toLowerCase();
  const px = unit === 'px' ? num : num * 16;
  return px;
}

function stripCssCommentsFast(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function skipCssQuoted(css: string, start: number): number {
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

/**
 * Strips non-applicable nested at-rule blocks (`@keyframes`, `@media print`, and
 * `@media (prefers-color-scheme: dark)` for light sites or `prefers-color-scheme: light`
 * for explicit dark sites) and unwraps `@layer` / `@supports` wrappers using balanced-brace
 * scanning so modern CSS frameworks (Tailwind v4, Linear, Vercel, etc.) parse cleanly while
 * inactive theme media queries never corrupt `:root` variables or `body` rules.
 */
function preprocessCssForThemeScope(css: string, preferDarkScope: boolean): string {
  const cleaned = stripCssCommentsFast(css);
  const len = cleaned.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const ch = cleaned[i];
    if (ch === '"' || ch === "'") {
      const end = skipCssQuoted(cleaned, i);
      out += cleaned.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '@') {
      const headMatch = cleaned
        .slice(i, i + 260)
        .match(/^@(-webkit-|-moz-)?(keyframes|media|layer|supports)\b/i);
      if (headMatch) {
        const atKind = headMatch[2].toLowerCase();
        // Find opening '{' or terminating ';'
        let j = i + headMatch[0].length;
        while (j < len && cleaned[j] !== '{' && cleaned[j] !== ';') {
          if (cleaned[j] === '"' || cleaned[j] === "'") {
            j = skipCssQuoted(cleaned, j);
            continue;
          }
          j += 1;
        }
        if (j < len && cleaned[j] === '{') {
          const prelude = cleaned.slice(i + headMatch[0].length, j).toLowerCase();
          let depth = 1;
          let k = j + 1;
          while (k < len && depth > 0) {
            if (cleaned[k] === '"' || cleaned[k] === "'") {
              k = skipCssQuoted(cleaned, k);
              continue;
            }
            if (cleaned[k] === '{') depth += 1;
            else if (cleaned[k] === '}') depth -= 1;
            k += 1;
          }
          const innerContent = cleaned.slice(j + 1, Math.max(j + 1, k - 1));
          const shouldStrip =
            atKind === 'keyframes' ||
            (atKind === 'media' &&
              (/\bprint\b/.test(prelude) ||
                (!preferDarkScope && /prefers-color-scheme\s*:\s*dark/.test(prelude)) ||
                (preferDarkScope && /prefers-color-scheme\s*:\s*light/.test(prelude))));
          if (shouldStrip) {
            out += ' ';
            i = k;
            continue;
          }
          if (atKind === 'layer' || atKind === 'supports') {
            // Recursively process unwrapped @layer / @supports contents so inner :root / body rules are top-level
            out += ` ${preprocessCssForThemeScope(innerContent, preferDarkScope)} `;
            i = k;
            continue;
          }
        }
      }
    }
    out += ch;
    i += 1;
  }

  return out;
}

function collectCustomPropsFromBody(body: string, vars: Map<string, string>, onlyIfMissing = false): void {
  const declRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;}{]+?)(?:;|$)/g;
  let d: RegExpExecArray | null;
  while ((d = declRe.exec(body)) !== null) {
    const name = d[1].trim().toLowerCase();
    const val = d[2].trim();
    if (name && val && (!onlyIfMissing || !vars.has(name))) {
      vars.set(name, val);
    }
  }
}

const DARK_THEME_SELECTOR_RE =
  /(?:^|[\s,>])(?:\.(?:dark|theme-dark|theme_dark|dark-theme|dark-mode|mode-dark|is-dark)\b|(?::root|html|body)\.(?:dark|theme-dark|theme_dark|dark-theme|dark-mode|mode-dark|is-dark)\b|(?::root|html|body|\*)?\[[^\]=]*(?:theme|mode|color-scheme)[^\]=]*=\s*["']?dark(?:[-_a-z0-9]*)?["']?\])/;

const LIGHT_THEME_SELECTOR_RE =
  /(?:^|[\s,>])(?:\.(?:light|theme-light|theme_light|light-theme|light-mode|mode-light|is-light)\b|(?::root|html|body)\.(?:light|theme-light|theme_light|light-theme|light-mode|mode-light|is-light)\b|(?::root|html|body|\*)?\[[^\]=]*(?:theme|mode|color-scheme)[^\]=]*=\s*["']?light(?:[-_a-z0-9]*)?["']?\])/;

function extractCssVarDeclarations(css: string, preferDarkScope = false): Map<string, string> {
  const vars = new Map<string, string>();
  const scoped = preprocessCssForThemeScope(css, preferDarkScope);

  // Pass 1: Capture base :root, html, body, and @theme blocks (separating explicit dark/light theme overrides)
  const baseBlockRe = /(^|[\s},;{])(@theme\b[^{};]{0,40}|[^{}@;]{1,180})\{([^{}]*)\}/gi;
  const darkOverrideBodies: string[] = [];
  const lightOverrideBodies: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = baseBlockRe.exec(scoped)) !== null) {
    const selector = m[2].trim();
    const body = m[3];
    if (!body.includes('--')) continue;
    const selLow = selector.toLowerCase();
    const isDarkSel = DARK_THEME_SELECTOR_RE.test(selLow);
    const isLightSel = LIGHT_THEME_SELECTOR_RE.test(selLow);
    if (isDarkSel) {
      darkOverrideBodies.push(body);
      continue;
    }
    if (isLightSel) {
      lightOverrideBodies.push(body);
      continue;
    }
    if (/(?:^|[\s,])(?::root|html|body|@theme)(?:$|[\s,:.[])/i.test(selLow)) {
      collectCustomPropsFromBody(body, vars);
    }
  }

  // Pass 2: Apply active theme scope overrides cleanly on top of base :root tokens
  const activeOverrides = preferDarkScope ? darkOverrideBodies : lightOverrideBodies;
  for (const body of activeOverrides) {
    collectCustomPropsFromBody(body, vars);
  }

  // Fallback scan for any remaining --var declarations if top-level scopes were empty (e.g. bundled frameworks)
  if (vars.size < 4) {
    const declRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;}{]{1,140});/g;
    let d: RegExpExecArray | null;
    let count = 0;
    while ((d = declRe.exec(scoped)) !== null && count < 400) {
      const name = d[1].trim().toLowerCase();
      const val = d[2].trim();
      if (name && val && !vars.has(name)) {
        vars.set(name, val);
        count += 1;
      }
    }
  }
  return vars;
}

/**
 * Balanced-parenthesis CSS `var(--name, fallback)` resolver that safely handles nested
 * functions such as `var(--bg, rgba(15, 23, 42, 0.9))` and nested `var(--a, var(--b))`.
 */
function resolveCssVarValue(rawVal: string, vars: Map<string, string>, depth = 0): string {
  if (!rawVal || depth > 5 || !rawVal.includes('var(')) return rawVal;
  let out = '';
  let i = 0;
  while (i < rawVal.length) {
    const idx = rawVal.indexOf('var(', i);
    if (idx === -1) {
      out += rawVal.slice(i);
      break;
    }
    out += rawVal.slice(i, idx);
    let p = idx + 4;
    let parenDepth = 1;
    while (p < rawVal.length && parenDepth > 0) {
      if (rawVal[p] === '(') parenDepth += 1;
      else if (rawVal[p] === ')') parenDepth -= 1;
      p += 1;
    }
    if (parenDepth !== 0) {
      out += rawVal.slice(idx);
      break;
    }
    const inner = rawVal.slice(idx + 4, p - 1).trim();
    // Split on top-level comma separating var name from fallback expression
    let commaPos = -1;
    let d = 0;
    for (let k = 0; k < inner.length; k += 1) {
      if (inner[k] === '(') d += 1;
      else if (inner[k] === ')') d = Math.max(0, d - 1);
      else if (inner[k] === ',' && d === 0) {
        commaPos = k;
        break;
      }
    }
    const varName = (commaPos >= 0 ? inner.slice(0, commaPos) : inner).trim().toLowerCase();
    const fallback = commaPos >= 0 ? inner.slice(commaPos + 1).trim() : '';
    const looked = /^--[a-z0-9_-]+$/.test(varName) ? vars.get(varName) : undefined;
    if (looked) {
      out += resolveCssVarValue(looked, vars, depth + 1);
    } else if (fallback) {
      out += resolveCssVarValue(fallback, vars, depth + 1);
    }
    i = p;
  }
  return out;
}

const NON_FONT_CSS_KEYWORDS = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
  'none',
  'auto',
  'normal',
  'bold',
  'bolder',
  'lighter',
  'italic',
  'oblique',
  'small-caps',
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  '-apple-system',
  'apple-system',
  'blinkmacsystemfont',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'segoe ui',
  'segoe ui variable',
  'segoe ui variable display',
  'segoe ui variable text',
  'roboto',
  'helvetica neue',
  'helvetica',
  'arial',
  'noto sans',
  'apple color emoji',
  'segoe ui emoji',
  'segoe ui symbol',
  'noto color emoji',
  'microsoft yahei',
  'microsoft jhenghei',
  'pingfang sc',
  'hiragino sans gb',
  'tahoma',
  'verdana',
  'geneva',
  'trebuchet ms',
  'lucida grande',
  'lucida sans unicode',
  'times new roman',
  'courier new',
  'courier',
  'sf mono',
  'sfmono-regular',
  'menlo',
  'monaco',
  'consolas',
  'lucida console',
  'andale mono',
  'liberation mono',
  'dejavu sans mono',
  'calibri',
  'cambria',
  'droid sans',
  'liberation sans',
  'dejavu sans',
  'simsun',
  'simhei',
  'heiti sc',
  'stsong',
  'stheiti',
  'wenquanyi micro hei',
]);

const CSS_NUMERIC_OR_LENGTH_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|ex|ch|vw|vh|vmin|vmax|%|deg|rad|turn|ms|s|fr)?$/i;
const HASHED_ICONFONT_NAME_RE = /(?:^|[-_])[0-9a-f]{7,}$/i;
const SYNTHETIC_OR_ICON_FONT_RE =
  /^var\(|icon|icomoon|awesome|symbol|emoji|glyph|chevron|feather|remixicon|lucide|codicon|octicon|dashicon|material\s+(?:icons|symbols)|\bfallback\b|backtick\s*fix|hack.*font|chinesequote|apple\s+legacy|\b(?:hebrew|arabic|thai|devanagari|bengali|tamil|armenian|georgian|ethiopic|khmer|myanmar|lao|tibetan)\b|^sf\s+pro\s+(?:hk|tc|jp|kr|ar|th|sc)$/i;

export function cleanFontFamilyList(rawStack: string): string[] {
  const out: string[] = [];
  for (const part of rawStack.split(',')) {
    const stripped = part
      .replace(/!important/gi, '')
      .trim()
      .replace(/^["']|["']$/g, '')
      .trim();
    if (!stripped || stripped.length < 2 || stripped.length > 52) continue;
    // Reject CSS numeric values / lengths / percentages (e.g. "300", "-0.01em", "1.2", "0em")
    if (CSS_NUMERIC_OR_LENGTH_RE.test(stripped)) continue;
    // Reject values without any alphabetic or CJK characters or containing CSS syntax
    if (!/[a-zA-Z\u4e00-\u9fff]/.test(stripped) || /[;{}<>()\\/:@]/.test(stripped)) continue;
    // Reject webpack-hashed iconfonts (e.g. "ok-f5350cc488", "nav-ok-b983c4766d")
    if (HASHED_ICONFONT_NAME_RE.test(stripped)) continue;
    // Reject icon fonts, Next.js synthetic "* Fallback" metric overrides, hack fonts, and script subsets
    if (SYNTHETIC_OR_ICON_FONT_RE.test(stripped)) continue;
    if (NON_FONT_CSS_KEYWORDS.has(stripped.toLowerCase())) continue;
    if (!out.some((x) => x.toLowerCase() === stripped.toLowerCase())) {
      out.push(stripped);
    }
  }
  return out;
}

function buildCjkAwareFontStack(primaryFonts: string[], isSerif: boolean, isMono: boolean): string {
  const safePrimaries = primaryFonts
    .slice(0, 2)
    .map((f) => {
      const cleaned = f.replace(/["'\\;{}<>()@]/g, '').trim();
      if (!cleaned) return '';
      return /\s/.test(cleaned) ? `"${cleaned}"` : `"${cleaned}"`;
    })
    .filter(Boolean);

  if (isMono) {
    return sanitizeCssFontStack(
      [
        ...safePrimaries,
        'ui-monospace',
        '"SFMono-Regular"',
        'Menlo',
        '"PingFang SC"',
        '"Microsoft YaHei"',
        'monospace',
      ].join(', '),
      'ui-monospace, "SFMono-Regular", Menlo, "PingFang SC", "Microsoft YaHei", monospace'
    );
  }
  if (isSerif) {
    return sanitizeCssFontStack(
      [
        ...safePrimaries,
        'Georgia',
        '"Noto Serif SC"',
        '"Songti SC"',
        '"STSong"',
        'SimSun',
        'serif',
      ].join(', '),
      'Georgia, "Noto Serif SC", "Songti SC", "STSong", SimSun, serif'
    );
  }
  return sanitizeCssFontStack(
    [
      ...safePrimaries,
      '-apple-system',
      'BlinkMacSystemFont',
      '"Segoe UI"',
      '"PingFang SC"',
      '"Hiragino Sans GB"',
      '"Microsoft YaHei"',
      '"Noto Sans SC"',
      'sans-serif',
    ].join(', '),
    '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif'
  );
}

function isLikelySerifStack(stack: string): boolean {
  const withoutSans = stack.replace(/\b(?:ui-)?sans-serif\b/gi, '');
  return /\bserif\b|georgia|garamond|playfair|merriweather|lora|fraunces|newsreader|times|songti|noto serif|source serif|instrument serif|libre baskerville/i.test(
    withoutSans
  );
}

function isLikelyMonoStack(stack: string): boolean {
  return /\bmono(?:space)?\b|jetbrains|fira code|geist mono|ibm plex mono|sfmono|menlo|consolas/i.test(
    stack
  );
}

function extractGoogleFontsFromHtml(html: string): string[] {
  const fonts: string[] = [];
  const linkRe = /<link\b[^>]*href=["']([^"']*fonts\.googleapis\.com\/css2?[^"']*)["'][^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const href = decodeHtmlEntities(m[1]);
    try {
      const parsed = new URL(href.startsWith('//') ? `https:${href}` : href);
      const families = parsed.searchParams.getAll('family');
      for (const fam of families) {
        const clean = fam.split(':')[0].replace(/\+/g, ' ').trim();
        if (clean && !fonts.includes(clean)) {
          fonts.push(clean);
        }
      }
    } catch {
      // ignore malformed font URL
    }
  }
  return fonts;
}

function resolveHtmlBaseUrl(html: string, finalUrl: string): string {
  const baseMatch = html.match(/<base\b[^>]*>/i);
  if (!baseMatch) return finalUrl;
  const attrs = parseTagAttributes(baseMatch[0]);
  const href = (attrs.href || '').trim();
  if (!href) return finalUrl;
  try {
    const resolved = new URL(href, finalUrl);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      return resolved.toString();
    }
  } catch {
    // ignore malformed base href
  }
  return finalUrl;
}

function extractCssImportUrls(css: string, cssBaseUrl: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const cleaned = stripCssCommentsFast(css);
  const importRe = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')[^;]*;/gi;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(cleaned)) !== null && urls.length < MAX_STYLESHEETS) {
    const rawHref = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim();
    if (!rawHref) continue;
    if (/fonts\.googleapis\.com|fontawesome|cookiebot|onetrust|recaptcha/i.test(rawHref)) continue;
    try {
      const resolved = new URL(rawHref, cssBaseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      const key = resolved.toString();
      if (!seen.has(key)) {
        seen.add(key);
        urls.push(key);
      }
    } catch {
      // ignore invalid @import URL
    }
  }
  return urls;
}

function extractStylesheetUrlsFromHtml(html: string, baseUrl: string): string[] {
  const seen = new Set<string>();
  const effectiveBase = resolveHtmlBaseUrl(html, baseUrl);
  const baseOrigin = new URL(baseUrl).origin;
  const linkRe = /<link\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  const entries: Array<{ url: string; sameOrigin: boolean; order: number }> = [];
  let order = 0;

  while ((m = linkRe.exec(html)) !== null) {
    const attrs = parseTagAttributes(m[0]);
    const rel = (attrs.rel || '').toLowerCase();
    const href = (attrs.href || '').trim();
    if (!href) continue;
    const isStylesheet =
      rel.split(/\s+/).includes('stylesheet') ||
      (rel.includes('preload') && (attrs.as || '').toLowerCase() === 'style');
    if (!isStylesheet) continue;
    // Skip Google Fonts CSS (already parsed from URL) and noisy icon/cookie sheets
    if (/fonts\.googleapis\.com|fontawesome|cookiebot|onetrust|recaptcha/i.test(href)) continue;
    try {
      const resolved = new URL(href, effectiveBase);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      const key = resolved.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ url: key, sameOrigin: resolved.origin === baseOrigin, order: order++ });
    } catch {
      // skip invalid href
    }
  }
  // Preserve exact HTML document CSS cascade order! Only prioritize same-origin selection when > MAX_STYLESHEETS
  if (entries.length <= MAX_STYLESHEETS) {
    return entries.map((e) => e.url);
  }
  const sameOrigin = entries.filter((e) => e.sameOrigin);
  const crossOrigin = entries.filter((e) => !e.sameOrigin);
  const selected = [...sameOrigin, ...crossOrigin].slice(0, MAX_STYLESHEETS);
  selected.sort((a, b) => a.order - b.order);
  return selected.map((e) => e.url);
}

interface WeightedColorPool {
  add: (color: string | null | undefined, weight: number) => void;
  entries: () => Array<{ color: string; hex: string; weight: number }>;
}

function createColorPool(): WeightedColorPool {
  const byHex = new Map<string, { color: string; hex: string; weight: number }>();
  return {
    add(raw, weight) {
      if (!raw || weight <= 0) return;
      const normalized = normalizeBareCssColor(raw);
      if (!normalized) return;
      const hex = normalizeToHex6(normalized, '').toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(hex)) return;
      const existing = byHex.get(hex);
      if (existing) {
        existing.weight += weight;
        // Prefer canonical hex over rgba when weights accumulate
        if (normalized.startsWith('#') && !existing.color.startsWith('#')) {
          existing.color = normalized;
        }
      } else {
        byHex.set(hex, { color: normalized.startsWith('#') ? hex : normalized, hex, weight });
      }
    },
    entries() {
      return Array.from(byHex.values()).sort((a, b) => b.weight - a.weight);
    },
  };
}

const GENERIC_PAGE_TITLE_SEGMENT_RE =
  /^(?:home|homepage|welcome|index|main|overview|start|landing|portal|official\s+(?:site|website)|log\s*in|sign\s*in|sign\s*up|首页|主页|官网|官方网站|欢迎|登录|注册)$/i;

function deriveWebsiteName(
  hostname: string,
  ogSiteName?: string,
  pageTitle?: string,
  locale: UiLocale = 'zh'
): string {
  const isEn = locale === 'en';
  const suffix = isEn ? ' Style' : ' 风格';
  const cleanSite = (ogSiteName || '').trim();
  if (
    cleanSite &&
    cleanSite.length >= 2 &&
    cleanSite.length <= 32 &&
    !GENERIC_PAGE_TITLE_SEGMENT_RE.test(cleanSite)
  ) {
    return `${cleanSite}${suffix}`;
  }
  const titleParts = (pageTitle || '')
    .split(/\s*(?:\||\\|\/|—|–|·|:|(?:\s-\s))\s*/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 28 && !GENERIC_PAGE_TITLE_SEGMENT_RE.test(s));
  if (titleParts.length > 0) {
    return `${titleParts[0]}${suffix}`;
  }
  const hostBase = hostname
    .replace(/^www\./i, '')
    .split('.')[0]
    .replace(/[-_]+/g, ' ')
    .trim();
  const titleCased = hostBase
    ? hostBase.charAt(0).toUpperCase() + hostBase.slice(1)
    : isEn
      ? 'Web Brand'
      : '网页品牌';
  return `${titleCased}${suffix}`;
}

function buildExtractedDesignMd(opts: {
  name: string;
  sourceUrl: string;
  hostname: string;
  category: string;
  description: string;
  mood: DesignSystemStyleMood;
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
  detectedFonts: string[];
  isDark: boolean;
  locale?: UiLocale;
}): string {
  if (opts.locale === 'en') {
    const fontHintEn =
      opts.detectedFonts.length > 0
        ? `Extracted from site font stack: ${opts.detectedFonts.slice(0, 4).join(' / ')} (with modern sans/serif fallbacks).`
        : 'Modern geometric & legible system font fallback stack.';
    return `# ${opts.name} — URL-Extracted Visual Design System

> Visual grammar extracted from \`${opts.sourceUrl}\` (reuses palette, typography, border radius & surface hierarchy only — zero copied brand assets or product copy)

## 1. Style Positioning
- **Category**: ${translateUiText(opts.category, 'en')}
- **Mood**: ${opts.mood} (${opts.isDark ? 'Dark UI' : 'Light UI'})
- **Summary**: ${opts.description}

## 2. Color System (70–90% Neutral Canvas + Restrained Primary Accent)
- **Canvas Background (\`--bg\`)**: \`${opts.bg}\`
- **Elevated Surface (\`--surface\`)**: \`${opts.surface}\`
- **Primary Foreground (\`--fg\`)**: \`${opts.fg}\`
- **Secondary Muted (\`--muted\`)**: \`${opts.muted}\`
- **Brand Accent (\`--accent\`)**: \`${opts.accent}\` (CTA foreground \`--accent-on\`: \`${opts.accentOn}\`, reserved for primary actions & active states)
- **Divider / Border (\`--border\`)**: \`${opts.border}\`

## 3. Typography & Font Hierarchy
- **Display Font (\`--font-display\`)**: \`${opts.fontDisplay}\` (\`line-height: 1.2–1.35\`)
- **Body Font (\`--font-body\`)**: \`${opts.fontBody}\` (\`line-height: 1.55–1.7\`, \`tabular-nums\` for metrics & timestamps)
- **Font Provenance**: ${fontHintEn}

## 4. Radius, Borders & Elevation
- **Default Radius (\`--radius-md\`)**: \`${opts.radius}px\` (compact controls \`${Math.max(2, opts.radius - 2)}px\`, containers \`${opts.radius + 4}px\`)
- **Hierarchy**: Separate containers primarily with \`1px solid var(--border)\` and subtle \`--bg\` / \`--surface\` luminance contrast rather than heavy drop shadows.

## 5. Component & Restraint Rules
- Primary buttons strictly pair \`--accent\` + \`--accent-on\` with one focal CTA per viewport; secondary controls use ghost or \`--surface\` bordered styles.
- Strict Domain Firewall: inherit only \`${opts.hostname}\`'s visual grammar while authoring structure and copy purely for the target product domain.
`;
  }
  const fontHint =
    opts.detectedFonts.length > 0
      ? `提取自原站字体线索：${opts.detectedFonts.slice(0, 4).join(' / ')}（已附带中文无衬线/衬线回退栈以保障中文排版品质）。`
      : '使用兼顾西文几何与中文清晰度的现代字体回退栈。';
  return `# ${opts.name} — 网址提炼视觉设计规范

> 视觉语法提炼自：\`${opts.sourceUrl}\`（仅复用色彩、字体、圆角与层级关系，不复制原站业务文案或品牌素材）

## 1. 风格定位
- **分类**：${opts.category}
- **气质**：${opts.mood}（${opts.isDark ? '深色界面' : '浅色界面'}）
- **说明**：${opts.description}

## 2. 色彩系统（70–90% 中性画布 + 克制主强调色）
- **画布底色 (\`--bg\`)**：\`${opts.bg}\`
- **表面卡片 (\`--surface\`)**：\`${opts.surface}\`
- **主文字 (\`--fg\`)**：\`${opts.fg}\`
- **次级文字 (\`--muted\`)**：\`${opts.muted}\`
- **品牌强调色 (\`--accent\`)**：\`${opts.accent}\`（按钮前景色 \`--accent-on\`：\`${opts.accentOn}\`，仅用于核心主操作与激活态）
- **分割线 (\`--border\`)**：\`${opts.border}\`

## 3. 排版与字体层级
- **标题字体 (\`--font-display\`)**：\`${opts.fontDisplay}\`（中文标题 \`line-height: 1.3–1.4\`、\`letter-spacing: 0\`）
- **正文字体 (\`--font-body\`)**：\`${opts.fontBody}\`（正文 \`line-height: 1.65–1.75\`，数据指标与时间使用 \`tabular-nums\`）
- **字体来源**：${fontHint}

## 4. 圆角、边框与层级规范
- **标准圆角 (\`--radius-md\`)**：\`${opts.radius}px\`（小控件 \`${Math.max(2, opts.radius - 2)}px\`，大容器 \`${opts.radius + 4}px\`）
- **层级秩序**：优先以 \`1px solid var(--border)\` 与 \`--bg\` / \`--surface\` 轻微明度差区分容器层次，避免厚重投影堆砌。

## 5. 组件与克制守则
- 主按钮严格使用 \`--accent\` + \`--accent-on\`，同一视口保持单一视觉焦点；次级按钮采用透明或 \`--surface\` 描边样式。
- 严格遵循设计规范防火墙：仅继承 \`${opts.hostname}\` 的视觉语法，页面结构与文案完全服务于当前产品领域。
`;
}

export interface AnalyzeWebsiteSignalsResult {
  draft: WebsiteDesignExtractionDraft;
  evidence: WebsiteDesignExtractionEvidence;
}

const FONT_METRIC_VAR_RE =
  /(?:weight|size|height|spacing|tracking|leading|style|stretch|variant|feature|optical|scale|ratio|kern|icon)/i;

const SEMANTIC_STATUS_VAR_RE =
  /(?:^|[-_])(?:error|danger|destructive|loss|profit|pnl|red|green|warn|warning|alert|success|info|critical|negative|positive|bull|bear|up|down)(?:$|[-_])/i;

const SEMANTIC_STATUS_SEL_RE =
  /(?:^|[\s.>_-])(?:error|danger|destructive|loss|profit|pnl|warning|warn|alert|success|toast|cookie|consent|dismiss|close)(?:$|[\s.:,>_-])/i;

function isNearMonochromeNeutral(hex: string): boolean {
  const info = rgbSaturationAndLuminance(hex);
  const spread = Math.max(info.r, info.g, info.b) - Math.min(info.r, info.g, info.b);
  return info.sat < 0.14 || spread < 18;
}

/**
 * Pure, deterministic HTML + CSS visual signal analyzer (Tier 2 fallback & offline engine).
 * Works completely offline (no browser or LLM required), respects CSS cascade overrides across
 * multiple stylesheets, filters out status/PnL colors & hashed iconfonts/CSS metrics, and
 * serves as the safe fallback when headless browser rendering is unavailable.
 */
export function analyzeWebsiteDesignSignals(opts: {
  sourceUrl?: string;
  finalUrl: string;
  html: string;
  stylesheets: string[];
  stylesheetEntries?: ReadonlyArray<{ css: string; baseUrl: string }>;
  nameOverride?: string;
  categoryOverride?: string;
  locale?: UiLocale;
}): AnalyzeWebsiteSignalsResult {
  const { finalUrl, html, stylesheets } = opts;
  const sourceUrl = opts.sourceUrl || finalUrl;
  const parsedUrl = new URL(finalUrl);
  const hostname = parsedUrl.hostname.toLowerCase();

  // 1. Parse HTML metadata, inline styles, and class hints
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]).slice(0, 140) : undefined;

  let metaDescription: string | undefined;
  let ogSiteName: string | undefined;
  let ogTitle: string | undefined;
  let themeColor: string | undefined;
  let metaExplicitDark = false;
  const metaRe = /<meta\b[^>]*>/gi;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRe.exec(html)) !== null) {
    const attrs = parseTagAttributes(metaMatch[0]);
    const name = (attrs.name || attrs.property || '').toLowerCase();
    const content = (attrs.content || '').trim();
    if (!content) continue;
    if (name === 'description' || name === 'og:description') {
      if (!metaDescription) metaDescription = content.slice(0, 220);
    } else if (name === 'og:site_name') {
      ogSiteName = content.slice(0, 80);
    } else if (name === 'og:title') {
      ogTitle = content.slice(0, 120);
    } else if (name === 'theme-color') {
      const parsedTheme = normalizeBareCssColor(content);
      if (parsedTheme && !themeColor) themeColor = parsedTheme;
    } else if (name === 'color-scheme') {
      if (/^\s*dark(?:\s+only)?\s*$/i.test(content)) {
        metaExplicitDark = true;
      }
    }
  }

  // Detect explicit dark root state BEFORE CSS custom property & rule parsing so `.dark` / `[data-theme="dark"]`
  // overrides take precedence on dark-first Tailwind/Shadcn/Next.js sites while light sites strip dark media queries.
  const htmlTagMatch = html.match(/<html\b[^>]*>/i);
  const bodyTagMatch = html.match(/<body\b[^>]*>/i);
  const rootClasses = `${htmlTagMatch?.[0] || ''} ${bodyTagMatch?.[0] || ''}`;
  const htmlExplicitDark =
    metaExplicitDark ||
    /\b(?:class=["'][^"']*\b(?:dark|theme-dark)\b|data-(?:theme|mode|color-scheme)=["']dark["'])/i.test(
      rootClasses
    );

  // Inline <style> blocks
  const inlineStyles: string[] = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let styleMatch: RegExpExecArray | null;
  while ((styleMatch = styleRe.exec(html)) !== null) {
    if (styleMatch[1].trim()) inlineStyles.push(styleMatch[1]);
  }

  const orderedCssBlocks = [...inlineStyles, ...stylesheets].filter((s) => s.trim().length > 0);
  const combinedCss = orderedCssBlocks.join('\n');
  const cssVars = extractCssVarDeclarations(combinedCss, htmlExplicitDark);
  const googleFonts = extractGoogleFontsFromHtml(html);

  const bgPool = createColorPool();
  const surfacePool = createColorPool();
  const fgPool = createColorPool();
  const mutedPool = createColorPool();
  const accentPool = createColorPool();
  const borderPool = createColorPool();
  const allDetectedColors = createColorPool();
  const statusColorHexes = new Set<string>();
  const iconFontNames = new Set<string>();

  const displayFontCandidates: Array<{ font: string; weight: number }> = [];
  const bodyFontCandidates: Array<{ font: string; weight: number }> = [];
  const radiusCandidates: Array<{ px: number; weight: number }> = [];

  const pushFont = (target: Array<{ font: string; weight: number }>, rawStack: string, weight: number) => {
    for (const f of cleanFontFamilyList(rawStack)) {
      if (iconFontNames.has(f.toLowerCase())) continue;
      target.push({ font: f, weight });
    }
  };

  for (const gf of googleFonts) {
    displayFontCandidates.push({ font: gf, weight: 8 });
    bodyFontCandidates.push({ font: gf, weight: 6 });
  }

  // 2. Mine CSS custom properties (semantic variable names carry high signal weight)
  const isShadcnCssVars =
    (cssVars.has('--primary') || cssVars.has('--color-primary')) &&
    (cssVars.has('--primary-foreground') ||
      cssVars.has('--color-primary-foreground') ||
      cssVars.has('--accent-foreground') ||
      cssVars.has('--color-accent-foreground') ||
      cssVars.has('--muted-foreground') ||
      cssVars.has('--color-muted-foreground') ||
      cssVars.has('--card-foreground') ||
      cssVars.has('--popover') ||
      cssVars.has('--destructive'));
  const hasMutedForegroundVar =
    cssVars.has('--muted-foreground') || cssVars.has('--color-muted-foreground');

  for (const [varName, rawVal] of cssVars.entries()) {
    const resolved = resolveCssVarValue(rawVal, cssVars);

    if (/icon[-_]?font|font[-_]?icon/i.test(varName)) {
      for (const fam of resolved.split(',')) {
        const cleaned = fam.trim().replace(/^["']|["']$/g, '').trim().toLowerCase();
        if (cleaned) iconFontNames.add(cleaned);
      }
      continue;
    }

    const color = extractColorFromCssDeclValue(resolved);
    if (color) {
      const hex = normalizeToHex6(color, '').toLowerCase();
      const isStatusVar = SEMANTIC_STATUS_VAR_RE.test(varName);
      if (isStatusVar && /^#[0-9a-f]{6}$/.test(hex)) {
        statusColorHexes.add(hex);
      } else {
        allDetectedColors.add(color, 4);
      }

      const isShadcnHoverSurfaceAccent =
        isShadcnCssVars && (varName === '--accent' || varName === '--color-accent');
      const isShadcnMutedSurface =
        hasMutedForegroundVar && (varName === '--muted' || varName === '--color-muted');

      if (
        !isStatusVar &&
        !/(?:-(?:light|dark)$)/.test(varName) &&
        (/^--(?:bg|background|page-bg|canvas|bg-primary|color-bg|color-background|background-color|surface-canvas|bg-canvas)$/.test(
          varName
        ) ||
          /(?:^|-)(?:page|root|body|canvas)-?bg(?:$|-)/.test(varName))
      ) {
        bgPool.add(color, 30);
      } else if (
        !isStatusVar &&
        (/^--(?:surface|card|panel|popover|bg-secondary|bg-subtle|bg-elevated|surface-1|color-surface)$/.test(
          varName
        ) ||
          /(?:surface|card|panel|elevated)/.test(varName))
      ) {
        surfacePool.add(color, 22);
      } else if (
        !isStatusVar &&
        /^--(?:fg|foreground|ink|text|text-primary|color-text|color-fg|fg-primary)$/.test(varName)
      ) {
        fgPool.add(color, 28);
      } else if (
        !isStatusVar &&
        !isShadcnMutedSurface &&
        /^--(?:muted|muted-foreground|color-muted-foreground|fg-2|text-secondary|text-muted|color-muted|subtle-text)$/.test(
          varName
        )
      ) {
        mutedPool.add(color, 22);
      } else if (
        !isStatusVar &&
        !isShadcnHoverSurfaceAccent &&
        (/^--(?:accent|primary|brand|color-accent|color-primary|color-brand|brand-primary|cta-bg|accent-primary)$/.test(
          varName
        ) ||
          (/(?:accent|brand|primary)/.test(varName) &&
            !/(?:bg|background|surface|text|fg|ink|muted|border|hover|soft|subtle|foreground|on)/.test(
              varName
            )))
      ) {
        accentPool.add(color, 34);
      } else if (!isStatusVar && /border|divider|stroke|hairline/.test(varName)) {
        borderPool.add(color, 18);
      }
    }

    // Only treat font-* CSS vars as font-family stacks when they are NOT font-weight/size/spacing/line-height metrics
    if (!FONT_METRIC_VAR_RE.test(varName)) {
      if (/font[-_]?(?:display|heading|title|serif)/i.test(varName)) {
        pushFont(displayFontCandidates, resolved, 25);
      } else if (/font[-_]?(?:family|body|sans|base|text|primary|default)/i.test(varName)) {
        pushFont(bodyFontCandidates, resolved, 25);
      }
    }

    if (/radius/.test(varName) && !/(?:full|pill|round|circle|scrollbar)/.test(varName)) {
      const px = parsePxFromLength(resolved);
      if (px !== null && px >= 2 && px <= 32) {
        const w = /^--(?:radius|radius-md|border-radius)$/.test(varName) ? 24 : 10;
        radiusCandidates.push({ px, weight: w });
      }
    }
  }

  // 3. Parse CSS selector rules PER STYLESHEET in cascade order so large shared nav/component bundles
  // never starve later page-specific stylesheets (e.g. `homePage.css` overriding `body { background: #000 }`).
  let lastRootBgColor: string | null = null;
  let lastPageWrapperBgColor: string | null = null;
  let lastRootFgColor: string | null = null;

  for (let sheetIdx = 0; sheetIdx < orderedCssBlocks.length; sheetIdx += 1) {
    const cleanedSheet = preprocessCssForThemeScope(orderedCssBlocks[sheetIdx], htmlExplicitDark);
    const cascadeBoost = 1 + sheetIdx * 0.2;

    // @font-face provides weak corroborating hints only (real body/heading font-family rules dominate)
    const fontFaceRe = /@font-face\s*\{([^}]*)\}/gi;
    let ffMatch: RegExpExecArray | null;
    while ((ffMatch = fontFaceRe.exec(cleanedSheet)) !== null) {
      const famMatch = ffMatch[1].match(/font-family\s*:\s*([^;]+)/i);
      if (famMatch) {
        pushFont(displayFontCandidates, famMatch[1], 2);
        pushFont(bodyFontCandidates, famMatch[1], 2);
      }
    }

    const ruleRe = /([^{}@;][^{}@]{0,160})\{([^{}]+)\}/g;
    let ruleMatch: RegExpExecArray | null;
    let rulesScanned = 0;
    while ((ruleMatch = ruleRe.exec(cleanedSheet)) !== null && rulesScanned < 6000) {
      rulesScanned += 1;
      const selector = ruleMatch[1].trim().toLowerCase();
      const body = ruleMatch[2];
      if (!selector || selector.startsWith('@')) {
        continue;
      }
      if (!htmlExplicitDark && DARK_THEME_SELECTOR_RE.test(selector)) {
        continue;
      }
      // Skip scrollbar pseudo-elements so scrollbar styles never pollute body bg or component radii
      if (/::-webkit-scrollbar|::selection/.test(selector)) {
        continue;
      }

      const isRootPage =
        /(?:^|,|\s)(?:html|body)(?:$|:|\.|,|\[|\s)/.test(selector) &&
        selector.length < 48 &&
        !selector.includes(' ') &&
        !selector.includes('>');
      const isPageWrapper =
        !isRootPage &&
        /(?:^|,|\s)(?:#__next|#root|#app|main|\.home-page(?:-container)?|\.landing-page|\.page-wrapper|\.app-wrapper)(?:$|,|\s)/.test(
          selector
        ) &&
        selector.length < 72;
      const isHeading = /(?:^|,|\s)(?:h1|h2|h3|\.heading|\.title|\.hero-title)(?:$|:|\.|,|\s)/.test(
        selector
      );
      const isButton = /(?:^|,|\s)(?:button|\[type=["']submit["']\]|\.btn|\.button|\.cta|a\.primary)/.test(
        selector
      );
      const isCard = /(?:\.card|\.panel|\.surface|\.box|\.modal|article|header|nav|\binput\b)/.test(
        selector
      );
      const isMutedText = /(?:\.muted|\.subtitle|\.caption|\.meta|\.secondary|small|footer)/.test(
        selector
      );
      const isStatusSelector = SEMANTIC_STATUS_SEL_RE.test(selector);

      const declRe = /([a-z-]+)\s*:\s*([^;]+)(?:;|$)/gi;
      let dm: RegExpExecArray | null;
      while ((dm = declRe.exec(body)) !== null) {
        const prop = dm[1].toLowerCase();
        const rawVal = resolveCssVarValue(dm[2].trim(), cssVars);

        if (prop === 'background-color' || prop === 'background') {
          const col = extractColorFromCssDeclValue(rawVal);
          if (col) {
            const hex = normalizeToHex6(col, '').toLowerCase();
            if (isStatusSelector && /^#[0-9a-f]{6}$/.test(hex)) {
              statusColorHexes.add(hex);
            } else {
              allDetectedColors.add(col, 2);
            }
            if (isRootPage) {
              lastRootBgColor = col;
              bgPool.add(col, Math.round(26 * cascadeBoost));
            } else if (isPageWrapper) {
              lastPageWrapperBgColor = col;
              bgPool.add(col, Math.round(22 * cascadeBoost));
            } else if (isButton && !isStatusSelector) {
              accentPool.add(col, 20);
            } else if (isCard && !isStatusSelector) {
              surfacePool.add(col, 14);
            }
          }
        } else if (prop === 'color') {
          const col = extractColorFromCssDeclValue(rawVal);
          if (col) {
            if (!isStatusSelector) allDetectedColors.add(col, 2);
            if (isRootPage) {
              lastRootFgColor = col;
              fgPool.add(col, Math.round(26 * cascadeBoost));
            } else if (isMutedText) {
              mutedPool.add(col, 14);
            } else if ((selector === 'a' || selector.startsWith('a:')) && !isStatusSelector) {
              accentPool.add(col, 12);
            } else if (isHeading) {
              fgPool.add(col, 12);
            }
          }
        } else if (prop === 'border-color' || prop === 'border') {
          const col = extractColorFromCssDeclValue(rawVal);
          if (col && !isStatusSelector) {
            borderPool.add(col, isCard ? 12 : 6);
          }
        } else if (prop === 'font-family') {
          if (isHeading) pushFont(displayFontCandidates, rawVal, 22);
          else if (isRootPage) {
            pushFont(bodyFontCandidates, rawVal, 22);
            pushFont(displayFontCandidates, rawVal, 10);
          }
        } else if (prop === 'border-radius') {
          const px = parsePxFromLength(rawVal);
          // Skip 1px hairline artifacts and global 0px resets on non-component selectors
          if (px !== null && px <= 32 && px !== 1 && (px > 0 || isCard)) {
            radiusCandidates.push({ px, weight: isButton || isCard ? 12 : 3 });
          }
        }
      }
    }
  }

  // Cascade override boost: the final explicit `body`/`html` or page-wrapper rule in stylesheet order
  // wins over earlier global base rules (e.g. OKX `homePage.css` `body { background: #000 }` over `global.css` `#fff`)
  if (lastRootBgColor) {
    const rootHex = normalizeToHex6(lastRootBgColor, '').toLowerCase();
    const corroborated =
      (lastPageWrapperBgColor &&
        isDarkHexColor(lastPageWrapperBgColor) === isDarkHexColor(rootHex)) ||
      (themeColor && isDarkHexColor(themeColor) === isDarkHexColor(rootHex));
    bgPool.add(lastRootBgColor, corroborated ? 140 : 75);
  }
  if (lastPageWrapperBgColor) {
    bgPool.add(lastPageWrapperBgColor, 60);
  }
  if (lastRootFgColor) {
    fgPool.add(lastRootFgColor, 20);
  }

  // 4. Mine HTML inline styles & Tailwind utility classes (critical for Tailwind/Next.js sites)
  for (const tagSnippet of [htmlTagMatch?.[0], bodyTagMatch?.[0]]) {
    if (!tagSnippet) continue;
    const attrs = parseTagAttributes(tagSnippet);
    if (attrs.style) {
      const bgM = attrs.style.match(/background(?:-color)?\s*:\s*([^;]+)/i);
      if (bgM) bgPool.add(extractColorFromCssDeclValue(bgM[1]), 32);
      const colM = attrs.style.match(/(?:^|;)\s*color\s*:\s*([^;]+)/i);
      if (colM) fgPool.add(extractColorFromCssDeclValue(colM[1]), 28);
    }
    const cls = attrs.class || '';
    for (const token of cls.split(/\s+/)) {
      const bgArbitrary = token.match(/^bg-\[(#[0-9a-f]{3,8})\]$/i);
      if (bgArbitrary) bgPool.add(bgArbitrary[1], 24);
      const bgTw = token.match(/^bg-([a-z]+(?:-\d{2,3})?)$/);
      if (bgTw && TAILWIND_COLOR_MAP[bgTw[1]]) bgPool.add(TAILWIND_COLOR_MAP[bgTw[1]], 22);
      const txtArbitrary = token.match(/^text-\[(#[0-9a-f]{3,8})\]$/i);
      if (txtArbitrary) fgPool.add(txtArbitrary[1], 24);
      const txtTw = token.match(/^text-([a-z]+(?:-\d{2,3})?)$/);
      if (txtTw && TAILWIND_COLOR_MAP[txtTw[1]]) fgPool.add(TAILWIND_COLOR_MAP[txtTw[1]], 20);
    }
  }

  // Sample Tailwind button/card classes across HTML (bounded regex scan)
  const classAttrRe = /\bclass=["']([^"']{1,300})["']/gi;
  let clsMatch: RegExpExecArray | null;
  let clsScanned = 0;
  let twSerifHits = 0;
  let twMonoHits = 0;
  while ((clsMatch = classAttrRe.exec(html)) !== null && clsScanned < 800) {
    clsScanned += 1;
    const cls = clsMatch[1];
    for (const tok of cls.split(/\s+/)) {
      const rMatch = tok.match(/^rounded(?:-(none|sm|md|lg|xl|2xl|3xl))?$/);
      if (rMatch) {
        const key = rMatch[1] || '';
        if (key in TAILWIND_RADIUS_MAP && key !== 'none') {
          radiusCandidates.push({ px: TAILWIND_RADIUS_MAP[key], weight: 3 });
        }
      }
      if (tok === 'font-serif') twSerifHits += 1;
      if (tok === 'font-mono') twMonoHits += 1;
      const bgArb = tok.match(/^bg-\[(#[0-9a-f]{3,8})\]$/i);
      if (bgArb) {
        const info = rgbSaturationAndLuminance(bgArb[1]);
        allDetectedColors.add(bgArb[1], 3);
        if (info.sat >= 0.28) accentPool.add(bgArb[1], 6);
        else surfacePool.add(bgArb[1], 2);
      }
      const bgNamed = tok.match(/^bg-([a-z]+-\d{2,3})$/);
      if (bgNamed && TAILWIND_COLOR_MAP[bgNamed[1]]) {
        const hex = TAILWIND_COLOR_MAP[bgNamed[1]];
        const info = rgbSaturationAndLuminance(hex);
        allDetectedColors.add(hex, 2);
        if (info.sat >= 0.35 && !/^(?:red|rose)-/.test(bgNamed[1])) accentPool.add(hex, 5);
      }
    }
  }

  if (themeColor) {
    const tcInfo = rgbSaturationAndLuminance(themeColor);
    allDetectedColors.add(themeColor, 14);
    if (tcInfo.sat >= 0.25) {
      accentPool.add(themeColor, 18);
    } else {
      // Neutral dark/light theme-color corroborates root canvas polarity strongly
      bgPool.add(themeColor, isDarkHexColor(themeColor) ? 24 : 14);
    }
  }

  // 5. Resolve semantic palette with WCAG contrast guarantees
  const bgEntries = bgPool.entries();
  let bg = bgEntries[0]?.color || (htmlExplicitDark ? '#111113' : '#ffffff');
  if (htmlExplicitDark && !isDarkHexColor(bg) && bgEntries.length === 0) {
    bg = '#111113';
  }
  bg = normalizeToHex6(
    sanitizeCssColor(bg, htmlExplicitDark ? '#111113' : '#ffffff'),
    htmlExplicitDark ? '#111113' : '#ffffff'
  );
  const isDark = isDarkHexColor(bg);
  const bgHex = bg;
  const bgLum = rgbSaturationAndLuminance(bgHex).lum;

  // Surface: distinct neutral close to bg (on dark canvas, prefer subtly lighter elevated surface)
  const defaultSurface = isDark
    ? '#1a1a1e'
    : bgHex === '#ffffff'
      ? '#fafafa'
      : '#ffffff';
  let surface = defaultSurface;
  for (const cand of surfacePool.entries()) {
    const info = rgbSaturationAndLuminance(cand.hex);
    const samePolarity = isDarkHexColor(cand.hex) === isDark;
    const dist = colorDistance(cand.hex, bgHex);
    const validElevation = !isDark || bgLum < 0.02 ? info.lum >= bgLum : true;
    if (samePolarity && info.sat <= 0.24 && dist >= 6 && dist <= 75 && validElevation) {
      surface = cand.hex;
      break;
    }
  }
  surface = normalizeToHex6(sanitizeCssColor(surface, defaultSurface), defaultSurface);

  // Primary ink: highest weight with >= 4.5 contrast against bg
  const defaultFg = isDark ? '#f4f4f5' : '#171717';
  let fg = defaultFg;
  for (const cand of fgPool.entries()) {
    const ratio = computeContrastRatio(cand.hex, bgHex);
    if (ratio !== null && ratio >= 4.5) {
      fg = cand.hex;
      break;
    }
  }
  fg = normalizeToHex6(sanitizeCssColor(fg, defaultFg), defaultFg);
  const fgHex = fg;

  // Muted ink: low-saturation neutral legible on BOTH canvas (--bg) and elevated cards (--surface)
  const defaultMuted = isDark ? '#a1a1aa' : '#5c5c5c';
  const fgContrast = computeContrastRatio(fgHex, bgHex) ?? 15;
  let muted = defaultMuted;
  for (const cand of mutedPool.entries()) {
    const ratioBg = computeContrastRatio(cand.hex, bgHex);
    const ratioSurface = computeContrastRatio(cand.hex, surface);
    const sat = rgbSaturationAndLuminance(cand.hex).sat;
    if (
      ratioBg !== null &&
      ratioBg >= 3.8 &&
      (ratioSurface === null || ratioSurface >= 3.0) &&
      ratioBg < Math.max(fgContrast - 0.8, 12) &&
      sat <= 0.25 &&
      cand.hex !== fgHex &&
      colorDistance(cand.hex, fgHex) >= 24
    ) {
      muted = cand.hex;
      break;
    }
  }
  muted = normalizeToHex6(sanitizeCssColor(muted, defaultMuted), defaultMuted);

  // Brand Accent: prefer explicit non-status chromatic CTA/brand token; preserve intentional monochrome
  // high-contrast sites instead of promoting random error/PnL/diagram CSS colors
  const defaultAccent = isDark ? '#e4e4e7' : '#181715';
  let accent = defaultAccent;
  const chromaticAccents = accentPool
    .entries()
    .filter((c) => {
      if (statusColorHexes.has(c.hex)) return false;
      const info = rgbSaturationAndLuminance(c.hex);
      const distBg = colorDistance(c.hex, bgHex);
      const contrastBg = computeContrastRatio(c.hex, bgHex) ?? 0;
      return info.sat >= 0.24 && distBg >= 40 && contrastBg >= 2.0;
    });
  const topMonoAccent = accentPool
    .entries()
    .find((c) => isNearMonochromeNeutral(c.hex) && (computeContrastRatio(c.hex, bgHex) ?? 0) >= 4.5);

  if (chromaticAccents.length > 0) {
    accent = chromaticAccents[0].hex;
  } else if (topMonoAccent && topMonoAccent.weight >= 20) {
    accent = topMonoAccent.hex;
  } else {
    const fallbackChromatic = allDetectedColors.entries().find((c) => {
      if (statusColorHexes.has(c.hex)) return false;
      const info = rgbSaturationAndLuminance(c.hex);
      const contrastBg = computeContrastRatio(c.hex, bgHex) ?? 0;
      return info.sat >= 0.35 && info.lum >= 0.04 && info.lum <= 0.85 && contrastBg >= 2.1;
    });
    if (fallbackChromatic) {
      accent = fallbackChromatic.hex;
    } else if (topMonoAccent) {
      accent = topMonoAccent.hex;
    }
  }
  accent = normalizeToHex6(sanitizeCssColor(accent, defaultAccent), defaultAccent);
  const accentOn = computeContrastOnColor(accent);

  // Border
  const defaultBorder = isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)';
  let border = defaultBorder;
  for (const cand of borderPool.entries()) {
    const info = rgbSaturationAndLuminance(cand.hex);
    const dist = colorDistance(cand.hex, bgHex);
    if (info.sat <= 0.25 && dist >= 10 && dist <= 110) {
      border = cand.color;
      break;
    }
  }
  border = sanitizeCssColor(border, defaultBorder);

  // 6. Resolve typography stacks
  const topFonts = (list: Array<{ font: string; weight: number }>): string[] => {
    const totals = new Map<string, { label: string; weight: number }>();
    for (const item of list) {
      const k = item.font.toLowerCase();
      const prev = totals.get(k);
      if (prev) prev.weight += item.weight;
      else totals.set(k, { label: item.font, weight: item.weight });
    }
    return Array.from(totals.values())
      .sort((a, b) => b.weight - a.weight)
      .map((x) => x.label);
  };
  const rankedDisplayFonts = topFonts(displayFontCandidates);
  const rankedBodyFonts = topFonts(bodyFontCandidates);
  const detectedFonts = Array.from(new Set([...rankedDisplayFonts, ...rankedBodyFonts])).slice(0, 8);

  const displayRawJoined = rankedDisplayFonts.slice(0, 2).join(', ');
  const bodyRawJoined = rankedBodyFonts.slice(0, 2).join(', ');
  const displayIsSerif = isLikelySerifStack(displayRawJoined) || twSerifHits >= 3;
  const displayIsMono = isLikelyMonoStack(displayRawJoined) || twMonoHits >= 5;
  const bodyIsSerif = isLikelySerifStack(bodyRawJoined);
  const bodyIsMono = isLikelyMonoStack(bodyRawJoined);

  const fontDisplay = buildCjkAwareFontStack(rankedDisplayFonts, displayIsSerif, displayIsMono);
  const fontBody = buildCjkAwareFontStack(
    rankedBodyFonts.length > 0 ? rankedBodyFonts : rankedDisplayFonts,
    bodyIsSerif,
    bodyIsMono
  );

  // 7. Resolve weighted median border radius
  let radiusPx = 8;
  const detectedRadiiPx = Array.from(
    new Set(radiusCandidates.map((r) => Math.round(r.px)))
  )
    .sort((a, b) => a - b)
    .slice(0, 8);
  if (radiusCandidates.length > 0) {
    const sortedR = [...radiusCandidates].sort((a, b) => a.px - b.px);
    const totalW = sortedR.reduce((sum, r) => sum + r.weight, 0);
    let accW = 0;
    for (const item of sortedR) {
      accW += item.weight;
      if (accW >= totalW / 2) {
        radiusPx = normalizeRadiusPx(item.px, undefined);
        break;
      }
    }
  }

  // 8. Derive mood, category, name, description, and tags
  const styleMood: DesignSystemStyleMood = isDark
    ? 'dark'
    : displayIsSerif
      ? 'editorial'
      : radiusPx >= 14
        ? 'soft'
        : radiusPx <= 4
          ? 'bold'
          : 'minimal';

  const contextForCategory = [
    hostname,
    ogSiteName,
    pageTitle,
    metaDescription,
    displayIsSerif ? 'editorial serif' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const inferredCatId = inferDesignSystemCategoryFromText(contextForCategory, 'custom-brand');
  const category =
    (opts.categoryOverride || '').trim().slice(0, 24) ||
    getDesignSystemCategoryMeta(inferredCatId).label;

  const isEn = opts.locale === 'en';
  const name =
    (opts.nameOverride || '').trim().slice(0, 48) ||
    deriveWebsiteName(hostname, ogSiteName, ogTitle || pageTitle, opts.locale);
  const slugHint = hostname
    .replace(/^www\./i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 24) || 'web-site';

  const polarityLabel = isDark
    ? '深色界面'
    : rgbSaturationAndLuminance(bgHex).r - rgbSaturationAndLuminance(bgHex).b >= 5
      ? '暖纸底色'
      : '清爽浅色';
  const radiusLabel = radiusPx <= 4 ? '硬朗小圆角' : radiusPx >= 14 ? '柔和圆润' : '现代适中圆角';
  const fontStyleLabel = displayIsSerif ? '衬线标题' : displayIsMono ? '工程等宽' : '现代无衬线';
  const zhDescription = `提炼自 ${hostname} 的视觉规范：${polarityLabel}、${fontStyleLabel}与${radiusLabel}（主强调色 ${normalizeToHex6(accent, accent)}）。`;
  const description = isEn
    ? localizeDesignSystemDescription(zhDescription, 'en')
    : zhDescription;

  const rawTags = [
    polarityLabel,
    fontStyleLabel,
    radiusLabel,
    hostname.replace(/^www\./i, '').slice(0, 20),
  ];
  const tags = Array.from(
    new Set(isEn ? rawTags.map((t) => formatDesignSystemTag(t, 'en')) : rawTags)
  ).slice(0, 6);

  const tokensCss = buildCustomDesignTokensCss({
    name,
    slug: `custom-${slugHint}`,
    bg,
    surface,
    fg,
    muted,
    border,
    accent,
    accentOn,
    fontDisplay,
    fontBody,
    radius: radiusPx,
    isDark,
  });

  const designMd = buildExtractedDesignMd({
    name,
    sourceUrl: finalUrl,
    hostname,
    category,
    description,
    mood: styleMood,
    bg,
    surface,
    fg,
    muted,
    accent,
    accentOn,
    border,
    radius: radiusPx,
    fontDisplay,
    fontBody,
    detectedFonts,
    isDark,
    locale: opts.locale,
  });

  const detectedColors = allDetectedColors
    .entries()
    .map((c) => c.hex)
    .slice(0, 12);

  return {
    draft: {
      name,
      slugHint,
      category,
      description,
      tags,
      styleMood,
      accentColor: accent,
      bgColor: bg,
      surfaceColor: surface,
      inkColor: fg,
      mutedColor: muted,
      borderColor: border,
      accentOnColor: accentOn,
      radiusPx,
      fontDisplay,
      fontBody,
      tokensCss,
      designMd,
      sourceUrl: finalUrl,
    },
    evidence: {
      sourceUrl,
      finalUrl,
      hostname,
      pageTitle,
      metaDescription,
      themeColor,
      stylesheetsAnalyzed: stylesheets.length,
      cssVarsFound: cssVars.size,
      detectedFonts,
      detectedColors,
      detectedRadiiPx,
      detectedAssets: extractWebsiteBrandAssetsFromHtmlAndCss({
        html: opts.html,
        stylesheets: opts.stylesheets,
        stylesheetEntries: opts.stylesheetEntries,
        baseUrl: finalUrl,
        hostname,
      }),
      llmEnhanced: false,
      captureMode: 'static',
      screenshotAnalyzed: false,
    },
  };
}

// ============================================================================
// Tier 1: Rendered Headless Browser Visual Telemetry Analyzer
// ============================================================================

export interface AnalyzedRenderedWebsiteResult extends AnalyzeWebsiteSignalsResult {
  visualFactsForLlm: string[];
  allowedAccentGroundTruthHexes: string[];
  inferredCategoryId: string;
}

function isRedDangerHue(hex: string): boolean {
  const { r, g, b, sat } = rgbSaturationAndLuminance(hex);
  return sat >= 0.55 && r >= 200 && g <= 90 && b <= 115;
}

/**
 * Converts real headless-browser DOM computed styles + viewport canvas coverage + screenshot
 * flat-fill pixel statistics into an accurate, contrast-verified design system draft.
 */
export function analyzeRenderedWebsiteCapture(opts: {
  sourceUrl: string;
  capture: RenderedWebsiteCapture;
  nameOverride?: string;
  categoryOverride?: string;
  locale?: UiLocale;
}): AnalyzedRenderedWebsiteResult {
  const { sourceUrl, capture } = opts;
  const finalUrl = capture.finalUrl;
  const parsedUrl = new URL(finalUrl);
  const hostname = parsedUrl.hostname.toLowerCase();

  // 1. Canvas background: viewport grid coverage + screenshot pixel verification + page canvas
  // Also extract semantic `:root` CSS vars as fallback for minimal/token-only pages that declare
  // `--bg`/`--surface`/`--fg`/`--radius` without explicitly painting `body { background: ... }`.
  let rootVarBg: string | null = null;
  let rootVarSurface: string | null = null;
  let rootVarFg: string | null = null;
  let rootVarMuted: string | null = null;
  let rootVarRadius: number | null = null;
  const resolvedRootVars = capture.resolvedCssVars || {};
  const hasBrowserMutedFg = Boolean(
    resolvedRootVars['--muted-foreground'] || resolvedRootVars['--color-muted-foreground']
  );
  const isBrowserShadcnVars = Boolean(
    (resolvedRootVars['--primary'] || resolvedRootVars['--color-primary']) &&
      (resolvedRootVars['--primary-foreground'] ||
        resolvedRootVars['--color-primary-foreground'] ||
        resolvedRootVars['--accent-foreground'] ||
        resolvedRootVars['--color-accent-foreground'] ||
        hasBrowserMutedFg ||
        resolvedRootVars['--card-foreground'] ||
        resolvedRootVars['--popover'])
  );
  for (const [varName, rawVal] of Object.entries(resolvedRootVars)) {
    if (SEMANTIC_STATUS_VAR_RE.test(varName)) continue;
    const col = extractColorFromCssDeclValue(rawVal);
    if (col) {
      const hex = normalizeToHex6(col, '').toLowerCase();
      if (/^#[0-9a-f]{6}$/.test(hex)) {
        if (
          !rootVarBg &&
          (/^--(?:bg|background|page-bg|canvas|bg-primary|color-bg|color-background|background-color|surface-canvas|bg-canvas)$/.test(
            varName
          ) ||
            /(?:^|-)(?:page|root|body|canvas)-?bg(?:$|-)/.test(varName))
        ) {
          rootVarBg = hex;
        } else if (
          !rootVarSurface &&
          /^--(?:surface|card|panel|popover|bg-secondary|bg-subtle|bg-elevated|surface-1|color-surface)$/.test(
            varName
          )
        ) {
          rootVarSurface = hex;
        } else if (
          !rootVarFg &&
          /^--(?:fg|foreground|ink|text|text-primary|color-text|color-fg|fg-primary)$/.test(varName)
        ) {
          rootVarFg = hex;
        } else if (
          !rootVarMuted &&
          !(hasBrowserMutedFg && (varName === '--muted' || varName === '--color-muted')) &&
          /^--(?:muted|muted-foreground|color-muted-foreground|fg-2|text-secondary|text-muted|color-muted|subtle-text)$/.test(
            varName
          )
        ) {
          rootVarMuted = hex;
        }
      }
    }
    if (
      rootVarRadius === null &&
      /^--(?:radius|radius-md|border-radius)$/.test(varName)
    ) {
      const px = parsePxFromLength(rawVal);
      if (px !== null && px >= 0 && px <= 32) {
        rootVarRadius = px;
      }
    }
  }

  const vpTop = capture.viewportCanvas[0];
  const vpTotalW = capture.viewportCanvas.reduce((s, c) => s + c.weight, 0) || 1;
  const vpTopShare = vpTop ? vpTop.weight / vpTotalW : 0;
  const shotStats = capture.screenshotStats || null;
  const hasExplicitPaintedCanvas = Boolean(
    capture.bodyBgHex || capture.htmlTagBgHex || capture.pageCanvas.length > 0
  );

  let rawBg =
    !hasExplicitPaintedCanvas && rootVarBg
      ? rootVarBg
      : (vpTop && vpTopShare >= 0.42 ? vpTop.hex : null) ||
        capture.pageCanvas[0]?.hex ||
        (shotStats && shotStats.dominantBgRatio >= 0.35 ? shotStats.dominantBgHex : null) ||
        capture.bodyBgHex ||
        capture.htmlTagBgHex ||
        rootVarBg ||
        '#ffffff';

  // Cross-check with real screenshot pixels & full-page sections when DOM viewport grid appears skewed
  if (shotStats && shotStats.dominantBgRatio >= 0.55) {
    const domDark = isDarkHexColor(rawBg);
    const shotClearlyDark = shotStats.darkRatio >= 0.72 && shotStats.lightRatio <= 0.18;
    const shotClearlyLight = shotStats.lightRatio >= 0.72 && shotStats.darkRatio <= 0.18;
    if (hasExplicitPaintedCanvas && ((shotClearlyDark && !domDark) || (shotClearlyLight && domDark))) {
      rawBg = shotStats.dominantBgHex;
    } else if (
      capture.pageCanvas[0]?.hex &&
      colorDistance(rawBg, capture.pageCanvas[0].hex) > 30 &&
      colorDistance(capture.pageCanvas[0].hex, shotStats.dominantBgHex) <= 25
    ) {
      // Hero backdrop/overlay disagreed with BOTH the real rendered screenshot AND full-page sections
      rawBg = capture.pageCanvas[0].hex;
    }
  }

  const bg = normalizeToHex6(sanitizeCssColor(rawBg, '#ffffff'), '#ffffff');
  const bgHex = bg.toLowerCase();
  const isDark = isDarkHexColor(bgHex);
  const bgLum = rgbSaturationAndLuminance(bgHex).lum;

  // 2. Surface layer: distinct same-polarity neutral surface (prefer elevated lighter charcoal on dark)
  const defaultSurface = isDark
    ? '#18181c'
    : bgHex === '#ffffff'
      ? '#f7f7f8'
      : '#ffffff';
  let surface = defaultSurface;
  const surfaceCandidates: Array<{ hex: string; weight: number }> = [
    ...capture.surfaces.map((s) => ({ hex: s.hex.toLowerCase(), weight: s.weight * 2 })),
    ...(rootVarSurface ? [{ hex: rootVarSurface, weight: 15 }] : []),
    ...(shotStats?.flatNeutralColors || [])
      .filter((n) => n.ratio >= 0.015)
      .map((n) => ({ hex: n.hex.toLowerCase(), weight: n.ratio * 40 })),
  ];
  for (const cand of surfaceCandidates) {
    const info = rgbSaturationAndLuminance(cand.hex);
    const samePolarity = isDarkHexColor(cand.hex) === isDark;
    const dist = colorDistance(cand.hex, bgHex);
    const validElevation = isDark && bgLum < 0.025 ? info.lum > bgLum : true;
    if (samePolarity && info.sat <= 0.24 && dist >= 6 && dist <= 72 && validElevation) {
      surface = cand.hex;
      break;
    }
  }
  surface = normalizeToHex6(sanitizeCssColor(surface, defaultSurface), defaultSurface);

  // 3. Primary text ink (headings have strong priority; prefer crisp high-contrast ink >= 9.0 over muted grays)
  const defaultFg = isDark ? '#f4f4f5' : '#171717';
  const fgPool = createColorPool();
  for (const h of capture.headingColors) fgPool.add(h.hex, h.weight * 2.5);
  for (const b of capture.bodyTextColors) fgPool.add(b.hex, b.weight);
  if (capture.bodyColorHex) fgPool.add(capture.bodyColorHex, 8);
  if (rootVarFg) fgPool.add(rootVarFg, hasExplicitPaintedCanvas ? 10 : 40);

  const fgEntries = fgPool.entries();
  const crispFg = fgEntries.find((cand) => {
    const ratio = computeContrastRatio(cand.hex, bgHex);
    const sat = rgbSaturationAndLuminance(cand.hex).sat;
    return ratio !== null && ratio >= 9.0 && sat <= 0.3;
  });
  let fg = defaultFg;
  if (crispFg) {
    fg = crispFg.hex;
  } else {
    for (const cand of fgEntries) {
      const ratio = computeContrastRatio(cand.hex, bgHex);
      if (ratio !== null && ratio >= 4.5) {
        fg = cand.hex;
        break;
      }
    }
  }
  fg = normalizeToHex6(sanitizeCssColor(fg, defaultFg), defaultFg);
  const fgHex = fg.toLowerCase();
  const fgContrast = computeContrastRatio(fgHex, bgHex) ?? 15;

  // 4. Muted text ink (strictly low-saturation neutral legible on BOTH canvas --bg and elevated --surface)
  const defaultMuted = isDark ? '#a1a1aa' : '#5c5c5c';
  const mutedCandidates = [
    ...capture.mutedTextColors,
    ...capture.bodyTextColors,
    ...(rootVarMuted ? [{ hex: rootVarMuted, weight: 10 }] : []),
  ];
  let muted = defaultMuted;
  for (const cand of mutedCandidates) {
    const hex = cand.hex.toLowerCase();
    const ratioBg = computeContrastRatio(hex, bgHex);
    const ratioSurface = computeContrastRatio(hex, surface);
    const sat = rgbSaturationAndLuminance(hex).sat;
    if (
      ratioBg !== null &&
      ratioBg >= 3.8 &&
      (ratioSurface === null || ratioSurface >= 3.0) &&
      ratioBg < Math.max(fgContrast - 0.8, 12) &&
      sat <= 0.25 &&
      hex !== fgHex &&
      colorDistance(hex, fgHex) >= 24
    ) {
      muted = hex;
      break;
    }
  }
  muted = normalizeToHex6(sanitizeCssColor(muted, defaultMuted), defaultMuted);

  // 5. Border color (prefer actual rendered hairline borders, preserving subtle rgba opacity)
  const defaultBorder = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.09)';
  let border = defaultBorder;
  for (const cand of capture.borders) {
    const info = rgbSaturationAndLuminance(cand.hex);
    const dist = colorDistance(cand.hex, bgHex);
    if (info.sat <= 0.25 && dist >= 10 && dist <= 130) {
      border = cand.rgba || cand.hex;
      break;
    }
  }
  border = sanitizeCssColor(border, defaultBorder);

  // 6. Brand Accent: strictly grounded in rendered CTAs -> visible FABs/chromatic links/flat UI pixels -> monochrome CTA
  const ctaChromaticPool = createColorPool();
  const secondaryChromaticPool = createColorPool();
  const monoCtaPool = createColorPool();
  const detectedPool = createColorPool();

  detectedPool.add(bgHex, 25);
  detectedPool.add(surface, 18);
  detectedPool.add(fgHex, 20);
  detectedPool.add(muted, 12);

  for (const el of capture.interactive) {
    const foldMul = el.aboveFold ? 2.4 : 1.0;
    const sizeBoost = Math.min(2.0, Math.max(0.7, (el.width * el.height) / 5000));
    const negPenalty = el.isStatusOrNegative ? 0.1 : 1.0;

    if (el.isButtonLike) {
      const fills = [
        ...(el.bgHex && el.bgAlpha >= 0.45 ? [el.bgHex] : []),
        ...el.gradientColors.slice(0, 2),
      ];
      for (const fill of fills) {
        const hex = fill.toLowerCase();
        const info = rgbSaturationAndLuminance(hex);
        const distBg = colorDistance(hex, bgHex);
        const contrastBg = computeContrastRatio(hex, bgHex) ?? 0;
        if (distBg < 24) continue;
        detectedPool.add(hex, 12 * foldMul);

        if (info.sat >= 0.25 && distBg >= 38 && contrastBg >= 2.0 && !el.isStatusOrNegative) {
          ctaChromaticPool.add(hex, (el.isFab ? 26 : 36) * foldMul * sizeBoost);
        } else if (isNearMonochromeNeutral(hex) && contrastBg >= 4.5 && !el.isStatusOrNegative) {
          monoCtaPool.add(hex, 28 * foldMul * sizeBoost);
        }
      }
      // Outlined chromatic button (e.g. transparent bg + chromatic text/border)
      if (!el.bgHex && el.colorHex && !el.isStatusOrNegative) {
        const hex = el.colorHex.toLowerCase();
        const info = rgbSaturationAndLuminance(hex);
        const contrastBg = computeContrastRatio(hex, bgHex) ?? 0;
        if (info.sat >= 0.32 && contrastBg >= 2.5) {
          secondaryChromaticPool.add(hex, 14 * foldMul * negPenalty);
          detectedPool.add(hex, 8);
        }
      }
    } else if (el.colorHex && !el.isStatusOrNegative) {
      // Chromatic text link (e.g. Apple #0071e3 blue links)
      const hex = el.colorHex.toLowerCase();
      const info = rgbSaturationAndLuminance(hex);
      const contrastBg = computeContrastRatio(hex, bgHex) ?? 0;
      if (info.sat >= 0.35 && contrastBg >= 2.5) {
        secondaryChromaticPool.add(hex, 12 * foldMul);
        detectedPool.add(hex, 8);
      }
    }
  }

  // Visible DOM chromatic UI fills (non-button FABs, accent badges, pills)
  for (const ch of capture.chromaticElements) {
    if (ch.isStatusOrNegative) continue;
    const hex = ch.hex.toLowerCase();
    const info = rgbSaturationAndLuminance(hex);
    const distBg = colorDistance(hex, bgHex);
    const contrastBg = computeContrastRatio(hex, bgHex) ?? 0;
    if (info.sat >= 0.28 && distBg >= 38 && contrastBg >= 2.0) {
      detectedPool.add(hex, ch.weight * 0.5);
      if (ch.isFab || ch.isInteractive) {
        ctaChromaticPool.add(hex, ch.weight * (ch.isFab ? 1.5 : 1.0));
      } else {
        secondaryChromaticPool.add(hex, ch.weight * 0.6);
      }
    }
  }

  // Cross-check active resolved CSS brand/accent tokens (strictly ignoring status/loss/red/green tokens & Shadcn hover-surface `--accent`)
  const resolvedBrandVarHexes: string[] = [];
  for (const [varName, rawVal] of Object.entries(resolvedRootVars)) {
    if (SEMANTIC_STATUS_VAR_RE.test(varName)) continue;
    if (isBrowserShadcnVars && (varName === '--accent' || varName === '--color-accent')) continue;
    if (
      /^--(?:accent|primary|brand|color-accent|color-primary|color-brand|brand-primary|cta-bg|accent-primary)$/.test(
        varName
      ) ||
      (/(?:accent|brand|primary)/.test(varName) &&
        !/(?:bg|background|surface|text|fg|ink|muted|border|hover|soft|subtle|foreground|on|gray|grey|neutral)/.test(
          varName
        ))
    ) {
      const col = extractColorFromCssDeclValue(rawVal);
      if (col) {
        const hex = normalizeToHex6(col, '').toLowerCase();
        if (/^#[0-9a-f]{6}$/.test(hex)) {
          const info = rgbSaturationAndLuminance(hex);
          const contrastBg = computeContrastRatio(hex, bgHex) ?? 0;
          if (info.sat >= 0.28 && contrastBg >= 2.0) {
            resolvedBrandVarHexes.push(hex);
            detectedPool.add(hex, 10);
          }
        }
      }
    }
  }

  // Cross-check flat-fill UI accent pixels from real rendered viewport screenshot (e.g. OKX neon lime #cbfc5c)
  const screenshotAccentCandidates: Array<{ hex: string; ratio: number }> = [];
  if (shotStats) {
    for (const acc of shotStats.flatAccentColors) {
      const hex = acc.hex.toLowerCase();
      const contrastBg = computeContrastRatio(hex, bgHex) ?? 0;
      const distBg = colorDistance(hex, bgHex);
      if (acc.sat < 0.34 || distBg < 45 || contrastBg < 2.2) continue;
      if (acc.ratio < 0.0012 || acc.ratio > 0.22) continue;
      detectedPool.add(hex, Math.round(acc.ratio * 1500));
      screenshotAccentCandidates.push({ hex, ratio: acc.ratio });
    }
  }

  const defaultAccent = isDark ? '#e4e4e7' : '#181715';
  let accent = defaultAccent;
  const topCtaChromatic = ctaChromaticPool.entries()[0];
  const topSecondaryChromatic = secondaryChromaticPool.entries()[0];
  const topMonoCta = monoCtaPool.entries()[0];

  if (topCtaChromatic) {
    accent = topCtaChromatic.hex;
  } else {
    // Check clean flat-fill UI accent from viewport screenshot (e.g. OKX neon lime FAB + phone buttons on 90% black canvas)
    const cleanShotAccent = screenshotAccentCandidates.find((cand) => {
      // Avoid tiny uncorroborated pure-red illustration/logo dots (e.g. YouTube play icon on Notion)
      const corroboratedByDom =
        secondaryChromaticPool.entries().some((d) => colorDistance(d.hex, cand.hex) <= 65) ||
        resolvedBrandVarHexes.some((h) => colorDistance(h, cand.hex) <= 65);
      if (corroboratedByDom) return true;
      // On clean high-dominance canvases (>= 75% flat bg) with 1–2 crisp flat non-red UI accent clusters (like OKX #cbfc5c)
      const cleanCanvas =
        Boolean(shotStats && shotStats.dominantBgRatio >= 0.75) &&
        screenshotAccentCandidates.length <= 2 &&
        cand.ratio >= 0.002 &&
        !isRedDangerHue(cand.hex);
      return cleanCanvas;
    });

    if (cleanShotAccent) {
      accent = cleanShotAccent.hex;
    } else if (topSecondaryChromatic && topSecondaryChromatic.weight >= 24 && !topMonoCta) {
      accent = topSecondaryChromatic.hex;
    } else if (topMonoCta) {
      // Intentional monochrome high-contrast brand (e.g. Vercel #171717, Notion #000000, Raycast #e6e6e6)
      accent = topMonoCta.hex;
    } else if (topSecondaryChromatic) {
      accent = topSecondaryChromatic.hex;
    } else if (resolvedBrandVarHexes.length > 0) {
      accent = resolvedBrandVarHexes[0];
    }
  }

  accent = normalizeToHex6(sanitizeCssColor(accent, defaultAccent), defaultAccent);
  const accentOn = computeContrastOnColor(accent);
  detectedPool.add(accent, 30);

  // 7. Fonts: strictly from ACTUAL rendered readable headings & body text
  const displayFontCandidates: Array<{ font: string; weight: number }> = [];
  const bodyFontCandidates: Array<{ font: string; weight: number }> = [];

  for (const f of capture.fonts) {
    const cleaned = cleanFontFamilyList(f.family);
    const boost = f.loaded ? 2.5 : 1.0;
    for (const fam of cleaned) {
      if (f.role === 'display') displayFontCandidates.push({ font: fam, weight: f.weight * boost });
      else bodyFontCandidates.push({ font: fam, weight: f.weight * boost });
    }
  }

  if (displayFontCandidates.length === 0 && bodyFontCandidates.length === 0) {
    for (const lf of capture.loadedFontFamilies) {
      for (const fam of cleanFontFamilyList(lf)) {
        displayFontCandidates.push({ font: fam, weight: 4 });
        bodyFontCandidates.push({ font: fam, weight: 4 });
      }
    }
  }

  const rankFonts = (list: Array<{ font: string; weight: number }>): string[] => {
    const map = new Map<string, { label: string; weight: number }>();
    for (const item of list) {
      const k = item.font.toLowerCase();
      const prev = map.get(k);
      if (prev) prev.weight += item.weight;
      else map.set(k, { label: item.font, weight: item.weight });
    }
    return Array.from(map.values())
      .sort((a, b) => b.weight - a.weight)
      .map((x) => x.label);
  };

  const rankedDisplayFonts = rankFonts(displayFontCandidates);
  const rankedBodyFonts = rankFonts(bodyFontCandidates);
  const detectedFonts = Array.from(new Set([...rankedDisplayFonts, ...rankedBodyFonts])).slice(0, 8);

  const displayRawJoined = rankedDisplayFonts.slice(0, 2).join(', ');
  const bodyRawJoined = rankedBodyFonts.slice(0, 2).join(', ');
  const displayIsSerif = isLikelySerifStack(displayRawJoined);
  const displayIsMono = isLikelyMonoStack(displayRawJoined);
  const bodyIsSerif = isLikelySerifStack(bodyRawJoined);
  const bodyIsMono = isLikelyMonoStack(bodyRawJoined);

  const fontDisplay = buildCjkAwareFontStack(
    rankedDisplayFonts.length > 0 ? rankedDisplayFonts : rankedBodyFonts,
    displayIsSerif,
    displayIsMono
  );
  const fontBody = buildCjkAwareFontStack(
    rankedBodyFonts.length > 0 ? rankedBodyFonts : rankedDisplayFonts,
    bodyIsSerif,
    bodyIsMono
  );

  // 8. Border radius: weighted median of visibly painted non-pill component radii (fallback to :root --radius)
  const nonPillRadii = capture.radii.filter((r) => !r.isPill && r.px >= 0 && r.px <= 28);
  const pillDominant = capture.pillButtonCount > capture.nonPillButtonCount && capture.pillButtonCount >= 2;
  let radiusPx = rootVarRadius !== null ? normalizeRadiusPx(rootVarRadius, undefined) : pillDominant ? 10 : 8;
  if (nonPillRadii.length > 0) {
    const sortedR = [...nonPillRadii].sort((a, b) => a.px - b.px);
    const totalW = sortedR.reduce((s, r) => s + r.weight, 0);
    let accW = 0;
    for (const item of sortedR) {
      accW += item.weight;
      if (accW >= totalW / 2) {
        radiusPx = normalizeRadiusPx(item.px, undefined);
        break;
      }
    }
    // If buttons are strongly pill-shaped while a single input had 4-5px, balance card radius slightly
    if (pillDominant && nonPillRadii.length <= 2 && radiusPx < 8) {
      radiusPx = 8;
    }
  }
  const detectedRadiiPx = Array.from(
    new Set([
      ...nonPillRadii.map((r) => Math.round(r.px)),
      ...(rootVarRadius !== null ? [Math.round(rootVarRadius)] : []),
    ])
  )
    .sort((a, b) => a - b)
    .slice(0, 8);

  // 9. Mood, category, name, description, tags
  const styleMood: DesignSystemStyleMood = isDark
    ? 'dark'
    : displayIsSerif
      ? 'editorial'
      : radiusPx >= 14
        ? 'soft'
        : radiusPx <= 4
          ? 'bold'
          : 'minimal';

  const contextForCategory = [
    hostname,
    capture.ogSiteName,
    capture.pageTitle,
    capture.metaDescription,
    displayIsSerif ? 'editorial serif' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const inferredCatId = inferDesignSystemCategoryFromText(contextForCategory, 'custom-brand');
  const category =
    (opts.categoryOverride || '').trim().slice(0, 24) ||
    getDesignSystemCategoryMeta(inferredCatId).label;

  const isEn = opts.locale === 'en';
  const name =
    (opts.nameOverride || '').trim().slice(0, 48) ||
    deriveWebsiteName(
      hostname,
      capture.ogSiteName,
      capture.ogTitle || capture.pageTitle,
      opts.locale
    );
  const slugHint =
    hostname
      .replace(/^www\./i, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 24) || 'web-site';

  const polarityLabel = isDark
    ? '深色界面'
    : rgbSaturationAndLuminance(bgHex).r - rgbSaturationAndLuminance(bgHex).b >= 5
      ? '暖纸底色'
      : '清爽浅色';
  const radiusLabel = pillDominant
    ? '胶囊按钮与现代圆角'
    : radiusPx <= 4
      ? '硬朗小圆角'
      : radiusPx >= 14
        ? '柔和圆润'
        : '现代适中圆角';
  const fontStyleLabel = displayIsSerif ? '衬线标题' : displayIsMono ? '工程等宽' : '现代无衬线';
  const zhDescription = `基于真实浏览器渲染提炼自 ${hostname} 的视觉规范：${polarityLabel}、${fontStyleLabel}与${radiusLabel}（主强调色 ${normalizeToHex6(accent, accent)}）。`;
  const description = isEn
    ? localizeDesignSystemDescription(zhDescription, 'en')
    : zhDescription;

  const rawTags = [
    polarityLabel,
    fontStyleLabel,
    pillDominant ? '胶囊按钮' : radiusLabel,
    hostname.replace(/^www\./i, '').slice(0, 20),
  ];
  const tags = Array.from(
    new Set(isEn ? rawTags.map((t) => formatDesignSystemTag(t, 'en')) : rawTags)
  ).slice(0, 6);

  const tokensCss = buildCustomDesignTokensCss({
    name,
    slug: `custom-${slugHint}`,
    bg,
    surface,
    fg,
    muted,
    border,
    accent,
    accentOn,
    fontDisplay,
    fontBody,
    radius: radiusPx,
    isDark,
  });

  let designMd = buildExtractedDesignMd({
    name,
    sourceUrl: finalUrl,
    hostname,
    category,
    description,
    mood: styleMood,
    bg,
    surface,
    fg,
    muted,
    accent,
    accentOn,
    border,
    radius: radiusPx,
    fontDisplay,
    fontBody,
    detectedFonts,
    isDark,
    locale: opts.locale,
  });
  if (pillDominant) {
    designMd = isEn
      ? designMd.replace(
          /- \*\*Default Radius/,
          `- **Button Geometry**: Primary CTAs favor full-pill geometry (\`9999px\`), while forms and cards maintain standard border radii.\n- **Default Radius`
        )
      : designMd.replace(
          /- \*\*标准圆角/,
          `- **按钮几何**：主操作 CTA 倾向全圆角胶囊形态（\`9999px\`），表单与卡片保持标准圆角秩序。\n- **标准圆角`
        );
  }

  const detectedColors = detectedPool
    .entries()
    .map((c) => c.hex)
    .slice(0, 12);

  const topCtasDesc = capture.interactive
    .filter((i) => i.isButtonLike && (i.bgHex || i.gradientColors.length > 0))
    .slice(0, 5)
    .map(
      (i) =>
        `「${i.text || i.tag}」(bg=${i.bgHex || i.gradientColors[0]}, text=${i.colorHex || '?'}, radius=${i.isPill ? 'pill' : `${i.radiusPx}px`})`
    );

  const visualFactsForLlm = [
    `- 采集方式：真实无头浏览器渲染 (${capture.browserName} @ 1440×900)${shotStats ? ` + 首屏像素分布校准（深色像素 ${Math.round(shotStats.darkRatio * 100)}%，浅色像素 ${Math.round(shotStats.lightRatio * 100)}%）` : ''}`,
    `- 实测首屏主画布色：${bg}（视口占比约 ${Math.round(vpTopShare * 100)}%，明暗极性：${isDark ? '深色 Dark' : '浅色 Light'}）`,
    `- 实测表面层与文字层级：surface=${surface}, fg=${fg}, muted=${muted}, border=${border}`,
    `- 实测核心主强调色：${accent}（按钮前景色 ${accentOn}）`,
    ...(topCtasDesc.length > 0 ? [`- 实测首屏按钮/CTA 样本：${topCtasDesc.join('；')}`] : []),
    ...(shotStats && shotStats.flatAccentColors.length > 0
      ? [
          `- 实测首屏高亮 UI 色彩：${shotStats.flatAccentColors
            .slice(0, 4)
            .map((a) => `${a.hex} (${(a.ratio * 100).toFixed(2)}%)`)
            .join(', ')}`,
        ]
      : []),
    `- 实测已渲染字体：${detectedFonts.join(', ') || '系统默认无衬线'}`,
    `- 实测组件圆角：标准 ${radiusPx}px${pillDominant ? '（主按钮呈胶囊圆角）' : ''}`,
    `- 领域分类推断：${category}`,
  ];

  const allowedAccentGroundTruthHexes = Array.from(
    new Set([
      accent.toLowerCase(),
      ...detectedColors.map((h) => h.toLowerCase()),
      ...ctaChromaticPool.entries().map((c) => c.hex.toLowerCase()),
      ...secondaryChromaticPool.entries().map((c) => c.hex.toLowerCase()),
      ...monoCtaPool.entries().map((c) => c.hex.toLowerCase()),
      ...screenshotAccentCandidates.map((c) => c.hex.toLowerCase()),
      ...resolvedBrandVarHexes.map((h) => h.toLowerCase()),
    ])
  );

  return {
    draft: {
      name,
      slugHint,
      category,
      description,
      tags,
      styleMood,
      accentColor: accent,
      bgColor: bg,
      surfaceColor: surface,
      inkColor: fg,
      mutedColor: muted,
      borderColor: border,
      accentOnColor: accentOn,
      radiusPx,
      fontDisplay,
      fontBody,
      tokensCss,
      designMd,
      sourceUrl: finalUrl,
    },
    evidence: {
      sourceUrl,
      finalUrl,
      hostname,
      pageTitle: capture.pageTitle,
      metaDescription: capture.metaDescription,
      themeColor: capture.themeColor,
      stylesheetsAnalyzed: capture.stylesheetsCount,
      cssVarsFound: capture.cssVarsCount,
      detectedFonts,
      detectedColors,
      detectedRadiiPx,
      detectedAssets: (() => {
        const { logoSvg, icons } = classifyAndSanitizeDetectedSvgs(
          capture.domSvgs || [],
          hostname
        );
        const webFonts: WebsiteDetectedWebFontAsset[] = (capture.fontFaceDecls || [])
          .slice(0, 6)
          .map((f) => ({
            family: f.family,
            url: f.url,
            format: f.url.match(/\.(woff2|woff|ttf|otf)(?:$|\?)/i)?.[1]?.toLowerCase() || 'woff2',
          }));
        return {
          ...(logoSvg ? { logoSvg } : {}),
          icons,
          webFonts,
        };
      })(),
      llmEnhanced: false,
      captureMode: 'browser',
      screenshotAnalyzed: Boolean(shotStats),
    },
    visualFactsForLlm,
    allowedAccentGroundTruthHexes,
    inferredCategoryId: inferredCatId,
  };
}

/**
 * Applies optional LLM visual synthesis output ON TOP of measured ground truth with strict
 * visual fidelity guardrails:
 * - Never allows the LLM to invert measured dark/light polarity
 * - In browser-rendered mode, locks canvas `bg` close to real rendered viewport pixels and
 *   rejects hallucinated accent colors absent from the rendered page
 * - Preserves strong domain category matches against degradation to generic buckets
 */
const CANONICAL_CATEGORY_LABELS = new Set(DESIGN_SYSTEM_CATEGORIES.map((c) => c.label));

function llmTextContradictsPolarity(text: string, isDark: boolean): boolean {
  const t = text.trim();
  if (!t) return false;
  if (isDark) {
    const claimsLight = /纯白|锐白|白底|浅白|亮白|浅色界面|洁白底|清爽浅色|white\s+canvas|light\s+mode/i.test(t);
    const mentionsDark = /纯黑|深黑|暗黑|深色|黑底|黑曜|曜石|dark|obsidian|black/i.test(t);
    return claimsLight && !mentionsDark;
  }
  const claimsDark = /纯黑|暗黑|深黑|黑底|黑曜|深色界面|dark\s+mode|black\s+canvas/i.test(t);
  const mentionsLight = /纯白|白底|浅色|暖纸|明亮|清爽|light|white|paper/i.test(t);
  return claimsDark && !mentionsLight;
}

export function applyGroundedLlmWebsiteSynthesis(opts: {
  rawText: string;
  draft: WebsiteDesignExtractionDraft;
  evidence: WebsiteDesignExtractionEvidence;
  inputNameOverride?: string;
  inputCategoryOverride?: string;
  allowedAccentGroundTruthHexes?: string[];
  inferredCategoryId?: string;
}): WebsiteDesignExtractionDraft | null {
  const { rawText, draft, evidence } = opts;
  const jsonMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (!jsonMatch) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonMatch[1].trim()) as Record<string, unknown>;
  } catch {
    return null;
  }

  const isBrowserGrounded = evidence.captureMode === 'browser';
  const baseIsDark = isDarkHexColor(draft.bgColor);

  // 1. Canvas bg guardrail: NEVER invert polarity; in browser mode, keep strictly near measured canvas
  const candBg = normalizeToHex6(
    sanitizeCssColor(typeof parsed.bg === 'string' ? parsed.bg : undefined, draft.bgColor),
    draft.bgColor
  );
  const bgPolarityChanged = isDarkHexColor(candBg) !== baseIsDark;
  const bgDriftedTooFar = isBrowserGrounded && colorDistance(candBg, draft.bgColor) > 36;
  const nextBg = bgPolarityChanged || bgDriftedTooFar ? draft.bgColor : candBg;
  const nextIsDark = isDarkHexColor(nextBg);

  // 2. Primary foreground ink guardrail (WCAG AA >= 4.5)
  const candFg = normalizeToHex6(
    sanitizeCssColor(typeof parsed.fg === 'string' ? parsed.fg : undefined, draft.inkColor),
    nextIsDark ? '#f4f4f5' : '#171717'
  );
  const fgContrast = computeContrastRatio(candFg, nextBg) ?? 0;
  const nextFg = fgContrast >= 4.5 ? candFg : draft.inkColor;

  // 3. Surface guardrail (same polarity, subtle elevation near bg)
  const defaultNextSurface = nextIsDark
    ? '#18181c'
    : nextBg.toLowerCase() === '#ffffff'
      ? '#f7f7f8'
      : '#ffffff';
  const candSurface = normalizeToHex6(
    sanitizeCssColor(
      typeof parsed.surface === 'string' ? parsed.surface : undefined,
      draft.surfaceColor
    ),
    defaultNextSurface
  );
  const surfDist = colorDistance(candSurface, nextBg);
  const nextSurface =
    isDarkHexColor(candSurface) === nextIsDark &&
    rgbSaturationAndLuminance(candSurface).sat <= 0.24 &&
    surfDist >= 5 &&
    surfDist <= 80
      ? candSurface
      : draft.surfaceColor;

  // 4. Muted ink guardrail (low-saturation neutral legible on BOTH canvas and elevated cards)
  const defaultNextMuted = nextIsDark ? '#a1a1aa' : '#5c5c5c';
  const candMuted = normalizeToHex6(
    sanitizeCssColor(
      typeof parsed.muted === 'string' ? parsed.muted : undefined,
      draft.mutedColor
    ),
    defaultNextMuted
  );
  const candMutedBgRatio = computeContrastRatio(candMuted, nextBg) ?? 0;
  const candMutedSurfRatio = computeContrastRatio(candMuted, nextSurface) ?? 0;
  const candMutedSat = rgbSaturationAndLuminance(candMuted).sat;
  const nextMuted =
    candMutedBgRatio >= 3.5 &&
    candMutedSurfRatio >= 3.0 &&
    candMutedSat <= 0.28 &&
    colorDistance(candMuted, nextFg) >= 24
      ? candMuted
      : draft.mutedColor || defaultNextMuted;

  // 5. Accent guardrail: in browser mode, MUST be grounded near an actually measured page color/CTA/accent
  const candAccent = normalizeToHex6(
    sanitizeCssColor(
      typeof parsed.accent === 'string' ? parsed.accent : undefined,
      draft.accentColor
    ),
    draft.accentColor
  );
  const accentContrastOk = (computeContrastRatio(candAccent, nextBg) ?? 0) >= 1.8;
  const allowedHexes = opts.allowedAccentGroundTruthHexes || [
    draft.accentColor,
    ...evidence.detectedColors,
  ];
  const accentGrounded =
    !isBrowserGrounded ||
    allowedHexes.some((h) => colorDistance(candAccent, h) <= 48);
  const nextAccent = accentContrastOk && accentGrounded ? candAccent : draft.accentColor;
  const nextAccentOn = computeContrastOnColor(nextAccent);

  const nextBorder = draft.borderColor;
  const rawNextRadius =
    typeof parsed.radiusPx === 'number' && Number.isFinite(parsed.radiusPx)
      ? normalizeRadiusPx(parsed.radiusPx, draft.styleMood)
      : draft.radiusPx;
  // Prevent wild radius invention in browser mode
  const nextRadius =
    isBrowserGrounded && Math.abs(rawNextRadius - draft.radiusPx) > 8
      ? draft.radiusPx
      : rawNextRadius;

  // Evaluate core hallucination BEFORE accepting LLM name / description / tags / DESIGN.md
  const rawLlmName = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 48) : '';
  const rawLlmDesc = typeof parsed.description === 'string' ? parsed.description.trim().slice(0, 240) : '';
  const llmHallucinatedCoreTokens =
    bgPolarityChanged || bgDriftedTooFar || !accentGrounded;
  const copyContradictsPolarity =
    llmTextContradictsPolarity(rawLlmName, nextIsDark) ||
    llmTextContradictsPolarity(rawLlmDesc, nextIsDark);
  const rejectLlmCopy = llmHallucinatedCoreTokens || copyContradictsPolarity;

  const nextName =
    (opts.inputNameOverride || '').trim().slice(0, 48) ||
    (!rejectLlmCopy && rawLlmName ? rawLlmName : draft.name);

  // 6. Category guardrail: require canonical taxonomy label & preserve strong domain matches (e.g. 金融与商业 for okx.com)
  const rawLlmCat = typeof parsed.category === 'string' ? parsed.category.trim().slice(0, 24) : '';
  const canonicalLlmCat = CANONICAL_CATEGORY_LABELS.has(rawLlmCat) ? rawLlmCat : '';
  const strongDomainBucket =
    opts.inferredCategoryId &&
    opts.inferredCategoryId !== 'custom-brand' &&
    opts.inferredCategoryId !== 'minimal-layout';
  const llmDowngradedDomain =
    strongDomainBucket && (canonicalLlmCat === '极简与结构' || canonicalLlmCat === '品牌定制');
  const nextCategory =
    (opts.inputCategoryOverride || '').trim().slice(0, 24) ||
    (canonicalLlmCat && !llmDowngradedDomain ? canonicalLlmCat : draft.category);

  const nextDesc = !rejectLlmCopy && rawLlmDesc ? rawLlmDesc : draft.description;

  const parsedTags = Array.isArray(parsed.tags)
    ? Array.from(
        new Set(
          parsed.tags
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim().slice(0, 20))
        )
      ).slice(0, 6)
    : [];
  const nextTags = !rejectLlmCopy && parsedTags.length > 0 ? parsedTags : draft.tags;

  const matchEnd = (jsonMatch.index ?? 0) + jsonMatch[0].length;
  const rawNextMd = rawText.slice(matchEnd).trim();
  const mdContradictsPolarity = llmTextContradictsPolarity(rawNextMd, nextIsDark);

  const nextMood: DesignSystemStyleMood = nextIsDark
    ? 'dark'
    : draft.styleMood === 'dark'
      ? 'minimal'
      : draft.styleMood;
  const defaultFonts = getDefaultFontsForMood(nextMood);
  const nextFontDisplay = draft.fontDisplay || defaultFonts.fontDisplay;
  const nextFontBody = draft.fontBody || defaultFonts.fontBody;

  const nextTokensCss = buildCustomDesignTokensCss({
    name: nextName,
    slug: `custom-${draft.slugHint}`,
    bg: nextBg,
    surface: nextSurface,
    fg: nextFg,
    muted: nextMuted,
    border: nextBorder,
    accent: nextAccent,
    accentOn: nextAccentOn,
    fontDisplay: nextFontDisplay,
    fontBody: nextFontBody,
    radius: nextRadius,
    isDark: nextIsDark,
  });

  const fallbackUpdatedMd = buildExtractedDesignMd({
    name: nextName,
    sourceUrl: draft.sourceUrl,
    hostname: evidence.hostname,
    category: nextCategory,
    description: nextDesc,
    mood: nextMood,
    bg: nextBg,
    surface: nextSurface,
    fg: nextFg,
    muted: nextMuted,
    accent: nextAccent,
    accentOn: nextAccentOn,
    border: nextBorder,
    radius: nextRadius,
    fontDisplay: nextFontDisplay,
    fontBody: nextFontBody,
    detectedFonts: evidence.detectedFonts,
    isDark: nextIsDark,
  });

  return {
    ...draft,
    name: nextName,
    category: nextCategory,
    description: nextDesc,
    tags: nextTags,
    styleMood: nextMood,
    bgColor: nextBg,
    surfaceColor: nextSurface,
    inkColor: nextFg,
    mutedColor: nextMuted,
    borderColor: nextBorder,
    accentColor: nextAccent,
    accentOnColor: nextAccentOn,
    radiusPx: nextRadius,
    tokensCss: nextTokensCss,
    designMd: !rejectLlmCopy && !mdContradictsPolarity && rawNextMd.length > 80 ? rawNextMd : fallbackUpdatedMd,
  };
}

export interface ExtractWebsiteOptions {
  guard?: OutboundUrlGuardOptions & { baseFetch?: typeof globalThis.fetch };
  onLlmUsage?: (meta: { succeeded: boolean; estimatedTokens: number }) => void;
  /** Rendering strategy: 'auto' (browser with static fallback), 'browser', or 'static' */
  renderMode?: 'auto' | 'browser' | 'static';
  /** Optional explicit Chromium/Chrome binary path override (mainly for tests/deployments) */
  browserExecutablePath?: string;
}

/**
 * Extracts a real website's visual design system with SSRF + Fake-IP + size/timeout protection:
 * 1. Tier 1 (Primary): Isolated headless Chromium rendering via CDP — inspects actual computed
 *    DOM styles, viewport canvas coverage, rendered typography, CTA geometry, and flat-fill
 *    viewport pixels (solving JS/SPA hydration, CSS-in-JS, multi-theme bundles, and cascade bugs).
 * 2. Tier 2 (Graceful Fallback): Hardened static HTML + CSS analyzer when no host browser is
 *    available, `baseFetch` is injected, or the target is a direct CSS file / anti-bot interstitial.
 * 3. Tier 3 (Grounded Synthesis): Optional workspace LLM (multimodal vision when supported)
 *    constrained by hard visual-truth guardrails so it never contradicts measured page polarity/palette.
 */
export async function extractDesignSystemFromWebsite(
  input: ExtractWebsiteDesignSystemRequest,
  workspaceId = 'ws-demo',
  opts?: ExtractWebsiteOptions
): Promise<{
  draft: WebsiteDesignExtractionDraft;
  evidence: WebsiteDesignExtractionEvidence;
  previewSpecimenHtml: string;
  designSystem?: DesignSystemCatalogItem;
  catalog?: Awaited<ReturnType<typeof loadAssetCatalog>>;
  createdBrandKit?: WorkspaceBrandKitRecord;
  createdResources?: WorkspaceResourceRecord[];
}> {
  const normalizedUrl = normalizeWebsiteUrl(input.url);
  // Pre-flight SSRF check before any browser launch or HTTP fetch
  await assertSafeOutboundUrl(normalizedUrl, {
    label: '目标网址',
    ...opts?.guard,
  });

  const renderMode = opts?.renderMode ?? 'auto';
  const canTryBrowser =
    renderMode !== 'static' &&
    !opts?.guard?.baseFetch &&
    !/\.css(?:$|[?#])/i.test(normalizedUrl);

  let browserCapture: RenderedWebsiteCapture | null = null;
  let browserFallbackNote: string | undefined;

  if (canTryBrowser) {
    try {
      browserCapture = await captureRenderedWebsiteDesign(normalizedUrl, {
        guard: opts?.guard,
        timeoutMs: 18_000,
        captureScreenshot: true,
        executablePathOverride: opts?.browserExecutablePath,
      });
      if (!browserCapture) {
        browserFallbackNote = '当前运行环境未启用无头浏览器或页面未通过渲染检测，已自动回退至静态样式解析';
      }
    } catch (err) {
      // NEVER fall back on SSRF errors or confirmed non-HTML binary assets (e.g. image/png)
      if (err instanceof BrowserCaptureSsrfError) {
        throw err;
      }
      if (err instanceof BrowserCaptureNonHtmlError && !err.contentType.includes('text/css')) {
        throw err;
      }
      if (err instanceof Error && /SSRF|仅支持|不允许包含|缺少有效主机名|格式不正确/.test(err.message)) {
        throw err;
      }
      browserFallbackNote = '无头浏览器访问受限，已自动回退至静态样式解析';
    }
  }

  let draft: WebsiteDesignExtractionDraft;
  let evidence: WebsiteDesignExtractionEvidence;
  let visualFactsForLlm: string[] = [];
  let allowedAccentGroundTruthHexes: string[] | undefined;
  let inferredCategoryId: string | undefined;

  if (browserCapture) {
    const rendered = analyzeRenderedWebsiteCapture({
      sourceUrl: normalizedUrl,
      capture: browserCapture,
      nameOverride: input.name,
      categoryOverride: input.category,
      locale: input.locale,
    });
    draft = rendered.draft;
    evidence = { ...rendered.evidence };
    visualFactsForLlm = rendered.visualFactsForLlm;
    allowedAccentGroundTruthHexes = rendered.allowedAccentGroundTruthHexes;
    inferredCategoryId = rendered.inferredCategoryId;
  } else {
    const { response: htmlRes, finalUrl } = await safeFetchExternalUrl(normalizedUrl, {
      label: '目标网址',
      timeoutMs: 12_000,
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      ...opts?.guard,
    });

    if (!htmlRes.ok) {
      await htmlRes.body?.cancel().catch(() => undefined);
      throw new Error(`目标网址访问失败（HTTP ${htmlRes.status}），请确认页面可公开访问`);
    }

    const contentType = (htmlRes.headers.get('content-type') || '').toLowerCase();
    if (
      contentType &&
      !contentType.includes('text/html') &&
      !contentType.includes('application/xhtml') &&
      !contentType.includes('text/plain') &&
      !contentType.includes('text/css')
    ) {
      await htmlRes.body?.cancel().catch(() => undefined);
      throw new Error(`目标地址返回的内容类型（${contentType.split(';')[0]}）不是网页 HTML`);
    }

    const htmlRead = await readResponseTextWithLimit(htmlRes, MAX_HTML_BYTES);
    const html = htmlRead.text;
    if (!html.trim()) {
      throw new Error('目标网页返回内容为空，无法提炼设计规范');
    }

    // Fetch linked stylesheets concurrently (respecting <base href> + 1-level CSS @import, each independently SSRF-checked + capped)
    const isDirectCss = contentType.includes('text/css');
    const htmlBaseUrl = isDirectCss ? finalUrl : resolveHtmlBaseUrl(html, finalUrl);
    const stylesheetUrls = isDirectCss ? [] : extractStylesheetUrlsFromHtml(html, finalUrl);
    const stylesheets: string[] = isDirectCss ? [html] : [];
    const stylesheetEntries: Array<{ css: string; baseUrl: string }> = isDirectCss
      ? [{ css: html, baseUrl: finalUrl }]
      : [];
    let totalCssBytes = isDirectCss ? htmlRead.bytes : 0;
    const fetchedCssUrls = new Set<string>([finalUrl, ...stylesheetUrls]);
    const importQueue: string[] = [];
    const enqueueImports = (cssText: string, baseForImports: string) => {
      for (const impUrl of extractCssImportUrls(cssText, baseForImports)) {
        if (!fetchedCssUrls.has(impUrl) && fetchedCssUrls.size < MAX_STYLESHEETS + 2) {
          fetchedCssUrls.add(impUrl);
          importQueue.push(impUrl);
        }
      }
    };

    if (isDirectCss) {
      enqueueImports(html, finalUrl);
    } else {
      const inlineStyleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
      let inlineM: RegExpExecArray | null;
      while ((inlineM = inlineStyleRe.exec(html)) !== null) {
        if (inlineM[1].includes('@import')) {
          enqueueImports(inlineM[1], htmlBaseUrl);
        }
      }
    }

    const fetchStylesheetOne = async (cssUrl: string) => {
      const { response: cssRes, finalUrl: resolvedCssUrl } = await safeFetchExternalUrl(cssUrl, {
        label: '网站样式表',
        timeoutMs: 8_000,
        headers: { Accept: 'text/css,*/*;q=0.1' },
        ...opts?.guard,
      });
      if (!cssRes.ok) {
        await cssRes.body?.cancel().catch(() => undefined);
        return null;
      }
      const read = await readResponseTextWithLimit(cssRes, MAX_STYLESHEET_BYTES);
      return { ...read, finalUrl: resolvedCssUrl };
    };

    if (stylesheetUrls.length > 0) {
      const settled = await Promise.allSettled(stylesheetUrls.map(fetchStylesheetOne));
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value && item.value.text.trim()) {
          if (totalCssBytes + item.value.bytes > MAX_TOTAL_CSS_BYTES) continue;
          stylesheets.push(item.value.text);
          stylesheetEntries.push({ css: item.value.text, baseUrl: item.value.finalUrl });
          totalCssBytes += item.value.bytes;
          if (item.value.text.includes('@import')) {
            enqueueImports(item.value.text, item.value.finalUrl);
          }
        }
      }
    }

    // Follow 1-level @import stylesheets within remaining MAX_STYLESHEETS & byte caps (prepended for CSS cascade order)
    const remainingSlots = Math.max(0, MAX_STYLESHEETS - stylesheets.length);
    if (importQueue.length > 0 && remainingSlots > 0) {
      const importedSettled = await Promise.allSettled(
        importQueue.slice(0, remainingSlots).map(fetchStylesheetOne)
      );
      const importedTexts: string[] = [];
      const importedEntries: Array<{ css: string; baseUrl: string }> = [];
      for (const item of importedSettled) {
        if (item.status === 'fulfilled' && item.value && item.value.text.trim()) {
          if (totalCssBytes + item.value.bytes > MAX_TOTAL_CSS_BYTES) continue;
          importedTexts.push(item.value.text);
          importedEntries.push({ css: item.value.text, baseUrl: item.value.finalUrl });
          totalCssBytes += item.value.bytes;
        }
      }
      if (importedTexts.length > 0) {
        stylesheets.unshift(...importedTexts);
        stylesheetEntries.unshift(...importedEntries);
      }
    }

    const analyzed = analyzeWebsiteDesignSignals({
      sourceUrl: normalizedUrl,
      finalUrl,
      html: isDirectCss ? '' : html,
      stylesheets,
      stylesheetEntries,
      nameOverride: input.name,
      categoryOverride: input.category,
      locale: input.locale,
    });

    draft = analyzed.draft;
    evidence = {
      ...analyzed.evidence,
      ...(browserFallbackNote ? { captureNote: browserFallbackNote } : {}),
    };
    inferredCategoryId = inferDesignSystemCategoryFromText(
      [evidence.hostname, evidence.pageTitle, evidence.metaDescription].filter(Boolean).join(' '),
      'custom-brand'
    );
    visualFactsForLlm = [
      '- 采集方式：静态 HTML 与样式表解析',
      `- 提炼色板：bg=${draft.bgColor}, surface=${draft.surfaceColor}, fg=${draft.inkColor}, muted=${draft.mutedColor}, accent=${draft.accentColor}, border=${draft.borderColor}`,
      `- 检测到的高频颜色：${evidence.detectedColors.join(', ') || '无'}`,
      `- 检测到的字体：${evidence.detectedFonts.join(', ') || '系统默认'}`,
      `- 检测到的圆角(px)：${evidence.detectedRadiiPx.join(', ') || String(draft.radiusPx)}`,
      `- 初步推断气质：${draft.styleMood}，初步分类：${draft.category}`,
    ];
  }

  // Optional LLM visual synthesis (multimodal vision when browser screenshot + vision model are available)
  const wantAi = input.useAiEnhancement !== false;
  const resolved = wantAi ? resolveModelRuntime(input.byok) : null;
  if (resolved) {
    try {
      const screenshotPng = browserCapture?.screenshotPng;
      const canUseVision = Boolean(screenshotPng && resolved.visionSupported);

      const isEnExtract = input.locale === 'en';
      const synthesisPrompt = isEnExtract
        ? [
            `You are a principal design system architect. Below are measured visual signals extracted from ${evidence.finalUrl} (Title: ${evidence.pageTitle || evidence.hostname}, Summary: ${evidence.metaDescription || 'n/a'})${canUseVision ? ' (the rendered first-fold screenshot is also attached)' : ''}:`,
            ...visualFactsForLlm,
            '',
            '[Hard Constraints — Must Strictly Follow]',
            `1. Stay faithful to the measured visual ground truth: this page is "${isDarkHexColor(draft.bgColor) ? 'Dark UI' : 'Light UI'}" (canvas background ${draft.bgColor}). Never flip dark to light or light to dark, and never invent accent colors absent from the page.`,
            '2. Distill strictly **domain-agnostic, reusable visual design grammar** (never copy the source site’s business copy, brand trademarks, or product features).',
            '3. Output strictly a ```json code fence first with these fields:',
            '{"name":"Concise English system name (<=32 chars reflecting tone & palette)","category":"Pick 1 canonical category: AI 与开发 | 效率与企业 | 金融与商业 | 消费与内容 | 设计与出版 | 极简与结构 | 质感与先锋 | 品牌定制","description":"1-2 sentence English visual style summary","tags":["3-4 short English style tags"],"bg":"#...","surface":"#...","fg":"#...","muted":"#...","accent":"#...","radiusPx":8}',
            'Immediately after the JSON fence, output a concise, practical English DESIGN.md (covering Style Positioning, Color Usage Ratio & --bg/--surface/--fg/--muted/--accent/--border tokens, Typography Hierarchy, Border Radius & Elevation, and Component Restraint Rules).',
          ].join('\n')
        : [
            `你是一位资深设计系统架构师。下面是从真实网站 ${evidence.finalUrl}（标题：${evidence.pageTitle || evidence.hostname}，简介：${evidence.metaDescription || '无'}）实测采集的视觉证据${canUseVision ? '（同时附带该网页真实首屏渲染截图）' : ''}：`,
            ...visualFactsForLlm,
            '',
            '【硬性约束 — 必须严格遵守】',
            `1. 必须忠实于实测视觉真相：当前页面实测为「${isDarkHexColor(draft.bgColor) ? '深色界面' : '浅色界面'}」（画布底色 ${draft.bgColor}），严禁将深色改为浅色或将浅色改为深色，严禁凭空捏造页面中不存在的强调色或名称。`,
            '2. 仅提炼**领域无关、可直接用于新产品原型**的视觉设计语法（严禁照搬原站业务文案、品牌名或具体产品功能）。',
            '3. 请严格先输出一个 ```json 代码块，字段为：',
            '{"name":"简明中文规范名（<=24字，准确体现真实色调与气质）","category":"从以下8个标准分类中选1个：AI 与开发 | 效率与企业 | 金融与商业 | 消费与内容 | 设计与出版 | 极简与结构 | 质感与先锋 | 品牌定制","description":"1-2句中文视觉风格概括","tags":["3-4个简短中文风格标签"],"bg":"#...","surface":"#...","fg":"#...","muted":"#...","accent":"#...","radiusPx":8}',
            '紧接着在代码块之后输出一份精炼实用的中文 DESIGN.md（包含风格定位、色彩使用比例与 --bg/--surface/--fg/--muted/--accent/--border 变量、中英文排版规范、圆角层级与组件交互守则）。',
          ].join('\n');

      let rawText = '';
      let reportedTokens = 0;
      let usedVision = false;

      if (resolved.kind === 'local-cli') {
        const runCli = async (withImage: boolean) =>
          generateLocalCliText({
            provider: resolved.provider,
            model: resolved.explicitModel,
            prompt: synthesisPrompt,
            images:
              withImage && screenshotPng
                ? [{ bytes: screenshotPng, mimeType: 'image/png' }]
                : undefined,
            timeoutMs: 45_000,
          });
        try {
          const cliRes = await runCli(canUseVision);
          rawText = cliRes.text || '';
          if (cliRes.tokenUsage && cliRes.tokenUsage.totalTokens > 0) {
            reportedTokens = cliRes.tokenUsage.totalTokens;
          }
          usedVision = canUseVision;
        } catch (cliErr) {
          if (canUseVision && isImageUnsupportedError(cliErr)) {
            const retryRes = await runCli(false);
            rawText = retryRes.text || '';
            if (retryRes.tokenUsage && retryRes.tokenUsage.totalTokens > 0) {
              reportedTokens = retryRes.tokenUsage.totalTokens;
            }
          } else {
            throw cliErr;
          }
        }
      } else {
        const runCloud = async (withImage: boolean) => {
          if (withImage && screenshotPng) {
            return generateText({
              model: resolved.model,
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: synthesisPrompt },
                    { type: 'image', image: screenshotPng, mimeType: 'image/png' },
                  ],
                },
              ],
              maxTokens: 1600,
            });
          }
          return generateText({
            model: resolved.model,
            prompt: synthesisPrompt,
            maxTokens: 1600,
          });
        };
        try {
          const res = await runCloud(canUseVision);
          rawText = res.text || '';
          usedVision = canUseVision;
          const t = Number(res.usage?.totalTokens);
          if (Number.isFinite(t) && t > 0) reportedTokens = Math.round(t);
        } catch (cloudErr) {
          if (canUseVision && isImageUnsupportedError(cloudErr)) {
            const retryRes = await runCloud(false);
            rawText = retryRes.text || '';
            const t = Number(retryRes.usage?.totalTokens);
            if (Number.isFinite(t) && t > 0) reportedTokens = Math.round(t);
          } else {
            throw cloudErr;
          }
        }
      }

      const synthesized = applyGroundedLlmWebsiteSynthesis({
        rawText,
        draft,
        evidence,
        inputNameOverride: input.name,
        inputCategoryOverride: input.category,
        allowedAccentGroundTruthHexes,
        inferredCategoryId,
      });

      if (synthesized) {
        draft = synthesized;
        evidence.llmEnhanced = true;
        if (usedVision) {
          evidence.visionEnhanced = true;
        }
        const est =
          reportedTokens > 0
            ? reportedTokens
            : Math.max(1, Math.ceil((synthesisPrompt.length + rawText.length) / 3.5));
        opts?.onLlmUsage?.({ succeeded: true, estimatedTokens: est });
      }
    } catch {
      // Gracefully retain deterministic extraction result on LLM error
    }
  }

  if (input.draftOverrides) {
    const ov = input.draftOverrides;
    draft = {
      ...draft,
      ...(ov.name?.trim() ? { name: ov.name.trim() } : {}),
      ...(ov.category?.trim() ? { category: ov.category.trim() } : {}),
      ...(ov.description?.trim() ? { description: ov.description.trim() } : {}),
      ...(ov.accentColor?.trim() ? { accentColor: ov.accentColor.trim() } : {}),
      ...(ov.bgColor?.trim() ? { bgColor: ov.bgColor.trim() } : {}),
      ...(ov.surfaceColor?.trim() ? { surfaceColor: ov.surfaceColor.trim() } : {}),
      ...(ov.inkColor?.trim() ? { inkColor: ov.inkColor.trim() } : {}),
      ...(ov.mutedColor?.trim() ? { mutedColor: ov.mutedColor.trim() } : {}),
      ...(ov.borderColor?.trim() ? { borderColor: ov.borderColor.trim() } : {}),
      ...(typeof ov.radiusPx === 'number' ? { radiusPx: ov.radiusPx } : {}),
      ...(ov.tokensCss?.trim() ? { tokensCss: ov.tokensCss } : {}),
      ...(ov.designMd?.trim() ? { designMd: ov.designMd } : {}),
    };
  }

  const previewSpecimenHtml = buildCustomSpecimenHtml({
    name: draft.name,
    category: draft.category,
    description: draft.description,
    tokensCss: draft.tokensCss,
    locale: input.locale,
  });

  if (input.previewOnly) {
    return { draft, evidence, previewSpecimenHtml };
  }

  const createdResources: WorkspaceResourceRecord[] = [];
  let linkedResources: DesignSystemLinkedResources | undefined;

  if (input.saveAsBrandKit) {
    const detected = evidence.detectedAssets;
    const licenseNote = `Extracted from ${evidence.finalUrl}`;
    let logoUri: string | undefined;
    const iconPackUris: string[] = [];
    let fontDisplayUri: string | undefined;

    if (detected?.logoSvg?.svg) {
      try {
        const logoRes = await createWorkspaceResource({
          workspaceId,
          kind: 'vector',
          name: `${draft.name} Logo`,
          slugHint: `${draft.slugHint || 'web'}-logo`,
          mimeTypeHint: 'image/svg+xml',
          textContent: detected.logoSvg.svg,
          licenseType: 'internal-demo',
          licenseNote,
        });
        createdResources.push(logoRes);
        logoUri = logoRes.uri;
      } catch {
        // non-fatal if logo fails validation
      }
    }

    if (detected?.icons && detected.icons.length > 0) {
      try {
        const spriteSvg = buildSvgSpriteFromDetectedIcons(detected.icons);
        const packRes = await createWorkspaceResource({
          workspaceId,
          kind: 'icon-pack',
          name: `${draft.name} Icons`,
          slugHint: `${draft.slugHint || 'web'}-icons`,
          mimeTypeHint: 'image/svg+xml',
          textContent: spriteSvg,
          licenseType: 'internal-demo',
          licenseNote,
        });
        createdResources.push(packRes);
        iconPackUris.push(packRes.uri);
      } catch {
        // non-fatal
      }
    }

    if (detected?.webFonts && detected.webFonts.length > 0) {
      for (const candidateFont of detected.webFonts.slice(0, 3)) {
        if (!candidateFont.url || fontDisplayUri) continue;
        try {
          const { response: fontRes } = await safeFetchExternalUrl(candidateFont.url, {
            label: '网页字体文件',
            timeoutMs: 8_000,
            ...opts?.guard,
          });
          if (fontRes.ok) {
            const fontBuf = await readResponseBufferWithLimit(
              fontRes,
              MAX_EXTRACTED_WEBFONT_BYTES
            );
            if (fontBuf && fontBuf.byteLength >= 64) {
              const fmt = candidateFont.format || 'woff2';
              const mime =
                fmt === 'woff'
                  ? 'font/woff'
                  : fmt === 'ttf'
                    ? 'font/ttf'
                    : fmt === 'otf'
                      ? 'font/otf'
                      : 'font/woff2';
              const savedFont = await createWorkspaceResource({
                workspaceId,
                kind: 'font',
                name: candidateFont.family || `${draft.name} Font`,
                slugHint: `${draft.slugHint || 'web'}-font`,
                mimeTypeHint: mime,
                buffer: fontBuf,
                ...(candidateFont.weight?.includes(' ')
                  ? { fontWeight: candidateFont.weight }
                  : {}),
                ...(candidateFont.style ? { fontStyle: candidateFont.style } : {}),
                licenseType: 'internal-demo',
                licenseNote,
              });
              createdResources.push(savedFont);
              fontDisplayUri = savedFont.uri;
              if (
                savedFont.metaJson.kind === 'font' &&
                savedFont.metaJson.fontFamily &&
                !draft.fontDisplay.toLowerCase().includes(savedFont.metaJson.fontFamily.toLowerCase())
              ) {
                const sfntQuoted = `'${savedFont.metaJson.fontFamily.replace(/'/g, "\\'")}'`;
                draft = {
                  ...draft,
                  fontDisplay: `${sfntQuoted}, ${draft.fontDisplay}`,
                  tokensCss: draft.tokensCss.replace(
                    /(--font-display\s*:\s*)([^;\r\n}]+)/,
                    `$1${sfntQuoted}, $2`
                  ),
                };
              }
              break;
            }
          } else {
            await fontRes.body?.cancel().catch(() => undefined);
          }
        } catch {
          // non-fatal: try next @font-face candidate or keep CSS font stack fallback
        }
      }
    }

    if (logoUri || iconPackUris.length > 0 || fontDisplayUri) {
      linkedResources = {
        ...(fontDisplayUri ? { fontDisplayUri } : {}),
        ...(logoUri ? { logoUri } : {}),
        ...(iconPackUris.length > 0 ? { iconPackUris } : {}),
      };
    }
  }

  const created = await createCustomDesignSystem(
    {
      name: draft.name,
      slugHint: draft.slugHint,
      category: draft.category,
      description: draft.description,
      tags: draft.tags,
      source: {
        type: 'url-extract',
        url: draft.sourceUrl,
        syncedAt: new Date().toISOString(),
      },
      styleMood: draft.styleMood,
      accentColor: draft.accentColor,
      bgColor: draft.bgColor,
      surfaceColor: draft.surfaceColor,
      inkColor: draft.inkColor,
      mutedColor: draft.mutedColor,
      borderColor: draft.borderColor,
      accentOnColor: draft.accentOnColor,
      radiusPx: draft.radiusPx,
      fontDisplay: draft.fontDisplay,
      fontBody: draft.fontBody,
      ...(linkedResources ? { linkedResources } : {}),
      ...(input.saveAsBrandKit ? { licenseType: 'internal-demo' } : {}),
      tokensCss: draft.tokensCss,
      designMd: draft.designMd,
      skipLlmEnrichment: true,
      locale: input.locale,
    },
    workspaceId
  );

  let finalCreated = created;
  let createdBrandKit: WorkspaceBrandKitRecord | undefined;
  if (input.saveAsBrandKit) {
    const kitResourceUris = [
      linkedResources?.fontDisplayUri,
      linkedResources?.logoUri,
      ...(linkedResources?.iconPackUris || []),
    ].filter((u): u is string => Boolean(u));
    createdBrandKit = await upsertWorkspaceBrandKit({
      workspaceId,
      name: input.locale === 'en' ? `${created.name} Kit` : `${created.name} 品牌套装`,
      slugHint: `${created.slug}-kit`,
      description:
        input.locale === 'en'
          ? `Reference Brand Kit extracted from ${evidence.hostname} (internal demo)`
          : `从 ${evidence.hostname} 提炼的参考品牌套装草稿（仅限内部演示）`,
      designSystemSlug: created.slug,
      resourceUris: kitResourceUris,
      tags: ['internal-demo', 'url-extract'],
    });
    try {
      finalCreated = await updateCustomDesignSystem(
        {
          slug: created.slug,
          linkedResources: {
            ...(linkedResources || {}),
            brandKitId: createdBrandKit.id,
          },
        },
        workspaceId
      );
    } catch {
      // keep `created` if post-link fails
    }
  }

  const catalog = await loadAssetCatalog(workspaceId);
  return {
    draft,
    evidence,
    previewSpecimenHtml,
    designSystem: finalCreated,
    catalog,
    ...(createdBrandKit ? { createdBrandKit } : {}),
    ...(createdResources.length > 0 ? { createdResources } : {}),
  };
}
