import type { UiLocale } from './i18n';

export type CanonicalWireframeStyleSlug =
  | 'wireframe-sketch'
  | 'wireframe-greybox'
  | 'wireframe-annotated';

/** Retired legacy wireframe style slug automatically mapped to greybox + mobile + multi-flow */
export const LEGACY_WIREFRAME_MOBILE_FLOW_SLUG = 'wireframe-mobile-flow' as const;

export type WireframeDeviceTarget = 'auto' | 'desktop' | 'mobile';
export type WireframeLayoutScope = 'auto' | 'single' | 'multi-flow';

export interface WireframeLayoutConfig {
  device?: WireframeDeviceTarget;
  layout?: WireframeLayoutScope;
}

export interface NormalizedWireframeLayoutConfig {
  device: WireframeDeviceTarget;
  layout: WireframeLayoutScope;
}

export interface MigratedWireframeSelection {
  styleSlug: string;
  config: NormalizedWireframeLayoutConfig;
  migratedFromLegacyMobileFlow: boolean;
}

export interface ResolvedWireframeConfig {
  styleSlug: string;
  /** User-selected setting (may be 'auto'; legacy mobile-flow resolves to mobile + multi-flow) */
  requestedDevice: WireframeDeviceTarget;
  requestedLayout: WireframeLayoutScope;
  /** Effective target after applying legacy migration defaults for 'auto' */
  effectiveDevice: WireframeDeviceTarget;
  effectiveLayout: WireframeLayoutScope;
}

export type SketchStrokeStyle = 'solid' | 'dashed' | 'dotted';
export type SketchFillStyle = 'solid' | 'hachure' | 'cross-hatch' | 'zigzag';
export type SketchTextAlign = 'left' | 'center' | 'right';
export type SketchVerticalAlign = 'top' | 'middle' | 'bottom';
export type SketchFontFamilyPreset = 'hand' | 'sans' | 'mono';
export type SketchArrowhead = 'arrow' | 'bar' | 'dot' | 'triangle' | null;

export interface WireframeCanvasVisualAppState {
  viewBackgroundColor: string;
  gridModeEnabled: boolean;
  gridSize: number;
  gridStep: number;
  currentItemRoughness: 0 | 1 | 2;
  currentItemStrokeWidth: number;
  currentItemFillStyle: SketchFillStyle;
  currentItemFontFamily: 1 | 2 | 3 | 5;
}

export interface WireframeTemplateExcalidrawPreset {
  id: CanonicalWireframeStyleSlug;
  defaultRoughness: 0 | 1 | 2;
  defaultFillStyle: SketchFillStyle;
  /** Applied automatically to shaded non-frame shapes in hand-drawn sketch mode when fillStyle is omitted */
  accentFillStyle: SketchFillStyle;
  defaultStrokeWidth: number;
  defaultStrokeColor: string;
  defaultBackgroundColor: string;
  defaultArrowStrokeColor: string;
  defaultArrowStrokeStyle: SketchStrokeStyle;
  defaultFontFamily: 1 | 2 | 3 | 5;
  canvasAppState: WireframeCanvasVisualAppState;
}

export const WIREFRAME_DEVICE_OPTIONS: readonly {
  id: WireframeDeviceTarget;
  label: string;
  shortLabel: string;
  description: string;
}[] = [
  {
    id: 'auto',
    label: '自动匹配设备',
    shortLabel: '自动',
    description: '按产品简报自动选择桌面端或移动端视口',
  },
  {
    id: 'desktop',
    label: '桌面端',
    shortLabel: '桌面',
    description: '按桌面端网页 / 工作台视口比例绘制线框',
  },
  {
    id: 'mobile',
    label: '移动端',
    shortLabel: '移动',
    description: '按手机竖屏设备框与触控导航比例绘制线框',
  },
];

export const WIREFRAME_LAYOUT_OPTIONS: readonly {
  id: WireframeLayoutScope;
  label: string;
  shortLabel: string;
  description: string;
}[] = [
  {
    id: 'auto',
    label: '自动规划屏数',
    shortLabel: '自动',
    description: '按产品简报与产品功能自动决定单屏聚焦或多屏流程',
  },
  {
    id: 'single',
    label: '单屏聚焦',
    shortLabel: '单屏',
    description: '聚焦 1 个核心主界面深入展开区域层级与组件细节',
  },
  {
    id: 'multi-flow',
    label: '多屏流程',
    shortLabel: '多屏流程',
    description: '横排 2–4 个核心界面，并按当前画风用编号步骤箭头串联操作路径',
  },
];

const SKETCH_PRESET: WireframeTemplateExcalidrawPreset = {
  id: 'wireframe-sketch',
  defaultRoughness: 1,
  defaultFillStyle: 'solid',
  accentFillStyle: 'hachure',
  defaultStrokeWidth: 2,
  defaultStrokeColor: '#2b2620',
  defaultBackgroundColor: '#ffffff',
  defaultArrowStrokeColor: '#574f44',
  defaultArrowStrokeStyle: 'solid',
  defaultFontFamily: 5,
  canvasAppState: {
    viewBackgroundColor: '#fbf6ec',
    gridModeEnabled: true,
    gridSize: 24,
    gridStep: 5,
    currentItemRoughness: 1,
    currentItemStrokeWidth: 2,
    currentItemFillStyle: 'hachure',
    currentItemFontFamily: 5,
  },
};

const GREYBOX_PRESET: WireframeTemplateExcalidrawPreset = {
  id: 'wireframe-greybox',
  defaultRoughness: 0,
  defaultFillStyle: 'solid',
  accentFillStyle: 'solid',
  defaultStrokeWidth: 1,
  defaultStrokeColor: '#1c1b1a',
  defaultBackgroundColor: '#ffffff',
  defaultArrowStrokeColor: '#52525b',
  defaultArrowStrokeStyle: 'dashed',
  defaultFontFamily: 2,
  canvasAppState: {
    viewBackgroundColor: '#f5f5f7',
    gridModeEnabled: false,
    gridSize: 20,
    gridStep: 5,
    currentItemRoughness: 0,
    currentItemStrokeWidth: 1,
    currentItemFillStyle: 'solid',
    currentItemFontFamily: 2,
  },
};

const ANNOTATED_PRESET: WireframeTemplateExcalidrawPreset = {
  id: 'wireframe-annotated',
  defaultRoughness: 0,
  defaultFillStyle: 'solid',
  accentFillStyle: 'solid',
  defaultStrokeWidth: 1,
  defaultStrokeColor: '#1c1b1a',
  defaultBackgroundColor: '#ffffff',
  defaultArrowStrokeColor: '#d8482b',
  defaultArrowStrokeStyle: 'dashed',
  defaultFontFamily: 2,
  canvasAppState: {
    viewBackgroundColor: '#f6f6f7',
    gridModeEnabled: false,
    gridSize: 20,
    gridStep: 5,
    currentItemRoughness: 0,
    currentItemStrokeWidth: 1,
    currentItemFillStyle: 'solid',
    currentItemFontFamily: 2,
  },
};

export function isLegacyMobileFlowSlug(slug?: string | null): boolean {
  return String(slug || '').trim().toLowerCase() === LEGACY_WIREFRAME_MOBILE_FLOW_SLUG;
}

export function normalizeWireframeDevice(raw: unknown): WireframeDeviceTarget {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'desktop' || val === 'web' || val === 'pc') return 'desktop';
  if (val === 'mobile' || val === 'phone' || val === 'app') return 'mobile';
  return 'auto';
}

export function normalizeWireframeLayout(raw: unknown): WireframeLayoutScope {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'single' || val === 'single-screen' || val === 'page') return 'single';
  if (val === 'multi-flow' || val === 'multi' || val === 'flow' || val === 'multi-screen') {
    return 'multi-flow';
  }
  return 'auto';
}

export function normalizeWireframeLayoutConfig(
  config?: WireframeLayoutConfig | null
): NormalizedWireframeLayoutConfig {
  return {
    device: normalizeWireframeDevice(config?.device),
    layout: normalizeWireframeLayout(config?.layout),
  };
}

const CANONICAL_WIREFRAME_STYLE_SET = new Set<string>([
  'wireframe-sketch',
  'wireframe-greybox',
  'wireframe-annotated',
]);

/**
 * Seamlessly migrates the retired legacy `wireframe-mobile-flow` style slug into the pure visual
 * style `wireframe-greybox` paired with `mobile` + `multi-flow` for any dimension left on `auto`/unset
 * (while preserving explicit user overrides such as `desktop` or `single`), and canonicalizes
 * padded/mixed-case built-in style slugs.
 */
export function migrateLegacyWireframeSelection(
  templateSlug?: string | null,
  config?: WireframeLayoutConfig | null
): MigratedWireframeSelection {
  const rawSlug = String(templateSlug || '').trim();
  const lowerSlug = rawSlug.toLowerCase();
  const normalized = normalizeWireframeLayoutConfig(config);

  if (isLegacyMobileFlowSlug(rawSlug)) {
    return {
      styleSlug: 'wireframe-greybox',
      config: {
        device: normalized.device !== 'auto' ? normalized.device : 'mobile',
        layout: normalized.layout !== 'auto' ? normalized.layout : 'multi-flow',
      },
      migratedFromLegacyMobileFlow: true,
    };
  }

  const canonicalSlug = !rawSlug
    ? 'wireframe-sketch'
    : CANONICAL_WIREFRAME_STYLE_SET.has(lowerSlug)
      ? lowerSlug
      : rawSlug;

  return {
    styleSlug: canonicalSlug,
    config: normalized,
    migratedFromLegacyMobileFlow: false,
  };
}

/**
 * Backward-compat normalizer for persisted historical projects that saved
 * `wireframeTemplateSlug === 'wireframe-mobile-flow'`.
 * Maps the wireframe selection to `wireframe-greybox` + `mobile` + `multi-flow` (preserving
 * explicit non-auto overrides) without touching sketch scenes, versions, files, or stageSync.
 * Returns the exact input reference when no migration is needed.
 */
export function normalizeProjectWireframeCompat<
  T extends {
    productGraph?: {
      wireframeTemplateSlug?: string;
      wireframeConfig?: WireframeLayoutConfig;
    };
  },
>(project: T): T {
  const pg = project?.productGraph;
  if (!pg) {
    return project;
  }
  if (isLegacyMobileFlowSlug(pg.wireframeTemplateSlug)) {
    const migrated = migrateLegacyWireframeSelection(pg.wireframeTemplateSlug, pg.wireframeConfig);
    return {
      ...project,
      productGraph: {
        ...pg,
        wireframeTemplateSlug: migrated.styleSlug,
        wireframeConfig: migrated.config,
      },
    };
  }
  const rawSlug = typeof pg.wireframeTemplateSlug === 'string' ? pg.wireframeTemplateSlug : '';
  const lowerTrimmed = rawSlug.trim().toLowerCase();
  if (rawSlug && CANONICAL_WIREFRAME_STYLE_SET.has(lowerTrimmed) && rawSlug !== lowerTrimmed) {
    return {
      ...project,
      productGraph: {
        ...pg,
        wireframeTemplateSlug: lowerTrimmed,
      },
    };
  }
  return project;
}

/**
 * Resolves the effective orthogonal wireframe configuration by combining the visual style slug
 * (`wireframeTemplateSlug`) with explicit device (`auto | desktop | mobile`) and layout
 * (`auto | single | multi-flow`) choices.
 *
 * Legacy `wireframe-mobile-flow` automatically maps to `wireframe-greybox` + `mobile` + `multi-flow`
 * for any dimension left on `auto`, while preserving explicit overrides (e.g. desktop or single).
 */
export function resolveWireframeConfig(
  templateSlug: string,
  config?: WireframeLayoutConfig | null
): ResolvedWireframeConfig {
  const migrated = migrateLegacyWireframeSelection(templateSlug, config);
  return {
    styleSlug: migrated.styleSlug,
    requestedDevice: migrated.config.device,
    requestedLayout: migrated.config.layout,
    effectiveDevice: migrated.config.device,
    effectiveLayout: migrated.config.layout,
  };
}

/**
 * Returns the native Excalidraw styling & canvas preset for a wireframe template slug.
 * Only hand-drawn sketch styles default to `roughness = 1`; crisp structural styles
 * (`greybox`, `annotated`, and legacy `mobile-flow` mapped to `greybox`) default to `roughness = 0`.
 */
export function getWireframeTemplatePreset(templateSlug?: string | null): WireframeTemplateExcalidrawPreset {
  const slug = String(templateSlug || '').trim().toLowerCase();
  if (!slug || slug === 'wireframe-sketch') return SKETCH_PRESET;
  if (slug === 'wireframe-greybox' || slug === LEGACY_WIREFRAME_MOBILE_FLOW_SLUG) {
    return GREYBOX_PRESET;
  }
  if (slug === 'wireframe-annotated') return ANNOTATED_PRESET;

  if (slug.includes('sketch') || slug.includes('hand')) return SKETCH_PRESET;
  if (slug.includes('annotat') || slug.includes('redline') || slug.includes('spec')) {
    return ANNOTATED_PRESET;
  }
  return GREYBOX_PRESET;
}

const KNOWN_WIREFRAME_SHAPE_STROKES = new Set([
  '#2b2620',
  '#1c1b1a',
  '#1e1e1e',
  '#181715',
  '#141413',
]);
const KNOWN_WIREFRAME_ARROW_STROKES = new Set(['#574f44', '#52525b', '#d8482b', '#737373']);
const WIREFRAME_CALLOUT_STICKY_FILLS = new Set([
  '#fff19a',
  '#ffd9d2',
  '#fef08a',
  '#fde68a',
  '#fff3bf',
  '#ffec99',
]);

function parseSketchColorRgb(raw: string): [number, number, number] | null {
  const s = raw.trim().toLowerCase();
  const hex6 = s.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/);
  if (hex6) {
    return [parseInt(hex6[1], 16), parseInt(hex6[2], 16), parseInt(hex6[3], 16)];
  }
  const hex3 = s.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])(?:[0-9a-f])?$/);
  if (hex3) {
    return [
      parseInt(hex3[1] + hex3[1], 16),
      parseInt(hex3[2] + hex3[2], 16),
      parseInt(hex3[3] + hex3[3], 16),
    ];
  }
  const rgbMatch = s.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/);
  if (rgbMatch) {
    return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
  }
  return null;
}

/**
 * Returns true when a stroke or fill color has distinct chromatic saturation (e.g. semantic
 * green/red/amber/blue/pink status boxes or yellow/coral sticky callouts) as opposed to neutral
 * grayscale or warm-paper wireframe greys (`#e5e0d8`, `#ece4d4`, `#e3e3e6`, `#dee2e6`, `#2b2620`).
 */
function isCustomChromaticSketchColor(raw: string): boolean {
  if (!raw || raw === 'transparent' || raw === 'none') return false;
  const rgb = parseSketchColorRgb(raw);
  if (!rgb) return false;
  const maxC = Math.max(rgb[0], rgb[1], rgb[2]);
  const minC = Math.min(rgb[0], rgb[1], rgb[2]);
  return maxC - minC > 26;
}

/**
 * Restyles an existing Excalidraw scene JSON in 0ms to match the selected `wireframeTemplateSlug`
 * visual preset (`wireframe-sketch` hand-drawn vs `wireframe-greybox` crisp structural vs
 * `wireframe-annotated` redline specification) WITHOUT altering any geometry, coordinates, arrows,
 * or text labels — preserving 100% `computeSketchContentRev` parity so Stage 3 never gets false drift.
 */
export function applyWireframePresetToSketchSceneJson(
  sketchSceneJson: string | null | undefined,
  targetTemplateSlug: string,
  prevTemplateSlug?: string | null
): string {
  if (!sketchSceneJson || !sketchSceneJson.trim()) return sketchSceneJson || '';
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(sketchSceneJson);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return sketchSceneJson;
    parsed = raw as Record<string, unknown>;
  } catch {
    return sketchSceneJson;
  }

  const targetPreset = getWireframeTemplatePreset(targetTemplateSlug);
  const prevPreset = prevTemplateSlug ? getWireframeTemplatePreset(prevTemplateSlug) : undefined;
  const rawAppState =
    parsed.appState && typeof parsed.appState === 'object' && !Array.isArray(parsed.appState)
      ? (parsed.appState as Record<string, unknown>)
      : {};
  const nextAppState: Record<string, unknown> = {
    ...rawAppState,
    ...targetPreset.canvasAppState,
  };

  if (!Array.isArray(parsed.elements) || parsed.elements.length === 0) {
    return JSON.stringify({
      ...parsed,
      appState: nextAppState,
    });
  }

  const arrowIds = new Set<string>();
  for (const item of parsed.elements) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.isDeleted === true) continue;
    if (String(rec.type || '').toLowerCase() === 'arrow' && typeof rec.id === 'string' && rec.id) {
      arrowIds.add(rec.id);
    }
  }

  let nonceSeed = (Date.now() % 1_000_000_000) + 17;
  const nextNonce = () => {
    nonceSeed = (nonceSeed * 1664525 + 1013904223) >>> 0;
    return (nonceSeed % 2_000_000_000) + 1;
  };

  const nextElements = parsed.elements.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const el = { ...(item as Record<string, unknown>) };
    if (el.isDeleted === true) return el;
    const type = String(el.type || '').toLowerCase();
    if (type === 'freedraw' || type === 'image') return el;

    let mutated = false;
    const strokeLower =
      typeof el.strokeColor === 'string' ? el.strokeColor.trim().toLowerCase() : '';
    const bgLower =
      typeof el.backgroundColor === 'string' ? el.backgroundColor.trim().toLowerCase() : '';
    const curStrokeWidth = typeof el.strokeWidth === 'number' ? el.strokeWidth : undefined;

    if (type === 'text') {
      const curFont = typeof el.fontFamily === 'number' ? el.fontFamily : undefined;
      if (curFont !== 3 && curFont !== targetPreset.defaultFontFamily) {
        el.fontFamily = targetPreset.defaultFontFamily;
        mutated = true;
      }
      const isArrowBoundText =
        typeof el.containerId === 'string' && el.containerId.length > 0 && arrowIds.has(el.containerId);
      if (isArrowBoundText) {
        if (
          (!strokeLower ||
            KNOWN_WIREFRAME_ARROW_STROKES.has(strokeLower) ||
            KNOWN_WIREFRAME_SHAPE_STROKES.has(strokeLower)) &&
          strokeLower !== targetPreset.defaultArrowStrokeColor.toLowerCase()
        ) {
          el.strokeColor = targetPreset.defaultArrowStrokeColor;
          mutated = true;
        }
      } else if (
        (!strokeLower || KNOWN_WIREFRAME_SHAPE_STROKES.has(strokeLower)) &&
        strokeLower !== targetPreset.defaultStrokeColor.toLowerCase()
      ) {
        el.strokeColor = targetPreset.defaultStrokeColor;
        mutated = true;
      }
    } else if (type === 'arrow' || type === 'line') {
      if (el.roughness !== targetPreset.defaultRoughness) {
        el.roughness = targetPreset.defaultRoughness;
        mutated = true;
      }
      if (
        (curStrokeWidth === undefined ||
          curStrokeWidth === prevPreset?.defaultStrokeWidth ||
          curStrokeWidth === 1 ||
          curStrokeWidth === 2) &&
        curStrokeWidth !== targetPreset.defaultStrokeWidth
      ) {
        el.strokeWidth = targetPreset.defaultStrokeWidth;
        mutated = true;
      }
      if (type === 'arrow') {
        if (
          (!strokeLower ||
            KNOWN_WIREFRAME_ARROW_STROKES.has(strokeLower) ||
            KNOWN_WIREFRAME_SHAPE_STROKES.has(strokeLower)) &&
          strokeLower !== targetPreset.defaultArrowStrokeColor.toLowerCase()
        ) {
          el.strokeColor = targetPreset.defaultArrowStrokeColor;
          mutated = true;
        }
        const curStyle = typeof el.strokeStyle === 'string' ? el.strokeStyle.toLowerCase() : '';
        if (
          curStyle !== 'dotted' &&
          curStyle !== targetPreset.defaultArrowStrokeStyle
        ) {
          el.strokeStyle = targetPreset.defaultArrowStrokeStyle;
          mutated = true;
        }
      }
    } else {
      // Shapes: rectangle, ellipse, diamond, frame
      if (el.roughness !== targetPreset.defaultRoughness) {
        el.roughness = targetPreset.defaultRoughness;
        mutated = true;
      }
      if (
        (curStrokeWidth === undefined ||
          curStrokeWidth === prevPreset?.defaultStrokeWidth ||
          curStrokeWidth === 1 ||
          curStrokeWidth === 2) &&
        curStrokeWidth !== targetPreset.defaultStrokeWidth
      ) {
        el.strokeWidth = targetPreset.defaultStrokeWidth;
        mutated = true;
      }
      if (
        (!strokeLower || KNOWN_WIREFRAME_SHAPE_STROKES.has(strokeLower)) &&
        strokeLower !== targetPreset.defaultStrokeColor.toLowerCase()
      ) {
        el.strokeColor = targetPreset.defaultStrokeColor;
        mutated = true;
      }
      const isPlainBg =
        !bgLower ||
        bgLower === 'transparent' ||
        bgLower === 'none' ||
        bgLower === '#fff' ||
        bgLower === '#ffffff';
      const hasCustomSemanticFillOrStroke =
        WIREFRAME_CALLOUT_STICKY_FILLS.has(bgLower) ||
        isCustomChromaticSketchColor(bgLower) ||
        Boolean(
          strokeLower &&
            !KNOWN_WIREFRAME_SHAPE_STROKES.has(strokeLower) &&
            isCustomChromaticSketchColor(strokeLower)
        );
      if (!hasCustomSemanticFillOrStroke) {
        const desiredFill = !isPlainBg ? targetPreset.accentFillStyle : targetPreset.defaultFillStyle;
        if (el.fillStyle !== desiredFill) {
          el.fillStyle = desiredFill;
          mutated = true;
        }
      }
    }

    // Raw skeleton nested label support (prior to Excalidraw hydration)
    if (el.label && typeof el.label === 'object' && !Array.isArray(el.label)) {
      const labelObj = { ...(el.label as Record<string, unknown>) };
      const lblFont = typeof labelObj.fontFamily === 'number' ? labelObj.fontFamily : undefined;
      if (lblFont !== 3 && lblFont !== targetPreset.defaultFontFamily) {
        labelObj.fontFamily = targetPreset.defaultFontFamily;
        el.label = labelObj;
        mutated = true;
      }
    }

    if (mutated) {
      el.version = (typeof el.version === 'number' && Number.isFinite(el.version) ? el.version : 1) + 1;
      el.versionNonce = nextNonce();
      el.updated = Date.now();
    }
    return el;
  });

  return JSON.stringify({
    ...parsed,
    elements: nextElements,
    appState: nextAppState,
  });
}

export function formatWireframeDeviceLabel(device: WireframeDeviceTarget): string {
  if (device === 'desktop') return '桌面端';
  if (device === 'mobile') return '移动端';
  return '自动匹配设备';
}

export function formatWireframeLayoutLabel(layout: WireframeLayoutScope): string {
  if (layout === 'single') return '单屏聚焦';
  if (layout === 'multi-flow') return '多屏流程';
  return '自动规划屏数';
}

/**
 * Maps a project's resolved wireframe target device to the initial Stage 3 (Prototype)
 * preview viewport preset so mobile-targeted projects open directly in the 390px mobile frame.
 */
export function resolveInitialPrototypeViewport(
  templateSlug?: string | null,
  config?: WireframeLayoutConfig | null
): 'desktop' | 'mobile' {
  const resolved = resolveWireframeConfig(templateSlug || 'wireframe-sketch', config);
  return resolved.effectiveDevice === 'mobile' ? 'mobile' : 'desktop';
}

/**
 * Compact badge text describing non-auto orthogonal settings (e.g. "桌面端 · 多屏流程").
 */
export function formatWireframeConfigLabel(
  templateSlug: string,
  config?: WireframeLayoutConfig | null
): string {
  const resolved = resolveWireframeConfig(templateSlug, config);
  const parts: string[] = [];
  if (resolved.requestedDevice !== 'auto') {
    parts.push(formatWireframeDeviceLabel(resolved.requestedDevice));
  }
  if (resolved.requestedLayout !== 'auto') {
    parts.push(formatWireframeLayoutLabel(resolved.requestedLayout));
  }
  return parts.join(' · ');
}

/**
 * Builds a concise Chinese directive summarizing the active orthogonal wireframe settings
 * for button-triggered prompts and chat display.
 */
export function buildWireframePromptDirective(
  templateSlug: string,
  config?: WireframeLayoutConfig | null,
  locale: UiLocale = 'zh'
): string {
  const resolved = resolveWireframeConfig(templateSlug, config);
  if (locale === 'en') {
    const deviceTextEn =
      resolved.effectiveDevice === 'desktop'
        ? 'Target device: Desktop viewport'
        : resolved.effectiveDevice === 'mobile'
          ? 'Target device: Mobile portrait'
          : 'Target device: Auto-match Desktop or Mobile from brief';
    const layoutTextEn =
      resolved.effectiveLayout === 'single'
        ? 'Flow scope: Single focused screen'
        : resolved.effectiveLayout === 'multi-flow'
          ? 'Flow scope: Multi-screen flow (2–4 horizontal screens connected via numbered step arrows)'
          : 'Flow scope: Auto-select single screen or 2–4 screen flow based on brief & features';
    return `Style: ${resolved.styleSlug} | ${deviceTextEn} | ${layoutTextEn}`;
  }
  const deviceText =
    resolved.effectiveDevice === 'desktop'
      ? '目标设备：桌面端视口'
      : resolved.effectiveDevice === 'mobile'
        ? '目标设备：移动端手机竖屏'
        : '目标设备：按产品简报自动匹配桌面端或移动端';
  const layoutText =
    resolved.effectiveLayout === 'single'
      ? '页面组织：单屏聚焦（深入展开 1 个核心界面）'
      : resolved.effectiveLayout === 'multi-flow'
        ? '页面组织：多屏流程（横排 2–4 个核心界面，按当前画风用编号步骤箭头串联跳转路径）'
        : '页面组织：按产品简报与产品功能自动决定单屏聚焦或 2–4 屏流程（多屏时按当前画风用编号步骤箭头串联）';

  return `视觉样式：${resolved.styleSlug}｜${deviceText}｜${layoutText}`;
}
