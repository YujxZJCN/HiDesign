import {
  createWorkspaceResource,
  listWorkspaceResources,
} from '@hidesign/db';
import {
  buildCustomDesignTokensCss,
  buildFallbackDesignMd,
  computeContrastOnColor,
  computeContrastRatio,
  extractStructuredTokensFromBundle,
  getDefaultFontsForMood,
  getDesignSystemCategoryMeta,
  inferDesignSystemCategoryFromText,
  isDarkHexColor,
  isValidCssColorInput,
  isWorkspaceResourceKind,
  normalizeRadiusPx,
  normalizeToHex6,
  parseTokensCssVars,
  resolveWorkspaceResourceByUri,
  sanitizeCssColor,
  sanitizeCssFontStack,
  type AssetCatalog,
  type DesignSystemCatalogItem,
  type DesignSystemLinkedResources,
  type DesignSystemStyleMood,
  type EmbeddedDesignSystemResourceBundle,
  type ImportDesignSystemFileInput,
  type ImportDesignSystemFormat,
  type ImportDesignSystemRequest,
  type ParsedImportDesignSystemDraft,
} from '@hidesign/shared';
import { createCustomDesignSystem, loadAssetCatalog } from './assetsLoader';
import {
  fetchRemoteDesignSystemSource,
  MAX_REMOTE_DESIGN_SYSTEM_ITEMS,
  type RemoteDesignSystemFetchResult,
  type RemoteDesignSystemItemPayload,
} from './designSystemRemoteSource';
import type { OutboundUrlGuardOptions } from './urlGuard';

const MAX_ITEMS_PER_IMPORT = MAX_REMOTE_DESIGN_SYSTEM_ITEMS;
const MAX_FILES_PER_IMPORT = 40;

const GENERIC_FILE_STEMS = new Set([
  'design',
  'design-system',
  'style-guide',
  'tokens',
  'token',
  'manifest',
  'theme',
  'themes',
  'tailwind.config',
  'index',
  'globals',
  'global',
  'styles',
  'style',
  'variables',
  'vars',
  'colors',
  'color',
  'base',
  'palette',
  'catalog',
  'design-systems',
  'readme',
]);

const GENERIC_PATH_CONTAINERS = new Set([
  'design-md',
  'design-systems',
  'design_systems',
  'themes',
  'theme',
  'tokens',
  'token',
  'styles',
  'style',
  'css',
  'src',
  'assets',
  'feeds',
  'feed',
  'dist',
  'public',
  'blob',
  'tree',
  'raw',
  'refs',
  'heads',
  'tags',
  'main',
  'master',
  'head',
  'color',
  'colors',
  'base',
  'functional',
  'font',
  'fonts',
  'typography',
  'packages',
  'examples',
]);

function humanizeSlugName(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (/[A-Z]/.test(cleaned) || /[\u4e00-\u9fa5]/.test(cleaned)) {
    return cleaned.slice(0, 48);
  }
  return cleaned.replace(/\b[a-z]/g, (c) => c.toUpperCase()).slice(0, 48);
}

/**
 * Cleans noisy design-analysis / boilerplate prefixes and suffixes from titles while
 * keeping intentional brand names (e.g. `Terracotta Editorial`, `Cursor`, `DJI`, `BMW M`).
 */
export function cleanDesignSystemTitle(raw: string): string {
  let title = String(raw || '').trim();
  if (!title) return '';
  title = title
    .replace(/^Design\s+System\s+Inspired\s+by\s+/i, '')
    .replace(/^Design\s+System\s*[:—–-]\s*/i, '')
    .replace(/\s*[—–-]\s*(?:自定义视觉设计规范|网址提炼视觉设计规范|Design\s+System.*|DESIGN\.md)$/i, '')
    .trim();

  const hadSlugAnalysisSuffix = /-(?:inspired-)?design-analysis$/i.test(title);
  title = title
    .replace(/-(?:inspired-)?design-analysis$/i, '')
    .replace(/\s+(?:inspired\s+)?design\s+analysis$/i, '')
    .replace(/\s+analysis$/i, '')
    .replace(/\s+DESIGN\.md$/i, '')
    .trim();

  if (hadSlugAnalysisSuffix) {
    title = title.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return title.slice(0, 48);
}

/**
 * Infers a human-readable design system name from a file path or source URL, walking up
 * to the nearest meaningful parent folder when the filename itself is generic (e.g. `DESIGN.md`,
 * `tokens.css`, `theme-light.tokens.json`).
 */
export function inferNameFromPathOrUrl(fileName?: string, sourceUrl?: string): string {
  const stripExt = (seg: string) =>
    seg
      .replace(/\.(?:hidesign-ds\.json|resolver\.json|tokens\.json|json|css|md|markdown|txt|js|cjs|mjs|ts)$/i, '')
      .trim();

  const trySegments = (segs: string[]): string => {
    if (segs.length === 0) return '';
    const lastRaw = segs[segs.length - 1] || '';
    const lastStem = stripExt(lastRaw);
    if (lastStem && !GENERIC_FILE_STEMS.has(lastStem.toLowerCase())) {
      // Combine parent context for generic variant filenames like `theme-light` / `theme-dark` / `light` / `dark`
      if (
        /^(?:theme[-_]?)?(?:light|dark|default|inverted)$/i.test(lastStem) &&
        segs.length >= 2
      ) {
        for (let i = segs.length - 2; i >= 0; i -= 1) {
          const parent = stripExt(segs[i]);
          if (parent && !GENERIC_PATH_CONTAINERS.has(parent.toLowerCase())) {
            return humanizeSlugName(`${parent} ${lastStem.replace(/^theme[-_]/i, '')}`);
          }
        }
      }
      return humanizeSlugName(lastStem);
    }
    for (let i = segs.length - 2; i >= 0; i -= 1) {
      const parent = stripExt(segs[i]);
      if (
        parent &&
        !GENERIC_FILE_STEMS.has(parent.toLowerCase()) &&
        !GENERIC_PATH_CONTAINERS.has(parent.toLowerCase())
      ) {
        return humanizeSlugName(parent);
      }
    }
    return '';
  };

  if (fileName) {
    const fileSegs = String(fileName)
      .split(/[\\/]/)
      .filter(Boolean);
    const fromFile = trySegments(fileSegs);
    if (fromFile) return fromFile;
  }

  if (sourceUrl) {
    try {
      const parsed = new URL(sourceUrl);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      const pathSegs = parsed.pathname
        .split('/')
        .filter(Boolean)
        .map((s) => {
          try {
            return decodeURIComponent(s);
          } catch {
            return s;
          }
        });
      // For GitHub URLs (`/{owner}/{repo}/blob/{branch}/...`), drop owner/repo/mode/branch prefix when subpath exists
      let effectiveSegs = pathSegs;
      if (host === 'github.com' && pathSegs.length >= 5 && /^(?:blob|tree|raw)$/i.test(pathSegs[2])) {
        effectiveSegs = pathSegs.slice(4);
      } else if (host === 'raw.githubusercontent.com' && pathSegs.length >= 4) {
        effectiveSegs =
          pathSegs[2] === 'refs' && pathSegs.length >= 6 ? pathSegs.slice(5) : pathSegs.slice(3);
      }
      const fromUrl = trySegments(effectiveSegs);
      if (fromUrl) return fromUrl;
    } catch {
      // ignore invalid URL
    }
  }

  return '导入设计规范';
}

function sanitizeNameFromFileName(fileName?: string, sourceUrl?: string): string {
  return inferNameFromPathOrUrl(fileName, sourceUrl);
}

function sanitizeImportedCss(rawCss: string): string {
  return String(rawCss || '')
    .replace(/<\/style/gi, '<\\/style')
    .replace(/@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')[^;]*;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/javascript\s*:/gi, '')
    .trim();
}

function findMatchingBrace(css: string, openBraceIdx: number): number {
  let depth = 1;
  let i = openBraceIdx + 1;
  while (i < css.length && depth > 0) {
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    if (css[i] === '"' || css[i] === "'") {
      const q = css[i];
      i += 1;
      while (i < css.length) {
        if (css[i] === '\\') {
          i += 2;
          continue;
        }
        if (css[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') depth -= 1;
    if (depth === 0) return i;
    i += 1;
  }
  return -1;
}

/**
 * Unwraps CSS `@layer ... { ... }` blocks and extracts custom properties from all
 * top-level `:root` / `@theme` blocks while preventing `.dark` or `@media (prefers-color-scheme: dark)`
 * blocks from overwriting default light tokens (and still supporting bare declarations or dark-only files).
 */
function extractImportCssVars(rawCss: string): Record<string, string> {
  if (!rawCss.trim()) return {};
  // Strip CSS comments first so selectors and declarations parse cleanly
  let css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

  // Unwrap `@layer <name> { ... }` blocks (up to 3 passes for nested layers)
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    let out = '';
    let idx = 0;
    while (idx < css.length) {
      const match = css.slice(idx).match(/@layer\b[^{;]*\{/i);
      if (!match || match.index === undefined) {
        out += css.slice(idx);
        break;
      }
      const start = idx + match.index;
      const openIdx = start + match[0].length - 1;
      const closeIdx = findMatchingBrace(css, openIdx);
      if (closeIdx === -1) {
        out += css.slice(idx);
        break;
      }
      out += css.slice(idx, start) + '\n' + css.slice(openIdx + 1, closeIdx) + '\n';
      idx = closeIdx + 1;
      changed = true;
    }
    css = out;
    if (!changed) break;
  }

  // Scan top-level blocks and collect `:root` / `@theme` blocks separately from non-dark fallbacks & dark-only blocks
  const primaryBlocks: string[] = [];
  const nonDarkFallbackBlocks: string[] = [];
  const darkFallbackBlocks: string[] = [];
  let cursor = 0;
  let foundAnyBlock = false;

  while (cursor < css.length) {
    const openIdx = css.indexOf('{', cursor);
    if (openIdx === -1) break;
    const closeIdx = findMatchingBrace(css, openIdx);
    if (closeIdx === -1) break;
    foundAnyBlock = true;
    const rawHeader = css.slice(cursor, openIdx);
    // Keep only the selector/at-rule after the last semicolon (to skip `@charset`, `@layer foo;`, etc.)
    const lastSemi = rawHeader.lastIndexOf(';');
    const header = (lastSemi >= 0 ? rawHeader.slice(lastSemi + 1) : rawHeader).trim();
    const body = css.slice(openIdx + 1, closeIdx);

    const isDarkConditional =
      /@media[^{]*prefers-color-scheme\s*:\s*dark/i.test(header) ||
      /(?:^|[\s,])(?:\.dark\b|\[data-(?:theme|color-mode|mode|ud-theme-mode|bs-theme)\s*=\s*["']?dark["']?\]|:root\.dark\b|html\.dark\b)/i.test(
        header
      );
    const isAtTheme = /^@theme\b/i.test(header);
    const isRootSelector =
      !isDarkConditional &&
      (/(?:^|,)\s*(?::root|html|:host)(?:\s*(?:,|$))/.test(header) ||
        /(?:^|,)\s*(?::root|html)?\[data-(?:theme|color-mode|mode|bs-theme)\s*=\s*["']?light["']?\](?:\s*(?:,|$))/i.test(
          header
        ));

    if (isAtTheme || isRootSelector) {
      primaryBlocks.push(body);
    } else if (!/@keyframes\b/i.test(header) && /--[a-z0-9_-]+\s*:/i.test(body)) {
      if (isDarkConditional) {
        darkFallbackBlocks.push(body);
      } else {
        nonDarkFallbackBlocks.push(body);
      }
    }
    cursor = closeIdx + 1;
  }

  const merged: Record<string, string> = {};
  const collectFromBody = (bodyText: string) => {
    const parsed = parseTokensCssVars(`:root {\n${bodyText}\n}`);
    for (const [k, v] of Object.entries(parsed)) {
      merged[k] = v;
    }
  };

  if (primaryBlocks.length > 0) {
    for (const b of primaryBlocks) collectFromBody(b);
  } else if (!foundAnyBlock) {
    // Bare custom property declarations without `:root { ... }` (e.g. catppuccin/shadcn-ui themes)
    collectFromBody(css);
  } else if (nonDarkFallbackBlocks.length > 0) {
    for (const b of nonDarkFallbackBlocks) collectFromBody(b);
  } else if (darkFallbackBlocks.length > 0) {
    // E.g. a standalone `.dark { ... }` theme file with no `:root` or light selector
    for (const b of darkFallbackBlocks) collectFromBody(b);
  } else {
    return parseTokensCssVars(rawCss);
  }

  return merged;
}

/**
 * Detects Shadcn/UI CSS variable conventions where `--primary` is the brand accent color,
 * `--accent` is a subtle hover surface background, and `--muted-foreground` is muted ink.
 */
function isShadcnTokenSchema(vars: Record<string, string>): boolean {
  const hasPrimary = Boolean(vars['--primary'] || vars['--color-primary']);
  if (!hasPrimary) return false;
  if (
    vars['--primary-foreground'] ||
    vars['--color-primary-foreground'] ||
    vars['--accent-foreground'] ||
    vars['--color-accent-foreground'] ||
    vars['--muted-foreground'] ||
    vars['--color-muted-foreground'] ||
    vars['--card-foreground'] ||
    vars['--popover'] ||
    vars['--popover-foreground'] ||
    vars['--destructive'] ||
    vars['--sidebar-primary']
  ) {
    return true;
  }
  return Boolean(vars['--background'] && vars['--foreground'] && !vars['--bg']);
}

function resolveCssVarRefsInRecord(
  rawVal: string,
  vars: Record<string, string>,
  depth = 0
): string {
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
    const looked = /^--[a-z0-9_-]+$/.test(varName) ? vars[varName] : undefined;
    if (looked) {
      out += resolveCssVarRefsInRecord(looked, vars, depth + 1);
    } else if (fallback) {
      out += resolveCssVarRefsInRecord(fallback, vars, depth + 1);
    }
    i = p;
  }
  return out.trim();
}

/**
 * Normalizes imported CSS color token values including standard hex/rgb/hsl/oklch,
 * shadcn bare HSL triplets (`222.2 84% 4.9%`), and bare RGB triplets (`15 23 42`).
 */
function normalizeImportedColorValue(rawValue: string | undefined): string | undefined {
  const cleaned = String(rawValue || '')
    .replace(/!important\s*$/i, '')
    .trim();
  if (!cleaned) return undefined;
  if (isValidCssColorInput(cleaned)) return cleaned;
  const bareHsl = cleaned.match(
    /^([+-]?(?:\d+\.?\d*|\.\d+))\s+(\d+\.?\d*)%\s+(\d+\.?\d*)%(?:\s*\/\s*([0-9.]+%?))?$/
  );
  if (bareHsl) {
    const candidate = bareHsl[4]
      ? `hsl(${bareHsl[1]} ${bareHsl[2]}% ${bareHsl[3]}% / ${bareHsl[4]})`
      : `hsl(${bareHsl[1]} ${bareHsl[2]}% ${bareHsl[3]}%)`;
    if (isValidCssColorInput(candidate)) return candidate;
  }
  const bareRgb = cleaned.match(/^(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})$/);
  if (bareRgb) {
    const [r, g, b] = [Number(bareRgb[1]), Number(bareRgb[2]), Number(bareRgb[3])];
    if (r <= 255 && g <= 255 && b <= 255) {
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  return cleaned;
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim().slice(0, 20))
    )
  ).slice(0, 8);
}

function inferCategoryLabel(
  explicit: string | undefined,
  contextText: string,
  fallback = '品牌定制'
): string {
  const cleanExplicit = (explicit || '').trim().slice(0, 24);
  if (cleanExplicit) return cleanExplicit;
  const inferred = inferDesignSystemCategoryFromText(contextText, 'custom-brand');
  return inferred === 'custom-brand'
    ? fallback
    : getDesignSystemCategoryMeta(inferred).label;
}

function buildDraftFromResolvedParts(opts: {
  name: string;
  slugHint?: string;
  category?: string;
  description?: string;
  tags?: string[];
  tokensCss?: string;
  designMd?: string;
  swatchHint?: Partial<DesignSystemCatalogItem['swatch']>;
  detectedFormat: Exclude<ImportDesignSystemFormat, 'auto'>;
  sourceUrl?: string;
  upstreamSlug?: string;
  categoryOverride?: string;
}): ParsedImportDesignSystemDraft {
  const cleanName = (opts.name || '').trim().slice(0, 48) || '导入设计规范';
  const safeCss = sanitizeImportedCss(opts.tokensCss || '');
  const rawMd = String(opts.designMd || '').trim();

  const rawVars = safeCss ? extractImportCssVars(safeCss) : {};
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawVars)) {
    vars[k] = resolveCssVarRefsInRecord(v, rawVars);
  }
  const shadcnSchema = isShadcnTokenSchema(vars);
  const hasMutedForeground = Boolean(vars['--muted-foreground'] || vars['--color-muted-foreground']);

  const pickColor = (...candidates: Array<string | undefined>): string | undefined => {
    for (const c of candidates) {
      const norm = normalizeImportedColorValue(c);
      if (norm && isValidCssColorInput(norm)) return norm;
    }
    return undefined;
  };
  const bgRaw = pickColor(
    vars['--bg'],
    vars['--background'],
    vars['--color-bg'],
    vars['--color-background'],
    vars['--color-canvas'],
    opts.swatchHint?.bg
  );
  const bg = normalizeToHex6(sanitizeCssColor(bgRaw, '#ffffff'), '#ffffff');
  const isDark = isDarkHexColor(bg);
  const defaultSurface = isDark
    ? '#1c1c20'
    : bg.toLowerCase() === '#ffffff' || bg.toLowerCase() === '#fff'
      ? '#fafafa'
      : '#ffffff';
  const surface = normalizeToHex6(
    sanitizeCssColor(
      pickColor(
        vars['--surface'],
        vars['--card'],
        vars['--color-surface'],
        vars['--color-card'],
        vars['--bg-secondary'],
        vars['--popover'],
        vars['--color-popover']
      ),
      defaultSurface
    ),
    defaultSurface
  );
  const candidateFg = normalizeToHex6(
    sanitizeCssColor(
      pickColor(
        vars['--fg'],
        vars['--ink'],
        vars['--foreground'],
        vars['--color-fg'],
        vars['--color-foreground'],
        vars['--color-ink'],
        vars['--color-text'],
        opts.swatchHint?.ink
      ),
      isDark ? '#f4f4f5' : '#171717'
    ),
    isDark ? '#f4f4f5' : '#171717'
  );
  const fgRatio = computeContrastRatio(candidateFg, bg) ?? 0;
  const fg = fgRatio >= 3.5 ? candidateFg : isDark ? '#f4f4f5' : '#171717';

  // In Shadcn/Tailwind schemas, `--muted` is a muted SURFACE background while `--muted-foreground` is muted INK!
  const mutedDefault = (() => {
    const pref = isDark ? '#a1a1aa' : '#5c5c5c';
    if ((computeContrastRatio(pref, bg) ?? 0) >= 2.2) return pref;
    const stronger = isDark ? '#d4d4d8' : '#2f2f2f';
    return (computeContrastRatio(stronger, bg) ?? 0) >= 2.2 ? stronger : fg;
  })();
  const mutedCandidates =
    shadcnSchema || hasMutedForeground
      ? [
          vars['--muted-foreground'],
          vars['--color-muted-foreground'],
          vars['--fg-2'],
          vars['--text-muted'],
          vars['--muted'],
          vars['--color-muted'],
        ]
      : [
          vars['--muted'],
          vars['--fg-2'],
          vars['--muted-foreground'],
          vars['--color-muted'],
          vars['--color-muted-foreground'],
          vars['--text-muted'],
        ];
  const candidateMuted = normalizeToHex6(
    sanitizeCssColor(pickColor(...mutedCandidates), mutedDefault),
    mutedDefault
  );
  const mutedRatio = computeContrastRatio(candidateMuted, bg) ?? 0;
  const muted = mutedRatio >= 2.2 ? candidateMuted : mutedDefault;

  const border = sanitizeCssColor(
    pickColor(vars['--border'], vars['--color-border'], vars['--border-soft']),
    isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
  );

  // In Shadcn/UI schemas, `--primary` is the real brand accent while `--accent` is a subtle hover surface!
  const accentCandidates = shadcnSchema
    ? [
        vars['--primary'],
        vars['--color-primary'],
        vars['--brand'],
        vars['--color-brand'],
        vars['--accent'],
        vars['--color-accent'],
        opts.swatchHint?.accent,
      ]
    : [
        vars['--accent'],
        vars['--primary'],
        vars['--brand'],
        vars['--color-accent'],
        vars['--color-primary'],
        vars['--color-brand'],
        opts.swatchHint?.accent,
      ];
  const candidateAccent = normalizeToHex6(
    sanitizeCssColor(pickColor(...accentCandidates), isDark ? '#e4e4e7' : '#181715'),
    isDark ? '#e4e4e7' : '#181715'
  );
  // Rescue monochrome invisible accents that literally blend into the canvas background (e.g. `#000000` on `#000000`)
  // while leaving vivid bright brand yellows/limes (e.g. `#fcd535` / `#e4f222` on `#ffffff`) untouched!
  const accentInvisibleOnBg =
    (computeContrastRatio(candidateAccent, bg) ?? 0) < 1.15 && colorChromaDelta(candidateAccent) < 0.15;
  const accent = accentInvisibleOnBg ? fg : candidateAccent;
  const accentOnCandidates = shadcnSchema
    ? [
        vars['--primary-foreground'],
        vars['--color-primary-foreground'],
        vars['--accent-on'],
        vars['--accent-foreground'],
      ]
    : [vars['--accent-on'], vars['--primary-foreground'], vars['--color-primary-foreground']];
  const candidateAccentOn = normalizeToHex6(
    sanitizeCssColor(pickColor(...accentOnCandidates), computeContrastOnColor(accent)),
    computeContrastOnColor(accent)
  );
  const accentOnRatio = computeContrastRatio(candidateAccentOn, accent) ?? 0;
  const accentOn = accentOnRatio >= 3.0 ? candidateAccentOn : computeContrastOnColor(accent);

  const radiusStr =
    vars['--radius-md'] || vars['--radius'] || vars['--border-radius'] || vars['--radius-base'] || '';
  const radiusMatch = radiusStr.match(/(\d+(?:\.\d+)?)(px|rem)?/i);
  const radiusPx = radiusMatch
    ? normalizeRadiusPx(
        radiusMatch[2]?.toLowerCase() === 'rem'
          ? Number(radiusMatch[1]) * 16
          : Number(radiusMatch[1]),
        undefined
      )
    : 8;

  const extractedStruct = extractStructuredTokensFromBundle(
    {
      name: cleanName,
      category: opts.category || '品牌定制',
      description: opts.description || '',
      swatch: { accent, bg, ink: fg },
    },
    buildCustomDesignTokensCss({
      name: cleanName,
      slug: opts.slugHint || 'imported',
      bg,
      surface,
      fg,
      muted,
      border,
      accent,
      accentOn,
      fontDisplay: getDefaultFontsForMood(isDark ? 'dark' : 'minimal').fontDisplay,
      fontBody: getDefaultFontsForMood(isDark ? 'dark' : 'minimal').fontBody,
      radius: radiusPx,
      isDark,
    }),
    rawMd
  );

  const styleMood: DesignSystemStyleMood = extractedStruct.styleMood;
  const defaultFonts = getDefaultFontsForMood(styleMood);
  const fontDisplay = sanitizeCssFontStack(
    vars['--font-display'] || vars['--font-heading'] || vars['--font-sans'],
    defaultFonts.fontDisplay
  );
  const fontBody = sanitizeCssFontStack(
    vars['--font-body'] || vars['--font-sans'],
    defaultFonts.fontBody
  );

  // Only keep safeCss verbatim when :root directly defines canonical HiDesign CSS colors
  // AND passes contrast floors without needing WCAG fg / muted / accent / accent-on rescue!
  const hasValidDirectAccentOn = Boolean(
    rawVars['--accent-on'] && isValidCssColorInput(rawVars['--accent-on']) && accentOnRatio >= 3.0
  );
  const hasDirectCoreVars = Boolean(
    !shadcnSchema &&
      !hasMutedForeground &&
      !accentInvisibleOnBg &&
      fgRatio >= 3.5 &&
      mutedRatio >= 2.2 &&
      (!rawVars['--accent-on'] || hasValidDirectAccentOn) &&
      rawVars['--bg'] &&
      isValidCssColorInput(rawVars['--bg']) &&
      ((rawVars['--fg'] && isValidCssColorInput(rawVars['--fg'])) ||
        (rawVars['--ink'] && isValidCssColorInput(rawVars['--ink']))) &&
      rawVars['--accent'] &&
      isValidCssColorInput(rawVars['--accent'])
  );
  let finalTokensCss: string;
  if (safeCss && hasDirectCoreVars) {
    finalTokensCss = safeCss;
  } else {
    const coreCss = buildCustomDesignTokensCss({
      name: cleanName,
      slug: opts.slugHint || 'imported',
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
    if (safeCss && Object.keys(rawVars).length > 0) {
      // Preserve imported extra CSS variables right after canonical core tokens
      const extraDecls = Object.entries(rawVars)
        .filter(
          ([k]) =>
            ![
              '--bg',
              '--surface',
              '--fg',
              '--ink',
              '--muted',
              '--border',
              '--accent',
              '--accent-on',
              '--font-display',
              '--font-body',
              '--radius',
              '--radius-md',
            ].includes(k)
        )
        .slice(0, 80)
        .map(([k, v]) => `  ${k}: ${v};`)
        .join('\n');
      finalTokensCss = extraDecls
        ? coreCss.replace(/\}\s*$/, `\n  /* Imported extra tokens */\n${extraDecls}\n}\n`)
        : coreCss;
    } else {
      finalTokensCss = coreCss;
    }
  }

  const cleanDesc =
    (opts.description || '').trim().slice(0, 240) ||
    `${cleanName}（${isDark ? '深色' : '浅色'}视觉设计规范）`;

  const resolvedCategory =
    (opts.categoryOverride || '').trim().slice(0, 24) ||
    inferCategoryLabel(opts.category, `${cleanName} ${cleanDesc} ${(opts.tags || []).join(' ')}`);

  const finalDesignMd =
    rawMd ||
    buildFallbackDesignMd({
      name: cleanName,
      category: resolvedCategory,
      mood: styleMood,
      description: cleanDesc,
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
    });

  const tags =
    opts.tags && opts.tags.length > 0
      ? sanitizeTags(opts.tags)
      : [isDark ? '深色界面' : '浅色界面', resolvedCategory];

  return {
    name: cleanName,
    slugHint: opts.slugHint,
    category: resolvedCategory,
    description: cleanDesc,
    tags,
    styleMood,
    swatch: { accent, bg, ink: fg },
    tokensCss: finalTokensCss,
    designMd: finalDesignMd,
    detectedFormat: opts.detectedFormat,
    ...(opts.sourceUrl ? { sourceUrl: opts.sourceUrl } : {}),
    ...(opts.upstreamSlug ? { upstreamSlug: opts.upstreamSlug } : {}),
  };
}

// ============================================================================
// W3C Design Tokens (DTCG) & Tokens Studio JSON Parser
// ============================================================================

interface FlatDesignToken {
  path: string[];
  value: unknown;
  type?: string;
}

function isTokenLeaf(node: Record<string, unknown>): boolean {
  return '$value' in node || 'value' in node;
}

function splitCamelToKebab(seg: string): string {
  return seg
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .toLowerCase();
}

function colorSaturationScore(color: string): number {
  const hex = normalizeToHex6(color, '');
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return 0;
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta === 0) return 0;
  const l = (max + min) / 2;
  return delta / (1 - Math.abs(2 * l - 1));
}

function colorChromaDelta(color: string): number {
  const hex = normalizeToHex6(color, '');
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return 0;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
}

function flattenTokenTree(
  obj: Record<string, unknown>,
  prefix: string[] = [],
  inheritedType?: string,
  acc: FlatDesignToken[] = []
): FlatDesignToken[] {
  const groupType =
    typeof obj.$type === 'string'
      ? obj.$type
      : typeof obj.type === 'string'
        ? obj.type
        : inheritedType;

  for (const [key, val] of Object.entries(obj)) {
    if (key === '$root' && val && typeof val === 'object' && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      if (isTokenLeaf(rec) && prefix.length > 0) {
        acc.push({
          path: [...prefix],
          value: '$value' in rec ? rec.$value : rec.value,
          type:
            typeof rec.$type === 'string'
              ? rec.$type
              : typeof rec.type === 'string'
                ? rec.type
                : groupType,
        });
      }
      continue;
    }
    if (key.startsWith('$') || key === 'description' || key === 'extensions') continue;
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    if (isTokenLeaf(rec)) {
      acc.push({
        path: [...prefix, key],
        value: '$value' in rec ? rec.$value : rec.value,
        type:
          typeof rec.$type === 'string'
            ? rec.$type
            : typeof rec.type === 'string'
              ? rec.type
              : groupType,
      });
    } else {
      flattenTokenTree(rec, [...prefix, key], groupType, acc);
    }
  }
  return acc;
}

function resolveTokenAliases(tokens: FlatDesignToken[]): FlatDesignToken[] {
  const byDotPath = new Map<string, FlatDesignToken>();
  const byShortPath = new Map<string, FlatDesignToken>();
  for (const t of tokens) {
    const fullKey = t.path.join('.').toLowerCase();
    byDotPath.set(fullKey, t);
    byDotPath.set(`${fullKey}.$root`, t);
    // Support Figma Tokens Studio top-level set prefixes (e.g. `global.palette.cobalt` referenced as `{palette.cobalt}`)
    if (t.path.length >= 2) {
      const stripped = t.path.slice(1).join('.').toLowerCase();
      if (!byShortPath.has(stripped)) {
        byShortPath.set(stripped, t);
      }
    }
  }
  const lookup = (alias: string): FlatDesignToken | undefined => {
    const low = alias.toLowerCase();
    return byDotPath.get(low) || byDotPath.get(low.replace(/\.\$root$/, '')) || byShortPath.get(low);
  };
  const resolveVal = (val: unknown, depth = 0): unknown => {
    if (depth > 8 || typeof val !== 'string') return val;
    const trimmed = val.trim();
    const exactAlias = trimmed.match(/^\{([a-zA-Z0-9_.$-]+)\}$/);
    if (exactAlias) {
      const target = lookup(exactAlias[1]);
      if (target) return resolveVal(target.value, depth + 1);
    }
    return val;
  };
  return tokens.map((t) => ({ ...t, value: resolveVal(t.value) }));
}

function serializeDtcgTokenValue(value: unknown, type?: string): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(String).join(', ');
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const alpha =
      typeof rec.alpha === 'number' && Number.isFinite(rec.alpha) && rec.alpha < 1
        ? Math.max(0, Math.min(1, rec.alpha))
        : undefined;
    // W3C DTCG 2025.10 Color value object: `{ colorSpace, components, alpha?, hex? }`
    // Preserve `alpha < 1` instead of letting opaque 6-digit `hex` discard opacity!
    if (typeof rec.hex === 'string' && isValidCssColorInput(rec.hex)) {
      const hexTrim = rec.hex.trim();
      if (alpha === undefined) {
        return hexTrim;
      }
      const hex6 = normalizeToHex6(hexTrim, '');
      if (/^#[0-9a-f]{6}$/i.test(hex6)) {
        const r = parseInt(hex6.slice(1, 3), 16);
        const g = parseInt(hex6.slice(3, 5), 16);
        const b = parseInt(hex6.slice(5, 7), 16);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
    }
    if (Array.isArray(rec.components) && rec.components.length >= 3) {
      const nums = rec.components.slice(0, 3).map((n) => Number(n));
      if (nums.every((n) => Number.isFinite(n))) {
        const space = String(rec.colorSpace || 'srgb').toLowerCase();
        if (space === 'srgb' || space === 'display-p3') {
          const [r, g, b] = nums.map((n) => Math.round(Math.max(0, Math.min(1, n)) * 255));
          return alpha !== undefined ? `rgba(${r}, ${g}, ${b}, ${alpha})` : `rgb(${r}, ${g}, ${b})`;
        }
        if (space === 'hsl') {
          return alpha !== undefined
            ? `hsl(${nums[0]} ${nums[1]}% ${nums[2]}% / ${alpha})`
            : `hsl(${nums[0]} ${nums[1]}% ${nums[2]}%)`;
        }
        if (space === 'oklch') {
          return alpha !== undefined
            ? `oklch(${nums[0]} ${nums[1]} ${nums[2]} / ${alpha})`
            : `oklch(${nums[0]} ${nums[1]} ${nums[2]})`;
        }
        if (space === 'oklab') {
          return alpha !== undefined
            ? `oklab(${nums[0]} ${nums[1]} ${nums[2]} / ${alpha})`
            : `oklab(${nums[0]} ${nums[1]} ${nums[2]})`;
        }
      }
    }
    // W3C DTCG 2025.10 Dimension value object: `{ value: 12, unit: "px" }`
    if (
      (typeof rec.value === 'number' || typeof rec.value === 'string') &&
      typeof rec.unit === 'string' &&
      (type === 'dimension' || type === 'borderRadius' || /^(px|rem|em)$/i.test(rec.unit))
    ) {
      return `${rec.value}${rec.unit}`;
    }
    // W3C DTCG 2025.10 Typography composite token: `{ fontFamily, ... }`
    if (typeof rec.fontFamily === 'string' || Array.isArray(rec.fontFamily)) {
      return Array.isArray(rec.fontFamily)
        ? rec.fontFamily.map(String).join(', ')
        : rec.fontFamily.trim();
    }
  }
  return '';
}

function looksLikeDtcgOrTokensStudio(obj: Record<string, unknown>): boolean {
  const flat = flattenTokenTree(obj);
  return flat.length >= 2;
}

function compositeColorOverBgHex(color: string, bgHex: string): string {
  const trimmed = color.trim();
  const rgbaM = trimmed.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*(?:[,/]\s*([0-9.]+%?))?\s*\)$/i
  );
  if (!rgbaM || !rgbaM[4]) return normalizeToHex6(trimmed, '');
  const alphaRaw = rgbaM[4].endsWith('%') ? parseFloat(rgbaM[4]) / 100 : parseFloat(rgbaM[4]);
  if (!Number.isFinite(alphaRaw) || alphaRaw >= 0.99) return normalizeToHex6(trimmed, '');
  const a = Math.max(0, Math.min(1, alphaRaw));
  const bg6 = normalizeToHex6(bgHex, '#ffffff');
  const bgR = parseInt(bg6.slice(1, 3), 16);
  const bgG = parseInt(bg6.slice(3, 5), 16);
  const bgB = parseInt(bg6.slice(5, 7), 16);
  const fgR = Math.max(0, Math.min(255, Number(rgbaM[1])));
  const fgG = Math.max(0, Math.min(255, Number(rgbaM[2])));
  const fgB = Math.max(0, Math.min(255, Number(rgbaM[3])));
  const r = Math.round(fgR * a + bgR * (1 - a));
  const g = Math.round(fgG * a + bgG * (1 - a));
  const b = Math.round(fgB * a + bgB * (1 - a));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

function parseDtcgFromFlatTokens(
  rawTokens: FlatDesignToken[],
  opts: {
    metaName: string;
    metaCategory?: string;
    metaDesc?: string;
    slugHint?: string;
    upstreamSlug?: string;
    categoryOverride?: string;
    sourceUrl?: string;
  }
): ParsedImportDesignSystemDraft {
  // Deduplicate tokens by dot-path keeping the LAST override (so theme contexts cleanly override base tokens)
  const dedupedByKey = new Map<string, FlatDesignToken>();
  for (const t of rawTokens) {
    dedupedByKey.set(t.path.join('.').toLowerCase(), t);
  }
  const tokens = resolveTokenAliases(Array.from(dedupedByKey.values()));
  const extraVars: Array<[string, string]> = [];

  type ScoredColor = { color: string; score: number; key: string };
  const bgCands: ScoredColor[] = [];
  const surfaceCands: ScoredColor[] = [];
  const fgCands: ScoredColor[] = [];
  const mutedCands: ScoredColor[] = [];
  const borderCands: ScoredColor[] = [];
  const accentCands: ScoredColor[] = [];
  const paletteColors: Array<{ key: string; color: string }> = [];

  let radiusPx: number | undefined;
  let radiusScore = -1;
  let fontDisplay: string | undefined;
  let fontBody: string | undefined;

  const isInteractiveState = (k: string) =>
    /(?:^|-)(?:hover|hovered|pressed|down|active|disabled|focus|focused|selected|checked|visited|dragged)(?:$|-)/.test(
      k
    );
  const isSemanticStatus = (k: string) =>
    /(?:^|-)(?:danger|error|negative|destructive|warning|warn|caution|positive|success|info|notice|closed|open|severe|attention|sponsors|done|upsell)(?:$|-)/.test(
      k
    );

  for (const tok of tokens) {
    const joined = tok.path.map(splitCamelToKebab).join('-').replace(/-+/g, '-');
    const cssVarName = `--${joined.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')}`;
    const rawStr = serializeDtcgTokenValue(tok.value, tok.type);
    if (!rawStr) continue;

    const normalizedColor = normalizeImportedColorValue(rawStr);
    const isColor =
      (tok.type === 'color' || Boolean(normalizedColor && isValidCssColorInput(normalizedColor))) &&
      Boolean(normalizedColor && isValidCssColorInput(normalizedColor));

    if (isColor && normalizedColor) {
      if (cssVarName.length > 2 && cssVarName.length <= 48) {
        extraVars.push([cssVarName, normalizedColor]);
      }
      paletteColors.push({ key: joined, color: normalizedColor });

      const statePenalty = isInteractiveState(joined) ? -40 : 0;
      const statusPenalty = isSemanticStatus(joined) ? -60 : 0;
      const semanticBoost = /^(?:semantic|semantic-colors|theme|sys|alias)-/.test(joined) ? 8 : 0;

      // 1. Background / Canvas
      if (
        !statusPenalty &&
        !/(?:^|-)(?:brand|accent|primary|button|btn|input|badge|chip|tag|banner|tooltip|callout|overlay|scrim|selection|highlight|avatar|counter|diff|label|skeleton|timeline|tree|nav|header|menu)(?:-|$)/.test(
          joined
        )
      ) {
        if (
          /^(?:(?:color|semantic|semantic-colors|theme|bg)-)?(?:bg|background|canvas|page|body-background|bg-color-default|background-base-color|background-default|bg-default|bg-primary|bg-canvas)$/.test(
            joined
          )
        ) {
          bgCands.push({ color: normalizedColor, score: 100 + semanticBoost + statePenalty, key: joined });
        } else if (
          /(?:^|-)(?:background-base|body-background|page-background|canvas-default|bg-color-default|bg-canvas|background-default|bg-default|bg-primary|canvas)(?:$|-color$)/.test(
            joined
          )
        ) {
          bgCands.push({ color: normalizedColor, score: 85 + semanticBoost + statePenalty, key: joined });
        } else if (
          /(?:^|-)(?:bg|background|page)(?:$|-(?:primary|default|base)$)/.test(joined) &&
          !/(?:secondary|tertiary|elevated|muted|subtle|inverse|inverted|on-)/.test(joined)
        ) {
          bgCands.push({ color: normalizedColor, score: 70 + semanticBoost + statePenalty, key: joined });
        }
      }

      // 2. Surface / Card / Elevated layer
      if (
        !statusPenalty &&
        !/(?:^|-)(?:brand|accent|primary|text|fg|ink|foreground|border|stroke|icon)(?:-|$)/.test(joined)
      ) {
        if (
          /(?:^|-)(?:surface|surface-card|surface-default|card|card-standout-background|bg-color-muted|background-layer-1|background-elevated|background-default-secondary|bg-secondary|panel|popover|menu-background)(?:$|-color$|-default$|-primary$)/.test(
            joined
          )
        ) {
          surfaceCands.push({ color: normalizedColor, score: 90 + semanticBoost + statePenalty, key: joined });
        } else if (/(?:surface|card|panel|elevated|popover|layer-1|layer-2)/.test(joined)) {
          surfaceCands.push({ color: normalizedColor, score: 65 + semanticBoost + statePenalty, key: joined });
        }
      }

      // 3. Foreground / Primary Text
      if (
        !statusPenalty &&
        !/(?:^|-)(?:brand|accent|button|btn|on-|inverse|inverted|muted|secondary|tertiary|subtle|disabled|placeholder|link|bg|background|border|icon)(?:-|$)/.test(
          joined
        )
      ) {
        if (
          /^(?:(?:color|semantic|semantic-colors|theme)-)?(?:fg|foreground|ink|text|body-text|fg-color-default|text-default|text-primary|fg-default|fg-primary|neutral-content-color-default)$/.test(
            joined
          )
        ) {
          fgCands.push({ color: normalizedColor, score: 100 + semanticBoost + statePenalty, key: joined });
        } else if (
          /(?:^|-)(?:fg|foreground|ink|text|body-text|fg-color|content-color)(?:$|-(?:primary|default|base)$)/.test(
            joined
          )
        ) {
          fgCands.push({ color: normalizedColor, score: 80 + semanticBoost + statePenalty, key: joined });
        }
      }

      // 4. Muted Text
      if (
        !statusPenalty &&
        !/(?:^|-)(?:bg|background|surface|border|fill|button|brand|accent)(?:-|$)/.test(joined)
      ) {
        if (
          /(?:^|-)(?:muted-foreground|fg-color-muted|text-muted|text-secondary|text-default-secondary|body-subtext|fg-muted|fg-2|secondary-text|ink-muted|subtle-text)(?:$|-color$)/.test(
            joined
          )
        ) {
          mutedCands.push({ color: normalizedColor, score: 95 + semanticBoost + statePenalty, key: joined });
        } else if (/(?:^|-)(?:muted|subtext|subtle)(?:$|-)/.test(joined)) {
          mutedCands.push({ color: normalizedColor, score: 65 + semanticBoost + statePenalty, key: joined });
        }
      }

      // 5. Border / Divider
      if (!statusPenalty && !/(?:^|-)(?:brand|accent|primary|focus|ring)(?:-|$)/.test(joined)) {
        if (
          /(?:^|-)(?:border|border-default|border-color-default|color-border-default|body-divider|variant-border|divider|hairline|stroke)(?:$|-default$|-color$|-primary$)/.test(
            joined
          )
        ) {
          borderCands.push({ color: normalizedColor, score: 90 + semanticBoost + statePenalty, key: joined });
        } else if (/(?:border|divider|stroke|outline|hairline)/.test(joined)) {
          borderCands.push({ color: normalizedColor, score: 60 + semanticBoost + statePenalty, key: joined });
        }
      }

      // 6. Brand Accent / Primary CTA
      if (
        !statusPenalty &&
        !/(?:^|-)(?:on-|foreground|text|content|subtle|secondary|tertiary|wash|tint|pale|soft|border|stroke|outline)(?:-|$)/.test(
          joined
        )
      ) {
        const chromaBoost = colorChromaDelta(normalizedColor) >= 0.18 ? 15 : 0;
        if (
          /^(?:(?:color|semantic|semantic-colors|theme)-)?(?:accent|primary|brand|accent-primary|brand-primary|background-brand|bg-color-accent-emphasis|accent-background-color-default|primary-button-background|accent-button-background|accent-visual-color|cta)$/.test(
            joined
          )
        ) {
          accentCands.push({
            color: normalizedColor,
            score: 105 + semanticBoost + statePenalty + chromaBoost,
            key: joined,
          });
        } else if (
          /(?:^|-)(?:accent-background|bg-color-accent-emphasis|background-brand|primary-button-background|accent-button-background|accent-visual|brand-primary|accent-primary)(?:$|-default$|-color$)/.test(
            joined
          )
        ) {
          accentCands.push({
            color: normalizedColor,
            score: 95 + semanticBoost + statePenalty + chromaBoost,
            key: joined,
          });
        } else if (
          /(?:^|-)(?:accent|primary|brand|cta|highlight)(?:$|-(?:default|base|emphasis|500|600|700|800|60|70)$)/.test(
            joined
          ) &&
          !/(?:bg-primary|background-primary|text-primary|fg-primary|surface-primary)/.test(joined)
        ) {
          accentCands.push({
            color: normalizedColor,
            score: 80 + semanticBoost + statePenalty + chromaBoost,
            key: joined,
          });
        } else if (/(?:^|-)(?:accent|primary|brand)(?:-|$)/.test(joined) && !/(?:bg|background)/.test(joined)) {
          // Deprioritize extreme tint steps (e.g. 50/100/200) compared to mid-deep steps (500-800)
          const stepMatch = joined.match(/-(\d{2,4})$/);
          const stepNum = stepMatch ? Number(stepMatch[1]) : 500;
          const stepAdj =
            stepNum >= 500 && stepNum <= 900 ? 10 : stepNum >= 50 && stepNum <= 80 ? 10 : -15;
          accentCands.push({
            color: normalizedColor,
            score: 55 + semanticBoost + statePenalty + chromaBoost + stepAdj,
            key: joined,
          });
        }
      }
      continue;
    }

    if (tok.type === 'fontFamily' || tok.type === 'typography' || /font/.test(joined)) {
      const cleanedFont = sanitizeCssFontStack(rawStr, '');
      if (cleanedFont && !/^\d+(?:\.\d+)?(?:px|rem|em|%)?$/.test(cleanedFont)) {
        if (!fontDisplay && /(?:display|heading|title|serif|hero)/.test(joined)) {
          fontDisplay = cleanedFont;
        } else if (!fontBody && /(?:body|sans|base|text|default|ui)/.test(joined)) {
          fontBody = cleanedFont;
        }
      }
      continue;
    }

    if (tok.type === 'borderRadius' || tok.type === 'dimension' || /radius/.test(joined)) {
      if (/radius/.test(joined) && !/(?:full|pill|round|circle)/.test(joined)) {
        const m = rawStr.match(/^(\d+(?:\.\d+)?)(px|rem)?$/i);
        if (m) {
          const px = m[2]?.toLowerCase() === 'rem' ? Number(m[1]) * 16 : Number(m[1]);
          if (Number.isFinite(px) && px >= 0 && px <= 32) {
            const sc = /(?:^|-)(?:md|base|default|medium)(?:$|-)/.test(joined) ? 2 : 1;
            if (sc > radiusScore) {
              radiusPx = Math.round(px);
              radiusScore = sc;
            }
          }
        }
      }
    }
  }

  const pickBest = (list: ScoredColor[]): string | undefined => {
    if (list.length === 0) return undefined;
    list.sort((a, b) => b.score - a.score);
    return list[0].color;
  };

  let bg = pickBest(bgCands);
  let surface = pickBest(surfaceCands);
  let fg = pickBest(fgCands);
  let muted = pickBest(mutedCands);
  let border = pickBest(borderCands);
  let accent = pickBest(accentCands);

  // Pure palette scale fallback (e.g. IBM Carbon `colors.tokens.json`, Apple HIG `color/light|dark.tokens.json`, Shopify Polaris `colors.tokens.json`)
  if (!bg && paletteColors.length > 0) {
    const sysGray6 = paletteColors.find((p) => /(?:^|-)system-gray-?6$/.test(p.key));
    const whiteTok = paletteColors.find((p) => /(?:^|-)(?:white|white-0|gray-10|grey-10)$/.test(p.key));
    if (sysGray6) {
      bg = sysGray6.color;
    } else if (whiteTok) {
      bg = whiteTok.color;
    }
  }

  const finalBg = normalizeToHex6(sanitizeCssColor(bg, '#ffffff'), '#ffffff');
  const isDark = isDarkHexColor(finalBg);

  if (!surface && paletteColors.length > 0) {
    const sysGray5 = paletteColors.find((p) => /(?:^|-)system-gray-?5$/.test(p.key));
    if (sysGray5 && isDarkHexColor(sysGray5.color) === isDark) {
      surface = sysGray5.color;
    }
  }
  if (surface && isDarkHexColor(surface) !== isDark) {
    const polarityMatch = surfaceCands.find((c) => isDarkHexColor(c.color) === isDark);
    surface = polarityMatch?.color;
  }

  if (!fg && paletteColors.length > 0) {
    const inkCand = paletteColors.find(
      (p) =>
        /(?:^|-)(?:black|black-100|gray-100|grey-100|gray-900|ink)$/.test(p.key) &&
        (computeContrastRatio(p.color, finalBg) ?? 0) >= 4.5
    );
    if (inkCand) fg = inkCand.color;
  }

  if (!accent && paletteColors.length > 0) {
    const palAccent =
      paletteColors.find((p) => /(?:^|-)(?:system-blue|blue-60|blue-600|blue-500|indigo|blue)$/.test(p.key)) ||
      paletteColors.find((p) => colorChromaDelta(p.color) >= 0.25 && colorSaturationScore(p.color) >= 0.35);
    if (palAccent) accent = palAccent.color;
  }

  const finalSurface = normalizeToHex6(
    sanitizeCssColor(surface, isDark ? '#1c1c20' : '#fafafa'),
    isDark ? '#1c1c20' : '#fafafa'
  );
  const candidateFg = normalizeToHex6(
    sanitizeCssColor(fg, isDark ? '#f4f4f5' : '#171717'),
    isDark ? '#f4f4f5' : '#171717'
  );
  const finalFg =
    (computeContrastRatio(candidateFg, finalBg) ?? 0) >= 3.5
      ? candidateFg
      : isDark
        ? '#f4f4f5'
        : '#171717';
  const mutedFallback = isDark ? '#a1a1aa' : '#5c5c5c';
  const compositedMuted = muted ? compositeColorOverBgHex(muted, finalBg) : '';
  const candidateMuted = normalizeToHex6(sanitizeCssColor(compositedMuted || muted, mutedFallback), mutedFallback);
  const finalMuted =
    (computeContrastRatio(candidateMuted, finalBg) ?? 0) >= 2.2 &&
    candidateMuted.toLowerCase() !== finalFg.toLowerCase()
      ? candidateMuted
      : mutedFallback;
  const finalBorder = sanitizeCssColor(
    border,
    isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
  );
  const finalAccent = normalizeToHex6(
    sanitizeCssColor(accent, isDark ? '#e4e4e7' : '#1d4ed8'),
    isDark ? '#e4e4e7' : '#1d4ed8'
  );
  const finalAccentOn = computeContrastOnColor(finalAccent);
  const defaultFonts = getDefaultFontsForMood(isDark ? 'dark' : 'minimal');

  const metaName = opts.metaName.trim().slice(0, 48) || 'Design Tokens 规范';
  const metaDesc =
    (opts.metaDesc || '').trim().slice(0, 240) ||
    `从 Design Tokens（${tokens.length} 项变量）导入的视觉规范`;

  let tokensCss = buildCustomDesignTokensCss({
    name: metaName,
    slug: opts.slugHint || 'imported-dtcg',
    bg: finalBg,
    surface: finalSurface,
    fg: finalFg,
    muted: finalMuted,
    border: finalBorder,
    accent: finalAccent,
    accentOn: finalAccentOn,
    fontDisplay: fontDisplay || defaultFonts.fontDisplay,
    fontBody: fontBody || defaultFonts.fontBody,
    radius: radiusPx ?? 8,
    isDark,
  });

  if (extraVars.length > 0) {
    const dedup = new Map<string, string>();
    for (const [k, v] of extraVars.slice(0, 60)) {
      if (!dedup.has(k)) dedup.set(k, v);
    }
    const lines = Array.from(dedup.entries())
      .filter(
        ([k]) =>
          !['--bg', '--surface', '--fg', '--ink', '--muted', '--border', '--accent', '--accent-on'].includes(
            k
          )
      )
      .map(([k, v]) => `  ${k}: ${v};`)
      .join('\n');
    if (lines) {
      tokensCss = tokensCss.replace(/\}\s*$/, `\n  /* Imported DTCG tokens */\n${lines}\n}\n`);
    }
  }

  return buildDraftFromResolvedParts({
    name: metaName,
    slugHint: opts.slugHint,
    upstreamSlug: opts.upstreamSlug,
    category: opts.metaCategory,
    description: metaDesc,
    tokensCss,
    swatchHint: { accent: finalAccent, bg: finalBg, ink: finalFg },
    detectedFormat: 'w3c-dtcg',
    sourceUrl: opts.sourceUrl,
    categoryOverride: opts.categoryOverride,
  });
}

function parseDtcgJson(
  obj: Record<string, unknown>,
  opts: {
    nameHint?: string;
    categoryOverride?: string;
    sourceUrl?: string;
    upstreamSlug?: string;
  }
): ParsedImportDesignSystemDraft {
  const flat = flattenTokenTree(obj);
  const metaName =
    (typeof obj.$name === 'string' && obj.$name.trim()) ||
    (typeof obj.name === 'string' && obj.name.trim()) ||
    opts.nameHint ||
    'Design Tokens 规范';
  const metaDesc =
    (typeof obj.$description === 'string' && obj.$description.trim()) ||
    (typeof obj.description === 'string' && obj.description.trim()) ||
    undefined;

  return parseDtcgFromFlatTokens(flat, {
    metaName,
    metaCategory: typeof obj.category === 'string' ? obj.category : undefined,
    metaDesc,
    upstreamSlug: opts.upstreamSlug,
    categoryOverride: opts.categoryOverride,
    sourceUrl: opts.sourceUrl,
  });
}

const DTCG_THEME_VARIANT_FILE_RE =
  /(?:^|[\\/._-])(theme[-_]?(?:light|dark|default|inverted|dimmed|high[-_]?contrast)|(?:^|[\\/])(?:light|dark|default|inverted)(?:[-_]ax)?)(?:\.tokens)?\.json$/i;

const DTCG_THEME_OVERLAY_FILE_RE =
  /(?:^|[\\/])(light|dark)[._-](?:high[-_]?contrast|hc|dimmed|colorblind|protanopia|tritanopia)(?:\.tokens)?\.json$/i;

/**
 * Merges multiple split W3C DTCG `.tokens.json` files (e.g. `base.tokens.json` +
 * `theme-light.tokens.json` + `theme-dark.tokens.json`) so cross-file `{...}` aliases
 * resolve cleanly. Produces one draft per theme variant when multiple theme files are present,
 * or one unified draft when files represent complementary token sets (colors + typography + size).
 */
export function parseDtcgTokenFiles(
  files: readonly ImportDesignSystemFileInput[],
  opts: {
    nameHint?: string;
    variantLabel?: string;
    preserveFileOrder?: boolean;
    upstreamSlug?: string;
    categoryOverride?: string;
    sourceUrl?: string;
  } = {}
): ParsedImportDesignSystemDraft[] {
  const parsedFiles: Array<{
    name: string;
    obj: Record<string, unknown>;
    tokens: FlatDesignToken[];
    themeLabel: string | null;
    isThemeOverlay: boolean;
  }> = [];

  for (const f of files) {
    try {
      const parsed = JSON.parse(f.content);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      const tokens = flattenTokenTree(obj);
      if (tokens.length === 0) continue;
      const baseName = f.name.split(/[\\/]/).pop() || f.name;
      const isThemeOverlay = DTCG_THEME_OVERLAY_FILE_RE.test(baseName);
      const themeMatch = isThemeOverlay ? null : baseName.match(DTCG_THEME_VARIANT_FILE_RE);
      const rawTheme = themeMatch?.[1]
        ?.replace(/^theme[-_]?/i, '')
        .replace(/[-_]+/g, ' ')
        .trim();
      const themeLabel = rawTheme
        ? rawTheme.replace(/\b[a-z]/g, (c) => c.toUpperCase())
        : null;
      parsedFiles.push({ name: f.name, obj, tokens, themeLabel, isThemeOverlay });
    } catch {
      // skip invalid JSON
    }
  }

  if (parsedFiles.length === 0) return [];

  const themeFiles = parsedFiles.filter((p) => p.themeLabel !== null);
  // Exclude theme-specific accessibility/dimmed overlays (e.g. `dark.colorblind.tokens.json`)
  // from `sharedBaseTokens` so they never pollute unrelated light/dark themes in resolver-less directories!
  const baseFiles = parsedFiles.filter((p) => p.themeLabel === null && !p.isThemeOverlay);

  const inferSystemName = (): string => {
    if (opts.nameHint && opts.nameHint !== '导入设计规范') return opts.nameHint;
    for (const p of parsedFiles) {
      if (typeof p.obj.$name === 'string' && p.obj.$name.trim()) return p.obj.$name.trim();
      if (typeof p.obj.name === 'string' && p.obj.name.trim()) return p.obj.name.trim();
    }
    return inferNameFromPathOrUrl(files[0]?.name, opts.sourceUrl);
  };

  const baseName = inferSystemName();

  // If caller provided an exact resolver resolution order (`preserveFileOrder` / `variantLabel`),
  // merge all files strictly in the caller's exact order so later overlay layers (e.g. `light.high-contrast.tokens.json`)
  // are NEVER reshuffled behind earlier base/theme layers!
  if (opts.preserveFileOrder || opts.variantLabel) {
    const mergedTokens: FlatDesignToken[] = [];
    for (const pf of parsedFiles) mergedTokens.push(...pf.tokens);
    const metaDesc = parsedFiles
      .map((p) => (typeof p.obj.$description === 'string' ? p.obj.$description.trim() : ''))
      .find(Boolean);
    return [
      parseDtcgFromFlatTokens(mergedTokens, {
        metaName: baseName,
        metaDesc,
        upstreamSlug: opts.upstreamSlug,
        categoryOverride: opts.categoryOverride,
        sourceUrl: opts.sourceUrl,
      }),
    ];
  }

  if (themeFiles.length <= 1) {
    const mergedTokens: FlatDesignToken[] = [];
    for (const bf of baseFiles) mergedTokens.push(...bf.tokens);
    for (const tf of themeFiles) mergedTokens.push(...tf.tokens);
    if (mergedTokens.length === 0) {
      for (const pf of parsedFiles) mergedTokens.push(...pf.tokens);
    }
    const metaDesc = parsedFiles
      .map((p) => (typeof p.obj.$description === 'string' ? p.obj.$description.trim() : ''))
      .find(Boolean);
    return [
      parseDtcgFromFlatTokens(mergedTokens, {
        metaName: baseName,
        metaDesc,
        upstreamSlug: opts.upstreamSlug,
        categoryOverride: opts.categoryOverride,
        sourceUrl: opts.sourceUrl,
      }),
    ];
  }

  // Multiple theme variant files (e.g. `theme-light.tokens.json` + `theme-dark.tokens.json`):
  // combine shared base files with each theme variant independently!
  const sharedBaseTokens: FlatDesignToken[] = [];
  for (const bf of baseFiles) sharedBaseTokens.push(...bf.tokens);

  // Prioritize light/dark/default/inverted first, cap at 6 variants per directory
  const sortedThemes = [...themeFiles].sort((a, b) => {
    const rank = (lbl: string) => {
      const low = lbl.toLowerCase();
      if (low === 'light' || low === 'default') return 0;
      if (low === 'dark' || low === 'inverted') return 1;
      if (/ax|high contrast/i.test(low)) return 4;
      return 2;
    };
    return rank(a.themeLabel || '') - rank(b.themeLabel || '');
  });

  const drafts: ParsedImportDesignSystemDraft[] = [];
  for (const tf of sortedThemes.slice(0, 6)) {
    const combined = [...sharedBaseTokens, ...tf.tokens];
    const variantSuffix = tf.themeLabel ? ` (${tf.themeLabel})` : '';
    const variantSlugPart = (tf.themeLabel || 'theme').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const upstreamSlug = opts.upstreamSlug
      ? `${opts.upstreamSlug}-${variantSlugPart}`
      : undefined;
    drafts.push(
      parseDtcgFromFlatTokens(combined, {
        metaName: `${baseName}${variantSuffix}`.slice(0, 48),
        upstreamSlug,
        slugHint: upstreamSlug,
        categoryOverride: opts.categoryOverride,
        sourceUrl: opts.sourceUrl,
      })
    );
  }
  return drafts;
}

// ============================================================================
// Tailwind Config / @theme / Shadcn CSS Parser
// ============================================================================

function parseTailwindThemeCss(
  css: string,
  opts: { nameHint?: string; categoryOverride?: string; sourceUrl?: string }
): ParsedImportDesignSystemDraft {
  const safeName =
    opts.nameHint && opts.nameHint !== '导入设计规范' ? opts.nameHint : 'CSS 变量设计规范';
  return buildDraftFromResolvedParts({
    name: safeName,
    tokensCss: css,
    detectedFormat: /@theme\b/i.test(css) ? 'tailwind-config' : 'css-tokens',
    sourceUrl: opts.sourceUrl,
    categoryOverride: opts.categoryOverride,
  });
}

function parseTailwindJsonObject(
  obj: Record<string, unknown>,
  opts: { nameHint?: string; categoryOverride?: string; sourceUrl?: string }
): ParsedImportDesignSystemDraft | null {
  const themeRoot =
    (obj.theme && typeof obj.theme === 'object' ? (obj.theme as Record<string, unknown>) : obj) ||
    obj;
  const extend =
    themeRoot.extend && typeof themeRoot.extend === 'object'
      ? (themeRoot.extend as Record<string, unknown>)
      : themeRoot;
  const colors =
    (extend.colors && typeof extend.colors === 'object'
      ? (extend.colors as Record<string, unknown>)
      : themeRoot.colors && typeof themeRoot.colors === 'object'
        ? (themeRoot.colors as Record<string, unknown>)
        : null);
  if (!colors) return null;

  const flatColors: Record<string, string> = {};
  const walkColors = (node: Record<string, unknown>, prefix = '') => {
    for (const [k, v] of Object.entries(node)) {
      const key = prefix ? `${prefix}-${k}` : k;
      if (typeof v === 'string' && isValidCssColorInput(v)) {
        flatColors[key.toLowerCase()] = v.trim();
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        walkColors(v as Record<string, unknown>, key);
      }
    }
  };
  walkColors(colors);
  if (Object.keys(flatColors).length === 0) return null;

  const pick = (re: RegExp): string | undefined => {
    for (const [k, v] of Object.entries(flatColors)) {
      if (re.test(k)) return v;
    }
    return undefined;
  };
  const bg = sanitizeCssColor(pick(/^(?:bg|background|canvas|surface-canvas)$/), '#ffffff');
  const isDark = isDarkHexColor(bg);
  const surface = sanitizeCssColor(pick(/(?:surface|card|panel)/), isDark ? '#1c1c20' : '#fafafa');
  const fg = sanitizeCssColor(pick(/^(?:fg|foreground|ink|text)$/), isDark ? '#f4f4f5' : '#171717');
  const muted = sanitizeCssColor(pick(/(?:muted|subtle|secondary-text)/), isDark ? '#a1a1aa' : '#5c5c5c');
  const border = sanitizeCssColor(
    pick(/border|divider/),
    isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
  );
  const accent = sanitizeCssColor(
    pick(/(?:primary|accent|brand)(?:-default|-500|-600)?$/),
    Object.values(flatColors)[0] || '#1d4ed8'
  );
  const accentOn = computeContrastOnColor(accent);

  const fontFam =
    (extend.fontFamily && typeof extend.fontFamily === 'object'
      ? (extend.fontFamily as Record<string, unknown>)
      : null) || {};
  const toStack = (v: unknown) =>
    Array.isArray(v) ? v.map(String).join(', ') : typeof v === 'string' ? v : '';
  const defaultFonts = getDefaultFontsForMood(isDark ? 'dark' : 'minimal');
  const fontDisplay = sanitizeCssFontStack(
    toStack(fontFam.display || fontFam.heading || fontFam.sans),
    defaultFonts.fontDisplay
  );
  const fontBody = sanitizeCssFontStack(
    toStack(fontFam.body || fontFam.sans),
    defaultFonts.fontBody
  );

  const radii =
    (extend.borderRadius && typeof extend.borderRadius === 'object'
      ? (extend.borderRadius as Record<string, unknown>)
      : null) || {};
  const rawRadius = String(radii.md || radii.DEFAULT || radii.lg || '');
  const rMatch = rawRadius.match(/(\d+(?:\.\d+)?)(px|rem)?/i);
  const radius = rMatch
    ? normalizeRadiusPx(
        rMatch[2]?.toLowerCase() === 'rem' ? Number(rMatch[1]) * 16 : Number(rMatch[1]),
        undefined
      )
    : 8;

  const tokensCss = buildCustomDesignTokensCss({
    name: opts.nameHint || 'Tailwind 主题规范',
    slug: 'imported-tailwind',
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
  });

  return buildDraftFromResolvedParts({
    name: (typeof obj.name === 'string' && obj.name.trim()) || opts.nameHint || 'Tailwind 主题规范',
    description: '从 Tailwind 主题配置导入的设计规范',
    tokensCss,
    swatchHint: { accent, bg, ink: fg },
    detectedFormat: 'tailwind-config',
    sourceUrl: opts.sourceUrl,
    categoryOverride: opts.categoryOverride,
  });
}

// ============================================================================
// YAML Frontmatter + Markdown DESIGN.md Parser
// ============================================================================

interface ParsedDesignFrontmatter {
  name?: string;
  title?: string;
  description?: string;
  category?: string;
  tags: string[];
  colors: Record<string, string>;
  typography: Array<{ key: string; fontFamily: string }>;
  radii: Record<string, string>;
}

function parseYamlScalarValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  // Double-quoted YAML string: extract up to closing unescaped quote (preserves `#rrggbb`, ignores trailing comment)
  if (trimmed.startsWith('"')) {
    let out = '';
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === '\\' && i + 1 < trimmed.length) {
        out += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (trimmed[i] === '"') {
        return out.trim();
      }
      out += trimmed[i];
    }
    return trimmed.slice(1).trim();
  }
  // Single-quoted YAML string
  if (trimmed.startsWith("'")) {
    let out = '';
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "'" && trimmed[i + 1] === "'") {
        out += "'";
        i += 1;
        continue;
      }
      if (trimmed[i] === "'") {
        return out.trim();
      }
      out += trimmed[i];
    }
    return trimmed.slice(1).trim();
  }
  // Unquoted value: strip `# comment` ONLY when preceded by whitespace (never strips leading `#rrggbb` hex colors!)
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function parseYamlFrontmatter(markdown: string): {
  frontmatter: ParsedDesignFrontmatter | null;
  body: string;
} {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) {
    return { frontmatter: null, body: markdown };
  }

  const rawYaml = fmMatch[1];
  const body = markdown.slice(fmMatch[0].length);
  const lines = rawYaml.split(/\r?\n/);

  const fm: ParsedDesignFrontmatter = {
    tags: [],
    colors: {},
    typography: [],
    radii: {},
  };

  const sectionStack: Array<{ indent: number; key: string }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;

    const indent = line.match(/^([ \t]*)/)?.[1].replace(/\t/g, '  ').length ?? 0;
    const trimmed = line.trim();

    // YAML list item `- value`
    if (trimmed.startsWith('- ')) {
      while (sectionStack.length > 0 && sectionStack[sectionStack.length - 1].indent >= indent) {
        sectionStack.pop();
      }
      const parentKey = sectionStack[sectionStack.length - 1]?.key.toLowerCase();
      if (parentKey === 'tags') {
        const val = parseYamlScalarValue(trimmed.slice(2));
        if (val) fm.tags.push(val);
      }
      continue;
    }

    const kvMatch = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kvMatch) continue;

    const rawKey = kvMatch[1];
    const keyLow = rawKey.toLowerCase();
    const rawRest = kvMatch[2].trim();

    while (sectionStack.length > 0 && sectionStack[sectionStack.length - 1].indent >= indent) {
      sectionStack.pop();
    }

    // Block scalar (`|` / `>` / `|-` / `>-`)
    if (/^[|>][+-]?$/.test(rawRest)) {
      const blockLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (!nextLine.trim()) {
          blockLines.push('');
          j += 1;
          continue;
        }
        const nextIndent = nextLine.match(/^([ \t]*)/)?.[1].replace(/\t/g, '  ').length ?? 0;
        if (nextIndent <= indent) break;
        blockLines.push(nextLine.trim());
        j += 1;
      }
      i = j - 1;
      const joinedBlock = blockLines.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      if (sectionStack.length === 0 && keyLow === 'description' && joinedBlock) {
        fm.description = joinedBlock;
      }
      continue;
    }

    // Section opener (no inline value)
    if (!rawRest) {
      sectionStack.push({ indent, key: keyLow });
      continue;
    }

    const val = parseYamlScalarValue(rawRest);
    if (!val) continue;

    if (sectionStack.length === 0) {
      if (keyLow === 'name') fm.name = val;
      else if (keyLow === 'title') fm.title = val;
      else if (keyLow === 'description') fm.description = val;
      else if (keyLow === 'category') fm.category = val;
      else if (
        keyLow === 'rounded' ||
        keyLow === 'radius' ||
        keyLow === 'borderradius' ||
        keyLow === 'border-radius'
      ) {
        fm.radii.default = val;
      } else if (keyLow === 'tags' && val.startsWith('[') && val.endsWith(']')) {
        for (const item of val.slice(1, -1).split(',')) {
          const cleaned = parseYamlScalarValue(item);
          if (cleaned) fm.tags.push(cleaned);
        }
      }
      continue;
    }

    const rootSection = sectionStack[0].key;
    const subPath = [...sectionStack.slice(1).map((s) => s.key), keyLow].join('-');

    if (rootSection === 'colors' || rootSection === 'palette') {
      fm.colors[subPath] = val;
    } else if (rootSection === 'rounded' || rootSection === 'radius' || rootSection === 'borderradius' || rootSection === 'radii') {
      fm.radii[subPath] = val;
    } else if (rootSection === 'typography' || rootSection === 'fonts') {
      if (keyLow === 'fontfamily' || keyLow === 'font-family' || keyLow === 'family') {
        const groupKey = sectionStack[sectionStack.length - 1]?.key || 'body';
        fm.typography.push({ key: groupKey, fontFamily: val });
      } else if (sectionStack.length === 1 && /display|heading|title|body|sans|serif|ui/i.test(keyLow)) {
        fm.typography.push({ key: keyLow, fontFamily: val });
      }
    }
  }

  return { frontmatter: fm, body };
}

function ensureReadableFontStack(rawFont: string, preferSerif = false): string {
  const cleaned = sanitizeCssFontStack(rawFont, '');
  if (!cleaned) return '';
  const hasGenericFallback = cleaned
    .split(',')
    .some((part) =>
      /^(?:sans-serif|serif|monospace|system-ui|ui-sans-serif|ui-serif|ui-monospace)$/i.test(
        part.trim()
      )
    );
  if (hasGenericFallback) {
    return cleaned;
  }
  const hasQuotesOrSpaces = /["',]/.test(cleaned);
  const primary = hasQuotesOrSpaces ? cleaned : `"${cleaned}"`;
  const looksSerif =
    preferSerif ||
    /(?:(?<!sans-)\bserif\b|\b(?:georgia|garamond|playfair|merriweather|newsreader|songti|jjannon)\b)/i.test(
      cleaned
    );
  return sanitizeCssFontStack(
    looksSerif
      ? `${primary}, "Noto Serif SC", Georgia, serif`
      : `${primary}, "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif`,
    ''
  );
}

function extractFrontmatterDesignTokens(fm: ParsedDesignFrontmatter): {
  bg?: string;
  surface?: string;
  fg?: string;
  muted?: string;
  border?: string;
  accent?: string;
  accentOn?: string;
  fontDisplay?: string;
  fontBody?: string;
  radiusPx?: number;
  extraColors: Array<[string, string]>;
} {
  const colorEntries = Object.entries(fm.colors)
    .map(([k, v]) => [k.toLowerCase(), normalizeImportedColorValue(v) || ''] as const)
    .filter(([, v]) => Boolean(v && isValidCssColorInput(v)));

  const colorMap = new Map<string, string>(colorEntries);
  const pickExact = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = colorMap.get(k);
      if (v) return v;
    }
    return undefined;
  };
  const pickMatching = (
    re: RegExp,
    predicate?: (key: string, color: string) => boolean
  ): string | undefined => {
    for (const [k, v] of colorEntries) {
      if (re.test(k) && (!predicate || predicate(k, v))) return v;
    }
    return undefined;
  };

  // Inspect declared `ink` polarity so dual-mode palettes (`canvas-light` + `canvas-dark` / `canvas-night`)
  // choose the canvas mode that matches the declared primary `ink` color!
  const primaryInkHint = pickExact('ink', 'fg', 'foreground', 'text', 'ink-primary', 'body-strong');
  const inkIsLight = primaryInkHint ? !isDarkHexColor(primaryInkHint) : false;

  const dualLightBg = pickExact(
    'canvas-light',
    'surface-canvas-light',
    'bg-light',
    'background-light',
    'canvas-cream',
    'canvas-day'
  );
  const dualDarkBg = pickExact(
    'canvas-dark',
    'canvas-night',
    'surface-canvas-dark',
    'bg-dark',
    'background-dark',
    'surface-night'
  );

  const bg =
    pickExact('canvas', 'bg', 'background', 'page', 'page-bg', 'ground', 'base', 'canvas-primary', 'bg-primary') ||
    pickMatching(/^(?:canvas|bg|background|page)(?:-default|-primary|-base)?$/) ||
    (inkIsLight ? dualDarkBg || dualLightBg : dualLightBg || dualDarkBg) ||
    pickExact('canvas-soft');

  const isDark = bg ? isDarkHexColor(bg) : false;

  // Polarity-aware surface selection so light pages with dark footer/hero sections (`surface-dark: #000000`)
  // pick their light surface (`surface-soft: #f7f7f7` / `surface-card: #ffffff` / `panel: #f6f8f9`)!
  const surfacePredicate = (key: string, col: string) => {
    if (!isDark && /(?:^|-)(?:dark|black|night|footer|inverse)(?:$|-)/.test(key)) return false;
    if (isDark && /(?:^|-)(?:light|white|day|inverse)(?:$|-)/.test(key)) return false;
    if (bg && isDarkHexColor(col) !== isDark) return false;
    if (colorChromaDelta(col) > 0.35 && !/^(?:surface|surface-card|card|panel)$/.test(key)) return false;
    return true;
  };
  const surface =
    [
      'surface-card',
      'surface',
      'card',
      'panel',
      'surface-soft',
      'surface-soft-light',
      'surface-strong-light',
      'surface-press-light',
      'surface-card-dark',
      'surface-dark-card',
      'surface-elevated-dark',
      'surface-dark-elevated',
      'canvas-soft',
      'canvas-cream',
      'canvas-cool',
      'surface-subtle',
      'surface-pill',
      'fog',
      'announce',
      'surface-elevated',
      'bg-secondary',
      'surface-strong',
    ]
      .map((k) => (colorMap.has(k) && surfacePredicate(k, colorMap.get(k)!) ? colorMap.get(k) : undefined))
      .find(Boolean) ||
    pickMatching(/(?:^|-)(?:surface|card|panel|canvas-soft|fog)(?:$|-)/, surfacePredicate);

  const fgKeys = [
    'ink',
    'fg',
    'foreground',
    'text',
    'ink-primary',
    'text-primary',
    'body-strong',
    'ink-body',
    'body',
    'ink-deep',
  ];
  const fg =
    fgKeys
      .map((k) => colorMap.get(k))
      .find((c) => Boolean(c && (!bg || (computeContrastRatio(c, bg) ?? 0) >= 3.5))) ||
    pickExact(...fgKeys);

  const mutedKeys = [
    'ink-muted',
    'ink-mute',
    'muted',
    'mute',
    ...(isDark ? ['mute-dark', 'on-dark-muted', 'on-dark-mute'] : ['mute-light', 'body-light']),
    'text-muted',
    'ink-secondary',
    'secondary-text',
    'fg-2',
    'ink-subtle',
    'muted-soft',
    'body',
    'stone',
    'subtext',
  ];
  const muted = mutedKeys
    .map((k) => colorMap.get(k))
    .map((c) => (c && bg ? compositeColorOverBgHex(c, bg) || c : c))
    .find(
      (c) =>
        Boolean(
          c &&
            (!fg || normalizeToHex6(c, '') !== normalizeToHex6(fg, '')) &&
            (!bg || (computeContrastRatio(c, bg) ?? 0) >= 2.2)
        )
    );

  const borderPredicate = (key: string, col: string) => {
    if (!isDark && /(?:^|-)(?:dark|night|footer|inverse)(?:$|-)/.test(key)) return false;
    if (isDark && /(?:^|-)(?:light|day|inverse)(?:$|-)/.test(key)) return false;
    if (colorChromaDelta(col) > 0.35) return false;
    return true;
  };
  const border =
    [
      'hairline',
      ...(isDark ? ['hairline-dark', 'hairline-on-dark'] : ['hairline-light', 'hairline-on-light']),
      'border',
      'hairline-soft',
      'hairline-cool',
      'hairline-cloud',
      'border-soft',
      'grid-line',
      'divider',
      'input-border',
      'hairline-strong',
      'border-strong',
      'stroke',
      'outline',
    ]
      .map((k) => (colorMap.has(k) && borderPredicate(k, colorMap.get(k)!) ? colorMap.get(k) : undefined))
      .find(Boolean) ||
    pickMatching(/(?:^|-)(?:hairline|border|divider|grid-line)(?:$|-)/, borderPredicate);

  const isVisibleAccent = (col: string | undefined): boolean => {
    if (!col) return false;
    if (!bg) return true;
    // Reject monochrome colors identical to canvas (e.g. HashiCorp `canvas: #000000` + `primary: #000000`)
    // while keeping genuine vivid yellow/lime accents (`#fcd535`, `#ffed00`)!
    return (computeContrastRatio(col, bg) ?? 0) >= 1.15 || colorChromaDelta(col) >= 0.15;
  };
  const accentExactKeys = [
    'primary',
    'accent',
    'brand',
    'brand-primary',
    'accent-primary',
    'primary-accent',
    'cta',
    'action',
  ];
  const accent =
    accentExactKeys.map((k) => colorMap.get(k)).find((c) => isVisibleAccent(c)) ||
    pickMatching(/^(?:primary|accent|brand)(?:-default|-main)?$/, (_k, c) => isVisibleAccent(c)) ||
    pickMatching(
      /^(?:accent|brand)-[a-z0-9-]+$/i,
      (k, c) => !/(?:hover|bg|background|soft|subtle|wash|tint|border|muted|on-)/i.test(k) && isVisibleAccent(c)
    ) ||
    pickMatching(/^product-[a-z0-9-]+$/i, (_k, c) => isVisibleAccent(c)) ||
    pickExact(...accentExactKeys);

  const accentOn = pickExact('on-primary', 'accent-on', 'primary-foreground', 'on-accent', 'on-brand');

  // Typography
  let fontDisplay: string | undefined;
  let fontBody: string | undefined;
  for (const t of fm.typography) {
    if (/mono|code|icon/i.test(t.key) || /icon/i.test(t.fontFamily)) continue;
    const stack = ensureReadableFontStack(t.fontFamily, /serif/i.test(t.key));
    if (!stack) continue;
    if (!fontDisplay && /display|hero|heading|title/i.test(t.key)) {
      fontDisplay = stack;
    } else if (!fontBody && /body|text|ui|paragraph|sans|serif|lead/i.test(t.key)) {
      fontBody = stack;
    }
  }
  if (!fontBody && fontDisplay) fontBody = fontDisplay;
  if (!fontDisplay && fontBody) fontDisplay = fontBody;

  // Radius
  let radiusPx: number | undefined;
  const radiusPriority = ['md', 'default', 'base', 'standard', 'button', 'card', 'lg', 'sm'];
  const parseRadiusVal = (raw: string | undefined): number | undefined => {
    if (!raw) return undefined;
    const m = raw.match(/(\d+(?:\.\d+)?)\s*(px|rem)?/i);
    if (!m) return undefined;
    const px = m[2]?.toLowerCase() === 'rem' ? Number(m[1]) * 16 : Number(m[1]);
    if (!Number.isFinite(px) || px < 0 || px > 32) return undefined;
    return Math.round(px);
  };
  for (const rk of radiusPriority) {
    const parsed = parseRadiusVal(fm.radii[rk]);
    if (parsed !== undefined) {
      radiusPx = parsed;
      break;
    }
  }
  if (radiusPx === undefined) {
    for (const [rk, rv] of Object.entries(fm.radii)) {
      if (/(?:full|pill|round|circle)/i.test(rk)) continue;
      const parsed = parseRadiusVal(rv);
      if (parsed !== undefined) {
        radiusPx = parsed;
        break;
      }
    }
  }

  const extraColors: Array<[string, string]> = colorEntries
    .slice(0, 40)
    .map(([k, v]) => [`--${k.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')}`, v]);

  return {
    bg,
    surface,
    fg,
    muted,
    border,
    accent,
    accentOn,
    fontDisplay,
    fontBody,
    radiusPx,
    extraColors,
  };
}

const INLINE_COLOR_GLOBAL_RE =
  /(?<![0-9a-zA-Z_-])#(?:[0-9a-f]{6}|[0-9a-f]{3})(?![0-9a-fA-F])|\b(?:rgba?|hsla?|oklch|oklab)\([^)]{3,80}\)/gi;

function extractClosestColorNearKeyword(
  line: string,
  keywordRe: RegExp,
  maxDistance?: number
): string | undefined {
  const kwMatch = line.match(keywordRe);
  if (!kwMatch || kwMatch.index === undefined) return undefined;
  const kwStart = kwMatch.index;
  const kwEnd = kwStart + kwMatch[0].length;

  const colors: Array<{ value: string; start: number; end: number }> = [];
  for (const m of line.matchAll(INLINE_COLOR_GLOBAL_RE)) {
    if (m.index !== undefined && isValidCssColorInput(m[0])) {
      colors.push({ value: m[0], start: m.index, end: m.index + m[0].length });
    }
  }
  if (colors.length === 0) return undefined;
  if (colors.length === 1) {
    if (maxDistance !== undefined) {
      const dist =
        colors[0].start >= kwEnd
          ? colors[0].start - kwEnd
          : kwStart >= colors[0].end
            ? kwStart - colors[0].end
            : 0;
      if (dist > maxDistance) return undefined;
    }
    return colors[0].value;
  }

  // Pick the color literal closest to the matched semantic keyword (with slight preference for following color)
  let best: { value: string; score: number } | null = null;
  for (const c of colors) {
    const dist =
      c.start >= kwEnd
        ? c.start - kwEnd
        : kwStart >= c.end
          ? (kwStart - c.end) * 1.15
          : 0;
    if (maxDistance !== undefined && dist > maxDistance) continue;
    if (!best || dist < best.score) {
      best = { value: c.value, score: dist };
    }
  }
  return best?.value;
}

function stripMarkdownFencesForScan(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out;
}

function parseDesignMdImport(
  markdown: string,
  opts: { nameHint?: string; categoryOverride?: string; sourceUrl?: string }
): ParsedImportDesignSystemDraft {
  const trimmed = markdown.trim();
  const { frontmatter, body } = parseYamlFrontmatter(trimmed);
  const nonFenceLines = stripMarkdownFencesForScan(body);

  // 1. Resolve title: Frontmatter `name`/`title` -> Body H1 (outside fences!) -> meaningful path/URL `nameHint` -> fallback
  const fmTitle = cleanDesignSystemTitle(frontmatter?.name || frontmatter?.title || '');
  const bodyH1Line = nonFenceLines.find((l) => /^#\s+\S/.test(l.trim()));
  const bodyH1Title = bodyH1Line ? cleanDesignSystemTitle(bodyH1Line.trim().replace(/^#\s+/, '')) : '';
  const meaningfulHint =
    opts.nameHint && opts.nameHint !== '导入设计规范' ? cleanDesignSystemTitle(opts.nameHint) : '';
  const name = (fmTitle || bodyH1Title || meaningfulHint || 'Markdown 设计规范').slice(0, 48);

  // 2. Resolve description: Frontmatter -> `说明/定位/简介` bullet -> first clean prose paragraph
  const cleanMdProse = (s: string) =>
    s
      .replace(/\(\s*`?\{colors\.[^}]+\}`?\s*(?:[—–,-]\s*)?([^)]*)\)/gi, (_, rest) =>
        rest?.trim() ? `(${rest.trim()})` : ''
      )
      .replace(/`?\{(?:colors|typography|rounded|spacing)\.[^}]+\}`?/gi, '')
      .replace(/[*`]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 220);

  let description = frontmatter?.description ? cleanMdProse(frontmatter.description) : '';
  if (!description) {
    const descBullet = body.match(/-\s*\*\*(?:说明|定位|简介|Overview)\*\*[：:]\s*([^\r\n]+)/i);
    if (descBullet?.[1]) {
      description = cleanMdProse(descBullet[1]);
    }
  }
  if (!description) {
    for (const line of nonFenceLines) {
      const t = line.trim();
      if (
        !t ||
        t.startsWith('#') ||
        t.startsWith('>') ||
        t.startsWith('-') ||
        t.startsWith('*') ||
        t.startsWith('|')
      ) {
        continue;
      }
      if (t.length >= 12) {
        description = cleanMdProse(t);
        break;
      }
    }
  }

  // 3. Embedded ```css :root { ... } ``` block
  const cssFence = body.match(/```css\s*\n([\s\S]*?)```/i);
  const embeddedCss = cssFence?.[1] || '';

  // 4. Structured YAML frontmatter tokens (highest accuracy when present!)
  const fmTokens = frontmatter ? extractFrontmatterDesignTokens(frontmatter) : null;

  // 5. Tiered Markdown body color extraction (only fills missing roles!)
  // Partition body lines into Quick Color Reference (Tier 1) > Color Palette (Tier 2) > other structured (Tier 3) > prose (Tier 4)
  const quickRefLines: string[] = [];
  const paletteLines: string[] = [];
  const otherStructuredLines: string[] = [];
  const proseLines: string[] = [];
  let sectionTier: 'quick' | 'palette' | 'other' | 'excluded' = 'other';

  for (const line of nonFenceLines) {
    const t = line.trim();
    if (!t) continue;
    if (/^#{2,4}\s+/.test(t)) {
      if (/quick\s+color\s+reference|色彩系统/i.test(t)) {
        sectionTier = 'quick';
      } else if (/color\s+palette|主色板|调色板/i.test(t)) {
        sectionTier = 'palette';
      } else if (
        /shadow|elevation|example\s+component\s+prompts|interaction|hover\s+states|semantic|timeline|feature\s+colors/i.test(
          t
        )
      ) {
        sectionTier = 'excluded';
      } else if (sectionTier === 'palette' && /^###\s+(?:primary|accent|brand|neutral|text|surface|border)/i.test(t)) {
        sectionTier = 'palette';
      } else {
        sectionTier = 'other';
      }
      continue;
    }
    const isStructured =
      /^[-*]\s+/.test(t) ||
      t.startsWith('|') ||
      /^[A-Za-z\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5\s/()-]{1,28}[：:]/.test(t);
    if (isStructured) {
      if (sectionTier === 'quick') quickRefLines.push(t);
      else if (sectionTier === 'palette') paletteLines.push(t);
      else if (sectionTier === 'other') otherStructuredLines.push(t);
    } else if (sectionTier !== 'excluded') {
      proseLines.push(t);
    }
  }

  const scanBodyForRole = (optsRole: {
    keywordRe: RegExp;
    fallbackKeywordRe?: RegExp;
    excludeRe?: RegExp;
    validate?: (color: string, line: string, isProse: boolean) => boolean;
  }): string | undefined => {
    const searchLines = (lines: string[], kwRe: RegExp, isProse: boolean): string | undefined => {
      for (const line of lines) {
        if (!kwRe.test(line)) continue;
        if (optsRole.excludeRe && optsRole.excludeRe.test(line)) continue;
        const found = extractClosestColorNearKeyword(line, kwRe, isProse ? 48 : undefined);
        if (found && (!optsRole.validate || optsRole.validate(found, line, isProse))) {
          return found;
        }
      }
      return undefined;
    };
    const tiers: Array<[string[], boolean]> = [
      [quickRefLines, false],
      [paletteLines, false],
      [otherStructuredLines, false],
      [proseLines, true],
    ];
    for (const [lines, isProse] of tiers) {
      const direct = searchLines(lines, optsRole.keywordRe, isProse);
      if (direct) return direct;
      if (optsRole.fallbackKeywordRe) {
        const fb = searchLines(lines, optsRole.fallbackKeywordRe, isProse);
        if (fb) return fb;
      }
    }
    return undefined;
  };

  let bg =
    fmTokens?.bg ||
    scanBodyForRole({
      keywordRe: /--bg\b|画布底色|画布|页面背景|\b(?:page\s+background|primary\s+background|background|canvas|paper|parchment)\b/i,
      excludeRe:
        /\b(?:button\s+background|card\s+background|accent\s+background|badge\s+background|hover\s+background|subtle\s+background|pill\s+background|primary\s+cta\s+background|input\s+background|on\s+dark\s+backgrounds?)\b/i,
      validate: (col, _line, isProse) => !isProse || colorChromaDelta(col) < 0.35,
    });

  const isDark = bg ? isDarkHexColor(bg) : false;

  let surface =
    fmTokens?.surface ||
    scanBodyForRole({
      keywordRe: /--surface\b|表面卡片|表面层|表面|\b(?:surface|card\s+background|card\s+surface|elevated\s+surface|dark\s+surface|secondary\s+surface|panel)\b/i,
      excludeRe:
        /\b(?:link|links|hover|shadow|border|outline|button\s+text|accent|corner\s+square|light-mode\s+buttons|focus)\b/i,
      validate: (col) => {
        if (bg && isDarkHexColor(col) !== isDark) return false;
        return colorChromaDelta(col) < 0.35;
      },
    });

  let fg =
    fmTokens?.fg ||
    scanBodyForRole({
      keywordRe: /--fg\b|--ink\b|主文字|主文本|\b(?:primary\s+text|heading\s+text|text\s+color|foreground|ink|text)\b/i,
      excludeRe:
        /\b(?:secondary\s+text|muted|subtle|body\s+text|button\s+text|hover|error|negative|warning|announcement|badge\s+text)\b/i,
      validate: (col) => !bg || (computeContrastRatio(col, bg) ?? 0) >= 3.5,
    });

  let muted =
    fmTokens?.muted ||
    scanBodyForRole({
      keywordRe: /--muted\b|次级文字|次要文字|\b(?:secondary\s+text|muted\s+text|muted\s+gray|muted\s+labels|body\s+text|muted)\b/i,
      excludeRe: /\b(?:muted\s+links|hover|border|shadow|success|error|warning|teal|green|red|orange)\b/i,
      validate: (col) => {
        const effBg = bg || '#ffffff';
        const effCol = compositeColorOverBgHex(col, effBg) || col;
        const effFg = fg ? compositeColorOverBgHex(fg, effBg) || fg : '';
        if (colorChromaDelta(effCol) > 0.28) return false;
        if (effFg && normalizeToHex6(effCol, '') === normalizeToHex6(effFg, '')) return false;
        return !bg || (computeContrastRatio(effCol, effBg) ?? 0) >= 2.2;
      },
    });
  if (muted && bg) {
    muted = compositeColorOverBgHex(muted, bg) || muted;
  }

  let accent =
    fmTokens?.accent ||
    scanBodyForRole({
      keywordRe:
        /--accent\b|强调色|品牌主色|品牌色|^[-*]\s*\*{0,2}(?:accent|brand|brand\s+accent|primary\s+brand|primary\s+cta)(?!\s+background)\*{0,2}[：:]|\b(?:brand\s+accent|primary\s+brand|accent\s+color)\b/i,
      fallbackKeywordRe: /--primary\b|\b(?:accent|brand|primary\s+cta)\b/i,
      excludeRe:
        /\b(?:primary\s+text|primary\s+surface|primary\s+page|primary\s+neutral|primary\s+border|on-primary|secondary\s+accent|tier\s+accent|dark\s+section|hover|error|negative|warning|focus|accent\s+border)\b/i,
    });

  let border =
    fmTokens?.border ||
    scanBodyForRole({
      keywordRe: /--border\b|分割线|边框|\b(?:border\s+primary|border\s+gray|hairline|border|divider|separator)\b/i,
      excludeRe: /\b(?:border[- ]radius|rounded|pill|focus|shadow|accent\s+border|green\s+border)\b/i,
      validate: (col) => colorChromaDelta(col) < 0.35,
    });

  // 6. Fonts (frontmatter first, then Markdown typography section with strict metric/markdown filtering)
  let fontDisplay = fmTokens?.fontDisplay;
  let fontBody = fmTokens?.fontBody;
  if (!fontDisplay || !fontBody) {
    const cleanCandidateFontFamily = (raw: string): string => {
      let cleaned = raw
        .replace(/^\*+|\*+$/g, '')
        .replace(/^`+|`+$/g, '')
        .replace(/,?\s*(?:with\s+)?fallbacks?\s*[:—–-].*$/i, '')
        .replace(/\s*(?:—|–|--)\s.*$/, '')
        .replace(/\s*\(.*$/, '')
        .replace(/\*+/g, '')
        .trim();
      cleaned = cleaned.replace(/^[:：;,\s]+|[:：;,\s]+$/g, '').trim();
      return cleaned;
    };
    const isPlausibleFontStack = (fam: string): boolean => {
      if (!fam || fam.length < 2 || fam.length > 75) return false;
      if (/[*#[\]|\\/]/.test(fam)) return false;
      if (/\b\d+(?:\.\d+)?(?:px|rem|em|pt|%)\b/i.test(fam)) return false;
      if (/\b(?:weight|tracking|leading|line-height|uppercase|lowercase|letter-spacing|size)\b/i.test(fam)) {
        return false;
      }
      if (/^[\d\s.,'"-]+$/.test(fam)) return false;
      const firstSeg = fam.split(',')[0].replace(/^["']|["']$/g, '').trim();
      if (!firstSeg || !/[a-zA-Z\u4e00-\u9fa5]/.test(firstSeg)) return false;
      if (firstSeg.split(/\s+/).length > 5) return false;
      return true;
    };

    let inTypographySection = false;
    let inFontFamilySubsection = false;

    for (const line of nonFenceLines) {
      const t = line.trim();
      if (/^#{2,4}\s+/.test(t)) {
        if (/typography|font\s+famil|typeface|字体|排版/i.test(t)) {
          inTypographySection = true;
          inFontFamilySubsection = /font\s+famil|typeface|字体族|字体栈/i.test(t);
        } else if (/^##\s+/.test(t)) {
          inTypographySection = false;
          inFontFamilySubsection = false;
        } else {
          inFontFamilySubsection = false;
        }
        continue;
      }

      // Pattern 1: explicit role label (`- **Primary:** \`SoDoSans, ...\``, `- **Display**: ...`, `- Font: "Newsreader", serif`)
      // Note: allow `**` either before OR after the colon (`**Primary:**` vs `**Primary**:`).
      const explicitDisplay = t.match(
        /^[-*]\s*\*{0,2}(?:display(?:\/headlines?)?|title|headings?|primary(?:\s+font)?|font(?:\s+family)?|字体)\*{0,2}[：:]\*{0,2}\s*`?([^`\r\n]{2,90})`?/i
      );
      if (explicitDisplay?.[1]) {
        const isGenericPrimary = /^[-*]\s*\*{0,2}primary\*{0,2}[：:]/i.test(t);
        if (!isGenericPrimary || inTypographySection) {
          const rawFam = cleanCandidateFontFamily(explicitDisplay[1]);
          if (isPlausibleFontStack(rawFam)) {
            const stack = ensureReadableFontStack(rawFam, /(?<!sans-)\bserif\b/i.test(t));
            if (stack && !fontDisplay) fontDisplay = stack;
          }
        }
      }

      const explicitBody = t.match(
        /^[-*]\s*\*{0,2}(?:body(?:\/editorial|\s+font)?|ui\s*\/\s*body|sans(?:\s+font)?|正文字体)\*{0,2}[：:]\*{0,2}\s*`?([^`\r\n]{2,90})`?/i
      );
      if (explicitBody?.[1] && inTypographySection) {
        const rawFam = cleanCandidateFontFamily(explicitBody[1]);
        if (isPlausibleFontStack(rawFam)) {
          const stack = ensureReadableFontStack(rawFam, /(?<!sans-)\bserif\b/i.test(t));
          if (stack && !fontBody) fontBody = stack;
        }
      }

      // Pattern 2: `### Font Family` showcase bullets (`- **Manuka** (Klim Type Foundry) — fallback: Impact, Helvetica`)
      if (inFontFamilySubsection && (!fontDisplay || !fontBody)) {
        const namedBullet = t.match(/^[-*]\s+\*\*([^*]{2,40})\*\*(.*)$/);
        if (namedBullet?.[1]) {
          const fam = cleanCandidateFontFamily(namedBullet[1]);
          const rest = namedBullet[2] || '';
          const isMono = /mono|code|console/i.test(fam) || /\b(?:code|mono)\b/i.test(rest.slice(0, 40));
          if (!isMono && isPlausibleFontStack(fam)) {
            const fbMatch = rest.match(/fallbacks?\s*[:：]\s*([^.\r\n]{2,60})/i);
            const fbRaw = fbMatch?.[1] ? cleanCandidateFontFamily(fbMatch[1]) : '';
            const combined = fbRaw && isPlausibleFontStack(fbRaw) ? `"${fam}", ${fbRaw}` : fam;
            const stack = ensureReadableFontStack(combined, /(?<!sans-)\bserif\b/i.test(rest));
            if (stack) {
              if (!fontDisplay) fontDisplay = stack;
              else if (!fontBody) fontBody = stack;
            }
          }
        }
      }
    }
  }

  // 7. Radius (frontmatter first, then Markdown body, ignoring pill/9999px)
  let radiusPx = fmTokens?.radiusPx;
  if (radiusPx === undefined) {
    const radPatterns = [
      /(?:--radius(?:-md)?|标准圆角|border-radius)[^\r\n]{0,30}?(\d+(?:\.\d+)?)px/i,
      /\b(?:comfortable|standard|medium|cards?|primary\s+buttons?)\s*\((\d+(?:\.\d+)?)px\)/i,
      /^[-*]\s*\*{0,2}radius\*{0,2}[：:]\s*(\d+(?:\.\d+)?)px/im,
    ];
    for (const re of radPatterns) {
      const m = body.match(re);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n >= 0 && n <= 32) {
          radiusPx = normalizeRadiusPx(n, undefined);
          break;
        }
      }
    }
  }
  const finalRadiusPx = radiusPx ?? 8;

  const resolvedBg = sanitizeCssColor(bg, '#ffffff');
  const resolvedIsDark = isDarkHexColor(resolvedBg);
  const resolvedSurface = sanitizeCssColor(surface, resolvedIsDark ? '#1c1c20' : '#fafafa');
  const resolvedFg = sanitizeCssColor(fg, resolvedIsDark ? '#f4f4f5' : '#171717');
  const resolvedMuted = sanitizeCssColor(muted, resolvedIsDark ? '#a1a1aa' : '#5c5c5c');
  const resolvedBorder = sanitizeCssColor(
    border,
    resolvedIsDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
  );
  const resolvedAccent = sanitizeCssColor(accent, resolvedIsDark ? '#e4e4e7' : '#181715');
  const resolvedAccentOn = fmTokens?.accentOn
    ? sanitizeCssColor(fmTokens.accentOn, computeContrastOnColor(resolvedAccent))
    : computeContrastOnColor(resolvedAccent);
  const defaultFonts = getDefaultFontsForMood(resolvedIsDark ? 'dark' : 'minimal');

  let syntheticCss =
    embeddedCss && embeddedCss.includes('--')
      ? embeddedCss
      : buildCustomDesignTokensCss({
          name,
          slug: 'imported-md',
          bg: resolvedBg,
          surface: resolvedSurface,
          fg: resolvedFg,
          muted: resolvedMuted,
          border: resolvedBorder,
          accent: resolvedAccent,
          accentOn: resolvedAccentOn,
          fontDisplay: fontDisplay || defaultFonts.fontDisplay,
          fontBody: fontBody || fontDisplay || defaultFonts.fontBody,
          radius: finalRadiusPx,
          isDark: resolvedIsDark,
        });

  if (!embeddedCss && fmTokens && fmTokens.extraColors.length > 0) {
    const coreKeys = new Set([
      '--bg',
      '--surface',
      '--fg',
      '--ink',
      '--muted',
      '--border',
      '--accent',
      '--accent-on',
    ]);
    const extraLines = fmTokens.extraColors
      .filter(([k]) => k.length > 2 && k.length <= 48 && !coreKeys.has(k))
      .map(([k, v]) => `  ${k}: ${v};`)
      .join('\n');
    if (extraLines) {
      syntheticCss = syntheticCss.replace(/\}\s*$/, `\n  /* Frontmatter palette tokens */\n${extraLines}\n}\n`);
    }
  }

  return buildDraftFromResolvedParts({
    name,
    category: frontmatter?.category,
    description,
    tags: frontmatter?.tags && frontmatter.tags.length > 0 ? frontmatter.tags : undefined,
    tokensCss: syntheticCss,
    designMd: trimmed,
    swatchHint: { accent: resolvedAccent, bg: resolvedBg, ink: resolvedFg },
    detectedFormat: 'design-md',
    sourceUrl: opts.sourceUrl,
    categoryOverride: opts.categoryOverride,
  });
}

// ============================================================================
// HiDesign / OpenDesign JSON Bundle & Catalog Parser
// ============================================================================

function parseSingleHiDesignJsonItem(
  raw: Record<string, unknown>,
  opts: { nameHint?: string; categoryOverride?: string; sourceUrl?: string }
): ParsedImportDesignSystemDraft | null {
  const name =
    (typeof raw.name === 'string' && raw.name.trim()) ||
    (typeof raw.title === 'string' && raw.title.trim()) ||
    (typeof raw.slug === 'string' && raw.slug.trim()) ||
    opts.nameHint ||
    '';
  const tokensCss =
    typeof raw.tokensCss === 'string'
      ? raw.tokensCss
      : typeof raw.tokens_css === 'string'
        ? raw.tokens_css
        : typeof raw.css === 'string'
          ? raw.css
          : '';
  const designMd =
    typeof raw.designMd === 'string'
      ? raw.designMd
      : typeof raw.design_md === 'string'
        ? raw.design_md
        : typeof raw.markdown === 'string'
          ? raw.markdown
          : '';

  const swatchObj =
    raw.swatch && typeof raw.swatch === 'object' ? (raw.swatch as Record<string, unknown>) : null;
  const colorsObj =
    raw.colors && typeof raw.colors === 'object' ? (raw.colors as Record<string, unknown>) : null;

  const swatchHint: Partial<DesignSystemCatalogItem['swatch']> = {
    accent:
      (typeof swatchObj?.accent === 'string' && swatchObj.accent) ||
      (typeof raw.accentColor === 'string' && raw.accentColor) ||
      (typeof colorsObj?.accent === 'string' && colorsObj.accent) ||
      (typeof colorsObj?.primary === 'string' && colorsObj.primary) ||
      undefined,
    bg:
      (typeof swatchObj?.bg === 'string' && swatchObj.bg) ||
      (typeof raw.bgColor === 'string' && raw.bgColor) ||
      (typeof colorsObj?.bg === 'string' && colorsObj.bg) ||
      (typeof colorsObj?.background === 'string' && colorsObj.background) ||
      undefined,
    ink:
      (typeof swatchObj?.ink === 'string' && swatchObj.ink) ||
      (typeof raw.inkColor === 'string' && raw.inkColor) ||
      (typeof colorsObj?.fg === 'string' && colorsObj.fg) ||
      (typeof colorsObj?.ink === 'string' && colorsObj.ink) ||
      (typeof colorsObj?.text === 'string' && colorsObj.text) ||
      undefined,
  };

  if (!name && !tokensCss && !designMd && !swatchHint.accent && !swatchHint.bg) {
    return null;
  }

  return buildDraftFromResolvedParts({
    name: name || '导入设计规范',
    slugHint: typeof raw.slug === 'string' ? raw.slug : undefined,
    upstreamSlug:
      typeof raw.slug === 'string'
        ? raw.slug
        : typeof raw.id === 'string'
          ? raw.id
          : undefined,
    category: typeof raw.category === 'string' ? raw.category : undefined,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    tags: sanitizeTags(raw.tags),
    tokensCss,
    designMd,
    swatchHint,
    detectedFormat: 'hidesign-json',
    sourceUrl: (typeof raw.sourceUrl === 'string' && raw.sourceUrl) || opts.sourceUrl,
    categoryOverride: opts.categoryOverride,
  });
}

function parseSinglePayloadText(
  content: string,
  opts: {
    fileName?: string;
    format?: ImportDesignSystemFormat;
    nameOverride?: string;
    categoryOverride?: string;
    sourceUrl?: string;
  }
): {
  drafts: ParsedImportDesignSystemDraft[];
  detectedFormat: Exclude<ImportDesignSystemFormat, 'auto'>;
  warnings: string[];
} {
  const trimmed = String(content || '').trim();
  const warnings: string[] = [];
  if (!trimmed) {
    throw new Error('导入内容为空，请粘贴或上传有效的设计规范文件');
  }

  const nameHint =
    (opts.nameOverride || '').trim() || sanitizeNameFromFileName(opts.fileName, opts.sourceUrl);
  const explicitFormat = opts.format && opts.format !== 'auto' ? opts.format : null;

  // 1. Try JSON formats first when content looks like JSON or explicit JSON format
  const looksJson =
    explicitFormat === 'hidesign-json' ||
    explicitFormat === 'w3c-dtcg' ||
    explicitFormat === 'tailwind-config' ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[');

  if (looksJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (jsonErr) {
      if (explicitFormat && explicitFormat !== 'tailwind-config') {
        throw new Error(
          `JSON 解析失败：${jsonErr instanceof Error ? jsonErr.message : '格式错误'}`
        );
      }
      parsed = null;
    }

    if (parsed !== null) {
      // Array of design systems
      if (Array.isArray(parsed)) {
        const drafts: ParsedImportDesignSystemDraft[] = [];
        for (const entry of parsed.slice(0, MAX_ITEMS_PER_IMPORT)) {
          if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            const d = parseSingleHiDesignJsonItem(entry as Record<string, unknown>, {
              categoryOverride: opts.categoryOverride,
              sourceUrl: opts.sourceUrl,
            });
            if (d) drafts.push(d);
          }
        }
        if (parsed.length > MAX_ITEMS_PER_IMPORT) {
          warnings.push(`单次最多导入 ${MAX_ITEMS_PER_IMPORT} 套规范，超出部分已截断`);
        }
        if (drafts.length === 0) {
          throw new Error('JSON 数组中未识别到有效的设计规范条目');
        }
        return { drafts, detectedFormat: 'hidesign-json', warnings };
      }

      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;

        // HiDesign single export package v1
        if (
          obj.designSystem &&
          typeof obj.designSystem === 'object' &&
          !Array.isArray(obj.designSystem)
        ) {
          const dsObj = obj.designSystem as Record<string, unknown>;
          const d = parseSingleHiDesignJsonItem(dsObj, {
            nameHint,
            categoryOverride: opts.categoryOverride,
            sourceUrl: opts.sourceUrl,
          });
          if (!d) throw new Error('规范包中的 designSystem 字段缺少有效内容');
          if (opts.nameOverride?.trim()) d.name = opts.nameOverride.trim().slice(0, 48);
          if (dsObj.linkedResources && typeof dsObj.linkedResources === 'object') {
            d.linkedResources = dsObj.linkedResources as DesignSystemLinkedResources;
          }
          if (Array.isArray(obj.embeddedResources)) {
            d.embeddedResources = obj.embeddedResources.filter(
              (er): er is EmbeddedDesignSystemResourceBundle =>
                Boolean(
                  er &&
                    typeof er === 'object' &&
                    isWorkspaceResourceKind((er as Record<string, unknown>).kind) &&
                    typeof (er as Record<string, unknown>).base64 === 'string' &&
                    typeof (er as Record<string, unknown>).uri === 'string'
                )
            );
          }
          return { drafts: [d], detectedFormat: 'hidesign-json', warnings };
        }

        // Batch catalog JSON (`{ designSystems: [...] }`)
        if (Array.isArray(obj.designSystems)) {
          const drafts: ParsedImportDesignSystemDraft[] = [];
          for (const entry of obj.designSystems.slice(0, MAX_ITEMS_PER_IMPORT)) {
            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
              const d = parseSingleHiDesignJsonItem(entry as Record<string, unknown>, {
                categoryOverride: opts.categoryOverride,
                sourceUrl: opts.sourceUrl,
              });
              if (d) drafts.push(d);
            }
          }
          if (obj.designSystems.length > MAX_ITEMS_PER_IMPORT) {
            warnings.push(`单次最多导入 ${MAX_ITEMS_PER_IMPORT} 套规范，超出部分已截断`);
          }
          if (drafts.length === 0) {
            throw new Error('designSystems 列表中未识别到有效的设计规范');
          }
          return { drafts, detectedFormat: 'hidesign-json', warnings };
        }

        // W3C DTCG / Tokens Studio JSON
        if (explicitFormat === 'w3c-dtcg' || looksLikeDtcgOrTokensStudio(obj)) {
          const d = parseDtcgJson(obj, {
            nameHint,
            categoryOverride: opts.categoryOverride,
            sourceUrl: opts.sourceUrl,
          });
          return { drafts: [d], detectedFormat: 'w3c-dtcg', warnings };
        }

        // Tailwind JSON config
        if (
          explicitFormat === 'tailwind-config' ||
          'theme' in obj ||
          ('colors' in obj && typeof obj.colors === 'object' && !('tokensCss' in obj))
        ) {
          const tw = parseTailwindJsonObject(obj, {
            nameHint,
            categoryOverride: opts.categoryOverride,
            sourceUrl: opts.sourceUrl,
          });
          if (tw) {
            return { drafts: [tw], detectedFormat: 'tailwind-config', warnings };
          }
        }

        // Single HiDesign / manifest JSON object
        const single = parseSingleHiDesignJsonItem(obj, {
          nameHint,
          categoryOverride: opts.categoryOverride,
          sourceUrl: opts.sourceUrl,
        });
        if (single) {
          if (opts.nameOverride?.trim()) single.name = opts.nameOverride.trim().slice(0, 48);
          return { drafts: [single], detectedFormat: 'hidesign-json', warnings };
        }

        throw new Error(
          '未能识别该 JSON 的设计规范结构（支持 HiDesign 规范包 JSON、W3C Design Tokens / Tokens Studio JSON、或 Tailwind 主题 JSON）'
        );
      }
    }
  }

  // 2. Explicit Markdown or YAML-frontmatter DESIGN.md (must run BEFORE loose CSS var regex so `--color-accent:` inside Markdown prose isn't misclassified as CSS!)
  const isExplicitMd =
    explicitFormat === 'design-md' ||
    /\.(?:md|markdown)$/i.test(opts.fileName || '') ||
    /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(trimmed);

  if (isExplicitMd) {
    const mdDraft = parseDesignMdImport(trimmed, {
      nameHint,
      categoryOverride: opts.categoryOverride,
      sourceUrl: opts.sourceUrl,
    });
    return { drafts: [mdDraft], detectedFormat: 'design-md', warnings };
  }

  // 3. CSS / Tailwind v4 @theme / Shadcn CSS
  const looksCss =
    explicitFormat === 'css-tokens' ||
    explicitFormat === 'tailwind-config' ||
    /\.css$/i.test(opts.fileName || '') ||
    /:root\s*\{|@theme\b[^{]*\{|@layer\b[^{]*\{|--[a-z0-9-]+\s*:/i.test(trimmed);
  const looksMarkdownDoc =
    /^#{1,3}\s+/m.test(trimmed) &&
    !/^\s*(?:\/\*|@|:root\b|\.dark\b|\[data-|--[a-z0-9-]+\s*:)/i.test(trimmed);

  if (looksCss && !looksMarkdownDoc) {
    const cssDraft = parseTailwindThemeCss(trimmed, {
      nameHint,
      categoryOverride: opts.categoryOverride,
      sourceUrl: opts.sourceUrl,
    });
    return {
      drafts: [cssDraft],
      detectedFormat: cssDraft.detectedFormat,
      warnings,
    };
  }

  // 4. Markdown DESIGN.md fallback
  if (/^#\s+/m.test(trimmed) || /^#{1,3}\s+/m.test(trimmed)) {
    const mdDraft = parseDesignMdImport(trimmed, {
      nameHint,
      categoryOverride: opts.categoryOverride,
      sourceUrl: opts.sourceUrl,
    });
    return { drafts: [mdDraft], detectedFormat: 'design-md', warnings };
  }

  throw new Error(
    '无法识别导入内容格式。支持 HiDesign JSON 规范包、W3C Design Tokens (.tokens.json)、CSS 变量 (tokens.css)、Tailwind @theme 或 DESIGN.md。'
  );
}

/**
 * Parses one or more uploaded files or a pasted text payload into validated, normalized
 * design system drafts. Automatically combines complementary files (`manifest.json` +
 * `tokens.css` + `DESIGN.md`) and merges split W3C DTCG `.tokens.json` bundles (resolving
 * cross-file `{...}` aliases) cleanly!
 */
export function parseImportedDesignSystems(input: {
  content?: string;
  fileName?: string;
  files?: ImportDesignSystemFileInput[];
  format?: ImportDesignSystemFormat;
  nameOverride?: string;
  categoryOverride?: string;
  sourceUrl?: string;
}): {
  drafts: ParsedImportDesignSystemDraft[];
  detectedFormat: string;
  warnings: string[];
} {
  const warnings: string[] = [];

  if (Array.isArray(input.files) && input.files.length > 0) {
    const files = input.files
      .slice(0, MAX_FILES_PER_IMPORT)
      .filter((f) => f && typeof f.content === 'string' && f.content.trim());
    if (files.length === 0) {
      throw new Error('上传的文件内容为空');
    }

    const cssFiles = files.filter((f) => /\.css$/i.test(f.name));
    const mdFiles = files.filter((f) => /\.(?:md|markdown)$/i.test(f.name));
    const jsonFiles = files.filter((f) => /\.json$/i.test(f.name));

    // Check if 2+ JSON files are split W3C DTCG `.tokens.json` files (e.g. `base.tokens.json` + `theme-light.tokens.json` + `theme-dark.tokens.json`)
    if (jsonFiles.length >= 2 && cssFiles.length === 0 && mdFiles.length === 0 && jsonFiles.length === files.length) {
      let allDtcg = true;
      for (const jf of jsonFiles) {
        try {
          const p = JSON.parse(jf.content);
          if (
            !p ||
            typeof p !== 'object' ||
            Array.isArray(p) ||
            Array.isArray((p as Record<string, unknown>).designSystems) ||
            (p as Record<string, unknown>).format === 'hidesign-design-system/v1' ||
            !looksLikeDtcgOrTokensStudio(p as Record<string, unknown>)
          ) {
            allDtcg = false;
            break;
          }
        } catch {
          allDtcg = false;
          break;
        }
      }
      if (allDtcg) {
        const dtcgDrafts = parseDtcgTokenFiles(jsonFiles, {
          nameHint: input.nameOverride?.trim() || undefined,
          categoryOverride: input.categoryOverride,
          sourceUrl: input.sourceUrl,
        });
        if (dtcgDrafts.length > 0) {
          return {
            drafts: dtcgDrafts.slice(0, MAX_ITEMS_PER_IMPORT),
            detectedFormat: 'w3c-dtcg',
            warnings,
          };
        }
      }
    }

    // Check if the dropped files form a single complementary bundle (e.g. DESIGN.md + tokens.css + optional manifest.json)
    // Never treat a batch catalog JSON (`[...]`, `{ designSystems: [...] }`) or an already-complete standalone package + extra CSS as a single merged bundle!
    let parsedBundleJson: unknown = null;
    let jsonParseFailed = false;
    if (jsonFiles.length === 1) {
      try {
        parsedBundleJson = JSON.parse(jsonFiles[0].content);
      } catch {
        jsonParseFailed = true;
      }
    }
    const jsonObj =
      parsedBundleJson && typeof parsedBundleJson === 'object' && !Array.isArray(parsedBundleJson)
        ? (parsedBundleJson as Record<string, unknown>)
        : null;
    const jsonIsBatchCatalog =
      Array.isArray(parsedBundleJson) || (jsonObj !== null && Array.isArray(jsonObj.designSystems));
    const jsonInnerDs =
      jsonObj?.designSystem && typeof jsonObj.designSystem === 'object' && !Array.isArray(jsonObj.designSystem)
        ? (jsonObj.designSystem as Record<string, unknown>)
        : jsonObj;
    const jsonIsCompleteStandalone =
      jsonObj !== null &&
      (jsonObj.format === 'hidesign-design-system/v1' ||
        (typeof jsonInnerDs?.tokensCss === 'string' &&
          jsonInnerDs.tokensCss.trim().length > 0 &&
          typeof jsonInnerDs?.designMd === 'string' &&
          jsonInnerDs.designMd.trim().length > 0));
    const jsonIsDtcgOrTailwind =
      jsonObj !== null &&
      !jsonIsBatchCatalog &&
      !jsonIsCompleteStandalone &&
      (looksLikeDtcgOrTokensStudio(jsonObj) || 'theme' in jsonObj);

    const isSingleComplementaryBundle =
      files.length >= 2 &&
      files.length <= 4 &&
      cssFiles.length <= 1 &&
      mdFiles.length <= 1 &&
      jsonFiles.length <= 1 &&
      cssFiles.length + mdFiles.length + jsonFiles.length === files.length &&
      (cssFiles.length === 1 || mdFiles.length === 1) &&
      !jsonIsBatchCatalog &&
      !(jsonIsCompleteStandalone && cssFiles.length === 1) &&
      !(jsonIsDtcgOrTailwind && cssFiles.length === 1);

    if (isSingleComplementaryBundle) {
      if (jsonIsDtcgOrTailwind && jsonFiles[0] && mdFiles[0] && cssFiles.length === 0) {
        const tokenParsed = parseSinglePayloadText(jsonFiles[0].content, {
          fileName: jsonFiles[0].name,
          nameOverride: input.nameOverride,
          categoryOverride: input.categoryOverride,
          sourceUrl: input.sourceUrl,
        });
        const base = tokenParsed.drafts[0];
        if (base) {
          const merged = buildDraftFromResolvedParts({
            name: (input.nameOverride || '').trim() || base.name,
            slugHint: base.slugHint,
            category: base.category,
            description: base.description,
            tags: base.tags,
            tokensCss: base.tokensCss,
            designMd: mdFiles[0].content,
            swatchHint: base.swatch,
            detectedFormat: 'bundle-files',
            sourceUrl: input.sourceUrl,
            categoryOverride: input.categoryOverride,
          });
          return { drafts: [merged], detectedFormat: 'bundle-files', warnings };
        }
      }

      let manifestMeta: Record<string, unknown> = {};
      if (jsonFiles[0]) {
        if (jsonParseFailed) {
          warnings.push(`忽略格式异常的 ${jsonFiles[0].name}，已使用 CSS/Markdown 内容组装规范`);
        } else if (jsonInnerDs) {
          manifestMeta = jsonInnerDs;
        }
      }
      const mdText = mdFiles[0]?.content || (typeof manifestMeta.designMd === 'string' ? manifestMeta.designMd : '');
      const cssText = cssFiles[0]?.content || (typeof manifestMeta.tokensCss === 'string' ? manifestMeta.tokensCss : '');
      const { frontmatter: mdFm, body: mdBody } = mdText
        ? parseYamlFrontmatter(mdText.trim())
        : { frontmatter: null, body: '' };
      const mdTitle =
        cleanDesignSystemTitle(mdFm?.name || mdFm?.title || '') ||
        cleanDesignSystemTitle(mdBody.match(/^#\s+([^\r\n]+)/m)?.[1] || '');
      const resolvedName =
        (input.nameOverride || '').trim() ||
        (typeof manifestMeta.name === 'string' && manifestMeta.name.trim()) ||
        mdTitle ||
        sanitizeNameFromFileName(files[0].name, input.sourceUrl);

      const draft = buildDraftFromResolvedParts({
        name: resolvedName,
        slugHint: typeof manifestMeta.slug === 'string' ? manifestMeta.slug : undefined,
        category: typeof manifestMeta.category === 'string' ? manifestMeta.category : undefined,
        description:
          (typeof manifestMeta.description === 'string' && manifestMeta.description) ||
          mdFm?.description ||
          undefined,
        tags: sanitizeTags(manifestMeta.tags),
        tokensCss: cssText,
        designMd: mdText,
        swatchHint:
          manifestMeta.swatch && typeof manifestMeta.swatch === 'object'
            ? (manifestMeta.swatch as Partial<DesignSystemCatalogItem['swatch']>)
            : undefined,
        detectedFormat: 'bundle-files',
        sourceUrl: input.sourceUrl,
        categoryOverride: input.categoryOverride,
      });
      return { drafts: [draft], detectedFormat: 'bundle-files', warnings };
    }

    // Otherwise parse each file independently and combine drafts (up to MAX_ITEMS_PER_IMPORT)
    const allDrafts: ParsedImportDesignSystemDraft[] = [];
    const formatsSeen = new Set<string>();
    for (const file of files) {
      try {
        const res = parseSinglePayloadText(file.content, {
          fileName: file.name,
          format: input.format,
          nameOverride: files.length === 1 ? input.nameOverride : undefined,
          categoryOverride: input.categoryOverride,
          sourceUrl: input.sourceUrl,
        });
        formatsSeen.add(res.detectedFormat);
        warnings.push(...res.warnings);
        for (const d of res.drafts) {
          if (allDrafts.length < MAX_ITEMS_PER_IMPORT) {
            allDrafts.push(d);
          }
        }
      } catch (err) {
        warnings.push(
          `跳过文件 ${file.name}：${err instanceof Error ? err.message : '解析失败'}`
        );
      }
    }
    if (allDrafts.length === 0) {
      throw new Error(warnings[0] || '未能从上传文件中解析出有效的设计规范');
    }
    return {
      drafts: allDrafts,
      detectedFormat: formatsSeen.size === 1 ? Array.from(formatsSeen)[0] : 'bundle-files',
      warnings,
    };
  }

  return parseSinglePayloadText(input.content || '', {
    fileName: input.fileName,
    format: input.format,
    nameOverride: input.nameOverride,
    categoryOverride: input.categoryOverride,
    sourceUrl: input.sourceUrl,
  });
}

/**
 * Converts fetched payloads from `fetchRemoteDesignSystemSource` (single file, catalog JSON,
 * GitHub directory bundles, CSS themes, W3C DTCG `.resolver.json`, or sibling-hydrated `.tokens.json`)
 * into normalized `ParsedImportDesignSystemDraft[]`.
 */
export function parseRemoteDesignSystemPayloads(
  fetched: RemoteDesignSystemFetchResult,
  opts: {
    format?: ImportDesignSystemFormat;
    nameOverride?: string;
    categoryOverride?: string;
    maxItems?: number;
  } = {}
): {
  drafts: ParsedImportDesignSystemDraft[];
  detectedFormat: string;
  warnings: string[];
} {
  const maxItems = opts.maxItems ?? MAX_ITEMS_PER_IMPORT;
  const warnings = [...fetched.warnings];
  const drafts: ParsedImportDesignSystemDraft[] = [];
  const formatsSeen = new Set<string>();
  const singleItem = fetched.items.length === 1;

  const pushDraft = (d: ParsedImportDesignSystemDraft, item: RemoteDesignSystemItemPayload) => {
    if (drafts.length >= maxItems) return;
    if (item.upstreamSlug && !d.upstreamSlug) {
      d.upstreamSlug = item.upstreamSlug;
    }
    if (item.upstreamSlug && !d.slugHint) {
      d.slugHint = item.upstreamSlug;
    }
    if (item.sourceUrl && !d.sourceUrl) {
      d.sourceUrl = item.sourceUrl;
    }
    drafts.push(d);
  };

  for (const item of fetched.items) {
    if (drafts.length >= maxItems) break;
    try {
      if (item.kind === 'dtcg-multi') {
        const dtcgDrafts = parseDtcgTokenFiles(item.files, {
          nameHint: (singleItem ? opts.nameOverride?.trim() : undefined) || item.nameHint,
          variantLabel: item.variantLabel,
          preserveFileOrder: item.preserveFileOrder,
          upstreamSlug: item.upstreamSlug,
          categoryOverride: opts.categoryOverride,
          sourceUrl: item.sourceUrl,
        });
        if (dtcgDrafts.length > 0) {
          formatsSeen.add('w3c-dtcg');
          for (const d of dtcgDrafts) pushDraft(d, item);
        }
      } else if (item.kind === 'bundle-files') {
        const parsed = parseImportedDesignSystems({
          files: item.files,
          format: opts.format,
          nameOverride: singleItem ? opts.nameOverride : undefined,
          categoryOverride: opts.categoryOverride,
          sourceUrl: item.sourceUrl,
        });
        formatsSeen.add(parsed.detectedFormat);
        warnings.push(...parsed.warnings);
        for (const d of parsed.drafts) {
          if (d.name === '导入设计规范' && item.nameHint) d.name = item.nameHint;
          pushDraft(d, item);
        }
      } else {
        const parsed = parseImportedDesignSystems({
          content: item.content,
          fileName: item.fileName,
          format: opts.format,
          nameOverride: singleItem ? opts.nameOverride : undefined,
          categoryOverride: opts.categoryOverride,
          sourceUrl: item.sourceUrl,
        });
        formatsSeen.add(parsed.detectedFormat);
        warnings.push(...parsed.warnings);
        for (const d of parsed.drafts) {
          if ((d.name === '导入设计规范' || d.name === 'Markdown 设计规范') && item.nameHint) {
            d.name = item.nameHint;
          }
          pushDraft(d, item);
        }
      }
    } catch (err) {
      if (singleItem) {
        throw err;
      }
      warnings.push(
        `跳过 ${item.nameHint || item.upstreamSlug || '条目'}：${err instanceof Error ? err.message : '解析失败'}`
      );
    }
  }

  if (drafts.length === 0) {
    throw new Error(warnings[0] || '未能从远程源解析出有效的设计规范');
  }

  return {
    drafts,
    detectedFormat: formatsSeen.size === 1 ? Array.from(formatsSeen)[0] : 'bundle-files',
    warnings,
  };
}

export interface ImportDesignSystemsOptions {
  guard?: OutboundUrlGuardOptions & { baseFetch?: typeof globalThis.fetch };
}

/**
 * Full end-to-end import pipeline: accepts pasted content, multi-file uploads, or a remote URL /
 * GitHub shorthand/repo/tree/blob URL (SSRF + Fake-IP guarded), returns parsed previews when
 * `previewOnly: true`, or persists imported design systems into the workspace custom catalog.
 */
export async function importDesignSystems(
  input: ImportDesignSystemRequest,
  workspaceId = 'ws-demo',
  opts?: ImportDesignSystemsOptions
): Promise<{
  detectedFormat: string;
  drafts: ParsedImportDesignSystemDraft[];
  warnings: string[];
  imported?: DesignSystemCatalogItem[];
  catalog?: AssetCatalog;
}> {
  let parsed: {
    drafts: ParsedImportDesignSystemDraft[];
    detectedFormat: string;
    warnings: string[];
  };

  if (input.url?.trim()) {
    const fetched = await fetchRemoteDesignSystemSource(input.url, {
      label: '导入文件地址',
      maxItems: MAX_ITEMS_PER_IMPORT,
      guard: opts?.guard,
    });
    parsed = parseRemoteDesignSystemPayloads(fetched, {
      format: input.format,
      nameOverride: input.nameOverride,
      categoryOverride: input.categoryOverride,
      maxItems: MAX_ITEMS_PER_IMPORT,
    });
  } else {
    parsed = parseImportedDesignSystems({
      content: input.content,
      fileName: input.fileName,
      files: input.files,
      format: input.format,
      nameOverride: input.nameOverride,
      categoryOverride: input.categoryOverride,
    });
  }

  if (input.previewOnly) {
    return parsed;
  }

  const targetDrafts = Array.isArray(input.selectedIndices)
    ? parsed.drafts.filter((_d, idx) => input.selectedIndices!.includes(idx))
    : parsed.drafts;

  if (targetDrafts.length === 0) {
    throw new Error('请至少选择一套设计规范进行导入');
  }

  const imported: DesignSystemCatalogItem[] = [];
  const nowIso = new Date().toISOString();
  for (const draft of targetDrafts) {
    let resolvedLinked = draft.linkedResources ? { ...draft.linkedResources } : undefined;
    if (Array.isArray(draft.embeddedResources) && draft.embeddedResources.length > 0) {
      const existingWsRes = await listWorkspaceResources(workspaceId).catch(() => []);
      const uriRemap = new Map<string, string>();
      for (const emb of draft.embeddedResources) {
        try {
          const existingHit = resolveWorkspaceResourceByUri(emb.uri, existingWsRes);
          if (existingHit) {
            uriRemap.set(emb.uri, existingHit.resource.uri);
            continue;
          }
          const createdRes = await createWorkspaceResource({
            workspaceId,
            kind: emb.kind,
            name: emb.name || emb.slug || 'Imported Asset',
            slugHint: emb.slug,
            base64: emb.base64,
            mimeTypeHint: emb.mimeType,
            ...(emb.darkVariantBase64
              ? {
                  darkVariantBuffer: Buffer.from(emb.darkVariantBase64, 'base64'),
                }
              : {}),
            fontFamily: emb.fontFamily,
            fontWeight: emb.fontWeight,
            fontStyle: emb.fontStyle,
            licenseType: emb.licenseType || 'enterprise-licensed',
            autoCompressFontToWoff: false,
          });
          uriRemap.set(emb.uri, createdRes.uri);
        } catch {
          // Ignore malformed embedded resource entry without failing DS import
        }
      }
      if (resolvedLinked && uriRemap.size > 0) {
        for (const k of ['fontDisplayUri', 'fontBodyUri', 'fontMonoUri', 'logoUri'] as const) {
          const cur = resolvedLinked[k];
          if (cur && uriRemap.has(cur)) {
            resolvedLinked[k] = uriRemap.get(cur);
          }
        }
        if (Array.isArray(resolvedLinked.iconPackUris)) {
          resolvedLinked.iconPackUris = resolvedLinked.iconPackUris.map(
            (u) => uriRemap.get(u) || u
          );
        }
      }
    }

    const created = await createCustomDesignSystem(
      {
        name: draft.name,
        slugHint: draft.slugHint,
        category: draft.category,
        description: draft.description,
        tags: draft.tags,
        ...(resolvedLinked ? { linkedResources: resolvedLinked } : {}),
        source: {
          type: 'import',
          format: draft.detectedFormat,
          ...(draft.sourceUrl ? { url: draft.sourceUrl } : {}),
          ...(draft.upstreamSlug ? { upstreamSlug: draft.upstreamSlug } : {}),
          syncedAt: nowIso,
        },
        styleMood: draft.styleMood,
        accentColor: draft.swatch.accent,
        bgColor: draft.swatch.bg,
        inkColor: draft.swatch.ink,
        tokensCss: draft.tokensCss,
        designMd: draft.designMd,
        skipLlmEnrichment: true,
      },
      workspaceId
    );
    imported.push(created);
  }

  const catalog = await loadAssetCatalog(workspaceId);
  return {
    ...parsed,
    imported,
    catalog,
  };
}
