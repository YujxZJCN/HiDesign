import type { StageMode } from './indexBrowser';
import type { UiLocale } from './i18nRuntime';

export type WorkspaceResourceKind =
  | 'font'
  | 'vector'
  | 'icon-pack'
  | 'image'
  | 'spritesheet'
  | 'component'
  | 'motion'
  | 'audio'
  | 'video-loop'
  | 'dataset'
  | 'glossary'
  | 'stencil'
  | 'template'
  | 'skill'
  | 'checklist';

export const WORKSPACE_RESOURCE_KINDS: readonly WorkspaceResourceKind[] = [
  'font',
  'vector',
  'icon-pack',
  'image',
  'spritesheet',
  'component',
  'motion',
  'audio',
  'video-loop',
  'dataset',
  'glossary',
  'stencil',
  'template',
  'skill',
  'checklist',
];

export type ResourceFamilyId =
  | 'design-system'
  | 'font'
  | 'vector-icons'
  | 'image-sprites'
  | 'component-motion'
  | 'audio-video'
  | 'data-glossary'
  | 'template-stencil'
  | 'skill-checklist';

export const RESOURCE_KIND_TO_FAMILY: Readonly<Record<WorkspaceResourceKind, ResourceFamilyId>> = {
  font: 'font',
  vector: 'vector-icons',
  'icon-pack': 'vector-icons',
  image: 'image-sprites',
  spritesheet: 'image-sprites',
  component: 'component-motion',
  motion: 'component-motion',
  audio: 'audio-video',
  'video-loop': 'audio-video',
  dataset: 'data-glossary',
  glossary: 'data-glossary',
  stencil: 'template-stencil',
  template: 'template-stencil',
  skill: 'skill-checklist',
  checklist: 'skill-checklist',
};

export type ResourceLicenseType =
  | 'open-commercial'
  | 'enterprise-licensed'
  | 'internal-demo';

export const RESOURCE_LICENSE_TYPES: readonly ResourceLicenseType[] = [
  'open-commercial',
  'enterprise-licensed',
  'internal-demo',
];

export type ResourceLibraryCategoryTab =
  | 'all'
  | 'brand-kits'
  | 'typography'
  | 'vectors'
  | 'imagery'
  | 'components'
  | 'media'
  | 'data'
  | 'stencils'
  | 'ai-craft';

export const RESOURCE_LIBRARY_CATEGORY_TABS: ReadonlyArray<{
  id: ResourceLibraryCategoryTab;
  zhLabel: string;
  enLabel: string;
  kinds: readonly (WorkspaceResourceKind | 'design-system')[];
}> = [
  { id: 'all', zhLabel: '全部', enLabel: 'All', kinds: [] },
  { id: 'brand-kits', zhLabel: '品牌套装', enLabel: 'Brand Kits', kinds: ['design-system'] },
  { id: 'typography', zhLabel: '字体', enLabel: 'Fonts', kinds: ['font'] },
  { id: 'vectors', zhLabel: 'Logo 与图标', enLabel: 'Logos & Icons', kinds: ['vector', 'icon-pack'] },
  { id: 'imagery', zhLabel: '图片与序列帧', enLabel: 'Images & Sprites', kinds: ['image', 'spritesheet'] },
  { id: 'components', zhLabel: '组件与动效', enLabel: 'Components & Motion', kinds: ['component', 'motion'] },
  { id: 'media', zhLabel: '音效与视频', enLabel: 'Audio & Video', kinds: ['audio', 'video-loop'] },
  { id: 'data', zhLabel: '数据与术语', enLabel: 'Datasets & Glossary', kinds: ['dataset', 'glossary'] },
  { id: 'stencils', zhLabel: '模具与模板', enLabel: 'Stencils & Templates', kinds: ['stencil', 'template'] },
  { id: 'ai-craft', zhLabel: 'AI 规则与清单', enLabel: 'AI Skills & Checklists', kinds: ['skill', 'checklist'] },
];

export type ResourceRenderProfile = 'live' | 'flow' | 'thumbnail' | 'pdf';

export interface FontAxisRange {
  tag: string;
  min: number;
  defaultValue: number;
  max: number;
}

export interface FontResourceMeta {
  kind: 'font';
  fontFamily: string;
  localizedFamily?: string;
  subfamily?: string;
  groupFamilyKey: string;
  fontWeight: string;
  fontStyle: 'normal' | 'italic';
  isVariable: boolean;
  axes?: FontAxisRange[];
  cjkCharCount: number;
  totalGlyphs?: number;
  isMonospace?: boolean;
  /** True for single-weight artistic/display fonts to prevent browser synthetic bold smearing */
  preventSyntheticBold: boolean;
  recommendedRole: 'display' | 'body' | 'mono' | 'pixel';
  originalFormat?: 'woff2' | 'woff' | 'ttf' | 'otf';
  compressedToWoff?: boolean;
  legacyBrandAssetId?: string;
}

export interface VectorResourceMeta {
  kind: 'vector';
  viewBox: string;
  width?: number;
  height?: number;
  usesCurrentColor: boolean;
  dominantColors?: string[];
  polarityHint: 'light-bg' | 'dark-bg' | 'adaptive';
  hasDarkVariant?: boolean;
  legacyBrandAssetId?: string;
}

export interface IconPackResourceMeta {
  kind: 'icon-pack';
  iconCount: number;
  iconNames: string[];
  viewBox: string;
  usesCurrentColor: boolean;
  strokeWidth?: number;
  /** Sanitized inner `<svg>` markup per icon name for O(1) `res://icon/<packSlug>/<iconName>` resolution */
  icons?: Record<string, string>;
}

export interface ImageResourceMeta {
  kind: 'image';
  width: number;
  height: number;
  aspectRatio: string;
  hasAlpha: boolean;
  dominantColor?: string;
  animatedFrames?: number;
  legacyBrandAssetId?: string;
}

export interface SpriteAnimationRange {
  from: number;
  to: number;
  loop?: boolean;
  fps?: number;
}

export interface SpritesheetResourceMeta {
  kind: 'spritesheet';
  width: number;
  height: number;
  frameWidth: number;
  frameHeight: number;
  columns: number;
  rows: number;
  frameCount: number;
  fps: number;
  hasAlpha: boolean;
  animations: Record<string, SpriteAnimationRange>;
}

export interface ComponentResourceMeta {
  kind: 'component';
  slots: string[];
  consumedTokens: string[];
  hasScript: boolean;
  previewHeightPx?: number;
  deviceTarget?: 'desktop' | 'mobile' | 'universal';
}

export interface MotionResourceMeta {
  kind: 'motion';
  motionFormat: 'lottie' | 'canvas';
  durationSec: number;
  fps: number;
  width: number;
  height: number;
  layerCount?: number;
  seamlessLoop: boolean;
}

export type AudioTriggerTag = 'click' | 'success' | 'warning' | 'score' | 'hit' | 'bgm';

export interface AudioResourceMeta {
  kind: 'audio';
  durationSec: number;
  sampleRate?: number;
  channels?: number;
  seamlessLoop: boolean;
  triggerTags: AudioTriggerTag[];
  /** Normalized 0..1 amplitude bars (up to 32) for interactive waveform preview */
  waveformPeaks: number[];
}

export interface VideoLoopResourceMeta {
  kind: 'video-loop';
  durationSec: number;
  width: number;
  height: number;
  seamlessLoop: boolean;
  muted: boolean;
}

export interface DatasetColumnSchema {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'res-uri' | 'object' | 'array';
  enumValues?: string[];
  nullable?: boolean;
}

export interface DatasetResourceMeta {
  kind: 'dataset';
  sourceFormat: 'json' | 'csv';
  rowCount: number;
  columns: DatasetColumnSchema[];
  jsonSchema: Record<string, unknown>;
  /** 2 representative sample rows for zero-bloat Tier-1 AI prompt injection */
  sampleRows: Record<string, unknown>[];
  /** Transitive `res://...` URIs discovered inside dataset records */
  referencedResourceUris: string[];
}

export interface GlossaryTermEntry {
  term: string;
  en?: string;
  definition?: string;
}

export interface GlossaryForbiddenEntry {
  forbidden: string;
  replacement?: string;
  reason?: string;
}

export interface GlossaryResourceMeta {
  kind: 'glossary';
  preferredTerms: GlossaryTermEntry[];
  forbiddenTerms: GlossaryForbiddenEntry[];
  toneGuidelines: string[];
}

export interface StencilItemSummary {
  id: string;
  name: string;
  width: number;
  height: number;
  elementCount: number;
}

export interface StencilResourceMeta {
  kind: 'stencil';
  itemCount: number;
  itemNames: string[];
  deviceTarget: 'desktop' | 'mobile' | 'universal';
  itemsSummary: StencilItemSummary[];
}

export interface TemplateScreenSummary {
  filePath: string;
  title: string;
  route?: string;
  linksTo: string[];
}

export interface TemplateResourceMeta {
  kind: 'template';
  stage: 'sketch' | 'prototype';
  deviceTarget: 'desktop' | 'mobile' | 'miniprogram' | 'landscape-game';
  screenCount: number;
  screens: TemplateScreenSummary[];
}

export interface SkillResourceMeta {
  kind: 'skill';
  effectiveStages: Array<StageMode | 'critique'>;
  domain?: string;
  enforcement: 'required' | 'recommended';
  summaryRules: string[];
}

export interface ChecklistItemSpec {
  id: string;
  title: string;
  severity: 'warning' | 'insight' | 'opportunity';
  category?: string;
}

export interface ChecklistResourceMeta {
  kind: 'checklist';
  effectiveStages: Array<StageMode | 'critique'>;
  checkItems: ChecklistItemSpec[];
}

export type WorkspaceResourceMeta =
  | FontResourceMeta
  | VectorResourceMeta
  | IconPackResourceMeta
  | ImageResourceMeta
  | SpritesheetResourceMeta
  | ComponentResourceMeta
  | MotionResourceMeta
  | AudioResourceMeta
  | VideoLoopResourceMeta
  | DatasetResourceMeta
  | GlossaryResourceMeta
  | StencilResourceMeta
  | TemplateResourceMeta
  | SkillResourceMeta
  | ChecklistResourceMeta;

export interface WorkspaceResourceHistoryEntry {
  version: number;
  sha256: string;
  mimeType: string;
  byteSize: number;
  darkVariantSha256?: string;
  darkVariantMimeType?: string;
  darkVariantByteSize?: number;
  updatedAt: string;
}

export interface WorkspaceResourceRecord {
  id: string;
  workspaceId: string;
  /** Non-null when scoped strictly to a single project (L1 temporary asset); null/undefined for L2 workspace shared library */
  projectId?: string | null;
  kind: WorkspaceResourceKind;
  name: string;
  slug: string;
  /** Canonical virtual URI (e.g. `res://vector/brand-logo`, `res://font/brand-sans`) */
  uri: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  darkVariantSha256?: string;
  darkVariantMimeType?: string;
  darkVariantByteSize?: number;
  /** Compact static poster Data URL for video-loop / spritesheet / motion degradation in flow/thumbnail/pdf profiles */
  posterDataUrl?: string;
  /** Compact (<24KB) sanitized SVG or text snippet for synchronous specimen & 0ms inline vector rendering */
  inlinePreviewText?: string;
  darkInlinePreviewText?: string;
  officialLocked: boolean;
  deprecated: boolean;
  licenseType: ResourceLicenseType;
  licenseNote?: string;
  sourceFeedId?: string;
  version: number;
  history?: WorkspaceResourceHistoryEntry[];
  metaJson: WorkspaceResourceMeta;
  /** Live computed count of active workspace projects referencing this resource */
  projectRefCount?: number;
  /** Live computed count of active public share links referencing this resource */
  publicShareRefCount?: number;
  createdByUserId?: string;
  createdByName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DesignSystemLinkedResources {
  fontDisplayUri?: string;
  fontBodyUri?: string;
  fontMonoUri?: string;
  logoUri?: string;
  iconPackUris?: string[];
  brandKitId?: string;
}

export interface WorkspaceBrandKitRecord {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  description: string;
  designSystemSlug?: string;
  resourceUris: string[];
  tags?: string[];
  isDefault: boolean;
  officialLocked: boolean;
  deprecated: boolean;
  sourceFeedId?: string;
  createdByUserId?: string;
  createdByName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceResourceFeedRecord {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string;
  brandKitId: string;
  visibility: 'authenticated' | 'public';
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceResourceSubscriptionRecord {
  id: string;
  workspaceId: string;
  name: string;
  /** Either `hidesign://feed/<slug>` (zero-copy internal CAS feed) or `https://...` remote Brand Kit feed */
  url: string;
  autoSync: boolean;
  status: 'idle' | 'synced' | 'error';
  lastSyncedAt?: string;
  lastError?: string;
  syncedBrandKitId?: string;
  syncedResourceIds: string[];
  itemCount: number;
  createdAt: string;
  updatedAt: string;
}

export function isWorkspaceResourceKind(raw: unknown): raw is WorkspaceResourceKind {
  return (
    typeof raw === 'string' &&
    (WORKSPACE_RESOURCE_KINDS as readonly string[]).includes(raw)
  );
}

export function normalizeResourceLicenseType(raw: unknown): ResourceLicenseType {
  if (
    raw === 'open-commercial' ||
    raw === 'enterprise-licensed' ||
    raw === 'internal-demo'
  ) {
    return raw;
  }
  return 'enterprise-licensed';
}

export function getResourceKindLabel(
  kind: WorkspaceResourceKind | 'design-system',
  locale: UiLocale = 'zh'
): string {
  const en = locale === 'en';
  switch (kind) {
    case 'design-system':
      return en ? 'Design System' : '视觉设计规范';
    case 'font':
      return en ? 'Font' : '自定义字体';
    case 'vector':
      return en ? 'Vector / Logo' : '矢量标识';
    case 'icon-pack':
      return en ? 'Icon Pack' : 'SVG 图标集';
    case 'image':
      return en ? 'Image' : '高清配图';
    case 'spritesheet':
      return en ? 'Spritesheet' : '精灵序列帧';
    case 'component':
      return en ? 'Component' : '交互组件';
    case 'motion':
      return en ? 'Motion' : 'Lottie / 动效';
    case 'audio':
      return en ? 'Audio' : '交互音效';
    case 'video-loop':
      return en ? 'Video Loop' : '短循环视频';
    case 'dataset':
      return en ? 'Dataset' : '业务数据集';
    case 'glossary':
      return en ? 'Glossary' : '品牌术语表';
    case 'stencil':
      return en ? 'Sketch Stencil' : '草图模具';
    case 'template':
      return en ? 'Page Template' : '页面模板';
    case 'skill':
      return en ? 'AI Skill' : '自定义 AI 技能';
    case 'checklist':
      return en ? 'Review Checklist' : '走查清单';
  }
}

export function getResourceLicenseLabel(
  license: ResourceLicenseType,
  locale: UiLocale = 'zh'
): string {
  const en = locale === 'en';
  switch (license) {
    case 'open-commercial':
      return en ? 'Open Commercial' : '开源可商用';
    case 'enterprise-licensed':
      return en ? 'Enterprise Licensed' : '企业已购授权';
    case 'internal-demo':
      return en ? 'Internal Prototype Only' : '仅限内部原型演示';
  }
}

export function buildCanonicalResourceUri(kind: WorkspaceResourceKind, slug: string): string {
  return `res://${kind}/${slug}`;
}

export function buildIconPackSymbolUri(packSlug: string, iconName: string): string {
  return `res://icon/${packSlug}/${iconName}`;
}

export interface ParsedResourceUri {
  scheme: 'res' | 'brand-asset';
  raw: string;
  /** Either a `WorkspaceResourceKind`, `'icon'` (sub-icon in an icon-pack), or `'legacy'` (`brand-asset://`) */
  namespace: WorkspaceResourceKind | 'icon' | 'legacy';
  slugOrId: string;
  subPath?: string;
}

const RES_URI_SCAN_RE =
  /\b(?:res:\/\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)?(?:#[a-zA-Z0-9._-]+)?|brand-asset:\/\/[a-zA-Z0-9._-]+)/g;

export function parseResourceUri(rawUri: string | undefined | null): ParsedResourceUri | null {
  const trimmed = typeof rawUri === 'string' ? rawUri.trim() : '';
  if (!trimmed) return null;

  const legacyMatch = /^brand-asset:\/\/([a-zA-Z0-9._-]+)$/i.exec(trimmed);
  if (legacyMatch) {
    return {
      scheme: 'brand-asset',
      raw: trimmed,
      namespace: 'legacy',
      slugOrId: legacyMatch[1]!,
    };
  }

  const resMatch =
    /^res:\/\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9._-]+)(?:\/([a-zA-Z0-9._-]+))?(?:#([a-zA-Z0-9._-]+))?$/i.exec(
      trimmed
    );
  if (!resMatch) return null;

  const ns = resMatch[1]!.toLowerCase();
  const slugOrId = resMatch[2]!;
  const sub = resMatch[3] || resMatch[4] || undefined;

  if (ns === 'icon') {
    if (!sub) return null;
    return {
      scheme: 'res',
      raw: `res://icon/${slugOrId}/${sub}`,
      namespace: 'icon',
      slugOrId,
      subPath: sub,
    };
  }

  if (!isWorkspaceResourceKind(ns)) return null;
  return {
    scheme: 'res',
    raw: sub && ns === 'icon-pack' ? `res://icon/${slugOrId}/${sub}` : `res://${ns}/${slugOrId}`,
    namespace: sub && ns === 'icon-pack' ? 'icon' : ns,
    slugOrId,
    ...(sub ? { subPath: sub } : {}),
  };
}

/**
 * Extracts all distinct `res://...` and `brand-asset://...` URIs referenced across HTML markup,
 * inline/embedded CSS `url(...)`, `<script>` string literals, or JSON payloads.
 */
export function extractReferencedResourceUris(source: string | undefined | null): string[] {
  if (!source || typeof source !== 'string') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  RES_URI_SCAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RES_URI_SCAN_RE.exec(source)) !== null) {
    const parsed = parseResourceUri(m[0]);
    if (!parsed) continue;
    if (!seen.has(parsed.raw)) {
      seen.add(parsed.raw);
      out.push(parsed.raw);
    }
  }
  return out;
}

export interface ResolvedResourceMatch {
  resource: WorkspaceResourceRecord;
  /** Present when resolving `res://icon/<packSlug>/<iconName>` against an `icon-pack` resource */
  iconName?: string;
  iconSvg?: string;
}

/**
 * Resolves a virtual `res://...` or `brand-asset://...` URI against a workspace/project resource list.
 */
export function resolveWorkspaceResourceByUri(
  rawUri: string,
  resources: readonly WorkspaceResourceRecord[]
): ResolvedResourceMatch | null {
  const parsed = parseResourceUri(rawUri);
  if (!parsed || resources.length === 0) return null;

  const targetLower = parsed.slugOrId.toLowerCase();

  if (parsed.scheme === 'brand-asset') {
    const hit = resources.find((r) => {
      const legacyId =
        'legacyBrandAssetId' in r.metaJson ? r.metaJson.legacyBrandAssetId : undefined;
      return (
        r.id.toLowerCase() === targetLower ||
        r.slug.toLowerCase() === targetLower ||
        (typeof legacyId === 'string' && legacyId.toLowerCase() === targetLower)
      );
    });
    return hit ? { resource: hit } : null;
  }

  if (parsed.namespace === 'icon') {
    const pack = resources.find(
      (r) =>
        r.kind === 'icon-pack' &&
        (r.slug.toLowerCase() === targetLower || r.id.toLowerCase() === targetLower)
    );
    if (!pack) return null;
    const iconName = parsed.subPath!;
    const iconsMap = pack.metaJson.kind === 'icon-pack' ? pack.metaJson.icons : undefined;
    const exactSvg =
      iconsMap?.[iconName] ??
      (iconsMap
        ? iconsMap[
            Object.keys(iconsMap).find((k) => k.toLowerCase() === iconName.toLowerCase()) || ''
          ]
        : undefined);
    return {
      resource: pack,
      iconName,
      ...(exactSvg ? { iconSvg: exactSvg } : {}),
    };
  }

  const direct = resources.find(
    (r) =>
      r.kind === parsed.namespace &&
      (r.slug.toLowerCase() === targetLower ||
        r.id.toLowerCase() === targetLower ||
        r.uri.toLowerCase() === parsed.raw.toLowerCase())
  );
  if (direct) return { resource: direct };

  // Fallback across kinds by exact id (e.g. if an image was upgraded to spritesheet/vector)
  const byId = resources.find((r) => r.id.toLowerCase() === targetLower);
  return byId ? { resource: byId } : null;
}

function levenshteinDistance(a: string, b: string): number {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  if (s === t) return 0;
  if (s.length === 0) return t.length;
  if (t.length === 0) return s.length;
  const prev = new Array<number>(t.length + 1);
  const curr = new Array<number>(t.length + 1);
  for (let j = 0; j <= t.length; j += 1) prev[j] = j;
  for (let i = 1; i <= s.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= t.length; j += 1) prev[j] = curr[j]!;
  }
  return prev[t.length]!;
}

export function suggestClosestResourceUris(
  invalidUri: string,
  resources: readonly WorkspaceResourceRecord[],
  limit = 3
): string[] {
  const candidates: string[] = [];
  for (const r of resources) {
    if (r.deprecated) continue;
    candidates.push(r.uri);
    if (r.kind === 'icon-pack' && r.metaJson.kind === 'icon-pack') {
      for (const iconName of r.metaJson.iconNames.slice(0, 48)) {
        candidates.push(buildIconPackSymbolUri(r.slug, iconName));
      }
    }
  }
  if (candidates.length === 0) return [];
  return candidates
    .map((uri) => ({ uri, dist: levenshteinDistance(invalidUri, uri) }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, limit)
    .map((item) => item.uri);
}

export interface ResourceUriValidationIssue {
  uri: string;
  reason: 'unresolved' | 'wrong-tag-kind';
  message: string;
  suggestions: string[];
}

/**
 * Full-syntax `res://` validator across HTML attributes (`<img src>`, `<audio src>`, `<video src>`),
 * `<style>` `url(res://...)`, and `<script>` `'res://...'` string literals.
 * Catches both hallucinated/typo paths AND semantic mismatches (e.g. putting `res://dataset/...` inside `<img>`),
 * returning closest valid URIs so the Agent self-heals on the same turn.
 */
export function validateResourceUrisInPrototypeHtml(
  html: string,
  resources: readonly WorkspaceResourceRecord[]
): ResourceUriValidationIssue[] {
  if (!html || !html.includes('res://')) return [];
  const issues: ResourceUriValidationIssue[] = [];
  const reported = new Set<string>();

  const strippedComments = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');

  // 1. Check semantic tag compatibility on <img|audio|video|source>
  const tagAttrRe =
    /<(img|audio|video|source)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tagAttrRe.exec(strippedComments)) !== null) {
    const tag = tm[1]!.toLowerCase();
    const attrs = tm[2] || '';
    const srcM = attrs.match(
      /\b(?:src|poster|data-hd-res)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i
    );
    const rawVal = (srcM?.[1] ?? srcM?.[2] ?? srcM?.[3] ?? '').trim();
    if (!rawVal.startsWith('res://')) continue;
    const match = resolveWorkspaceResourceByUri(rawVal, resources);
    if (!match) {
      if (!reported.has(`unresolved:${rawVal}`)) {
        reported.add(`unresolved:${rawVal}`);
        const suggestions = suggestClosestResourceUris(rawVal, resources);
        const hint =
          suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : '';
        issues.push({
          uri: rawVal,
          reason: 'unresolved',
          suggestions,
          message: `[Unresolved Resource URI] "${rawVal}" does not exist in the workspace or project resource library.${hint}`,
        });
      }
      continue;
    }

    const kind = match.resource.kind;
    if (
      tag === 'img' &&
      kind !== 'vector' &&
      kind !== 'icon-pack' &&
      kind !== 'image' &&
      kind !== 'spritesheet'
    ) {
      const key = `kind:img:${rawVal}`;
      if (!reported.has(key)) {
        reported.add(key);
        issues.push({
          uri: rawVal,
          reason: 'wrong-tag-kind',
          suggestions: suggestClosestResourceUris(
            'res://image/',
            resources.filter(
              (r) =>
                r.kind === 'image' ||
                r.kind === 'vector' ||
                r.kind === 'icon-pack' ||
                r.kind === 'spritesheet'
            )
          ),
          message: `[Invalid Resource Tag Usage] "${rawVal}" is a "${kind}" resource and cannot be used inside <img>. ${
            kind === 'dataset'
              ? `Load datasets in JavaScript via \`await (await fetch("${rawVal}")).json()\`.`
              : kind === 'audio'
                ? `Play audio via \`<audio src="${rawVal}">\` or \`HiDesignAssets.playAudio("${rawVal}")\`.`
                : `Use an image/vector/icon resource inside <img>.`
          }`,
        });
      }
    } else if (tag === 'audio' && kind !== 'audio') {
      const key = `kind:audio:${rawVal}`;
      if (!reported.has(key)) {
        reported.add(key);
        issues.push({
          uri: rawVal,
          reason: 'wrong-tag-kind',
          suggestions: resources.filter((r) => r.kind === 'audio').slice(0, 3).map((r) => r.uri),
          message: `[Invalid Resource Tag Usage] "${rawVal}" is a "${kind}" resource and cannot be used inside <audio>.`,
        });
      }
    } else if (tag === 'video' && kind !== 'video-loop') {
      const key = `kind:video:${rawVal}`;
      if (!reported.has(key)) {
        reported.add(key);
        issues.push({
          uri: rawVal,
          reason: 'wrong-tag-kind',
          suggestions: resources
            .filter((r) => r.kind === 'video-loop')
            .slice(0, 3)
            .map((r) => r.uri),
          message: `[Invalid Resource Tag Usage] "${rawVal}" is a "${kind}" resource and cannot be used inside <video>.`,
        });
      }
    }
  }

  // 2. Check all remaining `res://...` occurrences across HTML, CSS `url(res://...)`, and `<script>` strings
  for (const uri of extractReferencedResourceUris(strippedComments)) {
    if (!uri.startsWith('res://')) continue;
    if (reported.has(`unresolved:${uri}`)) continue;
    const resolved = resolveWorkspaceResourceByUri(uri, resources);
    if (!resolved) {
      reported.add(`unresolved:${uri}`);
      const suggestions = suggestClosestResourceUris(uri, resources);
      const hint =
        suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : '';
      issues.push({
        uri,
        reason: 'unresolved',
        suggestions,
        message: `[Unresolved Resource URI] "${uri}" does not exist in the workspace or project resource library.${hint}`,
      });
    } else if (resolved.iconName && !resolved.iconSvg) {
      reported.add(`unresolved:${uri}`);
      const validIcons =
        resolved.resource.metaJson.kind === 'icon-pack'
          ? resolved.resource.metaJson.iconNames
              .slice(0, 6)
              .map((n) => buildIconPackSymbolUri(resolved.resource.slug, n))
          : [];
      issues.push({
        uri,
        reason: 'unresolved',
        suggestions: validIcons,
        message: `[Unresolved Icon Symbol] Icon "${resolved.iconName}" does not exist in icon pack "${resolved.resource.name}". Available icons include: ${validIcons.join(', ')}.`,
      });
    }
  }

  return issues;
}

export interface ProjectClosureInputLike {
  id?: string;
  files: Record<string, string>;
  sketchSceneJson?: string;
  resourceLock?: Record<string, string>;
  productGraph?: {
    brandKitId?: string;
    boundResourceUris?: string[];
    tweaks?: {
      customFontDisplay?: string;
      customFontBody?: string;
      customFontDisplayUri?: string;
      customFontBodyUri?: string;
    };
  };
}

export interface ComputeProjectResourceClosureOptions {
  tokensCss?: string;
  designSystemLinkedResources?: DesignSystemLinkedResources;
  brandKits?: readonly WorkspaceBrandKitRecord[];
  /** Explicit historical version `resourceLock` overriding live `project.resourceLock` */
  versionResourceLock?: Record<string, string>;
}

export interface ProjectResourceClosureResult {
  /** Strictly minimal set of workspace/project resources actually consumed by this project */
  resources: WorkspaceResourceRecord[];
  /** Strictly minimal subset of `font` resources consumed by this project */
  fonts: WorkspaceResourceRecord[];
  /** Exact resolved `res://...` (and `res://icon/...`) URIs referenced by the project */
  referencedUris: string[];
  /** Snapshot `uri -> sha256` lock map for active or pinned historical rendering */
  effectiveLock: Record<string, string>;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Computes the **Minimal Reference Closure** of resources for a project (or historical snapshot).
 * Guarantees zero cross-project asset/font leakage when exporting or publicly sharing a project
 * from a multi-client workspace.
 */
export function computeProjectResourceClosure(
  project: ProjectClosureInputLike,
  allResources: readonly WorkspaceResourceRecord[],
  opts?: ComputeProjectResourceClosureOptions
): ProjectResourceClosureResult {
  const eligible = allResources.filter(
    (r) => !r.projectId || (project.id && r.projectId === project.id)
  );
  if (eligible.length === 0) {
    return {
      resources: [],
      fonts: [],
      referencedUris: [],
      effectiveLock: {},
    };
  }

  const combinedCode = [
    ...Object.values(project.files || {}),
    opts?.tokensCss || '',
  ].join('\n');

  const queue: string[] = [];
  const seenUris = new Set<string>();
  const enqueueUri = (raw: string | undefined) => {
    const parsed = parseResourceUri(raw);
    if (!parsed) return;
    if (!seenUris.has(parsed.raw)) {
      seenUris.add(parsed.raw);
      queue.push(parsed.raw);
    }
  };

  // 1. Direct URI references in HTML/CSS/JS files & tokensCss
  for (const uri of extractReferencedResourceUris(combinedCode)) {
    enqueueUri(uri);
  }

  // 2. Explicit DesignTweaks custom font URIs & Design System linked fonts/logos
  const tweaks = project.productGraph?.tweaks;
  enqueueUri(tweaks?.customFontDisplayUri);
  enqueueUri(tweaks?.customFontBodyUri);

  const dsLinks = opts?.designSystemLinkedResources;
  if (dsLinks) {
    enqueueUri(dsLinks.fontDisplayUri);
    enqueueUri(dsLinks.fontBodyUri);
    enqueueUri(dsLinks.fontMonoUri);
    enqueueUri(dsLinks.logoUri);
  }

  // 3. Mounted Brand Kit fonts (if the project explicitly bound a Brand Kit, its typography applies project-wide;
  //    other non-font kit media like audio/images are ONLY included if actually referenced in `files`!)
  const activeKitId = project.productGraph?.brandKitId || dsLinks?.brandKitId;
  if (activeKitId && opts?.brandKits) {
    const kit = opts.brandKits.find((k) => k.id === activeKitId || k.slug === activeKitId);
    if (kit) {
      for (const kitUri of kit.resourceUris) {
        const resolved = resolveWorkspaceResourceByUri(kitUri, eligible);
        if (resolved && resolved.resource.kind === 'font') {
          enqueueUri(resolved.resource.uri);
        }
      }
    }
  }

  // 4. Explicit project-bound font resources
  for (const boundUri of project.productGraph?.boundResourceUris || []) {
    const resolved = resolveWorkspaceResourceByUri(boundUri, eligible);
    if (resolved && resolved.resource.kind === 'font') {
      enqueueUri(resolved.resource.uri);
    }
  }

  // 5. CSS `font-family` matching in project HTML / tokensCss / Tweaks (100% compatible with CSS-by-name usage,
  //    while strictly excluding unreferenced fonts belonging to other projects in the workspace!)
  const requestedFontNames = new Set<string>();
  if (tweaks?.customFontDisplay?.trim()) {
    requestedFontNames.add(tweaks.customFontDisplay.trim().toLowerCase());
  }
  if (tweaks?.customFontBody?.trim()) {
    requestedFontNames.add(tweaks.customFontBody.trim().toLowerCase());
  }

  for (const res of eligible) {
    if (res.kind !== 'font') continue;
    const fam =
      res.metaJson.kind === 'font'
        ? res.metaJson.fontFamily.trim()
        : res.name.trim();
    if (!fam) continue;
    if (requestedFontNames.has(fam.toLowerCase())) {
      enqueueUri(res.uri);
      continue;
    }
    const famRe = new RegExp(`(?:["']|\\b)${escapeRegExp(fam)}(?:["']|\\b)`, 'i');
    if (famRe.test(combinedCode)) {
      enqueueUri(res.uri);
      // Include sibling weights of the same font family group when that family is actively used
      if (res.metaJson.kind === 'font' && res.metaJson.groupFamilyKey) {
        for (const sibling of eligible) {
          if (
            sibling.kind === 'font' &&
            sibling.metaJson.kind === 'font' &&
            sibling.metaJson.groupFamilyKey === res.metaJson.groupFamilyKey
          ) {
            enqueueUri(sibling.uri);
          }
        }
      }
    }
  }

  const matchedById = new Map<string, WorkspaceResourceRecord>();
  while (queue.length > 0) {
    const curUri = queue.shift()!;
    const hit = resolveWorkspaceResourceByUri(curUri, eligible);
    if (!hit) continue;
    const res = hit.resource;
    if (!matchedById.has(res.id)) {
      matchedById.set(res.id, res);
      // Follow transitive `res://` references inside datasets & inline previews
      if (res.metaJson.kind === 'dataset') {
        for (const childUri of res.metaJson.referencedResourceUris || []) {
          enqueueUri(childUri);
        }
      }
      if (res.inlinePreviewText) {
        for (const childUri of extractReferencedResourceUris(res.inlinePreviewText)) {
          enqueueUri(childUri);
        }
      }
    }
  }

  const activeLockSource = opts?.versionResourceLock || project.resourceLock || {};
  const effectiveLock: Record<string, string> = {};
  const closureList = Array.from(matchedById.values());
  for (const res of closureList) {
    const lockedSha = activeLockSource[res.uri];
    effectiveLock[res.uri] = lockedSha || res.sha256;
  }
  for (const uri of seenUris) {
    const hit = resolveWorkspaceResourceByUri(uri, closureList);
    if (hit) {
      effectiveLock[uri] = activeLockSource[uri] || activeLockSource[hit.resource.uri] || hit.resource.sha256;
    }
  }

  return {
    resources: closureList,
    fonts: closureList.filter((r) => r.kind === 'font'),
    referencedUris: Array.from(seenUris),
    effectiveLock,
  };
}

const HTML_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);

function readHtmlOpenTagAttr(rawAttrs: string, targetLower: string): string | null {
  const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(rawAttrs)) !== null) {
    if (m[1]!.toLowerCase() === targetLower) {
      return m[2] ?? m[3] ?? m[4] ?? '';
    }
  }
  return null;
}

/**
 * Extracts expanded component provenance stamps (`data-hd-component` + `data-hd-component-sha`)
 * from HTML markup regardless of attribute order or quote style.
 */
export function extractExpandedComponentStamps(
  html: string
): Array<{ uri: string; sha256: string }> {
  if (!html || !html.includes('data-hd-component')) return [];
  const out: Array<{ uri: string; sha256: string }> = [];
  const tagRe =
    /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<([a-zA-Z][a-zA-Z0-9:-]*)(\s(?:"[^"]*"|'[^']*'|[^>"'])*)?\s*\/?>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(html)) !== null) {
    if (!tm[1] || !tm[2] || !/data-hd-component/i.test(tm[2])) continue;
    const rawUri = (readHtmlOpenTagAttr(tm[2], 'data-hd-component') || '').trim();
    const rawSha = (readHtmlOpenTagAttr(tm[2], 'data-hd-component-sha') || '').trim().toLowerCase();
    if (/^res:\/\/component\/[a-zA-Z0-9._-]+$/i.test(rawUri) && /^[a-f0-9]{16,64}$/.test(rawSha)) {
      out.push({ uri: rawUri, sha256: rawSha });
    }
  }
  return out;
}

/**
 * Computes a compact `resourceLock` (`{ "res://...": "<sha256>" }`) to stamp on a newly created
 * `ArtifactVersionRecord` snapshot so historical versions remain bit-for-bit immutable even when
 * workspace assets are updated later.
 */
export function buildSnapshotResourceLock(
  htmlOrContent: string,
  allResources: readonly WorkspaceResourceRecord[],
  existingProjectLock?: Record<string, string>
): Record<string, string> | undefined {
  if (!htmlOrContent || allResources.length === 0) return undefined;
  const uris = extractReferencedResourceUris(htmlOrContent);
  const lock: Record<string, string> = {};

  for (const uri of uris) {
    const hit = resolveWorkspaceResourceByUri(uri, allResources);
    if (!hit) continue;
    const pinned =
      existingProjectLock?.[uri] ||
      existingProjectLock?.[hit.resource.uri] ||
      hit.resource.sha256;
    lock[hit.resource.uri] = pinned;
    if (uri !== hit.resource.uri) {
      lock[uri] = pinned;
    }
  }

  // Expanded components carry explicit per-instance `data-hd-component-sha` stamps (attribute-order independent)
  for (const stamp of extractExpandedComponentStamps(htmlOrContent)) {
    lock[stamp.uri] = stamp.sha256;
  }

  return Object.keys(lock).length > 0 ? lock : undefined;
}

/**
 * Extracts all `resourceLock`-keyable URIs from HTML/CSS/JS or Excalidraw JSON, including
 * canonical `res://icon-pack/<packSlug>` parent keys for `res://icon/<packSlug>/<iconName>`
 * symbol references as well as expanded `data-hd-component` provenance stamps.
 */
export function extractResourceLockCandidateUris(source: string | undefined | null): string[] {
  if (!source || typeof source !== 'string') return [];
  const seen = new Set<string>();
  const add = (u: string | undefined) => {
    if (!u) return;
    if (!seen.has(u)) seen.add(u);
    const parsed = parseResourceUri(u);
    if (parsed && parsed.scheme === 'res' && parsed.namespace === 'icon' && parsed.slugOrId) {
      const packUri = `res://icon-pack/${parsed.slugOrId}`;
      if (!seen.has(packUri)) seen.add(packUri);
    }
  };
  for (const u of extractReferencedResourceUris(source)) add(u);
  for (const stamp of extractExpandedComponentStamps(source)) add(stamp.uri);
  return Array.from(seen);
}

export interface OutdatedProjectResourceNotice {
  uri: string;
  resourceId: string;
  name: string;
  kind: WorkspaceResourceKind;
  lockedSha256: string;
  latestSha256: string;
  latestVersion: number;
  isExpandedComponent?: boolean;
}

/**
 * Detects workspace resources referenced by an active project whose workspace `sha256` has
 * advanced past the project's `resourceLock` (or expanded `data-hd-component-sha`), powering
 * the non-intrusive "有新版可同步 / Update available" bar without silently mutating existing layouts.
 */
export function detectOutdatedProjectResources(
  project: Pick<ProjectClosureInputLike, 'id' | 'files' | 'resourceLock'>,
  allResources: readonly WorkspaceResourceRecord[]
): OutdatedProjectResourceNotice[] {
  if (!project || allResources.length === 0) return [];
  const combinedHtml = Object.values(project.files || {}).join('\n');
  if (!combinedHtml) return [];

  const notices: OutdatedProjectResourceNotice[] = [];
  const seenIds = new Set<string>();
  const lock = project.resourceLock || {};

  // Check expanded `data-hd-component` instances FIRST so `isExpandedComponent: true` is never
  // shadowed by `extractReferencedResourceUris` matching `res://component/<slug>` in `lock`.
  for (const stamp of extractExpandedComponentStamps(combinedHtml)) {
    const hit = resolveWorkspaceResourceByUri(stamp.uri, allResources);
    if (!hit || seenIds.has(hit.resource.id)) continue;
    if (stamp.sha256 !== hit.resource.sha256) {
      seenIds.add(hit.resource.id);
      notices.push({
        uri: hit.resource.uri,
        resourceId: hit.resource.id,
        name: hit.resource.name,
        kind: hit.resource.kind,
        lockedSha256: stamp.sha256,
        latestSha256: hit.resource.sha256,
        latestVersion: hit.resource.version,
        isExpandedComponent: true,
      });
    }
  }

  for (const uri of extractReferencedResourceUris(combinedHtml)) {
    const hit = resolveWorkspaceResourceByUri(uri, allResources);
    if (!hit || seenIds.has(hit.resource.id)) continue;
    const res = hit.resource;
    const lockedSha = lock[res.uri] || lock[uri];
    if (lockedSha && lockedSha !== res.sha256) {
      seenIds.add(res.id);
      notices.push({
        uri: res.uri,
        resourceId: res.id,
        name: res.name,
        kind: res.kind,
        lockedSha256: lockedSha,
        latestSha256: res.sha256,
        latestVersion: res.version,
        ...(res.kind === 'component' && combinedHtml.includes('data-hd-component')
          ? { isExpandedComponent: true }
          : {}),
      });
    }
  }

  return notices;
}

export function detectLicenseGuardWarnings(
  closureResources: readonly WorkspaceResourceRecord[]
): WorkspaceResourceRecord[] {
  return closureResources.filter((r) => r.licenseType === 'internal-demo');
}

export function inferFontFormatFromMime(mimeType: string): 'woff2' | 'woff' | 'truetype' | 'opentype' {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('woff2')) return 'woff2';
  if (lower.includes('woff')) return 'woff';
  if (lower.includes('otf') || lower.includes('opentype')) return 'opentype';
  return 'truetype';
}

export function inferResourceFileExtension(mimeType: string, kind?: WorkspaceResourceKind): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('woff2')) return '.woff2';
  if (lower.includes('woff')) return '.woff';
  if (lower.includes('ttf') || lower.includes('truetype')) return '.ttf';
  if (lower.includes('otf') || lower.includes('opentype')) return '.otf';
  if (lower.includes('svg')) return '.svg';
  if (lower.includes('png')) return '.png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('avif')) return '.avif';
  if (lower.includes('gif')) return '.gif';
  if (lower.includes('mpeg') || lower.includes('mp3')) return '.mp3';
  if (lower.includes('wav')) return '.wav';
  if (lower.includes('ogg')) return '.ogg';
  if (lower.includes('mp4')) return '.mp4';
  if (lower.includes('webm')) return '.webm';
  if (lower.includes('csv')) return '.csv';
  if (lower.includes('markdown') || kind === 'glossary' || kind === 'skill' || kind === 'checklist') {
    return '.md';
  }
  if (kind === 'stencil') return '.excalidrawlib';
  if (lower.includes('html') || kind === 'component' || kind === 'template') return '.html';
  return '.json';
}

/**
 * Normalizes a font-weight descriptor (single weight, keyword, or CSS Fonts Level 4 variable range
 * such as `"100..900"`, `"300-800"`, `"100 900"`, `"bold"`) into valid CSS `@font-face` syntax.
 */
export function normalizeCssFontWeightDescriptor(
  raw: string | undefined | null,
  fallback = '400'
): string {
  const trimmed = String(raw ?? '').trim().toLowerCase();
  if (!trimmed) return fallback;
  if (trimmed === 'normal' || trimmed === 'regular' || trimmed === 'book') return '400';
  if (trimmed === 'bold') return '700';
  if (trimmed === 'semibold' || trimmed === 'demibold') return '600';
  if (trimmed === 'medium') return '500';
  if (trimmed === 'light') return '300';
  if (trimmed === 'extralight' || trimmed === 'ultralight') return '200';
  if (trimmed === 'thin' || trimmed === 'hairline') return '100';
  if (trimmed === 'extrabold' || trimmed === 'ultrabold') return '800';
  if (trimmed === 'black' || trimmed === 'heavy') return '900';

  const separated = trimmed.replace(/(?:\.\.+|[–—~,/]|-(?=\s*\d))/g, ' ');
  const nums = (separated.match(/\d+/g) || [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n >= 1 && n <= 1000);
  if (nums.length >= 2) {
    const lo = Math.min(nums[0]!, nums[1]!);
    const hi = Math.max(nums[0]!, nums[1]!);
    return lo === hi ? String(lo) : `${lo} ${hi}`;
  }
  if (nums.length === 1) {
    return String(nums[0]!);
  }
  return fallback;
}

/**
 * Emits clean `@font-face` rules for a set of font resources using a caller-supplied URL resolver
 * (e.g. inline `data:font/woff2;base64,...` for standalone bundles/PDF, `/assets/fonts/<slug>.woff2`
 * for Next.js/Vue/static engineering ZIPs, or `/api/resources/blob/<sha256>` for live studio preview).
 */
export function buildResourcesFontFaceCss(
  fontResources: readonly WorkspaceResourceRecord[],
  resolveFontSrcUrl: (font: WorkspaceResourceRecord) => string | null | undefined
): string {
  const blocks: string[] = [];
  for (const res of fontResources) {
    if (res.kind !== 'font') continue;
    const srcUrl = resolveFontSrcUrl(res);
    if (!srcUrl) continue;
    const meta = res.metaJson.kind === 'font' ? res.metaJson : null;
    const family = (meta?.fontFamily || res.name || 'Brand Sans')
      .replace(/["'\\;\r\n{}]/g, '')
      .trim();
    if (!family) continue;
    const weight = normalizeCssFontWeightDescriptor(meta?.fontWeight, '400');
    const style = meta?.fontStyle === 'italic' ? 'italic' : 'normal';
    const format = inferFontFormatFromMime(res.mimeType);
    const safeUrl = srcUrl.replace(/["'\\\r\n]/g, '');
    blocks.push(
      `@font-face { font-family: "${family}"; src: url("${safeUrl}") format("${format}"); font-weight: ${weight}; font-style: ${style}; font-display: block; }`
    );
  }
  return blocks.join('\n');
}

export function summarizeResourceTechSpecs(
  res: WorkspaceResourceRecord,
  locale: 'zh' | 'en' = 'zh'
): string {
  const en = locale === 'en';
  const m = res.metaJson;
  switch (m.kind) {
    case 'font':
      return `${m.fontFamily} · ${m.fontWeight}${m.cjkCharCount > 0 ? (en ? ` · ${m.cjkCharCount} CJK` : ` · 覆盖 ${m.cjkCharCount} 汉字`) : ''}`;
    case 'vector':
      return `viewBox ${m.viewBox}${res.darkVariantSha256 ? (en ? ' · Light/Dark Paired' : ' · 亮/暗双版配对') : ''}`;
    case 'icon-pack':
      return en ? `${m.iconCount} SVG icons` : `${m.iconCount} 枚 SVG 图标`;
    case 'image':
      return `${m.width}×${m.height} (${m.aspectRatio})`;
    case 'spritesheet':
      return `${m.frameWidth}×${m.frameHeight} · ${m.frameCount}f @ ${m.fps}fps`;
    case 'audio':
      return `${m.durationSec}s · ${m.triggerTags.join('/')}`;
    case 'video-loop':
      return `${m.width}×${m.height} · ${m.durationSec}s`;
    case 'dataset':
      return en
        ? `${m.rowCount} rows · ${m.columns.length} fields`
        : `${m.rowCount} 条记录 · ${m.columns.length} 字段`;
    case 'component':
      return en
        ? `${m.consumedTokens.length} tokens${m.hasScript ? ' · Interactive JS' : ''}`
        : `${m.consumedTokens.length} 个规范变量${m.hasScript ? ' · 含交互脚本' : ''}`;
    case 'motion':
      return `${m.motionFormat.toUpperCase()} · ${m.width}×${m.height} · ${m.durationSec}s`;
    default:
      return `${Math.max(1, Math.round(res.byteSize / 1024))} KB`;
  }
}

export function buildAssetBomMarkdownSection(
  closureResources: readonly WorkspaceResourceRecord[],
  effectiveLock: Record<string, string>,
  locale: 'zh' | 'en' = 'zh'
): string {
  if (closureResources.length === 0) return '';
  const en = locale === 'en';
  const lines: string[] = [
    '',
    en
      ? '## Project Design Assets & License BOM'
      : '## 项目设计资源与授权清单（Asset BOM）',
    '',
    en
      ? '| Asset Name | Category | Canonical URI | Technical Specs | Version SHA | Commercial License |'
      : '| 资源名称 | 资源类别 | 引用路径 (URI) | 技术规格 | 版本指纹 | 商用授权状态 |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const res of closureResources) {
    const sha = (effectiveLock[res.uri] || res.sha256).slice(0, 10);
    const licLabel = getResourceLicenseLabel(res.licenseType, locale);
    const licCell = res.licenseType === 'internal-demo' ? `⚠ ${licLabel}` : licLabel;
    lines.push(
      `| ${res.name.replace(/\|/g, '\\|')} | ${getResourceKindLabel(res.kind, locale)} | \`${res.uri}\` | ${summarizeResourceTechSpecs(res, locale).replace(/\|/g, '\\|')} | \`${sha}\` | ${licCell} |`
    );
  }
  return lines.join('\n');
}

export function buildAssetBomHtmlSection(
  closureResources: readonly WorkspaceResourceRecord[],
  effectiveLock: Record<string, string>,
  locale: 'zh' | 'en' = 'zh'
): { html: string; fallbackLines: string[]; title: string } {
  const en = locale === 'en';
  const title = en
    ? 'Project Design Assets & License BOM'
    : '项目设计资源与授权清单（Asset BOM）';
  if (closureResources.length === 0) {
    return { html: '', fallbackLines: [], title };
  }

  const esc = (s: string) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const rowsHtml: string[] = [];
  const fallbackLines: string[] = [];

  for (const res of closureResources) {
    const sha = (effectiveLock[res.uri] || res.sha256).slice(0, 10);
    const kindLabel = getResourceKindLabel(res.kind, locale);
    const specs = summarizeResourceTechSpecs(res, locale);
    const licLabel = getResourceLicenseLabel(res.licenseType, locale);
    const isDemoOnly = res.licenseType === 'internal-demo';
    fallbackLines.push(
      `${res.name} [${kindLabel}] ${res.uri} (${specs}) sha:${sha} - ${licLabel}`
    );
    rowsHtml.push(`
      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;font-weight:500;">${esc(res.name)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${esc(kindLabel)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;font-family:monospace;font-size:11.5px;">${esc(res.uri)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${esc(specs)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;font-family:monospace;font-size:11.5px;">${esc(sha)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;${isDemoOnly ? 'color:#b45309;font-weight:600;' : ''}">${isDemoOnly ? '⚠ ' : ''}${esc(licLabel)}</td>
      </tr>`);
  }

  const html = `
    <section id="spec-asset-bom" style="margin-top:32px;page-break-inside:avoid;">
      <h2 style="font-size:18px;font-weight:600;margin:0 0 12px 0;color:#181715;">${esc(title)}</h2>
      <table style="width:100%;border-collapse:collapse;font-size:12.5px;background:#ffffff;border:1px solid #e6e4de;border-radius:8px;overflow:hidden;">
        <thead>
          <tr style="background:#f4f3ef;text-align:left;color:#575652;">
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${en ? 'Asset' : '资源名称'}</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${en ? 'Category' : '类别'}</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">URI</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${en ? 'Specs' : '技术规格'}</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">SHA-256</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${en ? 'License' : '商用授权'}</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml.join('')}
        </tbody>
      </table>
    </section>`;

  return { html, fallbackLines, title };
}

export interface EmbeddedDesignSystemResourceBundle {
  kind: WorkspaceResourceKind;
  name: string;
  slug: string;
  uri: string;
  mimeType: string;
  base64: string;
  darkVariantBase64?: string;
  darkVariantMimeType?: string;
  fontFamily?: string;
  fontWeight?: string;
  fontStyle?: 'normal' | 'italic';
  licenseType?: ResourceLicenseType;
}

function normalizeCssColorToHex6Simple(raw: string): string | null {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*[,/]\s*1(?:\.0+)?)?\s*\)$/.exec(
    s
  );
  if (rgb) {
    const toHex = (n: number) =>
      Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
    return `#${toHex(Number(rgb[1]))}${toHex(Number(rgb[2]))}${toHex(Number(rgb[3]))}`;
  }
  return null;
}

/**
 * Reverse-precipitation helper: scans selected DOM HTML or SVG and replaces hardcoded hex colors
 * that match the active Design System's core semantic tokens (`--accent`, `--surface`, `--surface-warm`,
 * `--bg`, `--fg`, `--muted`, `--border`) with `var(--token)` so the saved component reskins automatically
 * across other Design Systems.
 */
export function tokenizeHtmlColorsAgainstTokensCss(
  html: string,
  tokensCss: string
): {
  tokenizedHtml: string;
  replacedCount: number;
  consumedTokens: string[];
} {
  const source = String(html || '');
  if (!source.trim() || !tokensCss.trim()) {
    return { tokenizedHtml: source, replacedCount: 0, consumedTokens: [] };
  }

  const rootMatch = /:root\s*\{([\s\S]*?)\}/i.exec(tokensCss);
  const block = rootMatch ? rootMatch[1] || '' : tokensCss;
  const priorityTokens = [
    '--accent',
    '--accent-on',
    '--surface',
    '--surface-warm',
    '--bg',
    '--fg',
    '--muted',
    '--border',
  ];
  const hexToToken = new Map<string, string>();

  for (const tok of priorityTokens) {
    const re = new RegExp(`${escapeRegExp(tok)}\\s*:\\s*([^;\\r\\n}]+)`, 'i');
    const m = re.exec(block);
    if (!m?.[1]) continue;
    const hex = normalizeCssColorToHex6Simple(m[1]);
    if (hex && !hexToToken.has(hex)) {
      hexToToken.set(hex, tok);
    }
  }

  if (hexToToken.size === 0) {
    return { tokenizedHtml: source, replacedCount: 0, consumedTokens: [] };
  }

  // Strip internal Direct Edit ephemeral `data-od-*` attributes so saved components stay clean
  let cleaned = source
    .replace(/\sdata-od-(?:id|edit-selected|editing|edit-touch-draggable)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, '')
    .replace(/\sdata-od-edit-selected(?=\s|>|\/)/gi, '');

  let replacedCount = 0;
  const used = new Set<string>();
  cleaned = cleaned.replace(/#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g, (rawHex) => {
    const norm = normalizeCssColorToHex6Simple(rawHex);
    const tok = norm ? hexToToken.get(norm) : undefined;
    if (!tok) return rawHex;
    replacedCount += 1;
    used.add(tok);
    return `var(${tok})`;
  });

  const existingVarRe = /var\(\s*(--[a-zA-Z0-9_-]+)/g;
  let vm: RegExpExecArray | null;
  while ((vm = existingVarRe.exec(cleaned)) !== null) {
    used.add(vm[1]!);
  }

  return {
    tokenizedHtml: cleaned.trim(),
    replacedCount,
    consumedTokens: Array.from(used),
  };
}

/**
 * Expands a `component` resource into real editable HTML/CSS/JS stamped with
 * `data-hd-component="res://component/<slug>"` and `data-hd-component-sha="<sha256>"`
 * so Direct Edit can freely modify inner text/styles while preserving version provenance.
 */
export function expandComponentResourceForCanvas(
  resource: Pick<WorkspaceResourceRecord, 'uri' | 'sha256' | 'name'>,
  htmlContent: string
): string {
  const trimmed = String(htmlContent || '').trim();
  if (!trimmed) return '';
  const safeUri = resource.uri.replace(/"/g, '&quot;');
  const safeSha = resource.sha256.replace(/"/g, '&quot;');
  const openTagMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*?)?(\/?)>/i.exec(trimmed);
  if (!openTagMatch || /^(?:script|style)$/i.test(openTagMatch[1] || '')) {
    return `<div data-hd-component="${safeUri}" data-hd-component-sha="${safeSha}">\n${trimmed}\n</div>`;
  }
  const tagName = openTagMatch[1]!;
  const existingAttrs = (openTagMatch[2] || '')
    .replace(/\sdata-hd-component(?:-sha)?\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  const selfClose = openTagMatch[3] || '';
  const stampedOpen = `<${tagName}${existingAttrs} data-hd-component="${safeUri}" data-hd-component-sha="${safeSha}"${selfClose}>`;
  return `${stampedOpen}${trimmed.slice(openTagMatch[0].length)}`;
}

function findBalancedHtmlElementRange(
  source: string,
  openEnd: number,
  tagLower: string,
  isSelfClose: boolean
): { innerStart: number; innerEnd: number; elemEnd: number } | null {
  if (isSelfClose || HTML_VOID_TAGS.has(tagLower)) {
    return { innerStart: openEnd, innerEnd: openEnd, elemEnd: openEnd };
  }
  const scanRe =
    /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)\b(?:\s(?:"[^"]*"|'[^']*'|[^>"'])*)?\s*(\/?)>/gi;
  scanRe.lastIndex = openEnd;
  const stack: string[] = [tagLower];
  let m: RegExpExecArray | null;
  while ((m = scanRe.exec(source)) !== null) {
    if (!m[2]) continue;
    const isClosing = m[1] === '/';
    const curLower = m[2].toLowerCase();
    const curVoid = m[3] === '/' || HTML_VOID_TAGS.has(curLower);
    if (!isClosing) {
      if (!curVoid) stack.push(curLower);
      continue;
    }
    const matchIdx = stack.lastIndexOf(curLower);
    if (matchIdx === 0) {
      return {
        innerStart: openEnd,
        innerEnd: m.index,
        elemEnd: m.index + m[0].length,
      };
    }
    if (matchIdx > 0) {
      stack.length = matchIdx;
    }
  }
  return null;
}

function escapeDehydratedHtmlAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function decodeHtmlAttrEntitiesSimple(val: string): string {
  return val
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function restoreHydratedRuntimeTemplateContainers(source: string): string {
  if (!source.includes('data-hd-runtime-tpl')) return source;
  const openRe =
    /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<([a-zA-Z][a-zA-Z0-9:-]*)(\s(?:"[^"]*"|'[^']*'|[^>"'])*)?\s*(\/?)>/gi;
  const edits: Array<{ innerStart: number; innerEnd: number; origHtml: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(source)) !== null) {
    if (!m[1] || !m[2] || !/data-hd-runtime-tpl/i.test(m[2])) continue;
    const encodedTpl = readHtmlOpenTagAttr(m[2], 'data-hd-runtime-tpl');
    if (encodedTpl === null) continue;
    const range = findBalancedHtmlElementRange(
      source,
      m.index + m[0].length,
      m[1].toLowerCase(),
      m[3] === '/'
    );
    if (!range) continue;
    edits.push({
      innerStart: range.innerStart,
      innerEnd: range.innerEnd,
      origHtml: decodeHtmlAttrEntitiesSimple(encodedTpl),
    });
    // Advance past restored subtree so nested runtime children inside this container are skipped
    openRe.lastIndex = range.elemEnd;
  }
  if (edits.length === 0) return source;
  let out = source;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const e = edits[i]!;
    out = `${out.slice(0, e.innerStart)}${e.origHtml}${out.slice(e.innerEnd)}`;
  }
  return out;
}

/**
 * Reverses live Stage 3 sandbox runtime DOM mutations (`data-hd-res="res://..."` with hydrated
 * `blob:null/...` or pre-inlined `data:...` `src` + `data-hd-light-src` / `data-hd-dark-src`,
 * `data-hd-res-poster="res://..."`, runtime-hydrated `[data-hd-dataset]` / `[data-hd-motion]` /
 * `[data-hd-sprite]` inner DOM via `data-hd-runtime-tpl`, and Direct Edit `data-od-*` markers)
 * back into clean, portable HTML referencing canonical `res://...` URIs.
 */
export function dehydrateSandboxRuntimeDomHtml(fragment: string): string {
  if (!fragment) return '';
  const restored = restoreHydratedRuntimeTemplateContainers(fragment);
  const tokenRe =
    /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<([a-zA-Z][a-zA-Z0-9:-]*)(\s(?:"[^"]*"|'[^']*'|[^>"'])*)?\s*(\/?)>/gi;
  return restored.replace(
    tokenRe,
    (full, tagName?: string, rawAttrs?: string, selfClose?: string) => {
      if (!tagName) return full;
      let attrs = rawAttrs || '';
      if (!attrs) return full;

      const hdResUri = (readHtmlOpenTagAttr(attrs, 'data-hd-res') || '').trim();
      if (/^res:\/\//i.test(hdResUri)) {
        const safeUri = escapeDehydratedHtmlAttr(hdResUri);
        const srcAttrRe = /\s+src\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+)/i;
        if (srcAttrRe.test(attrs)) {
          attrs = attrs.replace(srcAttrRe, ` src="${safeUri}"`);
        } else {
          attrs = ` src="${safeUri}"${attrs}`;
        }
        attrs = attrs.replace(
          /\s+data-hd-(?:res|light-src|dark-src|res-static|res-muted|res-hydrated|res-loading|res-error|runtime-tpl)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']*)/gi,
          ''
        );
      } else {
        attrs = attrs.replace(
          /\s+data-hd-(?:res-loading|res-error|runtime-tpl)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']*)/gi,
          ''
        );
      }

      const hdPosterUri = (readHtmlOpenTagAttr(attrs, 'data-hd-res-poster') || '').trim();
      if (/^res:\/\//i.test(hdPosterUri)) {
        const safePoster = escapeDehydratedHtmlAttr(hdPosterUri);
        const posterAttrRe = /\s+poster\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+)/i;
        if (posterAttrRe.test(attrs)) {
          attrs = attrs.replace(posterAttrRe, ` poster="${safePoster}"`);
        } else {
          attrs = ` poster="${safePoster}"${attrs}`;
        }
        attrs = attrs.replace(
          /\s+data-hd-res-poster\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']*)/gi,
          ''
        );
      }

      attrs = attrs
        .replace(
          /\s+data-od-(?:id|runtime-id|source-path|label|edit|edit-selected|editing|edit-touch-draggable)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']*)/gi,
          ''
        )
        .replace(/\s+data-od-edit-selected(?=\s|>|\/|$)/gi, '');

      return `<${tagName}${attrs}${selfClose ? ' /' : ''}>`;
    }
  );
}

function stripEphemeralOdAttrs(fragment: string): string {
  return dehydrateSandboxRuntimeDomHtml(fragment);
}

function readDataSlotAttrName(attrs: string): string {
  return (
    readHtmlOpenTagAttr(attrs, 'data-slot') ||
    readHtmlOpenTagAttr(attrs, 'data-hd-slot') ||
    ''
  ).trim();
}

function extractDataSlotInnerHtmlMap(fragmentHtml: string): Map<string, string> {
  const slots = new Map<string, string>();
  if (!fragmentHtml || !/data-(?:hd-)?slot/i.test(fragmentHtml)) return slots;
  const openRe =
    /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<([a-zA-Z][a-zA-Z0-9:-]*)(\s(?:"[^"]*"|'[^']*'|[^>"'])*)?\s*(\/?)>/gi;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(fragmentHtml)) !== null) {
    if (!m[1] || !m[2] || !/data-(?:hd-)?slot/i.test(m[2])) continue;
    const slotName = readDataSlotAttrName(m[2]);
    if (!slotName || slots.has(slotName)) continue;
    const range = findBalancedHtmlElementRange(
      fragmentHtml,
      m.index + m[0].length,
      m[1].toLowerCase(),
      m[3] === '/'
    );
    if (!range) continue;
    slots.set(slotName, stripEphemeralOdAttrs(fragmentHtml.slice(range.innerStart, range.innerEnd)));
  }
  return slots;
}

function applyDataSlotInnerHtmlMap(
  templateHtml: string,
  slotMap: ReadonlyMap<string, string>
): string {
  if (slotMap.size === 0 || !/data-(?:hd-)?slot/i.test(templateHtml)) return templateHtml;
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  const openRe =
    /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<([a-zA-Z][a-zA-Z0-9:-]*)(\s(?:"[^"]*"|'[^']*'|[^>"'])*)?\s*(\/?)>/gi;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(templateHtml)) !== null) {
    if (!m[1] || !m[2] || !/data-(?:hd-)?slot/i.test(m[2])) continue;
    const slotName = readDataSlotAttrName(m[2]);
    if (!slotName || !slotMap.has(slotName)) continue;
    const range = findBalancedHtmlElementRange(
      templateHtml,
      m.index + m[0].length,
      m[1].toLowerCase(),
      m[3] === '/'
    );
    if (!range || range.innerEnd < range.innerStart) continue;
    edits.push({
      start: range.innerStart,
      end: range.innerEnd,
      replacement: slotMap.get(slotName)!,
    });
    openRe.lastIndex = range.elemEnd;
  }
  if (edits.length === 0) return templateHtml;
  let out = templateHtml;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const e = edits[i]!;
    out = `${out.slice(0, e.start)}${e.replacement}${out.slice(e.end)}`;
  }
  return out;
}

/**
 * Upgrades expanded `[data-hd-component="res://component/<slug>"]` DOM blocks in a screen's HTML
 * to their latest v2 expanded HTML/CSS/JS template when the user explicitly confirms "同步至新版",
 * while preserving any user-customized `[data-slot="..."]` inner content edited via Direct Edit.
 */
export function upgradeExpandedComponentsInHtml(
  html: string,
  updatesByUri: ReadonlyMap<string, { sha256: string; html: string }>
): string {
  if (!html || updatesByUri.size === 0 || !html.includes('data-hd-component')) {
    return html;
  }
  const normalizedUpdates = new Map<string, { sha256: string; html: string }>();
  for (const [k, v] of updatesByUri.entries()) {
    normalizedUpdates.set(k.trim().toLowerCase(), v);
  }

  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  const openRe =
    /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<([a-zA-Z][a-zA-Z0-9:-]*)(\s(?:"[^"]*"|'[^']*'|[^>"'])*)?\s*(\/?)>/gi;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(html)) !== null) {
    if (!m[1] || !m[2] || !/data-hd-component/i.test(m[2])) continue;
    const compUri = (readHtmlOpenTagAttr(m[2], 'data-hd-component') || '').trim().toLowerCase();
    const update = compUri ? normalizedUpdates.get(compUri) : undefined;
    if (!update) continue;
    const tagLower = m[1].toLowerCase();
    if (tagLower === 'script' || tagLower === 'style') continue;
    const range = findBalancedHtmlElementRange(
      html,
      m.index + m[0].length,
      tagLower,
      m[3] === '/'
    );
    if (!range) continue;
    const existingInstanceHtml = html.slice(m.index, range.elemEnd);
    const customizedSlots = extractDataSlotInnerHtmlMap(existingInstanceHtml);
    const upgradedMarkup = applyDataSlotInnerHtmlMap(update.html, customizedSlots);
    edits.push({
      start: m.index,
      end: range.elemEnd,
      replacement: upgradedMarkup,
    });
    openRe.lastIndex = range.elemEnd;
  }

  if (edits.length === 0) return html;
  let out = html;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const e = edits[i]!;
    out = `${out.slice(0, e.start)}${e.replacement}${out.slice(e.end)}`;
  }
  return out;
}

/**
 * Clones `.excalidrawlib` stencil elements with fresh IDs (`boundElements` & `containerId` remapped)
 * and places them cleanly to the right of existing Stage 2 Sketch elements (or at `(120, 100)` on an empty canvas).
 */
export function cloneAndPlaceStencilElements(
  excalidrawLibJson: string,
  existingElements: ReadonlyArray<Record<string, unknown>>
): Array<Record<string, unknown>> {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(excalidrawLibJson) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];

  const rawItems = Array.isArray(parsed.libraryItems)
    ? parsed.libraryItems
    : Array.isArray(parsed.library)
      ? parsed.library
      : [];
  const sourceEls: Array<Record<string, unknown>> = [];
  for (const item of rawItems) {
    const els = Array.isArray(item)
      ? item
      : item && typeof item === 'object' && Array.isArray((item as Record<string, unknown>).elements)
        ? ((item as Record<string, unknown>).elements as unknown[])
        : [];
    for (const el of els) {
      if (el && typeof el === 'object' && !(el as Record<string, unknown>).isDeleted) {
        sourceEls.push(el as Record<string, unknown>);
      }
    }
    if (sourceEls.length > 0) break; // Insert first stencil group cleanly; multi-item packs can also be picked
  }
  if (sourceEls.length === 0) return [];

  let minX = Infinity;
  let minY = Infinity;
  for (const el of sourceEls) {
    const x = Number(el.x);
    const y = Number(el.y);
    if (Number.isFinite(x) && x < minX) minX = x;
    if (Number.isFinite(y) && y < minY) minY = y;
  }
  if (!Number.isFinite(minX)) minX = 0;
  if (!Number.isFinite(minY)) minY = 0;

  let targetOriginX = 120;
  let targetOriginY = 100;
  const liveExisting = existingElements.filter((e) => e && !e.isDeleted);
  if (liveExisting.length > 0) {
    let maxRight = -Infinity;
    let topY = Infinity;
    for (const el of liveExisting) {
      const x = Number(el.x) || 0;
      const y = Number(el.y) || 0;
      const w = Math.max(0, Number(el.width) || 0);
      if (x + w > maxRight) maxRight = x + w;
      if (y < topY) topY = y;
    }
    if (Number.isFinite(maxRight)) targetOriginX = Math.round(maxRight + 72);
    if (Number.isFinite(topY)) targetOriginY = Math.round(topY);
  }

  const dx = targetOriginX - minX;
  const dy = targetOriginY - minY;
  const stamp = Date.now().toString(36);
  const idMap = new Map<string, string>();
  const groupMap = new Map<string, string>();

  sourceEls.forEach((el, idx) => {
    const oldId = typeof el.id === 'string' && el.id ? el.id : `el-${idx}`;
    idMap.set(oldId, `st-${stamp}-${idx}-${Math.random().toString(36).slice(2, 6)}`);
    if (Array.isArray(el.groupIds)) {
      for (const gid of el.groupIds) {
        if (typeof gid === 'string' && gid && !groupMap.has(gid)) {
          groupMap.set(gid, `stg-${stamp}-${groupMap.size}`);
        }
      }
    }
  });

  const nowTs = Date.now();
  return sourceEls.map((el, idx) => {
    const oldId = typeof el.id === 'string' && el.id ? el.id : `el-${idx}`;
    const newId = idMap.get(oldId)!;
    const cloned: Record<string, unknown> = {
      ...JSON.parse(JSON.stringify(el)),
      id: newId,
      x: Math.round(((Number(el.x) || 0) + dx) * 100) / 100,
      y: Math.round(((Number(el.y) || 0) + dy) * 100) / 100,
      version: ((Number(el.version) || 1) + 1),
      versionNonce: Math.floor(Math.random() * 1_000_000_000),
      updated: nowTs,
      isDeleted: false,
    };
    if (typeof el.containerId === 'string' && idMap.has(el.containerId)) {
      cloned.containerId = idMap.get(el.containerId);
    }
    if (Array.isArray(el.boundElements)) {
      cloned.boundElements = el.boundElements
        .map((b) => {
          if (!b || typeof b !== 'object') return null;
          const bRec = b as { id?: string; type?: string };
          const mapped = bRec.id ? idMap.get(bRec.id) : undefined;
          return mapped ? { ...bRec, id: mapped } : null;
        })
        .filter(Boolean);
    }
    if (Array.isArray(el.groupIds)) {
      cloned.groupIds = el.groupIds
        .map((g) => (typeof g === 'string' ? groupMap.get(g) || g : null))
        .filter(Boolean);
    }
    return cloned;
  });
}

/**
 * Serializes currently selected Stage 2 Excalidraw elements (plus any bound text children)
 * into a standard Excalidraw v2 `.excalidrawlib` JSON payload normalized to `(0, 0)`.
 */
export function buildExcalidrawLibFromSelectedElements(
  elements: ReadonlyArray<Record<string, unknown>>,
  selectedIds: readonly string[],
  stencilName: string
): string {
  const pickedSet = new Set(selectedIds.filter(Boolean));
  if (pickedSet.size === 0) return '';

  // Automatically include bound text children whose `containerId` is selected
  for (const el of elements) {
    if (!el || el.isDeleted) continue;
    if (
      typeof el.containerId === 'string' &&
      pickedSet.has(el.containerId) &&
      typeof el.id === 'string'
    ) {
      pickedSet.add(el.id);
    }
  }

  const chosen = elements.filter(
    (el) => el && !el.isDeleted && typeof el.id === 'string' && pickedSet.has(el.id)
  );
  if (chosen.length === 0) return '';

  let minX = Infinity;
  let minY = Infinity;
  for (const el of chosen) {
    const x = Number(el.x);
    const y = Number(el.y);
    if (Number.isFinite(x) && x < minX) minX = x;
    if (Number.isFinite(y) && y < minY) minY = y;
  }
  if (!Number.isFinite(minX)) minX = 0;
  if (!Number.isFinite(minY)) minY = 0;

  const normalized = chosen.map((el) => ({
    ...JSON.parse(JSON.stringify(el)),
    x: Math.round(((Number(el.x) || 0) - minX) * 100) / 100,
    y: Math.round(((Number(el.y) || 0) - minY) * 100) / 100,
    isDeleted: false,
  }));

  return JSON.stringify(
    {
      type: 'excalidrawlib',
      version: 2,
      source: 'HiDesign',
      libraryItems: [
        {
          id: `stencil-${Date.now().toString(36)}`,
          status: 'published',
          name: (stencilName || 'Wireframe Stencil').trim().slice(0, 64),
          created: Date.now(),
          elements: normalized,
        },
      ],
    },
    null,
    2
  );
}
