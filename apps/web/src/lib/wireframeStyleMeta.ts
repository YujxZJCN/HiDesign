import { isLegacyMobileFlowSlug, translateUiText, type UiLocale } from '@hidesign/shared';
import {
  computeInfoTipPosition,
  type InfoTipLayoutResult,
  type InfoTipRect,
} from './infoTipLayout';

export type WireframeStyleId =
  | 'wireframe-sketch'
  | 'wireframe-greybox'
  | 'wireframe-annotated';

export interface WireframeStyleSpec {
  id: string;
  label: string;
  subtitle: string;
  summary: string;
  highlights: readonly string[];
  bestFor: string;
  isFallback?: boolean;
}

export interface WireframePreviewLayoutInput {
  trigger: InfoTipRect;
  popover: { width: number; height: number };
  viewport: { width: number; height: number };
  maxWidth?: number;
  gap?: number;
  margin?: number;
}

export interface WireframePreviewLayoutResult extends InfoTipLayoutResult {
  /** Tighter vertical spacing when viewport vertical clearance is constrained */
  compact: boolean;
  /** Hides secondary best-for footer on very short viewports so specimen + summary stay above/below trigger */
  hideFooter: boolean;
  /** Capped SVG specimen height (px) on tight viewports; null preserves natural 280:168 aspect ratio */
  specimenMaxHeight: number | null;
  /** Maximum card height (px) that stays cleanly inside the chosen side without covering the trigger */
  maxHeight: number | null;
  /** False only if an extreme micro-viewport forced vertical clamping across the trigger */
  showCaret: boolean;
}

export const WIREFRAME_STYLE_IDS: readonly WireframeStyleId[] = [
  'wireframe-sketch',
  'wireframe-greybox',
  'wireframe-annotated',
];

export const WIREFRAME_STYLE_SPECS: Record<WireframeStyleId, WireframeStyleSpec> = {
  'wireframe-sketch': {
    id: 'wireframe-sketch',
    label: '手绘线框',
    subtitle: '白板草稿',
    summary: '方格纸底纹、手绘粗笔触、斜线填充与便利贴批注；多屏流程自动配手绘编号步骤箭头。',
    highlights: ['手绘粗笔触', '斜线填充', '便利贴批注'],
    bestFor: '早期构思、白板讨论与自由结构探索',
  },
  'wireframe-greybox': {
    id: 'wireframe-greybox',
    label: '灰盒结构',
    subtitle: '理性蓝图',
    summary: '无抖动直线、纯灰阶色块、横条文字占位与交叉图框；多屏流程自动配虚线编号步骤箭头。',
    highlights: ['无手绘笔触', '横条文字占位', '交叉图框'],
    bestFor: '理性布局推演、信息架构与多端页面流程',
  },
  'wireframe-annotated': {
    id: 'wireframe-annotated',
    label: '标注线框',
    subtitle: '图注对照',
    summary: '平整灰盒搭配编号图钉 ①–④ 与规格说明栏；多屏流程同步以红线虚线箭头串联各屏。',
    highlights: ['编号图钉 ①–④', '规格说明栏', '结构与说明对照'],
    bestFor: '产品评审、交互说明与研发规格交接',
  },
};

export const WIREFRAME_STYLE_SPECS_EN: Record<WireframeStyleId, WireframeStyleSpec> = {
  'wireframe-sketch': {
    id: 'wireframe-sketch',
    label: 'Hand-Drawn',
    subtitle: 'Whiteboard Draft',
    summary:
      'Graph-grid canvas, expressive hand-drawn strokes, cross-hatch fills, and sticky callouts; multi-screen flows connect with numbered hand-drawn step arrows.',
    highlights: ['Hand-drawn strokes', 'Cross-hatch fills', 'Sticky callouts'],
    bestFor: 'Early ideation, whiteboard critiques, and open layout exploration',
  },
  'wireframe-greybox': {
    id: 'wireframe-greybox',
    label: 'Greybox',
    subtitle: 'Structural Blueprint',
    summary:
      'Crisp orthogonal lines, neutral greyscale blocks, bar text placeholders, and crossed media frames; multi-screen flows connect with dashed numbered arrows.',
    highlights: ['Crisp straight lines', 'Text bar placeholders', 'Crossed media frames'],
    bestFor: 'Information architecture, layout hierarchy, and multi-screen flows',
  },
  'wireframe-annotated': {
    id: 'wireframe-annotated',
    label: 'Annotated',
    subtitle: 'Spec Callouts',
    summary:
      'Clean greybox frames paired with numbered pins ①–④ and a side specification legend; multi-screen flows link screens with dashed red callout arrows.',
    highlights: ['Numbered pins ①–④', 'Side spec legend', 'Structure-to-spec mapping'],
    bestFor: 'Product reviews, interaction specs, and engineering handoff',
  },
};

export function isKnownWireframeStyleId(slug: string): slug is WireframeStyleId {
  return Object.prototype.hasOwnProperty.call(WIREFRAME_STYLE_SPECS, slug);
}

/**
 * Returns localized display metadata & preview copy for a wireframe template slug.
 * Legacy `wireframe-mobile-flow` compat-maps to `wireframe-greybox`, while any
 * custom or future `wireframe-*` template id falls back cleanly.
 */
export function getWireframeStyleSpec(
  slug: string,
  fallbackName?: string,
  locale: UiLocale = 'zh'
): WireframeStyleSpec {
  const normalized = String(slug || '').trim();
  const lower = normalized.toLowerCase();
  const table = locale === 'en' ? WIREFRAME_STYLE_SPECS_EN : WIREFRAME_STYLE_SPECS;
  if (isLegacyMobileFlowSlug(normalized)) {
    return table['wireframe-greybox'];
  }
  if (isKnownWireframeStyleId(lower)) {
    return table[lower];
  }
  const cleanFallback =
    (fallbackName && fallbackName.trim()) ||
    normalized.replace(/^wireframe-/i, '').trim() ||
    (locale === 'en' ? 'Custom Wireframe' : '自定义线框');
  if (locale === 'en') {
    return {
      id: normalized || 'wireframe-custom',
      label: translateUiText(cleanFallback, 'en'),
      subtitle: 'Wireframe Template',
      summary: 'Generates low-fidelity canvas wireframes following the selected structural template.',
      highlights: ['Low-fi structure', 'Editable canvas'],
      bestFor: 'General screen wireframe layout',
      isFallback: true,
    };
  }
  return {
    id: normalized || 'wireframe-custom',
    label: cleanFallback,
    subtitle: '线框模板',
    summary: '按所选模板的低保真线框结构生成草图画布布局。',
    highlights: ['低保真结构', '可继续编辑'],
    bestFor: '常规页面草图排布',
    isFallback: true,
  };
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

const FULL_HEIGHT_THRESHOLD = 312;
const HIDE_FOOTER_THRESHOLD = 228;
const MIN_SIDE_FIT_SPACE = 152;

/**
 * Viewport-safe placement for the wireframe specimen preview card.
 * Automatically adapts specimen height & vertical rhythm on short viewports
 * (e.g. docked DevTools or mobile landscape) so the card never covers the hovered
 * style pill bar, and hides the caret if an extreme micro-viewport forces overlap.
 */
export function computeWireframePreviewLayout(
  input: WireframePreviewLayoutInput
): WireframePreviewLayoutResult {
  const vw = Math.max(200, finiteOr(input.viewport.width, 375));
  const vh = Math.max(160, finiteOr(input.viewport.height, 667));
  const margin = Math.max(4, Math.min(32, finiteOr(input.margin, 12)));
  const gap = Math.max(2, Math.min(20, finiteOr(input.gap, 8)));
  const maxWidth = Math.max(140, finiteOr(input.maxWidth, 308));

  const tTop = finiteOr(input.trigger.top, margin);
  const tH = Math.max(0, finiteOr(input.trigger.height, 22));
  const measuredHeight = Math.max(0, finiteOr(input.popover.height, 296));

  const spaceAbove = tTop - margin - gap;
  const spaceBelow = vh - (tTop + tH) - margin - gap;

  let chosenSide: 'top' | 'bottom';
  if (spaceBelow >= FULL_HEIGHT_THRESHOLD) {
    chosenSide = 'bottom';
  } else if (spaceAbove >= FULL_HEIGHT_THRESHOLD) {
    chosenSide = 'top';
  } else {
    chosenSide = spaceBelow >= spaceAbove ? 'bottom' : 'top';
  }

  const availableSideSpace = chosenSide === 'bottom' ? spaceBelow : spaceAbove;
  const compact = availableSideSpace < FULL_HEIGHT_THRESHOLD;
  const hideFooter = availableSideSpace < HIDE_FOOTER_THRESHOLD;

  let specimenMaxHeight: number | null = null;
  let maxHeight: number | null = null;
  if (compact) {
    if (availableSideSpace >= MIN_SIDE_FIT_SPACE) {
      maxHeight = Math.floor(availableSideSpace);
      const chromeReserve = hideFooter ? 104 : 136;
      specimenMaxHeight = Math.max(76, Math.min(156, Math.floor(availableSideSpace - chromeReserve)));
    } else {
      maxHeight = Math.max(100, Math.floor(vh - margin * 2));
      specimenMaxHeight = 76;
    }
  }

  const effectiveHeight =
    maxHeight !== null ? Math.min(measuredHeight || maxHeight, maxHeight) : measuredHeight;

  const base = computeInfoTipPosition({
    trigger: input.trigger,
    popover: {
      width: input.popover.width,
      height: effectiveHeight,
    },
    viewport: { width: vw, height: vh },
    preferredSide: chosenSide,
    preferredAlign: 'start',
    gap,
    margin,
    maxWidth,
  });

  const cardTop = base.top;
  const cardBottom = base.top + effectiveHeight;
  const overlapsTriggerVertically = cardTop < tTop + tH && cardBottom > tTop;

  return {
    ...base,
    compact,
    hideFooter,
    specimenMaxHeight,
    maxHeight,
    showCaret: !overlapsTriggerVertically,
  };
}
