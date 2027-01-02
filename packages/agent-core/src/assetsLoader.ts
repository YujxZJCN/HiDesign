import fs from 'node:fs/promises';
import path from 'node:path';
import { generateText } from 'ai';
import {
  deleteCustomDsRecord,
  getCustomDsRecord,
  listCustomDsRecords,
  upsertCustomDsRecord,
} from '@hidesign/db';
import {
  ENGLISH_FALLBACK_DESIGN_MD_HEADER_RE,
  FALLBACK_DESIGN_MD_HEADER_RE,
  buildCustomDesignTokensCss,
  buildCustomSpecimenHtml,
  buildFallbackDesignMd,
  computeContrastOnColor,
  getDefaultFontsForMood,
  getDesignSystemCategoryMeta,
  isDarkHexColor,
  isLegacyMobileFlowSlug,
  normalizeRadiusPx,
  parseTokensCssVars,
  patchTokensCssPreservingExtras,
  resolveDesignSystemCategoryId,
  sanitizeCssColor,
  sanitizeCssFontStack,
  syncDesignMdAfterTokenPatch,
  updateTokensCssCommentHeader,
  type AssetCatalog,
  type CreateCustomDesignSystemRequest,
  type DesignSystemCatalogItem,
  type DesignSystemSourceMeta,
  type DesignSystemStyleMood,
  type StageMode,
  type UpdateCustomDesignSystemRequest,
} from '@hidesign/shared';
import { generateLocalCliText } from './localCliRunner';
import { resolveModelRuntime } from './modelRouter';

export {
  computeContrastOnColor,
  isDarkHexColor,
  sanitizeCssColor,
  sanitizeCssFontStack,
};

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Strictly validates asset slugs (design systems, templates, skills) to block
 * path traversal (`../`, null bytes, absolute paths, Windows separators).
 */
export function assertSafeSlug(slug: string, label = 'slug'): string {
  const cleaned = String(slug || '').trim().toLowerCase();
  if (!SAFE_SLUG_RE.test(cleaned)) {
    throw new Error(`Invalid ${label}: "${slug}"`);
  }
  return cleaned;
}

function resolveUnderRoot(rootDir: string, ...segments: string[]): string {
  const base = path.resolve(rootDir);
  const target = path.resolve(base, ...segments);
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new Error(`Path traversal blocked: ${segments.join('/')}`);
  }
  return target;
}

function resolveMonorepoRoot(): string {
  const cwd = process.cwd();
  return cwd.endsWith(`${path.sep}apps${path.sep}web`) ? path.resolve(cwd, '..', '..') : cwd;
}

function resolveAssetsRoot(): string {
  return path.join(resolveMonorepoRoot(), 'assets');
}

const BOILERPLATE_DS_DESC_RE = /^Bundled\s+OpenDesign\s+package\b/i;

interface CachedBuiltinCatalog {
  path: string;
  mtimeMs: number;
  size: number;
  base: AssetCatalog;
  cleanedBuiltins: DesignSystemCatalogItem[];
  templates: AssetCatalog['templates'];
}

let cachedBuiltinCatalog: CachedBuiltinCatalog | null = null;
const cachedBuiltinDsBundles = new Map<string, LoadedDesignSystem>();

async function loadBuiltinCatalogCached(): Promise<CachedBuiltinCatalog> {
  const catalogPath = path.join(resolveAssetsRoot(), 'catalog.json');
  const stat = await fs.stat(catalogPath);
  if (
    cachedBuiltinCatalog &&
    cachedBuiltinCatalog.path === catalogPath &&
    cachedBuiltinCatalog.mtimeMs === stat.mtimeMs &&
    cachedBuiltinCatalog.size === stat.size
  ) {
    return cachedBuiltinCatalog;
  }
  const raw = await fs.readFile(catalogPath, 'utf8');
  const base = JSON.parse(raw) as AssetCatalog;
  const cleanedBuiltins = (base.designSystems || []).map((ds) =>
    BOILERPLATE_DS_DESC_RE.test(ds.description || '') ? { ...ds, description: '' } : ds
  );
  const templates = (base.templates || []).filter((tpl) => !isLegacyMobileFlowSlug(tpl.id));
  cachedBuiltinCatalog = {
    path: catalogPath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    base,
    cleanedBuiltins,
    templates,
  };
  return cachedBuiltinCatalog;
}

export async function loadAssetCatalog(workspaceId?: string): Promise<AssetCatalog> {
  const [builtin, custom] = await Promise.all([
    loadBuiltinCatalogCached(),
    listCustomDsRecords(workspaceId),
  ]);
  return {
    ...builtin.base,
    designSystems: [...custom, ...builtin.cleanedBuiltins],
    templates: builtin.templates,
  };
}

export interface LoadedDesignSystem {
  slug: string;
  designMd: string;
  tokensCss: string;
  componentsHtml: string;
  manifestJson: string;
  isCustom?: boolean;
}

export async function loadDesignSystemBundle(
  slug: string,
  workspaceId?: string
): Promise<LoadedDesignSystem> {
  const safeSlug = assertSafeSlug(slug, 'design system slug');

  // Check unified DB/local custom design systems store first
  const custom = await getCustomDsRecord(safeSlug);
  if (custom) {
    const ownerWs = (custom.workspaceId || 'ws-demo').trim() || 'ws-demo';
    if (workspaceId && ownerWs !== workspaceId) {
      throw new Error('Forbidden: custom design system belongs to another workspace');
    }
    return {
      slug: safeSlug,
      designMd: custom.designMd,
      tokensCss: custom.tokensCss,
      componentsHtml: custom.componentsHtml,
      manifestJson: JSON.stringify(custom.manifest, null, 2),
      isCustom: true,
    };
  }

  const assetsRoot = resolveAssetsRoot();
  const cacheKey = `${assetsRoot}::${safeSlug}`;
  const cached = cachedBuiltinDsBundles.get(cacheKey);
  if (cached) {
    return { ...cached };
  }

  const builtinDir = resolveUnderRoot(assetsRoot, 'design-systems', safeSlug);
  const readSafe = async (file: string) => {
    try {
      return await fs.readFile(path.join(builtinDir, file), 'utf8');
    } catch {
      return '';
    }
  };

  const [designMd, tokensCss, componentsHtml, manifestJson] = await Promise.all([
    readSafe('DESIGN.md'),
    readSafe('tokens.css'),
    readSafe('components.html'),
    readSafe('manifest.json'),
  ]);
  const bundle: LoadedDesignSystem = {
    slug: safeSlug,
    designMd,
    tokensCss,
    componentsHtml,
    manifestJson,
    isCustom: false,
  };
  if (designMd || tokensCss || componentsHtml || manifestJson) {
    cachedBuiltinDsBundles.set(cacheKey, bundle);
  }
  return { ...bundle };
}

export interface ExtractedVisionPalette {
  bg?: string;
  surface?: string;
  fg?: string;
  muted?: string;
  accent?: string;
  radiusPx?: number;
}

const SAFE_HEX_RE = /^#[0-9a-f]{3,8}$/i;

export function extractPaletteFromVisionResponse(rawText: string): {
  palette: ExtractedVisionPalette;
  cleanedMarkdown: string;
} {
  const match = rawText.match(/^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*/i);
  if (!match) {
    return { palette: {}, cleanedMarkdown: rawText.trim() };
  }
  try {
    const parsed = JSON.parse(match[1]) as Record<string, unknown>;
    const palette: ExtractedVisionPalette = {};
    for (const key of ['bg', 'surface', 'fg', 'muted', 'accent'] as const) {
      const val = typeof parsed[key] === 'string' ? parsed[key].trim() : '';
      if (SAFE_HEX_RE.test(val)) {
        palette[key] = val;
      }
    }
    const r = Number(parsed.radiusPx);
    if (Number.isFinite(r) && r >= 0 && r <= 28) {
      palette.radiusPx = Math.round(r);
    }
    const cleaned = rawText.slice(match[0].length).trim();
    return { palette, cleanedMarkdown: cleaned || rawText.trim() };
  } catch {
    return { palette: {}, cleanedMarkdown: rawText.trim() };
  }
}

async function generateUniqueCustomDsSlug(name: string, slugHint?: string): Promise<string> {
  const rawBase = (slugHint || name || '')
    .toLowerCase()
    .replace(/^custom-/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 32);
  const baseSlug = rawBase || 'brand';

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const ts = Date.now().toString(36).slice(-4);
    const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
    const candidate = assertSafeSlug(`custom-${baseSlug}-${ts}${rand}`, 'custom design system slug');
    const existing = await getCustomDsRecord(candidate);
    if (!existing) return candidate;
  }
  return assertSafeSlug(
    `custom-${baseSlug}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`.slice(0, 64),
    'custom design system slug'
  );
}

export function buildClonedDesignSystemName(
  sourceName: string,
  existingNames: Set<string>,
  locale: 'zh' | 'en' = 'zh'
): string {
  const isEn = locale === 'en';
  const base =
    sourceName
      .trim()
      .replace(/（副本(?:\s*\d+)?）$/, '')
      .replace(/\s*\(Copy(?:\s+\d+)?\)$/i, '')
      .trim()
      .slice(0, 38) || (isEn ? 'Custom Design System' : '自定义规范');
  const firstSuffix = isEn ? ' (Copy)' : '（副本）';
  const firstCandidate = `${base.slice(0, Math.max(1, 48 - firstSuffix.length))}${firstSuffix}`;
  if (!existingNames.has(firstCandidate.toLowerCase())) {
    return firstCandidate;
  }
  for (let n = 2; n <= 99; n += 1) {
    const suffix = isEn ? ` (Copy ${n})` : `（副本 ${n}）`;
    const candidate = `${base.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
    if (!existingNames.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return firstCandidate;
}

function sanitizeDesignSystemTags(raw?: string[] | null): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = Array.from(
    new Set(
      raw
        .map((t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 20))
        .filter(Boolean)
    )
  ).slice(0, 8);
  return cleaned.length > 0 ? cleaned : undefined;
}

export interface CreateCustomDesignSystemOptions {
  onLlmEnrichmentResult?: (meta: { succeeded: boolean; estimatedTokens?: number }) => void;
}

export async function createCustomDesignSystem(
  input: CreateCustomDesignSystemRequest,
  workspaceId = 'ws-demo',
  options?: CreateCustomDesignSystemOptions
): Promise<DesignSystemCatalogItem> {
  if (input.cloneFromSlug?.trim()) {
    const safeSourceSlug = assertSafeSlug(input.cloneFromSlug, 'source design system slug');
    const sourceBundle = await loadDesignSystemBundle(safeSourceSlug, workspaceId);
    const catalog = await loadAssetCatalog(workspaceId);
    const sourceItem = catalog.designSystems.find((d) => d.slug === safeSourceSlug);
    if (!sourceItem && !sourceBundle.tokensCss.trim() && !sourceBundle.designMd.trim()) {
      throw new Error(`Design system not found: ${safeSourceSlug}`);
    }
    const existingNames = new Set(
      catalog.designSystems.map((d) => d.name.trim().toLowerCase()).filter(Boolean)
    );
    const cloneLocale: 'zh' | 'en' = input.locale === 'en' ? 'en' : 'zh';
    const sourceName = sourceItem?.name?.trim() || safeSourceSlug;
    const cleanName =
      (input.name || '').trim().slice(0, 48) ||
      buildClonedDesignSystemName(sourceName, existingNames, cloneLocale);
    const cleanCategory =
      (input.category || '').trim().slice(0, 24) ||
      (sourceItem?.isCustom
        ? sourceItem.category
        : cloneLocale === 'en'
          ? 'Custom Brand'
          : '自定义品牌') ||
      (cloneLocale === 'en' ? 'Custom Brand' : '自定义品牌');
    const cleanDescription =
      input.description !== undefined
        ? input.description.trim().slice(0, 240)
        : (sourceItem?.description || '').trim().slice(0, 240) ||
          (cloneLocale === 'en'
            ? `Custom visual design system cloned from "${sourceName}"`
            : `基于「${sourceName}」派生的自定义视觉规范`);

    const slug = await generateUniqueCustomDsSlug(cleanName, input.slugHint || safeSourceSlug);

    let tokensCss =
      typeof input.tokensCss === 'string' && input.tokensCss.trim()
        ? input.tokensCss
        : sourceBundle.tokensCss;

    const sourceVars = parseTokensCssVars(tokensCss);
    const sourceBg = sanitizeCssColor(sourceVars['--bg'], sourceItem?.swatch.bg || '#ffffff');
    const bg = sanitizeCssColor(input.bgColor, sourceBg);
    const isDark = isDarkHexColor(bg);
    const sourceSurface = sanitizeCssColor(
      sourceVars['--surface'],
      isDark ? '#1c1c20' : bg.toLowerCase() === '#ffffff' || bg.toLowerCase() === '#fff' ? '#fafafa' : '#ffffff'
    );
    const surface = sanitizeCssColor(input.surfaceColor, sourceSurface);
    const sourceFg = sanitizeCssColor(
      sourceVars['--fg'] || sourceVars['--ink'],
      sourceItem?.swatch.ink || (isDark ? '#f4f4f5' : '#171717')
    );
    const fg = sanitizeCssColor(input.inkColor, sourceFg);
    const sourceMuted = sanitizeCssColor(
      sourceVars['--muted'] || sourceVars['--fg-2'],
      isDark ? '#a1a1aa' : '#5c5c5c'
    );
    const muted = sanitizeCssColor(input.mutedColor, sourceMuted);
    const sourceBorder = sanitizeCssColor(
      sourceVars['--border'],
      isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
    );
    const border = sanitizeCssColor(input.borderColor, sourceBorder);
    const sourceAccent = sanitizeCssColor(
      sourceVars['--accent'],
      sourceItem?.swatch.accent || (isDark ? '#e4e4e7' : '#141413')
    );
    const accent = sanitizeCssColor(input.accentColor, sourceAccent);
    const accentChanged = accent.toLowerCase() !== sourceAccent.toLowerCase();
    const accentOn = input.accentOnColor
      ? sanitizeCssColor(input.accentOnColor, computeContrastOnColor(accent))
      : accentChanged
        ? computeContrastOnColor(accent)
        : sanitizeCssColor(sourceVars['--accent-on'], computeContrastOnColor(accent));
    const radiusMatch = (sourceVars['--radius-md'] || sourceVars['--radius'] || '').match(/(\d+(?:\.\d+)?)/);
    const radius =
      typeof input.radiusPx === 'number'
        ? normalizeRadiusPx(input.radiusPx, input.styleMood)
        : radiusMatch
          ? normalizeRadiusPx(Number(radiusMatch[1]), undefined)
          : 10;
    const defaultFonts = getDefaultFontsForMood(isDark ? 'dark' : 'minimal');
    const fontDisplay = sanitizeCssFontStack(
      input.fontDisplay,
      sourceVars['--font-display'] || defaultFonts.fontDisplay
    );
    const fontBody = sanitizeCssFontStack(
      input.fontBody,
      sourceVars['--font-body'] || defaultFonts.fontBody
    );
    const fontMono = input.fontMono
      ? sanitizeCssFontStack(input.fontMono, 'ui-monospace, "SFMono-Regular", Menlo, monospace')
      : undefined;

    const hasCloneTokenOverrides = Boolean(
      typeof input.tokensCss !== 'string' &&
        (input.bgColor ||
          input.surfaceColor ||
          input.inkColor ||
          input.mutedColor ||
          input.borderColor ||
          input.accentColor ||
          input.accentOnColor ||
          typeof input.radiusPx === 'number' ||
          input.fontDisplay ||
          input.fontBody ||
          input.fontMono)
    );

    if (!tokensCss.trim()) {
      tokensCss = buildCustomDesignTokensCss({
        name: cleanName,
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
        fontMono,
        radius,
        isDark,
      });
    } else if (hasCloneTokenOverrides) {
      tokensCss = patchTokensCssPreservingExtras(tokensCss, {
        name: cleanName,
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
        fontMono,
        radius,
        isDark,
      });
    } else {
      tokensCss = updateTokensCssCommentHeader(tokensCss, cleanName, slug);
    }

    let designMd =
      typeof input.designMd === 'string' && input.designMd.trim()
        ? input.designMd.trim()
        : sourceBundle.designMd;

    if (!designMd.trim()) {
      designMd = buildFallbackDesignMd({
        name: cleanName,
        category: cleanCategory,
        mood: isDark ? 'dark' : 'minimal',
        description: cleanDescription,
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
        locale: cloneLocale,
      });
    } else if (FALLBACK_DESIGN_MD_HEADER_RE.test(designMd)) {
      designMd = designMd.replace(
        FALLBACK_DESIGN_MD_HEADER_RE,
        cloneLocale === 'en'
          ? `# ${cleanName} — Custom Visual Design System\n`
          : `# ${cleanName} — 自定义视觉设计规范\n`
      );
    }

    const componentsHtml = buildCustomSpecimenHtml({
      name: cleanName,
      category: cleanCategory,
      description: cleanDescription,
      tokensCss,
      locale: cloneLocale,
    });

    const clonedTags = sanitizeDesignSystemTags(input.tags ?? sourceItem?.tags);
    const clonedLinkedResources =
      input.linkedResources !== undefined
        ? input.linkedResources || undefined
        : sourceItem?.linkedResources;
    const item: DesignSystemCatalogItem = {
      id: slug,
      slug,
      name: cleanName,
      category: cleanCategory,
      description: cleanDescription,
      swatch: { accent, bg, ink: fg },
      files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
      hasComponentsHtml: true,
      isCustom: true,
      ...(clonedTags ? { tags: clonedTags } : {}),
      ...(clonedLinkedResources ? { linkedResources: clonedLinkedResources } : {}),
      ...(input.officialLocked ? { officialLocked: true } : {}),
      ...(input.deprecated ? { deprecated: true } : {}),
      ...(input.licenseType ? { licenseType: input.licenseType } : {}),
      source: input.source || {
        type: 'clone',
        syncedAt: new Date().toISOString(),
      },
    };

    await upsertCustomDsRecord({
      slug,
      workspaceId,
      manifest: item,
      designMd,
      tokensCss,
      componentsHtml,
    });

    options?.onLlmEnrichmentResult?.({ succeeded: false, estimatedTokens: 0 });
    return item;
  }

  const createLocale: 'zh' | 'en' = input.locale === 'en' ? 'en' : 'zh';
  const cleanName = (input.name || '').trim().slice(0, 48);
  if (!cleanName) {
    throw new Error('Invalid design system name: name is required');
  }
  const cleanDescription =
    (input.description || '').trim().slice(0, 240) ||
    (createLocale === 'en'
      ? `${cleanName} visual design system`
      : `${cleanName} 视觉设计规范`);
  const cleanCategory =
    (input.category || '').trim().slice(0, 24) ||
    (createLocale === 'en' ? 'Custom Brand' : '自定义品牌');
  const slug = await generateUniqueCustomDsSlug(cleanName, input.slugHint);

  const rawMood = input.styleMood || 'minimal';
  const provisionalBg = sanitizeCssColor(
    input.bgColor,
    rawMood === 'dark' ? '#111113' : '#ffffff'
  );
  // Derive polarity from the actual canvas background color (so an explicit light bgColor never gets invisible light ink)
  let isDark = isDarkHexColor(provisionalBg);
  let bg = provisionalBg;
  const defaultLightSurface = bg.toLowerCase() === '#ffffff' || bg.toLowerCase() === '#fff' ? '#fafafa' : '#ffffff';
  let surface = sanitizeCssColor(input.surfaceColor, isDark ? '#1c1c20' : defaultLightSurface);
  let fg = sanitizeCssColor(input.inkColor, isDark ? '#f4f4f5' : '#171717');
  let muted = sanitizeCssColor(input.mutedColor, isDark ? '#a1a1aa' : '#5c5c5c');
  let border = sanitizeCssColor(
    input.borderColor,
    isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
  );
  let accent = sanitizeCssColor(input.accentColor, isDark ? '#e4e4e7' : '#141413');
  let radius = normalizeRadiusPx(input.radiusPx, rawMood);
  const defaultFonts = getDefaultFontsForMood(rawMood);
  const fontDisplay = sanitizeCssFontStack(input.fontDisplay, defaultFonts.fontDisplay);
  const fontBody = sanitizeCssFontStack(input.fontBody, defaultFonts.fontBody);
  const fontMono = input.fontMono
    ? sanitizeCssFontStack(input.fontMono, 'ui-monospace, "SFMono-Regular", Menlo, monospace')
    : undefined;

  let designMd = typeof input.designMd === 'string' ? input.designMd.trim() : '';

  let llmEnrichmentSucceeded = false;
  let llmEstimatedTokens = 0;
  const shouldRunLlmEnrichment = !designMd && !input.skipLlmEnrichment;
  const resolved = shouldRunLlmEnrichment ? resolveModelRuntime(input.byok) : null;
  if (resolved) {
    try {
      const hasRefImg = Boolean(input.referenceImageBase64 && resolved.visionSupported);
      const docLang = createLocale === 'en' ? 'natural English' : 'natural Chinese';
      const typeRule =
        createLocale === 'en'
          ? 'typography scale/leading/tracking rules'
          : 'CJK typography leading/tracking rules';
      const enrichmentPrompt = hasRefImg
        ? `A brand reference screenshot is attached for custom design system "${cleanName}" (Brief: ${cleanDescription}, mood=${rawMood}). Visually inspect the screenshot and extract its REAL dominant canvas background (--bg), elevated card/surface color (--surface), primary ink/text (--fg), secondary muted text (--muted), signature accent CTA/brand color (--accent), and typical border radius in pixels (radiusPx). Start your reply with a fenced \`\`\`json block containing ONLY {"bg":"#...","surface":"#...","fg":"#...","muted":"#...","accent":"#...","radiusPx":8}, followed by a concise, practical DESIGN.md specification in ${docLang} referencing those exact extracted hex tokens, typography scale, spacing discipline, and explicit anti-template constraints (no generic purple gradients, no emoji icons, restrained accent budget).`
        : `Generate a concise, practical DESIGN.md specification in ${docLang} (with exact CSS token names --bg, --surface, --fg, --muted, --accent, --border, --radius-md) for a custom design system named "${cleanName}". Brief: ${cleanDescription}. Base colors: bg=${bg}, fg=${fg}, accent=${accent}, mood=${rawMood}. Include concrete palette usage ratio (70-90% neutrals, restrained single accent), ${typeRule}, border/elevation discipline, and explicit anti-cliché rules. Write cleanly without marketing buzzwords.`;

      let generatedText = '';
      let reportedTokens = 0;
      if (resolved.kind === 'local-cli') {
        const cliRes = await generateLocalCliText({
          provider: resolved.provider,
          model: resolved.explicitModel,
          prompt: enrichmentPrompt,
          images:
            hasRefImg && input.referenceImageBase64
              ? [{ dataUrl: input.referenceImageBase64 }]
              : undefined,
          timeoutMs: 60_000,
        });
        generatedText = cliRes.text || '';
        if (cliRes.tokenUsage && cliRes.tokenUsage.totalTokens > 0) {
          reportedTokens = cliRes.tokenUsage.totalTokens;
        }
      } else {
        const userContent: Array<{ type: 'text'; text: string } | { type: 'image'; image: string }> = [
          { type: 'text', text: enrichmentPrompt },
        ];
        if (hasRefImg && input.referenceImageBase64) {
          userContent.push({ type: 'image', image: input.referenceImageBase64 });
        }
        const res = await generateText({
          model: resolved.model,
          messages: [{ role: 'user', content: userContent }],
        });
        generatedText = res.text || '';
        const reportedTotal = Number(res.usage?.totalTokens);
        const reportedPrompt = Number(res.usage?.promptTokens);
        const reportedCompletion = Number(res.usage?.completionTokens);
        const reportedSum =
          (Number.isFinite(reportedPrompt) && reportedPrompt > 0 ? reportedPrompt : 0) +
          (Number.isFinite(reportedCompletion) && reportedCompletion > 0 ? reportedCompletion : 0);
        if (Number.isFinite(reportedTotal) && reportedTotal > 0) {
          reportedTokens = Math.round(reportedTotal);
        } else if (reportedSum > 0) {
          reportedTokens = Math.round(reportedSum);
        }
      }

      if (generatedText.trim().length > 60) {
        const extracted = extractPaletteFromVisionResponse(generatedText);
        if (hasRefImg) {
          const prevDark = isDark;
          if (extracted.palette.bg) bg = sanitizeCssColor(extracted.palette.bg, bg);
          isDark = isDarkHexColor(bg);
          const flipped = isDark !== prevDark;
          if (extracted.palette.surface) {
            surface = sanitizeCssColor(extracted.palette.surface, surface);
          } else if (flipped && !input.surfaceColor) {
            surface = isDark
              ? '#1c1c20'
              : bg.toLowerCase() === '#ffffff' || bg.toLowerCase() === '#fff'
                ? '#fafafa'
                : '#ffffff';
          }
          if (extracted.palette.fg) {
            fg = sanitizeCssColor(extracted.palette.fg, fg);
          } else if (flipped && !input.inkColor) {
            fg = isDark ? '#f4f4f5' : '#171717';
          }
          if (extracted.palette.muted) {
            muted = sanitizeCssColor(extracted.palette.muted, muted);
          } else if (flipped && !input.mutedColor) {
            muted = isDark ? '#a1a1aa' : '#5c5c5c';
          }
          if (flipped && !input.borderColor) {
            border = isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)';
          }
          if (extracted.palette.accent) accent = sanitizeCssColor(extracted.palette.accent, accent);
          if (typeof extracted.palette.radiusPx === 'number') {
            radius = normalizeRadiusPx(extracted.palette.radiusPx, rawMood);
          }
        }
        designMd = extracted.cleanedMarkdown;
        if (designMd) {
          llmEnrichmentSucceeded = true;
          llmEstimatedTokens =
            reportedTokens > 0
              ? reportedTokens
              : Math.max(1, Math.ceil((enrichmentPrompt.length + generatedText.length) / 3.5));
        }
      }
    } catch {
      // keep deterministic DESIGN.md fallback
    }
  }

  const accentOn = sanitizeCssColor(input.accentOnColor, computeContrastOnColor(accent));

  if (!designMd) {
    designMd = buildFallbackDesignMd({
      name: cleanName,
      category: cleanCategory,
      mood: rawMood,
      description: cleanDescription,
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
      locale: createLocale,
    });
  }

  const tokensCss =
    typeof input.tokensCss === 'string' && input.tokensCss.trim()
      ? input.tokensCss
      : buildCustomDesignTokensCss({
          name: cleanName,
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
          fontMono,
          radius,
          isDark,
        });

  const finalVars = typeof input.tokensCss === 'string' && input.tokensCss.trim()
    ? parseTokensCssVars(tokensCss)
    : null;
  const finalSwatch = finalVars
    ? {
        accent: sanitizeCssColor(finalVars['--accent'], accent),
        bg: sanitizeCssColor(finalVars['--bg'], bg),
        ink: sanitizeCssColor(finalVars['--fg'] || finalVars['--ink'], fg),
      }
    : { accent, bg, ink: fg };

  const componentsHtml = buildCustomSpecimenHtml({
    name: cleanName,
    category: cleanCategory,
    description: cleanDescription,
    tokensCss,
    locale: createLocale,
  });

  const createdTags = sanitizeDesignSystemTags(input.tags);
  const item: DesignSystemCatalogItem = {
    id: slug,
    slug,
    name: cleanName,
    category: cleanCategory,
    description: cleanDescription,
    swatch: finalSwatch,
    files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
    hasComponentsHtml: true,
    isCustom: true,
    ...(createdTags ? { tags: createdTags } : {}),
    ...(input.source ? { source: input.source } : {}),
    ...(input.linkedResources ? { linkedResources: input.linkedResources } : {}),
    ...(input.officialLocked ? { officialLocked: true } : {}),
    ...(input.deprecated ? { deprecated: true } : {}),
    ...(input.licenseType ? { licenseType: input.licenseType } : {}),
  };

  await upsertCustomDsRecord({
    slug,
    workspaceId,
    manifest: item,
    designMd,
    tokensCss,
    componentsHtml,
  });

  options?.onLlmEnrichmentResult?.({
    succeeded: llmEnrichmentSucceeded,
    estimatedTokens: llmEnrichmentSucceeded ? llmEstimatedTokens : 0,
  });

  return item;
}

function rebuildFallbackDesignMdFromTokens(opts: {
  name: string;
  category: string;
  description: string;
  tokensCss: string;
  existingDesignMd: string;
  swatch: DesignSystemCatalogItem['swatch'];
}): string {
  const vars = parseTokensCssVars(opts.tokensCss);
  const bg = sanitizeCssColor(vars['--bg'], opts.swatch.bg || '#ffffff');
  const isDark = isDarkHexColor(bg);
  const defaultSurface = isDark
    ? '#1c1c20'
    : bg.toLowerCase() === '#ffffff' || bg.toLowerCase() === '#fff'
      ? '#fafafa'
      : '#ffffff';
  const surface = sanitizeCssColor(vars['--surface'], defaultSurface);
  const fg = sanitizeCssColor(vars['--fg'] || vars['--ink'], opts.swatch.ink || (isDark ? '#f4f4f5' : '#171717'));
  const muted = sanitizeCssColor(vars['--muted'] || vars['--fg-2'], isDark ? '#a1a1aa' : '#5c5c5c');
  const border = sanitizeCssColor(
    vars['--border'],
    isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
  );
  const accent = sanitizeCssColor(vars['--accent'], opts.swatch.accent || (isDark ? '#e4e4e7' : '#141413'));
  const accentOn = sanitizeCssColor(vars['--accent-on'], computeContrastOnColor(accent));
  const existingRadiusMatch = (vars['--radius-md'] || vars['--radius'] || '').match(/(\d+(?:\.\d+)?)/);
  const existingMoodMatch = opts.existingDesignMd.match(/-\s*\*\*(?:气质|Mood)\*\*[：:]\s*([^\r\n]+)/i);
  const parsedMood = existingMoodMatch?.[1]?.trim().toLowerCase() as DesignSystemStyleMood | undefined;
  const validMood: DesignSystemStyleMood =
    parsedMood &&
    (parsedMood === 'minimal' ||
      parsedMood === 'editorial' ||
      parsedMood === 'bold' ||
      parsedMood === 'dark' ||
      parsedMood === 'soft') &&
    (parsedMood === 'dark') === isDark
      ? parsedMood
      : isDark
        ? 'dark'
        : 'minimal';
  const radius = normalizeRadiusPx(
    existingRadiusMatch ? Number(existingRadiusMatch[1]) : undefined,
    validMood
  );
  const defaultFonts = getDefaultFontsForMood(validMood);
  return buildFallbackDesignMd({
    name: opts.name,
    category: opts.category,
    mood: validMood,
    description: opts.description,
    bg,
    surface,
    fg,
    muted,
    accent,
    accentOn,
    border,
    radius,
    fontDisplay: sanitizeCssFontStack(vars['--font-display'], defaultFonts.fontDisplay),
    fontBody: sanitizeCssFontStack(vars['--font-body'], defaultFonts.fontBody),
    locale: ENGLISH_FALLBACK_DESIGN_MD_HEADER_RE.test(opts.existingDesignMd) ? 'en' : 'zh',
  });
}

export async function updateCustomDesignSystem(
  input: UpdateCustomDesignSystemRequest,
  workspaceId?: string
): Promise<DesignSystemCatalogItem> {
  const safeSlug = assertSafeSlug(input.slug, 'custom design system slug');
  const existing = await getCustomDsRecord(safeSlug);
  if (!existing) {
    throw new Error(`Custom design system not found: ${safeSlug}`);
  }
  const existingOwnerWs = (existing.workspaceId || 'ws-demo').trim() || 'ws-demo';
  if (workspaceId && existingOwnerWs !== workspaceId) {
    throw new Error(`Forbidden: custom design system belongs to another workspace`);
  }

  const nextName = input.name?.trim().slice(0, 48) || existing.manifest.name;
  const nextCategory =
    typeof input.category === 'string'
      ? input.category.trim().slice(0, 24) || '自定义品牌'
      : existing.manifest.category || '自定义品牌';
  const nextDescription =
    input.description !== undefined
      ? input.description.trim().slice(0, 240)
      : existing.manifest.description;

  const nextTags =
    input.tags !== undefined ? sanitizeDesignSystemTags(input.tags) : existing.manifest.tags;
  const nextSource = input.source !== undefined ? input.source : existing.manifest.source;

  const nextManifest: DesignSystemCatalogItem = {
    ...existing.manifest,
    name: nextName,
    category: nextCategory,
    description: nextDescription,
    isCustom: true,
    hasComponentsHtml: true,
    ...(nextTags ? { tags: nextTags } : {}),
    ...(nextSource ? { source: nextSource } : {}),
  };
  if (input.tags !== undefined && !nextTags) {
    delete nextManifest.tags;
  }
  if (input.source !== undefined && !nextSource) {
    delete nextManifest.source;
  }
  if (input.linkedResources !== undefined) {
    if (input.linkedResources && Object.values(input.linkedResources).some(Boolean)) {
      nextManifest.linkedResources = input.linkedResources;
    } else {
      delete nextManifest.linkedResources;
    }
  }
  if (input.officialLocked !== undefined) {
    nextManifest.officialLocked = Boolean(input.officialLocked);
  }
  if (input.deprecated !== undefined) {
    nextManifest.deprecated = Boolean(input.deprecated);
  }
  if (input.licenseType !== undefined) {
    nextManifest.licenseType = input.licenseType;
  }

  const hasStructuredTokenPatch = Boolean(
    input.accentColor ||
      input.bgColor ||
      input.surfaceColor ||
      input.inkColor ||
      input.mutedColor ||
      input.borderColor ||
      input.accentOnColor ||
      typeof input.radiusPx === 'number' ||
      input.styleMood ||
      input.fontDisplay ||
      input.fontBody ||
      input.fontMono
  );

  let nextTokensCss = existing.tokensCss;
  let nextDesignMd = typeof input.designMd === 'string' ? input.designMd : existing.designMd;

  if (typeof input.tokensCss === 'string') {
    nextTokensCss =
      nextName !== existing.manifest.name
        ? updateTokensCssCommentHeader(input.tokensCss, nextName, safeSlug)
        : input.tokensCss;
    const vars = parseTokensCssVars(nextTokensCss);
    nextManifest.swatch = {
      accent: sanitizeCssColor(vars['--accent'], nextManifest.swatch.accent),
      bg: sanitizeCssColor(vars['--bg'], nextManifest.swatch.bg),
      ink: sanitizeCssColor(vars['--fg'] || vars['--ink'], nextManifest.swatch.ink),
    };
    if (
      typeof input.designMd !== 'string' &&
      FALLBACK_DESIGN_MD_HEADER_RE.test(existing.designMd)
    ) {
      nextDesignMd = rebuildFallbackDesignMdFromTokens({
        name: nextName,
        category: nextCategory,
        description: nextDescription,
        tokensCss: nextTokensCss,
        existingDesignMd: existing.designMd,
        swatch: nextManifest.swatch,
      });
    }
  } else if (hasStructuredTokenPatch) {
    const vars = parseTokensCssVars(existing.tokensCss);
    const existingBg = sanitizeCssColor(vars['--bg'], existing.manifest.swatch.bg || '#ffffff');
    const wasDark = isDarkHexColor(existingBg);

    let bg: string;
    if (input.bgColor) {
      bg = sanitizeCssColor(input.bgColor, existingBg);
    } else if (input.styleMood === 'dark' && !wasDark) {
      bg = '#111113';
    } else if (input.styleMood && input.styleMood !== 'dark' && wasDark) {
      bg = '#ffffff';
    } else {
      bg = existingBg;
    }

    const isDark = isDarkHexColor(bg);
    const polarityChanged = isDark !== wasDark;
    const defaultSurfaceForBg = isDark
      ? '#1c1c20'
      : bg.toLowerCase() === '#ffffff' || bg.toLowerCase() === '#fff'
        ? '#fafafa'
        : '#ffffff';

    const existingSurface = sanitizeCssColor(vars['--surface'], defaultSurfaceForBg);
    const surfaceFallback = polarityChanged
      ? defaultSurfaceForBg
      : input.bgColor && existingSurface.toLowerCase() === bg.toLowerCase()
        ? defaultSurfaceForBg
        : existingSurface;
    const surface = sanitizeCssColor(input.surfaceColor, surfaceFallback);

    const existingFg = sanitizeCssColor(
      vars['--fg'] || vars['--ink'],
      existing.manifest.swatch.ink || (wasDark ? '#f4f4f5' : '#171717')
    );
    const fg = sanitizeCssColor(
      input.inkColor,
      polarityChanged ? (isDark ? '#f4f4f5' : '#171717') : existingFg
    );

    const existingMuted = sanitizeCssColor(vars['--muted'], wasDark ? '#a1a1aa' : '#5c5c5c');
    const muted = sanitizeCssColor(
      input.mutedColor,
      polarityChanged ? (isDark ? '#a1a1aa' : '#5c5c5c') : existingMuted
    );

    const existingBorder = sanitizeCssColor(
      vars['--border'],
      wasDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.09)'
    );
    const border = sanitizeCssColor(
      input.borderColor,
      polarityChanged
        ? isDark
          ? 'rgba(255, 255, 255, 0.12)'
          : 'rgba(0, 0, 0, 0.09)'
        : existingBorder
    );

    const existingAccent = sanitizeCssColor(
      vars['--accent'],
      existing.manifest.swatch.accent || '#141413'
    );
    const accent = sanitizeCssColor(input.accentColor, existingAccent);
    const accentChanged = accent.toLowerCase() !== existingAccent.toLowerCase();
    const accentOn = input.accentOnColor
      ? sanitizeCssColor(input.accentOnColor, computeContrastOnColor(accent))
      : accentChanged
        ? computeContrastOnColor(accent)
        : sanitizeCssColor(vars['--accent-on'], computeContrastOnColor(accent));

    const existingRadiusMatch = (vars['--radius-md'] || vars['--radius'] || '').match(/(\d+(?:\.\d+)?)/);
    const existingRadius = existingRadiusMatch ? Number(existingRadiusMatch[1]) : 10;
    const radius =
      typeof input.radiusPx === 'number'
        ? normalizeRadiusPx(input.radiusPx, input.styleMood)
        : normalizeRadiusPx(existingRadius, input.styleMood);

    const moodFonts = input.styleMood ? getDefaultFontsForMood(input.styleMood) : null;
    const fontDisplay = sanitizeCssFontStack(
      input.fontDisplay,
      moodFonts?.fontDisplay || vars['--font-display'] || getDefaultFontsForMood('minimal').fontDisplay
    );
    const fontBody = sanitizeCssFontStack(
      input.fontBody,
      moodFonts?.fontBody || vars['--font-body'] || getDefaultFontsForMood('minimal').fontBody
    );
    const fontMono = input.fontMono
      ? sanitizeCssFontStack(input.fontMono, 'ui-monospace, "SFMono-Regular", Menlo, monospace')
      : undefined;

    nextTokensCss = patchTokensCssPreservingExtras(existing.tokensCss, {
      name: nextName,
      slug: safeSlug,
      bg,
      surface,
      fg,
      muted,
      border,
      accent,
      accentOn,
      fontDisplay,
      fontBody,
      fontMono,
      radius,
      isDark,
    });
    nextManifest.swatch = { accent, bg, ink: fg };

    if (typeof input.designMd !== 'string') {
      const existingMoodMatch = existing.designMd.match(/-\s*\*\*气质\*\*[：:]\s*([^\r\n]+)/);
      const moodForMd =
        input.styleMood || (isDark ? 'dark' : existingMoodMatch?.[1]?.trim() || 'minimal');
      nextDesignMd = syncDesignMdAfterTokenPatch(
        existing.designMd,
        {
          bg: existingBg,
          surface: existingSurface,
          fg: existingFg,
          muted: existingMuted,
          accent: existingAccent,
          border: existingBorder,
          radius: existingRadius,
        },
        {
          name: nextName,
          category: nextCategory,
          mood: moodForMd,
          description: nextDescription,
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
      );
    }
  } else {
    if (nextName !== existing.manifest.name) {
      nextTokensCss = updateTokensCssCommentHeader(existing.tokensCss, nextName, safeSlug);
    }
    if (
      typeof input.designMd !== 'string' &&
      (nextName !== existing.manifest.name ||
        nextCategory !== existing.manifest.category ||
        nextDescription !== existing.manifest.description) &&
      FALLBACK_DESIGN_MD_HEADER_RE.test(existing.designMd)
    ) {
      nextDesignMd = rebuildFallbackDesignMdFromTokens({
        name: nextName,
        category: nextCategory,
        description: nextDescription,
        tokensCss: nextTokensCss,
        existingDesignMd: existing.designMd,
        swatch: nextManifest.swatch,
      });
    }
  }

  const shouldRebuildSpecimen =
    typeof input.tokensCss === 'string' ||
    hasStructuredTokenPatch ||
    nextName !== existing.manifest.name ||
    nextCategory !== existing.manifest.category ||
    nextDescription !== existing.manifest.description;
  const nextComponentsHtml = shouldRebuildSpecimen
    ? buildCustomSpecimenHtml({
        name: nextManifest.name,
        category: nextManifest.category,
        description: nextManifest.description,
        tokensCss: nextTokensCss,
      })
    : existing.componentsHtml;

  await upsertCustomDsRecord({
    slug: safeSlug,
    workspaceId: existing.workspaceId,
    manifest: nextManifest,
    designMd: nextDesignMd,
    tokensCss: nextTokensCss,
    componentsHtml: nextComponentsHtml,
  });

  return nextManifest;
}

export async function deleteCustomDesignSystem(
  slug: string,
  workspaceId?: string
): Promise<boolean> {
  const safeSlug = assertSafeSlug(slug, 'custom design system slug');
  return deleteCustomDsRecord(safeSlug, workspaceId);
}

function stripYamlFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
}

/**
 * Detects upstream catalog-stub SKILL.md entries (metadata/GitHub link placeholders without
 * substantive workflow instructions) so they are never injected into live LLM prompts.
 */
export function isCatalogStubSkill(markdown: string): boolean {
  const body = stripYamlFrontmatter(markdown);
  if (!body) return true;
  if (/catalog[- ]only|catalog entry only|discovery metadata only|not bundled in opendesign/i.test(markdown)) {
    return true;
  }
  const hasRealSteps = /^##\s+(?:workflow|operating rules|follow-up modes|steps|checklist)/im.test(body);
  const onlySummaryAndSource =
    /^##\s+what it does/im.test(body) && /^##\s+source/im.test(body) && !hasRealSteps;
  if (onlySummaryAndSource && body.length < 1500) {
    return true;
  }
  return false;
}

export async function resolveValidDesignSystemSlug(
  candidate: string,
  workspaceId?: string
): Promise<{ slug: string; name: string } | null> {
  const cleaned = String(candidate || '').trim().toLowerCase();
  if (!cleaned) return null;
  const catalog = await loadAssetCatalog(workspaceId);
  const exact = catalog.designSystems.find((d) => d.slug.toLowerCase() === cleaned);
  if (exact) return { slug: exact.slug, name: exact.name };
  const byName = catalog.designSystems.find((d) => d.name.trim().toLowerCase() === cleaned);
  if (byName) return { slug: byName.slug, name: byName.name };
  return null;
}

export interface LoadStageSkillOptions {
  /**
   * When false (e.g. blank first-turn prototype generation with 0 existing screens),
   * omit post-generation polish skills (`impeccable-design-polish`) so the Agent
   * focuses on fresh domain-first construction rather than post-edit polish passes.
   * Defaults to true when omitted for backward compatibility.
   */
  hasExistingPrototype?: boolean;
}

const RETIRED_PROTOTYPE_TEMPLATE_SLUGS = new Set([
  'web-prototype-taste-editorial',
  'web-prototype-taste-soft',
  'web-prototype-taste-brutalist',
  'saas-landing',
  'dashboard',
  'mobile-app',
  'pricing-page',
]);

function isHeadingOrSpacerLine(line: string): boolean {
  const t = line.trim();
  return (
    !t ||
    /^#{1,6}\s+/.test(t) ||
    /^[-*_]{3,}$/.test(t) ||
    /^\*\*[^*]+:\*\*$/.test(t) ||
    /^\|[\s:|-]+\|$/.test(t)
  );
}

function sliceLineCleanly(line: string, budget: number): string {
  if (budget <= 0) return '';
  if (line.length <= budget) return line.trimEnd();
  const slice = line.slice(0, budget);
  const lastBreak = Math.max(
    slice.lastIndexOf(' '),
    slice.lastIndexOf('。'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('，'),
    slice.lastIndexOf('.'),
    slice.lastIndexOf(';'),
    slice.lastIndexOf(',')
  );
  let out = (lastBreak >= Math.floor(budget * 0.45) ? slice.slice(0, lastBreak) : slice).trim();
  // Avoid leaving an unclosed inline backtick span or dangling emphasis marker
  if (((out.match(/`/g) || []).length % 2) === 1) {
    const lastTick = out.lastIndexOf('`');
    if (lastTick > Math.floor(budget * 0.35)) {
      out = out.slice(0, lastTick).trim();
    } else {
      out = out.replace(/`/g, '').trim();
    }
  }
  return out.replace(/[,;:—–\-([（【]+$/, '').trim();
}

/**
 * Truncates markdown cleanly at whole-line boundaries (never mid-word, never leaving
 * unclosed fenced code blocks, dangling empty headings, or orphan table headers/dividers).
 */
export function truncateMarkdownClean(markdown: string, maxChars: number): string {
  const normalized = markdown.replace(/\r\n/g, '\n').trim();
  if (!normalized || maxChars <= 0) return '';
  if (normalized.length <= maxChars) return normalized;

  const lines = normalized.split('\n');
  const kept: string[] = [];
  let accLen = 0;
  let inCodeFence = false;
  let fenceStartIdx = -1;
  let hasContentLine = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const isFenceToggle = /^```/.test(trimmed);
    const nextLen = accLen === 0 ? line.length : accLen + 1 + line.length;

    if (nextLen > maxChars) {
      // If we haven't captured any substantive content yet (only empty or headings/subheadings),
      // slice this first content line cleanly at a word/sentence boundary so sections with long
      // opening paragraphs never collapse to an empty string under tighter budgets.
      if (!inCodeFence && !hasContentLine && !isFenceToggle && !isHeadingOrSpacerLine(line)) {
        const remaining = kept.length === 0 ? maxChars : maxChars - accLen - 1;
        if (remaining >= 36) {
          const clipped = sliceLineCleanly(line, remaining);
          if (clipped) {
            kept.push(clipped);
            hasContentLine = true;
          }
        }
      }
      break;
    }

    if (isFenceToggle) {
      if (!inCodeFence) {
        inCodeFence = true;
        fenceStartIdx = kept.length;
      } else {
        inCodeFence = false;
        fenceStartIdx = -1;
      }
    } else if (!isHeadingOrSpacerLine(line)) {
      hasContentLine = true;
    }

    kept.push(line);
    accLen = nextLen;
  }

  // Never leave an unclosed ``` fenced code block that would swallow subsequent prompt sections
  if (inCodeFence && fenceStartIdx >= 0) {
    const hasContentBeforeFence = kept
      .slice(0, fenceStartIdx)
      .some((l) => !isHeadingOrSpacerLine(l));
    if (!hasContentBeforeFence && kept.length >= fenceStartIdx + 2) {
      // Section begins directly with a code block (e.g. slack Component Stylings):
      // trim lines so the closing ``` fits cleanly within maxChars.
      while (kept.length > fenceStartIdx + 1 && kept.join('\n').length + 4 > maxChars) {
        kept.pop();
      }
      if (kept.length >= fenceStartIdx + 2) {
        kept.push('```');
      } else {
        kept.length = fenceStartIdx;
      }
    } else {
      kept.length = fenceStartIdx;
    }
  }

  // Strip trailing orphan headings, horizontal rules, incomplete table dividers, or header-only tables
  let changed = true;
  while (changed && kept.length > 0) {
    changed = false;
    while (kept.length > 0 && isHeadingOrSpacerLine(kept[kept.length - 1])) {
      kept.pop();
      changed = true;
    }
    if (kept.length > 0) {
      const last = kept[kept.length - 1].trim();
      const prev = kept.length >= 2 ? kept[kept.length - 2].trim() : '';
      if (last.startsWith('|') && last.endsWith('|') && !prev.startsWith('|')) {
        kept.pop();
        changed = true;
      }
    }
  }

  return kept.join('\n').trim();
}

function stripSkillMetadataSections(markdown: string): string {
  const blocks = markdown.replace(/\r\n/g, '\n').trim().split(/\n(?=##\s+)/);
  return blocks
    .filter((block) => {
      if (!block.startsWith('## ')) return true;
      const heading = block.split('\n', 1)[0].toLowerCase();
      return !/^##\s+(?:source|license)\b/.test(heading);
    })
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function compressThemeAtmosphereSection(block: string, budget: number): string {
  const normalized = block.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= budget) return normalized;

  const lines = normalized.split('\n');
  const heading = lines[0];
  const rest = lines.slice(1).join('\n').trim();

  // Prefer Key Characteristics bullets + concise opening summary over multi-paragraph brand prose
  const keyCharIdx = rest.search(/\*\*key characteristics:?\*\*/i);
  if (keyCharIdx >= 0) {
    const intro = rest.slice(0, keyCharIdx).trim();
    const firstPara = intro.split(/\n\n+/)[0]?.trim() || '';
    const keyCharPart = rest.slice(keyCharIdx).trim();
    const compact = [heading, keyCharPart, firstPara].filter(Boolean).join('\n\n');
    if (compact.length <= budget) return compact;
    const headingAndBullets = `${heading}\n\n${keyCharPart}`;
    if (headingAndBullets.length <= budget) return headingAndBullets;
    return truncateMarkdownClean(headingAndBullets, budget);
  }

  return truncateMarkdownClean(normalized, budget);
}

function hasChromaticColorValue(text: string): boolean {
  const hexMatches = text.match(/#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/gi) || [];
  for (const hex of hexMatches) {
    const raw = hex.slice(1);
    const full =
      raw.length === 3 ? `${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}` : raw;
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    if (Math.max(r, g, b) - Math.min(r, g, b) >= 28) {
      return true;
    }
  }
  const hslMatch = text.match(/hsla?\(\s*[\d.]+(?:deg)?\s*,\s*([\d.]+)%/i);
  if (hslMatch && Number(hslMatch[1]) >= 25) return true;
  const oklchMatch = text.match(/oklch\(\s*[\d.]+%?\s+([\d.]+)/i);
  if (oklchMatch && Number(oklchMatch[1]) >= 0.05) return true;
  return false;
}

function compactColorBullet(bullet: string, maxLen: number): string {
  const singleLine = bullet.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;

  // Keep the token name + color code(s) intact and trim only verbose trailing prose.
  let minKeep = 0;
  const colorRe = /#(?:[0-9a-f]{3,8})\b|rgba?\([^)]+\)|hsla?\([^)]+\)|oklch\([^)]+\)/gi;
  let m: RegExpExecArray | null;
  while ((m = colorRe.exec(singleLine)) !== null) {
    const end = m.index + m[0].length;
    if (end <= maxLen) {
      minKeep = Math.max(minKeep, end);
    }
  }
  // Include closing `)` or `` `) `` immediately following the color value
  while (minKeep < singleLine.length && minKeep < maxLen && /[`)\]:]/.test(singleLine[minKeep])) {
    minKeep += 1;
  }

  const candidate = singleLine.slice(0, maxLen);
  const clauseBreaks = [' — ', ' -- ', '. ', '。', '; ', '；'];
  for (const sep of clauseBreaks) {
    const idx = candidate.indexOf(sep, Math.max(minKeep + 10, 28));
    if (idx >= minKeep && idx <= maxLen) {
      const shortened = candidate.slice(0, idx).trim().replace(/[,;:—–-]+$/, '').trim();
      if (((shortened.match(/`/g) || []).length % 2) === 0 && shortened.length >= minKeep) {
        return shortened;
      }
    }
  }

  const sliced = sliceLineCleanly(singleLine, maxLen);
  if (sliced.length >= minKeep) return sliced;
  // Last-resort safety: preserve through the color code if budget allows and backticks stay balanced
  if (minKeep > 0 && minKeep <= maxLen) {
    let safePrefix = singleLine.slice(0, minKeep).trim();
    if (((safePrefix.match(/`/g) || []).length % 2) === 1) {
      if (safePrefix.length + 1 <= maxLen) {
        safePrefix = `${safePrefix}\``;
      } else {
        safePrefix = safePrefix.replace(/`/g, '').trim();
      }
    }
    return safePrefix;
  }
  return sliced;
}

function compactTableRow(row: string, maxLen: number): string {
  const trimmed = row.trim();
  if (trimmed.length <= maxLen || !trimmed.startsWith('|') || !trimmed.endsWith('|')) {
    return trimmed;
  }
  const cells = trimmed
    .slice(1, -1)
    .split('|')
    .map((c) => c.trim());
  if (cells.length < 2) return trimmed;
  const fixedPrefix = `| ${cells.slice(0, -1).join(' | ')} | `;
  const availLast = maxLen - fixedPrefix.length - 2;
  if (availLast < 12) return trimmed;
  const shortenedLast = sliceLineCleanly(cells[cells.length - 1], availLast);
  if (!shortenedLast) return trimmed;
  return `${fixedPrefix}${shortenedLast} |`;
}

function compressColorTableSection(heading: string, lines: string[], budget: number): string {
  interface ParsedTable {
    id: number;
    headerRow: string;
    dividerRow: string;
    headerKey: string;
    subsection: string;
    rows: Array<{ tableId: number; row: string; globalIdx: number; score: number }>;
  }

  const tables: ParsedTable[] = [];
  let currentSub = '';
  let globalIdx = 0;

  const scoreRow = (row: string, subsection: string): number => {
    const low = row.toLowerCase();
    const subLow = subsection.toLowerCase();
    const isVariant = /\b(?:hover|active|soft|subtle|dark|light)\b/.test(low) && !/\bprimary\b/.test(low);
    if (
      /`--accent`\b/.test(low) ||
      (/primary\s+brand|brand\s+background|\bbrand\s+primary\b/.test(low) && !isVariant) ||
      (/\bbrand\b/.test(low) && !/\b(?:hover|active|soft|subtle)\b/.test(low) && !/sidebar-hover|sidebar-active/.test(low))
    ) {
      return 0;
    }
    if (
      /`--bg(?:-primary)?`\b/.test(low) ||
      /\bcanvas\b|\bpage\s+background\b|\bmain\s+message\s+area\b/.test(low)
    ) {
      return 1;
    }
    if (
      /`--(?:fg|text-primary)`\b/.test(low) ||
      /\b(?:default|primary(?:\s+body)?)\s+text\b/.test(low)
    ) {
      return 2;
    }
    if (/`--(?:surface|bg-secondary)`\b/.test(low)) return 3;
    if (/`--accent-hover`\b/.test(low) || (/brand\s+primary/.test(subLow) && !/sidebar-/.test(low))) {
      return 4;
    }
    if (/`--(?:muted|border|text-secondary)`\b/.test(low)) return 5;
    return 6;
  };

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (/^##\s+/.test(trimmed)) {
      // Stop before secondary H2 sections (e.g. chart palettes) once we have captured a core token table
      if (tables.length > 0) break;
      i += 1;
      continue;
    }
    if (/^###\s+/.test(trimmed)) {
      currentSub = trimmed;
      i += 1;
      continue;
    }
    if (trimmed.startsWith('|')) {
      const start = i;
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        i += 1;
      }
      const block = lines.slice(start, i).map((l) => l.trim());
      if (block.length >= 3 && /^\|[\s:|-]+\|$/.test(block[1])) {
        const headerRow = block[0];
        const dividerRow = block[1];
        const headerKey = headerRow.toLowerCase().replace(/\s+/g, ' ').trim();
        const tableId = tables.length;
        const rows = block.slice(2).map((row) => ({
          tableId,
          row,
          globalIdx: globalIdx++,
          score: scoreRow(row, currentSub),
        }));
        tables.push({ id: tableId, headerRow, dividerRow, headerKey, subsection: currentSub, rows });
      }
      continue;
    }
    i += 1;
  }

  if (tables.length === 0) return '';

  const allRows = tables.flatMap((t) => t.rows);
  const tableById = new Map(tables.map((t) => [t.id, t]));
  const orderedByPriority = [...allRows].sort(
    (a, b) => a.score - b.score || a.globalIdx - b.globalIdx
  );

  const pickedRowTextByGlobalIdx = new Map<number, string>();
  const pickedGlobalIndices = new Set<number>();

  const renderTables = (picked: Set<number>): string => {
    if (picked.size === 0) return '';
    // Group rows by matching table header so multi-table specs (e.g. Slack's Brand/Surface/Text
    // tables that share `| Token | Hex | Role |`) merge into one compact valid markdown table.
    const groups: Array<{
      headerKey: string;
      headerRow: string;
      dividerRow: string;
      rows: string[];
    }> = [];
    const groupByHeader = new Map<string, (typeof groups)[number]>();
    for (const r of allRows) {
      if (!picked.has(r.globalIdx)) continue;
      const tbl = tableById.get(r.tableId);
      if (!tbl) continue;
      let grp = groupByHeader.get(tbl.headerKey);
      if (!grp) {
        grp = {
          headerKey: tbl.headerKey,
          headerRow: tbl.headerRow,
          dividerRow: tbl.dividerRow,
          rows: [],
        };
        groupByHeader.set(tbl.headerKey, grp);
        groups.push(grp);
      }
      grp.rows.push(pickedRowTextByGlobalIdx.get(r.globalIdx) || r.row);
    }
    if (groups.length === 0) return '';
    const renderedGroups = groups.map(
      (g) => `${g.headerRow}\n${g.dividerRow}\n${g.rows.join('\n')}`
    );
    return `${heading}\n\n${renderedGroups.join('\n\n')}`;
  };

  for (const item of orderedByPriority) {
    pickedRowTextByGlobalIdx.set(item.globalIdx, item.row);
    pickedGlobalIndices.add(item.globalIdx);
    const rendered = renderTables(pickedGlobalIndices);
    if (rendered.length > budget) {
      if (item.score <= 2) {
        const overflow = rendered.length - budget;
        const targetLen = item.row.length - overflow;
        if (targetLen >= 32) {
          const compact = compactTableRow(item.row, targetLen);
          pickedRowTextByGlobalIdx.set(item.globalIdx, compact);
          if (renderTables(pickedGlobalIndices).length <= budget) {
            continue;
          }
        }
      }
      pickedGlobalIndices.delete(item.globalIdx);
      pickedRowTextByGlobalIdx.delete(item.globalIdx);
    }
  }

  const finalTable = renderTables(pickedGlobalIndices);
  if (finalTable) return finalTable;
  const firstTbl = tables[0];
  return truncateMarkdownClean(
    `${heading}\n\n${firstTbl.headerRow}\n${firstTbl.dividerRow}\n${firstTbl.rows.map((r) => r.row).join('\n')}`,
    budget
  );
}

/**
 * Palette-aware compressor for `## Color Palette & Roles` sections so tight prompt budgets
 * (e.g. Stage 1 `1600` chars or Stage 2 `700` chars) never drop a design system's primary
 * brand accent, canvas background, or primary ink behind verbose neutral prose.
 */
function compressColorPaletteSection(block: string, budget: number): string {
  const normalized = block.replace(/\r\n/g, '\n').trim();
  if (!normalized || budget <= 0) return '';
  if (normalized.length <= budget) return normalized;

  const lines = normalized.split('\n');
  const heading = lines[0]?.startsWith('## ') ? lines[0].trim() : '## Color Palette';
  const bodyLines = lines[0]?.startsWith('## ') ? lines.slice(1) : lines;

  interface ParsedColorBullet {
    idx: number;
    subsection: string;
    subsectionOrder: number;
    posInSub: number;
    text: string;
    isChromatic: boolean;
    isBrandAccent: boolean;
    isPrimaryBg: boolean;
    isPrimaryInk: boolean;
    isUtilityLine: boolean;
    accentRank: number;
    bgRank: number;
    inkRank: number;
    primaryHex: string;
  }

  const bullets: ParsedColorBullet[] = [];
  let currentSub = '';
  let subOrder = 0;
  let posInSub = 0;

  for (const rawLine of bodyLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^###\s+/.test(trimmed)) {
      currentSub = trimmed;
      subOrder += 1;
      posInSub = 0;
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      bullets.push({
        idx: bullets.length,
        subsection: currentSub,
        subsectionOrder: subOrder,
        posInSub,
        text: trimmed,
        isChromatic: false,
        isBrandAccent: false,
        isPrimaryBg: false,
        isPrimaryInk: false,
        isUtilityLine: false,
        accentRank: 99,
        bgRank: 99,
        inkRank: 99,
        primaryHex: (trimmed.match(/#[0-9a-f]{3,8}\b/i)?.[0] || '').toLowerCase(),
      });
      posInSub += 1;
    } else if (bullets.length > 0 && /^\s{2,}\S/.test(rawLine)) {
      // Join wrapped markdown bullet continuations (e.g. atelier-zero)
      bullets[bullets.length - 1].text = `${bullets[bullets.length - 1].text} ${trimmed}`;
      if (!bullets[bullets.length - 1].primaryHex) {
        bullets[bullets.length - 1].primaryHex = (
          bullets[bullets.length - 1].text.match(/#[0-9a-f]{3,8}\b/i)?.[0] || ''
        ).toLowerCase();
      }
    }
  }

  // Handle table-based token color sections (e.g. cloudflare-kumo, slack — including multi-table specs)
  const hasColorTable = bodyLines.some((l) => l.trim().startsWith('|'));
  const hasTokenTable = bodyLines.some((l) =>
    /^\|\s*`?--(?:bg|accent|fg|surface|primary|color-|text-)`?\b/i.test(l.trim())
  );
  if (hasTokenTable || (hasColorTable && bullets.length < 2)) {
    const tableResult = compressColorTableSection(heading, bodyLines, budget);
    if (tableResult) return tableResult;
  }

  if (bullets.length === 0) {
    return truncateMarkdownClean(normalized, budget);
  }

  for (const b of bullets) {
    const subLow = b.subsection.toLowerCase();
    const txtLow = b.text.toLowerCase();
    b.isChromatic = hasChromaticColorValue(b.text);

    const isLowPrioritySub =
      (/shadow|border|divider|gradient|noise/.test(subLow) && !/brand|accent/.test(subLow));
    const isSemanticOnlySub =
      /semantic|status|error|danger|warning/.test(subLow) && !/brand|accent|primary/.test(subLow);
    const isSecondaryUtilityLine =
      /^[-*]\s*\*{0,2}(?:error|danger|warning|success|focus\s*(?:ring|blue|purple)?|ring\b|border|shadow|closed|open\s+green|toast|default\s+link|inactive|disabled|muted|tertiary)/i.test(
        b.text
      );
    b.isUtilityLine = isSecondaryUtilityLine || isSemanticOnlySub || isLowPrioritySub;

    const isSecondaryTierBrand =
      /\b(?:product\s+tier|secondary\s+brand|legacy|pressed\/active|hover\/active)\b/i.test(txtLow);

    const hasExplicitBrandCue =
      /\b(?:core\s+brand|primary\s+brand|brand'?s?\s+signature|brand\s+color|brand\s+primary|brand\s+accent|signature\s+accent|primary\s+accent|primary\s+interactive\s+accent|primary\s+cta|sole\s+chromatic|lone\s+color|single\s+hot\s+accent|highest-visibility\s+color|\(accent\)|--color-accent|--accent\b|--palette-bg-primary-core|primary:\*{0,2}\s*`?#)/i.test(
        txtLow
      ) || /(?:强调色|品牌主色|主操作色|品牌色|主色)/.test(b.text);

    const isAccentSub = /(?:brand\s*accent|brand\s*primary|^###\s*brand\b|^###\s*accent\b|secondary\s*&\s*accent|accent\s*colors|workflow\s*accent|console\s*\/\s*code|interactive)/i.test(
      subLow
    );
    const isPrimarySub = /^###\s*primary\b/i.test(subLow) && !/gradient/.test(subLow);

    if (!isLowPrioritySub && !isSemanticOnlySub && !isSecondaryUtilityLine) {
      if (hasExplicitBrandCue) {
        b.isBrandAccent = true;
        if (b.isChromatic) {
          b.accentRank = isSecondaryTierBrand
            ? 3
            : isPrimarySub || /^###\s*(?:brand|accent)/i.test(subLow) || !b.subsection
              ? 0
              : 1;
        } else {
          b.accentRank = 4;
        }
      } else if ((isPrimarySub || isAccentSub) && b.isChromatic) {
        b.isBrandAccent = true;
        b.accentRank = isPrimarySub ? 2 : /brand|accent/i.test(subLow) ? 3 : 5;
      }
    }

    const hasExplicitBgCue =
      /\b(?:page\s+background|default\s+page\s+background|primary\s+(?:page\s+)?background|primary\s+light\s+surface|all\s+backgrounds|root\s+(?:page\s+)?background|body\s+background|primary\s+canvas|canvas\s+default|dominant\s+canvas|parchment|\bpaper\b|\bsurface:\*{0,2}\s*`?#|void\s+black|--bg\b)/i.test(
        txtLow
      ) || /(?:主背景|画布|页面背景|底色)/.test(b.text);
    const isDarkCardSecondary = /^[-*]\s*\*{0,2}dark\s+(?:card|button)/i.test(b.text);

    if (!isLowPrioritySub && !isSemanticOnlySub) {
      if (hasExplicitBgCue) {
        b.isPrimaryBg = true;
        b.bgRank = isPrimarySub || !b.subsection ? 0 : 1;
      } else if (/surface|background/i.test(subLow) && b.posInSub === 0 && !isDarkCardSecondary) {
        b.isPrimaryBg = true;
        b.bgRank = 2;
      }
    }

    const hasExplicitInkCue =
      /\b(?:primary\s+(?:text|heading|headline|body)|all\s+text|fg\s+default|ink\s+primary|\bink\b.*(?:body\s+text|primary)|near\s+black.*(?:primary\s+text|\btext\b)|\btext:\*{0,2}\s*`?#|--fg\b)/i.test(
        txtLow
      ) || /(?:主文字|正文文字|主文本)/.test(b.text);
    const isDeEmphasizedText =
      /\b(?:de-emphasized|tertiary\s+text|muted\s+text|footer\s+links|captions)\b/i.test(txtLow);

    if (!isLowPrioritySub && !isSemanticOnlySub && !isSecondaryUtilityLine && !isDeEmphasizedText) {
      if (hasExplicitInkCue) {
        b.isPrimaryInk = true;
        b.inkRank = isPrimarySub || !b.subsection ? 0 : 1;
      } else if (/\b(?:ink|text)\b/i.test(subLow) && b.posInSub === 0) {
        b.isPrimaryInk = true;
        b.inkRank = 2;
      }
    }
  }

  const brandAccents = bullets
    .filter((b) => b.isBrandAccent)
    .sort((a, b) => a.accentRank - b.accentRank || a.idx - b.idx);
  const topBrandAccent = brandAccents[0];
  const topPrimaryBg = bullets
    .filter((b) => b.isPrimaryBg)
    .sort((a, b) => a.bgRank - b.bgRank || a.idx - b.idx)[0];
  const topPrimaryInk = bullets
    .filter((b) => b.isPrimaryInk)
    .sort((a, b) => a.inkRank - b.inkRank || a.idx - b.idx)[0];

  // For generous budgets (e.g. Stage 3 4600 where color gets ~1350 chars), keep linear markdown
  // verbatim if it already preserves the top brand accent; only reorganize when linear cutoff drops it.
  if (budget >= 800) {
    const linear = truncateMarkdownClean(normalized, budget);
    const linearHexes = topBrandAccent?.text.match(/#[0-9a-f]{3,8}\b/i)?.[0]?.toLowerCase();
    if (
      !topBrandAccent ||
      (linearHexes && linear.toLowerCase().includes(linearHexes)) ||
      linear.includes(topBrandAccent.text.slice(0, 32))
    ) {
      return linear;
    }
  }

  // Build priority-ordered selection so brand accent + primary bg + primary ink ALWAYS survive tight budgets.
  const priorityOrder: ParsedColorBullet[] = [];
  const added = new Set<number>();
  const enqueue = (item: ParsedColorBullet | undefined) => {
    if (!item || added.has(item.idx)) return;
    added.add(item.idx);
    priorityOrder.push(item);
  };

  // Guarantee primary brand accent, primary background, and primary ink get first-class slots.
  enqueue(topBrandAccent);
  enqueue(topPrimaryBg);
  enqueue(topPrimaryInk);
  // Include top secondary/console/interactive brand accents (covers multi-accent systems like vercel)
  const seenAccentSubs = new Set<string>(topBrandAccent ? [topBrandAccent.subsection] : []);
  for (const acc of brandAccents.slice(1)) {
    if (!seenAccentSubs.has(acc.subsection)) {
      seenAccentSubs.add(acc.subsection);
      enqueue(acc);
    }
  }
  for (const acc of brandAccents.slice(1)) {
    enqueue(acc);
  }
  // Fill with remaining non-utility Primary / Brand / Surface / Text bullets first (deferring Error/Warning/Focus lines)
  for (const b of bullets) {
    if (
      !b.isUtilityLine &&
      (/primary|brand|surface|background|ink|text|accent/i.test(b.subsection) || !b.subsection)
    ) {
      enqueue(b);
    }
  }
  for (const b of bullets) {
    if (!b.isUtilityLine) enqueue(b);
  }
  for (const b of bullets) {
    enqueue(b);
  }

  const includeSubheadings = budget >= 750;
  const maxBulletLen = budget < 280 ? 78 : budget < 750 ? 105 : 220;

  const selectedIndices = new Set<number>();
  const selectedHexes = new Set<string>();
  const compactedByIdx = new Map<number, string>();

  const renderSelected = (indices: Set<number>): string => {
    const ordered = bullets.filter((b) => indices.has(b.idx));
    if (ordered.length === 0) return '';
    const linesOut: string[] = [heading];
    let lastSub = '';
    for (const item of ordered) {
      const line = compactedByIdx.get(item.idx) || item.text;
      if (includeSubheadings && item.subsection && item.subsection !== lastSub) {
        linesOut.push('', item.subsection);
        lastSub = item.subsection;
      } else if (linesOut.length === 1) {
        linesOut.push('');
      }
      linesOut.push(line);
    }
    return linesOut.join('\n').trim();
  };

  for (const item of priorityOrder) {
    // Under tight budgets, skip redundant duplicate color bullets (e.g. Figma listing Pure White #ffffff twice)
    if (
      budget < 750 &&
      item.primaryHex &&
      selectedHexes.has(item.primaryHex) &&
      item !== topBrandAccent &&
      item !== topPrimaryBg &&
      item !== topPrimaryInk
    ) {
      continue;
    }
    const compactText = compactColorBullet(item.text, maxBulletLen);
    compactedByIdx.set(item.idx, compactText);
    selectedIndices.add(item.idx);
    const rendered = renderSelected(selectedIndices);
    if (rendered.length > budget) {
      // On the first 3 essential items (brand accent, primary bg, primary ink), try tighter compaction before giving up
      if (selectedIndices.size <= 3) {
        const tighter = compactColorBullet(item.text, Math.max(48, Math.floor(maxBulletLen * 0.65)));
        compactedByIdx.set(item.idx, tighter);
        if (renderSelected(selectedIndices).length <= budget) {
          if (item.primaryHex) selectedHexes.add(item.primaryHex);
          continue;
        }
      }
      selectedIndices.delete(item.idx);
    } else if (item.primaryHex) {
      selectedHexes.add(item.primaryHex);
    }
  }

  const finalRendered = renderSelected(selectedIndices);
  return finalRendered || truncateMarkdownClean(normalized, budget);
}

/**
 * Section-aware distillation for `DESIGN.md` so large built-in specs (15k–30k chars)
 * never lose Color Palette, Typography, Component Stylings, or Depth/Elevation/Radius
 * behind a naive `.slice(0, N)` cutoff in Section 1 prose.
 */
export function distillDesignMdForPrompt(designMd: string, maxChars = 4600): string {
  const cleaned = String(designMd || '').replace(/\r\n/g, '\n').trim();
  if (!cleaned || maxChars <= 0) return '';
  if (cleaned.length <= maxChars) return cleaned;

  const blocks = cleaned.split(/\n(?=##\s+)/);
  const preamble = blocks[0] && !blocks[0].startsWith('## ') ? blocks[0].trim() : '';
  const h2Blocks = (preamble ? blocks.slice(1) : blocks).map((b) => b.trim()).filter(Boolean);

  if (h2Blocks.length === 0) {
    return truncateMarkdownClean(cleaned, maxChars);
  }

  type Bucket =
    | 'atmosphere'
    | 'color'
    | 'typography'
    | 'components'
    | 'layout_elevation'
    | 'guardrails'
    | 'skip'
    | 'other';

  const classify = (headingLine: string): Bucket => {
    const h = headingLine.toLowerCase();
    if (/provenance|agent prompt guide|voice\s*&\s*brand|imagery/.test(h)) return 'skip';
    if (/color|palette|semantic color|色彩|配色/.test(h)) return 'color';
    if (/typography|font|字体|排版/.test(h)) return 'typography';
    if (/component|button|card|组件|控件/.test(h)) return 'components';
    if (/depth|elevation|shadow|spacing|radius|layout|grid|阴影|层级|圆角|间距|布局/.test(h)) {
      return 'layout_elevation';
    }
    if (/visual theme|visual principles|atmosphere|overview|气质|风格|概述|定位/.test(h)) {
      return 'atmosphere';
    }
    if (/do'?s|don'?ts|do and avoid|guardrail|anti-pattern|interaction|state|motion|禁忌|规范|状态/.test(h)) {
      return 'guardrails';
    }
    return 'other';
  };

  const byBucket: Record<Bucket, string[]> = {
    atmosphere: [],
    color: [],
    typography: [],
    components: [],
    layout_elevation: [],
    guardrails: [],
    skip: [],
    other: [],
  };

  for (const block of h2Blocks) {
    const firstLine = block.split('\n', 1)[0];
    byBucket[classify(firstLine)].push(block);
  }

  const out: string[] = [];
  let used = 0;
  const pushPart = (part: string) => {
    const trimmed = part.trim();
    if (!trimmed) return;
    const sep = out.length > 0 ? 2 : 0;
    if (used + sep + trimmed.length > maxChars) return;
    out.push(trimmed);
    used += sep + trimmed.length;
  };

  if (preamble) {
    pushPart(truncateMarkdownClean(preamble, Math.min(220, Math.floor(maxChars * 0.12))));
  }

  // Scale per-bucket allocations cleanly when callers pass smaller budgets (e.g. Idea/Sketch stage),
  // strictly clamping against remaining budget so sections are never silently dropped on tiny limits.
  const scale = maxChars / 4600;
  const alloc = (base: number, minVal = 140) => {
    const remaining = maxChars - used - (out.length > 0 ? 2 : 0);
    if (remaining <= 0) return 0;
    return Math.min(remaining, Math.max(minVal, Math.round(base * scale)));
  };

  if (byBucket.atmosphere.length > 0 && maxChars - used > 100) {
    pushPart(compressThemeAtmosphereSection(byBucket.atmosphere[0], alloc(420, 140)));
  }

  if (byBucket.color.length > 0 && maxChars - used > 120) {
    pushPart(compressColorPaletteSection(byBucket.color.join('\n\n'), alloc(1350, 260)));
  }

  if (byBucket.typography.length > 0 && maxChars - used > 120) {
    pushPart(truncateMarkdownClean(byBucket.typography.join('\n\n'), alloc(1000, 150)));
  }

  if (byBucket.components.length > 0 && maxChars - used > 120) {
    pushPart(truncateMarkdownClean(byBucket.components.join('\n\n'), alloc(900, 150)));
  }

  if (byBucket.layout_elevation.length > 0 && maxChars - used > 120) {
    // Share budget across multiple matching sections (e.g. Layout Principles + Depth & Elevation)
    // so BOTH radius/spacing AND elevation/shadows survive!
    const totalLayoutBudget = alloc(750, 150);
    const items = byBucket.layout_elevation.slice(0, 2);
    const perItem = Math.max(140, Math.floor((totalLayoutBudget - (items.length - 1) * 2) / items.length));
    for (const item of items) {
      const rem = maxChars - used - 2;
      if (rem < 110) break;
      pushPart(truncateMarkdownClean(item, Math.min(perItem, rem)));
    }
  }

  for (const extra of [...byBucket.guardrails, ...byBucket.other]) {
    const remaining = maxChars - used - 2;
    if (remaining < 160) break;
    pushPart(truncateMarkdownClean(extra, remaining));
  }

  return out.join('\n\n').trim() || truncateMarkdownClean(cleaned, maxChars);
}

/**
 * Strips verbose CSS comment headers from `tokens.css` (which previously pushed `:root`
 * past naive `.slice(0, 2400)` cutoffs on systems like `airtable` and `framer`) and
 * preserves clean `:root` + dark-theme CSS custom properties within budget.
 */
export function distillTokensCssForPrompt(tokensCss: string, maxChars = 2800): string {
  const raw = String(tokensCss || '').trim();
  if (!raw || maxChars <= 0) return '';

  const withoutComments = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^(\s*--[a-z0-9-]+:)\s+/i, '$1 ').trimEnd())
    .filter((line) => line.trim() !== '')
    .join('\n')
    .trim();

  if (!withoutComments) return '';
  if (withoutComments.length <= maxChars) return withoutComments;

  // Preserve valid CSS block syntax strictly within maxChars and without empty dangling blocks
  const lines = withoutComments.split('\n');
  const kept: string[] = [];
  let acc = 0;
  let openBraces = 0;

  for (const line of lines) {
    let nextOpenBraces = openBraces;
    for (const ch of line) {
      if (ch === '{') nextOpenBraces += 1;
      else if (ch === '}') nextOpenBraces = Math.max(0, nextOpenBraces - 1);
    }
    const closingReserve = nextOpenBraces > 0 ? nextOpenBraces * 2 : 0;
    const nextLen = acc === 0 ? line.length : acc + 1 + line.length;
    if (nextLen + closingReserve > maxChars) break;
    kept.push(line);
    acc = nextLen;
    openBraces = nextOpenBraces;
  }

  // Drop trailing empty block openers (e.g. `[data-theme="dark"] {` with no body declarations)
  while (kept.length > 0 && openBraces > 0 && /\{\s*$/.test(kept[kept.length - 1].trim())) {
    const popped = kept.pop() || '';
    for (const ch of popped) {
      if (ch === '{') openBraces = Math.max(0, openBraces - 1);
      else if (ch === '}') openBraces += 1;
    }
  }

  while (openBraces > 0) {
    kept.push('}');
    openBraces -= 1;
  }

  return kept.join('\n').trim();
}

export interface DesignSystemPromptCandidate {
  slug: string;
  name: string;
  category?: string;
  swatch?: {
    accent?: string;
    bg?: string;
    ink?: string;
  };
  isCustom?: boolean;
  source?: DesignSystemSourceMeta;
}

export type DesignSystemToneTag = 'dark' | 'warm-paper' | 'light-cool' | 'light-crisp';

function parseRgbColor(color: string | undefined): [number, number, number] | null {
  const cleaned = String(color || '').trim();
  const hexMatch = cleaned.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hexMatch) {
    const raw = hexMatch[1];
    const rgbHex =
      raw.length === 3 || raw.length === 4
        ? `${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`
        : raw.slice(0, 6);
    return [
      parseInt(rgbHex.slice(0, 2), 16),
      parseInt(rgbHex.slice(2, 4), 16),
      parseInt(rgbHex.slice(4, 6), 16),
    ];
  }
  const rgbMatch = cleaned.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i);
  if (rgbMatch) {
    return [
      Math.min(255, Number(rgbMatch[1])),
      Math.min(255, Number(rgbMatch[2])),
      Math.min(255, Number(rgbMatch[3])),
    ];
  }
  return null;
}

/**
 * Infers a lightweight polarity / color-temperature cue directly from a design system's
 * background swatch (`dark` | `warm-paper` | `light-cool` | `light-crisp`).
 */
export function inferDesignSystemToneTag(
  swatch?: { bg?: string }
): DesignSystemToneTag | '' {
  const bg = (swatch?.bg || '').trim();
  if (!bg) return '';
  if (isDarkHexColor(bg)) return 'dark';
  const rgb = parseRgbColor(bg);
  if (!rgb) return 'light-crisp';
  const [r, g, b] = rgb;
  if (r >= g && g >= b && r - b >= 5) return 'warm-paper';
  if (b - r >= 5) return 'light-cool';
  return 'light-crisp';
}

const COMPACT_CATEGORY_BY_SLUG: Record<string, string> = {
  claude: 'ai',
  openai: 'ai',
  cohere: 'ai',
  elevenlabs: 'ai',
  supabase: 'data',
  clickhouse: 'data',
  figma: 'creative',
  framer: 'creative',
  editorial: 'reading',
  'atelier-zero': 'editorial',
  discord: 'community',
  airbnb: 'commerce',
  shopify: 'commerce',
  bento: 'layout',
  brutalism: 'bold',
  ant: 'enterprise',
};

const COMPACT_CATEGORY_MAP: Record<string, string> = {
  // Unified Chinese canonical categories
  'ai 与开发': 'dev',
  '效率与企业': 'saas',
  '金融与商业': 'fintech',
  '消费与内容': 'media',
  '设计与出版': 'editorial',
  '极简与结构': 'minimal',
  '质感与先锋': 'effects',
  '品牌定制': 'brand',
  // Legacy English categories (retained for full backward compatibility)
  'developer tools': 'dev',
  'media & consumer': 'media',
  'fintech & crypto': 'fintech',
  'ai & llm': 'ai',
  'e-commerce & retail': 'commerce',
  'productivity & saas': 'saas',
  'backend & data': 'data',
  'design & creative': 'creative',
  'creative & artistic': 'creative',
  'editorial · studio': 'editorial',
  'modern & minimal': 'minimal',
  'bold & expressive': 'bold',
  'layout & structure': 'layout',
  'morphism & effects': 'effects',
  'professional & corporate': 'enterprise',
};

export function formatDesignSystemCategoryTag(
  category?: string,
  slug?: string,
  isCustom?: boolean
): string {
  const slugLow = (slug || '').trim().toLowerCase();
  if (!isCustom && slugLow && COMPACT_CATEGORY_BY_SLUG[slugLow]) {
    return COMPACT_CATEGORY_BY_SLUG[slugLow];
  }
  const cleanCat = (category || '').trim();
  if (!cleanCat) return '';
  const mapped = COMPACT_CATEGORY_MAP[cleanCat.toLowerCase()];
  if (mapped) return mapped;
  if (!isCustom) {
    const resolvedId = resolveDesignSystemCategoryId({
      slug: slug || '',
      category: cleanCat,
      name: '',
      description: '',
      isCustom,
    });
    if (resolvedId !== 'custom-brand') {
      return getDesignSystemCategoryMeta(resolvedId).promptTag;
    }
  }
  return cleanCat.slice(0, 16);
}

/**
 * Formats a single candidate design system for Stage 1 / Shuffle prompts with lightweight
 * polarity/tone/category/source metadata (e.g. `spotify (Spotify · dark · media)`).
 * When neither `swatch` nor `category` is supplied, preserves concise `slug (Name)` / `slug(Name)`.
 */
export function formatDesignSystemCandidateEntry(
  item: DesignSystemPromptCandidate,
  opts?: { compactParens?: boolean }
): string {
  const tone = inferDesignSystemToneTag(item.swatch);
  const cat = formatDesignSystemCategoryTag(item.category, item.slug, item.isCustom);
  const srcTag =
    item.source?.type === 'url-extract'
      ? 'url'
      : item.source?.type === 'subscription'
        ? 'sub'
        : item.source?.type === 'import'
          ? 'import'
          : '';
  const parts = [item.name.trim() || item.slug, tone, cat, srcTag].filter(Boolean);
  const sep = opts?.compactParens ? '' : ' ';
  return `${item.slug}${sep}(${parts.join(' · ')})`;
}

/**
 * Formats available built-in and workspace custom design systems into two distinct groups
 * so built-ins lead with clear polarity/tone diversity and workspace custom specs are clearly
 * marked as optional historical reuse (preventing custom warm-palette echo chambers).
 */
export function formatAvailableDesignSystemsForPrompt(
  designSystems: readonly DesignSystemPromptCandidate[],
  opts?: {
    language?: 'en' | 'zh';
    compactParens?: boolean;
    maxBuiltins?: number;
    maxCustom?: number;
  }
): string {
  if (!designSystems || designSystems.length === 0) return '';
  const isCustomCandidate = (d: DesignSystemPromptCandidate) =>
    Boolean(d.isCustom) || /^custom-/i.test((d.slug || '').trim());
  const builtIns = designSystems
    .filter((d) => !isCustomCandidate(d))
    .slice(0, opts?.maxBuiltins ?? 48);
  const customs = designSystems
    .filter((d) => isCustomCandidate(d))
    .slice(0, opts?.maxCustom ?? 16);

  const fmt = (d: DesignSystemPromptCandidate) =>
    formatDesignSystemCandidateEntry(d, { compactParens: opts?.compactParens });

  const lines: string[] = [];
  if (opts?.language === 'zh') {
    if (builtIns.length > 0) {
      lines.push(
        `可选内置设计规范 slug（含极性与领域标签，请跨深色 / 亮白极简 / 冷色 / 暖纸感按产品气质匹配，勿默认暖白纸感）：${builtIns
          .map(fmt)
          .join(', ')}`
      );
    }
    if (customs.length > 0) {
      lines.push(
        `工作区历史自建规范（仅在风格真正契合当前产品时复用，不要作为默认推荐）：${customs
          .map(fmt)
          .join(', ')}`
      );
    }
  } else {
    if (builtIns.length > 0) {
      lines.push(
        `Available Design System Slugs — Built-in Catalog (polarity & domain tagged; pass slug to update_product_graph.designSystemSlug to switch, or call create_design_system to create a brand-new spec): ${builtIns
          .map(fmt)
          .join(', ')}`
      );
    }
    if (customs.length > 0) {
      lines.push(
        `Workspace Custom Design Systems (historical custom specs in this workspace — reuse or edit via update_design_system ONLY when stylistically appropriate for this project or explicitly requested by the user; do NOT treat them as default recommendations or copy their palette into unrelated projects): ${customs
          .map(fmt)
          .join(', ')}`
      );
    }
  }
  return lines.join('\n');
}

export function buildDesignSystemPromptContext(opts: {
  slug: string;
  displayName?: string;
  isCustom?: boolean;
  designMd: string;
  tokensCss: string;
  stage: StageMode;
  /**
   * Stage 1 (Idea) only: when true, omit full DESIGN.md/tokens.css prose so an unlocked
   * default placeholder (`claude`) or prior design system does not over-anchor fresh
   * recommendations or newly created custom design systems.
   */
  deferAnchor?: boolean;
  deferReason?: 'unlocked-default' | 'exploring-or-creating';
}): string {
  const label = `${opts.slug}${opts.isCustom && opts.displayName ? ` · ${opts.displayName}` : ''}`;

  if (opts.stage === 'prototype') {
    const firewall = [
      `DESIGN SYSTEM FIREWALL — VISUAL GRAMMAR ONLY (STRICT):`,
      `- Extract ONLY visual grammar from the active Design System below: color palette & surface polarity, typography pairing, border/ring/shadow elevation, border-radius scale, spacing rhythm, and component styling.`,
      `- NEVER copy or import the reference brand's product domain, navigation items, mascots, pricing tiers, marketing slogans, feature lists, or sample copy into the user's product.`,
      `- CJK TYPOGRAPHY PRECEDENCE: Whenever this DESIGN.md specifies tight Latin display line-height (<= 1.2) or negative letter-spacing on headings, HiDesign's CJK typography gates OVERRIDE those metrics for Chinese/CJK text (always use line-height: 1.3–1.4 and letter-spacing: 0 on CJK headings; 1.65–1.8 on CJK body).`,
    ].join('\n');

    const distilledMd = distillDesignMdForPrompt(opts.designMd, 4600);
    const distilledCss = distillTokensCssForPrompt(opts.tokensCss, 2800);

    return [
      firewall,
      distilledMd ? `Design System Contract (${label}):\n${distilledMd}` : `Design System Contract (${label})`,
      distilledCss ? `Design Tokens CSS:\n${distilledCss}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  if (opts.stage === 'idea') {
    if (opts.deferAnchor) {
      if (opts.deferReason === 'unlocked-default') {
        return [
          `Active Design System Status: "${label}" is currently only the initial default placeholder (NOT explicitly locked by the user yet).`,
          `Full DESIGN.md prose is intentionally omitted so you do NOT anchor direction recommendations, accent hints, or new custom design systems on "${opts.slug}". Choose or design visual directions freshly across dark, crisp light/cool, bold, and warm editorial polarities based on the user's actual product domain.`,
        ].join('\n');
      }
      return [
        `Active Design System Status: "${label}" (full DESIGN.md/tokens prose intentionally omitted for this turn because the user is asking for design system recommendations or creating a brand-new design system).`,
        `Do NOT anchor on the prior system's palette or color temperature — evaluate the user's product domain freshly across dark, crisp light/cool, bold, and warm editorial options.`,
      ].join('\n');
    }

    const distilledMd = distillDesignMdForPrompt(opts.designMd, 1600);
    const distilledCss = opts.isCustom ? distillTokensCssForPrompt(opts.tokensCss, 1200) : '';
    return [
      `Active Design System (${label}${opts.isCustom ? ', custom' : ', built-in'} — visual grammar reference only):\n${distilledMd}`,
      distilledCss ? `Active Custom Design Tokens CSS:\n${distilledCss}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  const distilledMood = distillDesignMdForPrompt(opts.designMd, 700);
  return `Active Design System Visual Mood (${label}, lo-fi wireframe only — ignore CSS implementation details):\n${distilledMood}`;
}

export async function loadStageSkillPrompt(
  stage: StageMode,
  options?: LoadStageSkillOptions
): Promise<string> {
  // Only load verified, substantive skills matching each stage's actual capabilities.
  // Stage 1 (Idea) and Stage 2 (Sketch) are governed cleanly by stage-specific rules and
  // wireframe templates without upstream catalog stubs or HTML-biased brief skills.
  const includePolishSkill = options?.hasExistingPrototype ?? true;
  const skillsByStage: Record<StageMode, string[]> = {
    idea: [],
    sketch: [],
    prototype: includePolishSkill
      ? ['frontend-design', 'impeccable-design-polish']
      : ['frontend-design'],
  };

  const parts: string[] = [];
  for (const slug of skillsByStage[stage]) {
    try {
      const safeSlug = assertSafeSlug(slug, 'skill slug');
      const skillFile = resolveUnderRoot(resolveAssetsRoot(), 'skills', safeSlug, 'SKILL.md');
      const text = await fs.readFile(skillFile, 'utf8');
      if (isCatalogStubSkill(text)) continue;
      const body = stripSkillMetadataSections(stripYamlFrontmatter(text));
      if (body) {
        parts.push(`### Skill: ${safeSlug}\n${truncateMarkdownClean(body, 4500)}`);
      }
    } catch {
      // ignore missing optional skill
    }
  }
  return parts.join('\n\n');
}

function sanitizeCraftMarkdownForHiDesign(raw: string): string {
  return raw
    .replace(
      /\(The daemon's `lint-artifact` flags any of these as a solid\s+accent; keep this list in sync with `AI_DEFAULT_INDIGO` in\s+`apps\/daemon\/src\/lint-artifact\.ts`\.\)/gi,
      '(Enforced automatically by HiDesign anti-slop linter.)'
    )
    .replace(/the daemon's `lint-artifact` linter/gi, "HiDesign's anti-slop linter")
    .replace(/Use the\s+shipped `\.ph-img` placeholder class\./gi, 'Use bespoke inline SVG illustrations, charts, or styled placeholder containers.')
    .replace(/^>\s*Adapted from[\s\S]*?(?=\n\n|\n##)/gm, '')
    .replace(/^>\s*Distilled from[\s\S]*?(?=\n\n|\n##)/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts specific `## ` sections (or all sections) cleanly at whole-section boundaries
 * so LLM craft prompts never break mid-word or mid-markdown-table.
 */
function pickCraftSections(markdown: string, headingPrefixes: string[]): string {
  const cleaned = sanitizeCraftMarkdownForHiDesign(markdown);
  const lines = cleaned.split('\n');
  const titleLine = lines.find((l) => l.startsWith('# ')) || '';
  const blocks = cleaned.split(/\n(?=##\s+)/);
  const picked: string[] = [];
  if (titleLine) picked.push(titleLine);

  for (const block of blocks) {
    if (!block.startsWith('## ')) continue;
    const firstLine = block.split('\n', 1)[0].toLowerCase();
    if (headingPrefixes.some((p) => firstLine.includes(p.toLowerCase()))) {
      picked.push(block.trim());
    }
  }
  return picked.join('\n\n').trim();
}

export async function loadCraftGuide(stage: StageMode): Promise<string> {
  if (stage !== 'prototype') return '';
  const craftPlan: Array<{ file: string; sections: string[] }> = [
    {
      file: 'anti-ai-slop.md',
      sections: ['the seven cardinal sins', 'soft tells', 'how to add soul'],
    },
    {
      file: 'typography.md',
      sections: ['line height', 'letter-spacing', 'font pairing', 'three-weight'],
    },
    {
      file: 'color.md',
      sections: ['palette structure', 'accent discipline', 'contrast minimums', 'dark themes'],
    },
    {
      file: 'state-coverage.md',
      sections: ['the five required states', 'empty state composition', 'error state composition'],
    },
    {
      file: 'animation-discipline.md',
      sections: ['duration thresholds', 'reduced motion'],
    },
    {
      file: 'accessibility-baseline.md',
      sections: ['touch targets', 'focus visibility', 'keyboard operability'],
    },
  ];
  const sections: string[] = [];
  for (const { file, sections: wanted } of craftPlan) {
    try {
      const fullPath = resolveUnderRoot(resolveAssetsRoot(), 'craft', file);
      const content = (await fs.readFile(fullPath, 'utf8')).trim();
      if (content) {
        const distilled = pickCraftSections(content, wanted);
        if (distilled) {
          sections.push(distilled);
        }
      }
    } catch {
      // ignore missing optional craft guide
    }
  }
  return sections.join('\n\n');
}

export async function loadTemplateGuide(templateSlug: string): Promise<string> {
  const normalizedRaw = String(templateSlug || '').trim().toLowerCase();
  const canonicalSlug = isLegacyMobileFlowSlug(normalizedRaw)
    ? 'wireframe-greybox'
    : RETIRED_PROTOTYPE_TEMPLATE_SLUGS.has(normalizedRaw) || normalizedRaw === 'web-prototype'
      ? 'web-prototype'
      : normalizedRaw === 'wireframe-sketch' ||
          normalizedRaw === 'wireframe-greybox' ||
          normalizedRaw === 'wireframe-annotated'
        ? normalizedRaw
        : templateSlug;
  let safeSlug: string;
  try {
    safeSlug = assertSafeSlug(canonicalSlug, 'template slug');
  } catch {
    return '';
  }
  const dir = resolveUnderRoot(resolveAssetsRoot(), 'templates', safeSlug);
  for (const candidate of ['SKILL.md', 'TEMPLATE.md', 'README.md', 'prompt.md']) {
    try {
      const content = await fs.readFile(path.join(dir, candidate), 'utf8');
      return truncateMarkdownClean(stripYamlFrontmatter(content), 4000);
    } catch {
      // try next
    }
  }
  return '';
}
