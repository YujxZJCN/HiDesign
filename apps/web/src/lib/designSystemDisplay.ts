import {
  classifyDesignSystemPolarity,
  DESIGN_SYSTEM_CATEGORIES,
  formatDesignSystemTag,
  getDesignSystemCategoryMeta,
  getDesignSystemSourceBadgeLabel,
  getDesignSystemSourceShortBadge,
  getDesignSystemSourceType,
  resolveDesignSystemCategoryId,
  translateUiText,
  type DesignSystemCatalogItem,
  type DesignSystemCategoryId,
  type DesignSystemPolarityGroup,
  type DesignSystemSourceType,
  type UiLocale,
} from '@hidesign/shared';

export const CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL = '自定义规范';
export const CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL_EN = 'Custom System';

const CATEGORY_META_EN: Record<DesignSystemCategoryId, { label: string; shortLabel: string }> = {
  'ai-dev': { label: 'AI & Dev', shortLabel: 'AI / Dev' },
  'saas-enterprise': { label: 'SaaS & Enterprise', shortLabel: 'SaaS / Ent' },
  'fintech-commerce': { label: 'Fintech & Commerce', shortLabel: 'Fintech' },
  'consumer-media': { label: 'Consumer & Media', shortLabel: 'Consumer' },
  'design-editorial': { label: 'Design & Editorial', shortLabel: 'Editorial' },
  'minimal-layout': { label: 'Minimal & Structure', shortLabel: 'Minimal' },
  'expressive-fx': { label: 'Expressive & FX', shortLabel: 'Expressive' },
  'custom-brand': { label: 'Custom Brand', shortLabel: 'Custom' },
};

export function getLocalizedCategoryLabels(
  id: DesignSystemCategoryId,
  locale: UiLocale = 'zh'
): { label: string; shortLabel: string } {
  if (locale === 'en') {
    return CATEGORY_META_EN[id] || CATEGORY_META_EN['custom-brand'];
  }
  const meta = getDesignSystemCategoryMeta(id);
  return { label: meta.label, shortLabel: meta.shortLabel };
}

export type DesignSystemSourceFilter =
  | 'all'
  | 'builtin'
  | 'custom'
  | 'url-extract'
  | 'import'
  | 'subscription';

export type DesignSystemPolarityFilter = 'all' | DesignSystemPolarityGroup;

/**
 * Returns true if a slug follows the workspace custom design system prefix (`custom-*`).
 * Raw `custom-*` slugs are internal persistence identifiers and should not be shown verbatim in UI.
 */
export function isCustomDesignSystemSlug(slug: string | null | undefined): boolean {
  return typeof slug === 'string' && /^custom-/i.test(slug.trim());
}

export function isCustomDesignSystemItem(
  item: Pick<DesignSystemCatalogItem, 'slug' | 'isCustom'> | null | undefined
): boolean {
  if (!item) return false;
  return Boolean(item.isCustom) || isCustomDesignSystemSlug(item.slug);
}

/**
 * Finds a design system entry by slug (exact match first, then case-insensitive trimmed fallback).
 */
export function findDesignSystemBySlug(
  slug: string | null | undefined,
  designSystems?: readonly DesignSystemCatalogItem[] | null
): DesignSystemCatalogItem | undefined {
  const cleaned = (slug || '').trim();
  if (!cleaned || !designSystems || designSystems.length === 0) return undefined;
  const exact = designSystems.find((d) => d.slug === cleaned);
  if (exact) return exact;
  const lower = cleaned.toLowerCase();
  return designSystems.find((d) => d.slug.toLowerCase() === lower);
}

/**
 * Compact display label for project cards, command palette hints, header pills, and badges:
 * - Custom design systems show their human-readable `name` (never raw `custom-*` slug).
 * - Built-in design systems keep their concise `slug` (e.g. `claude`, `vercel`, `editorial`).
 * - Unresolved/loading/deleted `custom-*` slugs fall back to `自定义规范`.
 */
export function formatDesignSystemCompactLabel(
  slug: string | null | undefined,
  designSystems?: readonly DesignSystemCatalogItem[] | null,
  locale: UiLocale = 'zh'
): string {
  const cleaned = (slug || '').trim();
  if (!cleaned) return '';
  const fallback =
    locale === 'en' ? CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL_EN : CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL;
  const item = findDesignSystemBySlug(cleaned, designSystems);
  if (item) {
    if (isCustomDesignSystemItem(item)) {
      return item.name.trim() || fallback;
    }
    return item.slug;
  }
  return isCustomDesignSystemSlug(cleaned) ? fallback : cleaned;
}

/**
 * Full human-readable display name (e.g. Hero dropdown, Idea bottom dock, CTA labels, tooltips):
 * - Found items return `item.name` (both custom and built-in).
 * - Unresolved `custom-*` slugs fall back to `自定义规范` / `Custom System`.
 */
export function formatDesignSystemFullName(
  slug: string | null | undefined,
  designSystems?: readonly DesignSystemCatalogItem[] | null,
  locale: UiLocale = 'zh'
): string {
  const cleaned = (slug || '').trim();
  if (!cleaned) return '';
  const fallback =
    locale === 'en' ? CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL_EN : CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL;
  const item = findDesignSystemBySlug(cleaned, designSystems);
  if (item) {
    return (
      item.name.trim() ||
      (isCustomDesignSystemItem(item) ? fallback : item.slug)
    );
  }
  return isCustomDesignSystemSlug(cleaned) ? fallback : cleaned;
}

/**
 * Option text for `<select>` / `<StudioSelect>` dropdowns (e.g. Step 02 inline edit `推荐规范`):
 * - Custom items: `暖白与墨绿 · 自建` (never exposes `custom-*` slug)
 * - Built-in items: `claude · Claude`
 */
export function formatDesignSystemSelectOptionLabel(
  item: Pick<DesignSystemCatalogItem, 'slug' | 'name' | 'isCustom' | 'source'>,
  locale: UiLocale = 'zh'
): string {
  const fallback =
    locale === 'en' ? CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL_EN : CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL;
  if (isCustomDesignSystemItem(item)) {
    const label = item.name.trim() || fallback;
    const srcType = getDesignSystemSourceType(item);
    if (srcType === 'url-extract' || srcType === 'import' || srcType === 'subscription') {
      return `${label} · ${getDesignSystemSourceShortBadge(item, locale)}`;
    }
    return `${label} · ${locale === 'en' ? 'Custom' : '自建'}`;
  }
  const name = item.name.trim();
  return name ? `${item.slug} · ${name}` : item.slug;
}

/**
 * Right-hand hint for `切换设计规范` rows in Command Palette (`Cmd+K`):
 * - Custom items: `<source> · <category>` (or `自建规范` when category is generic/empty)
 * - Built-in items: `item.slug`
 */
export function formatDesignSystemCommandHint(
  item: Pick<DesignSystemCatalogItem, 'slug' | 'category' | 'isCustom' | 'source'>,
  locale: UiLocale = 'zh'
): string {
  if (isCustomDesignSystemItem(item)) {
    const srcType = getDesignSystemSourceType(item);
    const isEn = locale === 'en';
    const prefix =
      srcType === 'url-extract' || srcType === 'import' || srcType === 'subscription'
        ? getDesignSystemSourceBadgeLabel(item, locale)
        : isEn
          ? 'Custom'
          : '自建';
    const cat = (item.category || '').trim();
    if (cat && !cat.includes('自建') && !cat.includes('自定义') && cat !== '品牌定制') {
      const displayCat = isEn ? translateUiText(cat, 'en') : cat;
      return `${prefix} · ${displayCat}`;
    }
    if (isEn) {
      return prefix === 'Custom' ? 'Custom System' : `${prefix} System`;
    }
    return prefix === '自建' ? '自建规范' : `${prefix}规范`;
  }
  return item.slug;
}

/**
 * Document/code-box label for `DESIGN.md` / `tokens.css` references:
 * - Custom items: `暖白与墨绿 · DESIGN.md` (or `/` separator when requested)
 * - Built-in items: `claude/DESIGN.md`
 * - Unresolved `custom-*` slugs: `自定义规范 · DESIGN.md`
 */
export function formatDesignSystemDocLabel(
  slug: string | null | undefined,
  designSystems?: readonly DesignSystemCatalogItem[] | null,
  fileName = 'DESIGN.md',
  customSeparator = ' · ',
  locale: UiLocale = 'zh'
): string {
  const cleaned = (slug || '').trim();
  const fallback =
    locale === 'en' ? CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL_EN : CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL;
  const item = findDesignSystemBySlug(cleaned, designSystems);
  if (item) {
    if (isCustomDesignSystemItem(item)) {
      const label = item.name.trim() || fallback;
      return `${label}${customSeparator}${fileName}`;
    }
    return `${item.slug}/${fileName}`;
  }
  if (isCustomDesignSystemSlug(cleaned)) {
    return `${fallback}${customSeparator}${fileName}`;
  }
  return cleaned ? `${cleaned}/${fileName}` : fileName;
}

/**
 * Matches a project's design system against a user search query:
 * - Custom items match their human-readable `name` (never spuriously matching hidden `custom-*` slugs).
 * - Built-in items match both `slug` and `name`.
 * - Unresolved `custom-*` slugs match the fallback label (`自定义规范`); unresolved built-in slugs match `slug`.
 */
export function matchesProjectDesignSystemSearch(
  slug: string | null | undefined,
  query: string,
  designSystems?: readonly DesignSystemCatalogItem[] | null
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const cleaned = (slug || '').trim();
  if (!cleaned) return false;
  const item = findDesignSystemBySlug(cleaned, designSystems);
  if (item) {
    if (isCustomDesignSystemItem(item)) {
      const displayName = item.name.trim() || CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL;
      return (
        displayName.toLowerCase().includes(q) ||
        (!item.name.trim() && CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL_EN.toLowerCase().includes(q))
      );
    }
    return (
      item.slug.toLowerCase().includes(q) ||
      item.name.toLowerCase().includes(q)
    );
  }
  if (isCustomDesignSystemSlug(cleaned)) {
    return (
      CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL.toLowerCase().includes(q) ||
      CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL_EN.toLowerCase().includes(q)
    );
  }
  return cleaned.toLowerCase().includes(q);
}

/**
 * Searchable text for Design System catalog rows in Command Palette (`Cmd+K`)
 * without exposing hidden internal `custom-*` slugs to substring matching.
 */
export function getDesignSystemCommandSearchText(
  item: Pick<
    DesignSystemCatalogItem,
    'slug' | 'name' | 'category' | 'description' | 'isCustom' | 'tags' | 'source'
  >
): string {
  const isCustom = isCustomDesignSystemItem(item);
  const catId = resolveDesignSystemCategoryId(item);
  const canonicalMeta = getDesignSystemCategoryMeta(catId);
  const enCat = CATEGORY_META_EN[catId];
  const sourceBadge = isCustom ? getDesignSystemSourceBadgeLabel(item, 'zh') : '';
  const sourceBadgeEn = isCustom ? getDesignSystemSourceBadgeLabel(item, 'en') : '';
  const parts = [
    item.category?.trim(),
    canonicalMeta.label !== item.category?.trim() ? canonicalMeta.label : '',
    catId !== 'custom-brand' ? enCat?.label : '',
    enCat?.shortLabel,
    item.description?.trim(),
    ...(item.tags || []).flatMap((tg) => [tg, formatDesignSystemTag(tg, 'en')]),
    item.source?.subscriptionName?.trim(),
    isCustom ? `自建 自定义 custom ${sourceBadge} ${sourceBadgeEn}` : `${item.slug} built-in builtin`,
  ].filter(Boolean);
  return parts.join(' ');
}

/**
 * Matches a catalog design system against a user filter query in Design Systems gallery:
 * - Matches display name, category, canonical category label (ZH & EN), tags, description,
 *   source badge (ZH & EN), built-in slug, and custom/polarity keywords in both languages.
 * - Never spuriously matches hidden internal `custom-*` slugs.
 */
export function matchesDesignSystemCatalogSearch(
  item: Pick<
    DesignSystemCatalogItem,
    'slug' | 'name' | 'category' | 'description' | 'isCustom' | 'tags' | 'source' | 'swatch'
  >,
  query: string
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const isCustom = isCustomDesignSystemItem(item);
  const displayName =
    item.name.trim() || (isCustom ? CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL : item.slug);
  if (displayName.toLowerCase().includes(q)) return true;
  if (!item.name.trim() && isCustom && CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL_EN.toLowerCase().includes(q)) {
    return true;
  }
  if (!isCustom && item.slug.toLowerCase().includes(q)) return true;
  if ((item.category || '').toLowerCase().includes(q)) return true;
  const catId = resolveDesignSystemCategoryId(item);
  const canonicalMeta = getDesignSystemCategoryMeta(catId);
  if (canonicalMeta.label.toLowerCase().includes(q)) return true;
  const enCat = CATEGORY_META_EN[catId];
  if (
    enCat &&
    ((catId !== 'custom-brand' && enCat.label.toLowerCase().includes(q)) ||
      enCat.shortLabel.toLowerCase().includes(q))
  ) {
    return true;
  }
  if (catId !== 'custom-brand' && canonicalMeta.aliases.some((a) => a.toLowerCase().includes(q))) {
    return true;
  }
  if ((item.description || '').toLowerCase().includes(q)) return true;
  if (
    item.tags?.some(
      (tg) =>
        tg.toLowerCase().includes(q) || formatDesignSystemTag(tg, 'en').toLowerCase().includes(q)
    )
  ) {
    return true;
  }
  if (item.source?.subscriptionName?.toLowerCase().includes(q)) return true;
  if (item.source?.url) {
    try {
      const host = new URL(item.source.url).hostname.toLowerCase();
      if (host.includes(q)) return true;
    } catch {
      // ignore malformed source url
    }
  }
  if (isCustom) {
    const srcBadgeZh = getDesignSystemSourceBadgeLabel(item, 'zh');
    const srcBadgeEn = getDesignSystemSourceBadgeLabel(item, 'en');
    if (
      '自建'.includes(q) ||
      '自定义'.includes(q) ||
      'custom'.includes(q) ||
      srcBadgeZh.toLowerCase().includes(q) ||
      srcBadgeEn.toLowerCase().includes(q)
    ) {
      return true;
    }
  } else if ('built-in'.includes(q) || 'builtin'.includes(q) || '内置'.includes(q)) {
    return true;
  }
  if (item.swatch?.bg) {
    const pol = classifyDesignSystemPolarity(item.swatch);
    if (pol === 'dark' && ('深色'.includes(q) || '暗黑'.includes(q) || 'dark'.includes(q))) return true;
    if (pol === 'warm' && ('暖纸感'.includes(q) || 'warm'.includes(q) || 'paper'.includes(q))) return true;
    if (pol === 'light' && ('浅色'.includes(q) || 'light'.includes(q))) return true;
  }
  return false;
}

export function extractSourceDisplayHost(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return url.slice(0, 32);
  }
}

export function matchesDesignSystemFilters(
  item: DesignSystemCatalogItem,
  filters: {
    category: string;
    source?: DesignSystemSourceFilter;
    polarity?: DesignSystemPolarityFilter;
    query?: string;
  }
): boolean {
  const { category, source = 'all', polarity = 'all', query = '' } = filters;

  if (category === '__custom__') {
    if (!isCustomDesignSystemItem(item)) return false;
  } else if (category !== 'all') {
    const catId = resolveDesignSystemCategoryId(item);
    if (catId !== category && item.category !== category) {
      return false;
    }
  }

  if (source !== 'all') {
    const srcType: DesignSystemSourceType = getDesignSystemSourceType(item);
    if (source === 'builtin' && srcType !== 'builtin') return false;
    if (source === 'custom' && (srcType === 'builtin' || srcType === 'import' || srcType === 'subscription' || srcType === 'url-extract')) {
      return false;
    }
    if (source === 'url-extract' && srcType !== 'url-extract') return false;
    if (source === 'import' && srcType !== 'import') return false;
    if (source === 'subscription' && srcType !== 'subscription') return false;
  }

  if (polarity !== 'all') {
    if (classifyDesignSystemPolarity(item.swatch) !== polarity) return false;
  }

  if (query.trim()) {
    return matchesDesignSystemCatalogSearch(item, query);
  }

  return true;
}

export interface DesignSystemCategoryFacet {
  id: DesignSystemCategoryId;
  label: string;
  shortLabel: string;
  count: number;
}

export function computeDesignSystemCategoryFacets(
  designSystems: readonly DesignSystemCatalogItem[],
  locale: UiLocale = 'zh'
): {
  categories: DesignSystemCategoryFacet[];
  sourceCounts: Record<DesignSystemSourceFilter, number>;
  polarityCounts: Record<DesignSystemPolarityFilter, number>;
} {
  const catCounts = new Map<DesignSystemCategoryId, number>();
  const sourceCounts: Record<DesignSystemSourceFilter, number> = {
    all: designSystems.length,
    builtin: 0,
    custom: 0,
    'url-extract': 0,
    import: 0,
    subscription: 0,
  };
  const polarityCounts: Record<DesignSystemPolarityFilter, number> = {
    all: designSystems.length,
    light: 0,
    warm: 0,
    dark: 0,
  };

  for (const ds of designSystems) {
    const catId = resolveDesignSystemCategoryId(ds);
    catCounts.set(catId, (catCounts.get(catId) || 0) + 1);

    const src = getDesignSystemSourceType(ds);
    if (src === 'builtin') sourceCounts.builtin += 1;
    else if (src === 'url-extract') sourceCounts['url-extract'] += 1;
    else if (src === 'import') sourceCounts.import += 1;
    else if (src === 'subscription') sourceCounts.subscription += 1;
    else sourceCounts.custom += 1;

    const pol = classifyDesignSystemPolarity(ds.swatch);
    polarityCounts[pol] += 1;
  }

  const categories: DesignSystemCategoryFacet[] = [];
  for (const meta of DESIGN_SYSTEM_CATEGORIES) {
    const count = catCounts.get(meta.id) || 0;
    if (count > 0) {
      const loc = getLocalizedCategoryLabels(meta.id, locale);
      categories.push({
        id: meta.id,
        label: loc.label,
        shortLabel: loc.shortLabel,
        count,
      });
    }
  }

  return { categories, sourceCounts, polarityCounts };
}

export interface DesignSystemSelectGroup {
  id: string;
  label: string;
  items: DesignSystemCatalogItem[];
}

export function groupDesignSystemsForSelect(
  designSystems: readonly DesignSystemCatalogItem[],
  locale: UiLocale = 'zh'
): DesignSystemSelectGroup[] {
  const customItems = designSystems.filter((d) => isCustomDesignSystemItem(d));
  const builtinItems = designSystems.filter((d) => !isCustomDesignSystemItem(d));
  const groups: DesignSystemSelectGroup[] = [];

  if (customItems.length > 0) {
    groups.push({
      id: '__workspace__',
      label:
        locale === 'en'
          ? `Workspace Custom / Extracted / Subscribed (${customItems.length})`
          : `工作区自定义 / 提取 / 订阅 (${customItems.length})`,
      items: customItems,
    });
  }

  const byCat = new Map<DesignSystemCategoryId, DesignSystemCatalogItem[]>();
  for (const ds of builtinItems) {
    const catId = resolveDesignSystemCategoryId(ds);
    const list = byCat.get(catId) || [];
    list.push(ds);
    byCat.set(catId, list);
  }
  for (const meta of DESIGN_SYSTEM_CATEGORIES) {
    const list = byCat.get(meta.id);
    if (list && list.length > 0) {
      const loc = getLocalizedCategoryLabels(meta.id, locale);
      groups.push({
        id: meta.id,
        label: `${loc.label} (${list.length})`,
        items: list,
      });
    }
  }
  return groups;
}

/**
 * Builds the default Step 04 visible design system grid slice (up to `limit`, default 20)
 * when collapsed, ensuring BOTH `activeItem` AND `recommendedSlug` (from the active Step 02
 * direction card) are promoted into the visible grid so recommended dark or lower-ranked
 * design systems are never hidden behind "展开全部".
 */
export function buildVisibleIdeaDesignSystems(opts: {
  designSystems: readonly DesignSystemCatalogItem[];
  showAll: boolean;
  activeItem?: DesignSystemCatalogItem | null;
  recommendedSlug?: string | null;
  limit?: number;
}): DesignSystemCatalogItem[] {
  const { designSystems, showAll, activeItem, recommendedSlug, limit = 20 } = opts;
  if (showAll || designSystems.length <= limit || limit <= 0) {
    return limit <= 0 ? [] : [...designSystems];
  }

  const baseList = designSystems.slice(0, limit);
  const baseSlugs = new Set(baseList.map((d) => d.slug));
  const recommendedItem = recommendedSlug
    ? findDesignSystemBySlug(recommendedSlug, designSystems)
    : undefined;

  const promoted: DesignSystemCatalogItem[] = [];
  const promotedSlugs = new Set<string>();

  if (activeItem && !baseSlugs.has(activeItem.slug)) {
    promoted.push(activeItem);
    promotedSlugs.add(activeItem.slug);
  }
  if (
    recommendedItem &&
    !baseSlugs.has(recommendedItem.slug) &&
    !promotedSlugs.has(recommendedItem.slug)
  ) {
    promoted.push(recommendedItem);
    promotedSlugs.add(recommendedItem.slug);
  }

  if (promoted.length === 0) {
    return baseList;
  }
  if (promoted.length >= limit) {
    return promoted.slice(0, limit);
  }

  const remainingSlots = limit - promoted.length;
  const pinnedInBaseSlugs = new Set<string>();
  if (activeItem && baseSlugs.has(activeItem.slug)) pinnedInBaseSlugs.add(activeItem.slug);
  if (recommendedItem && baseSlugs.has(recommendedItem.slug)) {
    pinnedInBaseSlugs.add(recommendedItem.slug);
  }

  const keptFromBase = baseList.slice(0, remainingSlots);
  const keptSlugs = new Set(keptFromBase.map((d) => d.slug));

  // If the other pinned item sat in the trimmed tail of baseList (e.g. index 19), swap it back in
  // so BOTH activeItem and recommendedItem stay visible simultaneously.
  for (const pinnedSlug of pinnedInBaseSlugs) {
    if (keptSlugs.has(pinnedSlug)) continue;
    const pinnedItem = baseList.find((d) => d.slug === pinnedSlug);
    if (!pinnedItem) continue;
    for (let i = keptFromBase.length - 1; i >= 0; i -= 1) {
      if (!pinnedInBaseSlugs.has(keptFromBase[i].slug)) {
        keptFromBase[i] = pinnedItem;
        keptSlugs.add(pinnedSlug);
        break;
      }
    }
  }

  return [...promoted, ...keptFromBase];
}
