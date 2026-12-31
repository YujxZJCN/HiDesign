import type {
  ArtifactVersionRecord,
  ProductGraph,
  ProjectRecord,
  PrototypeArchitecture,
  PrototypeConfig,
  PrototypeViewState,
  ScreenSpec,
  VersionActorInfo,
} from './index';
import { lintPrototypeAntiSlop, type AntiSlopFinding } from './antiSlopLint';
import type { UiLocale } from './i18n';
import {
  extractExpandedComponentStamps,
  extractResourceLockCandidateUris,
} from './resourceLibrary';
import { resolveWireframeConfig } from './wireframeConfig';

const EXTERNAL_OR_NON_PAGE_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const FORBIDDEN_PATH_CHARS_RE = /[\0<>:"|\\?*\r\n]/;

/**
 * Safely normalizes an HTML screen file path (e.g. `./detail.html?id=1#top` -> `detail.html`).
 * Rejects path traversal (`..`), external URLs, and non-HTML extensions.
 */
export function normalizeScreenFilePath(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('#') || cleaned.startsWith('?')) return null;
  if (EXTERNAL_OR_NON_PAGE_RE.test(cleaned)) return null;

  // Strip hash and query string
  const hashIdx = cleaned.indexOf('#');
  if (hashIdx >= 0) cleaned = cleaned.slice(0, hashIdx);
  const queryIdx = cleaned.indexOf('?');
  if (queryIdx >= 0) cleaned = cleaned.slice(0, queryIdx);
  cleaned = cleaned.trim();
  if (!cleaned) return null;

  // Strip leading ./ and /
  while (cleaned.startsWith('./') || cleaned.startsWith('/')) {
    cleaned = cleaned.startsWith('./') ? cleaned.slice(2) : cleaned.slice(1);
  }
  if (!cleaned || FORBIDDEN_PATH_CHARS_RE.test(cleaned)) return null;

  // Reject path traversal
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) {
    return null;
  }
  cleaned = segments.join('/');

  // Normalize extension
  if (/\.htm$/i.test(cleaned)) {
    cleaned = `${cleaned.slice(0, -4)}.html`;
  } else if (/\.html$/i.test(cleaned)) {
    cleaned = `${cleaned.slice(0, -5)}.html`;
  } else if (/\.[a-z0-9]{1,8}$/i.test(cleaned)) {
    // Non-HTML asset extension (e.g. .css, .js, .png, .pdf)
    return null;
  } else {
    cleaned = `${cleaned}.html`;
  }

  return cleaned;
}

export interface ParsedNavTarget {
  filePath: string | null;
  query: string;
  hash: string;
  raw: string;
}

/**
 * Parses a prototype link target (from `data-nav-target` or `<a href="...">`), preserving
 * `?query` and `#hash` for cross-page runtime navigation while normalizing the target HTML file path.
 */
export function parseNavTarget(raw: string | null | undefined): ParsedNavTarget {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input || input.startsWith('#') || EXTERNAL_OR_NON_PAGE_RE.test(input)) {
    return { filePath: null, query: '', hash: input.startsWith('#') ? input : '', raw: input };
  }

  let pathAndQuery = input;
  let hash = '';
  const hashIdx = pathAndQuery.indexOf('#');
  if (hashIdx >= 0) {
    hash = pathAndQuery.slice(hashIdx);
    pathAndQuery = pathAndQuery.slice(0, hashIdx);
  }

  let query = '';
  const queryIdx = pathAndQuery.indexOf('?');
  if (queryIdx >= 0) {
    query = pathAndQuery.slice(queryIdx);
    pathAndQuery = pathAndQuery.slice(0, queryIdx);
  }

  const filePath = normalizeScreenFilePath(pathAndQuery);
  return { filePath, query, hash, raw: input };
}

const ZH_SCREEN_SLUG_MAP: ReadonlyArray<[RegExp, string]> = [
  [/首页|主页|概览页|欢迎/, 'home'],
  [/仪表盘|工作台|总览|看板|数据板/, 'dashboard'],
  [/列表|目录|全部|广场|发现|浏览/, 'list'],
  [/详情|明细|查看|单页/, 'detail'],
  [/设置|偏好|配置|系统/, 'settings'],
  [/登录|注册|认证|账号/, 'login'],
  [/个人中心|我的|主页资料|档案/, 'profile'],
  [/订单|交易|账单/, 'orders'],
  [/结账|支付|收银/, 'checkout'],
  [/购物车|购物袋/, 'cart'],
  [/搜索|检索|筛选/, 'search'],
  [/消息|通知|收件箱/, 'inbox'],
  [/聊天|对话|会话|客服/, 'chat'],
  [/团队|成员|权限|协作/, 'team'],
  [/定价|套餐|会员|计费/, 'pricing'],
  [/帮助|文档|指南|问答/, 'help'],
  [/分析|报表|统计|趋势/, 'analytics'],
  [/编辑|创作|新建|发布/, 'editor'],
  [/任务|审批|待办|流程/, 'tasks'],
  [/日历|日程|排期|预约/, 'calendar'],
  [/项目|作品|案例/, 'projects'],
];

/**
 * Generates a readable, unique ASCII `.html` filename from a Chinese or English screen title.
 * When the project currently has no files, always defaults to `index.html`.
 */
export function generateSafeScreenFilePath(
  title: string,
  existingFiles: Record<string, string> | string[]
): string {
  const existingKeys = Array.isArray(existingFiles) ? existingFiles : Object.keys(existingFiles || {});
  if (existingKeys.length === 0) {
    return 'index.html';
  }
  const existingLower = new Set(existingKeys.map((k) => k.toLowerCase()));
  const trimmed = (title || '').trim();

  let base = trimmed
    .toLowerCase()
    .replace(/\.html?$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

  if (!base) {
    for (const [pattern, slug] of ZH_SCREEN_SLUG_MAP) {
      if (pattern.test(trimmed)) {
        base = slug;
        break;
      }
    }
  }

  if (!base) {
    base = `page-${existingKeys.length + 1}`;
  }

  let candidate = `${base}.html`;
  let suffix = 2;
  while (existingLower.has(candidate.toLowerCase())) {
    candidate = `${base}-${suffix}.html`;
    suffix += 1;
  }
  return candidate;
}

export function extractHtmlTitle(html: string | undefined): string | null {
  if (!html) return null;
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return null;
  const decoded = m[1]
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!decoded || /^(?:document|untitled|new page)$/i.test(decoded)) return null;
  return decoded.slice(0, 60);
}

export function resolveEntryScreenFilePath(
  project: Pick<ProjectRecord, 'files' | 'productGraph' | 'activeScreenFilePath' | 'listSummaryOnly'>
): string {
  const files = project.files || {};
  const configured = project.productGraph?.prototypeConfig?.entryFilePath;
  if (project.listSummaryOnly) {
    const screenSet = new Set(
      (project.productGraph?.screens || []).map((s) => s.filePath).filter(Boolean)
    );
    if (configured) {
      if (configured in files || screenSet.has(configured)) return configured;
      const normConfigured = normalizeScreenFilePath(configured);
      if (normConfigured && (normConfigured in files || screenSet.has(normConfigured))) {
        return normConfigured;
      }
    }
    if ('index.html' in files || screenSet.has('index.html')) {
      return 'index.html';
    }
    const firstListed = (project.productGraph?.screens || []).find((s) => Boolean(s.filePath));
    if (firstListed) {
      return firstListed.filePath;
    }
  }
  if (configured) {
    if (configured in files) {
      return configured;
    }
    const normConfigured = normalizeScreenFilePath(configured);
    if (normConfigured && normConfigured in files) {
      return normConfigured;
    }
  }
  if ('index.html' in files) {
    return 'index.html';
  }
  const firstScreen = (project.productGraph?.screens || []).find((s) => s.filePath in files);
  if (firstScreen) {
    return firstScreen.filePath;
  }
  const firstFile = Object.keys(files)[0];
  return firstFile || 'index.html';
}

export function normalizePrototypeArchitecture(raw: unknown): PrototypeArchitecture {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'single-spa' || val === 'single' || val === 'spa' || val === 'single-page') {
    return 'single-spa';
  }
  if (val === 'multi-page' || val === 'multi' || val === 'multi-flow' || val === 'multipage') {
    return 'multi-page';
  }
  return 'auto';
}

export function resolveEffectivePrototypeArchitecture(
  productGraph: Pick<ProductGraph, 'prototypeConfig' | 'wireframeConfig'> & {
    wireframeTemplateSlug?: string;
  },
  sketchScreenCount = 0
): Exclude<PrototypeArchitecture, 'auto'> | 'auto' {
  const explicit = normalizePrototypeArchitecture(productGraph.prototypeConfig?.architecture);
  if (explicit === 'single-spa' || explicit === 'multi-page') {
    return explicit;
  }
  const resolvedLayout = resolveWireframeConfig(
    productGraph.wireframeTemplateSlug || 'wireframe-sketch',
    productGraph.wireframeConfig
  ).effectiveLayout;
  if (resolvedLayout === 'multi-flow') {
    return 'multi-page';
  }
  if (resolvedLayout === 'single') {
    return 'single-spa';
  }
  if (sketchScreenCount >= 2) {
    return 'multi-page';
  }
  if (sketchScreenCount === 1) {
    return 'single-spa';
  }
  return 'auto';
}

/**
 * Single source of truth normalizing a project's `productGraph.screens`, `activeScreenFilePath`,
 * and `prototypeConfig` against actual `project.files`.
 * Eliminates orphan screens, missing ScreenSpecs, stale `entryFilePath`, and invalid `activeScreenFilePath` blank canvases.
 * Returns the original object reference when already clean.
 */
export function normalizeProjectScreens<
  T extends Pick<ProjectRecord, 'files' | 'activeScreenFilePath' | 'productGraph' | 'listSummaryOnly'>,
>(project: T): T {
  if (project.listSummaryOnly) {
    const nextActive =
      project.activeScreenFilePath || resolveEntryScreenFilePath(project) || 'index.html';
    if (nextActive === project.activeScreenFilePath) {
      return project;
    }
    return {
      ...project,
      activeScreenFilePath: nextActive,
    };
  }

  const files = project.files || {};
  const fileKeys = Object.keys(files);
  const existingScreens = project.productGraph?.screens || [];
  const rawConfig = project.productGraph?.prototypeConfig;

  if (fileKeys.length === 0) {
    let changed = false;
    const nextScreens = existingScreens.length > 0 ? [] : existingScreens;
    if (nextScreens !== existingScreens) changed = true;
    const nextActive = project.activeScreenFilePath || 'index.html';
    if (nextActive !== project.activeScreenFilePath) changed = true;
    let nextPrototypeConfig: PrototypeConfig | undefined = rawConfig;
    let configChanged = false;
    if (rawConfig) {
      const normArch = normalizePrototypeArchitecture(rawConfig.architecture);
      if (rawConfig.entryFilePath !== undefined || rawConfig.architecture !== normArch) {
        nextPrototypeConfig = {
          architecture: normArch,
          ...(typeof rawConfig.allowExternalAssets === 'boolean'
            ? { allowExternalAssets: rawConfig.allowExternalAssets }
            : {}),
        };
        configChanged = true;
        changed = true;
      }
    }
    if (!changed) return project;
    return {
      ...project,
      activeScreenFilePath: nextActive,
      productGraph: {
        ...project.productGraph,
        screens: nextScreens,
        ...(configChanged ? { prototypeConfig: nextPrototypeConfig } : {}),
      },
    };
  }

  const fileSet = new Set(fileKeys);
  const seen = new Set<string>();
  const nextScreens: ScreenSpec[] = [];
  let screensChanged = false;

  for (const scr of existingScreens) {
    if (!scr.filePath || !fileSet.has(scr.filePath) || seen.has(scr.filePath)) {
      screensChanged = true;
      continue;
    }
    seen.add(scr.filePath);
    nextScreens.push(scr);
  }

  for (const fp of fileKeys) {
    if (seen.has(fp)) continue;
    seen.add(fp);
    screensChanged = true;
    const fallbackTitle = extractHtmlTitle(files[fp]) || fp.replace(/\.html$/i, '');
    const code = String(nextScreens.length + 1).padStart(2, '0');
    nextScreens.push({
      id: `scr-${fp.replace(/[^a-z0-9]/gi, '-')}`,
      code,
      title: fallbackTitle,
      route: `/${fp.replace(/\.html$/i, '')}`,
      filePath: fp,
      purpose: '',
    });
  }

  // Ensure valid sequential codes only if screens mutated or any code is missing
  const normalizedScreens = nextScreens.map((scr, idx) => {
    const expectedCode = String(idx + 1).padStart(2, '0');
    if (screensChanged || !scr.code) {
      if (scr.code !== expectedCode) {
        screensChanged = true;
        return { ...scr, code: expectedCode };
      }
    }
    return scr;
  });

  const configuredEntry = rawConfig?.entryFilePath;
  let nextPrototypeConfig = rawConfig;
  let configChanged = false;
  if (rawConfig) {
    const normArch = normalizePrototypeArchitecture(rawConfig.architecture);
    const trimmedEntry = typeof configuredEntry === 'string' ? configuredEntry.trim() : '';
    const normEntry = trimmedEntry
      ? fileSet.has(trimmedEntry)
        ? trimmedEntry
        : normalizeScreenFilePath(trimmedEntry) || trimmedEntry
      : '';
    const entryPresent = Boolean(normEntry && fileSet.has(normEntry));
    const entryEmptyString = configuredEntry !== undefined && !trimmedEntry;
    const entryInvalid = Boolean(trimmedEntry && !entryPresent);
    const entryNormalized = Boolean(entryPresent && normEntry !== configuredEntry);
    if (entryInvalid || entryEmptyString || entryNormalized || rawConfig.architecture !== normArch) {
      const fallbackEntry = fileSet.has('index.html')
        ? 'index.html'
        : normalizedScreens[0]?.filePath || fileKeys[0];
      nextPrototypeConfig = {
        architecture: normArch,
        ...(entryInvalid
          ? { entryFilePath: fallbackEntry }
          : entryPresent
            ? { entryFilePath: normEntry }
            : {}),
        ...(typeof rawConfig.allowExternalAssets === 'boolean'
          ? { allowExternalAssets: rawConfig.allowExternalAssets }
          : {}),
      };
      configChanged = true;
    }
  }

  const nextActive =
    project.activeScreenFilePath && fileSet.has(project.activeScreenFilePath)
      ? project.activeScreenFilePath
      : resolveEntryScreenFilePath({
          files,
          activeScreenFilePath: project.activeScreenFilePath,
          productGraph: {
            ...project.productGraph,
            screens: normalizedScreens,
            ...(nextPrototypeConfig ? { prototypeConfig: nextPrototypeConfig } : {}),
          },
        });
  const activeChanged = nextActive !== project.activeScreenFilePath;

  if (!screensChanged && !configChanged && !activeChanged) {
    return project;
  }

  return {
    ...project,
    activeScreenFilePath: nextActive,
    productGraph: {
      ...project.productGraph,
      screens: screensChanged ? normalizedScreens : existingScreens,
      ...(configChanged ? { prototypeConfig: nextPrototypeConfig } : {}),
    },
  };
}

export interface ScreenLinkReference {
  fromFilePath: string;
  targetFilePath: string;
  rawTarget: string;
  source: 'data-nav-target' | 'anchor-href' | 'form-action' | 'hidesign-nav-go';
  broken: boolean;
}

export interface PrototypeLinkScanResult {
  links: ScreenLinkReference[];
  brokenLinks: ScreenLinkReference[];
  incomingByFile: Record<string, string[]>;
  outgoingByFile: Record<string, string[]>;
}

/**
 * Statically scans all HTML screens for `data-nav-target="..."`, `<a href="*.html...">`,
 * `<form action="*.html...">` / `formaction="*.html..."`, and `HiDesignNav.go('...')` links,
 * returning outgoing/incoming references and deduplicated broken links.
 */
export function scanPrototypeScreenLinks(files: Record<string, string>): PrototypeLinkScanResult {
  const existingKeys = new Set(Object.keys(files || {}));
  const links: ScreenLinkReference[] = [];
  const brokenSeen = new Set<string>();
  const brokenLinks: ScreenLinkReference[] = [];
  const incomingSets: Record<string, Set<string>> = {};
  const outgoingSets: Record<string, Set<string>> = {};

  for (const fp of existingKeys) {
    incomingSets[fp] = new Set();
    outgoingSets[fp] = new Set();
  }

  const recordLink = (
    fromFilePath: string,
    rawTarget: string,
    source: ScreenLinkReference['source']
  ) => {
    const parsed = parseNavTarget(rawTarget);
    if (!parsed.filePath) return;
    // For `<a href="...">` and `<form action="...">`, ignore non-html paths unless explicit `.html` / `.htm`
    if (
      (source === 'anchor-href' || source === 'form-action') &&
      !/\.html?(?:[?#]|$)/i.test(rawTarget.trim())
    ) {
      return;
    }
    const targetFilePath = parsed.filePath;
    const broken = !existingKeys.has(targetFilePath);
    const ref: ScreenLinkReference = {
      fromFilePath,
      targetFilePath,
      rawTarget: parsed.raw,
      source,
      broken,
    };
    links.push(ref);
    if (outgoingSets[fromFilePath]) {
      outgoingSets[fromFilePath].add(targetFilePath);
    }
    if (!broken && targetFilePath !== fromFilePath && incomingSets[targetFilePath]) {
      incomingSets[targetFilePath].add(fromFilePath);
    }
    if (broken) {
      const dedupKey = `${fromFilePath}::${targetFilePath}`;
      if (!brokenSeen.has(dedupKey)) {
        brokenSeen.add(dedupKey);
        brokenLinks.push(ref);
      }
    }
  };

  for (const [fromFilePath, rawHtml] of Object.entries(files || {})) {
    const html = typeof rawHtml === 'string' ? rawHtml : '';
    if (!html) continue;

    const htmlNoStyle = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

    const navAttrRe = /\bdata-nav-target\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    let m: RegExpExecArray | null;
    while ((m = navAttrRe.exec(htmlNoStyle)) !== null) {
      const rawTarget = (m[1] ?? m[2] ?? '').trim();
      if (rawTarget) recordLink(fromFilePath, rawTarget, 'data-nav-target');
    }

    const anchorRe = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
    while ((m = anchorRe.exec(htmlNoStyle)) !== null) {
      const rawHref = (m[1] ?? m[2] ?? '').trim();
      if (rawHref) recordLink(fromFilePath, rawHref, 'anchor-href');
    }

    const formActionRe = /<form\b[^>]*?\baction\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
    while ((m = formActionRe.exec(htmlNoStyle)) !== null) {
      const rawAction = (m[1] ?? m[2] ?? '').trim();
      if (rawAction) recordLink(fromFilePath, rawAction, 'form-action');
    }

    const submitterFormActionRe =
      /<(?:button|input)\b[^>]*?\bformaction\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
    while ((m = submitterFormActionRe.exec(htmlNoStyle)) !== null) {
      const rawFormAction = (m[1] ?? m[2] ?? '').trim();
      if (rawFormAction) recordLink(fromFilePath, rawFormAction, 'form-action');
    }

    const navGoRe =
      /\bHiDesignNav(?:\?\.|\.)go(?:\?\.)?\s*\(\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)(`|\$\{))/g;
    while ((m = navGoRe.exec(htmlNoStyle)) !== null) {
      const tplPrefix = m[3];
      const tplTail = m[4];
      if (tplPrefix !== undefined && tplTail === '${' && !/[?#]/.test(tplPrefix)) {
        continue;
      }
      const rawGoTarget = (m[1] ?? m[2] ?? tplPrefix ?? '').trim();
      if (rawGoTarget) recordLink(fromFilePath, rawGoTarget, 'hidesign-nav-go');
    }
  }

  const incomingByFile: Record<string, string[]> = {};
  const outgoingByFile: Record<string, string[]> = {};
  for (const fp of existingKeys) {
    incomingByFile[fp] = Array.from(incomingSets[fp]);
    outgoingByFile[fp] = Array.from(outgoingSets[fp]);
  }

  return { links, brokenLinks, incomingByFile, outgoingByFile };
}

/**
 * Rewrites `data-nav-target`, `<a href="...">`, `<form action="...">` / `formaction="..."`,
 * and `HiDesignNav.go(...)` references pointing to `oldFilePath` inside an HTML document
 * to point to `newFilePath`, preserving `?query` & `#hash`.
 */
export function rewriteHtmlScreenLinks(
  html: string,
  oldFilePath: string,
  newFilePath: string
): { html: string; count: number } {
  if (!html || oldFilePath === newFilePath) return { html, count: 0 };
  let count = 0;

  const replaceTargetValue = (rawVal: string): string | null => {
    const parsed = parseNavTarget(rawVal);
    if (parsed.filePath !== oldFilePath) return null;
    count += 1;
    const prefix = rawVal.trim().startsWith('./') ? './' : '';
    return `${prefix}${newFilePath}${parsed.query}${parsed.hash}`;
  };

  let next = html.replace(
    /(\bdata-nav-target\s*=\s*)(["'])([^"']*)\2/gi,
    (full, pre: string, quote: string, val: string) => {
      const replaced = replaceTargetValue(val);
      return replaced ? `${pre}${quote}${replaced}${quote}` : full;
    }
  );

  next = next.replace(
    /(<a\b[^>]*?\bhref\s*=\s*)(["'])([^"']*)\2/gi,
    (full, pre: string, quote: string, val: string) => {
      if (!/\.html?(?:[?#]|$)/i.test(val.trim())) return full;
      const replaced = replaceTargetValue(val);
      return replaced ? `${pre}${quote}${replaced}${quote}` : full;
    }
  );

  next = next.replace(
    /(<form\b[^>]*?\baction\s*=\s*)(["'])([^"']*)\2/gi,
    (full, pre: string, quote: string, val: string) => {
      if (!/\.html?(?:[?#]|$)/i.test(val.trim())) return full;
      const replaced = replaceTargetValue(val);
      return replaced ? `${pre}${quote}${replaced}${quote}` : full;
    }
  );

  next = next.replace(
    /(<(?:button|input)\b[^>]*?\bformaction\s*=\s*)(["'])([^"']*)\2/gi,
    (full, pre: string, quote: string, val: string) => {
      if (!/\.html?(?:[?#]|$)/i.test(val.trim())) return full;
      const replaced = replaceTargetValue(val);
      return replaced ? `${pre}${quote}${replaced}${quote}` : full;
    }
  );

  next = next.replace(
    /(\bHiDesignNav(?:\?\.|\.)go(?:\?\.)?\s*\(\s*)(["'])([^"']*)\2/g,
    (full, pre: string, quote: string, val: string) => {
      const replaced = replaceTargetValue(val);
      return replaced ? `${pre}${quote}${replaced}${quote}` : full;
    }
  );

  next = next.replace(
    /(\bHiDesignNav(?:\?\.|\.)go(?:\?\.)?\s*\(\s*`)([^`$]+)(`|\$\{)/g,
    (full, pre: string, val: string, tail: string) => {
      if (tail === '${' && !/[?#]/.test(val)) return full;
      const replaced = replaceTargetValue(val);
      return replaced ? `${pre}${replaced}${tail}` : full;
    }
  );

  return { html: next, count };
}

/**
 * Renames a prototype screen's display title and/or HTML filename, atomically rewriting
 * all cross-page links (`data-nav-target` / `<a href>` / `HiDesignNav.go`), comments,
 * critiques, versions, `activeVersionByKey`, `activeScreenFilePath`, and `prototypeConfig.entryFilePath`.
 */
export function rewriteScreenReferencesInProject(
  project: ProjectRecord,
  oldFilePath: string,
  opts: { newFilePath?: string; newTitle?: string; newPurpose?: string }
): {
  project: ProjectRecord;
  changed: boolean;
  rewrittenLinksCount: number;
  resolvedFilePath: string;
  error?: string;
} {
  const normalized = normalizeProjectScreens(project);
  if (!(oldFilePath in normalized.files)) {
    return {
      project: normalized,
      changed: false,
      rewrittenLinksCount: 0,
      resolvedFilePath: oldFilePath,
      error: `页面 ${oldFilePath} 不存在`,
    };
  }

  let targetFilePath = oldFilePath;
  if (opts.newFilePath !== undefined && opts.newFilePath.trim()) {
    const parsed = normalizeScreenFilePath(opts.newFilePath);
    if (!parsed) {
      return {
        project: normalized,
        changed: false,
        rewrittenLinksCount: 0,
        resolvedFilePath: oldFilePath,
        error: `无效的页面文件名：${opts.newFilePath}`,
      };
    }
    if (parsed !== oldFilePath && parsed in normalized.files) {
      return {
        project: normalized,
        changed: false,
        rewrittenLinksCount: 0,
        resolvedFilePath: oldFilePath,
        error: `文件名 ${parsed} 已存在`,
      };
    }
    targetFilePath = parsed;
  }

  const trimmedTitle = opts.newTitle?.trim();
  const fileRenamed = targetFilePath !== oldFilePath;
  let rewrittenLinksCount = 0;

  const nextFiles: Record<string, string> = {};
  for (const [fp, content] of Object.entries(normalized.files)) {
    const outKey = fp === oldFilePath ? targetFilePath : fp;
    if (fileRenamed) {
      const res = rewriteHtmlScreenLinks(content, oldFilePath, targetFilePath);
      rewrittenLinksCount += res.count;
      nextFiles[outKey] = res.html;
    } else {
      nextFiles[outKey] = content;
    }
  }

  let screenChanged = false;
  const nextScreens = normalized.productGraph.screens.map((scr) => {
    if (scr.filePath !== oldFilePath) return scr;
    const nextTitle = trimmedTitle || scr.title;
    const nextPurpose = opts.newPurpose !== undefined ? opts.newPurpose : scr.purpose;
    const nextRoute = fileRenamed ? `/${targetFilePath.replace(/\.html$/i, '')}` : scr.route;
    if (
      nextTitle === scr.title &&
      targetFilePath === scr.filePath &&
      nextPurpose === scr.purpose &&
      nextRoute === scr.route
    ) {
      return scr;
    }
    screenChanged = true;
    return {
      ...scr,
      title: nextTitle,
      filePath: targetFilePath,
      route: nextRoute,
      purpose: nextPurpose,
    };
  });

  if (!fileRenamed && !screenChanged) {
    return {
      project: normalized,
      changed: false,
      rewrittenLinksCount: 0,
      resolvedFilePath: oldFilePath,
    };
  }

  const nextComments = fileRenamed
    ? normalized.comments.map((c) =>
        c.filePath === oldFilePath ? { ...c, filePath: targetFilePath } : c
      )
    : normalized.comments;

  const nextCritiques = fileRenamed
    ? normalized.critiques.map((c) =>
        c.filePath === oldFilePath ? { ...c, filePath: targetFilePath } : c
      )
    : normalized.critiques;

  const nextVersions = fileRenamed
    ? normalized.versions.map((v) =>
        v.kind === 'prototype_html' && v.filePath === oldFilePath
          ? { ...v, filePath: targetFilePath }
          : v
      )
    : normalized.versions;

  let nextActiveVersionByKey = normalized.activeVersionByKey;
  if (fileRenamed && normalized.activeVersionByKey && oldFilePath in normalized.activeVersionByKey) {
    nextActiveVersionByKey = { ...normalized.activeVersionByKey };
    nextActiveVersionByKey[targetFilePath] = nextActiveVersionByKey[oldFilePath];
    delete nextActiveVersionByKey[oldFilePath];
  }

  let nextPrototypeConfig = normalized.productGraph.prototypeConfig;
  if (fileRenamed && nextPrototypeConfig?.entryFilePath === oldFilePath) {
    nextPrototypeConfig = {
      ...nextPrototypeConfig,
      entryFilePath: targetFilePath,
    };
  }

  const nextProject = normalizeProjectScreens({
    ...normalized,
    files: nextFiles,
    activeScreenFilePath:
      fileRenamed && normalized.activeScreenFilePath === oldFilePath
        ? targetFilePath
        : normalized.activeScreenFilePath,
    comments: nextComments,
    critiques: nextCritiques,
    versions: nextVersions,
    ...(nextActiveVersionByKey !== undefined
      ? { activeVersionByKey: nextActiveVersionByKey }
      : {}),
    productGraph: {
      ...normalized.productGraph,
      screens: nextScreens,
      ...(nextPrototypeConfig ? { prototypeConfig: nextPrototypeConfig } : {}),
    },
  });

  return {
    project: nextProject,
    changed: true,
    rewrittenLinksCount,
    resolvedFilePath: targetFilePath,
  };
}

/**
 * Deletes a prototype screen cleanly, automatically preserving an unarchived backup snapshot
 * in `versions` when needed for lossless recovery, and removing orphaned comments, screen-scoped
 * critiques, and `activeVersionByKey` entries so ghost comment badges never linger.
 */
export function deleteScreenFromProject(
  project: ProjectRecord,
  filePath: string,
  opts?: { allowDeleteLast?: boolean; actor?: VersionActorInfo; locale?: UiLocale }
): {
  project: ProjectRecord;
  deleted: boolean;
  removedCommentsCount: number;
  createdBackupSnapshot?: boolean;
  error?: string;
} {
  const normalized = normalizeProjectScreens(project);
  const fileKeys = Object.keys(normalized.files);
  if (!(filePath in normalized.files)) {
    return {
      project: normalized,
      deleted: false,
      removedCommentsCount: 0,
      error: `页面 ${filePath} 不存在`,
    };
  }
  if (fileKeys.length <= 1 && !opts?.allowDeleteLast) {
    return {
      project: normalized,
      deleted: false,
      removedCommentsCount: 0,
      error: '至少保留一个原型页面，无法删除最后一个页面',
    };
  }

  // Auto-backup deleted screen's live HTML if it differs from both its active head and latest snapshot
  const existingHtml = normalized.files[filePath] || '';
  const existingScreen = normalized.productGraph.screens.find((s) => s.filePath === filePath);
  let nextVersions = normalized.versions || [];
  let createdBackupSnapshot = false;
  if (existingHtml.trim()) {
    const activeVerId = normalized.activeVersionByKey?.[filePath];
    const activeVer = activeVerId
      ? nextVersions.find(
          (v) => v.id === activeVerId && v.kind === 'prototype_html' && v.filePath === filePath
        )
      : undefined;
    let latestSameFile: ArtifactVersionRecord | undefined;
    for (let i = nextVersions.length - 1; i >= 0; i -= 1) {
      const v = nextVersions[i];
      if (v.kind === 'prototype_html' && v.filePath === filePath) {
        latestSameFile = v;
        break;
      }
    }
    const alreadyArchived =
      (activeVer && activeVer.content === existingHtml) ||
      (latestSameFile && latestSameFile.content === existingHtml);
    if (!alreadyArchived) {
      const titleHint = existingScreen?.title?.trim();
      const labelTarget =
        titleHint && titleHint !== filePath.replace(/\.html$/i, '')
          ? `${titleHint} · ${filePath}`
          : filePath;
      const actorName = opts?.actor?.userName?.trim().slice(0, 80);
      const existingLock: Record<string, string> = {};
      if (normalized.resourceLock) {
        const candidateSet = new Set(extractResourceLockCandidateUris(existingHtml));
        for (const [k, v] of Object.entries(normalized.resourceLock)) {
          if ((candidateSet.has(k) || existingHtml.includes(k)) && typeof v === 'string' && v) {
            existingLock[k] = v;
          }
        }
      }
      for (const stamp of extractExpandedComponentStamps(existingHtml)) {
        existingLock[stamp.uri] = stamp.sha256;
      }
      nextVersions = [
        ...nextVersions,
        {
          id: `ver-bak-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          projectId: normalized.id,
          parentVersionId: activeVer?.id ?? latestSameFile?.id ?? null,
          branchName: 'backup',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath,
          label:
            opts?.locale === 'en'
              ? `Auto-backup before screen delete (${labelTarget})`
              : `删除页面前自动备份（${labelTarget}）`,
          content: existingHtml,
          ...(Object.keys(existingLock).length > 0 ? { resourceLock: existingLock } : {}),
          createdAt: new Date().toISOString(),
          ...(opts?.actor?.userId ? { createdByUserId: opts.actor.userId } : {}),
          ...(actorName ? { createdByName: actorName } : {}),
          ...(opts?.actor?.role ? { createdByRole: opts.actor.role } : {}),
        },
      ];
      createdBackupSnapshot = true;
    }
  }

  const nextFiles = { ...normalized.files };
  delete nextFiles[filePath];

  const nextScreens = normalized.productGraph.screens.filter((s) => s.filePath !== filePath);
  const removedCommentsCount = normalized.comments.filter((c) => c.filePath === filePath).length;
  const nextComments = normalized.comments.filter((c) => c.filePath !== filePath);
  const nextCritiques = normalized.critiques.filter((c) => c.filePath !== filePath);

  let nextActiveVersionByKey = normalized.activeVersionByKey;
  if (normalized.activeVersionByKey && filePath in normalized.activeVersionByKey) {
    nextActiveVersionByKey = { ...normalized.activeVersionByKey };
    delete nextActiveVersionByKey[filePath];
    if (Object.keys(nextActiveVersionByKey).length === 0) {
      nextActiveVersionByKey = undefined;
    }
  }

  let nextPrototypeConfig = normalized.productGraph.prototypeConfig;
  if (nextPrototypeConfig?.entryFilePath === filePath) {
    const nextEntry =
      'index.html' in nextFiles
        ? 'index.html'
        : nextScreens[0]?.filePath || Object.keys(nextFiles)[0];
    nextPrototypeConfig = {
      ...nextPrototypeConfig,
      entryFilePath: nextEntry,
    };
  }

  const fallbackActive =
    normalized.activeScreenFilePath === filePath
      ? nextPrototypeConfig?.entryFilePath && nextPrototypeConfig.entryFilePath in nextFiles
        ? nextPrototypeConfig.entryFilePath
        : nextScreens[0]?.filePath || Object.keys(nextFiles)[0] || 'index.html'
      : normalized.activeScreenFilePath;

  const nextProject = normalizeProjectScreens({
    ...normalized,
    files: nextFiles,
    activeScreenFilePath: fallbackActive,
    comments: nextComments,
    critiques: nextCritiques,
    versions: nextVersions,
    activeVersionByKey: nextActiveVersionByKey,
    productGraph: {
      ...normalized.productGraph,
      screens: nextScreens,
      ...(nextPrototypeConfig ? { prototypeConfig: nextPrototypeConfig } : {}),
    },
  });

  return {
    project: nextProject,
    deleted: true,
    removedCommentsCount,
    createdBackupSnapshot,
  };
}

/**
 * Losslessly collapses a multi-page prototype back to a single-page SPA by keeping one
 * surviving screen (`keepFilePath` or the resolved entry screen), archiving any unarchived
 * removed screens into `versions` (`branchName: 'backup'`), cleaning up orphaned comments,
 * critiques, and `activeVersionByKey`, and setting `prototypeConfig.architecture = 'single-spa'`.
 */
export function collapseProjectToSingleScreen(
  project: ProjectRecord,
  keepFilePath?: string,
  opts?: { actor?: VersionActorInfo; locale?: UiLocale }
): {
  project: ProjectRecord;
  keptFilePath: string;
  removedFilePaths: string[];
  removedCommentsCount: number;
  backedUpCount: number;
  changed: boolean;
} {
  const normalized = normalizeProjectScreens(project);
  const fileKeys = Object.keys(normalized.files);

  if (fileKeys.length === 0) {
    const alreadySingle =
      normalized.productGraph.prototypeConfig?.architecture === 'single-spa' &&
      normalized.productGraph.prototypeConfig?.entryFilePath === undefined;
    if (alreadySingle) {
      return {
        project: normalized,
        keptFilePath: normalized.activeScreenFilePath || 'index.html',
        removedFilePaths: [],
        removedCommentsCount: 0,
        backedUpCount: 0,
        changed: false,
      };
    }
    const prevAllowExt = normalized.productGraph.prototypeConfig?.allowExternalAssets;
    const nextProject = normalizeProjectScreens({
      ...normalized,
      productGraph: {
        ...normalized.productGraph,
        prototypeConfig: {
          architecture: 'single-spa',
          ...(typeof prevAllowExt === 'boolean' ? { allowExternalAssets: prevAllowExt } : {}),
        },
      },
    });
    return {
      project: nextProject,
      keptFilePath: nextProject.activeScreenFilePath || 'index.html',
      removedFilePaths: [],
      removedCommentsCount: 0,
      backedUpCount: 0,
      changed: true,
    };
  }

  const parsedKeep = keepFilePath ? normalizeScreenFilePath(keepFilePath) || keepFilePath : null;
  const keptFilePath =
    parsedKeep && parsedKeep in normalized.files
      ? parsedKeep
      : resolveEntryScreenFilePath(normalized);

  const orderedRemovals = [
    ...normalized.productGraph.screens.map((s) => s.filePath),
    ...fileKeys,
  ].filter((fp, idx, arr) => fp !== keptFilePath && arr.indexOf(fp) === idx);

  let current = normalized;
  const removedFilePaths: string[] = [];
  let removedCommentsCount = 0;
  let backedUpCount = 0;

  for (const fp of orderedRemovals) {
    const res = deleteScreenFromProject(
      current,
      fp,
      opts?.actor || opts?.locale
        ? { ...(opts?.actor ? { actor: opts.actor } : {}), ...(opts?.locale ? { locale: opts.locale } : {}) }
        : undefined
    );
    if (res.deleted) {
      current = res.project;
      removedFilePaths.push(fp);
      removedCommentsCount += res.removedCommentsCount;
      if (res.createdBackupSnapshot) backedUpCount += 1;
    }
  }

  const configAlreadyMatches =
    current.productGraph.prototypeConfig?.architecture === 'single-spa' &&
    current.productGraph.prototypeConfig?.entryFilePath === keptFilePath;
  const activeAlreadyMatches = current.activeScreenFilePath === keptFilePath;

  if (removedFilePaths.length === 0 && configAlreadyMatches && activeAlreadyMatches) {
    return {
      project: current,
      keptFilePath,
      removedFilePaths: [],
      removedCommentsCount: 0,
      backedUpCount: 0,
      changed: false,
    };
  }

  const prevAllowExt = current.productGraph.prototypeConfig?.allowExternalAssets;
  const nextProject = normalizeProjectScreens({
    ...current,
    activeScreenFilePath: keptFilePath,
    productGraph: {
      ...current.productGraph,
      prototypeConfig: {
        architecture: 'single-spa',
        entryFilePath: keptFilePath,
        ...(typeof prevAllowExt === 'boolean' ? { allowExternalAssets: prevAllowExt } : {}),
      },
    },
  });

  return {
    project: nextProject,
    keptFilePath,
    removedFilePaths,
    removedCommentsCount,
    backedUpCount,
    changed: true,
  };
}

export interface ScreenNavHistoryEntry {
  filePath: string;
  query: string;
  hash: string;
}

export interface ScreenNavHistoryState {
  entries: ScreenNavHistoryEntry[];
  index: number;
}

/**
 * Reconciles an in-prototype cross-screen Back/Forward history stack against the current
 * `files` map and active screen:
 * - Drops deleted screens and collapses consecutive duplicate entries.
 * - When a project has <= 1 screen (empty or collapsed back to single-page SPA), resets to
 *   at most one clean entry so stale multi-page Back/Forward arrows vanish immediately even if
 *   prior multi-page visits carried `?query` or `#hash` parameters.
 * - Preserves reference identity (`prev`) when already clean.
 */
export function reconcileScreenNavHistory(
  prev: ScreenNavHistoryState,
  files: Record<string, string> | undefined,
  activeFilePath: string,
  navParams: { query: string; hash: string } = { query: '', hash: '' }
): ScreenNavHistoryState {
  const fileMap = files || {};
  const fileKeys = Object.keys(fileMap);
  if (fileKeys.length === 0 || !(activeFilePath in fileMap)) {
    return prev.entries.length === 0 && prev.index === -1 ? prev : { entries: [], index: -1 };
  }

  if (fileKeys.length === 1) {
    const single = prev.entries[0];
    if (
      prev.entries.length === 1 &&
      prev.index === 0 &&
      single.filePath === activeFilePath &&
      single.query === '' &&
      single.hash === ''
    ) {
      return prev;
    }
    return {
      entries: [{ filePath: activeFilePath, query: '', hash: '' }],
      index: 0,
    };
  }

  const valid: ScreenNavHistoryEntry[] = [];
  let remappedIdx = -1;
  for (let i = 0; i < prev.entries.length; i += 1) {
    const item = prev.entries[i];
    if (item.filePath in fileMap) {
      const prevKept = valid[valid.length - 1];
      const isConsecutiveDup =
        prevKept &&
        prevKept.filePath === item.filePath &&
        prevKept.query === item.query &&
        prevKept.hash === item.hash;
      if (!isConsecutiveDup) {
        valid.push(item);
      }
      if (i <= prev.index) remappedIdx = valid.length - 1;
    }
  }
  const current = remappedIdx >= 0 ? valid[remappedIdx] : undefined;
  if (
    current &&
    current.filePath === activeFilePath &&
    current.query === navParams.query &&
    current.hash === navParams.hash
  ) {
    if (valid.length === prev.entries.length && remappedIdx === prev.index) return prev;
    return { entries: valid, index: remappedIdx };
  }
  const trimmed = remappedIdx >= 0 ? valid.slice(0, remappedIdx + 1) : valid;
  const nextEntries = [
    ...trimmed.slice(-24),
    {
      filePath: activeFilePath,
      query: navParams.query,
      hash: navParams.hash,
    },
  ];
  return { entries: nextEntries, index: nextEntries.length - 1 };
}

/**
 * Reorders `productGraph.screens` (syncing Tab, Pages panel, Deck, and Share order) and
 * optionally updates `prototypeConfig.entryFilePath`.
 */
export function reorderProjectScreens(
  project: ProjectRecord,
  orderedFilePaths: string[],
  entryFilePath?: string
): ProjectRecord {
  const normalized = normalizeProjectScreens(project);
  const screenByPath = new Map(normalized.productGraph.screens.map((s) => [s.filePath, s]));
  const reordered: ScreenSpec[] = [];
  const seen = new Set<string>();

  for (const rawPath of orderedFilePaths) {
    const fp = normalizeScreenFilePath(rawPath) || rawPath;
    const scr = screenByPath.get(fp);
    if (scr && !seen.has(fp)) {
      seen.add(fp);
      reordered.push(scr);
    }
  }
  for (const scr of normalized.productGraph.screens) {
    if (!seen.has(scr.filePath)) {
      seen.add(scr.filePath);
      reordered.push(scr);
    }
  }

  const renumbered = reordered.map((scr, idx) => ({
    ...scr,
    code: String(idx + 1).padStart(2, '0'),
  }));

  let nextPrototypeConfig = normalized.productGraph.prototypeConfig;
  if (entryFilePath) {
    const normalizedEntry = normalizeScreenFilePath(entryFilePath) || entryFilePath;
    if (normalizedEntry in normalized.files) {
      nextPrototypeConfig = {
        architecture: nextPrototypeConfig?.architecture || 'auto',
        entryFilePath: normalizedEntry,
      };
    }
  }

  return {
    ...normalized,
    productGraph: {
      ...normalized.productGraph,
      screens: renumbered,
      ...(nextPrototypeConfig ? { prototypeConfig: nextPrototypeConfig } : {}),
    },
  };
}

export interface ProjectAntiSlopFinding extends AntiSlopFinding {
  filePath: string;
}

export interface ProjectAntiSlopAudit {
  byFile: Record<string, AntiSlopFinding[]>;
  allFindings: ProjectAntiSlopFinding[];
  p0Count: number;
  p1Count: number;
  totalCount: number;
}

/**
 * Runs deterministic Anti-Slop lint across EVERY prototype HTML file in a project.
 */
export function lintProjectAntiSlop(
  files: Record<string, string>,
  screenOrder?: string[]
): ProjectAntiSlopAudit {
  const keys = Object.keys(files || {});
  const orderedKeys = screenOrder
    ? [
        ...screenOrder.filter((fp) => fp in files),
        ...keys.filter((fp) => !screenOrder.includes(fp)),
      ]
    : keys;

  const byFile: Record<string, AntiSlopFinding[]> = {};
  const allFindings: ProjectAntiSlopFinding[] = [];
  let p0Count = 0;
  let p1Count = 0;

  for (const fp of orderedKeys) {
    const html = files[fp] || '';
    const findings = html.trim() ? lintPrototypeAntiSlop(html) : [];
    byFile[fp] = findings;
    for (const f of findings) {
      allFindings.push({ ...f, filePath: fp });
      if (f.severity === 'P0') p0Count += 1;
      else p1Count += 1;
    }
  }

  return {
    byFile,
    allFindings,
    p0Count,
    p1Count,
    totalCount: allFindings.length,
  };
}

/**
 * Extracts deduplicated, sorted local `.html` navigation targets referenced inside a single HTML
 * document via `data-nav-target`, `<a href="*.html">`, or `HiDesignNav.go(...)`.
 */
export function extractHtmlNavTargets(html: string | undefined | null): string[] {
  if (!html || typeof html !== 'string') return [];
  const targets = new Set<string>();
  const noStyleOrComments = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');

  const navAttrRe = /\bdata-nav-target\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = navAttrRe.exec(noStyleOrComments)) !== null) {
    const parsed = parseNavTarget(m[1] ?? m[2] ?? '');
    if (parsed.filePath) targets.add(parsed.filePath);
  }

  const anchorRe = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  while ((m = anchorRe.exec(noStyleOrComments)) !== null) {
    const raw = (m[1] ?? m[2] ?? '').trim();
    if (!/\.html?(?:[?#]|$)/i.test(raw)) continue;
    const parsed = parseNavTarget(raw);
    if (parsed.filePath) targets.add(parsed.filePath);
  }

  const formActionRe = /<form\b[^>]*?\baction\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  while ((m = formActionRe.exec(noStyleOrComments)) !== null) {
    const raw = (m[1] ?? m[2] ?? '').trim();
    if (!/\.html?(?:[?#]|$)/i.test(raw)) continue;
    const parsed = parseNavTarget(raw);
    if (parsed.filePath) targets.add(parsed.filePath);
  }

  const submitterFormActionRe =
    /<(?:button|input)\b[^>]*?\bformaction\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  while ((m = submitterFormActionRe.exec(noStyleOrComments)) !== null) {
    const raw = (m[1] ?? m[2] ?? '').trim();
    if (!/\.html?(?:[?#]|$)/i.test(raw)) continue;
    const parsed = parseNavTarget(raw);
    if (parsed.filePath) targets.add(parsed.filePath);
  }

  const jsNavRe =
    /\bHiDesignNav(?:\?\.|\.)go(?:\?\.)?\s*\(\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)(`|\$\{))/g;
  while ((m = jsNavRe.exec(noStyleOrComments)) !== null) {
    const tplPrefix = m[3];
    const tplTail = m[4];
    if (tplPrefix !== undefined && tplTail === '${' && !/[?#]/.test(tplPrefix)) {
      continue;
    }
    const parsed = parseNavTarget(m[1] ?? m[2] ?? tplPrefix ?? '');
    if (parsed.filePath) targets.add(parsed.filePath);
  }

  return Array.from(targets).sort();
}

export interface HtmlDeclarativeViewStateInfo {
  /** Ordered list of declarative `data-hidesign-state-view` slots found in the document */
  states: PrototypeViewState[];
  /** Effective native support per state (`populated` is always true for non-empty HTML; others true if slot or JS hook exists) */
  nativeStates: Record<PrototypeViewState, boolean>;
  /** True when the HTML registers `window.__HIDESIGN_SET_STATE__` or listens to `hidesign:statechange` */
  hasJsHook: boolean;
}

const ORDERED_VIEW_STATES: readonly PrototypeViewState[] = [
  'populated',
  'empty',
  'loading',
  'error',
];

/**
 * Statically detects declarative `data-hidesign-state-view="..."` slots and JS state hooks
 * inside a prototype HTML snapshot so Version Studio and semantic diff can inspect 4-state
 * coverage synchronously with zero iframe round-trips.
 */
export function detectHtmlDeclarativeViewStates(
  html: string | undefined | null
): HtmlDeclarativeViewStateInfo {
  if (!html || typeof html !== 'string' || !html.trim()) {
    return {
      states: [],
      nativeStates: { populated: false, empty: false, loading: false, error: false },
      hasJsHook: false,
    };
  }
  const htmlWithoutComments = html.replace(/<!--[\s\S]*?-->/g, ' ');
  const strippedMarkup = htmlWithoutComments
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');

  const found = new Set<PrototypeViewState>();
  const slotRe = /\bdata-hidesign-state-view\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = slotRe.exec(strippedMarkup)) !== null) {
    const val = (m[1] ?? m[2] ?? '').trim().toLowerCase();
    if (val === 'populated' || val === 'empty' || val === 'loading' || val === 'error') {
      found.add(val);
    }
  }

  const hasJsHook =
    /\b__HIDESIGN_SET_STATE__\b/.test(htmlWithoutComments) ||
    /['"]hidesign:statechange['"]/.test(htmlWithoutComments);

  const states = ORDERED_VIEW_STATES.filter((st) => found.has(st));
  return {
    states,
    nativeStates: {
      populated: true,
      empty: found.has('empty') || hasJsHook,
      loading: found.has('loading') || hasJsHook,
      error: found.has('error') || hasJsHook,
    },
    hasJsHook,
  };
}

/**
 * Resolves the target prototype snapshot when navigating across screens inside Version Studio:
 * 1. Coordinated batch sibling (`selectedVer.groupId` match in `groupSiblings`),
 * 2. Latest snapshot of `targetFilePath` on the SAME branch (`selectedVer.branchName`),
 * 3. Latest non-backup snapshot of `targetFilePath`,
 * 4. Latest snapshot of `targetFilePath` on any branch.
 */
export function resolveVersionPreviewTargetSnapshot<
  T extends Pick<ArtifactVersionRecord, 'kind' | 'filePath' | 'branchName' | 'groupId'>,
>(
  versions: readonly T[],
  selectedVer: T,
  groupSiblings: readonly T[],
  rawTargetFilePath: string
): { targetFilePath: string; groupMatch?: T; resolved?: T } {
  const targetFilePath = normalizeScreenFilePath(rawTargetFilePath) || rawTargetFilePath;
  const groupMatch = selectedVer.groupId
    ? groupSiblings.find((v) => v.filePath === targetFilePath)
    : undefined;
  if (groupMatch) {
    return { targetFilePath, groupMatch, resolved: groupMatch };
  }
  const currentBranch = (selectedVer.branchName || 'main').trim() || 'main';
  let latestSameBranch: T | undefined;
  let latestNonBackup: T | undefined;
  let latestAny: T | undefined;
  for (let i = versions.length - 1; i >= 0; i -= 1) {
    const v = versions[i];
    if (v.kind === 'excalidraw_scene' || v.filePath !== targetFilePath) continue;
    if (!latestAny) latestAny = v;
    const vBranch = (v.branchName || 'main').trim() || 'main';
    if (vBranch !== 'backup' && !latestNonBackup) {
      latestNonBackup = v;
    }
    if (vBranch === currentBranch) {
      latestSameBranch = v;
      break;
    }
  }
  return {
    targetFilePath,
    resolved: latestSameBranch || latestNonBackup || latestAny,
  };
}
