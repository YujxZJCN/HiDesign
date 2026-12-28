/**
 * Post-Generation Prototype Design System Override Harmonizer for `@hidesign/open-design-kit`.
 *
 * Self-contained (zero internal workspace dependencies) mirror of `buildPrototypeDesignSystemCompatCss`
 * in `@hidesign/shared` so `injectHiDesignPreviewBridges` / `injectReadOnlyPreviewBridges` can
 * synthesize non-destructive `:where([data-hidesign-ds-override="true"])` compatibility rules
 * directly from prototype `<style>` blocks without mutating author markup.
 */

interface ParsedCompatColor {
  r: number;
  g: number;
  b: number;
  a: number;
  h: number;
  s: number;
  l: number;
  chroma: number;
  hex6: string;
}

function isNearNeutralCompatColor(c: ParsedCompatColor, maxSat = 0.2): boolean {
  return c.chroma <= 0.085 || (c.s <= maxSat && c.chroma <= 0.15);
}

const SKIP_ROOT_COMPAT_REMAP_KEYS = new Set<string>([
  '--bg',
  '--surface',
  '--surface-warm',
  '--surface-subtle',
  '--surface-2',
  '--surface-3',
  '--hover',
  '--hover-strong',
  '--off',
  '--fg',
  '--fg-2',
  '--ink',
  '--muted',
  '--meta',
  '--faint',
  '--border',
  '--border-soft',
  '--border-strong',
  '--hair',
  '--hair-2',
  '--elev-ring',
  '--elev-raised',
  '--focus-ring',
  '--accent',
  '--accent-on',
  '--accent-hover',
  '--accent-active',
  '--accent-ink',
  '--accent-fg',
  '--accent-text',
  '--accent-strong',
  '--tint',
  '--selected',
  '--accent-soft',
  '--accent-subtle',
  '--accent-bg',
  '--accent-tint',
  '--accent-line',
  '--accent-border',
  '--deep',
  '--press',
  '--pressed',
  '--brand',
  '--brand-color',
  '--brand-on',
  '--brand-ink',
  '--brand-fg',
  '--brand-text',
  '--brand-hover',
  '--brand-active',
  '--brand-tint',
  '--brand-soft',
  '--brand-bg',
  '--brand-border',
  '--primary',
  '--primary-color',
  '--primary-on',
  '--primary-ink',
  '--primary-fg',
  '--primary-text',
  '--primary-hover',
  '--primary-active',
  '--primary-tint',
  '--primary-soft',
  '--primary-bg',
  '--primary-border',
  '--on-accent',
  '--on-brand',
  '--on-primary',
  '--wash',
  '--radius',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--radius-pill',
  '--r-sm',
  '--r-md',
  '--r-card',
  '--r-lg',
  '--r-pill',
  '--pad-scale',
  '--font',
  '--font-body',
  '--font-display',
  '--font-sans',
  '--font-heading',
  '--font-sign',
  '--font-mono',
  '--mono',
]);

function hex6ToRgb(hex6: string): [number, number, number] {
  const h = hex6.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function rgbToHex6(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `#${clamp(r).toString(16).padStart(2, '0')}${clamp(g).toString(16).padStart(2, '0')}${clamp(b).toString(16).padStart(2, '0')}`;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

function hslToHex6(hDeg: number, sFrac: number, lFrac: number): string {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = Math.max(0, Math.min(1, sFrac));
  const l = Math.max(0, Math.min(1, lFrac));
  if (s === 0) {
    const v = Math.round(l * 255);
    return rgbToHex6(v, v, v);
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
  return rgbToHex6(
    hue2rgb(h + 1 / 3) * 255,
    hue2rgb(h) * 255,
    hue2rgb(h - 1 / 3) * 255
  );
}

function relativeLuminanceHex6(hex6: string): number {
  const [r, g, b] = hex6ToRgb(hex6);
  const toLin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
}

function computeHex6ContrastRatio(fgHex6: string, bgHex6: string): number {
  const l1 = relativeLuminanceHex6(fgHex6);
  const l2 = relativeLuminanceHex6(bgHex6);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function isDarkHex6(hex6: string): boolean {
  return relativeLuminanceHex6(hex6) < 0.19;
}

function computeContrastSafeInkHex6(
  hex6: string,
  targetPolarity: 'light' | 'dark',
  canvasHex6: string
): string {
  if (computeHex6ContrastRatio(hex6, canvasHex6) >= 4.5) {
    return hex6;
  }
  const [r, g, b] = hex6ToRgb(hex6);
  const [h, s, l] = rgbToHsl(r, g, b);
  if (s < 0.1) {
    return targetPolarity === 'dark' ? '#f2f2f4' : '#18181b';
  }
  if (targetPolarity === 'dark') {
    let nextL = Math.max(l, 0.56);
    const nextS = Math.min(0.92, Math.max(s, 0.5));
    let candidate = hslToHex6(h, nextS, nextL);
    for (let step = 0; step < 14; step += 1) {
      if (computeHex6ContrastRatio(candidate, canvasHex6) >= 4.6) break;
      nextL = Math.min(0.88, nextL + 0.035);
      candidate = hslToHex6(h, nextS, nextL);
    }
    return candidate;
  }
  let nextL = Math.min(l, 0.44);
  const nextS = Math.min(0.9, Math.max(s * 0.94, 0.46));
  let candidate = hslToHex6(h, nextS, nextL);
  for (let step = 0; step < 14; step += 1) {
    if (computeHex6ContrastRatio(candidate, canvasHex6) >= 4.6) break;
    nextL = Math.max(0.18, nextL - 0.035);
    candidate = hslToHex6(h, nextS, nextL);
  }
  return candidate;
}

function resolveCssVarFromMap(
  rawValue: string | undefined,
  vars: Record<string, string>,
  depth = 0
): string | undefined {
  if (!rawValue) return undefined;
  const trimmed = rawValue.trim();
  if (depth > 4 || !trimmed.includes('var(')) return trimmed;
  const match = trimmed.match(/^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^)]+))?\)$/i);
  if (!match) return trimmed;
  const target = vars[match[1].toLowerCase()];
  if (target) return resolveCssVarFromMap(target, vars, depth + 1);
  return match[2]?.trim();
}

function hueDistanceDeg(h1: number, h2: number): number {
  const diff = Math.abs(h1 - h2) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function oklabToSrgbCompat(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  const toByte = (lin: number) => {
    const clamped = Math.max(0, Math.min(1, lin));
    const gamma =
      clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, gamma)) * 255);
  };
  return [toByte(rLin), toByte(gLin), toByte(bLin)];
}

function parseCompatCssColor(raw: string | undefined): ParsedCompatColor | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 96) return null;

  const build = (r: number, g: number, b: number, a: number): ParsedCompatColor => {
    const cr = Math.max(0, Math.min(255, Math.round(r)));
    const cg = Math.max(0, Math.min(255, Math.round(g)));
    const cb = Math.max(0, Math.min(255, Math.round(b)));
    const ca = Math.max(0, Math.min(1, a));
    const [h, s, l] = rgbToHsl(cr, cg, cb);
    const chroma = (Math.max(cr, cg, cb) - Math.min(cr, cg, cb)) / 255;
    return {
      r: cr,
      g: cg,
      b: cb,
      a: ca,
      h,
      s,
      l,
      chroma,
      hex6: rgbToHex6(cr, cg, cb),
    };
  };

  const lower = trimmed.toLowerCase();
  if (lower === 'white') return build(255, 255, 255, 1);
  if (lower === 'black') return build(0, 0, 0, 1);

  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (!/^[0-9a-f]{3,8}$/i.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return build(r, g, b, a);
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return build(r, g, b, a);
    }
    return null;
  }

  const rgbMatch = trimmed.match(/^rgba?\(\s*([^()]+)\s*\)$/i);
  if (rgbMatch) {
    const inner = rgbMatch[1].trim();
    const slashSplit = inner.split('/');
    if (slashSplit.length > 2) return null;
    const chanTokens = slashSplit[0].includes(',')
      ? slashSplit[0].split(',').map((t) => t.trim()).filter(Boolean)
      : slashSplit[0].trim().split(/\s+/).filter(Boolean);
    if (chanTokens.length < 3 || chanTokens.length > 4) return null;
    const parseChan = (tok: string): number | null => {
      const m = tok.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/);
      if (!m) return null;
      const n = Number(m[1]);
      if (!Number.isFinite(n)) return null;
      return m[2] === '%' ? (n / 100) * 255 : n;
    };
    const parseAlpha = (tok: string): number | null => {
      const m = tok.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/);
      if (!m) return null;
      const n = Number(m[1]);
      if (!Number.isFinite(n)) return null;
      return m[2] === '%' ? n / 100 : n;
    };
    const r = parseChan(chanTokens[0]);
    const g = parseChan(chanTokens[1]);
    const b = parseChan(chanTokens[2]);
    if (r === null || g === null || b === null) return null;
    let a: number | null = 1;
    if (slashSplit.length === 2) {
      a = parseAlpha(slashSplit[1].trim());
    } else if (chanTokens.length === 4) {
      a = parseAlpha(chanTokens[3]);
    }
    if (a === null) return null;
    return build(r, g, b, a);
  }

  const hslMatch = trimmed.match(/^hsla?\(\s*([^()]+)\s*\)$/i);
  if (hslMatch) {
    const inner = hslMatch[1].trim();
    const slashSplit = inner.split('/');
    if (slashSplit.length > 2) return null;
    const chanTokens = slashSplit[0].includes(',')
      ? slashSplit[0].split(',').map((t) => t.trim()).filter(Boolean)
      : slashSplit[0].trim().split(/\s+/).filter(Boolean);
    if (chanTokens.length < 3 || chanTokens.length > 4) return null;
    const hm = chanTokens[0].match(/^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i);
    const sm = chanTokens[1].match(/^([+-]?(?:\d+\.?\d*|\.\d+))%$/);
    const lm = chanTokens[2].match(/^([+-]?(?:\d+\.?\d*|\.\d+))%$/);
    if (!hm || !sm || !lm) return null;
    let hDeg = Number(hm[1]);
    const unit = (hm[2] || 'deg').toLowerCase();
    if (unit === 'rad') hDeg = (hDeg * 180) / Math.PI;
    else if (unit === 'grad') hDeg *= 0.9;
    else if (unit === 'turn') hDeg *= 360;
    const s = Math.max(0, Math.min(1, Number(sm[1]) / 100));
    const l = Math.max(0, Math.min(1, Number(lm[1]) / 100));
    let a = 1;
    const rawAlpha = slashSplit.length === 2 ? slashSplit[1].trim() : chanTokens[3];
    if (rawAlpha !== undefined) {
      const am = rawAlpha.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/);
      if (!am) return null;
      a = am[2] === '%' ? Number(am[1]) / 100 : Number(am[1]);
    }
    const hex6 = hslToHex6(hDeg, s, l);
    const [r, g, b] = hex6ToRgb(hex6);
    return build(r, g, b, a);
  }

  const okMatch = trimmed.match(/^(oklch|oklab)\(\s*([^()]+)\s*\)$/i);
  if (okMatch) {
    const fn = okMatch[1].toLowerCase();
    const inner = okMatch[2].trim();
    if (inner.includes(',')) return null;
    const slashSplit = inner.split('/');
    if (slashSplit.length > 2) return null;
    const chanTokens = slashSplit[0].trim().split(/\s+/).filter(Boolean);
    if (chanTokens.length !== 3) return null;
    const parseNumPct = (tok: string, pctScale: number): number | null => {
      if (tok.toLowerCase() === 'none') return 0;
      const m = tok.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/);
      if (!m) return null;
      const n = Number(m[1]);
      if (!Number.isFinite(n)) return null;
      return m[2] === '%' ? (n / 100) * pctScale : n;
    };
    const L = parseNumPct(chanTokens[0], 1);
    if (L === null) return null;
    let aLab = 0;
    let bLab = 0;
    if (fn === 'oklch') {
      const C = parseNumPct(chanTokens[1], 0.4);
      if (C === null || C < 0) return null;
      let hDeg = 0;
      if (chanTokens[2].toLowerCase() !== 'none') {
        const hm = chanTokens[2].match(/^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i);
        if (!hm) return null;
        hDeg = Number(hm[1]);
        const unit = (hm[2] || 'deg').toLowerCase();
        if (unit === 'rad') hDeg = (hDeg * 180) / Math.PI;
        else if (unit === 'grad') hDeg *= 0.9;
        else if (unit === 'turn') hDeg *= 360;
      }
      const rad = (hDeg * Math.PI) / 180;
      aLab = C * Math.cos(rad);
      bLab = C * Math.sin(rad);
    } else {
      const parsedA = parseNumPct(chanTokens[1], 0.4);
      const parsedB = parseNumPct(chanTokens[2], 0.4);
      if (parsedA === null || parsedB === null) return null;
      aLab = parsedA;
      bLab = parsedB;
    }
    let alpha = 1;
    if (slashSplit.length === 2) {
      const parsedAlpha = parseNumPct(slashSplit[1].trim(), 1);
      if (parsedAlpha === null) return null;
      alpha = parsedAlpha;
    }
    const [r, g, b] = oklabToSrgbCompat(Math.max(0, Math.min(1, L)), aLab, bLab);
    return build(r, g, b, alpha);
  }

  return null;
}

function extractAuthorStyleBlocksFromHtmlOrCss(source: string): string[] {
  if (!source || !source.trim()) return [];
  if (/<style\b/i.test(source)) {
    const blocks: string[] = [];
    const len = source.length;
    let i = 0;
    while (i < len) {
      if (source.startsWith('<!--', i)) {
        const endComment = source.indexOf('-->', i + 4);
        i = endComment >= 0 ? endComment + 3 : len;
        continue;
      }
      if (source[i] === '<') {
        const rest = source.slice(i);
        const rawSkip = rest.match(/^<(script|textarea|title)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
        if (rawSkip) {
          const tag = rawSkip[1].toLowerCase();
          const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
          const afterOpen = i + rawSkip[0].length;
          const closeMatch = closeRe.exec(source.slice(afterOpen));
          i = closeMatch ? afterOpen + closeMatch.index + closeMatch[0].length : len;
          continue;
        }
        const styleOpen = rest.match(/^<style\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i);
        if (styleOpen) {
          const attrs = styleOpen[1] || '';
          const afterOpen = i + styleOpen[0].length;
          const closeMatch = /<\/style\s*>/i.exec(source.slice(afterOpen));
          const content = closeMatch
            ? source.slice(afterOpen, afterOpen + closeMatch.index)
            : source.slice(afterOpen);
          i = closeMatch ? afterOpen + closeMatch.index + closeMatch[0].length : len;
          const isShim =
            /\bdata-od-sandbox-shim\b/i.test(attrs) ||
            /\bid\s*=\s*["']?hidesign-(?:design-tokens|user-tweaks|ds-compat|token-aliases|thumb-layout|thumb-state-css|thumb-extra-css)\b/i.test(
              attrs
            );
          if (!isShim && content.trim()) {
            blocks.push(content);
          }
          continue;
        }
      }
      i += 1;
    }
    return blocks;
  }
  if (/^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype|[a-z])/i.test(source)) {
    return [];
  }
  return [source];
}

function stripCssCommentsSafe(css: string): string {
  let out = '';
  let i = 0;
  const len = css.length;
  let quote: '"' | "'" | null = null;
  while (i < len) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += css[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      out += ' ';
      i = end >= 0 ? end + 2 : len;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

interface ParsedCssBlock {
  prelude: string;
  body: string;
}

function parseTopLevelCssBlocks(css: string): ParsedCssBlock[] {
  const blocks: ParsedCssBlock[] = [];
  let i = 0;
  const len = css.length;
  let start = 0;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < len) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (ch === ';' && parenDepth === 0 && bracketDepth === 0) {
      start = i + 1;
      i += 1;
      continue;
    }
    if (ch === '{' && parenDepth === 0 && bracketDepth === 0) {
      const prelude = css.slice(start, i).trim();
      let depth = 1;
      let j = i + 1;
      let innerQuote: '"' | "'" | null = null;
      while (j < len && depth > 0) {
        const c = css[j];
        if (innerQuote) {
          if (c === '\\' && j + 1 < len) {
            j += 2;
            continue;
          }
          if (c === innerQuote) innerQuote = null;
          j += 1;
          continue;
        }
        if (c === '"' || c === "'") {
          innerQuote = c;
          j += 1;
          continue;
        }
        if (c === '{') depth += 1;
        else if (c === '}') depth -= 1;
        j += 1;
      }
      const bodyEnd = depth === 0 ? j - 1 : len;
      const body = css.slice(i + 1, bodyEnd);
      if (prelude) {
        blocks.push({ prelude, body });
      }
      i = j;
      start = j;
      continue;
    }
    i += 1;
  }
  return blocks;
}

interface ParsedCssDecl {
  prop: string;
  val: string;
  important: boolean;
}

function parseRuleBodyAndNested(body: string): {
  decls: ParsedCssDecl[];
  nestedBlocks: ParsedCssBlock[];
} {
  const decls: ParsedCssDecl[] = [];
  const nestedBlocks: ParsedCssBlock[] = [];
  let i = 0;
  const len = body.length;
  let chunkStart = 0;
  let nestedPrelude = '';
  let nestedBodyStart = 0;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let braceDepth = 0;

  const pushChunk = (rawChunk: string) => {
    const trimmed = rawChunk.trim();
    if (!trimmed) return;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) return;
    const prop = trimmed.slice(0, colonIdx).trim();
    if (!/^(?:--[a-zA-Z0-9_-]+|-?[a-zA-Z][a-zA-Z0-9-]*)$/.test(prop)) return;
    let val = trimmed.slice(colonIdx + 1).trim();
    if (!val) return;
    let important = false;
    if (/!\s*important\s*$/i.test(val)) {
      important = true;
      val = val.replace(/!\s*important\s*$/i, '').trim();
    }
    if (!val) return;
    decls.push({ prop: prop.toLowerCase(), val, important });
  };

  while (i < len) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (braceDepth === 0) {
        nestedPrelude = body.slice(chunkStart, i).trim();
        nestedBodyStart = i + 1;
      }
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
        if (braceDepth === 0) {
          if (nestedPrelude) {
            nestedBlocks.push({
              prelude: nestedPrelude,
              body: body.slice(nestedBodyStart, i),
            });
          }
          nestedPrelude = '';
          chunkStart = i + 1;
        }
      }
      i += 1;
      continue;
    }
    if (braceDepth > 0) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (ch === ';' && parenDepth === 0) {
      pushChunk(body.slice(chunkStart, i));
      chunkStart = i + 1;
    }
    i += 1;
  }
  if (braceDepth === 0 && chunkStart < len) {
    pushChunk(body.slice(chunkStart));
  }
  return { decls, nestedBlocks };
}

function parseRuleDeclarationsOnly(body: string): ParsedCssDecl[] {
  return parseRuleBodyAndNested(body).decls;
}

function combineNestedSelectors(parentList: string, childList: string): string {
  const parents = splitTopLevelSelectors(parentList);
  const children = splitTopLevelSelectors(childList);
  const combined: string[] = [];
  for (const p of parents) {
    const pWrap = /[\s>+~]/.test(p) ? `:is(${p})` : p;
    for (const c of children) {
      if (c.includes('&')) {
        combined.push(c.replace(/&/g, pWrap));
      } else {
        combined.push(`${pWrap} ${c}`);
      }
    }
  }
  return combined.join(', ');
}

function splitTopLevelSelectors(selectorList: string): string[] {
  const parts: string[] = [];
  let i = 0;
  const len = selectorList.length;
  let start = 0;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < len) {
    const ch = selectorList[i];
    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const part = selectorList.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
    i += 1;
  }
  const tail = selectorList.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function scopeSelectorForDsOverride(
  selectorList: string,
  themeFilter?: 'light' | 'dark'
): string {
  const attr = themeFilter
    ? `[data-hidesign-ds-override="true"][data-theme="${themeFilter}"]`
    : '[data-hidesign-ds-override="true"]';
  const zeroGate = `:where(${attr})`;
  const parts = splitTopLevelSelectors(selectorList);
  const scoped: string[] = [];

  for (const s of parts) {
    if (/^:root(?=$|[\s.#:[])/i.test(s)) {
      scoped.push(`${s}${zeroGate}`);
      if (s === ':root') {
        scoped.push(
          themeFilter
            ? `[data-hidesign-ds-override="true"]:where([data-theme="${themeFilter}"])`
            : attr
        );
      } else {
        scoped.push(`${zeroGate}${s.slice(5)}`);
      }
    } else if (/^html(?=$|[\s.#:[])/i.test(s)) {
      scoped.push(`${s}${zeroGate}`, s.replace(/^html/i, `html:where(:has(${attr}))`));
    } else if (/^body(?=$|[\s.#:[])/i.test(s)) {
      scoped.push(
        `${zeroGate} ${s}`,
        `${s}${zeroGate}`,
        s.replace(/^body/i, `body:where(:has(${attr}))`)
      );
    } else {
      scoped.push(`${zeroGate} ${s}`);
    }
  }
  return scoped.join(', ');
}

function replaceCompositeColorsSafe(
  rawVal: string,
  mapper: (c: ParsedCompatColor, rawToken: string) => string | null
): string | null {
  let out = '';
  let changed = false;
  let i = 0;
  const len = rawVal.length;
  let quote: '"' | "'" | null = null;

  while (i < len) {
    const ch = rawVal[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += rawVal[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    const rest = rawVal.slice(i);
    const skipFn = rest.match(/^(?:url|var)\s*\(/i);
    if (skipFn) {
      let depth = 1;
      let j = i + skipFn[0].length;
      let fnQuote: '"' | "'" | null = null;
      while (j < len && depth > 0) {
        const c = rawVal[j];
        if (fnQuote) {
          if (c === '\\' && j + 1 < len) {
            j += 2;
            continue;
          }
          if (c === fnQuote) fnQuote = null;
          j += 1;
          continue;
        }
        if (c === '"' || c === "'") fnQuote = c;
        else if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        j += 1;
      }
      out += rawVal.slice(i, j);
      i = j;
      continue;
    }

    const colorFn = rest.match(/^(?:rgba?|hsla?|oklch|oklab)\(\s*[^()]+\s*\)/i);
    if (colorFn && (i === 0 || !/[a-zA-Z0-9_-]/.test(rawVal[i - 1]))) {
      const token = colorFn[0];
      const parsed = parseCompatCssColor(token);
      const mapped = parsed ? mapper(parsed, token) : null;
      if (mapped) {
        out += mapped;
        changed = true;
      } else {
        out += token;
      }
      i += token.length;
      continue;
    }

    if (ch === '#' && (i === 0 || !/[a-zA-Z0-9_-]/.test(rawVal[i - 1]))) {
      const hm = rest.match(
        /^#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/
      );
      if (hm) {
        const token = hm[0];
        const parsed = parseCompatCssColor(token);
        const mapped = parsed ? mapper(parsed, token) : null;
        if (mapped) {
          out += mapped;
          changed = true;
        } else {
          out += token;
        }
        i += token.length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return changed ? out : null;
}

function formatDeclValue(val: string, important: boolean): string {
  return important ? `${val} !important` : val;
}

const ROOT_DARK_THEME_SELECTOR_RE =
  /(?:\[data-(?:theme|mode)\s*=\s*["']?dark["']?\]|(?:^|[\s>+~])(?:(?:html|:root|body)\.dark(?=$|[\s>+~:[.#])|\.dark(?=$|[\s>+~:])))/i;
const ROOT_LIGHT_THEME_SELECTOR_RE =
  /(?:\[data-(?:theme|mode)\s*=\s*["']?light["']?\]|(?:^|[\s>+~])(?:(?:html|:root|body)\.light(?=$|[\s>+~:[.#])|\.light(?=$|[\s>+~:])))/i;

function isOppositeThemeOnlySelector(selector: string, oppositePolarity: 'light' | 'dark'): boolean {
  const parts = splitTopLevelSelectors(selector);
  if (parts.length === 0) return false;
  return parts.every((part) =>
    oppositePolarity === 'dark'
      ? ROOT_DARK_THEME_SELECTOR_RE.test(part)
      : ROOT_LIGHT_THEME_SELECTOR_RE.test(part)
  );
}

function normalizeSelectorKey(sel: string): string {
  return sel.replace(/\s+/g, ' ').trim();
}

function isStrictDescendantSelectorOf(selectorList: string, prefixes: ReadonlySet<string>): boolean {
  if (prefixes.size === 0) return false;
  const parts = splitTopLevelSelectors(selectorList);
  if (parts.length === 0) return false;
  return parts.every((rawPart) => {
    const part = normalizeSelectorKey(rawPart);
    for (const pfx of prefixes) {
      if (
        part.length > pfx.length &&
        part.startsWith(pfx) &&
        (part[pfx.length] === ' ' || part[pfx.length] === '>')
      ) {
        return true;
      }
    }
    return false;
  });
}

export function buildPrototypeDesignSystemCompatCss(sourceHtmlOrCss: string): string {
  const blocks = extractAuthorStyleBlocksFromHtmlOrCss(sourceHtmlOrCss);
  if (blocks.length === 0) return '';
  const combinedCss = stripCssCommentsSafe(blocks.join('\n'));
  if (!combinedCss.trim()) return '';

  const topBlocks = parseTopLevelCssBlocks(combinedCss);
  if (topBlocks.length === 0) return '';

  const protoRootVars: Record<string, string> = {};
  const collectRootVars = (items: ParsedCssBlock[]) => {
    for (const item of items) {
      if (item.prelude.startsWith('@')) {
        if (
          /^@(?:media|supports|layer|container)\b/i.test(item.prelude) &&
          !/prefers-color-scheme\s*:\s*dark/i.test(item.prelude)
        ) {
          collectRootVars(parseTopLevelCssBlocks(item.body));
        }
        continue;
      }
      const selParts = splitTopLevelSelectors(item.prelude);
      const hasBaseRoot = selParts.some(
        (s) => (s === ':root' || s === 'html') && !ROOT_DARK_THEME_SELECTOR_RE.test(s)
      );
      if (!hasBaseRoot) continue;
      for (const d of parseRuleDeclarationsOnly(item.body)) {
        if (d.prop.startsWith('--')) {
          protoRootVars[d.prop] = d.val;
        }
      }
    }
  };
  collectRootVars(topBlocks);

  const protoBgRaw = resolveCssVarFromMap(
    protoRootVars['--bg'] || protoRootVars['--surface'],
    protoRootVars
  );
  const protoBgColor = parseCompatCssColor(protoBgRaw);
  const protoPolarity: 'light' | 'dark' =
    protoBgColor && isDarkHex6(protoBgColor.hex6) ? 'dark' : 'light';
  const oppositePolarity: 'light' | 'dark' = protoPolarity === 'light' ? 'dark' : 'light';

  const protoAccentRaw = resolveCssVarFromMap(
    protoRootVars['--accent'] || protoRootVars['--brand'] || protoRootVars['--primary'],
    protoRootVars
  );
  const protoAccentColor = parseCompatCssColor(protoAccentRaw);
  const hasChromaticAccent = Boolean(
    protoAccentColor && protoAccentColor.a >= 0.5 && protoAccentColor.s >= 0.16
  );

  const accentSurfacePrefixes = new Set<string>();
  const fgSurfacePrefixes = new Set<string>();
  const darkSurfacePrefixes = new Set<string>();
  const explicitBgTailCompounds = new Set<string>();
  let hasExplicitDarkBodyCanvas = false;

  const collectSurfaceContexts = (items: ParsedCssBlock[]) => {
    for (const item of items) {
      const prelude = item.prelude.trim();
      if (!prelude) continue;
      if (prelude.startsWith('@')) {
        if (/^@(?:-webkit-)?keyframes\b|^@font-face\b|^@property\b|^@page\b/i.test(prelude)) {
          continue;
        }
        if (/^@(?:media|supports|layer|container)\b/i.test(prelude)) {
          collectSurfaceContexts(parseTopLevelCssBlocks(item.body));
        }
        continue;
      }
      if (prelude === ':root' || isOppositeThemeOnlySelector(prelude, oppositePolarity)) {
        continue;
      }
      const { decls, nestedBlocks } = parseRuleBodyAndNested(item.body);
      let bgDecl: ParsedCssDecl | null = null;
      for (const d of decls) {
        if (d.prop === 'background' || d.prop === 'background-color') bgDecl = d;
      }
      if (bgDecl) {
        const bgValTrimmed = bgDecl.val.trim().toLowerCase();
        const hasNonTransparentBg =
          bgValTrimmed !== 'none' &&
          bgValTrimmed !== 'transparent' &&
          bgValTrimmed !== 'inherit' &&
          bgValTrimmed !== 'initial' &&
          bgValTrimmed !== 'unset';
        const bgC = parseCompatCssColor(bgDecl.val);
        const isAccentBg =
          /var\(\s*--(?:accent|brand|primary)\b/i.test(bgDecl.val) ||
          Boolean(
            hasChromaticAccent &&
              bgC &&
              bgC.a >= 0.5 &&
              bgC.s >= 0.18 &&
              hueDistanceDeg(bgC.h, protoAccentColor!.h) <= 26 &&
              ((protoPolarity === 'light' && bgC.l < 0.86) ||
                (protoPolarity === 'dark' && bgC.l > 0.22))
          );
        const isFgBg = /var\(\s*--(?:fg|ink)\b/i.test(bgDecl.val);
        const isExplicitDarkSection =
          protoPolarity === 'light' && Boolean(bgC && bgC.a >= 0.8 && bgC.l <= 0.22);

        for (const rawPart of splitTopLevelSelectors(prelude)) {
          const norm = normalizeSelectorKey(rawPart);
          if (!norm) continue;
          if (isAccentBg) accentSurfacePrefixes.add(norm);
          if (isFgBg) fgSurfacePrefixes.add(norm);
          if (isExplicitDarkSection) {
            darkSurfacePrefixes.add(norm);
            if (
              /^body(?:\.[a-zA-Z0-9_-]+)+$/i.test(norm) &&
              !ROOT_DARK_THEME_SELECTOR_RE.test(norm)
            ) {
              hasExplicitDarkBodyCanvas = true;
            }
          }
          if (hasNonTransparentBg && (!bgC || bgC.a >= 0.25)) {
            const tokens = norm.split(/[\s>+~]+/).filter(Boolean);
            const tail = tokens[tokens.length - 1] || '';
            if (
              /^(?:[.#][a-zA-Z_][a-zA-Z0-9_-]*)+$/.test(tail) ||
              /^(?:strong|b|em|i|u|ins|del|sub|sup)$/i.test(tail)
            ) {
              explicitBgTailCompounds.add(tail);
            }
          }
        }
      }
      for (const nb of nestedBlocks) {
        if (nb.prelude.startsWith('@')) {
          if (/^@(?:media|supports|layer|container)\b/i.test(nb.prelude)) {
            collectSurfaceContexts([{ prelude, body: nb.body }]);
          }
        } else {
          collectSurfaceContexts([
            { prelude: combineNestedSelectors(prelude, nb.prelude), body: nb.body },
          ]);
        }
      }
    }
  };
  collectSurfaceContexts(topBlocks);

  const statusVarKeys = new Set<string>();
  for (const k of Object.keys(protoRootVars)) {
    if (/^--(?:ok|success|warn|warning|danger|error|critical|info)(?:$|[-_])/i.test(k)) {
      statusVarKeys.add(k);
    }
  }
  for (let hop = 0; hop < 3; hop += 1) {
    for (const sk of Array.from(statusVarKeys)) {
      const raw = protoRootVars[sk];
      if (!raw) continue;
      const varRefs = raw.match(/var\(\s*(--[a-zA-Z0-9_-]+)/g) || [];
      for (const ref of varRefs) {
        const m = ref.match(/--[a-zA-Z0-9_-]+/);
        if (m) statusVarKeys.add(m[0].toLowerCase());
      }
    }
  }
  const hueNamedStatusPeers = ['--green', '--red', '--amber', '--yellow', '--orange'].filter(
    (k) => k in protoRootVars
  );
  if (hueNamedStatusPeers.length >= 2) {
    for (const pk of hueNamedStatusPeers) {
      const resolved = resolveCssVarFromMap(protoRootVars[pk], protoRootVars);
      const pc = parseCompatCssColor(resolved);
      if (!hasChromaticAccent || !pc || hueDistanceDeg(pc.h, protoAccentColor!.h) > 26) {
        statusVarKeys.add(pk);
      }
    }
  }

  const emittedRules: string[] = [];
  const alwaysRootDecls: string[] = [];
  const oppositeRootDecls: string[] = [];

  for (const [k, rawVal] of Object.entries(protoRootVars)) {
    if (SKIP_ROOT_COMPAT_REMAP_KEYS.has(k)) continue;
    const resolved = resolveCssVarFromMap(rawVal, protoRootVars) || rawVal;
    const c = parseCompatCssColor(resolved);
    if (!c) {
      if (
        protoPolarity === 'light' &&
        /(?:ring|shadow|^--e-\d|^--elev)/i.test(k) &&
        /0\s+0\s+0\s+1px\s+(?:rgba?\(\s*0\s*,\s*0\s*,\s*0|#000)/i.test(resolved)
      ) {
        const replaced = resolved.replace(
          /0\s+0\s+0\s+1px\s+(?:rgba?\(\s*0\s*,\s*0\s*,\s*0[^)]*\)|#000(?:000)?[0-9a-fA-F]{0,2})/gi,
          '0 0 0 1px var(--border)'
        );
        if (replaced !== resolved) {
          oppositeRootDecls.push(`${k}:${replaced}`);
        }
      }
      continue;
    }

    if (statusVarKeys.has(k)) {
      if (protoPolarity === 'light' && c.a >= 0.7) {
        if (c.l >= 0.84) {
          const lifted = computeContrastSafeInkHex6(c.hex6, 'dark', '#121316');
          oppositeRootDecls.push(`${k}:color-mix(in srgb, ${lifted} 15%, var(--surface))`);
        } else if (computeHex6ContrastRatio(c.hex6, '#121316') < 4.5) {
          oppositeRootDecls.push(`${k}:${computeContrastSafeInkHex6(c.hex6, 'dark', '#121316')}`);
        }
      } else if (protoPolarity === 'dark' && c.a >= 0.7) {
        if (computeHex6ContrastRatio(c.hex6, '#ffffff') < 4.5) {
          oppositeRootDecls.push(`${k}:${computeContrastSafeInkHex6(c.hex6, 'light', '#ffffff')}`);
        }
      }
      continue;
    }

    if (
      hasChromaticAccent &&
      c.chroma >= 0.03 &&
      c.s >= 0.14 &&
      hueDistanceDeg(c.h, protoAccentColor!.h) <= 26
    ) {
      if (
        c.a < 0.28 ||
        (protoPolarity === 'light' && c.l >= 0.85) ||
        (protoPolarity === 'dark' && c.l <= 0.24)
      ) {
        alwaysRootDecls.push(`${k}:var(--tint)`);
      } else if (
        (protoPolarity === 'light' && c.l >= 0.6) ||
        (protoPolarity === 'dark' && c.l <= 0.38 && c.a < 0.65) ||
        /(?:line|border|edge|ring|stroke|handle)$/i.test(k)
      ) {
        alwaysRootDecls.push(`${k}:var(--accent-line)`);
      } else {
        alwaysRootDecls.push(`${k}:var(--accent-ink)`);
      }
      continue;
    }

    if (isNearNeutralCompatColor(c, 0.2) && c.a >= 0.75) {
      if (protoPolarity === 'light') {
        if (c.l >= 0.96) {
          oppositeRootDecls.push(`${k}:var(--surface)`);
        } else if (c.l >= 0.85) {
          oppositeRootDecls.push(
            `${k}:${/(?:border|line|hair|edge|divider)/i.test(k) ? 'var(--border)' : 'var(--surface-subtle)'}`
          );
        } else if (c.l >= 0.72) {
          oppositeRootDecls.push(`${k}:var(--border)`);
        } else if (c.l >= 0.36) {
          oppositeRootDecls.push(`${k}:var(--muted)`);
        } else {
          oppositeRootDecls.push(`${k}:var(--fg)`);
        }
      } else {
        if (c.l <= 0.16) {
          oppositeRootDecls.push(`${k}:var(--surface)`);
        } else if (c.l <= 0.28) {
          oppositeRootDecls.push(`${k}:var(--surface-subtle)`);
        } else if (c.l <= 0.45) {
          oppositeRootDecls.push(`${k}:var(--border)`);
        } else if (c.l < 0.78) {
          oppositeRootDecls.push(`${k}:var(--muted)`);
        } else {
          oppositeRootDecls.push(`${k}:var(--fg)`);
        }
      }
      continue;
    }

    if (protoPolarity === 'light' && c.s > 0.2 && c.a >= 0.75 && c.l < 0.48) {
      if (!/(?:-bg|-background|-surface|-wash|-tint|-line|-border)$/i.test(k)) {
        const familyBase = k.replace(/-(?:fg|ink|text)$/i, '');
        const pairedBgRaw =
          (familyBase !== k && protoRootVars[familyBase]) || protoRootVars[`${familyBase}-bg`];
        const pairedBg = parseCompatCssColor(resolveCssVarFromMap(pairedBgRaw, protoRootVars));
        const hasSelfContainedLightSurface = Boolean(
          pairedBg && pairedBg.a >= 0.7 && pairedBg.l >= 0.75
        );
        if (!hasSelfContainedLightSurface && computeHex6ContrastRatio(c.hex6, '#121316') < 4.5) {
          oppositeRootDecls.push(`${k}:${computeContrastSafeInkHex6(c.hex6, 'dark', '#121316')}`);
        }
      }
    }
  }

  if (alwaysRootDecls.length > 0) {
    emittedRules.push(`${scopeSelectorForDsOverride(':root')}{${alwaysRootDecls.join(';')};}`);
  }
  if (oppositeRootDecls.length > 0) {
    emittedRules.push(
      `${scopeSelectorForDsOverride(':root', oppositePolarity)}{${oppositeRootDecls.join(';')};}`
    );
  }

  const processBlocks = (items: ParsedCssBlock[]): string[] => {
    const localOut: string[] = [];
    for (const item of items) {
      const prelude = item.prelude.trim();
      if (!prelude) continue;

      if (prelude.startsWith('@')) {
        if (/^@(?:-webkit-)?keyframes\b|^@font-face\b|^@property\b|^@page\b/i.test(prelude)) {
          continue;
        }
        if (/^@(?:media|supports|layer|container)\b/i.test(prelude)) {
          const nested = processBlocks(parseTopLevelCssBlocks(item.body));
          if (nested.length > 0) {
            localOut.push(`${prelude}{${nested.join('')}}`);
          }
        }
        continue;
      }

      if (prelude === ':root') continue;
      if (isOppositeThemeOnlySelector(prelude, oppositePolarity)) continue;

      const { decls, nestedBlocks } = parseRuleBodyAndNested(item.body);

      if (decls.length > 0) {
        const isBackdrop = /::backdrop\b/i.test(prelude);
        const isSelection = /::-?(?:moz-)?selection\b/i.test(prelude);
        const isExplicitErrorWarn = /\b(?:error|danger|warn|warning|alert|critical)\b/i.test(prelude);

        let bgDecl: ParsedCssDecl | null = null;
        let colorDecl: ParsedCssDecl | null = null;
        for (const d of decls) {
          if (d.prop === 'background' || d.prop === 'background-color') bgDecl = d;
          else if (d.prop === 'color') colorDecl = d;
        }

        const bgColor = bgDecl ? parseCompatCssColor(bgDecl.val) : null;
        const fgColor = colorDecl ? parseCompatCssColor(colorDecl.val) : null;

        const isSelfContainedColorPair = Boolean(
          bgColor &&
            fgColor &&
            bgColor.a >= 0.75 &&
            fgColor.a >= 0.75 &&
            computeHex6ContrastRatio(fgColor.hex6, bgColor.hex6) >= 3.2
        );

        const hasAccentVarBg = Boolean(
          bgDecl && /var\(\s*--(?:accent|brand|primary)\b/i.test(bgDecl.val)
        );
        const hasFgVarBg = Boolean(bgDecl && /var\(\s*--(?:fg|ink)\b/i.test(bgDecl.val));
        const hasOpaqueLightBgInRule = Boolean(bgColor && bgColor.a >= 0.7 && bgColor.l >= 0.65);
        const hasOpaqueDarkBgInRule = Boolean(bgColor && bgColor.a >= 0.7 && bgColor.l <= 0.35);
        const hasOpaqueDarkFgInRule = Boolean(fgColor && fgColor.a >= 0.7 && fgColor.l <= 0.45);
        const hasOpaqueLightFgInRule = Boolean(fgColor && fgColor.a >= 0.7 && fgColor.l >= 0.7);
        const isInsideAccentSurface =
          !bgDecl && isStrictDescendantSelectorOf(prelude, accentSurfacePrefixes);
        const isInsideFgSurface =
          !bgDecl && isStrictDescendantSelectorOf(prelude, fgSurfacePrefixes);
        const isInsideExplicitDarkSection =
          hasExplicitDarkBodyCanvas ||
          hasOpaqueDarkBgInRule ||
          isStrictDescendantSelectorOf(prelude, darkSurfacePrefixes);

        const alwaysDecls: Array<[string, string]> = [];
        const oppositeDecls: Array<[string, string]> = [];
        const extraCompanionRules: string[] = [];
        const alwaysPropSet = new Set<string>();

        const pushAlways = (prop: string, val: string) => {
          alwaysPropSet.add(prop);
          alwaysDecls.push([prop, val]);
        };

        if (hasAccentVarBg && bgDecl) {
          if (!colorDecl) {
            pushAlways(bgDecl.prop, formatDeclValue(bgDecl.val, bgDecl.important));
            pushAlways('color', 'var(--accent-on)');
            const companionExclusions = [
              'button',
              'a',
              'input',
              'select',
              'textarea',
              'mark',
              'code',
              'kbd',
              '.badge',
              '.pill',
              '.tag',
              '.chip',
              '.btn',
              '.card',
              ...Array.from(explicitBgTailCompounds),
            ].join(', ');
            extraCompanionRules.push(
              `${scopeSelectorForDsOverride(prelude)} :where(p, span, small, div, li, dt, dd, h1, h2, h3, h4, b, strong, em):not(${companionExclusions}){color:var(--accent-on);}`
            );
          } else if (
            fgColor &&
            isNearNeutralCompatColor(fgColor, 0.15) &&
            (fgColor.l >= 0.9 || fgColor.l <= 0.15)
          ) {
            pushAlways(bgDecl.prop, formatDeclValue(bgDecl.val, bgDecl.important));
            pushAlways('color', formatDeclValue('var(--accent-on)', colorDecl.important));
          }
        } else if (isInsideAccentSurface && colorDecl) {
          if (
            (fgColor &&
              isNearNeutralCompatColor(fgColor, 0.2) &&
              (fgColor.l <= 0.28 || fgColor.l >= 0.85)) ||
            /var\(\s*--(?:muted|fg|fg-2|ink|meta)\b/i.test(colorDecl.val)
          ) {
            pushAlways('color', formatDeclValue('var(--accent-on)', colorDecl.important));
          }
        }

        if (hasFgVarBg && bgDecl && colorDecl && fgColor && isNearNeutralCompatColor(fgColor, 0.15)) {
          if (
            (protoPolarity === 'light' && fgColor.l >= 0.85) ||
            (protoPolarity === 'dark' && fgColor.l <= 0.18)
          ) {
            oppositeDecls.push([bgDecl.prop, formatDeclValue(bgDecl.val, bgDecl.important)]);
            oppositeDecls.push(['color', formatDeclValue('var(--bg)', colorDecl.important)]);
          }
        } else if (
          isInsideFgSurface &&
          colorDecl &&
          fgColor &&
          isNearNeutralCompatColor(fgColor, 0.2) &&
          ((protoPolarity === 'light' && fgColor.l >= 0.8) ||
            (protoPolarity === 'dark' && fgColor.l <= 0.22))
        ) {
          const targetFgOnInverted =
            fgColor.a < 0.96
              ? `color-mix(in srgb, var(--bg) ${Math.max(15, Math.round(fgColor.a * 100))}%, transparent)`
              : 'var(--bg)';
          oppositeDecls.push(['color', formatDeclValue(targetFgOnInverted, colorDecl.important)]);
        }

        if (hasChromaticAccent && !isExplicitErrorWarn && !isSelfContainedColorPair) {
          const accentH = protoAccentColor!.h;
          for (const d of decls) {
            if (d.prop === 'background' || d.prop === 'background-color') {
              const c = parseCompatCssColor(d.val);
              if (c && c.a >= 0.5 && c.s >= 0.18 && hueDistanceDeg(c.h, accentH) <= 26) {
                const mapped =
                  (protoPolarity === 'light' && c.l >= 0.86) ||
                  (protoPolarity === 'dark' && c.l <= 0.22)
                    ? 'var(--tint)'
                    : /:active\b/i.test(prelude)
                      ? 'var(--accent-active)'
                      : /:hover\b/i.test(prelude)
                        ? 'var(--accent-hover)'
                        : 'var(--accent)';
                pushAlways(d.prop, formatDeclValue(mapped, d.important));
              }
            } else if (d.prop === 'color' && !hasAccentVarBg && !alwaysPropSet.has('color')) {
              const c = parseCompatCssColor(d.val);
              if (c && c.a >= 0.6 && c.s >= 0.18 && hueDistanceDeg(c.h, accentH) <= 26) {
                pushAlways('color', formatDeclValue('var(--accent-ink)', d.important));
              }
            } else if (d.prop === 'border-color' || d.prop === 'outline-color') {
              const c = parseCompatCssColor(d.val);
              if (c && c.a >= 0.4 && c.s >= 0.18 && hueDistanceDeg(c.h, accentH) <= 26) {
                const mapped =
                  (protoPolarity === 'light' && c.l >= 0.55) ||
                  (protoPolarity === 'dark' && c.l <= 0.45)
                    ? 'var(--accent-line)'
                    : 'var(--accent)';
                pushAlways(d.prop, formatDeclValue(mapped, d.important));
              }
            } else if (
              d.prop === 'border' ||
              d.prop === 'border-top' ||
              d.prop === 'border-right' ||
              d.prop === 'border-bottom' ||
              d.prop === 'border-left' ||
              d.prop === 'border-inline' ||
              d.prop === 'border-block' ||
              d.prop === 'outline' ||
              d.prop === 'box-shadow'
            ) {
              const replaced = replaceCompositeColorsSafe(d.val, (c) => {
                if (c.a >= 0.4 && c.s >= 0.18 && hueDistanceDeg(c.h, accentH) <= 26) {
                  return (protoPolarity === 'light' && c.l >= 0.55) ||
                    (protoPolarity === 'dark' && c.l <= 0.45)
                    ? 'var(--accent-line)'
                    : 'var(--accent)';
                }
                return null;
              });
              if (replaced) {
                pushAlways(d.prop, formatDeclValue(replaced, d.important));
              }
            }
          }
        }

        if (!isSelfContainedColorPair && !isSelection) {
          if (protoPolarity === 'light') {
            if (
              colorDecl &&
              fgColor &&
              fgColor.a >= 0.7 &&
              !alwaysPropSet.has('color') &&
              !hasFgVarBg &&
              !hasAccentVarBg &&
              !isInsideFgSurface &&
              !hasOpaqueLightBgInRule &&
              !isInsideExplicitDarkSection
            ) {
              if (fgColor.s <= 0.18) {
                if (fgColor.l <= 0.22) {
                  pushAlways('color', formatDeclValue('var(--fg)', colorDecl.important));
                } else if (fgColor.l <= 0.26) {
                  pushAlways('color', formatDeclValue('var(--fg-2)', colorDecl.important));
                } else if (fgColor.l <= 0.42) {
                  oppositeDecls.push(['color', formatDeclValue('var(--fg-2)', colorDecl.important)]);
                } else if (fgColor.l < 0.56) {
                  oppositeDecls.push(['color', formatDeclValue('var(--muted)', colorDecl.important)]);
                }
              } else if (computeHex6ContrastRatio(fgColor.hex6, '#121316') < 4.5) {
                oppositeDecls.push([
                  'color',
                  formatDeclValue(
                    computeContrastSafeInkHex6(fgColor.hex6, 'dark', '#121316'),
                    colorDecl.important
                  ),
                ]);
              }
            }

            if (
              bgDecl &&
              !isBackdrop &&
              !alwaysPropSet.has(bgDecl.prop) &&
              !hasOpaqueDarkFgInRule
            ) {
              if (
                bgColor &&
                bgColor.a >= 0.32 &&
                bgColor.l >= 0.82 &&
                (isNearNeutralCompatColor(bgColor, 0.24) ||
                  (bgColor.a < 0.75 && bgColor.chroma <= 0.14))
              ) {
                const targetBgVar =
                  bgColor.a < 0.75
                    ? `color-mix(in srgb, var(--surface) ${Math.round(bgColor.a * 100)}%, transparent)`
                    : bgColor.l >= 0.96
                      ? 'var(--surface)'
                      : /:hover\b/i.test(prelude)
                        ? 'var(--hover)'
                        : 'var(--surface-subtle)';
                oppositeDecls.push([bgDecl.prop, formatDeclValue(targetBgVar, bgDecl.important)]);
              } else if (/linear-gradient\(/i.test(bgDecl.val)) {
                const replacedGrad = replaceCompositeColorsSafe(bgDecl.val, (c) => {
                  if (
                    c.l >= 0.82 &&
                    (isNearNeutralCompatColor(c, 0.24) || (c.a < 0.75 && c.chroma <= 0.14))
                  ) {
                    if (c.a >= 0.98) return 'var(--bg)';
                    if (c.a >= 0.32) {
                      return `color-mix(in srgb, var(--surface) ${Math.round(c.a * 100)}%, transparent)`;
                    }
                    if (c.s <= 0.1 && c.l >= 0.95 && c.a > 0) {
                      const pct = Math.max(5, Math.min(99, Math.round(c.a * 100)));
                      return `color-mix(in srgb, var(--bg) ${pct}%, transparent)`;
                    }
                  }
                  return null;
                });
                if (replacedGrad) {
                  oppositeDecls.push([bgDecl.prop, formatDeclValue(replacedGrad, bgDecl.important)]);
                }
              }
            }

            for (const d of decls) {
              if (alwaysPropSet.has(d.prop)) continue;
              if (d.prop === 'border-color') {
                const c = parseCompatCssColor(d.val);
                if (c && c.a >= 0.5 && c.s <= 0.22 && c.l >= 0.6) {
                  const targetBorder =
                    c.l >= 0.8 ? 'var(--border)' : 'var(--border-strong, var(--border))';
                  pushAlways('border-color', formatDeclValue(targetBorder, d.important));
                }
              } else if (
                d.prop === 'border' ||
                d.prop === 'border-top' ||
                d.prop === 'border-right' ||
                d.prop === 'border-bottom' ||
                d.prop === 'border-left' ||
                d.prop === 'border-inline' ||
                d.prop === 'border-block'
              ) {
                const replaced = replaceCompositeColorsSafe(d.val, (c) =>
                  c.a >= 0.5 && c.s <= 0.22 && c.l >= 0.68 ? 'var(--border)' : null
                );
                if (replaced) {
                  oppositeDecls.push([d.prop, formatDeclValue(replaced, d.important)]);
                }
              } else if (d.prop === 'box-shadow') {
                const replaced = replaceCompositeColorsSafe(d.val, (c) =>
                  c.a >= 0.75 && c.s <= 0.2 && c.l >= 0.65 ? 'var(--border)' : null
                );
                if (replaced) {
                  pushAlways('box-shadow', formatDeclValue(replaced, d.important));
                }
              }
            }
          } else {
            if (
              colorDecl &&
              fgColor &&
              fgColor.a >= 0.7 &&
              !alwaysPropSet.has('color') &&
              !hasFgVarBg &&
              !hasAccentVarBg &&
              !isInsideFgSurface &&
              !hasOpaqueDarkBgInRule &&
              !/\bavatar\b/i.test(prelude)
            ) {
              if (fgColor.s <= 0.18 && fgColor.l >= 0.44) {
                const targetLightInk =
                  fgColor.l >= 0.88
                    ? 'var(--fg)'
                    : fgColor.l >= 0.62
                      ? 'var(--fg-2)'
                      : 'var(--muted)';
                oppositeDecls.push(['color', formatDeclValue(targetLightInk, colorDecl.important)]);
              } else if (fgColor.s > 0.18 && computeHex6ContrastRatio(fgColor.hex6, '#ffffff') < 4.2) {
                oppositeDecls.push([
                  'color',
                  formatDeclValue(
                    computeContrastSafeInkHex6(fgColor.hex6, 'light', '#ffffff'),
                    colorDecl.important
                  ),
                ]);
              }
            }

            if (
              bgDecl &&
              !isBackdrop &&
              !alwaysPropSet.has(bgDecl.prop) &&
              !hasOpaqueLightFgInRule
            ) {
              if (bgColor && bgColor.a >= 0.75 && bgColor.s <= 0.18 && bgColor.l <= 0.26) {
                const targetBgVar =
                  /^(?:html|body)$/i.test(prelude) || bgColor.l <= 0.08
                    ? 'var(--bg)'
                    : bgColor.l <= 0.15
                      ? 'var(--surface)'
                      : 'var(--surface-subtle)';
                oppositeDecls.push([bgDecl.prop, formatDeclValue(targetBgVar, bgDecl.important)]);
              } else if (
                bgColor &&
                bgColor.a > 0.04 &&
                bgColor.a <= 0.25 &&
                bgColor.s <= 0.18 &&
                bgColor.l >= 0.85
              ) {
                oppositeDecls.push([
                  bgDecl.prop,
                  formatDeclValue('var(--surface-subtle)', bgDecl.important),
                ]);
              }
            }

            for (const d of decls) {
              if (alwaysPropSet.has(d.prop)) continue;
              if (
                d.prop === 'border-color' ||
                d.prop === 'border' ||
                d.prop === 'border-top' ||
                d.prop === 'border-right' ||
                d.prop === 'border-bottom' ||
                d.prop === 'border-left' ||
                d.prop === 'border-inline' ||
                d.prop === 'border-block'
              ) {
                const replaced = replaceCompositeColorsSafe(d.val, (c) =>
                  (c.a >= 0.5 && c.s <= 0.18 && c.l <= 0.35) ||
                  (c.a > 0.04 && c.a <= 0.35 && c.s <= 0.18 && c.l >= 0.85)
                    ? 'var(--border)'
                    : null
                );
                if (replaced) {
                  oppositeDecls.push([d.prop, formatDeclValue(replaced, d.important)]);
                }
              }
            }
          }
        }

        if (alwaysDecls.length > 0) {
          const bodyStr = alwaysDecls.map(([p, v]) => `${p}:${v}`).join(';');
          localOut.push(`${scopeSelectorForDsOverride(prelude)}{${bodyStr};}`);
        }
        if (extraCompanionRules.length > 0) {
          localOut.push(...extraCompanionRules);
        }
        if (oppositeDecls.length > 0) {
          const bodyStr = oppositeDecls.map(([p, v]) => `${p}:${v}`).join(';');
          localOut.push(`${scopeSelectorForDsOverride(prelude, oppositePolarity)}{${bodyStr};}`);
        }
      }

      for (const nb of nestedBlocks) {
        if (nb.prelude.startsWith('@')) {
          if (/^@(?:media|supports|layer|container)\b/i.test(nb.prelude)) {
            const nestedOut = processBlocks([{ prelude, body: nb.body }]);
            if (nestedOut.length > 0) {
              localOut.push(`${nb.prelude}{${nestedOut.join('')}}`);
            }
          }
        } else {
          const flattenedSel = combineNestedSelectors(prelude, nb.prelude);
          if (flattenedSel) {
            localOut.push(...processBlocks([{ prelude: flattenedSel, body: nb.body }]));
          }
        }
      }
    }
    return localOut;
  };

  emittedRules.push(...processBlocks(topBlocks));
  return emittedRules.join('\n');
}
