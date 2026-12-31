import type { DesignSystemCatalogItem } from './index';
import { isDarkHexColor, normalizeToHex6 } from './designSystemTokens';
import type { UiLocale } from './i18n';

export type DesignSystemCategoryId =
  | 'ai-dev'
  | 'saas-enterprise'
  | 'fintech-commerce'
  | 'consumer-media'
  | 'design-editorial'
  | 'minimal-layout'
  | 'expressive-fx'
  | 'custom-brand';

export type DesignSystemSourceType =
  | 'builtin'
  | 'manual'
  | 'clone'
  | 'ai'
  | 'url-extract'
  | 'import'
  | 'subscription';

export type DesignSystemPolarityGroup = 'light' | 'warm' | 'dark';

export interface DesignSystemSourceMeta {
  type: DesignSystemSourceType;
  /** Source website URL (url-extract), feed/repo URL (subscription), or remote import URL */
  url?: string;
  /** Subscription ID when synced from a workspace subscription */
  subscriptionId?: string;
  /** Human-readable subscription source name */
  subscriptionName?: string;
  /** Upstream slug/key inside a subscribed catalog for idempotent re-sync */
  upstreamSlug?: string;
  /** Detected or specified import format (e.g. hidesign-json | w3c-dtcg | css-tokens | design-md | tailwind) */
  format?: string;
  /** ISO timestamp when extracted / imported / synced */
  syncedAt?: string;
}

export interface DesignSystemCategoryMeta {
  id: DesignSystemCategoryId;
  label: string;
  shortLabel: string;
  description: string;
  promptTag: string;
  aliases: readonly string[];
}

/**
 * Unified 8-bucket design system taxonomy designed to scale cleanly across built-ins,
 * website-extracted brand systems, multi-format imports, and subscribed feeds.
 */
export const DESIGN_SYSTEM_CATEGORIES: readonly DesignSystemCategoryMeta[] = [
  {
    id: 'ai-dev',
    label: 'AI 与开发',
    shortLabel: 'AI / 开发',
    description: 'AI 助手、开发者工具、云服务与数据平台风格',
    promptTag: 'dev',
    aliases: [
      'ai 与开发',
      'ai & llm',
      'developer tools',
      'backend & data',
      'dev',
      'devtools',
      'developer',
      'cloud',
      'data',
      'database',
      'api',
      'cli',
      '开发工具',
      '数据工具',
      '人工智能',
      '工程技术',
    ],
  },
  {
    id: 'saas-enterprise',
    label: '效率与企业',
    shortLabel: '效率 / 企业',
    description: '团队协作、知识库、日程沟通与企业中后台规范',
    promptTag: 'saas',
    aliases: [
      '效率与企业',
      'productivity & saas',
      'professional & corporate',
      'productivity',
      'saas',
      'workspace',
      'enterprise',
      'corporate',
      'b2b',
      'dashboard',
      '工具效率',
      '企业办公',
      '企业级',
      '协作工具',
      '效率工具',
      '后台管理',
    ],
  },
  {
    id: 'fintech-commerce',
    label: '金融与商业',
    shortLabel: '金融 / 商业',
    description: '支付金融、加密交易、电商零售与出行交易体验',
    promptTag: 'fintech',
    aliases: [
      '金融与商业',
      'fintech & crypto',
      'e-commerce & retail',
      'fintech',
      'finance',
      'banking',
      'crypto',
      'web3',
      'commerce',
      'ecommerce',
      'e-commerce',
      'retail',
      'marketplace',
      'travel',
      '金融科技',
      '支付金融',
      '电商零售',
      '商业交易',
    ],
  },
  {
    id: 'consumer-media',
    label: '消费与内容',
    shortLabel: '消费 / 内容',
    description: '消费硬件、音视频娱乐、社交社区与学习产品风格',
    promptTag: 'media',
    aliases: [
      '消费与内容',
      'media & consumer',
      'media',
      'consumer',
      'entertainment',
      'music',
      'audio',
      'video',
      'social',
      'community',
      'education',
      'learning',
      'lifestyle',
      '消费娱乐',
      '音频极简',
      '音视频',
      '社交互动',
      '教育学习',
      '生活服务',
    ],
  },
  {
    id: 'design-editorial',
    label: '设计与出版',
    shortLabel: '设计 / 出版',
    description: '创意设计工具、杂志编辑排版、画册与工作室美学',
    promptTag: 'editorial',
    aliases: [
      '设计与出版',
      'design & creative',
      'creative & artistic',
      'editorial · studio',
      'editorial',
      'design',
      'creative',
      'studio',
      'magazine',
      'publishing',
      'blog',
      'news',
      'portfolio',
      '内容出版',
      '编辑阅读',
      '极简编辑',
      '创意设计',
      '杂志出版',
      '工作室',
    ],
  },
  {
    id: 'minimal-layout',
    label: '极简与结构',
    shortLabel: '极简 / 结构',
    description: '高度克制的留白美学、网格便当盒与基础中性系统',
    promptTag: 'minimal',
    aliases: [
      '极简与结构',
      'modern & minimal',
      'layout & structure',
      'minimal',
      'minimalism',
      'clean',
      'layout',
      'grid',
      'bento',
      'swiss',
      'foundation',
      '极简主义',
      '现代极简',
      '网格布局',
      '基础框架',
    ],
  },
  {
    id: 'expressive-fx',
    label: '质感与先锋',
    shortLabel: '质感 / 先锋',
    description: '毛玻璃、黏土拟物、新粗野主义等强材质与高表现力风格',
    promptTag: 'effects',
    aliases: [
      '质感与先锋',
      'bold & expressive',
      'morphism & effects',
      'bold',
      'expressive',
      'brutalism',
      'neobrutalism',
      'glassmorphism',
      'claymorphism',
      'neumorphism',
      'retro',
      'cyberpunk',
      '3d',
      '质感材质',
      '先锋实验',
      '新粗野',
      '毛玻璃',
      '拟物风格',
    ],
  },
  {
    id: 'custom-brand',
    label: '品牌定制',
    shortLabel: '品牌定制',
    description: '企业专属品牌体系、网址提炼与自由定制规范',
    promptTag: 'custom',
    aliases: [
      '品牌定制',
      '自定义品牌',
      '自建规范',
      '自定义规范',
      'custom',
      'brand',
      'general',
      'design system',
      'other',
      '其他',
      '未分类',
    ],
  },
];

export const DESIGN_SYSTEM_CATEGORY_BY_ID: Record<DesignSystemCategoryId, DesignSystemCategoryMeta> =
  DESIGN_SYSTEM_CATEGORIES.reduce(
    (acc, item) => {
      acc[item.id] = item;
      return acc;
    },
    {} as Record<DesignSystemCategoryId, DesignSystemCategoryMeta>
  );

/**
 * Authoritative built-in mapping for the 35 curated OpenDesign systems.
 * Kept aligned with `assets/catalog.json` and `scripts/extract-open-design-assets.mjs`.
 */
export const BUILTIN_DESIGN_SYSTEM_CATEGORY_BY_SLUG: Record<string, DesignSystemCategoryId> = {
  claude: 'ai-dev',
  openai: 'ai-dev',
  cohere: 'ai-dev',
  elevenlabs: 'ai-dev',
  vercel: 'ai-dev',
  raycast: 'ai-dev',
  github: 'ai-dev',
  cursor: 'ai-dev',
  'cloudflare-kumo': 'ai-dev',
  supabase: 'ai-dev',
  clickhouse: 'ai-dev',
  notion: 'saas-enterprise',
  slack: 'saas-enterprise',
  discord: 'saas-enterprise',
  cal: 'saas-enterprise',
  arc: 'saas-enterprise',
  airtable: 'saas-enterprise',
  ant: 'saas-enterprise',
  stripe: 'fintech-commerce',
  coinbase: 'fintech-commerce',
  airbnb: 'fintech-commerce',
  shopify: 'fintech-commerce',
  spotify: 'consumer-media',
  apple: 'consumer-media',
  duolingo: 'consumer-media',
  figma: 'design-editorial',
  framer: 'design-editorial',
  editorial: 'design-editorial',
  'atelier-zero': 'design-editorial',
  minimal: 'minimal-layout',
  clean: 'minimal-layout',
  bento: 'minimal-layout',
  glassmorphism: 'expressive-fx',
  claymorphism: 'expressive-fx',
  brutalism: 'expressive-fx',
};

const ALIAS_TO_CATEGORY_ID = new Map<string, DesignSystemCategoryId>();
for (const meta of DESIGN_SYSTEM_CATEGORIES) {
  ALIAS_TO_CATEGORY_ID.set(meta.id.toLowerCase(), meta.id);
  ALIAS_TO_CATEGORY_ID.set(meta.label.toLowerCase(), meta.id);
  ALIAS_TO_CATEGORY_ID.set(meta.shortLabel.toLowerCase(), meta.id);
  for (const alias of meta.aliases) {
    ALIAS_TO_CATEGORY_ID.set(alias.toLowerCase(), meta.id);
  }
}

export function getDesignSystemCategoryMeta(id: DesignSystemCategoryId): DesignSystemCategoryMeta {
  return DESIGN_SYSTEM_CATEGORY_BY_ID[id] || DESIGN_SYSTEM_CATEGORY_BY_ID['custom-brand'];
}

/**
 * Infers a canonical category ID from arbitrary free-text (website title, domain,
 * description, tags, or legacy category string) using weighted multi-signal scoring
 * so passing marketing buzzwords (e.g. "AI" on Notion or "Shop" on Apple) do not
 * override strong primary domain signals.
 */
export function inferDesignSystemCategoryFromText(
  rawText: string,
  fallback: DesignSystemCategoryId = 'custom-brand'
): DesignSystemCategoryId {
  const cleaned = String(rawText || '').trim().toLowerCase();
  if (!cleaned) return fallback;

  const exact = ALIAS_TO_CATEGORY_ID.get(cleaned);
  if (exact) return exact;

  const scoreRules: Array<{
    id: DesignSystemCategoryId;
    strong: RegExp;
    medium: RegExp;
    weak?: RegExp;
  }> = [
    {
      id: 'ai-dev',
      strong:
        /\b(llm|gpt|claude|openai|anthropic|developer|devtools|coding|github|gitlab|cli|sdk|database|postgres|sql|infra|terminal|deploy|vercel|supabase|linear|raycast|cursor|cloudflare|clickhouse|docker|kubernetes|deepseek|tailwind|tailwindcss|typescript|javascript|nextjs|nuxt|svelte|vite|webpack|graphql|open[- ]source)\b|开发者|程序员|大模型|智能体|云服务|数据库|终端|代码托管|前端框架|开源社区/g,
      medium: /\b(dev|code|api|cloud|git|agent|backend|frontend|devops|hosting|serverless|css|html|framework|react|vue|npm|package|library|documentation)\b|开发|代码|工程|编程|前端|后端|框架/g,
      weak: /\b(ai|data)\b/g,
    },
    {
      id: 'fintech-commerce',
      strong:
        /\b(fintech|finance|banking|payment|payments|stripe|crypto|cryptocurrency|bitcoin|btc|ethereum|eth|web3|defi|exchange|okx|binance|coinbase|kraken|bybit|shopify|airbnb|ecommerce|e-commerce|marketplace|treasury|brokerage|checkout|billing)\b|金融|支付|银行|理财|加密货币|数字货币|交易所|比特币|电商|商城|零售|跨境/g,
      medium: /\b(bank|pay|wallet|trading|trade|commerce|retail|cart|booking|travel|invest|investing|stock|forex)\b|交易|加密|购物|酒店|出行|投资|钱包/g,
      weak: /\b(shop|store)\b/g,
    },
    {
      id: 'saas-enterprise',
      strong:
        /\b(saas|notion|slack|airtable|jira|asana|trello|monday|salesforce|hubspot|zendesk|feishu|lark|dingtalk|workday|crm|erp|b2b|ant\s*design|enterprise)\b|企业办公|协作平台|知识库|中后台|管理后台|工作台|协同办公/g,
      medium:
        /\b(workspace|productivity|project|projects|task|tasks|calendar|schedule|meeting|docs|wiki|corporate|admin|analytics|dashboard|workflow|team|teams)\b|办公|协作|效率|文档|企业|看板|日程|团队/g,
    },
    {
      id: 'expressive-fx',
      strong:
        /\b(brutalism|neobrutalism|glassmorphism|claymorphism|neumorphism|cyberpunk|webgl|avant-garde)\b|新粗野|粗野主义|毛玻璃|拟物|黏土|赛博朋克|先锋实验/g,
      medium: /\b(brutal|neon|retro|pixel|3d|expressive|experimental)\b|粗野|霓虹|像素|先锋|质感|材质/g,
    },
    {
      id: 'design-editorial',
      strong:
        /\b(editorial|magazine|journal|newspaper|atelier|figma|framer|behance|dribbble|typography|publishing|substack|medium\.com)\b|杂志|出版|画册|画廊|工作室|作品集|设计工具|衬线排版/g,
      medium: /\b(blog|press|studio|agency|portfolio|gallery|museum|serif|design\s+system|creative)\b|专栏|博客|编辑|设计|衬线|阅读|创意/g,
    },
    {
      id: 'consumer-media',
      strong:
        /\b(apple|iphone|ipad|macbook|airpods|spotify|netflix|youtube|twitch|tiktok|instagram|bilibili|xiaohongshu|douyin|weibo|zhihu|duolingo|pinterest|reddit|discord|steam|playstation|nintendo)\b|消费电子|流媒体|音视频|社交社区|在线教育|运动健康/g,
      medium:
        /\b(music|audio|podcast|video|stream|streaming|movie|media|social|community|forum|game|gaming|learn|learning|course|education|fitness|health|food|consumer|hardware|lifestyle)\b|音乐|音频|播客|视频|影视|社区|社交|游戏|教育|学习|课程|消费|生活|硬件|健康|饮食/g,
    },
    {
      id: 'minimal-layout',
      strong: /\b(minimalism|minimalist|swiss\s+grid|bento\s+grid|wireframe)\b|极简主义|瑞士网格|便当盒布局/g,
      medium: /\b(minimal|bento|swiss|monochrome|zen)\b|极简|留白|便当盒|网格|清爽/g,
      weak: /\b(clean|neutral|grid|layout)\b/g,
    },
  ];

  const countMatches = (re: RegExp | undefined): number => {
    if (!re) return 0;
    const matches = cleaned.match(re);
    if (!matches) return 0;
    // Deduplicate identical matched tokens so repeated words in SEO copy don't skew score wildly
    return new Set(matches.map((m) => m.trim())).size;
  };

  let bestId: DesignSystemCategoryId = fallback;
  let bestScore = 0;

  for (const rule of scoreRules) {
    const score =
      countMatches(rule.strong) * 4 +
      countMatches(rule.medium) * 2 +
      countMatches(rule.weak) * 1;
    if (score > bestScore) {
      bestScore = score;
      bestId = rule.id;
    }
  }

  return bestScore > 0 ? bestId : fallback;
}

/**
 * Resolves the canonical category bucket for any design system (built-in, custom,
 * URL-extracted, imported, or subscribed) without mutating its stored display category.
 */
export function resolveDesignSystemCategoryId(
  item: Pick<DesignSystemCatalogItem, 'slug' | 'category' | 'name' | 'description' | 'isCustom' | 'tags'>
): DesignSystemCategoryId {
  const slugLow = (item.slug || '').trim().toLowerCase();
  if (!item.isCustom && slugLow && BUILTIN_DESIGN_SYSTEM_CATEGORY_BY_SLUG[slugLow]) {
    return BUILTIN_DESIGN_SYSTEM_CATEGORY_BY_SLUG[slugLow];
  }

  const rawCat = (item.category || '').trim();
  if (rawCat) {
    const exact = ALIAS_TO_CATEGORY_ID.get(rawCat.toLowerCase());
    if (exact) return exact;
    const fromCat = inferDesignSystemCategoryFromText(rawCat, 'custom-brand');
    if (fromCat !== 'custom-brand') return fromCat;
  }

  const combined = [item.name, item.description, ...(item.tags || [])].filter(Boolean).join(' ');
  const fromContext = inferDesignSystemCategoryFromText(combined, 'custom-brand');
  return fromContext;
}

export function getDesignSystemCanonicalCategoryLabel(
  item: Pick<DesignSystemCatalogItem, 'slug' | 'category' | 'name' | 'description' | 'isCustom' | 'tags'>
): string {
  return getDesignSystemCategoryMeta(resolveDesignSystemCategoryId(item)).label;
}

export function getDesignSystemSourceType(
  item: Pick<DesignSystemCatalogItem, 'slug' | 'isCustom' | 'source'> | null | undefined
): DesignSystemSourceType {
  if (!item) return 'builtin';
  if (item.source?.type) return item.source.type;
  if (item.isCustom || /^custom-/i.test((item.slug || '').trim())) {
    return 'manual';
  }
  return 'builtin';
}

export function getDesignSystemSourceBadgeLabel(
  item: Pick<DesignSystemCatalogItem, 'slug' | 'isCustom' | 'source'> | null | undefined,
  locale: UiLocale = 'zh'
): string {
  const type = getDesignSystemSourceType(item);
  switch (type) {
    case 'url-extract':
      return locale === 'en' ? 'URL Extracted' : '网址提取';
    case 'import':
      return locale === 'en' ? 'Imported' : '导入';
    case 'subscription':
      return locale === 'en' ? 'Subscribed' : '订阅';
    case 'clone':
      return locale === 'en' ? 'Cloned' : '派生';
    case 'ai':
      return locale === 'en' ? 'AI Custom' : 'AI 自建';
    case 'manual':
      return locale === 'en' ? 'Custom' : '自建';
    default:
      return locale === 'en' ? 'Built-in' : '内置';
  }
}

export function getDesignSystemSourceShortBadge(
  item: Pick<DesignSystemCatalogItem, 'slug' | 'isCustom' | 'source'> | null | undefined,
  locale: UiLocale = 'zh'
): string {
  const type = getDesignSystemSourceType(item);
  switch (type) {
    case 'url-extract':
      return locale === 'en' ? 'URL' : '网址';
    case 'import':
      return locale === 'en' ? 'Imported' : '导入';
    case 'subscription':
      return locale === 'en' ? 'Feed' : '订阅';
    case 'builtin':
      return locale === 'en' ? 'Built-in' : '内置';
    default:
      return locale === 'en' ? 'Custom' : '自建';
  }
}

export function classifyDesignSystemPolarity(
  swatch?: { bg?: string }
): DesignSystemPolarityGroup {
  const bg = (swatch?.bg || '').trim();
  if (!bg) return 'light';
  if (isDarkHexColor(bg)) return 'dark';
  const hex6 = normalizeToHex6(bg, '#ffffff');
  const r = parseInt(hex6.slice(1, 3), 16);
  const g = parseInt(hex6.slice(3, 5), 16);
  const b = parseInt(hex6.slice(5, 7), 16);
  if (r >= g && g >= b && r - b >= 5) {
    return 'warm';
  }
  return 'light';
}

import type {
  DesignSystemLinkedResources,
  EmbeddedDesignSystemResourceBundle,
} from './resourceLibrary';

export interface DesignSystemExportPackageV1 {
  format: 'hidesign-design-system/v1';
  exportedAt: string;
  designSystem: {
    slug: string;
    name: string;
    category: string;
    description: string;
    tags?: string[];
    swatch: {
      accent: string;
      bg: string;
      ink: string;
    };
    tokensCss: string;
    designMd: string;
    sourceUrl?: string;
    linkedResources?: DesignSystemLinkedResources;
  };
  embeddedResources?: EmbeddedDesignSystemResourceBundle[];
}

export function buildDesignSystemExportPackage(opts: {
  item: Pick<
    DesignSystemCatalogItem,
    'slug' | 'name' | 'category' | 'description' | 'swatch' | 'tags' | 'source' | 'linkedResources'
  >;
  tokensCss: string;
  designMd: string;
  embeddedResources?: EmbeddedDesignSystemResourceBundle[];
}): DesignSystemExportPackageV1 {
  return {
    format: 'hidesign-design-system/v1',
    exportedAt: new Date().toISOString(),
    designSystem: {
      slug: opts.item.slug,
      name: opts.item.name,
      category: opts.item.category || '品牌定制',
      description: opts.item.description || '',
      ...(opts.item.tags && opts.item.tags.length > 0 ? { tags: opts.item.tags } : {}),
      swatch: {
        accent: opts.item.swatch.accent,
        bg: opts.item.swatch.bg,
        ink: opts.item.swatch.ink,
      },
      tokensCss: opts.tokensCss,
      designMd: opts.designMd,
      ...(opts.item.source?.url ? { sourceUrl: opts.item.source.url } : {}),
      ...(opts.item.linkedResources ? { linkedResources: opts.item.linkedResources } : {}),
    },
    ...(opts.embeddedResources && opts.embeddedResources.length > 0
      ? { embeddedResources: opts.embeddedResources }
      : {}),
  };
}
