import type {
  ArtifactVersionRecord,
  CritiqueItemRecord,
  GenUIDecisionSurface,
  ProductGraph,
  ProjectCommentRecord,
  ProjectLifecycleStatus,
  ProjectListSummary,
  ProjectRecord,
  ProjectSummaryDescriptor,
  PrototypeConfig,
  ScreenSpec,
  StageMode,
  VersionActorInfo,
  WorkspaceRole,
} from './index';
import { TRASH_RETENTION_DAYS } from './index';
import type { UiLocale } from './i18n';
import {
  normalizeProjectWireframeCompat,
  normalizeWireframeDevice,
  normalizeWireframeLayout,
} from './wireframeConfig';
import {
  applyDesignTweaksPatch,
  type DesignTweaksPatch,
} from './prototypeTheme';
import {
  normalizeProjectScreens,
  normalizePrototypeArchitecture,
  normalizeScreenFilePath,
  rewriteHtmlScreenLinks,
} from './prototypeScreens';
import { sanitizeExcalidrawSceneJson } from './sketchSanitizer';
import {
  extractExpandedComponentStamps,
  extractReferencedResourceUris,
  extractResourceLockCandidateUris,
} from './resourceLibrary';
import {
  applySketchElementPatchesCrdt,
  areJsonValuesDeepEqual,
  mergeProductGraphThreeWay,
  mergeSketchSceneJsonCrdtWithMeta,
  threeWayMergeText,
  type SketchElementFieldPatch,
} from './collabCrdt';
import {
  areRawSketchScenesEquivalent,
  computeLegacySketchContentRev,
  computeSketchContentRev,
  countSemanticSketchElements,
  countSemanticSketchElementsFromArray,
  extractLiveSketchElements,
  isRawSketchSkeleton,
} from './sketchSemantic';

export {
  computeLegacySketchContentRev,
  computeSketchContentRev,
  countSemanticSketchElements,
  countSemanticSketchElementsFromArray,
  extractLiveSketchElements,
  isRawSketchSkeleton,
};

/**
 * Counts logical/semantic sketch elements AFTER stripping legacy synthetic metadata stamps,
 * ensuring 100% numeric parity between Stage 2, Workspace header, Chat pills, Home thumbnails,
 * Version Tree cards, and Version Visual Stage.
 */
export function countSanitizedSemanticSketchElements(
  sketchSceneJson: string | null | undefined
): number {
  if (!sketchSceneJson) return 0;
  const cleaned = sanitizeExcalidrawSceneJson(sketchSceneJson).json;
  return countSemanticSketchElements(cleaned);
}

const SKETCH_AUXILIARY_PANEL_RE =
  /(?:^|[\s·:：/|-])(?:spec|specs|annotation|annotations|redline|legend)(?:$|[\s·:：/|-])|标注说明|规格说明|交互说明|说明面板|注释面板|图例说明|便签/i;

const SKETCH_STICKY_NOTE_FILLS = new Set([
  '#fff19a',
  '#ffd9d2',
  '#fef08a',
  '#fde68a',
  '#fff3bf',
  '#ffec99',
]);

const SKETCH_SCREEN_FRAMES_CACHE_MAX = 48;
const sketchScreenFramesCache = new Map<
  string,
  Array<{ x: number; y: number; w: number; h: number }>
>();

function extractTopLevelSketchProductFrames(
  sketchSceneJson: string | null | undefined
): Array<{ x: number; y: number; w: number; h: number }> {
  if (!sketchSceneJson) return [];
  const cached = sketchScreenFramesCache.get(sketchSceneJson);
  if (cached !== undefined) {
    sketchScreenFramesCache.delete(sketchSceneJson);
    sketchScreenFramesCache.set(sketchSceneJson, cached);
    return cached;
  }
  const cacheResult = (
    frames: Array<{ x: number; y: number; w: number; h: number }>
  ): Array<{ x: number; y: number; w: number; h: number }> => {
    if (sketchScreenFramesCache.size >= SKETCH_SCREEN_FRAMES_CACHE_MAX) {
      const oldest = sketchScreenFramesCache.keys().next().value;
      if (oldest !== undefined) sketchScreenFramesCache.delete(oldest);
    }
    sketchScreenFramesCache.set(sketchSceneJson, frames);
    return frames;
  };
  const sanitizedJson = sanitizeExcalidrawSceneJson(sketchSceneJson).json;
  const live = extractLiveSketchElements(sanitizedJson);
  if (live.length === 0) return cacheResult([]);

  const boundTextByContainer = new Map<string, string>();
  const standaloneTexts: Array<{ x: number; y: number; text: string }> = [];
  for (const el of live) {
    if (String(el.type || '').toLowerCase() !== 'text') continue;
    const rawTxt = typeof el.originalText === 'string' ? el.originalText : el.text;
    const cleaned = typeof rawTxt === 'string' ? rawTxt.replace(/\s+/g, ' ').trim() : '';
    if (!cleaned) continue;
    if (el.containerId) {
      const prev = boundTextByContainer.get(el.containerId);
      boundTextByContainer.set(el.containerId, prev ? `${prev} / ${cleaned}` : cleaned);
    } else {
      standaloneTexts.push({
        x: Math.round(Number(el.x) || 0),
        y: Math.round(Number(el.y) || 0),
        text: cleaned,
      });
    }
  }

  const rects: Array<{
    idx: number;
    x: number;
    y: number;
    w: number;
    h: number;
    label: string;
    bg: string;
  }> = [];

  live.forEach((el, idx) => {
    const type = String(el.type || '').toLowerCase();
    if (type !== 'rectangle' && type !== 'frame') return;
    const rawX = Number(el.x) || 0;
    const rawY = Number(el.y) || 0;
    const rawW = Number(el.width) || 0;
    const rawH = Number(el.height) || 0;
    const x = Math.round(rawW < 0 ? rawX + rawW : rawX);
    const y = Math.round(rawH < 0 ? rawY + rawH : rawY);
    const w = Math.round(Math.abs(rawW));
    const h = Math.round(Math.abs(rawH));
    if (w >= 220 && h >= 260) {
      const frameName =
        typeof (el as Record<string, unknown>).name === 'string'
          ? String((el as Record<string, unknown>).name)
          : '';
      const label = (
        (el.id ? boundTextByContainer.get(el.id) : undefined) ||
        frameName ||
        (typeof el.label === 'string' ? el.label : el.label?.text) ||
        (typeof el.originalText === 'string' ? el.originalText : undefined) ||
        (typeof el.text === 'string' ? el.text : '') ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      const bg =
        typeof (el as Record<string, unknown>).backgroundColor === 'string'
          ? String((el as Record<string, unknown>).backgroundColor).trim().toLowerCase()
          : '';
      rects.push({ idx, x, y, w, h, label, bg });
    }
  });

  const topLevel = rects.filter(
    (frame) =>
      !rects.some(
        (other) =>
          other.idx !== frame.idx &&
          other.w * other.h > frame.w * frame.h &&
          frame.x >= other.x - 4 &&
          frame.y >= other.y - 4 &&
          frame.x + frame.w <= other.x + other.w + 4 &&
          frame.y + frame.h <= other.y + other.h + 4
      )
  );

  const productScreens = topLevel.filter((frame) => {
    if (SKETCH_STICKY_NOTE_FILLS.has(frame.bg)) return false;
    if (frame.label && SKETCH_AUXILIARY_PANEL_RE.test(frame.label)) return false;
    const headerText = standaloneTexts
      .filter(
        (t) =>
          t.x >= frame.x - 12 &&
          t.x <= frame.x + frame.w + 12 &&
          t.y >= frame.y - 24 &&
          t.y <= frame.y + 72
      )
      .map((t) => t.text)
      .join(' ');
    if (headerText && SKETCH_AUXILIARY_PANEL_RE.test(headerText)) return false;
    return true;
  });

  return cacheResult(
    productScreens.slice(0, 8).map((f) => ({ x: f.x, y: f.y, w: f.w, h: f.h }))
  );
}

/**
 * Counts top-level product screen frames in an Excalidraw sketch scene (excluding paired
 * `标注说明 SPEC` annotation panels and sticky-note callouts) so Stage 3 (Prototype)
 * and workspace UI can adapt single-page vs multi-page architecture consistently.
 */
export function countSketchScreenFrames(sketchSceneJson: string | null | undefined): number {
  return extractTopLevelSketchProductFrames(sketchSceneJson).length;
}

/**
 * Detects whether an existing Stage 2 Sketch canvas has screen frame proportions or screen count
 * that mismatch an explicit non-auto `device` (`desktop` vs `mobile`) or `layout` (`single` vs `multi-flow`)
 * toolbar selection, so the UI can highlight one-click AI wireframe regeneration clearly.
 */
export function detectSketchConfigMismatch(
  sketchSceneJson: string | null | undefined,
  config: { requestedDevice: 'auto' | 'desktop' | 'mobile'; requestedLayout: 'auto' | 'single' | 'multi-flow' }
): { deviceMismatch: boolean; layoutMismatch: boolean; hasMismatch: boolean } {
  const frames = extractTopLevelSketchProductFrames(sketchSceneJson);
  if (frames.length === 0) {
    return { deviceMismatch: false, layoutMismatch: false, hasMismatch: false };
  }
  const layoutMismatch =
    (config.requestedLayout === 'multi-flow' && frames.length === 1) ||
    (config.requestedLayout === 'single' && frames.length >= 2);
  const isClearlyMobile = frames.every((f) => f.w <= 480 && f.h >= f.w * 1.15);
  const isClearlyDesktop = frames.some((f) => f.w >= 640 && f.w >= f.h * 0.95);
  const deviceMismatch =
    (config.requestedDevice === 'desktop' && isClearlyMobile) ||
    (config.requestedDevice === 'mobile' && isClearlyDesktop);
  return {
    deviceMismatch,
    layoutMismatch,
    hasMismatch: deviceMismatch || layoutMismatch,
  };
}

/**
 * Sanitization-aware, hydration-tolerant semantic equivalence check for two Excalidraw scenes.
 * Absorbs Excalidraw 0.18.1's deterministic 0.5-1px arrow insets, sub-pixel float drift,
 * centered/right text anchor conversion, and bound-text container height auto-grow while
 * strictly detecting any genuine edit.
 */
export function areSketchScenesEquivalent(
  beforeJson: string | null | undefined,
  afterJson: string | null | undefined
): boolean {
  const cleanA = sanitizeExcalidrawSceneJson(beforeJson).json;
  const cleanB = sanitizeExcalidrawSceneJson(afterJson).json;
  return areRawSketchScenesEquivalent(cleanA, cleanB);
}

export interface IdeaSyncSnapshot {
  briefHash: string;
  activeTensionId: string;
  activeTensionTitle: string;
  scopeKey: string;
  scopeLabels: string[];
  designSystemSlug: string;
}

export interface StageSyncState {
  /** Fingerprint of Idea spec (brief + activeDirection + scope) when Sketch was last synced */
  sketchSyncedIdeaRev?: string;
  sketchBaseline?: IdeaSyncSnapshot;
  sketchSyncedAt?: string;

  /** Fingerprint of Idea spec when Prototype was last synced */
  prototypeSyncedIdeaRev?: string;
  /** Fingerprint of Sketch semantic elements when Prototype was last synced ('' when skipped/empty) */
  prototypeSyncedSketchRev?: string;
  prototypeBaseline?: IdeaSyncSnapshot;
  prototypeSyncedAt?: string;

  /** Fingerprint of Prototype HTML screens when Prototype was last forward-synced or baselined */
  prototypeSyncedProtoRev?: string;
  /** Fingerprint of Prototype HTML screens when Stage 1 (Idea) was last reverse-synced from Prototype */
  ideaReverseSyncedProtoRev?: string;
  /** Fingerprint of Prototype HTML screens when Stage 2 (Sketch) was last reverse-synced from Prototype */
  sketchReverseSyncedProtoRev?: string;
  reverseSyncedAt?: string;

  /** Stamped when the currently active custom Design System is edited after Prototype was built */
  prototypeDesignSystemEditedAt?: string;
  /** Per-slug edit timestamps for custom Design Systems edited since Prototype was last generated/synced */
  prototypeEditedDesignSystemSlugs?: Record<string, string>;

  /** Explicit user dismissal keys so "保持当前 / 暂不更新" sticks until the next real upstream edit */
  dismissedSketchIdeaRev?: string;
  dismissedPrototypeDriftKey?: string;
  dismissedPrototypeDesignSystemKey?: string;
  dismissedReverseProtoRev?: string;
}

export type StageSyncSource =
  | 'initial'
  | 'idea'
  | 'sketch'
  | 'idea-and-sketch'
  | 'prototype-to-idea'
  | 'prototype-to-sketch'
  | 'prototype-to-idea-and-sketch';

export type StageSyncStatus = 'empty' | 'synced' | 'stale';

export interface StageMetaInfo {
  id: StageMode;
  step: '1' | '2' | '3';
  label: string;
  shortTitle: string;
  scopeSummary: string;
  aiBoundaryHint: string;
}

export const STAGE_META: Record<StageMode, StageMetaInfo> = {
  idea: {
    id: 'idea',
    step: '1',
    label: '想法',
    shortTitle: '1 想法',
    scopeSummary: '定义简报、产品方向、产品功能与视觉规范',
    aiBoundaryHint: '仅更新简报、产品方向、产品功能与视觉规范，不会自动跳转或改动草图与原型',
  },
  sketch: {
    id: 'sketch',
    step: '2',
    label: '草图',
    shortTitle: '2 草图',
    scopeSummary: '编排低保真线框布局与页面流程',
    aiBoundaryHint: '仅绘制或调整线框草图，不会自动跳转或覆盖已有原型',
  },
  prototype: {
    id: 'prototype',
    step: '3',
    label: '原型',
    shortTitle: '3 原型',
    scopeSummary: '构建高保真可交互多页 HTML 网页',
    aiBoundaryHint: '仅修改或新增可交互 HTML 页面，不影响上游想法与草图',
  },
};

export function fnv1aHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export interface EffectiveIdeaScope {
  surface: GenUIDecisionSurface | null;
  selectedIds: string[];
  selectedLabels: string[];
  scopeKey: string;
}

export function getEffectiveIdeaScope(productGraph: ProductGraph): EffectiveIdeaScope {
  const surface =
    (productGraph.genuiSurfaces || []).find((s) => (s.stage || 'idea') === 'idea') || null;
  if (!surface) {
    return { surface: null, selectedIds: [], selectedLabels: [], scopeKey: '' };
  }
  const selectedIds =
    surface.resolvedValue && surface.resolvedValue.length > 0
      ? surface.resolvedValue
      : surface.defaultSelected && surface.defaultSelected.length > 0
        ? surface.defaultSelected
        : surface.options[0]
          ? [surface.options[0].id]
          : [];
  const selectedSet = new Set(selectedIds);
  const pickedOptions = surface.options.filter((o) => selectedSet.has(o.id));
  const selectedLabels = pickedOptions.map((o) => o.label);
  const canonicalKey = pickedOptions
    .map((o) => `${o.id}:${o.label.trim()}`)
    .sort()
    .join('|');
  return {
    surface,
    selectedIds,
    selectedLabels,
    scopeKey: canonicalKey ? fnv1aHash(`${surface.title.trim()}::${canonicalKey}`) : '',
  };
}

export function captureIdeaSnapshot(productGraph: ProductGraph): IdeaSyncSnapshot {
  const activeTension = (productGraph.tensionCards || []).find(
    (t) => t.id === productGraph.activeTensionId
  );
  const scope = getEffectiveIdeaScope(productGraph);
  return {
    briefHash: fnv1aHash((productGraph.brief || '').trim()),
    activeTensionId: productGraph.activeTensionId || '',
    activeTensionTitle: activeTension?.title || '',
    scopeKey: scope.scopeKey,
    scopeLabels: scope.selectedLabels,
    designSystemSlug: productGraph.designSystemSlug || '',
  };
}

/**
 * Deterministic fingerprint of substantive Idea decisions (Brief + Selected Product Direction + Product Features).
 * Deliberately excludes `designSystemSlug` and `tweaks` because CSS design tokens hot-swap live in Prototype
 * and do not invalidate low-fidelity Sketch layouts.
 */
export function computeIdeaContentRev(productGraph: ProductGraph): string {
  const activeTension = (productGraph.tensionCards || []).find(
    (t) => t.id === productGraph.activeTensionId
  );
  const scope = getEffectiveIdeaScope(productGraph);
  const payload = JSON.stringify({
    brief: (productGraph.brief || '').trim(),
    activeTensionId: productGraph.activeTensionId || '',
    tensionTitle: activeTension?.title?.trim() || '',
    tensionTagline: activeTension?.tagline?.trim() || '',
    tensionDiff: activeTension?.differentiator?.trim() || '',
    scopeKey: scope.scopeKey,
  });
  return fnv1aHash(payload);
}

export function diffIdeaChanges(
  baseline: IdeaSyncSnapshot | undefined,
  current: IdeaSyncSnapshot
): string[] {
  if (!baseline) return ['产品方案'];
  const changes: string[] = [];
  if (baseline.briefHash !== current.briefHash) changes.push('产品简报');
  if (
    baseline.activeTensionId !== current.activeTensionId ||
    baseline.activeTensionTitle !== current.activeTensionTitle
  ) {
    changes.push('主方向');
  }
  if (baseline.scopeKey !== current.scopeKey) changes.push('产品功能');
  return changes.length > 0 ? changes : ['产品方案'];
}

export interface StageWorkflowSummary {
  currentIdeaRev: string;
  currentSketchRev: string;
  currentPrototypeRev: string;
  currentIdeaSnapshot: IdeaSyncSnapshot;
  sketchElementCount: number;
  prototypeScreenCount: number;
  ideaReady: boolean;
  hasSketch: boolean;
  hasPrototype: boolean;

  stageStatus: Record<StageMode, StageSyncStatus>;

  sketchStaleFromIdea: boolean;
  sketchIdeaChanges: string[];
  sketchDriftDismissed: boolean;
  showSketchSyncBanner: boolean;

  prototypeStaleFromIdea: boolean;
  prototypeIdeaChanges: string[];
  prototypeStaleFromSketch: boolean;
  prototypeDesignSystemChanged: boolean;
  prototypeDesignSystemKey: string;
  prototypeDesignSystemDismissed: boolean;
  showPrototypeDesignSystemBanner: boolean;
  prototypeDriftKey: string;
  prototypeDriftDismissed: boolean;
  showPrototypeSyncBanner: boolean;

  /** Reverse sync (Prototype -> Idea & Sketch) when Prototype has evolved ahead of upstream stages */
  ideaBehindPrototype: boolean;
  sketchBehindPrototype: boolean;
  reverseDriftDismissed: boolean;
  showIdeaReverseSyncBanner: boolean;
  showSketchReverseSyncBanner: boolean;
  showPrototypeReverseSyncBadge: boolean;

  ideaHasUnsyncedDownstream: boolean;
  ideaUnsyncedTargets: ('sketch' | 'prototype')[];
  ideaUnsyncedChanges: string[];
}

export function computePrototypeContentRev(
  files: Record<string, string> | null | undefined,
  screens?: ReadonlyArray<Pick<ScreenSpec, 'filePath' | 'title'>>
): string {
  if (!files) return '';
  const keys = Object.keys(files)
    .filter((k) => typeof files[k] === 'string' && files[k].trim().length > 0)
    .sort();
  if (keys.length === 0) return '';
  const titleByPath = new Map<string, string>();
  for (const s of screens || []) {
    if (s?.filePath) titleByPath.set(s.filePath, (s.title || '').trim());
  }
  const parts = keys.map(
    (fp) => `${fp}:${titleByPath.get(fp) || ''}:${fnv1aHash(files[fp])}:${files[fp].length}`
  );
  return fnv1aHash(parts.join('|'));
}

function stripHtmlTagsCompact(raw: string): string {
  return raw
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ExtractedPrototypeScreenSummary {
  filePath: string;
  title: string;
  isEntry?: boolean;
  headings: string[];
  interactiveControls: string[];
  navTargets: string[];
  landmarks: string[];
  resourceUris: string[];
}

/**
 * Extracts a structured semantic summary of finalized Stage 3 HTML screens (screen hierarchy,
 * headings, interactive controls/tabs/forms/modals, and navigation targets) so Stage 1 (Idea)
 * and Stage 2 (Sketch) can accurately reverse-synchronize from an iterated prototype.
 */
export function extractPrototypeStructureDigest(
  files: Record<string, string> | null | undefined,
  screens?: ReadonlyArray<ScreenSpec>,
  entryFilePath?: string
): {
  screens: ExtractedPrototypeScreenSummary[];
  markdownDigest: string;
} {
  if (!files || Object.keys(files).length === 0) {
    return { screens: [], markdownDigest: '' };
  }
  const orderedPaths: string[] = [];
  const seen = new Set<string>();
  const screenMetaByPath = new Map<string, ScreenSpec>();
  for (const s of screens || []) {
    if (s?.filePath && files[s.filePath]) {
      screenMetaByPath.set(s.filePath, s);
      if (!seen.has(s.filePath)) {
        seen.add(s.filePath);
        orderedPaths.push(s.filePath);
      }
    }
  }
  for (const fp of Object.keys(files).sort()) {
    if (!seen.has(fp) && files[fp]?.trim()) {
      seen.add(fp);
      orderedPaths.push(fp);
    }
  }

  const summaries: ExtractedPrototypeScreenSummary[] = [];
  for (const fp of orderedPaths) {
    const html = files[fp] || '';
    const meta = screenMetaByPath.get(fp);
    const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
    const title =
      (meta?.title || '').trim() ||
      (titleTag ? stripHtmlTagsCompact(titleTag).slice(0, 64) : '') ||
      fp;

    const headings: string[] = [];
    const headingRe = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
    let hm: RegExpExecArray | null;
    while ((hm = headingRe.exec(html)) !== null && headings.length < 10) {
      const txt = stripHtmlTagsCompact(hm[2]).slice(0, 72);
      if (txt && !headings.includes(txt)) headings.push(txt);
    }

    const navTargets: string[] = [];
    const navRe =
      /\bdata-nav-target\s*=\s*["']([^"']+)["']|\bhref\s*=\s*["']([A-Za-z0-9_./-]+\.html(?:[?#][^"']*)?)["']|HiDesignNav\.go\(\s*["']([^"']+)["']/gi;
    let nm: RegExpExecArray | null;
    while ((nm = navRe.exec(html)) !== null && navTargets.length < 12) {
      const rawTarget = (nm[1] || nm[2] || nm[3] || '').split(/[?#]/)[0].trim();
      const norm = normalizeScreenFilePath(rawTarget);
      if (norm && norm !== fp && !navTargets.includes(norm)) {
        navTargets.push(norm);
      }
    }

    const interactiveControls: string[] = [];
    const controlRe =
      /<(button|input|select|textarea)\b([^>]*)>([\s\S]*?)<\/\1>|<(input)\b([^>]*)\/?>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = controlRe.exec(html)) !== null && interactiveControls.length < 14) {
      const tag = (cm[1] || cm[4] || '').toLowerCase();
      const attrs = cm[2] || cm[5] || '';
      const body = cm[3] ? stripHtmlTagsCompact(cm[3]) : '';
      const aria = attrs.match(/\baria-label\s*=\s*["']([^"']+)["']/i)?.[1]?.trim() || '';
      const placeholder =
        attrs.match(/\bplaceholder\s*=\s*["']([^"']+)["']/i)?.[1]?.trim() || '';
      const label = (body || aria || placeholder).replace(/\s+/g, ' ').trim().slice(0, 48);
      if (!label) continue;
      const formatted = tag === 'input' || tag === 'select' || tag === 'textarea' ? `[${tag}] ${label}` : label;
      if (!interactiveControls.includes(formatted)) {
        interactiveControls.push(formatted);
      }
    }

    const landmarks: string[] = [];
    for (const [tag, label] of [
      ['header', 'Header/Topbar'],
      ['nav', 'Navigation'],
      ['aside', 'Sidebar/Drawer'],
      ['main', 'Main Workspace'],
      ['dialog', 'Modal/Dialog'],
      ['form', 'Form'],
      ['table', 'Data Table'],
      ['footer', 'Footer'],
    ] as const) {
      if (new RegExp(`<${tag}\\b`, 'i').test(html)) {
        landmarks.push(label);
      }
    }
    if (/\brole\s*=\s*["'](?:dialog|tablist|switch|menu)["']/i.test(html)) {
      const roles = Array.from(
        new Set(
          Array.from(
            html.matchAll(/\brole\s*=\s*["'](dialog|tablist|switch|menu)["']/gi),
            (m) => `role=${m[1].toLowerCase()}`
          )
        )
      );
      for (const r of roles) {
        if (!landmarks.includes(r)) landmarks.push(r);
      }
    }

    const compUris = extractExpandedComponentStamps(html).map((s) => s.uri);
    const refUris = extractReferencedResourceUris(html);
    const resourceUris = Array.from(new Set([...compUris, ...refUris])).slice(0, 16);

    const isEntry = entryFilePath ? fp === entryFilePath : summaries.length === 0;
    summaries.push({
      filePath: fp,
      title,
      ...(isEntry ? { isEntry: true } : {}),
      headings,
      interactiveControls,
      navTargets,
      landmarks,
      resourceUris,
    });
  }

  const lines: string[] = [
    `Finalized Stage 3 Prototype Screens (${summaries.length} screen${summaries.length === 1 ? '' : 's'}):`,
  ];
  summaries.forEach((s, idx) => {
    lines.push(
      `${idx + 1}. ${s.filePath} ("${s.title}"${s.isEntry ? ', entry' : ''})` +
        (s.landmarks.length > 0 ? ` — Layout: ${s.landmarks.join(', ')}` : '')
    );
    if (s.headings.length > 0) {
      lines.push(`   - Headings / Sections: ${s.headings.join(' | ')}`);
    }
    if (s.interactiveControls.length > 0) {
      lines.push(`   - Key Features & Controls: ${s.interactiveControls.join(' · ')}`);
    }
    if (s.navTargets.length > 0) {
      lines.push(`   - Flow Links To: ${s.navTargets.join(', ')}`);
    }
    if (s.resourceUris.length > 0) {
      lines.push(`   - Consumed Workspace Resources: ${s.resourceUris.join(', ')}`);
    }
  });

  return {
    screens: summaries,
    markdownDigest: lines.join('\n'),
  };
}

export function buildReverseSyncToIdeaPrompt(
  project: ProjectRecord,
  locale: UiLocale = 'zh'
): { displayContent: string; prompt: string } {
  const digest = extractPrototypeStructureDigest(
    project.files,
    project.productGraph.screens,
    project.productGraph.prototypeConfig?.entryFilePath || project.activeScreenFilePath
  );
  const screenCount = digest.screens.length || Object.keys(project.files || {}).length;
  if (locale === 'en') {
    return {
      displayContent: `Reverse-sync product brief & feature checklist from ${screenCount} prototype ${screenCount === 1 ? 'screen' : 'screens'}`,
      prompt: [
        'Reverse-synchronize Stage 1 (Idea) differentially from the latest iterated Stage 3 HTML prototype below:',
        '1. Update the Product Brief (`update_product_graph` -> `brief`) so positioning, core user workflows, and screen capabilities accurately reflect the finalized prototype (keep concise, clear product prose; preserve the currently selected direction ID and locked design system slug).',
        '2. Update the P0 / P1 Product Scope feature checklist (`emit_genui_decision` on `stage="idea"`) so newly built prototype features, interactive states, and multi-screen flows are captured and obsolete items are cleaned up.',
        '',
        digest.markdownDigest,
      ].join('\n'),
    };
  }
  return {
    displayContent: `从最新原型（${screenCount} 个页面）逆向同步简报与功能清单`,
    prompt: [
      '请基于下方「3 原型」多轮迭代后的最新 HTML 页面结构与交互功能，对「1 想法」执行逆向差量同步：',
      '1. 调用 `update_product_graph` 差量更新产品简报（`brief`，必要时微调当前选中方向的描述以对齐最新定稿定位，保持当前选中的 `activeTensionId` 与已锁定的设计规范 `designSystemSlug` 不变）；',
      '2. 调用 `emit_genui_decision` 更新「产品功能」P0 / P1 清单（补齐原型中新增的核心功能、交互抽屉/弹窗与跨页流转，清理已被废弃的旧项，并把已在原型落地的核心能力设为已勾选）。',
      '',
      digest.markdownDigest,
    ].join('\n'),
  };
}

export function buildReverseSyncToSketchPrompt(
  project: ProjectRecord,
  locale: UiLocale = 'zh'
): { displayContent: string; prompt: string } {
  const digest = extractPrototypeStructureDigest(
    project.files,
    project.productGraph.screens,
    project.productGraph.prototypeConfig?.entryFilePath || project.activeScreenFilePath
  );
  const screenCount = digest.screens.length || Object.keys(project.files || {}).length;
  const hasExistingSketch = countSanitizedSemanticSketchElements(project.sketchSceneJson) > 0;
  if (locale === 'en') {
    return {
      displayContent: `Reverse-sync wireframe flow from ${screenCount} prototype ${screenCount === 1 ? 'screen' : 'screens'}`,
      prompt: [
        'Reverse-synchronize the Stage 2 (Sketch) wireframe canvas so its screen frames, key layout zones, interactive components, and navigation flow arrows match the finalized Stage 3 HTML prototype below:',
        hasExistingSketch
          ? '- Prefer `patch_sketch_elements` when existing wireframe frames only need incremental section/label/arrow updates, or call `generate_wireframe_sketch` (`mode="replace"`) if the screen topology changed substantially.'
          : '- Call `generate_wireframe_sketch` to build clean wireframe frames and cross-screen flow arrows mirroring each prototype screen.',
        '- Include every finalized screen and draw clear flow arrows for `Flow Links To` transitions.',
        '',
        digest.markdownDigest,
      ].join('\n'),
    };
  }
  return {
    displayContent: `从最新原型（${screenCount} 个页面）逆向同步线框流转结构`,
    prompt: [
      '请根据下方「3 原型」最新定稿的页面结构、核心模块与跨页跳转关系，逆向同步更新「2 草图」线框画布：',
      hasExistingSketch
        ? '- 若现有线框画框仅需局部增补模块、文案或连线，优先调用 `patch_sketch_elements` 差量更新；若页面数量或整体信息架构已明显变化，调用 `generate_wireframe_sketch`（`mode="replace"`）重排对齐线框与流转箭头。'
        : '- 调用 `generate_wireframe_sketch` 绘制与各原型页面一一对应的线框画框、核心区块及跨页流转箭头。',
      '- 确保每个定稿页面的关键布局分区与跨页跳转连线完整清晰。',
      '',
      digest.markdownDigest,
    ].join('\n'),
  };
}

export function evaluateStageWorkflow(project: ProjectRecord): StageWorkflowSummary {
  const isSummaryShell = Boolean(project.listSummaryOnly);
  const currentIdeaRev = computeIdeaContentRev(project.productGraph);
  const currentIdeaSnapshot = captureIdeaSnapshot(project.productGraph);
  const cleanSketchJson = sanitizeExcalidrawSceneJson(project.sketchSceneJson).json;
  const currentSketchRev = computeSketchContentRev(cleanSketchJson);
  const loadedSketchElementCount = countSemanticSketchElements(cleanSketchJson);
  const sketchElementCount =
    isSummaryShell &&
    loadedSketchElementCount === 0 &&
    typeof project.sketchElementCountSummary === 'number'
      ? project.sketchElementCountSummary
      : loadedSketchElementCount;
  const loadedFileCount = Object.keys(project.files || {}).length;
  const currentPrototypeRev = isSummaryShell
    ? ''
    : computePrototypeContentRev(project.files, project.productGraph.screens);
  const prototypeScreenCount =
    isSummaryShell && typeof project.screenCount === 'number'
      ? Math.max(loadedFileCount, project.screenCount)
      : loadedFileCount;

  const ideaReady = (project.productGraph.tensionCards || []).length > 0;
  const hasSketch =
    (loadedSketchElementCount > 0 && currentSketchRev.length > 0) ||
    Boolean(isSummaryShell && (project.hasSketchSummary || sketchElementCount > 0));
  const hasPrototype = prototypeScreenCount > 0;
  const sync = isSummaryShell ? undefined : project.stageSync;

  // Sketch is stale only when Sketch exists, has a recorded Idea baseline, and Idea content rev changed
  const sketchStaleFromIdea =
    hasSketch && Boolean(sync?.sketchSyncedIdeaRev) && sync!.sketchSyncedIdeaRev !== currentIdeaRev;
  const sketchIdeaChanges = sketchStaleFromIdea
    ? diffIdeaChanges(sync?.sketchBaseline, currentIdeaSnapshot)
    : [];
  const sketchDriftDismissed =
    sketchStaleFromIdea && sync?.dismissedSketchIdeaRev === currentIdeaRev;
  const showSketchSyncBanner = sketchStaleFromIdea && !sketchDriftDismissed;

  // Prototype drift from Idea
  const prototypeStaleFromIdea =
    hasPrototype &&
    Boolean(sync?.prototypeSyncedIdeaRev) &&
    sync!.prototypeSyncedIdeaRev !== currentIdeaRev;
  const prototypeIdeaChanges = prototypeStaleFromIdea
    ? diffIdeaChanges(sync?.prototypeBaseline, currentIdeaSnapshot)
    : [];

  // Prototype drift from Sketch (only when Sketch currently has content AND differs from recorded baseline)
  let prototypeStaleFromSketch =
    hasPrototype &&
    hasSketch &&
    sync?.prototypeSyncedSketchRev !== undefined &&
    sync.prototypeSyncedSketchRev !== currentSketchRev;

  // Absorb BOTH:
  // 1) Legacy v1 persisted `prototypeSyncedSketchRev` (computed prior to canonical anchor/polyline rev)
  // 2) Historical raw-skeleton vs hydrated drift when a saved snapshot matches `prototypeSyncedSketchRev`
  //    (in either current or legacy v1 rev format) and is semantically equivalent to the live sketch.
  let legacySketchRev: string | undefined;
  if (prototypeStaleFromSketch && sync?.prototypeSyncedSketchRev) {
    legacySketchRev = computeLegacySketchContentRev(cleanSketchJson);
    const rawLegacyRev =
      cleanSketchJson !== (project.sketchSceneJson || '')
        ? computeLegacySketchContentRev(project.sketchSceneJson)
        : legacySketchRev;
    if (
      sync.prototypeSyncedSketchRev === legacySketchRev ||
      sync.prototypeSyncedSketchRev === rawLegacyRev
    ) {
      prototypeStaleFromSketch = false;
    } else {
      const syncedVer = (project.versions || []).find((v) => {
        if (v.kind !== 'excalidraw_scene' || !v.content) return false;
        const cleanVer = sanitizeExcalidrawSceneJson(v.content).json;
        return (
          computeSketchContentRev(cleanVer) === sync.prototypeSyncedSketchRev ||
          computeLegacySketchContentRev(cleanVer) === sync.prototypeSyncedSketchRev ||
          computeLegacySketchContentRev(v.content) === sync.prototypeSyncedSketchRev
        );
      });
      if (syncedVer && areSketchScenesEquivalent(syncedVer.content, cleanSketchJson)) {
        prototypeStaleFromSketch = false;
      }
    }
  }

  const explicitBaselineDsSlug = (sync?.prototypeBaseline?.designSystemSlug || '')
    .trim()
    .toLowerCase();
  const currentDsSlug = (currentIdeaSnapshot.designSystemSlug || '').trim().toLowerCase();
  const baselineDsSlug =
    explicitBaselineDsSlug ||
    (!isSummaryShell
      ? inferLegacyPrototypeBaselineDesignSystemSlug(project.files, currentDsSlug)
      : '');
  const activeEditedAt =
    (currentDsSlug ? sync?.prototypeEditedDesignSystemSlugs?.[currentDsSlug] : undefined) ||
    sync?.prototypeDesignSystemEditedAt;
  const prototypeDesignSystemChanged =
    hasPrototype &&
    ((Boolean(baselineDsSlug) && Boolean(currentDsSlug) && baselineDsSlug !== currentDsSlug) ||
      Boolean(activeEditedAt));
  const prototypeDesignSystemKey = prototypeDesignSystemChanged
    ? `${currentDsSlug}::${activeEditedAt || '-'}`
    : '';
  const prototypeDesignSystemDismissed =
    prototypeDesignSystemChanged &&
    Boolean(prototypeDesignSystemKey) &&
    sync?.dismissedPrototypeDesignSystemKey === prototypeDesignSystemKey;

  const prototypeDriftKey = `${prototypeStaleFromIdea ? currentIdeaRev : '-'}::${
    prototypeStaleFromSketch ? currentSketchRev : '-'
  }`;
  const legacyDriftKey =
    prototypeStaleFromSketch && legacySketchRev
      ? `${prototypeStaleFromIdea ? currentIdeaRev : '-'}::${legacySketchRev}`
      : undefined;
  const prototypeDriftDismissed =
    (prototypeStaleFromIdea || prototypeStaleFromSketch) &&
    (sync?.dismissedPrototypeDriftKey === prototypeDriftKey ||
      (legacyDriftKey !== undefined && sync?.dismissedPrototypeDriftKey === legacyDriftKey));
  const showPrototypeSyncBanner =
    (prototypeStaleFromIdea || prototypeStaleFromSketch) && !prototypeDriftDismissed;
  const showPrototypeDesignSystemBanner =
    prototypeDesignSystemChanged && !prototypeDesignSystemDismissed && !showPrototypeSyncBanner;

  // Reverse sync drift: Prototype has iterated ahead of recorded Idea / Sketch baselines
  const ideaProtoBaseline = sync?.ideaReverseSyncedProtoRev ?? sync?.prototypeSyncedProtoRev;
  const sketchProtoBaseline = sync?.sketchReverseSyncedProtoRev ?? sync?.prototypeSyncedProtoRev;
  const ideaBehindPrototype =
    hasPrototype &&
    Boolean(currentPrototypeRev) &&
    Boolean(ideaProtoBaseline) &&
    currentPrototypeRev !== ideaProtoBaseline &&
    !prototypeStaleFromIdea;
  const sketchBehindPrototype =
    hasPrototype &&
    Boolean(currentPrototypeRev) &&
    Boolean(sketchProtoBaseline) &&
    currentPrototypeRev !== sketchProtoBaseline &&
    !prototypeStaleFromSketch;
  const reverseDriftDismissed =
    (ideaBehindPrototype || sketchBehindPrototype) &&
    Boolean(currentPrototypeRev) &&
    sync?.dismissedReverseProtoRev === currentPrototypeRev;
  const showIdeaReverseSyncBanner = ideaBehindPrototype && !reverseDriftDismissed;
  const showSketchReverseSyncBanner =
    sketchBehindPrototype && !reverseDriftDismissed && !showSketchSyncBanner;
  const showPrototypeReverseSyncBadge =
    (ideaBehindPrototype || sketchBehindPrototype) && !reverseDriftDismissed;

  const stageStatus: Record<StageMode, StageSyncStatus> = {
    idea: ideaReady ? 'synced' : 'empty',
    sketch: !hasSketch ? 'empty' : showSketchSyncBanner ? 'stale' : 'synced',
    prototype: !hasPrototype ? 'empty' : showPrototypeSyncBanner ? 'stale' : 'synced',
  };

  const ideaUnsyncedTargets: ('sketch' | 'prototype')[] = [];
  if (showSketchSyncBanner) ideaUnsyncedTargets.push('sketch');
  if (prototypeStaleFromIdea && !prototypeDriftDismissed) ideaUnsyncedTargets.push('prototype');

  const combinedChanges = new Set<string>([...sketchIdeaChanges, ...prototypeIdeaChanges]);

  return {
    currentIdeaRev,
    currentSketchRev,
    currentPrototypeRev,
    currentIdeaSnapshot,
    sketchElementCount,
    prototypeScreenCount,
    ideaReady,
    hasSketch,
    hasPrototype,
    stageStatus,
    sketchStaleFromIdea,
    sketchIdeaChanges,
    sketchDriftDismissed,
    showSketchSyncBanner,
    prototypeStaleFromIdea,
    prototypeIdeaChanges,
    prototypeStaleFromSketch,
    prototypeDesignSystemChanged,
    prototypeDesignSystemKey,
    prototypeDesignSystemDismissed,
    showPrototypeDesignSystemBanner,
    prototypeDriftKey,
    prototypeDriftDismissed,
    showPrototypeSyncBanner,
    ideaBehindPrototype,
    sketchBehindPrototype,
    reverseDriftDismissed,
    showIdeaReverseSyncBanner,
    showSketchReverseSyncBanner,
    showPrototypeReverseSyncBadge,
    ideaHasUnsyncedDownstream: ideaUnsyncedTargets.length > 0,
    ideaUnsyncedTargets,
    ideaUnsyncedChanges: Array.from(combinedChanges),
  };
}

/**
 * Call BEFORE mutating Idea fields (brief / activeTension / scope).
 * Lazily backfills baseline revisions for legacy projects that already have Sketch or Prototype
 * artifacts without `stageSync`, so editing Idea immediately & accurately detects downstream drift
 * without producing false alarms when merely opening existing projects.
 */
const KNOWN_BUILTIN_DESIGN_SYSTEM_SLUGS = new Set<string>([
  'airbnb',
  'airtable',
  'ant',
  'apple',
  'arc',
  'atelier-zero',
  'bento',
  'brutalism',
  'cal',
  'claude',
  'claymorphism',
  'clean',
  'clickhouse',
  'cloudflare-kumo',
  'cohere',
  'coinbase',
  'cursor',
  'discord',
  'duolingo',
  'editorial',
  'elevenlabs',
  'figma',
  'framer',
  'github',
  'glassmorphism',
  'minimal',
  'notion',
  'openai',
  'raycast',
  'shopify',
  'slack',
  'spotify',
  'stripe',
  'supabase',
  'vercel',
]);

const LEGACY_BUILTIN_DS_ROOT_SIGNATURES: Readonly<Record<string, string>> = {
  '#ffffff|#ff385c': 'airbnb',
  '#ffffff|#1b61c9': 'airtable',
  '#ffffff|#d32029': 'ant',
  '#ffffff|#1677ff': 'ant',
  '#ffffff|#0071e3': 'apple',
  '#f5f5f7|#0071e3': 'apple',
  '#fdf3ec|#ff5f5f': 'arc',
  '#f5f8ff|#2563eb': 'bento',
  '#f5f1e8|#ffef5a': 'brutalism',
  '#ffffff|#0099ff': 'cal',
  '#f5f4ed|#c96442': 'claude',
  '#f7eee6|#b46a46': 'claymorphism',
  '#000000|#faff69': 'clickhouse',
  '#ffffff|#1863dc': 'cohere',
  '#ffffff|#0052ff': 'coinbase',
  '#f2f1ed|#f54e00': 'cursor',
  '#313338|#5865f2': 'discord',
  '#ffffff|#58cc02': 'duolingo',
  '#fbf7f0|#9a5a2f': 'editorial',
  '#000000|#0099ff': 'framer',
  '#ffffff|#0969da': 'github',
  '#eef6ff|#4f8cff': 'glassmorphism',
  '#ffffff|#0075de': 'notion',
  '#ffffff|#10a37f': 'openai',
  '#07080a|#ff6363': 'raycast',
  '#000000|#36f4a4': 'shopify',
  '#ffffff|#4a154b': 'slack',
  '#121212|#1ed760': 'spotify',
  '#ffffff|#533afd': 'stripe',
  '#171717|#3ecf8e': 'supabase',
  '#ffffff|#0070f3': 'vercel',
};

function normalizeShortOrLongHex6(raw: string | undefined): string {
  if (!raw) return '';
  const m = raw.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return '';
  const h = m[1].toLowerCase();
  if (h.length === 3) {
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
  }
  return `#${h}`;
}

/**
 * Detects pre-`stageSync` legacy projects whose `productGraph.designSystemSlug` was already
 * switched to a different built-in Design System after Stage 3 screens were generated against a
 * known chromatic built-in Design System (e.g. `spotify` `#121212` + `#1ed760` switched to `claude`).
 * Returns `''` when `currentSlug` is not a known built-in DS or when the HTML `:root` matches
 * `currentSlug` / custom tokens.
 */
export function inferLegacyPrototypeBaselineDesignSystemSlug(
  files: Record<string, string> | null | undefined,
  currentDesignSystemSlug: string | null | undefined
): string {
  const current = (currentDesignSystemSlug || '').trim().toLowerCase();
  if (!current || !KNOWN_BUILTIN_DESIGN_SYSTEM_SLUGS.has(current) || !files) {
    return '';
  }
  const preferredKey =
    typeof files['index.html'] === 'string' && files['index.html'].trim()
      ? 'index.html'
      : Object.keys(files)
          .sort()
          .find((k) => typeof files[k] === 'string' && files[k].trim().length > 0);
  if (!preferredKey) return '';
  const html = files[preferredKey];
  const styleMatch = html.match(/<style\b[^>]*>([\s\S]*?)<\/style>/i);
  if (!styleMatch) return '';
  const stripped = styleMatch[1].replace(/\/\*[\s\S]*?\*\//g, ' ');
  const rootMatch = stripped.match(/:root\s*\{([^}]+)\}/i);
  if (!rootMatch) return '';
  const rootBody = rootMatch[1];
  const bgHex = normalizeShortOrLongHex6(rootBody.match(/(?:^|;)\s*--bg\s*:\s*([^;]+)/i)?.[1]);
  const accHex = normalizeShortOrLongHex6(rootBody.match(/(?:^|;)\s*--accent\s*:\s*([^;]+)/i)?.[1]);
  if (!bgHex || !accHex) return '';
  const matched = LEGACY_BUILTIN_DS_ROOT_SIGNATURES[`${bgHex}|${accHex}`];
  return matched && matched !== current ? matched : '';
}

export function prepareStageSyncBeforeIdeaMutation(
  project: ProjectRecord
): StageSyncState | undefined {
  const hasSketch = computeSketchContentRev(project.sketchSceneJson).length > 0;
  const hasPrototype = Object.keys(project.files || {}).length > 0;
  if (!hasSketch && !hasPrototype) {
    return project.stageSync;
  }

  const oldIdeaRev = computeIdeaContentRev(project.productGraph);
  const oldSnapshot = captureIdeaSnapshot(project.productGraph);
  const next: StageSyncState = { ...(project.stageSync || {}) };

  if (hasSketch && !next.sketchSyncedIdeaRev) {
    next.sketchSyncedIdeaRev = oldIdeaRev;
    next.sketchBaseline = oldSnapshot;
  }
  if (hasPrototype && !next.prototypeSyncedIdeaRev) {
    const inferredProtoBaselineSlug = inferLegacyPrototypeBaselineDesignSystemSlug(
      project.files,
      oldSnapshot.designSystemSlug
    );
    next.prototypeSyncedIdeaRev = oldIdeaRev;
    next.prototypeBaseline = inferredProtoBaselineSlug
      ? { ...oldSnapshot, designSystemSlug: inferredProtoBaselineSlug }
      : oldSnapshot;
    if (next.prototypeSyncedSketchRev === undefined) {
      next.prototypeSyncedSketchRev = computeSketchContentRev(project.sketchSceneJson);
    }
  }
  return next;
}

/**
 * Returns `true` when existing Stage 3 prototype screens were generated against an earlier Design
 * System (`prototypeBaseline.designSystemSlug !== productGraph.designSystemSlug`) OR when the active
 * Custom Design System's tokens were edited after the prototype was last generated/synced.
 * Works identically on full `ProjectRecord` instances and unhydrated `listSummaryOnly` shells.
 */
export function isPrototypeDesignSystemOverridden(
  project:
    | (Pick<
        ProjectRecord,
        'files' | 'screenCount' | 'listSummaryOnly' | 'productGraph' | 'stageSync'
      > & {
        designSystemOverride?: boolean;
      })
    | null
    | undefined
): boolean {
  if (!project) return false;
  if (typeof project.designSystemOverride === 'boolean') {
    return project.designSystemOverride;
  }
  const loadedFileCount = Object.keys(project.files || {}).length;
  const screenCount =
    project.listSummaryOnly && typeof project.screenCount === 'number'
      ? Math.max(loadedFileCount, project.screenCount)
      : loadedFileCount;
  if (screenCount <= 0) return false;
  const sync = project.stageSync;
  const currentSlug = (project.productGraph?.designSystemSlug || '').trim().toLowerCase();
  if (sync?.prototypeDesignSystemEditedAt) return true;
  if (currentSlug && sync?.prototypeEditedDesignSystemSlugs?.[currentSlug]) return true;
  const explicitBaselineSlug = (sync?.prototypeBaseline?.designSystemSlug || '')
    .trim()
    .toLowerCase();
  const baselineSlug =
    explicitBaselineSlug ||
    (loadedFileCount > 0
      ? inferLegacyPrototypeBaselineDesignSystemSlug(project.files, currentSlug)
      : '');
  return Boolean(baselineSlug && currentSlug && baselineSlug !== currentSlug);
}

/**
 * Call BEFORE changing `designSystemSlug`.
 * Lazily backfills `prototypeBaseline` on legacy projects so switching design system tokens
 * surfaces the soft "按新规范重绘原型" option consistently without marking Idea/Sketch stale.
 */
export function prepareStageSyncBeforeDesignSystemMutation(
  project: ProjectRecord,
  targetDesignSystemSlug?: string
): StageSyncState | undefined {
  const hasPrototype =
    Object.keys(project.files || {}).length > 0 ||
    Boolean(project.listSummaryOnly && (project.screenCount || 0) > 0);
  if (!hasPrototype) return project.stageSync;

  const next: StageSyncState = { ...(project.stageSync || {}) };
  let touched = false;
  if (!next.prototypeBaseline?.designSystemSlug) {
    const oldSnapshot = captureIdeaSnapshot(project.productGraph);
    const inferredBaseline = inferLegacyPrototypeBaselineDesignSystemSlug(
      project.files,
      project.productGraph.designSystemSlug
    );
    next.prototypeBaseline = {
      ...(next.prototypeBaseline || oldSnapshot),
      designSystemSlug: inferredBaseline || project.productGraph.designSystemSlug || '',
    };
    if (!next.prototypeSyncedIdeaRev) {
      next.prototypeSyncedIdeaRev = computeIdeaContentRev(project.productGraph);
    }
    if (next.prototypeSyncedSketchRev === undefined) {
      next.prototypeSyncedSketchRev = computeSketchContentRev(project.sketchSceneJson);
    }
    touched = true;
  }
  const normalizedTarget = (targetDesignSystemSlug || '').trim().toLowerCase();
  const currentSlug = (project.productGraph.designSystemSlug || '').trim().toLowerCase();
  if (next.dismissedPrototypeDesignSystemKey !== undefined) {
    delete next.dismissedPrototypeDesignSystemKey;
    touched = true;
  }
  if (normalizedTarget) {
    const rememberedEditAt = next.prototypeEditedDesignSystemSlugs?.[normalizedTarget];
    if (rememberedEditAt) {
      if (next.prototypeDesignSystemEditedAt !== rememberedEditAt) {
        next.prototypeDesignSystemEditedAt = rememberedEditAt;
        touched = true;
      }
    } else if (next.prototypeDesignSystemEditedAt && normalizedTarget !== currentSlug) {
      delete next.prototypeDesignSystemEditedAt;
      touched = true;
    }
  }
  return touched ? next : project.stageSync;
}

/**
 * Call when ANY Custom Design System's tokens/palette/typography are edited after Stage 3 screens exist.
 * Records the edit if the edited slug matches either the project's active `designSystemSlug` OR its
 * `prototypeBaseline.designSystemSlug`, so both immediate live overrides and switching away & back stay accurate.
 */
export function prepareStageSyncBeforeCustomDesignSystemEdit(
  project: ProjectRecord,
  editedDesignSystemSlug: string,
  editedAt = new Date().toISOString()
): StageSyncState | undefined {
  const hasPrototype =
    Object.keys(project.files || {}).length > 0 ||
    Boolean(project.listSummaryOnly && (project.screenCount || 0) > 0);
  if (!hasPrototype) return project.stageSync;
  const slugKey = (editedDesignSystemSlug || '').trim().toLowerCase();
  if (!slugKey) return project.stageSync;
  const currentSlug = (project.productGraph.designSystemSlug || '').trim().toLowerCase();
  const baselineSlug = (project.stageSync?.prototypeBaseline?.designSystemSlug || '')
    .trim()
    .toLowerCase();
  if (slugKey !== currentSlug && slugKey !== baselineSlug) {
    return project.stageSync;
  }
  const seeded = prepareStageSyncBeforeDesignSystemMutation(project) || {};
  const next: StageSyncState = {
    ...seeded,
    prototypeEditedDesignSystemSlugs: {
      ...(seeded.prototypeEditedDesignSystemSlugs || {}),
      [slugKey]: editedAt,
    },
    ...(slugKey === currentSlug ? { prototypeDesignSystemEditedAt: editedAt } : {}),
  };
  if (slugKey === currentSlug) {
    delete next.dismissedPrototypeDesignSystemKey;
  }
  return next;
}

/**
 * Call when the currently active Custom Design System's tokens/palette/typography are edited
 * AFTER Stage 3 prototype screens already exist, so live Design System token overrides and
 * the optional Stage 3 restyle prompt activate immediately even though `designSystemSlug` stayed identical.
 */
export function prepareStageSyncBeforeActiveDesignSystemEdit(
  project: ProjectRecord,
  editedAt = new Date().toISOString()
): StageSyncState | undefined {
  return prepareStageSyncBeforeCustomDesignSystemEdit(
    project,
    project.productGraph.designSystemSlug,
    editedAt
  );
}

/**
 * Call BEFORE mutating Sketch content (`sketchSceneJson`).
 * Lazily backfills `prototypeSyncedSketchRev` for existing prototypes and stamps `sketchSyncedIdeaRev`
 * when the user begins hand-drawing on a previously empty Sketch canvas.
 */
export function prepareStageSyncBeforeSketchMutation(
  project: ProjectRecord,
  incomingSketchJson?: string
): StageSyncState | undefined {
  const oldSketchRev = computeSketchContentRev(project.sketchSceneJson);
  const hasPrototype = Object.keys(project.files || {}).length > 0;
  const incomingHasContent =
    incomingSketchJson !== undefined
      ? computeSketchContentRev(incomingSketchJson).length > 0
      : true;

  const next: StageSyncState = { ...(project.stageSync || {}) };
  let touched = false;

  if (hasPrototype && next.prototypeSyncedSketchRev === undefined) {
    next.prototypeSyncedSketchRev = oldSketchRev;
    if (!next.prototypeSyncedIdeaRev) {
      next.prototypeSyncedIdeaRev = computeIdeaContentRev(project.productGraph);
      next.prototypeBaseline = captureIdeaSnapshot(project.productGraph);
    }
    touched = true;
  }

  // First hand-drawn sketch created directly on an empty canvas adopts current Idea as its baseline
  if (!oldSketchRev && incomingHasContent && !next.sketchSyncedIdeaRev) {
    next.sketchSyncedIdeaRev = computeIdeaContentRev(project.productGraph);
    next.sketchBaseline = captureIdeaSnapshot(project.productGraph);
    next.sketchSyncedAt = new Date().toISOString();
    touched = true;
  }

  return touched ? next : project.stageSync;
}

/**
 * Call when Excalidraw performs initial hydration (`convertToExcalidrawElements`) of an unhydrated
 * AI wireframe skeleton WITHOUT any user edit.
 * Excalidraw auto-grows shape heights to fit wrapped CJK text, which changes box dimensions.
 * If Prototype was synced (or dismissed) against the raw skeleton's rev, seamlessly re-key the
 * baseline to the hydrated rev so merely opening Stage 2 never creates false drift.
 */
export function reconcileSketchHydrationSync(
  project: ProjectRecord,
  hydratedSketchJson: string
): StageSyncState | undefined {
  if (!project.stageSync) return project.stageSync;
  if (!isRawSketchSkeleton(project.sketchSceneJson)) return project.stageSync;

  const oldRev = computeSketchContentRev(project.sketchSceneJson);
  const oldLegacyRev = computeLegacySketchContentRev(project.sketchSceneJson);
  const newRev = computeSketchContentRev(hydratedSketchJson);
  if (!oldRev || !newRev) return project.stageSync;

  const next: StageSyncState = { ...project.stageSync };
  let touched = false;

  if (
    (next.prototypeSyncedSketchRev === oldRev ||
      (oldLegacyRev && next.prototypeSyncedSketchRev === oldLegacyRev)) &&
    next.prototypeSyncedSketchRev !== newRev
  ) {
    next.prototypeSyncedSketchRev = newRev;
    touched = true;
  }
  if (next.dismissedPrototypeDriftKey) {
    if (oldRev !== newRev && next.dismissedPrototypeDriftKey.endsWith(`::${oldRev}`)) {
      next.dismissedPrototypeDriftKey =
        next.dismissedPrototypeDriftKey.slice(0, -oldRev.length) + newRev;
      touched = true;
    } else if (
      oldLegacyRev &&
      oldLegacyRev !== newRev &&
      next.dismissedPrototypeDriftKey.endsWith(`::${oldLegacyRev}`)
    ) {
      next.dismissedPrototypeDriftKey =
        next.dismissedPrototypeDriftKey.slice(0, -oldLegacyRev.length) + newRev;
      touched = true;
    }
  }

  return touched ? next : project.stageSync;
}

export function markSketchSyncedWithIdea(
  project: ProjectRecord,
  nowIso = new Date().toISOString()
): StageSyncState {
  const currentIdeaRev = computeIdeaContentRev(project.productGraph);
  const currentSnapshot = captureIdeaSnapshot(project.productGraph);
  return {
    ...(project.stageSync || {}),
    sketchSyncedIdeaRev: currentIdeaRev,
    sketchBaseline: currentSnapshot,
    sketchSyncedAt: nowIso,
    dismissedSketchIdeaRev: undefined,
  };
}

/**
 * Call BEFORE mutating an existing Stage 3 Prototype (`files`) during iterative edits
 * (chat refinement, Direct Edit, or Source Editor) so the pre-edit Prototype revision is
 * recorded as the baseline for detecting reverse drift (`Prototype -> Idea & Sketch`).
 */
export function prepareStageSyncBeforePrototypeMutation(
  project: ProjectRecord
): StageSyncState | undefined {
  const oldProtoRev = computePrototypeContentRev(project.files, project.productGraph.screens);
  if (!oldProtoRev) return project.stageSync;

  const next: StageSyncState = { ...(project.stageSync || {}) };
  let touched = false;
  if (!next.prototypeSyncedProtoRev) {
    next.prototypeSyncedProtoRev = oldProtoRev;
    touched = true;
  }
  if (!next.ideaReverseSyncedProtoRev) {
    next.ideaReverseSyncedProtoRev = next.prototypeSyncedProtoRev;
    touched = true;
  }
  if (!next.sketchReverseSyncedProtoRev) {
    next.sketchReverseSyncedProtoRev = next.prototypeSyncedProtoRev;
    touched = true;
  }
  return touched ? next : project.stageSync;
}

export function markPrototypeSynced(
  project: ProjectRecord,
  nowIso = new Date().toISOString(),
  options?: { preserveDesignSystemOverride?: boolean }
): StageSyncState {
  const currentIdeaRev = computeIdeaContentRev(project.productGraph);
  const currentSnapshot = captureIdeaSnapshot(project.productGraph);
  const currentSketchRev = computeSketchContentRev(project.sketchSceneJson);
  const currentProtoRev = computePrototypeContentRev(project.files, project.productGraph.screens);
  const prev = project.stageSync || {};
  const preserveDs = Boolean(options?.preserveDesignSystemOverride);
  const preservedBaselineSlug = prev.prototypeBaseline?.designSystemSlug;
  return {
    ...prev,
    prototypeSyncedIdeaRev: currentIdeaRev,
    prototypeSyncedSketchRev: currentSketchRev,
    prototypeBaseline:
      preserveDs && preservedBaselineSlug
        ? { ...currentSnapshot, designSystemSlug: preservedBaselineSlug }
        : currentSnapshot,
    prototypeSyncedAt: nowIso,
    ...(currentProtoRev
      ? {
          prototypeSyncedProtoRev: currentProtoRev,
          ideaReverseSyncedProtoRev: currentProtoRev,
          sketchReverseSyncedProtoRev: currentProtoRev,
        }
      : {}),
    prototypeDesignSystemEditedAt: preserveDs ? prev.prototypeDesignSystemEditedAt : undefined,
    prototypeEditedDesignSystemSlugs: preserveDs
      ? prev.prototypeEditedDesignSystemSlugs
      : undefined,
    dismissedPrototypeDriftKey: undefined,
    dismissedPrototypeDesignSystemKey: preserveDs
      ? prev.dismissedPrototypeDesignSystemKey
      : undefined,
    dismissedReverseProtoRev: undefined,
  };
}

/**
 * Call AFTER reverse-synchronizing upstream Stage 1 (Idea) and/or Stage 2 (Sketch) from Stage 3 (Prototype).
 * Updates both the reverse-sync prototype baseline AND the corresponding forward-sync baseline so
 * reverse-updated Idea/Sketch artifacts never trigger a false ping-pong forward-drift banner.
 */
export function markReverseSyncedFromPrototype(
  project: ProjectRecord,
  target: 'idea' | 'sketch' | 'both',
  nowIso = new Date().toISOString()
): StageSyncState {
  const currentIdeaRev = computeIdeaContentRev(project.productGraph);
  const currentSnapshot = captureIdeaSnapshot(project.productGraph);
  const currentSketchRev = computeSketchContentRev(project.sketchSceneJson);
  const currentProtoRev = computePrototypeContentRev(project.files, project.productGraph.screens);
  const prev = project.stageSync || {};
  const preservedBaselineSlug =
    prev.prototypeBaseline?.designSystemSlug ||
    inferLegacyPrototypeBaselineDesignSystemSlug(project.files, currentSnapshot.designSystemSlug);
  const preserveOverriddenProtoDs =
    isPrototypeDesignSystemOverridden(project) && Boolean(preservedBaselineSlug);
  const next: StageSyncState = {
    ...prev,
    reverseSyncedAt: nowIso,
    dismissedReverseProtoRev: undefined,
    dismissedPrototypeDriftKey: undefined,
  };
  if (currentProtoRev && !next.prototypeSyncedProtoRev) {
    next.prototypeSyncedProtoRev = currentProtoRev;
  }
  if (target === 'idea' || target === 'both') {
    if (currentProtoRev) {
      next.ideaReverseSyncedProtoRev = currentProtoRev;
    }
    next.prototypeSyncedIdeaRev = currentIdeaRev;
    next.prototypeBaseline = preserveOverriddenProtoDs
      ? { ...currentSnapshot, designSystemSlug: preservedBaselineSlug }
      : currentSnapshot;
    const sketchAlignedWithPrototype =
      (!next.prototypeSyncedSketchRev || next.prototypeSyncedSketchRev === currentSketchRev) &&
      (!currentProtoRev ||
        (next.sketchReverseSyncedProtoRev ?? next.prototypeSyncedProtoRev) === currentProtoRev);
    if (target === 'both' || sketchAlignedWithPrototype) {
      next.sketchSyncedIdeaRev = currentIdeaRev;
      next.sketchBaseline = currentSnapshot;
      next.dismissedSketchIdeaRev = undefined;
    }
  }
  if (target === 'sketch' || target === 'both') {
    if (currentProtoRev) {
      next.sketchReverseSyncedProtoRev = currentProtoRev;
    }
    next.prototypeSyncedSketchRev = currentSketchRev;
    const ideaAlignedWithPrototype =
      (!next.prototypeSyncedIdeaRev || next.prototypeSyncedIdeaRev === currentIdeaRev) &&
      (!currentProtoRev ||
        (next.ideaReverseSyncedProtoRev ?? next.prototypeSyncedProtoRev) === currentProtoRev);
    if (!next.sketchSyncedIdeaRev || target === 'both' || ideaAlignedWithPrototype) {
      next.sketchSyncedIdeaRev = currentIdeaRev;
      next.sketchBaseline = currentSnapshot;
      next.sketchSyncedAt = next.sketchSyncedAt || nowIso;
      next.dismissedSketchIdeaRev = undefined;
    }
  }
  return next;
}

export function dismissReversePrototypeDrift(project: ProjectRecord): StageSyncState {
  const currentProtoRev = computePrototypeContentRev(project.files, project.productGraph.screens);
  return {
    ...(project.stageSync || {}),
    dismissedReverseProtoRev: currentProtoRev || undefined,
  };
}

export function dismissSketchDrift(project: ProjectRecord): StageSyncState {
  const currentIdeaRev = computeIdeaContentRev(project.productGraph);
  return {
    ...(project.stageSync || {}),
    dismissedSketchIdeaRev: currentIdeaRev,
  };
}

export function dismissPrototypeDrift(project: ProjectRecord): StageSyncState {
  const workflow = evaluateStageWorkflow(project);
  return {
    ...(project.stageSync || {}),
    dismissedPrototypeDriftKey: workflow.prototypeDriftKey,
  };
}

export function dismissPrototypeDesignSystemDrift(project: ProjectRecord): StageSyncState {
  const workflow = evaluateStageWorkflow(project);
  return {
    ...(project.stageSync || {}),
    dismissedPrototypeDesignSystemKey: workflow.prototypeDesignSystemKey || undefined,
  };
}

export const RESERVED_AUTO_BRANCHES: ReadonlySet<string> = new Set([
  'main',
  'sketch',
  'manual-edit',
  'backup',
]);

/**
 * Returns `true` strictly for designer-created custom scheme/fork branches
 * (excluding built-in auto-branches `main`, `sketch`, `manual-edit`, and `backup`).
 */
export function isCustomVersionBranch(branchName?: string | null): boolean {
  const trimmed = (branchName || '').trim();
  return Boolean(trimmed && !RESERVED_AUTO_BRANCHES.has(trimmed));
}

/**
 * Returns `true` when at least one snapshot in `versions` belongs to a user-created custom branch.
 */
export function hasCustomVersionBranches(
  versions: ReadonlyArray<Pick<ArtifactVersionRecord, 'branchName'>>
): boolean {
  for (const v of versions || []) {
    if (isCustomVersionBranch(v?.branchName)) return true;
  }
  return false;
}

/**
 * Lists deduplicated user-created custom branch names in appearance order.
 */
export function listCustomVersionBranches(
  versions: ReadonlyArray<Pick<ArtifactVersionRecord, 'branchName'>>
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of versions || []) {
    const trimmed = (v?.branchName || '').trim();
    if (trimmed && !RESERVED_AUTO_BRANCHES.has(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function getArtifactVersionKey(
  kind: ArtifactVersionRecord['kind'],
  filePath: string
): string {
  return kind === 'excalidraw_scene' ? 'sketch' : filePath || 'index.html';
}

/**
 * Resolves the true parent version ID for a new snapshot of `(kind, filePath)`.
 * Prefers `project.activeVersionByKey[key]` (so edits after restoring/forking attach to the exact
 * checked-out node), then falls back to the latest saved version of the same artifact key, or `null`
 * so brand-new pages/sketches start cleanly without cross-artifact ancestry or branch leakage.
 */
export function resolveParentVersionId(
  project: Pick<ProjectRecord, 'versions' | 'activeVersionByKey'>,
  kind: ArtifactVersionRecord['kind'],
  filePath: string
): string | null {
  const versions = project.versions || [];
  if (versions.length === 0) return null;
  const key = getArtifactVersionKey(kind, filePath);
  const activeId = project.activeVersionByKey?.[key];
  if (activeId) {
    const activeVer = versions.find((v) => v.id === activeId);
    if (activeVer && getArtifactVersionKey(activeVer.kind, activeVer.filePath) === key) {
      return activeId;
    }
  }
  for (let i = versions.length - 1; i >= 0; i -= 1) {
    const v = versions[i];
    if (getArtifactVersionKey(v.kind, v.filePath) === key) {
      return v.id;
    }
  }
  return null;
}

/**
 * If the current checked-out baseline version belongs to a user-created fork/branch of the same
 * artifact, continue extending that branch instead of snapping back to `main` / `sketch` / `manual-edit`.
 */
export function resolveActiveBranchName(
  project: Pick<ProjectRecord, 'versions' | 'activeVersionByKey'>,
  kind: ArtifactVersionRecord['kind'],
  filePath: string,
  fallbackBranch: string
): string {
  const key = getArtifactVersionKey(kind, filePath);
  const parentId = resolveParentVersionId(project, kind, filePath);
  if (!parentId) return fallbackBranch;
  const parent = (project.versions || []).find((v) => v.id === parentId);
  const trimmedBranch = parent?.branchName?.trim();
  if (
    parent &&
    getArtifactVersionKey(parent.kind, parent.filePath) === key &&
    trimmedBranch &&
    !RESERVED_AUTO_BRANCHES.has(trimmedBranch)
  ) {
    return trimmedBranch;
  }
  return fallbackBranch;
}

/**
 * Returns the active user-created custom branch name for the current workspace stage/screen,
 * or `null` when checked out on a built-in trunk branch (`main`, `sketch`, `manual-edit`, `backup`)
 * or when in the `idea` stage.
 */
export function getActiveCustomBranchName(
  project: Pick<ProjectRecord, 'versions' | 'activeVersionByKey'>,
  stage: StageMode,
  activeFilePath: string
): string | null {
  if (stage === 'idea') return null;
  const isSketch = stage === 'sketch';
  const fallback = isSketch ? 'sketch' : 'main';
  const resolved = resolveActiveBranchName(
    project,
    isSketch ? 'excalidraw_scene' : 'prototype_html',
    isSketch ? 'sketch.excalidraw.json' : activeFilePath || 'index.html',
    fallback
  );
  return RESERVED_AUTO_BRANCHES.has(resolved) ? null : resolved;
}

/**
 * Deletes a snapshot cleanly while reparenting any direct child versions to the deleted node's parent,
 * so the version DAG stays connected without creating dangling orphan branches.
 */
export function removeVersionWithReparent(
  project: Pick<ProjectRecord, 'versions' | 'activeVersionByKey'>,
  versionId: string
): {
  versions: ArtifactVersionRecord[];
  activeVersionByKey: Record<string, string> | undefined;
} {
  const list = project.versions || [];
  const target = list.find((v) => v.id === versionId);
  if (!target) {
    return { versions: list, activeVersionByKey: project.activeVersionByKey };
  }
  const reparentTo = target.parentVersionId ?? null;
  const nextVersions = list
    .filter((v) => v.id !== versionId)
    .map((v) =>
      v.parentVersionId === versionId ? { ...v, parentVersionId: reparentTo } : v
    );

  let nextActiveMap = project.activeVersionByKey
    ? { ...project.activeVersionByKey }
    : undefined;
  if (nextActiveMap) {
    for (const [k, vid] of Object.entries(nextActiveMap)) {
      if (vid === versionId) {
        if (reparentTo && nextVersions.some((v) => v.id === reparentTo)) {
          nextActiveMap[k] = reparentTo;
        } else {
          delete nextActiveMap[k];
        }
      }
    }
  }
  return { versions: nextVersions, activeVersionByKey: nextActiveMap };
}

function stampVersionActor(
  ver: ArtifactVersionRecord,
  actor: VersionActorInfo
): ArtifactVersionRecord {
  const cleanName = (actor.userName || '').trim().slice(0, 80);
  const next: ArtifactVersionRecord = { ...ver };
  if (actor.userId?.trim()) {
    next.createdByUserId = actor.userId.trim();
  } else {
    delete next.createdByUserId;
  }
  if (cleanName) {
    next.createdByName = cleanName;
  } else {
    delete next.createdByName;
  }
  if (actor.role) {
    next.createdByRole = actor.role;
  } else {
    delete next.createdByRole;
  }
  return next;
}

function stripVersionActor(ver: ArtifactVersionRecord): ArtifactVersionRecord {
  if (
    ver.createdByUserId === undefined &&
    ver.createdByName === undefined &&
    ver.createdByRole === undefined
  ) {
    return ver;
  }
  const next: ArtifactVersionRecord = { ...ver };
  delete next.createdByUserId;
  delete next.createdByName;
  delete next.createdByRole;
  return next;
}

/**
 * Automatically snapshots an existing non-empty Sketch or Prototype screen into `versions`
 * right before an AI overwrite or version restore if its current content differs from the most
 * recent saved version of that artifact. Guarantees lossless rollback.
 */
export function ensureSnapshotBeforeOverwrite(
  project: ProjectRecord,
  target:
    | { kind: 'excalidraw_scene'; label?: string }
    | { kind: 'prototype_html'; filePath: string; label?: string },
  nowIso = new Date().toISOString(),
  actor?: VersionActorInfo,
  locale: 'zh' | 'en' = 'zh'
): ArtifactVersionRecord[] {
  const versions = [...(project.versions || [])];
  if (target.kind === 'excalidraw_scene') {
    const rev = computeSketchContentRev(project.sketchSceneJson);
    if (!rev) return versions;
    const activeSketchId = resolveParentVersionId(
      project,
      'excalidraw_scene',
      'sketch.excalidraw.json'
    );
    const activeSketchVer = activeSketchId
      ? versions.find((v) => v.id === activeSketchId)
      : undefined;
    const latestSketchVer = [...versions]
      .reverse()
      .find((v) => v.kind === 'excalidraw_scene');
    if (
      (activeSketchVer && areSketchScenesEquivalent(activeSketchVer.content, project.sketchSceneJson)) ||
      (latestSketchVer && areSketchScenesEquivalent(latestSketchVer.content, project.sketchSceneJson))
    ) {
      return versions;
    }
    const count = countSanitizedSemanticSketchElements(project.sketchSceneJson);
    const backupVer: ArtifactVersionRecord = {
      id: `ver-bak-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      projectId: project.id,
      parentVersionId: activeSketchId,
      branchName: 'backup',
      stage: 'sketch',
      kind: 'excalidraw_scene',
      filePath: 'sketch.excalidraw.json',
      label:
        target.label ||
        (locale === 'en'
          ? `Auto-backup before overwrite (Sketch · ${count} ${count === 1 ? 'element' : 'elements'})`
          : `覆盖前自动备份（草图 · ${count} 元素）`),
      content: project.sketchSceneJson,
      createdAt: nowIso,
    };
    versions.push(actor ? stampVersionActor(backupVer, actor) : backupVer);
    return versions;
  }

  const existingHtml = (project.files || {})[target.filePath];
  if (!existingHtml || !existingHtml.trim()) return versions;
  const activeFileId = resolveParentVersionId(project, 'prototype_html', target.filePath);
  const activeFileVer = activeFileId ? versions.find((v) => v.id === activeFileId) : undefined;
  const latestFileVer = [...versions]
    .reverse()
    .find((v) => v.kind === 'prototype_html' && v.filePath === target.filePath);
  if (
    (activeFileVer && activeFileVer.content === existingHtml) ||
    (latestFileVer && latestFileVer.content === existingHtml)
  ) {
    return versions;
  }
  const existingLock: Record<string, string> = {};
  if (project.resourceLock) {
    for (const [k, v] of Object.entries(project.resourceLock)) {
      if (existingHtml.includes(k) && typeof v === 'string' && v) {
        existingLock[k] = v;
      }
    }
  }
  const compStampRe =
    /data-hd-component\s*=\s*["'](res:\/\/component\/[a-zA-Z0-9._-]+)["'][^>]*?data-hd-component-sha\s*=\s*["']([a-f0-9]{16,64})["']/gi;
  let cm: RegExpExecArray | null;
  while ((cm = compStampRe.exec(existingHtml)) !== null) {
    existingLock[cm[1]!] = cm[2]!;
  }
  const backupVer: ArtifactVersionRecord = {
    id: `ver-bak-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    projectId: project.id,
    parentVersionId: activeFileId,
    branchName: 'backup',
    stage: 'prototype',
    kind: 'prototype_html',
    filePath: target.filePath,
    label:
      target.label ||
      (locale === 'en'
        ? `Auto-backup before overwrite (${target.filePath})`
        : `覆盖前自动备份（${target.filePath}）`),
    content: existingHtml,
    ...(Object.keys(existingLock).length > 0 ? { resourceLock: existingLock } : {}),
    createdAt: nowIso,
  };
  versions.push(actor ? stampVersionActor(backupVer, actor) : backupVer);
  return versions;
}

export interface VersionMetadataPatch {
  label?: string;
  branchName?: string;
  pinned?: boolean;
  note?: string | null;
  filePath?: string;
  groupId?: string | null;
  groupLabel?: string | null;
}

export type ProjectPatchPayload = Partial<ProjectRecord> & {
  /** Explicit version IDs removed by the client so deletes persist without clobbering concurrent server versions */
  deletedVersionIds?: string[];
  /** Explicit version IDs newly added by the client (prevents resurrecting versions deleted by teammates) */
  addedVersionIds?: string[];
  /** Explicit version IDs whose metadata was intentionally modified by the client (prevents clobbering teammate edits) */
  updatedVersionIds?: string[];
  /** Per-version field-level metadata diffs so orthogonal concurrent edits & reparenting never clobber teammates */
  versionMetadataPatches?: Record<string, VersionMetadataPatch>;
  /** Version IDs known to the client before computing this patch (accurately separates concurrent server versions) */
  knownVersionIds?: string[];
  /** Active-version map keys explicitly changed by the client (preserves concurrent teammate checkouts on other artifacts) */
  changedActiveVersionKeys?: string[];
  /** Top-level optional ProjectRecord keys explicitly cleared (`undefined`) by the client so JSON serialization never drops resets */
  clearedProjectKeys?: Array<'stageSync' | 'activeVersionByKey' | 'resourceLock'>;
  /** Prototype file paths added or modified by the client (preserves concurrently added/edited teammate screens) */
  updatedFilePaths?: string[];
  /** Prototype file paths explicitly deleted by the client (prevents wiping concurrently added teammate screens) */
  deletedFilePaths?: string[];
  /** When true (version restore/fork-to-canvas/manual-edit), atomically auto-backups any unarchived live server state before overwriting */
  backupServerBeforeOverwrite?: boolean;
  /** Optional explicit prototype file paths targeted by a restore/fork so concurrently added teammate screens are never wiped */
  restoredFilePaths?: string[];
  /** When true (explicit Clear Canvas / Version Restore), replace sketchSceneJson verbatim instead of CRDT element-merging */
  replaceSketchScene?: boolean;
  /** Compact per-element CRDT field patches used by keepalive unload saves to stay under Chrome's 64 KiB keepalive cap */
  sketchElementPatches?: SketchElementFieldPatch[];
  /** Optional visual appState diff accompanying `sketchElementPatches` */
  sketchAppStateVisual?: Record<string, unknown>;
  /** Per-file base contents the client started editing from, enabling 3-way line-level merge on concurrent edits to the same page */
  baseFiles?: Record<string, string>;
  /** Base ProductGraph snapshot the client started editing from, enabling field-level 3-way merge in Stage 1 */
  baseProductGraph?: Partial<ProductGraph>;
  /** Optional real-time collaboration client identifier used to echo/dedup live room broadcasts */
  collabClientId?: string;
  /** Monotonic per-tab dispatch sequence ID so out-of-order HTTP sockets never overwrite a newer coalesced unload replay */
  clientPatchSeq?: number;
  /** Earlier per-tab dispatch sequence IDs absorbed into a coalesced keepalive unload replay */
  supersededClientPatchSeqs?: number[];
};

export interface ApplyProjectPatchMergeSummary {
  mergedFiles: string[];
  conflictFiles: string[];
  sketchCrdtMerged: boolean;
  /** True when 3-way ProductGraph merge combined concurrent server edits with incoming Stage 1 edits */
  productGraphMerged?: boolean;
}

export interface ApplyProjectPatchOptions {
  /** Server-authenticated actor stamped authoritatively on newly created versions (multi-account mode) */
  actor?: VersionActorInfo;
  /** When true, strips any client-supplied createdBy* fields on newly created versions (non-accounts mode) */
  stripNewVersionActor?: boolean;
  /** Optional UI locale so server-side auto-backup snapshots match the active workspace language */
  locale?: 'zh' | 'en';
  /** Optional callback receiving 3-way / CRDT merge outcome metadata */
  onMergeSummary?: (summary: ApplyProjectPatchMergeSummary) => void;
}

const VALID_VERSION_KINDS = new Set<ArtifactVersionRecord['kind']>([
  'excalidraw_scene',
  'prototype_html',
]);
const VALID_STAGE_MODES = new Set<StageMode>(['idea', 'sketch', 'prototype']);
const VALID_WORKSPACE_ROLES = new Set<WorkspaceRole>(['owner', 'admin', 'editor', 'viewer']);

function sanitizeVersionFilePath(
  kind: ArtifactVersionRecord['kind'],
  rawFilePath: unknown,
  fallback = 'index.html'
): string {
  if (kind === 'excalidraw_scene') return 'sketch.excalidraw.json';
  const normalized =
    typeof rawFilePath === 'string' ? normalizeScreenFilePath(rawFilePath) : null;
  return normalized || fallback;
}

function sanitizeResourceLockMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k !== 'string' || typeof val !== 'string') continue;
    const cleanKey = k.trim();
    const cleanVal = val.trim();
    if (cleanKey && cleanVal) {
      out[cleanKey] = cleanVal;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeNewVersionRecord(
  v: ArtifactVersionRecord,
  opts?: {
    forceProjectId?: string;
    actorForNew?: VersionActorInfo;
    stripActorForNew?: boolean;
  }
): ArtifactVersionRecord | null {
  const cleanId = typeof v.id === 'string' ? v.id.trim().slice(0, 120) : '';
  if (!cleanId) return null;
  const kind: ArtifactVersionRecord['kind'] = VALID_VERSION_KINDS.has(v.kind)
    ? v.kind
    : 'prototype_html';
  const stage: StageMode = VALID_STAGE_MODES.has(v.stage)
    ? v.stage
    : kind === 'excalidraw_scene'
      ? 'sketch'
      : 'prototype';
  const filePath = sanitizeVersionFilePath(kind, v.filePath);
  const rawParent =
    typeof v.parentVersionId === 'string' ? v.parentVersionId.trim().slice(0, 120) : '';
  const parentVersionId = rawParent && rawParent !== cleanId ? rawParent : null;
  const cleanLabel =
    typeof v.label === 'string' && v.label.trim()
      ? v.label.trim().slice(0, 160)
      : '未命名快照';
  const cleanBranch =
    typeof v.branchName === 'string' && v.branchName.trim()
      ? v.branchName.trim().slice(0, 64)
      : kind === 'excalidraw_scene'
        ? 'sketch'
        : 'main';
  const rawCreatedAt = typeof v.createdAt === 'string' ? v.createdAt.trim() : '';
  const createdAt =
    rawCreatedAt && Number.isFinite(Date.parse(rawCreatedAt))
      ? rawCreatedAt
      : new Date().toISOString();
  const projectId =
    opts?.forceProjectId ||
    (typeof v.projectId === 'string' && v.projectId.trim() ? v.projectId.trim().slice(0, 120) : '');

  let nextNew: ArtifactVersionRecord = {
    id: cleanId,
    projectId,
    parentVersionId,
    branchName: cleanBranch,
    stage,
    kind,
    filePath,
    label: cleanLabel,
    content: typeof v.content === 'string' ? v.content : '',
    createdAt,
  };
  if (v.pinned === true) {
    nextNew.pinned = true;
  }
  if (typeof v.note === 'string' && v.note.trim()) {
    nextNew.note = v.note.trim().slice(0, 500);
  }
  if (typeof v.groupId === 'string' && v.groupId.trim()) {
    nextNew.groupId = v.groupId.trim().slice(0, 120);
  }
  if (typeof v.groupLabel === 'string' && v.groupLabel.trim()) {
    nextNew.groupLabel = v.groupLabel.trim().slice(0, 120);
  }
  const cleanVerLock = sanitizeResourceLockMap(v.resourceLock);
  if (cleanVerLock) {
    nextNew.resourceLock = cleanVerLock;
  }

  if (opts?.actorForNew) {
    nextNew = stampVersionActor(nextNew, opts.actorForNew);
  } else if (!opts?.stripActorForNew) {
    if (typeof v.createdByUserId === 'string' && v.createdByUserId.trim()) {
      nextNew.createdByUserId = v.createdByUserId.trim().slice(0, 120);
    }
    if (typeof v.createdByName === 'string' && v.createdByName.trim()) {
      nextNew.createdByName = v.createdByName.trim().slice(0, 80);
    }
    if (v.createdByRole && VALID_WORKSPACE_ROLES.has(v.createdByRole)) {
      nextNew.createdByRole = v.createdByRole;
    }
  }
  return nextNew;
}

function applyVersionMetadataFieldPatch(
  existing: ArtifactVersionRecord,
  mp: VersionMetadataPatch
): ArtifactVersionRecord {
  const nextMerged: ArtifactVersionRecord = { ...existing };
  if ('label' in mp && typeof mp.label === 'string' && mp.label.trim()) {
    nextMerged.label = mp.label.trim().slice(0, 160);
  }
  if ('branchName' in mp && typeof mp.branchName === 'string' && mp.branchName.trim()) {
    nextMerged.branchName = mp.branchName.trim().slice(0, 64);
  }
  if ('pinned' in mp && mp.pinned !== undefined) {
    nextMerged.pinned = Boolean(mp.pinned);
  }
  if ('note' in mp) {
    if (typeof mp.note === 'string' && mp.note.trim()) {
      nextMerged.note = mp.note.trim().slice(0, 500);
    } else {
      delete nextMerged.note;
    }
  }
  if ('filePath' in mp && existing.kind !== 'excalidraw_scene' && typeof mp.filePath === 'string') {
    const cleanFp = sanitizeVersionFilePath(existing.kind, mp.filePath, existing.filePath);
    if (cleanFp) nextMerged.filePath = cleanFp;
  }
  if ('groupId' in mp) {
    if (typeof mp.groupId === 'string' && mp.groupId.trim()) {
      nextMerged.groupId = mp.groupId.trim().slice(0, 120);
    } else {
      delete nextMerged.groupId;
    }
  }
  if ('groupLabel' in mp) {
    if (typeof mp.groupLabel === 'string' && mp.groupLabel.trim()) {
      nextMerged.groupLabel = mp.groupLabel.trim().slice(0, 120);
    } else {
      delete nextMerged.groupLabel;
    }
  }
  return nextMerged;
}

function mergeVersionsDedup(
  base: ArtifactVersionRecord[],
  incoming: ArtifactVersionRecord[],
  opts?: {
    allowMetadataUpdate?: boolean;
    deletedIds?: Set<string>;
    allowedAddedIds?: Set<string>;
    allowedUpdatedIds?: Set<string>;
    metadataPatches?: Record<string, VersionMetadataPatch>;
    syncFilePathForIds?: Set<string>;
    forceProjectId?: string;
    actorForNew?: VersionActorInfo;
    stripActorForNew?: boolean;
  }
): ArtifactVersionRecord[] {
  const deleted = opts?.deletedIds;
  const allowedAddedIds = opts?.allowedAddedIds;
  const allowedUpdatedIds = opts?.allowedUpdatedIds;
  const metadataPatches = opts?.metadataPatches;
  const syncFilePathForIds = opts?.syncFilePathForIds;
  const indexById = new Map<string, number>();
  const merged: ArtifactVersionRecord[] = [];
  for (const v of base) {
    if (deleted && deleted.has(v.id)) continue;
    indexById.set(v.id, merged.length);
    merged.push(v);
  }
  const appliedMetaIds = new Set<string>();
  for (const rawVer of incoming) {
    if (!rawVer || typeof rawVer !== 'object' || typeof rawVer.id !== 'string' || !rawVer.id.trim()) {
      continue;
    }
    const v = rawVer;
    const cleanId = v.id.trim().slice(0, 120);
    if (deleted && deleted.has(cleanId)) continue;
    const existingIdx = indexById.get(cleanId);
    if (existingIdx === undefined) {
      if (v.contentOmitted) {
        continue;
      }
      if (allowedAddedIds && !allowedAddedIds.has(cleanId)) {
        continue;
      }
      const nextNew = sanitizeNewVersionRecord(v, {
        forceProjectId: opts?.forceProjectId,
        actorForNew: opts?.actorForNew,
        stripActorForNew: opts?.stripActorForNew,
      });
      if (!nextNew) continue;
      indexById.set(nextNew.id, merged.length);
      merged.push(nextNew);
    } else if (opts?.allowMetadataUpdate) {
      if (allowedUpdatedIds && !allowedUpdatedIds.has(cleanId)) {
        continue;
      }
      const existing = merged[existingIdx];
      const fieldPatch = metadataPatches?.[cleanId];
      if (fieldPatch && typeof fieldPatch === 'object') {
        merged[existingIdx] = applyVersionMetadataFieldPatch(existing, fieldPatch);
        appliedMetaIds.add(cleanId);
      } else {
        // Legacy caller fallback (without per-field versionMetadataPatches): never overwrite parentVersionId, content, createdAt, projectId, or creator!
        const nextLabel =
          typeof v.label === 'string' && v.label.trim()
            ? v.label.trim().slice(0, 160)
            : existing.label;
        const nextBranch =
          typeof v.branchName === 'string' && v.branchName.trim()
            ? v.branchName.trim().slice(0, 64)
            : existing.branchName;
        const nextFilePath =
          existing.kind === 'excalidraw_scene'
            ? existing.filePath
            : typeof v.filePath === 'string' && v.filePath.trim()
              ? sanitizeVersionFilePath(existing.kind, v.filePath, existing.filePath)
              : existing.filePath;
        const nextMerged: ArtifactVersionRecord = {
          ...existing,
          filePath: nextFilePath,
          label: nextLabel,
          branchName: nextBranch,
          pinned: v.pinned !== undefined ? Boolean(v.pinned) : existing.pinned,
        };
        if (typeof v.groupId === 'string' && v.groupId.trim()) {
          nextMerged.groupId = v.groupId.trim().slice(0, 120);
        }
        if (typeof v.groupLabel === 'string' && v.groupLabel.trim()) {
          nextMerged.groupLabel = v.groupLabel.trim().slice(0, 120);
        }
        if (typeof v.note === 'string' && v.note.trim()) {
          nextMerged.note = v.note.trim().slice(0, 500);
        } else {
          delete nextMerged.note;
        }
        merged[existingIdx] = nextMerged;
        appliedMetaIds.add(cleanId);
      }
    } else {
      const existing = merged[existingIdx];
      const needsContentHydration = Boolean(
        existing.contentOmitted && !v.contentOmitted && typeof v.content === 'string' && v.content.length > 0
      );
      const needsGroupFill = Boolean(v.groupId && !existing.groupId);
      const needsFilePathSync = Boolean(
        syncFilePathForIds?.has(cleanId) &&
          v.kind === 'prototype_html' &&
          v.filePath &&
          v.filePath !== existing.filePath
      );
      const hydratedLock = !existing.resourceLock
        ? sanitizeResourceLockMap(v.resourceLock)
        : undefined;
      if (needsContentHydration || needsGroupFill || needsFilePathSync || hydratedLock) {
        const nextRec: ArtifactVersionRecord = {
          ...existing,
          ...(needsContentHydration ? { content: v.content } : {}),
          ...(needsFilePathSync
            ? { filePath: sanitizeVersionFilePath(existing.kind, v.filePath, existing.filePath) }
            : {}),
          ...(hydratedLock ? { resourceLock: hydratedLock } : {}),
          ...(needsGroupFill && typeof v.groupId === 'string'
            ? {
                groupId: v.groupId.trim().slice(0, 120),
                ...(typeof v.groupLabel === 'string' && v.groupLabel.trim()
                  ? { groupLabel: v.groupLabel.trim().slice(0, 120) }
                  : {}),
              }
            : {}),
        };
        if (needsContentHydration) {
          delete nextRec.contentOmitted;
          delete nextRec.contentBytes;
        }
        merged[existingIdx] = nextRec;
      }
    }
  }
  // Apply any field-level metadata patches sent without repeating the full version object
  if (opts?.allowMetadataUpdate && metadataPatches) {
    for (const [vid, fieldPatch] of Object.entries(metadataPatches)) {
      if (appliedMetaIds.has(vid)) continue;
      if (deleted && deleted.has(vid)) continue;
      if (allowedUpdatedIds && !allowedUpdatedIds.has(vid)) continue;
      const existingIdx = indexById.get(vid);
      if (existingIdx === undefined || !fieldPatch || typeof fieldPatch !== 'object') continue;
      merged[existingIdx] = applyVersionMetadataFieldPatch(merged[existingIdx], fieldPatch);
    }
  }
  return merged;
}

function mergeMessagesDedup<
  T extends { id: string; stageProposal?: { executed?: boolean } },
>(base: T[], incoming: T[]): T[] {
  const indexById = new Map<string, number>();
  const merged = base.map((m, idx) => {
    indexById.set(m.id, idx);
    return m;
  });
  for (const m of incoming) {
    const existingIdx = indexById.get(m.id);
    if (existingIdx === undefined) {
      indexById.set(m.id, merged.length);
      merged.push(m);
    } else if (m.stageProposal?.executed && merged[existingIdx]?.stageProposal && !merged[existingIdx].stageProposal?.executed) {
      merged[existingIdx] = {
        ...merged[existingIdx],
        stageProposal: { ...merged[existingIdx].stageProposal, executed: true },
      };
    }
  }
  return merged;
}

function jsonEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Computes a minimal field-level diff patch between `prev` and `next` so client PUT requests
 * ONLY transmit the fields that actually changed (e.g. `{ activeStage: 'idea' }`), preventing
 * mid-stream or just-finished server Agent outputs (`files`, `messages`, `versions`) from ever
 * being overwritten by a stale client snapshot.
 */
export function computeProjectPatch(
  prev: ProjectRecord,
  next: ProjectRecord
): ProjectPatchPayload {
  const patch: ProjectPatchPayload = {};
  const keys: Array<keyof ProjectRecord> = [
    'name',
    'slug',
    'activeStage',
    'productGraph',
    'sketchSceneJson',
    'activeScreenFilePath',
    'files',
    'versions',
    'activeVersionByKey',
    'resourceLock',
    'comments',
    'critiques',
    'messages',
    'stageSync',
    'shareSlug',
    'shareEnabled',
  ];
  const CLEARABLE_OPTIONAL_PROJECT_KEYS = new Set<keyof ProjectRecord>([
    'activeVersionByKey',
    'stageSync',
    'resourceLock',
  ]);
  const clearedProjectKeys: Array<'stageSync' | 'activeVersionByKey' | 'resourceLock'> = [];
  for (const key of keys) {
    if (!jsonEq(prev[key], next[key])) {
      const nextIsClearedResourceLock =
        key === 'resourceLock' && sanitizeResourceLockMap(next.resourceLock) === undefined;
      if (
        (next[key] === undefined && CLEARABLE_OPTIONAL_PROJECT_KEYS.has(key)) ||
        nextIsClearedResourceLock
      ) {
        if (
          prev[key] !== undefined &&
          (key !== 'resourceLock' || sanitizeResourceLockMap(prev.resourceLock) !== undefined)
        ) {
          clearedProjectKeys.push(key as 'stageSync' | 'activeVersionByKey' | 'resourceLock');
        }
      } else if (key === 'shareEnabled' && next.shareEnabled === undefined && prev.shareEnabled !== undefined) {
        patch.shareEnabled = false;
      } else {
        (patch as Record<string, unknown>)[key] = next[key];
      }
    }
  }
  if (clearedProjectKeys.length > 0) {
    patch.clearedProjectKeys = clearedProjectKeys;
  }
  if ('files' in patch) {
    const prevFiles = prev.files || {};
    const nextFiles = next.files || {};
    const updatedFilePaths: string[] = [];
    const deltaFiles: Record<string, string> = {};
    const baseFiles: Record<string, string> = {};
    for (const [fp, content] of Object.entries(nextFiles)) {
      if (prevFiles[fp] !== content) {
        updatedFilePaths.push(fp);
        deltaFiles[fp] = content;
        if (typeof prevFiles[fp] === 'string') {
          baseFiles[fp] = prevFiles[fp];
        }
      }
    }
    const deletedFilePaths = Object.keys(prevFiles).filter((fp) => !(fp in nextFiles));
    patch.files = deltaFiles;
    patch.updatedFilePaths = updatedFilePaths;
    if (Object.keys(baseFiles).length > 0) {
      patch.baseFiles = baseFiles;
    }
    if (deletedFilePaths.length > 0) {
      patch.deletedFilePaths = deletedFilePaths;
    }
  }
  if ('productGraph' in patch && prev.productGraph) {
    patch.baseProductGraph = prev.productGraph;
  }
  const prevVersions = prev.versions || [];
  const nextVersions = next.versions || [];
  if (patch.versions) {
    const prevById = new Map(prevVersions.map((v) => [v.id, v]));
    const nextIds = new Set(nextVersions.map((v) => v.id));
    const added = nextVersions.filter((v) => !prevById.has(v.id));
    const updated: ArtifactVersionRecord[] = [];
    const metadataPatches: Record<string, VersionMetadataPatch> = {};
    for (const v of nextVersions) {
      const oldVer = prevById.get(v.id);
      if (!oldVer) continue;
      // Only diff legitimate mutable metadata fields — never `parentVersionId` (server handles reparenting
      // on `deletedVersionIds` so deleting a parent NEVER clobbers teammates' concurrent edits on children)
      // and never immutable fields (`content`, `createdAt`, `createdBy*`, `projectId`).
      const mp: VersionMetadataPatch = {};
      let hasMetaDiff = false;
      if (v.label !== oldVer.label) {
        mp.label = v.label;
        hasMetaDiff = true;
      }
      if (v.branchName !== oldVer.branchName) {
        mp.branchName = v.branchName;
        hasMetaDiff = true;
      }
      if (Boolean(v.pinned) !== Boolean(oldVer.pinned)) {
        mp.pinned = Boolean(v.pinned);
        hasMetaDiff = true;
      }
      const prevNote = (oldVer.note || '').trim();
      const nextNote = (v.note || '').trim();
      if (nextNote !== prevNote) {
        mp.note = nextNote ? nextNote : null;
        hasMetaDiff = true;
      }
      if (v.filePath !== oldVer.filePath) {
        mp.filePath = v.filePath;
        hasMetaDiff = true;
      }
      if ((v.groupId || '') !== (oldVer.groupId || '')) {
        mp.groupId = v.groupId?.trim() ? v.groupId.trim() : null;
        hasMetaDiff = true;
      }
      if ((v.groupLabel || '') !== (oldVer.groupLabel || '')) {
        mp.groupLabel = v.groupLabel?.trim() ? v.groupLabel.trim() : null;
        hasMetaDiff = true;
      }
      if (hasMetaDiff) {
        updated.push(v);
        metadataPatches[v.id] = mp;
      }
    }
    const deleted = prevVersions.filter((v) => !nextIds.has(v.id)).map((v) => v.id);
    // Transmit ONLY modified + added snapshots (never re-send untouched teammate versions or stale deleted ones)
    patch.versions = [...updated, ...added];
    patch.addedVersionIds = added.map((v) => v.id);
    patch.updatedVersionIds = updated.map((v) => v.id);
    if (Object.keys(metadataPatches).length > 0) {
      patch.versionMetadataPatches = metadataPatches;
    }
    patch.knownVersionIds = prevVersions.map((v) => v.id);
    if (deleted.length > 0) {
      patch.deletedVersionIds = deleted;
    }
  }
  if ('activeVersionByKey' in patch || clearedProjectKeys.includes('activeVersionByKey')) {
    const prevMap = prev.activeVersionByKey || {};
    const nextMap = next.activeVersionByKey || {};
    const allKeys = new Set([...Object.keys(prevMap), ...Object.keys(nextMap)]);
    const changedKeys: string[] = [];
    for (const k of allKeys) {
      if (prevMap[k] !== nextMap[k]) changedKeys.push(k);
    }
    if (changedKeys.length > 0) {
      patch.changedActiveVersionKeys = changedKeys;
    }
    if (!patch.knownVersionIds) {
      patch.knownVersionIds = prevVersions.map((v) => v.id);
    }
  }
  return patch;
}

/**
 * Coalesces an ordered sequence of unacknowledged client `ProjectPatchPayload`s for the same project
 * into a single atomic `ProjectPatchPayload` (used during `beforeunload` / `pagehide` keepalive replay).
 *
 * Crucial invariant: ALWAYS retains the earliest `baseProductGraph` / `baseFiles` / `knownVersionIds`
 * across all patches in the bucket — even if Patch #1 was already dispatched on a non-keepalive socket —
 * because 3-way merging `(base = G0, incoming = G_n)` against server `current` converges identically to
 * `G_n` (+ any orthogonal teammate edits) BOTH when `current === G0` (Patch #1 aborted before reaching
 * server) AND when `current === G1` (Patch #1 committed before unload)!
 */
export function coalesceProjectPatchPayloads(
  patches: readonly ProjectPatchPayload[]
): ProjectPatchPayload {
  if (patches.length === 0) return {};
  if (patches.length === 1) return { ...patches[0] };

  let combined: ProjectPatchPayload = {};
  const supersededSeqs: number[] = [];

  for (let i = 0; i < patches.length; i += 1) {
    const cur = patches[i];
    if (
      i < patches.length - 1 &&
      typeof cur.clientPatchSeq === 'number' &&
      Number.isFinite(cur.clientPatchSeq) &&
      cur.clientPatchSeq > 0
    ) {
      supersededSeqs.push(cur.clientPatchSeq);
    }

    const prevBaseGraph = combined.baseProductGraph;
    const prevFiles = combined.files;
    const prevBaseFiles = combined.baseFiles;
    const prevUpdatedFiles = combined.updatedFilePaths;
    const prevDeletedFiles = combined.deletedFilePaths;
    const prevRestoredFiles = combined.restoredFilePaths;
    const prevClearedKeys = combined.clearedProjectKeys;
    const prevVersions = combined.versions;
    const prevAddedVersionIds = combined.addedVersionIds;
    const prevUpdatedVersionIds = combined.updatedVersionIds;
    const prevDeletedVersionIds = combined.deletedVersionIds;
    const prevVersionMetaPatches = combined.versionMetadataPatches;
    const prevKnownVersionIds = combined.knownVersionIds;
    const prevActiveVersionByKey = combined.activeVersionByKey;
    const prevChangedActiveKeys = combined.changedActiveVersionKeys;
    const prevBackupBeforeOverwrite = combined.backupServerBeforeOverwrite;
    const prevReplaceSketch = combined.replaceSketchScene;
    const prevSketchElementPatches = combined.sketchElementPatches;
    const prevSketchAppStateVisual = combined.sketchAppStateVisual;

    combined = { ...combined, ...cur };

    // 1. ProductGraph base: ALWAYS keep earliest baseProductGraph so aborted in-flight patches never lose baseline
    if (prevBaseGraph && cur.baseProductGraph) {
      combined.baseProductGraph = prevBaseGraph;
    } else if (prevBaseGraph && !cur.baseProductGraph) {
      combined.baseProductGraph = prevBaseGraph;
    }

    // 2. Files delta & baseFiles
    if (prevFiles || cur.files) {
      const nextFiles: Record<string, string> = { ...(prevFiles || {}), ...(cur.files || {}) };
      for (const delFp of cur.deletedFilePaths || []) {
        delete nextFiles[delFp];
      }
      combined.files = nextFiles;
    }
    if (prevBaseFiles || cur.baseFiles) {
      combined.baseFiles = { ...(cur.baseFiles || {}), ...(prevBaseFiles || {}) };
    }
    if (prevUpdatedFiles || cur.updatedFilePaths || prevDeletedFiles || cur.deletedFilePaths) {
      const upSet = new Set([...(prevUpdatedFiles || []), ...(cur.updatedFilePaths || [])]);
      const delSet = new Set([...(prevDeletedFiles || []), ...(cur.deletedFilePaths || [])]);
      for (const fp of cur.updatedFilePaths || []) delSet.delete(fp);
      for (const fp of cur.deletedFilePaths || []) upSet.delete(fp);
      if (upSet.size > 0) combined.updatedFilePaths = Array.from(upSet);
      else delete combined.updatedFilePaths;
      if (delSet.size > 0) combined.deletedFilePaths = Array.from(delSet);
      else delete combined.deletedFilePaths;
    }
    if (prevRestoredFiles || cur.restoredFilePaths) {
      const restSet = new Set([...(prevRestoredFiles || []), ...(cur.restoredFilePaths || [])]);
      for (const fp of cur.deletedFilePaths || []) restSet.delete(fp);
      if (restSet.size > 0) combined.restoredFilePaths = Array.from(restSet);
      else delete combined.restoredFilePaths;
    }

    // 3. Top-level clearedProjectKeys ('stageSync' | 'activeVersionByKey' | 'resourceLock')
    const curNullResourceLock =
      'resourceLock' in cur &&
      ((cur as Record<string, unknown>).resourceLock === null ||
        (cur.resourceLock !== undefined && sanitizeResourceLockMap(cur.resourceLock) === undefined));
    if (prevClearedKeys || cur.clearedProjectKeys || curNullResourceLock) {
      const cleared = new Set([...(prevClearedKeys || []), ...(cur.clearedProjectKeys || [])]);
      if ('stageSync' in cur && cur.stageSync !== undefined) cleared.delete('stageSync');
      if ('activeVersionByKey' in cur && cur.activeVersionByKey !== undefined) {
        cleared.delete('activeVersionByKey');
      }
      if (curNullResourceLock) {
        cleared.add('resourceLock');
      } else if ('resourceLock' in cur && sanitizeResourceLockMap(cur.resourceLock) !== undefined) {
        cleared.delete('resourceLock');
      }
      if (cleared.size > 0) {
        combined.clearedProjectKeys = Array.from(cleared);
      } else {
        delete combined.clearedProjectKeys;
      }
    }
    if (combined.clearedProjectKeys?.includes('stageSync') && !('stageSync' in cur)) {
      delete combined.stageSync;
    }
    if (
      combined.clearedProjectKeys?.includes('activeVersionByKey') &&
      !('activeVersionByKey' in cur)
    ) {
      delete combined.activeVersionByKey;
    }
    if (
      combined.clearedProjectKeys?.includes('resourceLock') &&
      (curNullResourceLock || !('resourceLock' in cur))
    ) {
      delete combined.resourceLock;
    }

    // 4. Versions & activeVersionByKey deltas
    if (prevKnownVersionIds && cur.knownVersionIds) {
      combined.knownVersionIds = prevKnownVersionIds;
    } else if (prevKnownVersionIds) {
      combined.knownVersionIds = prevKnownVersionIds;
    }
    if (
      prevVersions !== undefined ||
      cur.versions !== undefined ||
      prevDeletedVersionIds ||
      cur.deletedVersionIds ||
      prevVersionMetaPatches ||
      cur.versionMetadataPatches
    ) {
      const curDelSet = new Set(cur.deletedVersionIds || []);
      const allDelSet = new Set([
        ...(prevDeletedVersionIds || []),
        ...(cur.deletedVersionIds || []),
      ]);
      const addedSet = new Set([
        ...(prevAddedVersionIds || []).filter((id) => !curDelSet.has(id)),
        ...(cur.addedVersionIds || []),
      ]);
      for (const addId of cur.addedVersionIds || []) {
        allDelSet.delete(addId);
      }
      const updatedSet = new Set([
        ...(prevUpdatedVersionIds || []).filter((id) => !curDelSet.has(id) && !addedSet.has(id)),
        ...(cur.updatedVersionIds || []).filter((id) => !addedSet.has(id)),
      ]);
      const verById = new Map<string, ArtifactVersionRecord>();
      for (const v of prevVersions || []) {
        if (!curDelSet.has(v.id)) verById.set(v.id, v);
      }
      for (const v of cur.versions || []) {
        if (!curDelSet.has(v.id)) verById.set(v.id, v);
      }
      if (prevVersions !== undefined || cur.versions !== undefined) {
        combined.versions = Array.from(verById.values());
      }
      if (addedSet.size > 0 || prevAddedVersionIds || cur.addedVersionIds) {
        combined.addedVersionIds = Array.from(addedSet);
      }
      if (updatedSet.size > 0 || prevUpdatedVersionIds || cur.updatedVersionIds) {
        combined.updatedVersionIds = Array.from(updatedSet);
      }
      if (allDelSet.size > 0) {
        combined.deletedVersionIds = Array.from(allDelSet);
      } else {
        delete combined.deletedVersionIds;
      }
      if (prevVersionMetaPatches || cur.versionMetadataPatches) {
        const nextMeta: Record<string, VersionMetadataPatch> = {};
        for (const [vid, mp] of Object.entries(prevVersionMetaPatches || {})) {
          if (!curDelSet.has(vid)) nextMeta[vid] = { ...mp };
        }
        for (const [vid, mp] of Object.entries(cur.versionMetadataPatches || {})) {
          if (!curDelSet.has(vid)) nextMeta[vid] = { ...(nextMeta[vid] || {}), ...mp };
        }
        if (Object.keys(nextMeta).length > 0) {
          combined.versionMetadataPatches = nextMeta;
        } else {
          delete combined.versionMetadataPatches;
        }
      }
    }
    if (prevChangedActiveKeys || cur.changedActiveVersionKeys) {
      combined.changedActiveVersionKeys = Array.from(
        new Set([...(prevChangedActiveKeys || []), ...(cur.changedActiveVersionKeys || [])])
      );
    }
    if (
      prevActiveVersionByKey &&
      cur.activeVersionByKey &&
      !cur.clearedProjectKeys?.includes('activeVersionByKey')
    ) {
      const mergedActive = { ...prevActiveVersionByKey, ...cur.activeVersionByKey };
      if (cur.changedActiveVersionKeys) {
        for (const k of cur.changedActiveVersionKeys) {
          if (!(k in cur.activeVersionByKey)) {
            delete mergedActive[k];
          }
        }
      }
      combined.activeVersionByKey = mergedActive;
    }

    // 5. Sketch CRDT element patches & overwrite flags
    if (prevBackupBeforeOverwrite || cur.backupServerBeforeOverwrite) {
      combined.backupServerBeforeOverwrite = true;
    }
    if (typeof cur.sketchSceneJson === 'string') {
      delete combined.sketchElementPatches;
      delete combined.sketchAppStateVisual;
      if (prevReplaceSketch && cur.replaceSketchScene === undefined) {
        combined.replaceSketchScene = true;
      }
    } else if (prevSketchElementPatches || cur.sketchElementPatches) {
      if (typeof combined.sketchSceneJson === 'string') {
        if (cur.sketchElementPatches && cur.sketchElementPatches.length > 0) {
          combined.sketchSceneJson = applySketchElementPatchesCrdt(
            combined.sketchSceneJson,
            cur.sketchElementPatches,
            cur.sketchAppStateVisual
          ).json;
        }
        delete combined.sketchElementPatches;
        delete combined.sketchAppStateVisual;
      } else {
        combined.sketchElementPatches = [
          ...(prevSketchElementPatches || []),
          ...(cur.sketchElementPatches || []),
        ];
        if (prevSketchAppStateVisual || cur.sketchAppStateVisual) {
          combined.sketchAppStateVisual = {
            ...(prevSketchAppStateVisual || {}),
            ...(cur.sketchAppStateVisual || {}),
          };
        }
      }
    }
  }

  if (supersededSeqs.length > 0) {
    const existingSup = Array.isArray(combined.supersededClientPatchSeqs)
      ? combined.supersededClientPatchSeqs
      : [];
    combined.supersededClientPatchSeqs = Array.from(new Set([...existingSup, ...supersededSeqs]));
  }
  return combined;
}

function resolveSurvivingAncestor(
  startParentId: string | null,
  lookupById: Map<string, ArtifactVersionRecord>,
  survivingIds: Set<string>
): string | null {
  let curr = startParentId;
  const visited = new Set<string>();
  while (curr && !visited.has(curr)) {
    visited.add(curr);
    if (survivingIds.has(curr)) return curr;
    curr = lookupById.get(curr)?.parentVersionId ?? null;
  }
  return null;
}

/**
 * Safely applies a partial client PUT patch onto the freshest persisted ProjectRecord on disk.
 * Preserves server-appended versions/messages and concurrent teammate edits/deletes/screens,
 * enforces server-side version author attribution when `options.actor` is supplied, and
 * auto-backups unarchived live server canvas content before overwrite/delete.
 */
export function applyProjectPatch(
  existing: ProjectRecord,
  patch: ProjectPatchPayload,
  options?: ApplyProjectPatchOptions
): ProjectRecord {
  const normalizedExisting = normalizeProjectWireframeCompat(existing);
  const {
    deletedVersionIds,
    addedVersionIds,
    updatedVersionIds,
    versionMetadataPatches,
    knownVersionIds,
    changedActiveVersionKeys,
    clearedProjectKeys,
    updatedFilePaths,
    deletedFilePaths,
    backupServerBeforeOverwrite,
    restoredFilePaths,
    replaceSketchScene,
    sketchElementPatches,
    sketchAppStateVisual,
    baseFiles,
    baseProductGraph,
    collabClientId: _ignoreCollabClientId,
    clientPatchSeq: _ignoreClientPatchSeq,
    supersededClientPatchSeqs: _ignoreSupersededClientPatchSeqs,
    ...recordPatch
  } = patch;
  const mergeSummary: ApplyProjectPatchMergeSummary = {
    mergedFiles: [],
    conflictFiles: [],
    sketchCrdtMerged: false,
  };
  const concurrentConflictBackups: Array<{ filePath: string; serverHtml: string }> = [];
  const restoredFileSet =
    Array.isArray(restoredFilePaths) && restoredFilePaths.length > 0
      ? new Set(
          restoredFilePaths.filter((fp): fp is string => typeof fp === 'string' && fp.trim().length > 0)
        )
      : undefined;
  const hasExplicitFileDelta =
    Array.isArray(updatedFilePaths) || Array.isArray(deletedFilePaths);
  const updatedFileSet = Array.isArray(updatedFilePaths)
    ? new Set(
        updatedFilePaths.filter((fp): fp is string => typeof fp === 'string' && fp.trim().length > 0)
      )
    : undefined;
  const deletedFileSet =
    Array.isArray(deletedFilePaths) && deletedFilePaths.length > 0
      ? new Set(
          deletedFilePaths.filter((fp): fp is string => typeof fp === 'string' && fp.trim().length > 0)
        )
      : undefined;

  const cleanBaseFiles =
    baseFiles && typeof baseFiles === 'object' && !Array.isArray(baseFiles)
      ? baseFiles
      : undefined;
  const clearedProjectKeySet =
    Array.isArray(clearedProjectKeys) && clearedProjectKeys.length > 0
      ? new Set(
          clearedProjectKeys.filter(
            (k): k is 'stageSync' | 'activeVersionByKey' | 'resourceLock' =>
              k === 'stageSync' || k === 'activeVersionByKey' || k === 'resourceLock'
          )
        )
      : undefined;
  const explicitNullStageSync =
    'stageSync' in recordPatch && (recordPatch as Record<string, unknown>).stageSync === null;
  const explicitNullActiveVersionByKey =
    'activeVersionByKey' in recordPatch &&
    (recordPatch as Record<string, unknown>).activeVersionByKey === null;
  const sanitizedPatchResourceLock =
    'resourceLock' in recordPatch ? sanitizeResourceLockMap(recordPatch.resourceLock) : undefined;
  const explicitClearResourceLock =
    'resourceLock' in recordPatch &&
    ((recordPatch as Record<string, unknown>).resourceLock === null ||
      sanitizedPatchResourceLock === undefined);

  let effectiveRecordPatch = { ...recordPatch };
  if (explicitNullStageSync) {
    delete effectiveRecordPatch.stageSync;
  }
  if (explicitNullActiveVersionByKey) {
    delete effectiveRecordPatch.activeVersionByKey;
  }
  if ('resourceLock' in recordPatch) {
    if (sanitizedPatchResourceLock) {
      effectiveRecordPatch.resourceLock = sanitizedPatchResourceLock;
    } else {
      delete effectiveRecordPatch.resourceLock;
    }
  }

  // CRDT element-level merge for Sketch scenes unless caller explicitly requests full replacement (Clear / Version Restore)
  if (
    typeof recordPatch.sketchSceneJson === 'string' &&
    !replaceSketchScene &&
    !backupServerBeforeOverwrite &&
    typeof normalizedExisting.sketchSceneJson === 'string' &&
    normalizedExisting.sketchSceneJson.trim().length > 0
  ) {
    const crdtResult = mergeSketchSceneJsonCrdtWithMeta(
      normalizedExisting.sketchSceneJson,
      recordPatch.sketchSceneJson
    );
    effectiveRecordPatch.sketchSceneJson = crdtResult.json;
    mergeSummary.sketchCrdtMerged = crdtResult.mergedFromExisting;
  } else if (
    typeof recordPatch.sketchSceneJson !== 'string' &&
    Array.isArray(sketchElementPatches) &&
    sketchElementPatches.length > 0
  ) {
    const crdtResult = applySketchElementPatchesCrdt(
      normalizedExisting.sketchSceneJson,
      sketchElementPatches,
      sketchAppStateVisual
    );
    effectiveRecordPatch.sketchSceneJson = crdtResult.json;
    mergeSummary.sketchCrdtMerged = crdtResult.mergedFromExisting;
  } else if (typeof recordPatch.sketchSceneJson === 'string') {
    effectiveRecordPatch.sketchSceneJson = sanitizeExcalidrawSceneJson(
      recordPatch.sketchSceneJson
    ).json;
  }

  // Three-way field-level merge for Stage 1 ProductGraph when baseProductGraph is supplied,
  // plus defensive field-level merging/sanitization so partial API PUT patches can never wipe
  // required arrays/objects (`genuiSurfaces`, `tensionCards`, `screens`, `tweaks`) to `undefined`.
  if (
    !restoredFileSet &&
    effectiveRecordPatch.productGraph &&
    typeof effectiveRecordPatch.productGraph === 'object' &&
    !Array.isArray(effectiveRecordPatch.productGraph)
  ) {
    const incomingGraph = effectiveRecordPatch.productGraph as Partial<ProductGraph>;
    const rawIncomingGraph = effectiveRecordPatch.productGraph as unknown as Record<string, unknown>;
    const existingGraph = normalizedExisting.productGraph;
    const hasBaseGraph = Boolean(
      baseProductGraph && typeof baseProductGraph === 'object' && !Array.isArray(baseProductGraph)
    );

    const sanitizedDesignSystemLocked =
      rawIncomingGraph.designSystemLocked === null
        ? undefined
        : typeof rawIncomingGraph.designSystemLocked === 'boolean'
          ? rawIncomingGraph.designSystemLocked
          : hasBaseGraph
            ? undefined
            : existingGraph.designSystemLocked;

    const sanitizedBrandKitId = ((): string | undefined => {
      if ('brandKitId' in rawIncomingGraph) {
        if (rawIncomingGraph.brandKitId === null || rawIncomingGraph.brandKitId === undefined) {
          return undefined;
        }
        if (typeof rawIncomingGraph.brandKitId === 'string') {
          const trimmed = rawIncomingGraph.brandKitId.trim();
          return trimmed || undefined;
        }
        return existingGraph.brandKitId;
      }
      return hasBaseGraph ? undefined : existingGraph.brandKitId;
    })();

    const sanitizedBoundResourceUris = ((): string[] | undefined => {
      if ('boundResourceUris' in rawIncomingGraph) {
        if (
          rawIncomingGraph.boundResourceUris === null ||
          rawIncomingGraph.boundResourceUris === undefined
        ) {
          return undefined;
        }
        if (Array.isArray(rawIncomingGraph.boundResourceUris)) {
          const cleaned = Array.from(
            new Set(
              rawIncomingGraph.boundResourceUris
                .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
                .map((u) => u.trim())
            )
          );
          return cleaned.length > 0 ? cleaned : undefined;
        }
        return existingGraph.boundResourceUris && existingGraph.boundResourceUris.length > 0
          ? existingGraph.boundResourceUris
          : undefined;
      }
      if (hasBaseGraph) return undefined;
      return existingGraph.boundResourceUris && existingGraph.boundResourceUris.length > 0
        ? existingGraph.boundResourceUris
        : undefined;
    })();

    const sanitizedWireframeConfig = ((): ProductGraph['wireframeConfig'] => {
      if (rawIncomingGraph.wireframeConfig === null) return undefined;
      if (
        rawIncomingGraph.wireframeConfig &&
        typeof rawIncomingGraph.wireframeConfig === 'object' &&
        !Array.isArray(rawIncomingGraph.wireframeConfig)
      ) {
        const incWf = rawIncomingGraph.wireframeConfig as Record<string, unknown>;
        const nextWf: NonNullable<ProductGraph['wireframeConfig']> = hasBaseGraph
          ? {}
          : { ...(existingGraph.wireframeConfig || {}) };
        if ('device' in incWf) {
          if (incWf.device === null || incWf.device === '' || incWf.device === undefined) {
            delete nextWf.device;
          } else {
            nextWf.device = normalizeWireframeDevice(incWf.device);
          }
        }
        if ('layout' in incWf) {
          if (incWf.layout === null || incWf.layout === '' || incWf.layout === undefined) {
            delete nextWf.layout;
          } else {
            nextWf.layout = normalizeWireframeLayout(incWf.layout);
          }
        }
        return nextWf;
      }
      return hasBaseGraph ? undefined : existingGraph.wireframeConfig;
    })();

    const sanitizedPrototypeConfig = ((): ProductGraph['prototypeConfig'] => {
      if (rawIncomingGraph.prototypeConfig === null) return undefined;
      if (
        rawIncomingGraph.prototypeConfig &&
        typeof rawIncomingGraph.prototypeConfig === 'object' &&
        !Array.isArray(rawIncomingGraph.prototypeConfig)
      ) {
        const incProto = rawIncomingGraph.prototypeConfig as Record<string, unknown>;
        const isFullProtoSnapshot = hasBaseGraph || 'architecture' in incProto;
        const arch =
          'architecture' in incProto &&
          incProto.architecture !== undefined &&
          incProto.architecture !== null
            ? normalizePrototypeArchitecture(incProto.architecture)
            : normalizePrototypeArchitecture(existingGraph.prototypeConfig?.architecture);
        let entry: string | undefined;
        if ('entryFilePath' in incProto) {
          entry =
            typeof incProto.entryFilePath === 'string' && incProto.entryFilePath.trim()
              ? incProto.entryFilePath.trim()
              : undefined;
        } else if (isFullProtoSnapshot) {
          entry = undefined;
        } else {
          entry = existingGraph.prototypeConfig?.entryFilePath;
        }
        let allowExternalAssets: boolean | undefined;
        if ('allowExternalAssets' in incProto) {
          allowExternalAssets =
            typeof incProto.allowExternalAssets === 'boolean'
              ? incProto.allowExternalAssets
              : undefined;
        } else if (hasBaseGraph) {
          allowExternalAssets = undefined;
        } else {
          allowExternalAssets = existingGraph.prototypeConfig?.allowExternalAssets;
        }
        return {
          architecture: arch,
          ...(entry ? { entryFilePath: entry } : {}),
          ...(typeof allowExternalAssets === 'boolean' ? { allowExternalAssets } : {}),
        };
      }
      return hasBaseGraph ? undefined : existingGraph.prototypeConfig;
    })();

    const sanitizedTweaks = ((): ProductGraph['tweaks'] => {
      if (
        incomingGraph.tweaks &&
        typeof incomingGraph.tweaks === 'object' &&
        !Array.isArray(incomingGraph.tweaks)
      ) {
        const incTw = incomingGraph.tweaks as unknown as Record<string, unknown>;
        const isFullTweaksSnapshot =
          hasBaseGraph ||
          (typeof incTw.densityScale === 'number' &&
            typeof incTw.fontMood === 'string' &&
            typeof incTw.darkMode === 'boolean');
        return applyDesignTweaksPatch(existingGraph.tweaks, incTw as DesignTweaksPatch, {
          replaceOptionalIfOmitted: isFullTweaksSnapshot,
        });
      }
      return existingGraph.tweaks;
    })();

    const sanitizedIncoming: ProductGraph = {
      ...existingGraph,
      ...incomingGraph,
      brief: typeof incomingGraph.brief === 'string' ? incomingGraph.brief : existingGraph.brief,
      activeTensionId:
        rawIncomingGraph.activeTensionId === null
          ? ''
          : typeof incomingGraph.activeTensionId === 'string'
            ? incomingGraph.activeTensionId
            : hasBaseGraph
              ? ''
              : existingGraph.activeTensionId,
      tensionCards: Array.isArray(incomingGraph.tensionCards)
        ? incomingGraph.tensionCards
        : existingGraph.tensionCards || [],
      genuiSurfaces: Array.isArray(incomingGraph.genuiSurfaces)
        ? incomingGraph.genuiSurfaces
        : existingGraph.genuiSurfaces || [],
      designSystemSlug:
        typeof incomingGraph.designSystemSlug === 'string' && incomingGraph.designSystemSlug.trim()
          ? incomingGraph.designSystemSlug
          : existingGraph.designSystemSlug,
      wireframeTemplateSlug:
        typeof incomingGraph.wireframeTemplateSlug === 'string' &&
        incomingGraph.wireframeTemplateSlug.trim()
          ? incomingGraph.wireframeTemplateSlug
          : existingGraph.wireframeTemplateSlug,
      prototypeTemplateSlug:
        typeof incomingGraph.prototypeTemplateSlug === 'string' &&
        incomingGraph.prototypeTemplateSlug.trim()
          ? incomingGraph.prototypeTemplateSlug
          : existingGraph.prototypeTemplateSlug,
      tweaks: sanitizedTweaks,
      screens: Array.isArray(incomingGraph.screens)
        ? incomingGraph.screens
        : existingGraph.screens || [],
    };
    if (sanitizedDesignSystemLocked !== undefined) {
      sanitizedIncoming.designSystemLocked = sanitizedDesignSystemLocked;
    } else {
      delete sanitizedIncoming.designSystemLocked;
    }
    if (sanitizedBrandKitId !== undefined) {
      sanitizedIncoming.brandKitId = sanitizedBrandKitId;
    } else {
      delete sanitizedIncoming.brandKitId;
    }
    if (sanitizedBoundResourceUris !== undefined && sanitizedBoundResourceUris.length > 0) {
      sanitizedIncoming.boundResourceUris = sanitizedBoundResourceUris;
    } else {
      delete sanitizedIncoming.boundResourceUris;
    }
    if (sanitizedWireframeConfig !== undefined) {
      sanitizedIncoming.wireframeConfig = sanitizedWireframeConfig;
    } else {
      delete sanitizedIncoming.wireframeConfig;
    }
    if (sanitizedPrototypeConfig !== undefined) {
      sanitizedIncoming.prototypeConfig = sanitizedPrototypeConfig;
    } else {
      delete sanitizedIncoming.prototypeConfig;
    }

    if (hasBaseGraph) {
      const serverGraphChangedFromBase = !areJsonValuesDeepEqual(baseProductGraph, existingGraph);
      const mergedGraph = mergeProductGraphThreeWay(
        baseProductGraph,
        existingGraph,
        sanitizedIncoming
      );
      effectiveRecordPatch.productGraph = mergedGraph;
      if (
        serverGraphChangedFromBase ||
        (mergedGraph !== sanitizedIncoming &&
          !areJsonValuesDeepEqual(mergedGraph, sanitizedIncoming) &&
          JSON.stringify(mergedGraph) !== JSON.stringify(sanitizedIncoming))
      ) {
        mergeSummary.productGraphMerged = true;
      }
    } else {
      effectiveRecordPatch.productGraph = sanitizedIncoming;
    }
  } else if ('productGraph' in effectiveRecordPatch && !restoredFileSet) {
    // Reject non-object productGraph values cleanly instead of corrupting the record
    delete effectiveRecordPatch.productGraph;
  }

  if (restoredFileSet && recordPatch.files && typeof recordPatch.files === 'object') {
    const mergedRestoreFiles: Record<string, string> = { ...(normalizedExisting.files || {}) };
    for (const fp of restoredFileSet) {
      if (typeof recordPatch.files[fp] === 'string') {
        mergedRestoreFiles[fp] = recordPatch.files[fp];
      }
    }
    let mergedRestoreGraph = normalizedExisting.productGraph;
    if (recordPatch.productGraph) {
      const existingScreens = normalizedExisting.productGraph.screens || [];
      const existingPaths = new Set(existingScreens.map((s) => s.filePath));
      const addedRevivedScreens = (recordPatch.productGraph.screens || []).filter(
        (s) => restoredFileSet.has(s.filePath) && !existingPaths.has(s.filePath)
      );
      const nextScreens =
        addedRevivedScreens.length > 0
          ? [...existingScreens, ...addedRevivedScreens]
          : existingScreens;
      const shouldPromoteMulti =
        Object.keys(mergedRestoreFiles).length >= 2 &&
        normalizedExisting.productGraph.prototypeConfig?.architecture === 'single-spa' &&
        recordPatch.productGraph.prototypeConfig?.architecture === 'multi-page';
      mergedRestoreGraph = {
        ...normalizedExisting.productGraph,
        screens: nextScreens,
        ...(shouldPromoteMulti
          ? {
              prototypeConfig: {
                ...normalizedExisting.productGraph.prototypeConfig,
                architecture: 'multi-page' as const,
              },
            }
          : {}),
      };
    }
    effectiveRecordPatch = {
      ...effectiveRecordPatch,
      files: mergedRestoreFiles,
      productGraph: mergedRestoreGraph,
    };
  } else if (hasExplicitFileDelta && recordPatch.files && typeof recordPatch.files === 'object') {
    const mergedDeltaFiles: Record<string, string> = { ...(normalizedExisting.files || {}) };
    for (const fp of updatedFileSet || []) {
      const incomingHtml = recordPatch.files[fp];
      if (typeof incomingHtml !== 'string') continue;
      const serverHtml = normalizedExisting.files?.[fp];
      const baseHtml = cleanBaseFiles?.[fp];
      if (
        typeof baseHtml === 'string' &&
        typeof serverHtml === 'string' &&
        serverHtml !== baseHtml &&
        incomingHtml !== serverHtml
      ) {
        const res = threeWayMergeText(baseHtml, serverHtml, incomingHtml);
        mergedDeltaFiles[fp] = res.merged;
        if (res.hasConflict) {
          mergeSummary.conflictFiles.push(fp);
          concurrentConflictBackups.push({ filePath: fp, serverHtml });
        } else if (res.combinedBothSides) {
          mergeSummary.mergedFiles.push(fp);
        }
      } else {
        mergedDeltaFiles[fp] = incomingHtml;
      }
    }
    for (const fp of deletedFileSet || []) {
      delete mergedDeltaFiles[fp];
    }
    let mergedDeltaGraph = effectiveRecordPatch.productGraph;
    if (mergedDeltaGraph) {
      const incomingScreens = mergedDeltaGraph.screens || [];
      const incomingPaths = new Set(incomingScreens.map((s) => s.filePath));
      // Preserve ScreenSpecs of concurrently added teammate pages that survived in `mergedDeltaFiles`
      const concurrentServerScreens = (normalizedExisting.productGraph.screens || []).filter(
        (s) =>
          s.filePath in mergedDeltaFiles &&
          !deletedFileSet?.has(s.filePath) &&
          !incomingPaths.has(s.filePath)
      );
      if (concurrentServerScreens.length > 0) {
        mergedDeltaGraph = {
          ...mergedDeltaGraph,
          screens: [...incomingScreens, ...concurrentServerScreens],
        };
      }
    }
    effectiveRecordPatch = {
      ...effectiveRecordPatch,
      files: mergedDeltaFiles,
      ...(mergedDeltaGraph ? { productGraph: mergedDeltaGraph } : {}),
    };
  } else if (
    !hasExplicitFileDelta &&
    cleanBaseFiles &&
    recordPatch.files &&
    typeof recordPatch.files === 'object'
  ) {
    const mergedFullFiles: Record<string, string> = { ...recordPatch.files };
    for (const [fp, incomingHtml] of Object.entries(recordPatch.files)) {
      if (typeof incomingHtml !== 'string') continue;
      const serverHtml = normalizedExisting.files?.[fp];
      const baseHtml = cleanBaseFiles[fp];
      if (
        typeof baseHtml === 'string' &&
        typeof serverHtml === 'string' &&
        serverHtml !== baseHtml &&
        incomingHtml !== serverHtml
      ) {
        const res = threeWayMergeText(baseHtml, serverHtml, incomingHtml);
        mergedFullFiles[fp] = res.merged;
        if (res.hasConflict) {
          mergeSummary.conflictFiles.push(fp);
          concurrentConflictBackups.push({ filePath: fp, serverHtml });
        } else if (res.combinedBothSides) {
          mergeSummary.mergedFiles.push(fp);
        }
      }
    }
    effectiveRecordPatch = {
      ...effectiveRecordPatch,
      files: mergedFullFiles,
    };
  }

  const next: ProjectRecord = normalizeProjectWireframeCompat({
    ...normalizedExisting,
    ...effectiveRecordPatch,
    id: normalizedExisting.id,
    workspaceId: normalizedExisting.workspaceId,
  });
  if (clearedProjectKeySet?.has('stageSync') || explicitNullStageSync || next.stageSync === undefined) {
    delete next.stageSync;
  }
  if (
    clearedProjectKeySet?.has('resourceLock') ||
    explicitClearResourceLock ||
    next.resourceLock === undefined
  ) {
    delete next.resourceLock;
  }
  const deletedSet =
    Array.isArray(deletedVersionIds) && deletedVersionIds.length > 0
      ? new Set(deletedVersionIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
      : undefined;
  const hasExplicitDelta =
    Array.isArray(addedVersionIds) ||
    Array.isArray(updatedVersionIds) ||
    Array.isArray(knownVersionIds) ||
    Boolean(versionMetadataPatches && typeof versionMetadataPatches === 'object');
  const addedSet = Array.isArray(addedVersionIds)
    ? new Set(addedVersionIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
    : undefined;
  const updatedSet = Array.isArray(updatedVersionIds)
    ? new Set(updatedVersionIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
    : undefined;
  const cleanMetaPatches =
    versionMetadataPatches && typeof versionMetadataPatches === 'object' && !Array.isArray(versionMetadataPatches)
      ? versionMetadataPatches
      : undefined;
  const knownSet = Array.isArray(knownVersionIds)
    ? new Set(knownVersionIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
    : undefined;
  const changedActiveKeySet = Array.isArray(changedActiveVersionKeys)
    ? new Set(
        changedActiveVersionKeys.filter((k): k is string => typeof k === 'string' && k.length > 0)
      )
    : undefined;

  const existingVersions = normalizedExisting.versions || [];
  const existingById = new Map(existingVersions.map((v) => [v.id, v]));
  const incomingVersions = Array.isArray(recordPatch.versions) ? recordPatch.versions : [];

  // Detect screen file renames (`oldFp -> newFp`) so concurrently created teammate versions on `oldFp` migrate cleanly
  const detectedScreenRenames = new Map<string, string>();
  if (deletedFileSet && updatedFileSet && cleanMetaPatches) {
    for (const [vid, mp] of Object.entries(cleanMetaPatches)) {
      if (!mp || typeof mp.filePath !== 'string') continue;
      const oldVer = existingById.get(vid);
      if (
        oldVer &&
        oldVer.kind !== 'excalidraw_scene' &&
        oldVer.filePath !== mp.filePath &&
        deletedFileSet.has(oldVer.filePath) &&
        updatedFileSet.has(mp.filePath)
      ) {
        const cleanTarget = sanitizeVersionFilePath(oldVer.kind, mp.filePath, oldVer.filePath);
        if (cleanTarget && cleanTarget !== oldVer.filePath) {
          detectedScreenRenames.set(oldVer.filePath, cleanTarget);
        }
      }
    }
  }

  if (Array.isArray(recordPatch.versions) || deletedSet || cleanMetaPatches) {
    let merged = mergeVersionsDedup(existingVersions, incomingVersions, {
      allowMetadataUpdate: true,
      deletedIds: deletedSet,
      allowedAddedIds: hasExplicitDelta ? addedSet ?? new Set<string>() : undefined,
      allowedUpdatedIds: hasExplicitDelta
        ? updatedSet ??
          (cleanMetaPatches ? new Set(Object.keys(cleanMetaPatches)) : new Set<string>())
        : undefined,
      metadataPatches: cleanMetaPatches,
      forceProjectId: normalizedExisting.id,
      actorForNew: options?.actor,
      stripActorForNew: options?.stripNewVersionActor,
    });
    if (detectedScreenRenames.size > 0) {
      merged = merged.map((v) => {
        if (v.kind === 'excalidraw_scene') return v;
        const renamedTo = detectedScreenRenames.get(v.filePath);
        return renamedTo ? { ...v, filePath: renamedTo } : v;
      });
    }
    const survivingIds = new Set(merged.map((v) => v.id));
    const preExistingSurviving = merged.filter((v) => existingById.has(v.id));
    merged = merged.map((v) => {
      if (v.parentVersionId && deletedSet?.has(v.parentVersionId)) {
        return {
          ...v,
          parentVersionId: resolveSurvivingAncestor(v.parentVersionId, existingById, survivingIds),
        };
      }
      if (
        !existingById.has(v.id) &&
        v.parentVersionId &&
        !survivingIds.has(v.parentVersionId)
      ) {
        const fromExisting = resolveSurvivingAncestor(v.parentVersionId, existingById, survivingIds);
        const fallbackParent =
          fromExisting ??
          resolveParentVersionId(
            {
              versions: preExistingSurviving,
              activeVersionByKey: normalizedExisting.activeVersionByKey,
            },
            v.kind,
            v.filePath
          );
        return {
          ...v,
          parentVersionId: fallbackParent && fallbackParent !== v.id ? fallbackParent : null,
        };
      }
      return v;
    });
    next.versions = merged;
  } else {
    next.versions = existingVersions;
  }

  // Concurrent delete safety net: if a client deletes a screen that a teammate edited on the server
  // without archiving yet, auto-backup the server's unarchived live HTML before removal.
  if (deletedFileSet && deletedFileSet.size > 0) {
    let safeDelVersions = next.versions || [];
    for (const delFp of deletedFileSet) {
      if (detectedScreenRenames.has(delFp)) continue;
      const serverHtml = normalizedExisting.files?.[delFp];
      if (typeof serverHtml !== 'string' || !serverHtml.trim()) continue;
      const alreadyArchived = safeDelVersions.some(
        (v) => v.kind === 'prototype_html' && v.filePath === delFp && v.content === serverHtml
      );
      if (!alreadyArchived) {
        safeDelVersions = ensureSnapshotBeforeOverwrite(
          { ...normalizedExisting, versions: safeDelVersions },
          {
            kind: 'prototype_html',
            filePath: delFp,
            label:
              options?.locale === 'en'
                ? `Auto-backup before screen delete (${delFp} · concurrent edit)`
                : `删除页面前自动备份（${delFp} · 并发改动）`,
          },
          undefined,
          options?.actor
        );
      }
    }
    next.versions = safeDelVersions;
  }

  // Sync newly added prototype_html snapshot content to the 3-way merged HTML when disjoint
  // concurrent teammate edits were automatically merged on the server.
  if (mergeSummary.mergedFiles.length > 0 && addedSet && addedSet.size > 0 && next.files) {
    const mergedFileSet = new Set(mergeSummary.mergedFiles);
    next.versions = (next.versions || []).map((v) => {
      if (
        v.kind === 'prototype_html' &&
        addedSet.has(v.id) &&
        mergedFileSet.has(v.filePath) &&
        typeof next.files[v.filePath] === 'string'
      ) {
        return { ...v, content: next.files[v.filePath] };
      }
      return v;
    });
  }

  // Concurrent 3-way HTML merge conflict safety net: if two users edited the EXACT same lines
  // of a page concurrently, automatically archive the superseded server HTML into Version History
  // so ZERO work is ever silently lost!
  if (concurrentConflictBackups.length > 0) {
    let safeConflictVersions = next.versions || [];
    for (const item of concurrentConflictBackups) {
      if (!item.serverHtml.trim()) continue;
      const alreadyArchived = safeConflictVersions.some(
        (v) =>
          v.kind === 'prototype_html' &&
          v.filePath === item.filePath &&
          v.content === item.serverHtml
      );
      if (!alreadyArchived) {
        safeConflictVersions = ensureSnapshotBeforeOverwrite(
          { ...normalizedExisting, versions: safeConflictVersions },
          {
            kind: 'prototype_html',
            filePath: item.filePath,
            label:
              options?.locale === 'en'
                ? `Concurrent edit backup (${item.filePath})`
                : `并发编辑自动备份（${item.filePath}）`,
          },
          undefined,
          options?.actor
        );
      }
    }
    next.versions = safeConflictVersions;
  }

  // Atomic concurrent-edit safety net: when restoring/checking out/manual-editing,
  // auto-archive any unarchived live server canvas state that differs from the incoming target.
  if (backupServerBeforeOverwrite) {
    let safeVersions = next.versions || [];
    if (
      typeof recordPatch.sketchSceneJson === 'string' &&
      computeSketchContentRev(normalizedExisting.sketchSceneJson).length > 0 &&
      !areSketchScenesEquivalent(normalizedExisting.sketchSceneJson, recordPatch.sketchSceneJson)
    ) {
      const alreadyArchived = safeVersions.some(
        (v) =>
          v.kind === 'excalidraw_scene' &&
          areSketchScenesEquivalent(v.content, normalizedExisting.sketchSceneJson)
      );
      if (!alreadyArchived) {
        safeVersions = ensureSnapshotBeforeOverwrite(
          { ...normalizedExisting, versions: safeVersions },
          {
            kind: 'excalidraw_scene',
            label:
              options?.locale === 'en'
                ? 'Auto-backup before restore (Sketch · concurrent edit)'
                : '恢复前自动备份（草图 · 并发改动）',
          },
          undefined,
          options?.actor
        );
      }
    }
    if (effectiveRecordPatch.files && typeof effectiveRecordPatch.files === 'object') {
      const targetFilesToGuard = restoredFileSet || updatedFileSet;
      for (const [fp, serverHtml] of Object.entries(normalizedExisting.files || {})) {
        if (targetFilesToGuard && !targetFilesToGuard.has(fp)) continue;
        if (typeof serverHtml !== 'string' || !serverHtml.trim()) continue;
        if (effectiveRecordPatch.files[fp] === serverHtml) continue;
        const alreadyArchived = safeVersions.some(
          (v) => v.kind === 'prototype_html' && v.filePath === fp && v.content === serverHtml
        );
        if (!alreadyArchived) {
          safeVersions = ensureSnapshotBeforeOverwrite(
            { ...normalizedExisting, versions: safeVersions },
            {
              kind: 'prototype_html',
              filePath: fp,
              label:
                options?.locale === 'en'
                  ? `Auto-backup before overwrite (${fp} · concurrent edit)`
                  : `覆盖前自动备份（${fp} · 并发改动）`,
            },
            undefined,
            options?.actor
          );
        }
      }
    }
    next.versions = safeVersions;
  }

  // Merge activeVersionByKey safely so concurrent teammate/Agent updates for other artifacts survive,
  // while client checkouts/restores, screen renames, and deleted version IDs are faithfully applied.
  if (
    recordPatch.activeVersionByKey ||
    changedActiveKeySet ||
    deletedSet ||
    detectedScreenRenames.size > 0
  ) {
    const survivingIds = new Set((next.versions || []).map((v) => v.id));
    const mergedActive: Record<string, string> = {};

    if (changedActiveKeySet) {
      // Delta-aware merge: preserve server heads for all keys the client did NOT change
      for (const [k, vid] of Object.entries(normalizedExisting.activeVersionByKey || {})) {
        const mappedKey = detectedScreenRenames.get(k) || k;
        if (survivingIds.has(vid)) {
          mergedActive[mappedKey] = vid;
        } else if (deletedSet?.has(vid)) {
          const rep = resolveSurvivingAncestor(vid, existingById, survivingIds);
          if (rep) mergedActive[mappedKey] = rep;
        }
      }
      for (const k of changedActiveKeySet) {
        const targetVid = recordPatch.activeVersionByKey?.[k];
        if (targetVid && survivingIds.has(targetVid)) {
          // If this key is the target of a screen rename and the server had a newer concurrent head
          // unknown to the client, preserve the newer concurrent head instead of reverting it.
          const serverHead = mergedActive[k];
          const serverHasNewerConcurrentHead = Boolean(
            detectedScreenRenames.size > 0 &&
              serverHead &&
              knownSet &&
              !knownSet.has(serverHead) &&
              !addedSet?.has(serverHead)
          );
          if (!serverHasNewerConcurrentHead) {
            mergedActive[k] = targetVid;
          }
        } else if (targetVid && deletedSet?.has(targetVid)) {
          const rep = resolveSurvivingAncestor(targetVid, existingById, survivingIds);
          if (rep) mergedActive[k] = rep;
          else delete mergedActive[k];
        } else {
          delete mergedActive[k];
        }
      }
    } else {
      const patchVersionIds = new Set(incomingVersions.map((v) => v.id));
      const sourceMap = recordPatch.activeVersionByKey || normalizedExisting.activeVersionByKey || {};
      for (const [k, vid] of Object.entries(sourceMap)) {
        const mappedKey = detectedScreenRenames.get(k) || k;
        if (survivingIds.has(vid)) {
          mergedActive[mappedKey] = vid;
        } else if (deletedSet?.has(vid)) {
          const rep = resolveSurvivingAncestor(vid, existingById, survivingIds);
          if (rep) mergedActive[mappedKey] = rep;
        }
      }

      if (recordPatch.activeVersionByKey && normalizedExisting.activeVersionByKey) {
        for (const [k, serverVid] of Object.entries(normalizedExisting.activeVersionByKey)) {
          const mappedKey = detectedScreenRenames.get(k) || k;
          const isConcurrentServerVersion = knownSet
            ? !knownSet.has(serverVid) &&
              !addedSet?.has(serverVid) &&
              !deletedSet?.has(serverVid) &&
              survivingIds.has(serverVid)
            : Boolean(recordPatch.versions) &&
              !patchVersionIds.has(serverVid) &&
              !deletedSet?.has(serverVid) &&
              survivingIds.has(serverVid);
          if (!isConcurrentServerVersion) continue;
          const clientVid = mergedActive[mappedKey];
          const clientCreatedNewForSameKey = Boolean(clientVid && !existingById.has(clientVid));
          if (!clientCreatedNewForSameKey) {
            mergedActive[mappedKey] = serverVid;
          }
        }
      }
    }

    next.activeVersionByKey = Object.keys(mergedActive).length > 0 ? mergedActive : undefined;
  }

  // If the client explicitly deleted screen files in effectiveRecordPatch.files, prune their stale keys from
  // activeVersionByKey even when JSON serialization omitted `activeVersionByKey: undefined`.
  if (effectiveRecordPatch.files && next.activeVersionByKey) {
    const pruned: Record<string, string> = {};
    let prunedAny = false;
    for (const [k, vid] of Object.entries(next.activeVersionByKey)) {
      const wasRemovedFile =
        k !== 'sketch' &&
        k in (normalizedExisting.files || {}) &&
        !(k in effectiveRecordPatch.files);
      if (wasRemovedFile) {
        prunedAny = true;
        continue;
      }
      pruned[k] = vid;
    }
    if (prunedAny) {
      next.activeVersionByKey = Object.keys(pruned).length > 0 ? pruned : undefined;
    }
  }

  if (recordPatch.messages) {
    next.messages = mergeMessagesDedup(existing.messages || [], recordPatch.messages);
  }
  if (
    (!changedActiveKeySet &&
      (clearedProjectKeySet?.has('activeVersionByKey') || explicitNullActiveVersionByKey)) ||
    next.activeVersionByKey === undefined
  ) {
    delete next.activeVersionByKey;
  }
  if ('lifecycleStatus' in recordPatch) {
    next.lifecycleStatus = normalizeProjectLifecycleStatus(
      (recordPatch as Record<string, unknown>).lifecycleStatus
    );
  }
  if ('folder' in recordPatch) {
    const normFolder = normalizeProjectFolder((recordPatch as Record<string, unknown>).folder);
    if (normFolder) next.folder = normFolder;
    else delete next.folder;
  }
  if ('tags' in recordPatch) {
    const normTags = normalizeProjectTags((recordPatch as Record<string, unknown>).tags);
    if (normTags && normTags.length > 0) next.tags = normTags;
    else delete next.tags;
  }
  options?.onMergeSummary?.(mergeSummary);
  return normalizeProjectScreens(next);
}

function mergeStageSyncStates(
  latest: StageSyncState | undefined,
  fromRun: StageSyncState | undefined,
  runStage: StageMode,
  baseFromRun?: StageSyncState
): StageSyncState | undefined {
  if (!latest && !fromRun) return undefined;
  const base: StageSyncState = { ...(latest || {}) };
  if (!fromRun) return base;
  if (baseFromRun && jsonEq(fromRun, baseFromRun)) {
    return latest;
  }

  if (runStage === 'idea') {
    // Only preserve backfilled baselines if latest lacked them
    if (!base.sketchSyncedIdeaRev && fromRun.sketchSyncedIdeaRev) {
      base.sketchSyncedIdeaRev = fromRun.sketchSyncedIdeaRev;
      base.sketchBaseline = fromRun.sketchBaseline;
    }
    const ideaReverseSyncChanged =
      !baseFromRun ||
      fromRun.ideaReverseSyncedProtoRev !== baseFromRun.ideaReverseSyncedProtoRev ||
      fromRun.reverseSyncedAt !== baseFromRun.reverseSyncedAt ||
      fromRun.dismissedReverseProtoRev !== baseFromRun.dismissedReverseProtoRev;
    if (ideaReverseSyncChanged && fromRun.ideaReverseSyncedProtoRev) {
      base.ideaReverseSyncedProtoRev = fromRun.ideaReverseSyncedProtoRev;
      if (fromRun.prototypeSyncedProtoRev) {
        base.prototypeSyncedProtoRev = fromRun.prototypeSyncedProtoRev;
      }
      if (fromRun.prototypeSyncedIdeaRev) {
        base.prototypeSyncedIdeaRev = fromRun.prototypeSyncedIdeaRev;
        base.prototypeBaseline = fromRun.prototypeBaseline;
      }
      if (
        fromRun.sketchSyncedIdeaRev &&
        fromRun.sketchSyncedIdeaRev !== baseFromRun?.sketchSyncedIdeaRev
      ) {
        base.sketchSyncedIdeaRev = fromRun.sketchSyncedIdeaRev;
        base.sketchBaseline = fromRun.sketchBaseline;
        base.dismissedSketchIdeaRev = fromRun.dismissedSketchIdeaRev;
      }
      base.reverseSyncedAt = fromRun.reverseSyncedAt;
      base.dismissedReverseProtoRev = fromRun.dismissedReverseProtoRev;
      base.dismissedPrototypeDriftKey = fromRun.dismissedPrototypeDriftKey;
    } else if (!base.prototypeSyncedIdeaRev && fromRun.prototypeSyncedIdeaRev) {
      base.prototypeSyncedIdeaRev = fromRun.prototypeSyncedIdeaRev;
      base.prototypeBaseline = fromRun.prototypeBaseline;
    } else if (!base.prototypeBaseline?.designSystemSlug && fromRun.prototypeBaseline?.designSystemSlug) {
      base.prototypeBaseline = fromRun.prototypeBaseline;
    }
    if (fromRun.prototypeDesignSystemEditedAt !== baseFromRun?.prototypeDesignSystemEditedAt) {
      base.prototypeDesignSystemEditedAt = fromRun.prototypeDesignSystemEditedAt;
    }
    if (
      JSON.stringify(fromRun.prototypeEditedDesignSystemSlugs || null) !==
      JSON.stringify(baseFromRun?.prototypeEditedDesignSystemSlugs || null)
    ) {
      base.prototypeEditedDesignSystemSlugs = fromRun.prototypeEditedDesignSystemSlugs
        ? {
            ...(base.prototypeEditedDesignSystemSlugs || {}),
            ...fromRun.prototypeEditedDesignSystemSlugs,
          }
        : undefined;
    }
    if (fromRun.dismissedPrototypeDesignSystemKey !== baseFromRun?.dismissedPrototypeDesignSystemKey) {
      base.dismissedPrototypeDesignSystemKey = fromRun.dismissedPrototypeDesignSystemKey;
    }
    if (base.prototypeSyncedSketchRev === undefined && fromRun.prototypeSyncedSketchRev !== undefined) {
      base.prototypeSyncedSketchRev = fromRun.prototypeSyncedSketchRev;
    }
    return base;
  }

  if (runStage === 'sketch') {
    const sketchSyncChanged =
      !baseFromRun ||
      fromRun.sketchSyncedIdeaRev !== baseFromRun.sketchSyncedIdeaRev ||
      fromRun.sketchSyncedAt !== baseFromRun.sketchSyncedAt ||
      fromRun.dismissedSketchIdeaRev !== baseFromRun.dismissedSketchIdeaRev;
    if (sketchSyncChanged && fromRun.sketchSyncedIdeaRev) {
      base.sketchSyncedIdeaRev = fromRun.sketchSyncedIdeaRev;
      base.sketchBaseline = fromRun.sketchBaseline;
      base.sketchSyncedAt = fromRun.sketchSyncedAt;
      base.dismissedSketchIdeaRev = fromRun.dismissedSketchIdeaRev;
    }
    const sketchReverseSyncChanged =
      !baseFromRun ||
      fromRun.sketchReverseSyncedProtoRev !== baseFromRun.sketchReverseSyncedProtoRev ||
      fromRun.reverseSyncedAt !== baseFromRun.reverseSyncedAt ||
      fromRun.dismissedReverseProtoRev !== baseFromRun.dismissedReverseProtoRev;
    if (sketchReverseSyncChanged && fromRun.sketchReverseSyncedProtoRev) {
      base.sketchReverseSyncedProtoRev = fromRun.sketchReverseSyncedProtoRev;
      if (fromRun.prototypeSyncedProtoRev) {
        base.prototypeSyncedProtoRev = fromRun.prototypeSyncedProtoRev;
      }
      if (fromRun.prototypeSyncedSketchRev !== undefined) {
        base.prototypeSyncedSketchRev = fromRun.prototypeSyncedSketchRev;
      }
      base.reverseSyncedAt = fromRun.reverseSyncedAt;
      base.dismissedReverseProtoRev = fromRun.dismissedReverseProtoRev;
      base.dismissedPrototypeDriftKey = fromRun.dismissedPrototypeDriftKey;
    } else if (base.prototypeSyncedSketchRev === undefined && fromRun.prototypeSyncedSketchRev !== undefined) {
      base.prototypeSyncedSketchRev = fromRun.prototypeSyncedSketchRev;
    }
    if (!base.prototypeSyncedIdeaRev && fromRun.prototypeSyncedIdeaRev) {
      base.prototypeSyncedIdeaRev = fromRun.prototypeSyncedIdeaRev;
      base.prototypeBaseline = fromRun.prototypeBaseline;
    } else if (
      !base.prototypeBaseline?.designSystemSlug &&
      fromRun.prototypeBaseline?.designSystemSlug
    ) {
      base.prototypeBaseline = fromRun.prototypeBaseline;
    }
    if (fromRun.prototypeDesignSystemEditedAt !== baseFromRun?.prototypeDesignSystemEditedAt) {
      if (fromRun.prototypeDesignSystemEditedAt !== undefined) {
        base.prototypeDesignSystemEditedAt = fromRun.prototypeDesignSystemEditedAt;
      } else {
        delete base.prototypeDesignSystemEditedAt;
      }
    }
    if (
      JSON.stringify(fromRun.prototypeEditedDesignSystemSlugs || null) !==
      JSON.stringify(baseFromRun?.prototypeEditedDesignSystemSlugs || null)
    ) {
      if (fromRun.prototypeEditedDesignSystemSlugs) {
        base.prototypeEditedDesignSystemSlugs = {
          ...(base.prototypeEditedDesignSystemSlugs || {}),
          ...fromRun.prototypeEditedDesignSystemSlugs,
        };
      } else {
        delete base.prototypeEditedDesignSystemSlugs;
      }
    }
    if (fromRun.dismissedPrototypeDesignSystemKey !== baseFromRun?.dismissedPrototypeDesignSystemKey) {
      if (fromRun.dismissedPrototypeDesignSystemKey !== undefined) {
        base.dismissedPrototypeDesignSystemKey = fromRun.dismissedPrototypeDesignSystemKey;
      } else {
        delete base.dismissedPrototypeDesignSystemKey;
      }
    }
    return base;
  }

  // prototype stage
  const protoSyncChanged =
    !baseFromRun ||
    fromRun.prototypeSyncedIdeaRev !== baseFromRun.prototypeSyncedIdeaRev ||
    fromRun.prototypeSyncedSketchRev !== baseFromRun.prototypeSyncedSketchRev ||
    fromRun.prototypeSyncedAt !== baseFromRun.prototypeSyncedAt ||
    fromRun.dismissedPrototypeDriftKey !== baseFromRun.dismissedPrototypeDriftKey ||
    fromRun.prototypeSyncedProtoRev !== baseFromRun.prototypeSyncedProtoRev ||
    fromRun.ideaReverseSyncedProtoRev !== baseFromRun.ideaReverseSyncedProtoRev ||
    fromRun.sketchReverseSyncedProtoRev !== baseFromRun.sketchReverseSyncedProtoRev ||
    fromRun.dismissedReverseProtoRev !== baseFromRun.dismissedReverseProtoRev ||
    fromRun.prototypeDesignSystemEditedAt !== baseFromRun.prototypeDesignSystemEditedAt ||
    JSON.stringify(fromRun.prototypeEditedDesignSystemSlugs || null) !==
      JSON.stringify(baseFromRun.prototypeEditedDesignSystemSlugs || null) ||
    fromRun.dismissedPrototypeDesignSystemKey !== baseFromRun.dismissedPrototypeDesignSystemKey;
  if (protoSyncChanged) {
    if (fromRun.prototypeSyncedIdeaRev) {
      base.prototypeSyncedIdeaRev = fromRun.prototypeSyncedIdeaRev;
      base.prototypeBaseline = fromRun.prototypeBaseline;
      base.prototypeSyncedSketchRev = fromRun.prototypeSyncedSketchRev;
      base.prototypeSyncedAt = fromRun.prototypeSyncedAt;
      base.dismissedPrototypeDriftKey = fromRun.dismissedPrototypeDriftKey;
    } else if (
      !base.prototypeBaseline?.designSystemSlug &&
      fromRun.prototypeBaseline?.designSystemSlug
    ) {
      base.prototypeBaseline = fromRun.prototypeBaseline;
    }
    if (
      fromRun.prototypeSyncedIdeaRev ||
      fromRun.prototypeDesignSystemEditedAt !== baseFromRun?.prototypeDesignSystemEditedAt
    ) {
      if (fromRun.prototypeDesignSystemEditedAt !== undefined) {
        base.prototypeDesignSystemEditedAt = fromRun.prototypeDesignSystemEditedAt;
      } else {
        delete base.prototypeDesignSystemEditedAt;
      }
    }
    if (
      fromRun.prototypeSyncedIdeaRev ||
      JSON.stringify(fromRun.prototypeEditedDesignSystemSlugs || null) !==
        JSON.stringify(baseFromRun?.prototypeEditedDesignSystemSlugs || null)
    ) {
      if (fromRun.prototypeEditedDesignSystemSlugs) {
        base.prototypeEditedDesignSystemSlugs = fromRun.prototypeEditedDesignSystemSlugs;
      } else {
        delete base.prototypeEditedDesignSystemSlugs;
      }
    }
    if (
      fromRun.prototypeSyncedIdeaRev ||
      fromRun.dismissedPrototypeDesignSystemKey !== baseFromRun?.dismissedPrototypeDesignSystemKey
    ) {
      if (fromRun.dismissedPrototypeDesignSystemKey !== undefined) {
        base.dismissedPrototypeDesignSystemKey = fromRun.dismissedPrototypeDesignSystemKey;
      } else {
        delete base.dismissedPrototypeDesignSystemKey;
      }
    }
    if (fromRun.prototypeSyncedProtoRev && !base.prototypeSyncedProtoRev) {
      base.prototypeSyncedProtoRev = fromRun.prototypeSyncedProtoRev;
    } else if (
      fromRun.prototypeSyncedProtoRev &&
      fromRun.prototypeSyncedAt !== baseFromRun?.prototypeSyncedAt
    ) {
      base.prototypeSyncedProtoRev = fromRun.prototypeSyncedProtoRev;
    }
    if (
      fromRun.ideaReverseSyncedProtoRev &&
      (!base.ideaReverseSyncedProtoRev ||
        fromRun.prototypeSyncedAt !== baseFromRun?.prototypeSyncedAt)
    ) {
      base.ideaReverseSyncedProtoRev = fromRun.ideaReverseSyncedProtoRev;
    }
    if (
      fromRun.sketchReverseSyncedProtoRev &&
      (!base.sketchReverseSyncedProtoRev ||
        fromRun.prototypeSyncedAt !== baseFromRun?.prototypeSyncedAt)
    ) {
      base.sketchReverseSyncedProtoRev = fromRun.sketchReverseSyncedProtoRev;
    }
    if (fromRun.dismissedReverseProtoRev !== baseFromRun?.dismissedReverseProtoRev) {
      base.dismissedReverseProtoRev = fromRun.dismissedReverseProtoRev;
    }
  }
  return base;
}

function mergeCritiquesForPrototype(
  latest: CritiqueItemRecord[],
  fromRun: CritiqueItemRecord[],
  baseBeforeRun?: CritiqueItemRecord[]
): CritiqueItemRecord[] {
  if (!baseBeforeRun) {
    return mergeMessagesDedup(fromRun, latest);
  }
  const baseById = new Map(baseBeforeRun.map((c) => [c.id, c]));
  const runById = new Map(fromRun.map((c) => [c.id, c]));
  const latestById = new Map(latest.map((c) => [c.id, c]));

  // Detect brand-new critiques authored during this run
  const newFromRun = fromRun.filter((c) => !baseById.has(c.id) && !latestById.has(c.id));
  // Detect old open critiques intentionally replaced by a fresh full review
  const removedByRun = new Set(
    baseBeforeRun.filter((c) => !runById.has(c.id)).map((c) => c.id)
  );

  const updatedLatest: CritiqueItemRecord[] = [];
  for (const item of latest) {
    if (removedByRun.has(item.id)) {
      continue;
    }
    const baseItem = baseById.get(item.id);
    const runItem = runById.get(item.id);
    if (baseItem && runItem && runItem.resolved !== baseItem.resolved) {
      updatedLatest.push({ ...item, resolved: runItem.resolved });
    } else {
      updatedLatest.push(item);
    }
  }

  return [...newFromRun, ...updatedLatest];
}

function mergeCommentsForPrototype(
  latest: ProjectCommentRecord[],
  fromRun: ProjectCommentRecord[],
  baseBeforeRun?: ProjectCommentRecord[]
): ProjectCommentRecord[] {
  if (!baseBeforeRun) {
    return latest;
  }
  const baseById = new Map(baseBeforeRun.map((c) => [c.id, c]));
  const runById = new Map(fromRun.map((c) => [c.id, c]));
  return latest.map((item) => {
    const baseItem = baseById.get(item.id);
    const runItem = runById.get(item.id);
    if (baseItem && runItem && runItem.status !== baseItem.status) {
      return { ...item, status: runItem.status };
    }
    return item;
  });
}

/**
 * Safely merges a completed stage-scoped Agent run into the latest persisted ProjectRecord so
 * mid-stream user edits (stage switches, renames, comments, sketch edits, design system tweaks,
 * screen deletes/edits, or same-stage edits during text-only Q&A) are NEVER silently clobbered.
 *
 * When `baseBeforeRun` is supplied, ONLY fields/files actually modified by the Agent relative to
 * `baseBeforeRun` are overlaid onto `latestBeforeSave`.
 */
export function mergeAgentResultIntoLatestProject(
  latestBeforeSave: ProjectRecord | null | undefined,
  agentResult: ProjectRecord,
  runStage: StageMode,
  baseBeforeRun?: ProjectRecord,
  options?: { actor?: VersionActorInfo; locale?: UiLocale }
): ProjectRecord {
  if (!latestBeforeSave) {
    const normalizedOnly = normalizeProjectScreens(normalizeProjectWireframeCompat(agentResult));
    if (!options?.actor) return normalizedOnly;
    const baseIds = new Set((baseBeforeRun?.versions || []).map((v) => v.id));
    return {
      ...normalizedOnly,
      versions: (normalizedOnly.versions || []).map((v) =>
        baseBeforeRun && baseIds.has(v.id) ? v : stampVersionActor(v, options.actor!)
      ),
    };
  }
  const latestNormalized = normalizeProjectWireframeCompat(latestBeforeSave);
  const normalizedRunResult = normalizeProjectWireframeCompat(agentResult);
  latestBeforeSave = latestNormalized;
  agentResult = normalizedRunResult;

  const latestUpdatedMs = parseProjectUpdatedAtMs(latestBeforeSave.updatedAt);
  const agentUpdatedMs = parseProjectUpdatedAtMs(agentResult.updatedAt);
  const mergedUpdatedAt =
    Number.isFinite(latestUpdatedMs) && Number.isFinite(agentUpdatedMs)
      ? agentUpdatedMs >= latestUpdatedMs
        ? agentResult.updatedAt
        : latestBeforeSave.updatedAt
      : Number.isFinite(agentUpdatedMs)
        ? agentResult.updatedAt
        : latestBeforeSave.updatedAt || agentResult.updatedAt;

  const mergedMessages = mergeMessagesDedup(latestBeforeSave.messages || [], agentResult.messages || []);
  const mergedVersions = baseBeforeRun
    ? (() => {
        const baseVersions = baseBeforeRun.versions || [];
        const baseIds = new Set(baseVersions.map((v) => v.id));
        const baseById = new Map(baseVersions.map((v) => [v.id, v]));
        const latestVersions = latestBeforeSave.versions || [];
        const latestIds = new Set(latestVersions.map((v) => v.id));
        const newFromRun = (agentResult.versions || []).filter((v) => !baseIds.has(v.id));
        const runCreatedIds = new Set(newFromRun.map((v) => v.id));
        const newlyGroupedExisting = (agentResult.versions || []).filter(
          (v) =>
            baseIds.has(v.id) &&
            latestIds.has(v.id) &&
            Boolean(v.groupId) &&
            !baseById.get(v.id)?.groupId
        );
        const survivingIds = new Set([
          ...latestVersions.map((v) => v.id),
          ...newFromRun.map((v) => v.id),
        ]);
        const reparentedNew = newFromRun.map((v) => {
          if (v.parentVersionId && !survivingIds.has(v.parentVersionId) && baseById.has(v.parentVersionId)) {
            return {
              ...v,
              parentVersionId: resolveSurvivingAncestor(v.parentVersionId, baseById, survivingIds),
            };
          }
          return v;
        });
        return mergeVersionsDedup(latestVersions, [...reparentedNew, ...newlyGroupedExisting], {
          syncFilePathForIds: runCreatedIds,
          forceProjectId: latestBeforeSave.id,
          actorForNew: options?.actor,
        });
      })()
    : mergeVersionsDedup(latestBeforeSave.versions || [], agentResult.versions || [], {
        forceProjectId: latestBeforeSave.id,
        actorForNew: options?.actor,
      });
  const mergedActiveVersionByKey = (() => {
    const latestMap = latestBeforeSave.activeVersionByKey;
    const runMap = agentResult.activeVersionByKey;
    if (!latestMap && !runMap) return undefined;
    const baseMap = baseBeforeRun?.activeVersionByKey || {};
    const out: Record<string, string> = { ...(latestMap || {}) };
    if (runMap) {
      for (const [k, v] of Object.entries(runMap)) {
        if (!baseBeforeRun || v !== baseMap[k]) {
          out[k] = v;
        }
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  })();
  const mergedStageSync = mergeStageSyncStates(
    latestBeforeSave.stageSync,
    agentResult.stageSync,
    runStage,
    baseBeforeRun?.stageSync
  );

  // Shared 3-way merge across ALL 3 stages for Brand Kit, bound resources, Design System switches, and resourceLock
  const normKitId = (raw: unknown): string | undefined =>
    typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  const baseBrandKitId = normKitId(baseBeforeRun?.productGraph.brandKitId);
  const latestBrandKitId = normKitId(latestBeforeSave.productGraph.brandKitId);
  const runBrandKitId = normKitId(agentResult.productGraph.brandKitId);
  const mergedBrandKitId = baseBeforeRun
    ? runBrandKitId !== baseBrandKitId
      ? runBrandKitId
      : latestBrandKitId
    : runBrandKitId ?? latestBrandKitId;

  const normBoundUris = (raw: unknown): string[] =>
    Array.isArray(raw)
      ? Array.from(
          new Set(
            raw
              .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
              .map((u) => u.trim())
          )
        )
      : [];
  const baseBoundUris = normBoundUris(baseBeforeRun?.productGraph.boundResourceUris);
  const latestBoundUris = normBoundUris(latestBeforeSave.productGraph.boundResourceUris);
  const runBoundUris = normBoundUris(agentResult.productGraph.boundResourceUris);
  const mergedBoundResourceUris: string[] = baseBeforeRun
    ? (() => {
        if (jsonEq(runBoundUris, baseBoundUris)) {
          return latestBoundUris;
        }
        const addedByRun = runBoundUris.filter((u) => !baseBoundUris.includes(u));
        const removedByRun = new Set(baseBoundUris.filter((u) => !runBoundUris.includes(u)));
        const combined = latestBoundUris.filter((u) => !removedByRun.has(u));
        for (const u of addedByRun) {
          if (!combined.includes(u)) combined.push(u);
        }
        return combined;
      })()
    : Array.from(new Set([...latestBoundUris, ...runBoundUris]));

  const brandKitSwitchedWithoutBase =
    !baseBeforeRun &&
    runBrandKitId !== undefined &&
    runBrandKitId !== latestBrandKitId &&
    Boolean(agentResult.productGraph.designSystemLocked);
  const ideaDsSwitchedWithoutBase =
    !baseBeforeRun &&
    runStage === 'idea' &&
    Boolean(agentResult.productGraph.designSystemLocked) &&
    agentResult.productGraph.designSystemSlug !== latestBeforeSave.productGraph.designSystemSlug;
  const dsMutatedWithoutBase = brandKitSwitchedWithoutBase || ideaDsSwitchedWithoutBase;
  const designSystemChanged = baseBeforeRun
    ? agentResult.productGraph.designSystemSlug !== baseBeforeRun.productGraph.designSystemSlug
    : dsMutatedWithoutBase &&
      agentResult.productGraph.designSystemSlug !== latestBeforeSave.productGraph.designSystemSlug;
  const designSystemLockedChanged = baseBeforeRun
    ? Boolean(agentResult.productGraph.designSystemLocked) !==
      Boolean(baseBeforeRun.productGraph.designSystemLocked)
    : dsMutatedWithoutBase &&
      Boolean(agentResult.productGraph.designSystemLocked) !==
        Boolean(latestBeforeSave.productGraph.designSystemLocked);
  const tweaksChanged = baseBeforeRun
    ? !jsonEq(agentResult.productGraph.tweaks, baseBeforeRun.productGraph.tweaks)
    : (dsMutatedWithoutBase || runStage === 'idea') &&
      !jsonEq(agentResult.productGraph.tweaks, latestBeforeSave.productGraph.tweaks);
  const mergedDesignSystemSlug = designSystemChanged
    ? agentResult.productGraph.designSystemSlug
    : latestBeforeSave.productGraph.designSystemSlug;
  const mergedDesignSystemLocked =
    designSystemChanged || (designSystemLockedChanged ? true : !baseBeforeRun && dsMutatedWithoutBase)
      ? agentResult.productGraph.designSystemLocked
      : latestBeforeSave.productGraph.designSystemLocked;
  const mergedTweaks = designSystemChanged
    ? agentResult.productGraph.tweaks
    : tweaksChanged
      ? baseBeforeRun
        ? mergeProductGraphThreeWay(
            baseBeforeRun.productGraph,
            latestBeforeSave.productGraph,
            agentResult.productGraph
          ).tweaks
        : agentResult.productGraph.tweaks
      : latestBeforeSave.productGraph.tweaks;

  const applySharedGraphResourceAndDsFields = (graph: ProductGraph): ProductGraph => {
    const out: ProductGraph = {
      ...graph,
      designSystemSlug: mergedDesignSystemSlug,
      tweaks: mergedTweaks,
    };
    if (mergedDesignSystemLocked !== undefined) {
      out.designSystemLocked = mergedDesignSystemLocked;
    } else {
      delete out.designSystemLocked;
    }
    if (mergedBrandKitId !== undefined) {
      out.brandKitId = mergedBrandKitId;
    } else {
      delete out.brandKitId;
    }
    if (mergedBoundResourceUris.length > 0) {
      out.boundResourceUris = mergedBoundResourceUris;
    } else {
      delete out.boundResourceUris;
    }
    return out;
  };

  const latestLock = sanitizeResourceLockMap(latestBeforeSave.resourceLock) || {};
  const runLock = sanitizeResourceLockMap(agentResult.resourceLock) || {};
  const baseLock = sanitizeResourceLockMap(baseBeforeRun?.resourceLock) || {};
  const mergedResourceLockMap: Record<string, string> = { ...latestLock };
  if (baseBeforeRun) {
    for (const [uri, sha] of Object.entries(runLock)) {
      if (baseLock[uri] !== sha) {
        mergedResourceLockMap[uri] = sha;
      }
    }
    for (const uri of Object.keys(baseLock)) {
      if (!(uri in runLock) && latestLock[uri] === baseLock[uri]) {
        delete mergedResourceLockMap[uri];
      }
    }
  } else {
    Object.assign(mergedResourceLockMap, runLock);
  }

  if (runStage === 'idea') {
    const nameChanged = Boolean(baseBeforeRun && agentResult.name !== baseBeforeRun.name);
    const briefChanged =
      !baseBeforeRun || agentResult.productGraph.brief !== baseBeforeRun.productGraph.brief;
    const tensionsChanged =
      !baseBeforeRun ||
      !jsonEq(agentResult.productGraph.tensionCards, baseBeforeRun.productGraph.tensionCards);
    const activeTensionChanged =
      !baseBeforeRun ||
      agentResult.productGraph.activeTensionId !== baseBeforeRun.productGraph.activeTensionId;

    const ideaSurfacesFromRun = (agentResult.productGraph.genuiSurfaces || []).filter(
      (s) => (s.stage || 'idea') === 'idea'
    );
    const ideaSurfacesFromBase = (baseBeforeRun?.productGraph.genuiSurfaces || []).filter(
      (s) => (s.stage || 'idea') === 'idea'
    );
    const ideaSurfacesChanged =
      !baseBeforeRun || !jsonEq(ideaSurfacesFromRun, ideaSurfacesFromBase);

    const latestIdeaSurfaces = (latestBeforeSave.productGraph.genuiSurfaces || []).filter(
      (s) => (s.stage || 'idea') === 'idea'
    );
    const otherStageSurfacesFromLatest = (latestBeforeSave.productGraph.genuiSurfaces || []).filter(
      (s) => (s.stage || 'idea') !== 'idea'
    );

    const nextIdeaGraph = applySharedGraphResourceAndDsFields({
      ...latestBeforeSave.productGraph,
      brief: briefChanged ? agentResult.productGraph.brief : latestBeforeSave.productGraph.brief,
      tensionCards: tensionsChanged
        ? agentResult.productGraph.tensionCards
        : latestBeforeSave.productGraph.tensionCards,
      activeTensionId: activeTensionChanged
        ? agentResult.productGraph.activeTensionId
        : latestBeforeSave.productGraph.activeTensionId,
      genuiSurfaces: [
        ...(ideaSurfacesChanged ? ideaSurfacesFromRun : latestIdeaSurfaces),
        ...otherStageSurfacesFromLatest,
      ],
    });
    const mergedIdeaCritiques = mergeCritiquesForPrototype(
      latestBeforeSave.critiques || [],
      agentResult.critiques || [],
      baseBeforeRun?.critiques
    );
    const nextIdeaProject: ProjectRecord = {
      ...latestBeforeSave,
      name: nameChanged ? agentResult.name : latestBeforeSave.name,
      productGraph: nextIdeaGraph,
      critiques: mergedIdeaCritiques,
      messages: mergedMessages,
      versions: mergedVersions,
      updatedAt: mergedUpdatedAt,
    };
    if (mergedActiveVersionByKey) {
      nextIdeaProject.activeVersionByKey = mergedActiveVersionByKey;
    } else {
      delete nextIdeaProject.activeVersionByKey;
    }
    if (Object.keys(mergedResourceLockMap).length > 0) {
      nextIdeaProject.resourceLock = mergedResourceLockMap;
    } else {
      delete nextIdeaProject.resourceLock;
    }
    if (mergedStageSync !== undefined) {
      nextIdeaProject.stageSync = mergedStageSync;
    } else {
      delete nextIdeaProject.stageSync;
    }
    return nextIdeaProject;
  }

  if (runStage === 'sketch') {
    const sketchChanged =
      !baseBeforeRun || agentResult.sketchSceneJson !== baseBeforeRun.sketchSceneJson;
    let sketchMergedVersions = mergedVersions;
    if (
      sketchChanged &&
      baseBeforeRun &&
      computeSketchContentRev(latestBeforeSave.sketchSceneJson).length > 0 &&
      !areSketchScenesEquivalent(latestBeforeSave.sketchSceneJson, baseBeforeRun.sketchSceneJson) &&
      !areSketchScenesEquivalent(latestBeforeSave.sketchSceneJson, agentResult.sketchSceneJson)
    ) {
      const alreadyArchived = sketchMergedVersions.some(
        (v) =>
          v.kind === 'excalidraw_scene' &&
          areSketchScenesEquivalent(v.content, latestBeforeSave.sketchSceneJson)
      );
      if (!alreadyArchived) {
        sketchMergedVersions = ensureSnapshotBeforeOverwrite(
          { ...latestBeforeSave, versions: sketchMergedVersions },
          {
            kind: 'excalidraw_scene',
            label:
              options?.locale === 'en'
                ? 'Auto-backup before AI overwrite (Sketch · concurrent edit)'
                : 'AI 覆盖前自动备份（草图 · 并发改动）',
          },
          undefined,
          options?.actor,
          options?.locale
        );
      }
    }
    const sketchSurfacesFromRun = (agentResult.productGraph.genuiSurfaces || []).filter(
      (s) => s.stage === 'sketch'
    );
    const sketchSurfacesFromBase = (baseBeforeRun?.productGraph.genuiSurfaces || []).filter(
      (s) => s.stage === 'sketch'
    );
    const sketchSurfacesChanged =
      !baseBeforeRun || !jsonEq(sketchSurfacesFromRun, sketchSurfacesFromBase);
    const latestSketchSurfaces = (latestBeforeSave.productGraph.genuiSurfaces || []).filter(
      (s) => s.stage === 'sketch'
    );
    const otherStageSurfacesFromLatest = (latestBeforeSave.productGraph.genuiSurfaces || []).filter(
      (s) => s.stage !== 'sketch'
    );
    const mergedSketchCritiques = mergeCritiquesForPrototype(
      latestBeforeSave.critiques || [],
      agentResult.critiques || [],
      baseBeforeRun?.critiques
    );
    const nextSketchGraph = applySharedGraphResourceAndDsFields({
      ...latestBeforeSave.productGraph,
      genuiSurfaces: [
        ...(sketchSurfacesChanged ? sketchSurfacesFromRun : latestSketchSurfaces),
        ...otherStageSurfacesFromLatest,
      ],
    });
    const nextSketchProject: ProjectRecord = {
      ...latestBeforeSave,
      sketchSceneJson: sketchChanged
        ? agentResult.sketchSceneJson
        : latestBeforeSave.sketchSceneJson,
      productGraph: nextSketchGraph,
      critiques: mergedSketchCritiques,
      messages: mergedMessages,
      versions: sketchMergedVersions,
      updatedAt: mergedUpdatedAt,
    };
    if (mergedActiveVersionByKey) {
      nextSketchProject.activeVersionByKey = mergedActiveVersionByKey;
    } else {
      delete nextSketchProject.activeVersionByKey;
    }
    if (Object.keys(mergedResourceLockMap).length > 0) {
      nextSketchProject.resourceLock = mergedResourceLockMap;
    } else {
      delete nextSketchProject.resourceLock;
    }
    if (mergedStageSync !== undefined) {
      nextSketchProject.stageSync = mergedStageSync;
    } else {
      delete nextSketchProject.stageSync;
    }
    return nextSketchProject;
  }

  // prototype stage
  const protoSurfacesFromRun = (agentResult.productGraph.genuiSurfaces || []).filter(
    (s) => s.stage === 'prototype'
  );
  const protoSurfacesFromBase = (baseBeforeRun?.productGraph.genuiSurfaces || []).filter(
    (s) => s.stage === 'prototype'
  );
  const protoSurfacesChanged =
    !baseBeforeRun || !jsonEq(protoSurfacesFromRun, protoSurfacesFromBase);
  const latestProtoSurfaces = (latestBeforeSave.productGraph.genuiSurfaces || []).filter(
    (s) => s.stage === 'prototype'
  );
  const otherStageSurfacesFromLatest = (latestBeforeSave.productGraph.genuiSurfaces || []).filter(
    (s) => s.stage !== 'prototype'
  );
  const mergedCritiques = mergeCritiquesForPrototype(
    latestBeforeSave.critiques || [],
    agentResult.critiques || [],
    baseBeforeRun?.critiques
  );
  const mergedComments = mergeCommentsForPrototype(
    latestBeforeSave.comments || [],
    agentResult.comments || [],
    baseBeforeRun?.comments
  );

  // Only overlay files actually written, patched, renamed, or deleted during this Agent run so
  // mid-stream manual edits or deletions of other files are NEVER overwritten or resurrected.
  let mergedFiles: Record<string, string>;
  let anyFileMutated = false;
  const agentDeletedFiles = new Set<string>();
  const agentRenamedMap = new Map<string, string>(); // oldFilePath -> newFilePath

  if (baseBeforeRun) {
    mergedFiles = { ...(latestBeforeSave.files || {}) };
    const baseFiles = baseBeforeRun.files || {};
    const runFiles = agentResult.files || {};
    const latestFiles = latestBeforeSave.files || {};

    // Detect explicit Agent screen renames by matching ScreenSpec.id across base -> run
    const baseScreenById = new Map(
      (baseBeforeRun.productGraph.screens || []).map((s) => [s.id, s])
    );
    for (const runScr of agentResult.productGraph.screens || []) {
      const baseScr = baseScreenById.get(runScr.id);
      if (
        baseScr &&
        baseScr.filePath !== runScr.filePath &&
        !(baseScr.filePath in runFiles) &&
        runScr.filePath in runFiles
      ) {
        agentRenamedMap.set(baseScr.filePath, runScr.filePath);
      }
    }

    // Apply Agent writes / patches
    for (const [fp, content] of Object.entries(runFiles)) {
      if (content !== baseFiles[fp]) {
        mergedFiles[fp] = content;
        anyFileMutated = true;
      }
    }

    // Reconcile Agent renames against concurrent user edits on the old file path
    for (const [oldFp, newFp] of Array.from(agentRenamedMap.entries())) {
      const userConcurrentlyModified =
        oldFp in latestFiles && latestFiles[oldFp] !== baseFiles[oldFp];
      if (!userConcurrentlyModified) continue;
      const expectedPureRenamed =
        oldFp in baseFiles
          ? rewriteHtmlScreenLinks(baseFiles[oldFp], oldFp, newFp).html
          : null;
      if (expectedPureRenamed !== null && runFiles[newFp] === expectedPureRenamed) {
        // Pure rename by Agent + concurrent edit by user: carry user's edited HTML to newFp cleanly
        mergedFiles[newFp] = rewriteHtmlScreenLinks(latestFiles[oldFp], oldFp, newFp).html;
        delete mergedFiles[oldFp];
        agentDeletedFiles.add(oldFp);
        anyFileMutated = true;
      } else {
        // True content conflict: keep both oldFp (user edits) and newFp (Agent rewrite) intact,
        // and detach oldFp from agentRenamedMap so oldFp keeps its ScreenSpec/comments/versions.
        agentRenamedMap.delete(oldFp);
      }
    }

    // Apply Agent deletions / old paths of renames when user did NOT concurrently edit that file
    for (const fp of Object.keys(baseFiles)) {
      if (!(fp in runFiles)) {
        const userConcurrentlyModified = fp in latestFiles && latestFiles[fp] !== baseFiles[fp];
        if (!userConcurrentlyModified && fp in mergedFiles) {
          delete mergedFiles[fp];
          agentDeletedFiles.add(fp);
          anyFileMutated = true;
        }
      }
    }
  } else {
    mergedFiles = { ...(latestBeforeSave.files || {}), ...(agentResult.files || {}) };
    anyFileMutated = Object.keys(agentResult.files || {}).length > 0;
  }

  // Merge screen metadata: preserve latest user edits/deletes, apply Agent renames/title updates/
  // deletions/new screens, and adopt Agent screen reordering when user did not concurrently reorder.
  const baseScreens = baseBeforeRun?.productGraph.screens || [];
  const baseScreenByPath = new Map(baseScreens.map((s) => [s.filePath, s]));
  const runScreens = agentResult.productGraph.screens || [];
  const runScreenByPath = new Map(runScreens.map((s) => [s.filePath, s]));

  let mergedScreens: ScreenSpec[] = [];
  const existingScreenPaths = new Set<string>();
  for (const latestScr of latestBeforeSave.productGraph.screens || []) {
    const renamedTo = agentRenamedMap.get(latestScr.filePath);
    if (renamedTo && renamedTo in mergedFiles) {
      const runRenamed = runScreenByPath.get(renamedTo);
      if (runRenamed && !existingScreenPaths.has(renamedTo)) {
        existingScreenPaths.add(renamedTo);
        const baseOld = baseScreenByPath.get(latestScr.filePath);
        const userEditedTitle = baseOld && latestScr.title !== baseOld.title;
        mergedScreens.push({
          ...runRenamed,
          title: userEditedTitle ? latestScr.title : runRenamed.title,
        });
      }
      continue;
    }
    if (agentDeletedFiles.has(latestScr.filePath) || !(latestScr.filePath in mergedFiles)) {
      continue;
    }
    existingScreenPaths.add(latestScr.filePath);
    const baseScr = baseScreenByPath.get(latestScr.filePath);
    const runScr = runScreenByPath.get(latestScr.filePath);
    if (baseScr && runScr) {
      const agentChangedTitle = runScr.title !== baseScr.title;
      const userChangedTitle = latestScr.title !== baseScr.title;
      const agentChangedPurpose = runScr.purpose !== baseScr.purpose;
      const userChangedPurpose = latestScr.purpose !== baseScr.purpose;
      mergedScreens.push({
        ...latestScr,
        title: agentChangedTitle && !userChangedTitle ? runScr.title : latestScr.title,
        purpose: agentChangedPurpose && !userChangedPurpose ? runScr.purpose : latestScr.purpose,
      });
    } else {
      mergedScreens.push(latestScr);
    }
  }

  for (const scr of runScreens) {
    if (scr.filePath in mergedFiles && !existingScreenPaths.has(scr.filePath)) {
      existingScreenPaths.add(scr.filePath);
      mergedScreens.push(scr);
    }
  }

  // Propagate Agent screen reordering when Agent changed order relative to base and user did not
  if (baseBeforeRun && mergedScreens.length > 1) {
    const mapBasePath = (fp: string) => agentRenamedMap.get(fp) || fp;
    const mergedSet = new Set(mergedScreens.map((s) => s.filePath));
    const baseSharedOrder = baseScreens
      .map((s) => mapBasePath(s.filePath))
      .filter((fp) => mergedSet.has(fp));
    const runSharedOrder = runScreens
      .map((s) => s.filePath)
      .filter((fp) => mergedSet.has(fp));
    const latestSharedOrder = mergedScreens
      .map((s) => s.filePath)
      .filter((fp) => baseSharedOrder.includes(fp));

    const runOrderChanged = !jsonEq(runSharedOrder.filter((fp) => baseSharedOrder.includes(fp)), baseSharedOrder);
    const userOrderChanged = !jsonEq(latestSharedOrder, baseSharedOrder);
    if (runOrderChanged && !userOrderChanged) {
      const byPath = new Map(mergedScreens.map((s) => [s.filePath, s]));
      const ordered: ScreenSpec[] = [];
      const seenOrd = new Set<string>();
      for (const fp of runSharedOrder) {
        const s = byPath.get(fp);
        if (s && !seenOrd.has(fp)) {
          seenOrd.add(fp);
          ordered.push(s);
        }
      }
      for (const s of mergedScreens) {
        if (!seenOrd.has(s.filePath)) {
          seenOrd.add(s.filePath);
          ordered.push(s);
        }
      }
      mergedScreens = ordered.map((s, idx) => ({
        ...s,
        code: String(idx + 1).padStart(2, '0'),
      }));
    }
  }

  // Migrate/cleanup comments, critiques, versions, and activeVersionByKey for Agent renames/deletes
  let finalComments = mergedComments;
  let finalCritiques = mergedCritiques;
  let finalVersions = mergedVersions;
  let finalActiveVersionByKey = mergedActiveVersionByKey
    ? { ...mergedActiveVersionByKey }
    : undefined;

  // Concurrent-edit safety net: if a teammate edited a screen on the server (unarchived) while the Agent
  // was rewriting that same screen, auto-backup the teammate's live HTML before overwriting it.
  if (baseBeforeRun) {
    const baseFiles = baseBeforeRun.files || {};
    const latestFiles = latestBeforeSave.files || {};
    for (const [fp, nextHtml] of Object.entries(mergedFiles)) {
      const latestHtml = latestFiles[fp];
      if (typeof latestHtml !== 'string' || !latestHtml.trim()) continue;
      if (latestHtml === nextHtml || latestHtml === baseFiles[fp]) continue;
      const alreadyArchived = finalVersions.some(
        (v) => v.kind === 'prototype_html' && v.filePath === fp && v.content === latestHtml
      );
      if (!alreadyArchived) {
        finalVersions = ensureSnapshotBeforeOverwrite(
          { ...latestBeforeSave, versions: finalVersions },
          {
            kind: 'prototype_html',
            filePath: fp,
            label:
              options?.locale === 'en'
                ? `Auto-backup before AI overwrite (${fp} · concurrent edit)`
                : `AI 覆盖前自动备份（${fp} · 并发改动）`,
          },
          undefined,
          options?.actor,
          options?.locale
        );
      }
    }
  }

  if (agentRenamedMap.size > 0 || agentDeletedFiles.size > 0) {
    finalComments = finalComments
      .filter((c) => !agentDeletedFiles.has(c.filePath) || agentRenamedMap.has(c.filePath))
      .map((c) => {
        const renamedTo = agentRenamedMap.get(c.filePath);
        return renamedTo ? { ...c, filePath: renamedTo } : c;
      });
    finalCritiques = finalCritiques
      .filter((c) => !c.filePath || !agentDeletedFiles.has(c.filePath) || agentRenamedMap.has(c.filePath))
      .map((c) => {
        const renamedTo = c.filePath ? agentRenamedMap.get(c.filePath) : undefined;
        return renamedTo ? { ...c, filePath: renamedTo } : c;
      });
    if (agentRenamedMap.size > 0) {
      finalVersions = finalVersions.map((v) => {
        if (v.kind !== 'prototype_html') return v;
        const renamedTo = agentRenamedMap.get(v.filePath);
        return renamedTo ? { ...v, filePath: renamedTo } : v;
      });
    }
    if (finalActiveVersionByKey) {
      for (const [oldFp, newFp] of agentRenamedMap.entries()) {
        if (oldFp in finalActiveVersionByKey) {
          if (!(newFp in finalActiveVersionByKey)) {
            finalActiveVersionByKey[newFp] = finalActiveVersionByKey[oldFp];
          }
          delete finalActiveVersionByKey[oldFp];
        }
      }
      for (const delFp of agentDeletedFiles) {
        if (!agentRenamedMap.has(delFp)) {
          delete finalActiveVersionByKey[delFp];
        }
      }
      if (Object.keys(finalActiveVersionByKey).length === 0) {
        finalActiveVersionByKey = undefined;
      }
    }
  }

  // Merge prototypeConfig field-by-field so concurrent architecture & entryFilePath updates never clobber each other
  let mergedPrototypeConfig: PrototypeConfig | undefined = latestBeforeSave.productGraph.prototypeConfig;
  if (baseBeforeRun) {
    const baseCfg = baseBeforeRun.productGraph.prototypeConfig;
    const runCfg = agentResult.productGraph.prototypeConfig;
    const latestCfg = latestBeforeSave.productGraph.prototypeConfig;

    const normBaseArch = normalizePrototypeArchitecture(baseCfg?.architecture);
    const normRunArch = normalizePrototypeArchitecture(runCfg?.architecture);
    const normLatestArch = normalizePrototypeArchitecture(latestCfg?.architecture);
    const agentChangedArch = normRunArch !== normBaseArch;
    const userChangedArch = normLatestArch !== normBaseArch;
    const mergedArch = agentChangedArch && !userChangedArch ? normRunArch : normLatestArch;

    const baseEntry = baseCfg?.entryFilePath;
    const runEntry = runCfg?.entryFilePath;
    const latestEntry = latestCfg?.entryFilePath;
    let mergedEntry = runEntry !== baseEntry && latestEntry === baseEntry ? runEntry : latestEntry;
    if (mergedEntry && agentRenamedMap.has(mergedEntry)) {
      mergedEntry = agentRenamedMap.get(mergedEntry);
    }

    const baseAllowExt = baseCfg?.allowExternalAssets;
    const runAllowExt = runCfg?.allowExternalAssets;
    const latestAllowExt = latestCfg?.allowExternalAssets;
    const mergedAllowExt =
      runAllowExt !== baseAllowExt && latestAllowExt === baseAllowExt ? runAllowExt : latestAllowExt;

    const hasAnyConfig = Boolean(latestCfg || runCfg);
    if (
      hasAnyConfig ||
      mergedArch !== 'auto' ||
      mergedEntry !== undefined ||
      typeof mergedAllowExt === 'boolean'
    ) {
      mergedPrototypeConfig = {
        architecture: mergedArch,
        ...(mergedEntry ? { entryFilePath: mergedEntry } : {}),
        ...(typeof mergedAllowExt === 'boolean' ? { allowExternalAssets: mergedAllowExt } : {}),
      };
    } else {
      mergedPrototypeConfig = undefined;
    }
  } else if (agentResult.productGraph.prototypeConfig) {
    const fallbackAllowExt =
      typeof agentResult.productGraph.prototypeConfig.allowExternalAssets === 'boolean'
        ? agentResult.productGraph.prototypeConfig.allowExternalAssets
        : latestBeforeSave.productGraph.prototypeConfig?.allowExternalAssets;
    mergedPrototypeConfig = {
      ...agentResult.productGraph.prototypeConfig,
      ...(typeof fallbackAllowExt === 'boolean'
        ? { allowExternalAssets: fallbackAllowExt }
        : {}),
    };
  }

  const agentChangedActiveScreen = Boolean(
    baseBeforeRun &&
      agentResult.activeScreenFilePath &&
      agentResult.activeScreenFilePath !== baseBeforeRun.activeScreenFilePath &&
      latestBeforeSave.activeScreenFilePath === baseBeforeRun.activeScreenFilePath
  );
  const nextActiveScreen =
    (anyFileMutated || agentChangedActiveScreen) &&
    agentResult.activeScreenFilePath &&
    agentResult.activeScreenFilePath in mergedFiles
      ? agentResult.activeScreenFilePath
      : latestBeforeSave.activeScreenFilePath in mergedFiles
        ? latestBeforeSave.activeScreenFilePath
        : Object.keys(mergedFiles)[0] || latestBeforeSave.activeScreenFilePath;

  const nextProductGraph = applySharedGraphResourceAndDsFields({
    ...latestBeforeSave.productGraph,
    screens: mergedScreens,
    genuiSurfaces: [
      ...(protoSurfacesChanged ? protoSurfacesFromRun : latestProtoSurfaces),
      ...otherStageSurfacesFromLatest,
    ],
  });
  if (mergedPrototypeConfig) {
    nextProductGraph.prototypeConfig = mergedPrototypeConfig;
  } else {
    delete nextProductGraph.prototypeConfig;
  }

  // Incremental resourceLock pruning when screens were overwritten, renamed, or deleted
  const protoResourceLockMap: Record<string, string> = { ...mergedResourceLockMap };
  if (
    (anyFileMutated || agentDeletedFiles.size > 0 || agentRenamedMap.size > 0) &&
    Object.keys(protoResourceLockMap).length > 0
  ) {
    const deletedOrModifiedRefUris = new Set<string>();
    const refFiles = (baseBeforeRun ? baseBeforeRun.files : latestBeforeSave.files) || {};
    for (const [fp, refHtml] of Object.entries(refFiles)) {
      if (typeof refHtml !== 'string' || !refHtml) continue;
      if (agentDeletedFiles.has(fp) || mergedFiles[fp] !== refHtml) {
        for (const u of extractResourceLockCandidateUris(refHtml)) {
          deletedOrModifiedRefUris.add(u);
        }
      }
    }
    if (deletedOrModifiedRefUris.size > 0) {
      const survivingDirectUris = new Set<string>();
      for (const html of Object.values(mergedFiles)) {
        if (typeof html !== 'string' || !html) continue;
        for (const u of extractResourceLockCandidateUris(html)) {
          survivingDirectUris.add(u);
        }
      }
      if (latestBeforeSave.sketchSceneJson) {
        for (const u of extractResourceLockCandidateUris(latestBeforeSave.sketchSceneJson)) {
          survivingDirectUris.add(u);
        }
      }
      for (const u of nextProductGraph.boundResourceUris || []) {
        survivingDirectUris.add(u);
        for (const cand of extractResourceLockCandidateUris(u)) {
          survivingDirectUris.add(cand);
        }
      }
      if (nextProductGraph.tweaks.customFontDisplayUri) {
        survivingDirectUris.add(nextProductGraph.tweaks.customFontDisplayUri);
      }
      if (nextProductGraph.tweaks.customFontBodyUri) {
        survivingDirectUris.add(nextProductGraph.tweaks.customFontBodyUri);
      }
      for (const uri of deletedOrModifiedRefUris) {
        if (survivingDirectUris.has(uri)) continue;
        if (baseBeforeRun) {
          if (
            latestLock[uri] === baseLock[uri] &&
            (!nextProductGraph.brandKitId || !(uri in runLock))
          ) {
            delete protoResourceLockMap[uri];
          }
        } else if (!(uri in runLock)) {
          delete protoResourceLockMap[uri];
        }
      }
    }
  }

  const nextProtoProject: ProjectRecord = {
    ...latestBeforeSave,
    files: mergedFiles,
    activeScreenFilePath: nextActiveScreen,
    productGraph: nextProductGraph,
    critiques: finalCritiques,
    comments: finalComments,
    messages: mergedMessages,
    versions: finalVersions,
    updatedAt: mergedUpdatedAt,
  };
  if (finalActiveVersionByKey) {
    nextProtoProject.activeVersionByKey = finalActiveVersionByKey;
  } else {
    delete nextProtoProject.activeVersionByKey;
  }
  if (Object.keys(protoResourceLockMap).length > 0) {
    nextProtoProject.resourceLock = protoResourceLockMap;
  } else {
    delete nextProtoProject.resourceLock;
  }
  if (mergedStageSync !== undefined) {
    nextProtoProject.stageSync = mergedStageSync;
  } else {
    delete nextProtoProject.stageSync;
  }
  return normalizeProjectScreens(nextProtoProject);
}

/**
 * Updates a single product direction card (`TensionCard`) in-place without touching
 * sibling cards, preserving card `id` and slot order. Only triggers downstream
 * Sketch/Prototype drift tracking (`prepareStageSyncBeforeIdeaMutation`) when the
 * mutated card is the currently active direction (`activeTensionId === tensionId`).
 */
export function applyTensionCardUpdate(
  project: ProjectRecord,
  tensionId: string,
  patch: Partial<Omit<ProductGraph['tensionCards'][number], 'id'>>
): ProjectRecord {
  const existing = (project.productGraph.tensionCards || []).find((c) => c.id === tensionId);
  if (!existing) return project;

  const clean = (val: string | undefined, fallback: string, allowEmpty = true): string => {
    if (typeof val !== 'string') return fallback;
    const trimmed = val.trim();
    if (!allowEmpty && !trimmed) return fallback;
    return trimmed;
  };

  const nextCard = {
    ...existing,
    id: existing.id,
    title: clean(patch.title, existing.title, false),
    tagline: clean(patch.tagline, existing.tagline, true),
    persona: clean(patch.persona, existing.persona, true),
    differentiator: clean(patch.differentiator, existing.differentiator, true),
    accentHint: clean(patch.accentHint, existing.accentHint, false),
    recommendedDesignSystem: clean(
      patch.recommendedDesignSystem,
      existing.recommendedDesignSystem,
      true
    ),
  };

  const unchanged =
    nextCard.title === existing.title &&
    nextCard.tagline === existing.tagline &&
    nextCard.persona === existing.persona &&
    nextCard.differentiator === existing.differentiator &&
    nextCard.accentHint === existing.accentHint &&
    nextCard.recommendedDesignSystem === existing.recommendedDesignSystem;

  if (unchanged) return project;

  const isEditingActive = project.productGraph.activeTensionId === tensionId;
  return {
    ...project,
    ...(isEditingActive ? { stageSync: prepareStageSyncBeforeIdeaMutation(project) } : {}),
    productGraph: {
      ...project.productGraph,
      tensionCards: project.productGraph.tensionCards.map((c) =>
        c.id === tensionId ? nextCard : c
      ),
    },
  };
}

function getEffectiveSurfaceSelectedIds(surface: GenUIDecisionSurface): string[] {
  if (surface.resolvedValue && surface.resolvedValue.length > 0) {
    return surface.resolvedValue;
  }
  if (surface.defaultSelected && surface.defaultSelected.length > 0) {
    return surface.defaultSelected;
  }
  return surface.options[0] ? [surface.options[0].id] : [];
}

/**
 * Updates a single scope option block (`GenUIDecisionOption`) in-place inside a surface,
 * preserving its `id`, order, and sibling options. Triggers `prepareStageSyncBeforeIdeaMutation`
 * only when the surface belongs to Stage 1 (`idea`) and the edited option is currently selected.
 */
export function applyScopeOptionUpdate(
  project: ProjectRecord,
  surfaceId: string,
  optionId: string,
  patch: { label?: string; description?: string; tag?: string }
): ProjectRecord {
  const surface = (project.productGraph.genuiSurfaces || []).find((s) => s.id === surfaceId);
  if (!surface) return project;
  const existing = surface.options.find((o) => o.id === optionId);
  if (!existing) return project;

  const nextLabel =
    typeof patch.label === 'string' && patch.label.trim().length > 0
      ? patch.label.trim().slice(0, 60)
      : existing.label;
  const nextDescription =
    patch.description !== undefined
      ? patch.description.trim().slice(0, 200) || undefined
      : existing.description;
  const nextTag =
    patch.tag !== undefined ? patch.tag.trim().slice(0, 24) || undefined : existing.tag;

  const unchanged =
    nextLabel === existing.label &&
    (nextDescription || '') === (existing.description || '') &&
    (nextTag || '') === (existing.tag || '');
  if (unchanged) return project;

  const nextOption = {
    ...existing,
    id: existing.id,
    label: nextLabel,
    ...(nextDescription ? { description: nextDescription } : {}),
    ...(nextTag ? { tag: nextTag } : {}),
  };
  if (!nextDescription) delete nextOption.description;
  if (!nextTag) delete nextOption.tag;

  const isIdeaSurface = (surface.stage || 'idea') === 'idea';
  const isSelected = getEffectiveSurfaceSelectedIds(surface).includes(optionId);

  return {
    ...project,
    ...(isIdeaSurface && isSelected
      ? { stageSync: prepareStageSyncBeforeIdeaMutation(project) }
      : {}),
    productGraph: {
      ...project.productGraph,
      genuiSurfaces: project.productGraph.genuiSurfaces.map((s) =>
        s.id === surfaceId
          ? {
              ...s,
              options: s.options.map((o) => (o.id === optionId ? nextOption : o)),
            }
          : s
      ),
    },
  };
}

/**
 * Appends a manually added scope module block to an Idea surface (or creates a default
 * `产品功能` surface when none exists yet). In `multi-choice` mode, newly added blocks
 * are selected by default while preserving any previously active `defaultSelected` items.
 */
export function addScopeOptionToProject(
  project: ProjectRecord,
  surfaceId: string | null,
  input: {
    id?: string;
    label: string;
    description?: string;
    tag?: string;
    selectByDefault?: boolean;
  }
): {
  project: ProjectRecord;
  option: GenUIDecisionSurface['options'][number];
  surfaceId: string;
} | null {
  const label = (input.label || '').trim().slice(0, 60);
  if (!label) return null;

  const description = input.description?.trim().slice(0, 200) || undefined;
  const tag = input.tag?.trim().slice(0, 24) || undefined;

  const surfaces = project.productGraph.genuiSurfaces || [];
  const existingSurface =
    (surfaceId ? surfaces.find((s) => s.id === surfaceId) : undefined) ||
    surfaces.find((s) => (s.stage || 'idea') === 'idea') ||
    null;

  const existingIds = new Set((existingSurface?.options || []).map((o) => o.id));
  let optionId = (input.id || '').trim();
  if (!optionId || existingIds.has(optionId)) {
    let suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    while (existingIds.has(`opt-custom-${suffix}`)) {
      suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    }
    optionId = `opt-custom-${suffix}`;
  }

  const newOption: GenUIDecisionSurface['options'][number] = {
    id: optionId,
    label,
    ...(description ? { description } : {}),
    ...(tag ? { tag } : {}),
  };

  if (!existingSurface) {
    const newSurfaceId = surfaceId || 'scope-v1';
    const newSurface: GenUIDecisionSurface = {
      id: newSurfaceId,
      stage: 'idea',
      kind: 'multi-choice',
      title: '产品功能',
      options: [newOption],
      defaultSelected: [newOption.id],
      resolvedValue: [newOption.id],
    };
    const nextProject: ProjectRecord = {
      ...project,
      stageSync: prepareStageSyncBeforeIdeaMutation(project),
      productGraph: {
        ...project.productGraph,
        genuiSurfaces: [newSurface, ...surfaces],
      },
    };
    return { project: nextProject, option: newOption, surfaceId: newSurfaceId };
  }

  const isMulti = existingSurface.kind === 'multi-choice';
  const shouldSelect =
    input.selectByDefault !== false && (isMulti || existingSurface.options.length === 0);
  const currentSelected = getEffectiveSurfaceSelectedIds(existingSurface);
  const nextSelected = shouldSelect
    ? Array.from(new Set([...currentSelected, newOption.id]))
    : currentSelected;

  const isIdeaSurface = (existingSurface.stage || 'idea') === 'idea';
  const nextProject: ProjectRecord = {
    ...project,
    ...(isIdeaSurface && shouldSelect
      ? { stageSync: prepareStageSyncBeforeIdeaMutation(project) }
      : {}),
    productGraph: {
      ...project.productGraph,
      genuiSurfaces: surfaces.map((s) =>
        s.id === existingSurface.id
          ? {
              ...s,
              options: [...s.options, newOption],
              ...(shouldSelect ? { resolvedValue: nextSelected } : {}),
            }
          : s
      ),
    },
  };

  return { project: nextProject, option: newOption, surfaceId: existingSurface.id };
}

/**
 * Removes a scope option block from a surface when at least one sibling option remains,
 * keeping `resolvedValue` / `defaultSelected` valid.
 */
export function removeScopeOptionFromProject(
  project: ProjectRecord,
  surfaceId: string,
  optionId: string
): ProjectRecord {
  const surfaces = project.productGraph.genuiSurfaces || [];
  const surface = surfaces.find((s) => s.id === surfaceId);
  if (!surface || surface.options.length <= 1) return project;
  if (!surface.options.some((o) => o.id === optionId)) return project;

  const remainingOptions = surface.options.filter((o) => o.id !== optionId);
  const wasSelected = getEffectiveSurfaceSelectedIds(surface).includes(optionId);
  const nextResolved = surface.resolvedValue
    ? surface.resolvedValue.filter((id) => id !== optionId)
    : undefined;
  const repairedResolved =
    nextResolved !== undefined
      ? nextResolved.length > 0
        ? nextResolved
        : [remainingOptions[0].id]
      : undefined;
  const nextDefault = surface.defaultSelected
    ? surface.defaultSelected.filter((id) => id !== optionId)
    : undefined;
  const repairedDefault =
    nextDefault !== undefined
      ? nextDefault.length > 0
        ? nextDefault
        : [remainingOptions[0].id]
      : undefined;

  const isIdeaSurface = (surface.stage || 'idea') === 'idea';

  return {
    ...project,
    ...(isIdeaSurface && wasSelected
      ? { stageSync: prepareStageSyncBeforeIdeaMutation(project) }
      : {}),
    productGraph: {
      ...project.productGraph,
      genuiSurfaces: surfaces.map((s) =>
        s.id === surfaceId
          ? {
              ...s,
              options: remainingOptions,
              ...(repairedResolved !== undefined ? { resolvedValue: repairedResolved } : {}),
              ...(repairedDefault !== undefined ? { defaultSelected: repairedDefault } : {}),
            }
          : s
      ),
    },
  };
}

/**
 * Returns true if any version record on the project has its historical content omitted
 * (e.g., returned from a `?lite=1` list payload or lightweight SSR bootstrap).
 */
export function hasOmittedVersionContent(project: ProjectRecord | null | undefined): boolean {
  if (!project || !Array.isArray(project.versions) || project.versions.length === 0) return false;
  return project.versions.some((v) => Boolean(v.contentOmitted));
}

/**
 * Produces a lightweight projection of a project that strips bulky historical
 * `versions[].content` (often 90%+ of multi-version payload size) while preserving:
 * - Full version metadata (`id`, `parentVersionId`, `branchName`, `label`, `filePath`, `kind`, etc.)
 * - `contentOmitted: true` and `contentBytes: v.content.length` so UI shows real byte sizes
 *   and safely disables restore/fork/diff until full hydration completes
 * - Full `content` for:
 *   1) Each artifact key's latest version
 *   2) Every version referenced in `project.activeVersionByKey`
 *   3) Any `excalidraw_scene` version matching `project.stageSync?.prototypeSyncedSketchRev`
 *      when it differs from current sketch rev (so `evaluateStageWorkflow` never triggers
 *      false-positive stale-drift banners prior to hydration).
 */
const stripHistoricalVersionCache = new WeakMap<
  ProjectRecord,
  {
    versions: ArtifactVersionRecord[];
    versionsLen: number;
    lastVersionId: string | undefined;
    sketchSceneJson: string;
    syncedSketchRev: string | undefined;
    activeVersionByKey: Record<string, string> | undefined;
    name: string;
    updatedAt: string;
    shareEnabled: boolean | undefined;
    shareSlug: string;
    shareConfig: ProjectRecord['shareConfig'];
    activeStage: StageMode;
    activeScreenFilePath: string;
    files: Record<string, string>;
    productGraph: ProductGraph;
    resourceLock: ProjectRecord['resourceLock'];
    comments: ProjectCommentRecord[];
    messages: ProjectRecord['messages'];
    critiques: ProjectRecord['critiques'];
    result: ProjectRecord;
  }
>();

export function stripHistoricalVersionContent(project: ProjectRecord): ProjectRecord {
  const versions = project.versions;
  if (!Array.isArray(versions) || versions.length <= 1) return project;
  const syncedSketchRev = project.stageSync?.prototypeSyncedSketchRev;
  const lastVersionId = versions[versions.length - 1]?.id;
  const cached = stripHistoricalVersionCache.get(project);
  if (
    cached &&
    cached.versions === versions &&
    cached.versionsLen === versions.length &&
    cached.lastVersionId === lastVersionId &&
    cached.sketchSceneJson === project.sketchSceneJson &&
    cached.syncedSketchRev === syncedSketchRev &&
    cached.activeVersionByKey === project.activeVersionByKey &&
    cached.name === project.name &&
    cached.updatedAt === project.updatedAt &&
    cached.shareEnabled === project.shareEnabled &&
    cached.shareSlug === project.shareSlug &&
    cached.shareConfig === project.shareConfig &&
    cached.activeStage === project.activeStage &&
    cached.activeScreenFilePath === project.activeScreenFilePath &&
    cached.files === project.files &&
    cached.productGraph === project.productGraph &&
    cached.resourceLock === project.resourceLock &&
    cached.comments === project.comments &&
    cached.messages === project.messages &&
    cached.critiques === project.critiques
  ) {
    return cached.result;
  }
  const retainedIds = new Set<string>();
  const latestByKey = new Map<string, string>();
  for (const v of versions) {
    latestByKey.set(getArtifactVersionKey(v.kind, v.filePath), v.id);
  }
  for (const id of latestByKey.values()) {
    retainedIds.add(id);
  }
  if (project.activeVersionByKey) {
    for (const id of Object.values(project.activeVersionByKey)) {
      if (id) retainedIds.add(id);
    }
  }
  if (syncedSketchRev) {
    const cleanSketch = sanitizeExcalidrawSceneJson(project.sketchSceneJson).json;
    const currentRev = computeSketchContentRev(cleanSketch);
    if (syncedSketchRev !== currentRev) {
      for (const v of versions) {
        if (retainedIds.has(v.id)) continue;
        if (v.kind !== 'excalidraw_scene' || !v.content) continue;
        const cleanVer = sanitizeExcalidrawSceneJson(v.content).json;
        if (
          computeSketchContentRev(cleanVer) === syncedSketchRev ||
          computeLegacySketchContentRev(cleanVer) === syncedSketchRev ||
          computeLegacySketchContentRev(v.content) === syncedSketchRev
        ) {
          retainedIds.add(v.id);
          break;
        }
      }
    }
  }

  let changed = false;
  const nextVersions = versions.map((v) => {
    if (retainedIds.has(v.id)) return v;
    if (v.contentOmitted && v.content === '') return v;
    changed = true;
    return {
      ...v,
      content: '',
      contentOmitted: true,
      contentBytes:
        typeof v.contentBytes === 'number' && v.contentBytes > 0
          ? v.contentBytes
          : v.content.length,
    };
  });
  const result = changed
    ? {
        ...project,
        versions: nextVersions,
      }
    : project;
  stripHistoricalVersionCache.set(project, {
    versions,
    versionsLen: versions.length,
    lastVersionId,
    sketchSceneJson: project.sketchSceneJson,
    syncedSketchRev,
    activeVersionByKey: project.activeVersionByKey,
    name: project.name,
    updatedAt: project.updatedAt,
    shareEnabled: project.shareEnabled,
    shareSlug: project.shareSlug,
    shareConfig: project.shareConfig,
    activeStage: project.activeStage,
    activeScreenFilePath: project.activeScreenFilePath,
    files: project.files,
    productGraph: project.productGraph,
    resourceLock: project.resourceLock,
    comments: project.comments,
    messages: project.messages,
    critiques: project.critiques,
    result,
  });
  return result;
}

function resolveCoverFileEntry(project: ProjectRecord): { coverFilePath: string; coverHtml: string } {
  const files = project.files || {};
  if (project.activeScreenFilePath && files[project.activeScreenFilePath]) {
    return {
      coverFilePath: project.activeScreenFilePath,
      coverHtml: files[project.activeScreenFilePath],
    };
  }
  if (files['index.html']) {
    return { coverFilePath: 'index.html', coverHtml: files['index.html'] };
  }
  const firstHtml = Object.entries(files).find(([fp]) => /\.html?$/i.test(fp));
  if (firstHtml) {
    return { coverFilePath: firstHtml[0], coverHtml: firstHtml[1] };
  }
  const firstAny = Object.entries(files)[0];
  if (firstAny) {
    return { coverFilePath: firstAny[0], coverHtml: firstAny[1] };
  }
  return { coverFilePath: project.activeScreenFilePath || 'index.html', coverHtml: '' };
}

const SKETCH_ELEMENT_COUNT_CACHE_MAX = 128;
const sketchSemanticCountCache = new Map<string, number>();

function fastCountSketchElementsForSummary(sketchSceneJson?: string): number {
  if (!sketchSceneJson) return 0;
  const trimmed = sketchSceneJson.trim();
  if (!trimmed || trimmed === '{}' || trimmed === 'null') return 0;
  // Fast O(1) skip for blank or empty-elements Excalidraw documents (avoids JSON.parse on non-sketch projects)
  if (
    trimmed === '{"elements":[],"appState":null,"files":{}}' ||
    !trimmed.includes('"elements"') ||
    /"elements"\s*:\s*\[\s*\]/.test(trimmed)
  ) {
    return 0;
  }
  const cached = sketchSemanticCountCache.get(trimmed);
  if (cached !== undefined) return cached;
  const computed = countSanitizedSemanticSketchElements(trimmed);
  if (sketchSemanticCountCache.size >= SKETCH_ELEMENT_COUNT_CACHE_MAX) {
    const oldestKey = sketchSemanticCountCache.keys().next().value;
    if (oldestKey !== undefined) sketchSemanticCountCache.delete(oldestKey);
  }
  sketchSemanticCountCache.set(trimmed, computed);
  return computed;
}

function stripExcalidrawEmbeddedFilesForSummary(sketchSceneJson?: string): string {
  if (!sketchSceneJson || !sketchSceneJson.trim()) return '';
  // Fast O(1) path when `files` map is absent or empty (`"files":{}`)
  if (!/"files"\s*:\s*\{\s*"/.test(sketchSceneJson)) {
    return sketchSceneJson;
  }
  try {
    const parsed = JSON.parse(sketchSceneJson) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && parsed.files && Object.keys(parsed.files as object).length > 0) {
      return JSON.stringify({ ...parsed, files: {} });
    }
    return sketchSceneJson;
  } catch {
    return sketchSceneJson;
  }
}

function buildSummaryProductGraph(graph: ProductGraph): ProductGraph {
  const brief = (graph.brief || '').length > 420 ? `${graph.brief.slice(0, 420)}…` : graph.brief || '';
  return {
    ...graph,
    brief,
    tensionCards: (graph.tensionCards || []).slice(0, 4).map((t) => ({
      ...t,
      tagline: (t.tagline || '').slice(0, 180),
      differentiator: (t.differentiator || '').slice(0, 180),
    })),
    genuiSurfaces: (graph.genuiSurfaces || []).slice(0, 1).map((s) => ({
      ...s,
      description: s.description ? s.description.slice(0, 180) : undefined,
      options: (s.options || []).slice(0, 4).map((o) => ({
        id: o.id,
        label: o.label,
      })),
    })),
  };
}

/**
 * Projects a full `ProjectRecord` down to a lightweight `ProjectListSummary` for Home / List cards.
 * Eliminates 100% of chat turns, Base64 image attachments, historical versions, comments, critiques,
 * secondary prototype screens, and inactive-stage sketch payloads.
 */
export function toProjectListSummary(project: ProjectRecord): ProjectListSummary {
  const fileKeys = Object.keys(project.files || {});
  const screenCount =
    project.listSummaryOnly &&
    typeof project.screenCount === 'number' &&
    project.screenCount >= fileKeys.length
      ? project.screenCount
      : fileKeys.length;
  const loadedMsgCount = (project.messages || []).length;
  const messageCount =
    project.listSummaryOnly &&
    typeof project.messageCount === 'number' &&
    project.messageCount >= loadedMsgCount
      ? project.messageCount
      : loadedMsgCount;
  const sketchElementCount =
    project.listSummaryOnly &&
    typeof project.sketchElementCountSummary === 'number' &&
    (!project.sketchSceneJson || !project.sketchSceneJson.trim() || project.activeStage !== 'sketch')
      ? project.sketchElementCountSummary
      : (() => {
          const loadedSketchCount = fastCountSketchElementsForSummary(project.sketchSceneJson);
          return project.listSummaryOnly &&
            typeof project.sketchElementCountSummary === 'number' &&
            project.sketchElementCountSummary >= loadedSketchCount
            ? project.sketchElementCountSummary
            : loadedSketchCount;
        })();
  const hasSketch =
    sketchElementCount > 0 ||
    Boolean(project.listSummaryOnly && project.hasSketchSummary === true);
  const loadedVersionCount = (project.versions || []).length;
  const versionCount =
    project.listSummaryOnly &&
    typeof project.versionCountSummary === 'number' &&
    project.versionCountSummary >= loadedVersionCount
      ? project.versionCountSummary
      : loadedVersionCount;
  const loadedOpenCritiqueCount = (project.critiques || []).filter((c) => !c.resolved).length;
  const openCritiqueCount =
    project.listSummaryOnly &&
    typeof project.openCritiqueCountSummary === 'number' &&
    project.openCritiqueCountSummary >= loadedOpenCritiqueCount
      ? project.openCritiqueCountSummary
      : loadedOpenCritiqueCount;
  const { coverFilePath, coverHtml } = resolveCoverFileEntry(project);
  const needCoverHtml = project.activeStage === 'prototype';
  const needSketchPreview = project.activeStage === 'sketch';

  const inferredLegacyProtoBaseline =
    !project.stageSync && !project.listSummaryOnly
      ? inferLegacyPrototypeBaselineDesignSystemSlug(
          project.files,
          project.productGraph?.designSystemSlug
        )
      : '';
  const summaryStageSync: StageSyncState | undefined = project.stageSync
    ? project.stageSync
    : inferredLegacyProtoBaseline
      ? {
          prototypeBaseline: {
            ...captureIdeaSnapshot(project.productGraph),
            designSystemSlug: inferredLegacyProtoBaseline,
          },
        }
      : undefined;

  return {
    id: project.id,
    workspaceId: project.workspaceId,
    name: project.name,
    slug: project.slug,
    activeStage: project.activeStage,
    activeScreenFilePath: coverFilePath,
    screenCount,
    messageCount,
    hasSketch,
    sketchElementCount,
    versionCount,
    openCritiqueCount,
    coverFilePath,
    coverHtml: needCoverHtml ? coverHtml : '',
    sketchSceneJson: needSketchPreview
      ? stripExcalidrawEmbeddedFilesForSummary(project.sketchSceneJson)
      : '',
    productGraph: buildSummaryProductGraph(project.productGraph),
    ...(sanitizeResourceLockMap(project.resourceLock)
      ? { resourceLock: sanitizeResourceLockMap(project.resourceLock)! }
      : {}),
    ...(summaryStageSync ? { stageSync: summaryStageSync } : {}),
    shareSlug: project.shareSlug,
    shareEnabled: project.shareEnabled,
    ...(project.lifecycleStatus ? { lifecycleStatus: normalizeProjectLifecycleStatus(project.lifecycleStatus) } : {}),
    ...(normalizeProjectFolder(project.folder) ? { folder: normalizeProjectFolder(project.folder) } : {}),
    ...(normalizeProjectTags(project.tags)?.length ? { tags: normalizeProjectTags(project.tags) } : {}),
    ...(project.deletedAt ? { deletedAt: project.deletedAt } : {}),
    updatedAt: project.updatedAt,
  };
}

export function toProjectSummaryDescriptor(
  summary: ProjectListSummary
): ProjectSummaryDescriptor {
    const {
    coverHtml: _coverHtml,
    sketchSceneJson: _sketchSceneJson,
    productGraph: _productGraph,
    stageSync: _stageSync,
    resourceLock: _resourceLock,
    ...descriptor
  } = summary;
  return descriptor;
}

/**
 * Converts a `ProjectListSummary` (or full `ProjectRecord`) into a `ProjectRecord`-compatible
 * lightweight card shell (`listSummaryOnly: true`) that `EntryHomeView` & `ProjectThumbnailCover`
 * can render directly before full on-open hydration.
 */
export function stripProjectForListSummary(
  source: ProjectRecord | ProjectListSummary
): ProjectRecord {
  const summary = 'coverFilePath' in source ? source : toProjectListSummary(source);
  const files: Record<string, string> =
    summary.coverHtml && summary.coverFilePath
      ? { [summary.coverFilePath]: summary.coverHtml }
      : {};
  return {
    id: summary.id,
    workspaceId: summary.workspaceId,
    name: summary.name,
    slug: summary.slug,
    activeStage: summary.activeStage,
    productGraph: summary.productGraph,
    sketchSceneJson: summary.sketchSceneJson,
    activeScreenFilePath: summary.activeScreenFilePath,
    files,
    screenCount: summary.screenCount,
    messageCount: summary.messageCount,
    hasSketchSummary: summary.hasSketch,
    sketchElementCountSummary: summary.sketchElementCount,
    versionCountSummary: summary.versionCount,
    openCritiqueCountSummary: summary.openCritiqueCount,
    listSummaryOnly: true,
    versions: [],
    ...(sanitizeResourceLockMap(summary.resourceLock)
      ? { resourceLock: sanitizeResourceLockMap(summary.resourceLock)! }
      : {}),
    comments: [],
    critiques: [],
    messages: [],
    ...(summary.stageSync ? { stageSync: summary.stageSync } : {}),
    shareSlug: summary.shareSlug,
    shareEnabled: summary.shareEnabled,
    ...(summary.lifecycleStatus ? { lifecycleStatus: normalizeProjectLifecycleStatus(summary.lifecycleStatus) } : {}),
    ...(normalizeProjectFolder(summary.folder) ? { folder: normalizeProjectFolder(summary.folder) } : {}),
    ...(normalizeProjectTags(summary.tags)?.length ? { tags: normalizeProjectTags(summary.tags) } : {}),
    ...(summary.deletedAt ? { deletedAt: summary.deletedAt } : {}),
    updatedAt: summary.updatedAt,
  };
}

export function normalizeProjectLifecycleStatus(raw: unknown): ProjectLifecycleStatus {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'in_review' || val === 'in-review' || val === 'review') return 'in_review';
  if (val === 'approved' || val === 'final' || val === 'finalized') return 'approved';
  if (val === 'archived' || val === 'archive') return 'archived';
  return 'draft';
}

export function getProjectLifecycleStatusLabel(
  status: ProjectLifecycleStatus | undefined,
  locale: UiLocale = 'zh'
): string {
  const norm = normalizeProjectLifecycleStatus(status);
  if (locale === 'en') {
    switch (norm) {
      case 'in_review':
        return 'In Review';
      case 'approved':
        return 'Approved';
      case 'archived':
        return 'Archived';
      default:
        return 'Draft';
    }
  }
  switch (norm) {
    case 'in_review':
      return '评审中';
    case 'approved':
      return '已定稿';
    case 'archived':
      return '归档';
    default:
      return '草稿';
  }
}

export function normalizeProjectFolder(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\0-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function normalizeProjectTags(raw: unknown): string[] | undefined {
  const candidates: string[] = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string')
    : typeof raw === 'string'
      ? raw.split(/[,，、;；]+/)
      : [];
  if (candidates.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const cand of candidates) {
    const cleaned = cand
      .replace(/[\0-\x1f\x7f]+/g, ' ')
      .trim()
      .replace(/^#+/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 12) break;
  }
  return out.length > 0 ? out : undefined;
}

export function isProjectTrashExpired(
  deletedAt: string | null | undefined,
  nowMs = Date.now(),
  retentionDays = TRASH_RETENTION_DAYS
): boolean {
  if (!deletedAt || typeof deletedAt !== 'string') return false;
  const deletedMs = Date.parse(deletedAt);
  if (!Number.isFinite(deletedMs)) return false;
  return nowMs - deletedMs >= retentionDays * 24 * 60 * 60 * 1000;
}

export function computeTrashDaysRemaining(
  deletedAt: string | null | undefined,
  nowMs = Date.now(),
  retentionDays = TRASH_RETENTION_DAYS
): number {
  if (!deletedAt || typeof deletedAt !== 'string') return retentionDays;
  const deletedMs = Date.parse(deletedAt);
  if (!Number.isFinite(deletedMs)) return retentionDays;
  const expiresAtMs = deletedMs + retentionDays * 24 * 60 * 60 * 1000;
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) return 0;
  return Math.max(1, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)));
}

export type ProjectSortOrder = 'updated-desc' | 'updated-asc' | 'name-asc';

export interface FormattedProjectUpdatedAt {
  valid: boolean;
  /** Concise relative or short calendar timestamp without action prefix */
  relative: string;
  /** Card-ready caption with modified prefix, e.g. "刚刚修改" / "修改于 3 小时前" / "Updated 3h ago" */
  cardLabel: string;
  /** Exact local timestamp "YYYY-MM-DD HH:mm:ss" */
  exact: string;
  /** Full hover tooltip, e.g. "最新修改：2026-12-17 16:42:08" / "Last modified: 2026-12-17 16:42:08" */
  tooltip: string;
}

const VIEW_NAVIGATION_ONLY_KEYS = new Set<string>(['activeStage', 'activeScreenFilePath']);
const PATCH_ENVELOPE_IGNORED_KEYS = new Set<string>([
  'collabClientId',
  'clientPatchSeq',
  'supersededClientPatchSeqs',
]);

/**
 * Returns `true` strictly when a `ProjectPatchPayload` contains ONLY view-navigation fields
 * (`activeStage` and/or `activeScreenFilePath`, plus optional transport sequence metadata) and zero
 * content, graph, sketch, file, version, comment, critique, message, sync, or share mutations.
 *
 * Used by `PUT /api/projects/[id]` so remembering the last-viewed stage/screen tab across reloads
 * never overwrites a project's real `updatedAt` modification timestamp.
 */
export function isViewNavigationOnlyProjectPatch(
  patch: ProjectPatchPayload | Record<string, unknown> | null | undefined
): boolean {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return true;
  const raw = patch as Record<string, unknown>;
  if (raw.clearedProjectKeys !== undefined) {
    if (!Array.isArray(raw.clearedProjectKeys) || raw.clearedProjectKeys.length > 0) {
      return false;
    }
  }
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined) continue;
    if (key === 'clearedProjectKeys') continue;
    if (PATCH_ENVELOPE_IGNORED_KEYS.has(key)) continue;
    if (!VIEW_NAVIGATION_ONLY_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

/**
 * Parses `ProjectRecord.updatedAt` into epoch milliseconds, returning `NaN` for empty or invalid strings.
 */
export function parseProjectUpdatedAtMs(iso: string | null | undefined): number {
  if (!iso || typeof iso !== 'string') return Number.NaN;
  const trimmed = iso.trim();
  if (!trimmed) return Number.NaN;
  return Date.parse(trimmed);
}

/**
 * Non-mutating, deterministic project list sorter supporting:
 * - `'updated-desc'` (default): newest modified first
 * - `'updated-asc'`: oldest modified first
 * - `'name-asc'`: alphabetical by project name (natural numeric collation), tie-breaking by newest modified
 *
 * Records with missing/unparseable `updatedAt` always sort after valid timestamps so corrupt dates
 * never hijack the top of either `'updated-desc'` or `'updated-asc'`.
 */
export function sortProjects<T extends Pick<ProjectRecord, 'name' | 'updatedAt'>>(
  projects: readonly T[],
  order: ProjectSortOrder = 'updated-desc',
  locale: UiLocale = 'zh'
): T[] {
  if (projects.length <= 1) return [...projects];
  const collatorLocale = locale === 'en' ? 'en' : 'zh-Hans-CN';
  const compareUpdatedDesc = (a: T, b: T): number => {
    const tsA = parseProjectUpdatedAtMs(a.updatedAt);
    const tsB = parseProjectUpdatedAtMs(b.updatedAt);
    const validA = Number.isFinite(tsA);
    const validB = Number.isFinite(tsB);
    if (validA && validB) return tsB - tsA;
    if (validA !== validB) return validA ? -1 : 1;
    return 0;
  };
  return [...projects].sort((a, b) => {
    if (order === 'updated-asc') {
      const tsA = parseProjectUpdatedAtMs(a.updatedAt);
      const tsB = parseProjectUpdatedAtMs(b.updatedAt);
      const validA = Number.isFinite(tsA);
      const validB = Number.isFinite(tsB);
      if (validA && validB) return tsA - tsB;
      if (validA !== validB) return validA ? -1 : 1;
      return 0;
    }
    if (order === 'name-asc') {
      const nameA = (a.name || '').trim();
      const nameB = (b.name || '').trim();
      const byName = nameA.localeCompare(nameB, collatorLocale, {
        numeric: true,
        sensitivity: 'base',
      });
      if (byName !== 0) return byName;
      return compareUpdatedDesc(a, b);
    }
    return compareUpdatedDesc(a, b);
  });
}

const PROJECT_TIME_MONTHS_EN = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function padTime2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats a project's `updatedAt` ISO timestamp into restrained, bilingual studio copy for Home & All Projects cards.
 */
export function formatProjectUpdatedAt(
  isoString: string | null | undefined,
  locale: UiLocale = 'zh',
  nowMs: number = Date.now()
): FormattedProjectUpdatedAt {
  const ts = parseProjectUpdatedAtMs(isoString);
  if (!Number.isFinite(ts)) {
    return {
      valid: false,
      relative: '',
      cardLabel: '',
      exact: '',
      tooltip: '',
    };
  }
  const d = new Date(ts);
  const exact = `${d.getFullYear()}-${padTime2(d.getMonth() + 1)}-${padTime2(d.getDate())} ${padTime2(d.getHours())}:${padTime2(d.getMinutes())}:${padTime2(d.getSeconds())}`;
  const hm = `${padTime2(d.getHours())}:${padTime2(d.getMinutes())}`;
  const tooltip = locale === 'en' ? `Last modified: ${exact}` : `最新修改：${exact}`;

  const diffMs = nowMs - ts;
  // Far-future timestamps (>60s ahead of local clock) render as explicit calendar dates rather than "Just now"
  if (diffMs < -60_000) {
    const nowYear = new Date(nowMs).getFullYear();
    const sameYear = d.getFullYear() === nowYear;
    const relative =
      locale === 'en'
        ? sameYear
          ? `${PROJECT_TIME_MONTHS_EN[d.getMonth()]} ${d.getDate()}, ${hm}`
          : `${PROJECT_TIME_MONTHS_EN[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`
        : sameYear
          ? `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
          : `${d.getFullYear()}-${padTime2(d.getMonth() + 1)}-${padTime2(d.getDate())}`;
    return {
      valid: true,
      relative,
      cardLabel: locale === 'en' ? `Updated ${relative}` : `修改于 ${relative}`,
      exact,
      tooltip,
    };
  }

  const diffSec = Math.max(0, Math.floor(diffMs / 1000));
  if (diffSec < 45) {
    return {
      valid: true,
      relative: locale === 'en' ? 'Just now' : '刚刚',
      cardLabel: locale === 'en' ? 'Updated just now' : '刚刚修改',
      exact,
      tooltip,
    };
  }
  if (diffSec < 3600) {
    const mins = Math.max(1, Math.floor(diffSec / 60));
    const relative = locale === 'en' ? `${mins}m ago` : `${mins} 分钟前`;
    return {
      valid: true,
      relative,
      cardLabel: locale === 'en' ? `Updated ${relative}` : `修改于 ${relative}`,
      exact,
      tooltip,
    };
  }

  const nowDate = new Date(nowMs);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate()
  ).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const calendarDayDiff = Math.round((startOfToday - startOfTarget) / (24 * 3600 * 1000));

  if (calendarDayDiff <= 0) {
    const hrs = Math.max(1, Math.floor(diffSec / 3600));
    const relative = locale === 'en' ? `${hrs}h ago` : `${hrs} 小时前`;
    return {
      valid: true,
      relative,
      cardLabel: locale === 'en' ? `Updated ${relative}` : `修改于 ${relative}`,
      exact,
      tooltip,
    };
  }
  if (calendarDayDiff === 1) {
    const relative = locale === 'en' ? `Yesterday ${hm}` : `昨天 ${hm}`;
    return {
      valid: true,
      relative,
      cardLabel: locale === 'en' ? `Updated yesterday ${hm}` : `修改于 ${relative}`,
      exact,
      tooltip,
    };
  }
  if (calendarDayDiff < 7) {
    const relative = locale === 'en' ? `${calendarDayDiff}d ago` : `${calendarDayDiff} 天前`;
    return {
      valid: true,
      relative,
      cardLabel: locale === 'en' ? `Updated ${relative}` : `修改于 ${relative}`,
      exact,
      tooltip,
    };
  }

  const sameYear = d.getFullYear() === nowDate.getFullYear();
  if (locale === 'en') {
    const relative = sameYear
      ? `${PROJECT_TIME_MONTHS_EN[d.getMonth()]} ${d.getDate()}, ${hm}`
      : `${PROJECT_TIME_MONTHS_EN[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
    return {
      valid: true,
      relative,
      cardLabel: `Updated ${relative}`,
      exact,
      tooltip,
    };
  }
  const relative = sameYear
    ? `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
    : `${d.getFullYear()}-${padTime2(d.getMonth() + 1)}-${padTime2(d.getDate())}`;
  return {
    valid: true,
    relative,
    cardLabel: `修改于 ${relative}`,
    exact,
    tooltip,
  };
}

/**
 * Normalizes a candidate project rename, returning `null` when blank or identical (after trim)
 * to `currentName` so callers skip no-op mutations and spurious rename toasts.
 */
export function normalizeProjectRename(
  currentName: string | null | undefined,
  rawNextName: string | null | undefined
): string | null {
  const trimmed = typeof rawNextName === 'string' ? rawNextName.trim() : '';
  if (!trimmed) return null;
  if (typeof currentName === 'string' && trimmed === currentName) return null;
  return trimmed;
}

export interface MergeRefreshedProjectSummariesOptions {
  inFlightPatchCountByProject?: ReadonlyMap<string, number>;
  openProjectIds?: readonly string[];
  /**
   * Monotonic structural project-list mutation sequence number captured immediately before the
   * passive `GET /api/projects?lite=1&summary=1` request started. Paired with
   * `locallyAddedAtSeqByProject` and `locallyDeletedAtSeqByProject` so an already-in-flight GET
   * never drops a newly created/duplicated project or resurrects a project deleted locally while
   * the GET was in flight.
   */
  requestStartMutationSeq?: number;
  locallyAddedAtSeqByProject?: ReadonlyMap<string, number>;
  locallyDeletedAtSeqByProject?: ReadonlyMap<string, number>;
}

export interface MergeRefreshedProjectSummariesResult {
  projects: ProjectRecord[];
  staleOpenIdsToRefresh: string[];
}

/**
 * Reconciles a passive `GET /api/projects?lite=1&summary=1` list with local state while enforcing
 * monotonic `updatedAt` protection so late-arriving responses never roll back newer settled mutations,
 * drop projects created/duplicated while the GET was in flight, or resurrect projects deleted locally.
 */
export function mergeRefreshedProjectSummaries(
  prev: ProjectRecord[],
  serverList: ProjectRecord[],
  options?: MergeRefreshedProjectSummariesOptions
): MergeRefreshedProjectSummariesResult {
  const inFlightMap = options?.inFlightPatchCountByProject;
  const openIds = options?.openProjectIds || [];
  const reqSeq = options?.requestStartMutationSeq ?? 0;
  const addedSeqMap = options?.locallyAddedAtSeqByProject;
  const deletedSeqMap = options?.locallyDeletedAtSeqByProject;
  const isDeletedLocallySinceStart = (id: string): boolean =>
    (deletedSeqMap?.get(id) ?? 0) > reqSeq;
  const isAddedLocallySinceStart = (id: string): boolean =>
    !isDeletedLocallySinceStart(id) && (addedSeqMap?.get(id) ?? 0) > reqSeq;

  const effectiveServerList = deletedSeqMap
    ? serverList.filter((sp) => !isDeletedLocallySinceStart(sp.id))
    : serverList;
  const serverIds = new Set(effectiveServerList.map((p) => p.id));
  const staleOpenIdsSet = new Set<string>();
  const prevById = new Map(prev.map((p) => [p.id, p]));
  const merged: ProjectRecord[] = [];

  // Preserve projects created/duplicated locally after this passive GET started in their prepended
  // front position so an older server snapshot lacking their IDs never wipes or demotes them.
  for (const p of prev) {
    if (!serverIds.has(p.id) && isAddedLocallySinceStart(p.id)) {
      merged.push(p);
    }
  }

  for (let i = 0; i < effectiveServerList.length; i += 1) {
    const sp = effectiveServerList[i];
    const existing = prevById.get(sp.id);
    if (!existing) {
      merged.push(sp);
      continue;
    }
    const inFlight = (inFlightMap?.get(existing.id) || 0) > 0;
    if (inFlight) {
      merged.push(existing);
      continue;
    }
    const serverTs = parseProjectUpdatedAtMs(sp.updatedAt);
    const existingTs = parseProjectUpdatedAtMs(existing.updatedAt);
    if (
      Number.isFinite(existingTs) &&
      (!Number.isFinite(serverTs) || existingTs > serverTs)
    ) {
      merged.push(existing);
      continue;
    }
    const serverIsNewer =
      sp.updatedAt !== existing.updatedAt &&
      Number.isFinite(serverTs) &&
      (!Number.isFinite(existingTs) || serverTs > existingTs);
    const stageMatchesOrPinnedOpen =
      sp.activeStage === existing.activeStage ||
      (!existing.listSummaryOnly && openIds.includes(existing.id));
    const sameTags =
      (sp.tags === undefined && existing.tags === undefined) ||
      (Array.isArray(sp.tags) &&
        Array.isArray(existing.tags) &&
        sp.tags.length === existing.tags.length &&
        sp.tags.every((t, idx) => t === existing.tags![idx]));
    const sameGovernance =
      (sp.lifecycleStatus ?? undefined) === (existing.lifecycleStatus ?? undefined) &&
      (sp.folder ?? undefined) === (existing.folder ?? undefined) &&
      sameTags;
    if (
      !serverIsNewer &&
      sp.name === existing.name &&
      stageMatchesOrPinnedOpen &&
      sp.shareEnabled === existing.shareEnabled &&
      sp.shareSlug === existing.shareSlug &&
      sameGovernance
    ) {
      merged.push(existing);
      continue;
    }
    const syncGovernanceFields = (base: ProjectRecord): ProjectRecord => {
      const next = { ...base };
      if (sp.lifecycleStatus) next.lifecycleStatus = sp.lifecycleStatus;
      else delete next.lifecycleStatus;
      if (sp.folder) next.folder = sp.folder;
      else delete next.folder;
      if (sp.tags && sp.tags.length > 0) next.tags = sp.tags;
      else delete next.tags;
      return next;
    };
    if (!existing.listSummaryOnly) {
      if (openIds.includes(existing.id)) {
        if (serverIsNewer) staleOpenIdsSet.add(existing.id);
        const nextOpenBase: ProjectRecord = {
          ...existing,
          name: sp.name,
          shareEnabled: sp.shareEnabled,
          shareSlug: sp.shareSlug,
          ...(serverIsNewer
            ? (() => {
                const nextGraph: ProductGraph = {
                  ...existing.productGraph,
                  brief: sp.productGraph.brief,
                  designSystemSlug: sp.productGraph.designSystemSlug,
                  screens: sp.productGraph.screens,
                  tweaks: sp.productGraph.tweaks,
                };
                if (sp.productGraph.designSystemLocked !== undefined) {
                  nextGraph.designSystemLocked = sp.productGraph.designSystemLocked;
                } else {
                  delete nextGraph.designSystemLocked;
                }
                if (
                  typeof sp.productGraph.brandKitId === 'string' &&
                  sp.productGraph.brandKitId.trim()
                ) {
                  nextGraph.brandKitId = sp.productGraph.brandKitId.trim();
                } else {
                  delete nextGraph.brandKitId;
                }
                if (
                  Array.isArray(sp.productGraph.boundResourceUris) &&
                  sp.productGraph.boundResourceUris.length > 0
                ) {
                  nextGraph.boundResourceUris = sp.productGraph.boundResourceUris;
                } else {
                  delete nextGraph.boundResourceUris;
                }
                if (sp.productGraph.wireframeConfig !== undefined) {
                  nextGraph.wireframeConfig = sp.productGraph.wireframeConfig;
                } else {
                  delete nextGraph.wireframeConfig;
                }
                if (sp.productGraph.prototypeConfig !== undefined) {
                  nextGraph.prototypeConfig = sp.productGraph.prototypeConfig;
                } else {
                  delete nextGraph.prototypeConfig;
                }
                return {
                  updatedAt: sp.updatedAt,
                  productGraph: nextGraph,
                };
              })()
            : {}),
          screenCount: sp.screenCount ?? Object.keys(existing.files || {}).length,
        };
        if (serverIsNewer) {
          const cleanSpLock = sanitizeResourceLockMap(sp.resourceLock);
          if (cleanSpLock) {
            nextOpenBase.resourceLock = cleanSpLock;
          } else {
            delete nextOpenBase.resourceLock;
          }
        }
        merged.push(syncGovernanceFields(nextOpenBase));
      } else if (!serverIsNewer) {
        merged.push(
          syncGovernanceFields({
            ...existing,
            name: sp.name,
            activeStage: sp.activeStage,
            shareEnabled: sp.shareEnabled,
            shareSlug: sp.shareSlug,
            screenCount: sp.screenCount ?? Object.keys(existing.files || {}).length,
          })
        );
      } else {
        merged.push(sp);
      }
    } else {
      merged.push(sp);
    }
  }

  for (const p of prev) {
    if (
      !serverIds.has(p.id) &&
      !isAddedLocallySinceStart(p.id) &&
      !isDeletedLocallySinceStart(p.id) &&
      (inFlightMap?.get(p.id) || 0) > 0
    ) {
      merged.push(p);
    }
  }

  const isIdentical =
    merged.length === prev.length && merged.every((item, idx) => item === prev[idx]);

  return {
    projects: isIdentical ? prev : merged,
    staleOpenIdsToRefresh: Array.from(staleOpenIdsSet),
  };
}
