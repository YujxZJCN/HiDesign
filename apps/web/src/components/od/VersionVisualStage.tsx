'use client';

import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  Check,
  Copy,
  Eye,
  GripVertical,
  Layers,
  Link2,
  Minus,
  Moon,
  MoveRight,
  Plus,
  SlidersHorizontal,
  Sun,
} from 'lucide-react';
import {
  analyzePrototypeDiff,
  analyzeSketchDiff,
  arePrototypeStaticVisualsEquivalent,
  buildExplicitTweaksCss,
  buildExplicitTweaksVars,
  computeInlineTokenDiff,
  computeLineDiff,
  detectHtmlDeclarativeViewStates,
  formatSketchDiffReadablePair,
  getSketchItemCenter,
  getTweaksThemePolarity,
  normalizePrototypeViewState,
  resolveEffectiveThemePolarity,
  SKETCH_KIND_LABELS,
  sortSketchItemsLabeledFirst,
  wrapSketchLabelLines,
  type DesignTweaks,
  type DiffHunk,
  type DiffLine,
  type InlineDiffSegment,
  type NormalizedSketchItem,
  type PrototypeViewState,
  type ThemePolarity,
} from '@hidesign/shared';
import {
  buildVersionPreviewSrcDoc,
  computeScaledViewportMetrics,
  normalizeWheelDelta,
} from '../../lib/versionPreviewDoc';
import { isDarkHtmlSrcDoc } from '../../lib/thumbnailScale';
import {
  computeSketchLabelSurfaceLuminance,
  guardSketchLabelColorContrast,
  parseSketchColorLuminance,
} from '../../lib/sketchSvgColor';
import { InfoTip } from './InfoTip';
import { StudioSelect } from './StudioSelect';
import { copyTextToClipboard } from '../../lib/clipboard';
import { RawText, useI18n } from '../../lib/i18n';

export type VersionStageViewMode =
  | 'split'
  | 'slider'
  | 'overlay'
  | 'preview'
  | 'summary'
  | 'code';

export type VersionViewportPreset = 'desktop' | 'tablet' | 'mobile';

export interface VersionCompareSideOption {
  id: string;
  label: string;
}

const InlineCompareSideSelect: React.FC<{
  side: 'A' | 'B';
  fallbackLabel: string;
  selectedId?: string;
  options?: VersionCompareSideOption[];
  onSelectId?: (id: string) => void;
}> = ({ side, fallbackLabel, selectedId, options, onSelectId }) => {
  const { isEn } = useI18n();
  if (!options || options.length === 0 || !onSelectId || !selectedId) {
    return (
      <span className="truncate font-medium text-[#181715]">
        <RawText>{fallbackLabel}</RawText>
      </span>
    );
  }
  return (
    <StudioSelect
      size="bare"
      wrapperClassName="min-w-0 max-w-[260px] flex-1"
      aria-label={
        isEn
          ? side === 'A'
            ? 'Select Base Version A'
            : 'Select Compare Version B'
          : side === 'A'
            ? '选择基准版本 A'
            : '选择对比版本 B'
      }
      value={selectedId}
      onChange={(e) => onSelectId(e.target.value)}
      data-i18n-raw="true"
      title={isEn ? `${side === 'A' ? 'Base A' : 'Compare B'}: ${fallbackLabel}` : `${side === 'A' ? '基准 A' : '对比 B'}：${fallbackLabel}`}
      className="rounded-[5px] border border-black/[0.08] bg-white px-2 py-0.5 text-[11px] font-medium text-[#181715] transition hover:border-black/[0.22]"
    >
      {options.map((opt) => (
        <option key={opt.id} value={opt.id}>
          <RawText>{opt.label}</RawText>
        </option>
      ))}
    </StudioSelect>
  );
};

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/* ----------------------------------------------------------------------------
   Scaled Prototype Iframe Box (fills pane cleanly at exact virtual aspect)
   ---------------------------------------------------------------------------- */

interface ScaledIframeFrameProps {
  srcDoc: string;
  title: string;
  viewport: VersionViewportPreset;
  iframeRef?: React.MutableRefObject<HTMLIFrameElement | null>;
  interactive?: boolean;
  emptyLabel?: string;
}

const ScaledIframeFrame: React.FC<ScaledIframeFrameProps> = React.memo(({
  srcDoc,
  title,
  viewport,
  iframeRef,
  interactive = true,
  emptyLabel = '当前版本暂无可渲染页面内容',
}) => {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);

  useIsomorphicLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const r = el.getBoundingClientRect();
      if (r.width > 16 && r.height > 16) {
        setBox((prev) =>
          prev && Math.abs(prev.width - r.width) < 1 && Math.abs(prev.height - r.height) < 1
            ? prev
            : { width: r.width, height: r.height }
        );
      }
    };
    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(measure);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(el);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  if (!srcDoc) {
    return (
      <div className="grid h-full w-full place-items-center bg-[#faf9f6] p-6 text-center text-[12px] text-[#8a8880]">
        {t(emptyLabel)}
      </div>
    );
  }

  const availW = box?.width ?? 640;
  const availH = box?.height ?? 520;
  const { virtualW, virtualH, scale, renderedW, renderedH } = computeScaledViewportMetrics(
    viewport,
    availW,
    availH,
    { devicePad: 24 }
  );

  const surfaceBgClass = isDarkHtmlSrcDoc(srcDoc)
    ? 'od-proto-surface-dark'
    : 'od-proto-surface-light';

  return (
    <div
      ref={containerRef}
      className="relative flex h-full w-full items-center justify-center overflow-hidden bg-[#f4f3ef]"
    >
      <div
        className={`relative overflow-hidden ${surfaceBgClass} ${
          viewport === 'desktop'
            ? 'shadow-[0_1px_4px_rgba(24,23,21,0.08)]'
            : 'rounded-[14px] border border-black/[0.14] shadow-[0_10px_28px_rgba(24,23,21,0.12)]'
        }`}
        style={{
          width: renderedW,
          height: renderedH,
          opacity: box ? 1 : 0,
        }}
      >
        <div
          className="origin-top-left"
          style={{
            width: virtualW,
            height: virtualH,
            transform: `scale(${scale})`,
            pointerEvents: interactive ? 'auto' : 'none',
          }}
        >
          <iframe
            ref={iframeRef}
            title={title}
            srcDoc={srcDoc}
            sandbox="allow-scripts allow-forms allow-pointer-lock"
            allow="fullscreen"
            className={`block h-full w-full border-0 ${surfaceBgClass}`}
          />
        </div>
      </div>
    </div>
  );
});
ScaledIframeFrame.displayName = 'ScaledIframeFrame';

/* ----------------------------------------------------------------------------
   Shared Non-Occluding Curtain Chrome (Header Strip + Footer Pill + Keyboard)
   ---------------------------------------------------------------------------- */

type CurtainSubMode = 'curtain' | 'onion' | 'flash';

function shouldIgnoreFlashSpaceKey(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.isContentEditable
  ) {
    return true;
  }
  // Never hijack Space from tree node items (`role="button"`) or modal header/action buttons outside the curtain chrome
  if (el.closest('[role="button"]')) return true;
  const btnOrLink = el.closest('button, a');
  if (
    btnOrLink &&
    !btnOrLink.closest('[data-curtain-header-strip], [data-curtain-control-footer]')
  ) {
    return true;
  }
  return false;
}

function handleCurtainSliderKeyDown(
  e: React.KeyboardEvent<HTMLDivElement>,
  subMode: CurtainSubMode,
  setSplitPct: React.Dispatch<React.SetStateAction<number>>,
  setFlashShowing: React.Dispatch<React.SetStateAction<'before' | 'after'>>,
  onPageScroll?: (direction: 1 | -1) => void
) {
  if (onPageScroll && (e.key === 'PageDown' || e.key === 'PageUp')) {
    e.preventDefault();
    onPageScroll(e.key === 'PageDown' ? 1 : -1);
    return;
  }
  if (subMode === 'flash') {
    // Spacebar is handled globally by the window listener in flash mode to prevent double-toggling
    if (e.key === 'Enter' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      setFlashShowing((prev) => (prev === 'before' ? 'after' : 'before'));
    }
    return;
  }
  if (subMode !== 'curtain') return;
  const step = e.shiftKey ? 10 : 2;
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    setSplitPct((prev) => Math.max(2, Math.min(98, prev - step)));
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    setSplitPct((prev) => Math.max(2, Math.min(98, prev + step)));
  } else if (e.key === 'Home') {
    e.preventDefault();
    setSplitPct(2);
  } else if (e.key === 'End') {
    e.preventDefault();
    setSplitPct(98);
  } else if (e.key === '0' || e.key === 'Enter') {
    e.preventDefault();
    setSplitPct(50);
  }
}

const CurtainHeaderStrip: React.FC<{
  subMode: CurtainSubMode;
  beforeLabel: string;
  afterLabel: string;
  splitPct: number;
  splitPctTextRef?: React.RefObject<HTMLSpanElement>;
  opacityPct: number;
  flashShowing: 'before' | 'after';
  onSelectFlashLayer: (layer: 'before' | 'after') => void;
  compareOptions?: VersionCompareSideOption[];
  beforeSelectedId?: string;
  afterSelectedId?: string;
  onSelectBeforeId?: (id: string) => void;
  onSelectAfterId?: (id: string) => void;
  onSwapSides?: () => void;
}> = ({
  subMode,
  beforeLabel,
  afterLabel,
  splitPct,
  splitPctTextRef,
  opacityPct,
  flashShowing,
  onSelectFlashLayer,
  compareOptions,
  beforeSelectedId,
  afterSelectedId,
  onSelectBeforeId,
  onSelectAfterId,
  onSwapSides,
}) => {
  const { isEn, tx, localizeNode } = useI18n();
  const isFlash = subMode === 'flash';
  const beforeActive = !isFlash || flashShowing === 'before';
  const afterActive = !isFlash || flashShowing === 'after';

  return localizeNode(
    <div
      data-curtain-header-strip="true"
      className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3 py-1.5 text-[11px]"
    >
      {isFlash ? (
        <button
          type="button"
          onClick={() => onSelectFlashLayer('before')}
          data-curtain-layer-badge="before"
          data-active={beforeActive ? 'true' : 'false'}
          data-i18n-raw="true"
          className={`flex min-w-0 items-center gap-1.5 rounded-[6px] border px-2 py-0.5 transition ${
            beforeActive
              ? 'border-[#b84a27]/40 bg-white font-medium text-[#181715] shadow-xs'
              : 'border-transparent bg-transparent text-[#8a8880] opacity-45 hover:opacity-80'
          }`}
          title={isEn ? `Show Base A: ${beforeLabel}` : `切换显示基准 A：${beforeLabel}`}
        >
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#b84a27]" />
          <span className="max-w-[200px] truncate">
            {tx('基准 A · ', 'Base A · ')}
            <RawText>{beforeLabel}</RawText>
          </span>
          {beforeActive && (
            <span className="shrink-0 whitespace-nowrap rounded bg-[#b84a27]/12 px-1 py-px text-[9.5px] font-medium text-[#b84a27]">
              {tx('当前', 'Active')}
            </span>
          )}
        </button>
      ) : (
        <div
          data-curtain-layer-badge="before"
          data-active="true"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-[#181715]"
        >
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#b84a27]" />
          <span className="shrink-0 font-mono text-[10px] font-semibold text-[#b84a27]">A</span>
          <InlineCompareSideSelect
            side="A"
            fallbackLabel={beforeLabel}
            selectedId={beforeSelectedId}
            options={compareOptions}
            onSelectId={onSelectBeforeId}
          />
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1.5">
        {onSwapSides && (
          <button
            type="button"
            onClick={onSwapSides}
            data-compare-swap-btn="true"
            className="rounded-[5px] border border-black/[0.09] bg-white p-1 text-[#68665f] transition hover:border-black/[0.25] hover:text-[#181715]"
            title="互换基准 A 与对比 B"
            aria-label="互换基准 A 与对比 B"
          >
            <ArrowLeftRight className="h-3 w-3" />
          </button>
        )}
        {subMode !== 'flash' && (
          <span
            ref={subMode === 'curtain' ? splitPctTextRef : undefined}
            className="hidden shrink-0 whitespace-nowrap font-mono text-[10px] tabular-nums text-[#8a8880] md:inline"
          >
            {subMode === 'curtain'
              ? isEn
                ? `Curtain ${Math.round(splitPct)}%`
                : `卷帘 ${Math.round(splitPct)}%`
              : isEn
                ? `B Overlay ${opacityPct}%`
                : `B 叠层 ${opacityPct}%`}
          </span>
        )}
      </div>

      {isFlash ? (
        <button
          type="button"
          onClick={() => onSelectFlashLayer('after')}
          data-curtain-layer-badge="after"
          data-active={afterActive ? 'true' : 'false'}
          data-i18n-raw="true"
          className={`flex min-w-0 items-center gap-1.5 rounded-[6px] border px-2 py-0.5 transition ${
            afterActive
              ? 'border-[#15803d]/40 bg-white font-medium text-[#181715] shadow-xs'
              : 'border-transparent bg-transparent text-[#8a8880] opacity-45 hover:opacity-80'
          }`}
          title={isEn ? `Show Compare B: ${afterLabel}` : `切换显示对比 B：${afterLabel}`}
        >
          {afterActive && (
            <span className="shrink-0 whitespace-nowrap rounded bg-emerald-100 px-1 py-px text-[9.5px] font-medium text-emerald-800">
              {tx('当前', 'Active')}
            </span>
          )}
          <span className="max-w-[200px] truncate">
            {tx('对比 B · ', 'Compare B · ')}
            <RawText>{afterLabel}</RawText>
          </span>
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#15803d]" />
        </button>
      ) : (
        <div
          data-curtain-layer-badge="after"
          data-active="true"
          className="flex min-w-0 flex-1 items-center justify-end gap-1.5 text-[#181715]"
        >
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#15803d]" />
          <span className="shrink-0 font-mono text-[10px] font-semibold text-[#15803d]">B</span>
          <InlineCompareSideSelect
            side="B"
            fallbackLabel={afterLabel}
            selectedId={afterSelectedId}
            options={compareOptions}
            onSelectId={onSelectAfterId}
          />
        </div>
      )}
    </div>
  );
};

const CurtainControlFooter: React.FC<{
  subMode: CurtainSubMode;
  onChangeSubMode: (mode: CurtainSubMode) => void;
  splitPct: number;
  splitPctTextRef?: React.RefObject<HTMLSpanElement>;
  opacityPct: number;
  onChangeOpacityPct: (val: number) => void;
  flashShowing: 'before' | 'after';
  onToggleFlash: () => void;
  curtainHint: string;
  scrolledDown?: boolean;
  onScrollToTop?: () => void;
  extraSlot?: React.ReactNode;
}> = ({
  subMode,
  onChangeSubMode,
  splitPct,
  splitPctTextRef,
  opacityPct,
  onChangeOpacityPct,
  flashShowing,
  onToggleFlash,
  curtainHint,
  scrolledDown = false,
  onScrollToTop,
  extraSlot,
}) => {
  const { localizeNode } = useI18n();
  return localizeNode(
  <div
    data-curtain-control-footer="true"
    className="flex shrink-0 items-center justify-center border-t border-black/[0.06] bg-[#faf9f6] px-3 py-1.5"
  >
    <div className="inline-flex max-w-full flex-wrap items-center justify-center gap-2 rounded-[8px] border border-black/[0.1] bg-white px-2.5 py-1 text-[11.5px] shadow-xs">
      <div className="inline-flex gap-0.5 rounded-[6px] bg-[#f4f3ef] p-[2px]">
        {(
          [
            { id: 'curtain', label: '卷帘滑块' },
            { id: 'onion', label: '叠层透视' },
            { id: 'flash', label: 'A/B 切换' },
          ] as const
        ).map((m) => (
          <button
            key={m.id}
            type="button"
            onClick={() => onChangeSubMode(m.id)}
            className={`whitespace-nowrap rounded-[4px] px-2 py-0.5 text-[11px] transition ${
              subMode === m.id
                ? 'bg-white font-medium text-[#181715] shadow-xs'
                : 'text-[#68665f] hover:text-[#181715]'
            }`}
          >
            {m.label}
          </button>
        ))}
      </div>

      {subMode === 'curtain' && (
        <div className="flex items-center gap-1 pl-1 text-[11px] text-[#68665f]">
          <span
            ref={splitPctTextRef}
            className="w-8 text-right font-mono tabular-nums text-[#181715]"
          >
            {Math.round(splitPct)}%
          </span>
          <InfoTip size="xs" side="top" label="卷帘操作说明" content={curtainHint} />
        </div>
      )}

      {subMode === 'onion' && (
        <div className="flex items-center gap-2 pl-1">
          <span className="text-[10.5px] text-[#8a8880]">A</span>
          <input
            type="range"
            min={0}
            max={100}
            value={opacityPct}
            onChange={(e) => onChangeOpacityPct(Number(e.target.value))}
            className="h-1.5 w-28 accent-[#181715]"
            aria-label="叠层透明度"
          />
          <span className="text-[10.5px] text-[#8a8880]">B</span>
          <span className="w-8 font-mono text-[10.5px] tabular-nums text-[#181715]">
            {opacityPct}%
          </span>
        </div>
      )}

      {subMode === 'flash' && (
        <button
          type="button"
          onClick={onToggleFlash}
          className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-[#2e2c29]"
        >
          <span>当前显示：{flashShowing === 'before' ? '基准 A' : '对比 B'}</span>
          <span className="opacity-65">（空格切换）</span>
        </button>
      )}

      {scrolledDown && onScrollToTop && (
        <button
          type="button"
          onClick={onScrollToTop}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-[5px] border border-black/[0.1] bg-[#faf9f6] px-2 py-0.5 text-[10.5px] font-medium text-[#57554e] transition hover:border-black/[0.25] hover:bg-white hover:text-[#181715]"
          title="同步回到顶部"
        >
          <ArrowUp className="h-3 w-3" />
          <span>回顶</span>
        </button>
      )}

      {extraSlot && (
        <>
          <span className="hidden h-3.5 w-px bg-black/[0.1] sm:inline-block" aria-hidden="true" />
          {extraSlot}
        </>
      )}
    </div>
  </div>
  );
};

/* ----------------------------------------------------------------------------
   Unified Zero-Reload Prototype Compare Stage (Split + Curtain / Onion / Flash)
   Keeps the exact same two iframe DOM nodes mounted across Split <-> Slider so
   mode switching is instantaneous (0ms, no white flash, scroll preserved).
   ---------------------------------------------------------------------------- */

interface IframeScrollMetrics {
  canDocScroll: boolean;
  canDocScrollX: boolean;
  hasInnerScrollables: boolean;
  hasVerticalInnerScrollables: boolean;
  hasHorizontalInnerScrollables: boolean;
  scrollTop: number;
  scrollLeft: number;
  maxScrollY: number;
  maxScrollX: number;
  scrollHeight: number;
  clientHeight: number;
}

interface SyncScrollSnapshot {
  scope: 'window' | 'inner';
  containerIndex: number;
  scrollTop: number;
  scrollLeft: number;
}

interface PushedScrollRecord extends SyncScrollSnapshot {
  at: number;
}

const PrototypeCompareStage: React.FC<{
  mode: 'split' | 'slider';
  syncScroll: boolean;
  beforeSrcDoc: string;
  afterSrcDoc: string;
  beforeRawContent?: string;
  afterRawContent?: string;
  beforeLabel: string;
  beforeMeta?: string;
  beforeMissingNotice?: string;
  afterLabel: string;
  afterMeta?: string;
  afterMissingNotice?: string;
  viewport: VersionViewportPreset;
  viewState: PrototypeViewState;
  themePolarity: ThemePolarity;
  effectivePolarity: 'light' | 'dark';
  tweaksCss: string;
  cssVars: Record<string, string>;
  onViewStateRecovered?: (state: PrototypeViewState) => void;
  compareOptions?: VersionCompareSideOption[];
  beforeSelectedId?: string;
  afterSelectedId?: string;
  onSelectBeforeId?: (id: string) => void;
  onSelectAfterId?: (id: string) => void;
  onSwapSides?: () => void;
  onRequestViewMode?: (mode: VersionStageViewMode) => void;
}> = React.memo(({
  mode,
  syncScroll,
  beforeSrcDoc,
  afterSrcDoc,
  beforeRawContent,
  afterRawContent,
  beforeLabel,
  beforeMeta,
  beforeMissingNotice,
  afterLabel,
  afterMeta,
  afterMissingNotice,
  viewport,
  viewState,
  themePolarity,
  effectivePolarity,
  tweaksCss,
  cssVars,
  onViewStateRecovered,
  compareOptions,
  beforeSelectedId,
  afterSelectedId,
  onSelectBeforeId,
  onSelectAfterId,
  onSwapSides,
  onRequestViewMode,
}) => {
  const { locale, isEn, localizeNode } = useI18n();
  const isEnRef = useRef(isEn);
  isEnRef.current = isEn;
  const isSlider = mode === 'slider';

  const stageAreaRef = useRef<HTMLDivElement>(null);
  const beforePaneRef = useRef<HTMLDivElement>(null);
  const beforeSlotRef = useRef<HTMLDivElement>(null);
  const beforeIframeRef = useRef<HTMLIFrameElement | null>(null);
  const afterIframeRef = useRef<HTMLIFrameElement | null>(null);
  const afterFrameRef = useRef<HTMLDivElement>(null);
  const curtainSliderRef = useRef<HTMLDivElement>(null);
  const curtainHandleRef = useRef<HTMLDivElement>(null);
  const headerSplitPctRef = useRef<HTMLSpanElement>(null);
  const footerSplitPctRef = useRef<HTMLSpanElement>(null);
  const scrollRailTrackRef = useRef<HTMLDivElement>(null);
  const scrollThumbRef = useRef<HTMLDivElement>(null);

  const [stageBox, setStageBox] = useState<{ width: number; height: number } | null>(null);
  const [splitSlotBox, setSplitSlotBox] = useState<{ width: number; height: number } | null>(null);
  const [subMode, setSubMode] = useState<CurtainSubMode>('curtain');
  const [splitPct, setSplitPct] = useState(50);
  const [opacityPct, setOpacityPct] = useState(50);
  const [flashShowing, setFlashShowing] = useState<'before' | 'after'>('after');
  const [scrollRailVisible, setScrollRailVisible] = useState(false);
  const [scrolledDown, setScrolledDown] = useState(false);

  // Live imperative refs for zero-React-render 120fps drag & scroll synchronization
  const splitPctRef = useRef(50);
  const draggingRef = useRef(false);
  const dragRectRef = useRef<{ left: number; width: number } | null>(null);
  const dragRafRef = useRef(0);
  const pendingSplitPctRef = useRef(50);
  const railDraggingRef = useRef(false);
  const railGrabOffsetRef = useRef(0);
  const railTrackRectRef = useRef<{ top: number; height: number } | null>(null);
  const railDragRafRef = useRef(0);
  const railPendingClientYRef = useRef(0);
  const railThumbMetricsRef = useRef({ thumbH: 40, travel: 160 });
  const wheelSeqRef = useRef(0);
  const lastAppliedWheelSeqRef = useRef(0);

  const metricsRef = useRef<{
    before: IframeScrollMetrics | null;
    after: IframeScrollMetrics | null;
  }>({ before: null, after: null });
  const lastScrollRef = useRef<SyncScrollSnapshot>({
    scope: 'window',
    containerIndex: 0,
    scrollTop: 0,
    scrollLeft: 0,
  });
  const scrollLeaderRef = useRef<{ slot: 'before' | 'after' | null; until: number }>({
    slot: null,
    until: 0,
  });
  const lastPushedRef = useRef<{
    before: PushedScrollRecord | null;
    after: PushedScrollRecord | null;
  }>({ before: null, after: null });
  const prevDocsRef = useRef({
    beforeSrcDoc,
    afterSrcDoc,
    beforeRawContent,
    afterRawContent,
    viewport,
  });
  const modeRef = useRef(mode);
  const syncScrollRef = useRef(syncScroll);
  const scrolledDownRef = useRef(false);
  const activeMetricsRef = useRef(
    computeScaledViewportMetrics(viewport, 820, 520, { devicePad: 0 })
  );
  const beforeSrcDocRef = useRef(beforeSrcDoc);
  const afterSrcDocRef = useRef(afterSrcDoc);

  modeRef.current = mode;
  syncScrollRef.current = syncScroll;
  beforeSrcDocRef.current = beforeSrcDoc;
  afterSrcDocRef.current = afterSrcDoc;
  if (!draggingRef.current) {
    splitPctRef.current = splitPct;
  }
  const renderSplitPct = draggingRef.current ? splitPctRef.current : splitPct;

  const updateScrollIndicators = useCallback((top: number, maxY: number) => {
    const canRail = maxY > 20;
    setScrollRailVisible((prev) => (prev === canRail ? prev : canRail));
    const isDown = top > 120;
    if (scrolledDownRef.current !== isDown) {
      scrolledDownRef.current = isDown;
      setScrolledDown(isDown);
    }
    const thumb = scrollThumbRef.current;
    const track = scrollRailTrackRef.current;
    if (thumb && track && maxY > 0) {
      const trackH = track.clientHeight || 200;
      const viewH =
        metricsRef.current.after?.clientHeight ||
        metricsRef.current.before?.clientHeight ||
        activeMetricsRef.current.virtualH;
      const ratio = Math.max(0, Math.min(1, top / maxY));
      const thumbH = Math.max(28, Math.min(trackH * 0.72, (viewH / (viewH + maxY)) * trackH));
      const travel = Math.max(0, trackH - thumbH);
      railThumbMetricsRef.current = { thumbH, travel };
      thumb.style.height = `${Math.round(thumbH)}px`;
      thumb.style.transform = `translate3d(0, ${Math.round(ratio * travel)}px, 0)`;
    }
  }, []);

  const postScrollToIframe = useCallback(
    (
      win: Window | null | undefined,
      snap: SyncScrollSnapshot,
      targetSlot?: 'before' | 'after'
    ) => {
      if (!win) return;
      if (targetSlot) {
        lastPushedRef.current[targetSlot] = { ...snap, at: Date.now() };
      }
      try {
        win.postMessage(
          {
            type: 'HIDESIGN_VDIFF_SCROLL_TO',
            scope: snap.scope,
            containerIndex: snap.containerIndex,
            scrollTop: snap.scrollTop,
            scrollLeft: snap.scrollLeft,
          },
          '*'
        );
      } catch {
        // ignore detached iframe
      }
    },
    []
  );

  const postScrollToBoth = useCallback(
    (snap: SyncScrollSnapshot) => {
      postScrollToIframe(beforeIframeRef.current?.contentWindow, snap, 'before');
      postScrollToIframe(afterIframeRef.current?.contentWindow, snap, 'after');
    },
    [postScrollToIframe]
  );

  // Measure both full stage (for slider) and split slot (for side-by-side) synchronously before paint
  useIsomorphicLayoutEffect(() => {
    const stageEl = stageAreaRef.current;
    const slotEl = beforeSlotRef.current;
    const measureStage = () => {
      if (!stageEl) return;
      const r = stageEl.getBoundingClientRect();
      if (r.width > 16 && r.height > 16) {
        setStageBox((prev) =>
          prev && Math.abs(prev.width - r.width) < 1 && Math.abs(prev.height - r.height) < 1
            ? prev
            : { width: r.width, height: r.height }
        );
      }
      // Keep drag bounding rect fresh if the user resizes the window mid-drag
      if (draggingRef.current && curtainSliderRef.current) {
        const sr = curtainSliderRef.current.getBoundingClientRect();
        if (sr.width > 0) dragRectRef.current = { left: sr.left, width: sr.width };
      }
    };
    const measureSlot = () => {
      if (!slotEl || modeRef.current === 'slider') return;
      const r = slotEl.getBoundingClientRect();
      if (r.width > 16 && r.height > 16) {
        setSplitSlotBox((prev) =>
          prev && Math.abs(prev.width - r.width) < 1 && Math.abs(prev.height - r.height) < 1
            ? prev
            : { width: r.width, height: r.height }
        );
      }
    };
    measureStage();
    measureSlot();
    if (typeof ResizeObserver === 'undefined') return;
    let resizeRafId = 0;
    const ro = new ResizeObserver(() => {
      if (resizeRafId) return;
      resizeRafId = window.requestAnimationFrame(() => {
        resizeRafId = 0;
        measureStage();
        measureSlot();
      });
    });
    if (stageEl) ro.observe(stageEl);
    if (slotEl) ro.observe(slotEl);
    return () => {
      if (resizeRafId) window.cancelAnimationFrame(resizeRafId);
      ro.disconnect();
    };
  }, [isSlider]);

  // Spacebar quick-toggle in Flash mode (only when in slider mode)
  useEffect(() => {
    if (!isSlider || subMode !== 'flash') return;
    const onKey = (e: KeyboardEvent) => {
      if (shouldIgnoreFlashSpaceKey(e.target)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        setFlashShowing((prev) => (prev === 'before' ? 'after' : 'before'));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isSlider, subMode]);

  // Handle version/viewport changes cleanly:
  // - Viewport change or two unrelated new versions: reset scroll cleanly to 0.
  // - Single-side change OR swapping A <-> B: preserve scroll so newly loaded iframe(s) align on ready!
  useEffect(() => {
    const prev = prevDocsRef.current;
    const beforeChanged = prev.beforeSrcDoc !== beforeSrcDoc;
    const afterChanged = prev.afterSrcDoc !== afterSrcDoc;
    const vpChanged = prev.viewport !== viewport;
    const isSwap =
      beforeChanged &&
      afterChanged &&
      beforeRawContent !== undefined &&
      afterRawContent !== undefined &&
      prev.beforeRawContent === afterRawContent &&
      prev.afterRawContent === beforeRawContent;

    prevDocsRef.current = {
      beforeSrcDoc,
      afterSrcDoc,
      beforeRawContent,
      afterRawContent,
      viewport,
    };

    if (beforeChanged) metricsRef.current.before = null;
    if (afterChanged) metricsRef.current.after = null;

    if (vpChanged || (beforeChanged && afterChanged && !isSwap)) {
      lastScrollRef.current = { scope: 'window', containerIndex: 0, scrollTop: 0, scrollLeft: 0 };
      scrollLeaderRef.current = { slot: null, until: 0 };
      lastPushedRef.current = { before: null, after: null };
      const resetPayload = { type: 'HIDESIGN_VDIFF_RESET_SCROLL' };
      beforeIframeRef.current?.contentWindow?.postMessage(resetPayload, '*');
      afterIframeRef.current?.contentWindow?.postMessage(resetPayload, '*');
      updateScrollIndicators(0, 0);
    }
  }, [beforeSrcDoc, afterSrcDoc, beforeRawContent, afterRawContent, viewport, updateScrollIndicators]);

  // Align both layers immediately when entering slider mode OR enabling syncScroll in split mode
  const prevModeRef = useRef(mode);
  const prevSyncScrollRef = useRef(syncScroll);
  useEffect(() => {
    const enteredSlider = mode === 'slider' && prevModeRef.current !== 'slider';
    const enabledSync = mode === 'split' && syncScroll && !prevSyncScrollRef.current;
    prevModeRef.current = mode;
    prevSyncScrollRef.current = syncScroll;

    if (enteredSlider || enabledSync) {
      postScrollToBoth(lastScrollRef.current);
      const queryPayload = { type: 'HIDESIGN_VDIFF_QUERY_METRICS' };
      beforeIframeRef.current?.contentWindow?.postMessage(queryPayload, '*');
      afterIframeRef.current?.contentWindow?.postMessage(queryPayload, '*');
      const maxY = Math.max(
        metricsRef.current.before?.maxScrollY ?? 0,
        metricsRef.current.after?.maxScrollY ?? 0
      );
      updateScrollIndicators(lastScrollRef.current.scrollTop, maxY);
    }
  }, [mode, syncScroll, postScrollToBoth, updateScrollIndicators]);

  // Live preview state/theme ref + 0ms postMessage push across both iframes (zero reload!)
  const livePreviewSyncRef = useRef({
    viewState,
    themePolarity,
    effectivePolarity,
    tweaksCss,
    cssVars,
    locale,
    onViewStateRecovered,
  });
  livePreviewSyncRef.current = {
    viewState,
    themePolarity,
    effectivePolarity,
    tweaksCss,
    cssVars,
    locale,
    onViewStateRecovered,
  };

  useEffect(() => {
    const payload = { type: 'HIDESIGN_VDIFF_SET_STATE', mode: viewState };
    beforeIframeRef.current?.contentWindow?.postMessage(payload, '*');
    afterIframeRef.current?.contentWindow?.postMessage(payload, '*');
  }, [viewState]);

  useEffect(() => {
    const payload = { type: 'HIDESIGN_SET_LOCALE', locale };
    beforeIframeRef.current?.contentWindow?.postMessage(payload, '*');
    afterIframeRef.current?.contentWindow?.postMessage(payload, '*');
  }, [locale]);

  useEffect(() => {
    const payload = {
      type: 'HIDESIGN_VDIFF_SET_THEME',
      polarity: themePolarity,
      effectivePolarity,
      tweaksCss,
      cssVars,
    };
    beforeIframeRef.current?.contentWindow?.postMessage(payload, '*');
    afterIframeRef.current?.contentWindow?.postMessage(payload, '*');
  }, [themePolarity, effectivePolarity, tweaksCss, cssVars]);

  // Unified high-speed message bridge for BOTH split sync scroll and slider metrics/wheel sync
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const leftWin = beforeIframeRef.current?.contentWindow;
      const rightWin = afterIframeRef.current?.contentWindow;
      const slot: 'before' | 'after' | null =
        ev.source === leftWin ? 'before' : ev.source === rightWin ? 'after' : null;
      if (!slot) return;

      const d = ev.data as {
        type?: string;
        ready?: boolean;
        seq?: number;
        targetState?: string;
        userDriven?: boolean;
        scope?: 'window' | 'inner';
        containerIndex?: number;
        scrollTop?: number;
        scrollLeft?: number;
        maxScroll?: number;
        maxScrollY?: number;
        maxScrollX?: number;
        scrollHeight?: number;
        clientHeight?: number;
        canDocScroll?: boolean;
        canDocScrollX?: boolean;
        hasInnerScrollables?: boolean;
        hasVerticalInnerScrollables?: boolean;
        hasHorizontalInnerScrollables?: boolean;
      } | null;
      if (!d || typeof d.type !== 'string') return;

      if (d.type === 'HIDESIGN_VDIFF_STATE_RECOVERED') {
        livePreviewSyncRef.current.onViewStateRecovered?.(
          normalizePrototypeViewState(d.targetState)
        );
        return;
      }

      if (d.type === 'HIDESIGN_VDIFF_INTERACT') {
        scrollLeaderRef.current = { slot, until: Date.now() + 240 };
        lastPushedRef.current[slot] = null;
        return;
      }

      if (d.type === 'HIDESIGN_VDIFF_METRICS') {
        const nextMetrics: IframeScrollMetrics = {
          canDocScroll: Boolean(d.canDocScroll),
          canDocScrollX: Boolean(d.canDocScrollX),
          hasInnerScrollables: Boolean(d.hasInnerScrollables),
          hasVerticalInnerScrollables: Boolean(d.hasVerticalInnerScrollables),
          hasHorizontalInnerScrollables: Boolean(d.hasHorizontalInnerScrollables),
          scrollTop: typeof d.scrollTop === 'number' ? d.scrollTop : 0,
          scrollLeft: typeof d.scrollLeft === 'number' ? d.scrollLeft : 0,
          maxScrollY: typeof d.maxScrollY === 'number' ? d.maxScrollY : 0,
          maxScrollX: typeof d.maxScrollX === 'number' ? d.maxScrollX : 0,
          scrollHeight: typeof d.scrollHeight === 'number' ? d.scrollHeight : 0,
          clientHeight: typeof d.clientHeight === 'number' ? d.clientHeight : 0,
        };
        metricsRef.current[slot] = nextMetrics;

        // If this iframe just finished loading, replay active viewState/theme and scroll position
        if (d.ready) {
          const targetWin = slot === 'before' ? leftWin : rightWin;
          const liveCfg = livePreviewSyncRef.current;
          try {
            targetWin?.postMessage({ type: 'HIDESIGN_SET_LOCALE', locale: liveCfg.locale }, '*');
            targetWin?.postMessage({ type: 'HIDESIGN_VDIFF_SET_STATE', mode: liveCfg.viewState }, '*');
            targetWin?.postMessage(
              {
                type: 'HIDESIGN_VDIFF_SET_THEME',
                polarity: liveCfg.themePolarity,
                effectivePolarity: liveCfg.effectivePolarity,
                tweaksCss: liveCfg.tweaksCss,
                cssVars: liveCfg.cssVars,
              },
              '*'
            );
          } catch {
            // ignore detached iframe
          }
          if (
            (modeRef.current === 'slider' || syncScrollRef.current) &&
            (lastScrollRef.current.scrollTop > 1 || lastScrollRef.current.scrollLeft > 1)
          ) {
            postScrollToIframe(targetWin, lastScrollRef.current, slot);
          }
        }

        const beforeReady = !beforeSrcDocRef.current || Boolean(metricsRef.current.before);
        const afterReady = !afterSrcDocRef.current || Boolean(metricsRef.current.after);
        const maxY = Math.max(
          metricsRef.current.before?.maxScrollY ?? 0,
          metricsRef.current.after?.maxScrollY ?? 0
        );
        if (beforeReady && afterReady && lastScrollRef.current.scrollTop > maxY) {
          lastScrollRef.current = { ...lastScrollRef.current, scrollTop: maxY };
        }
        updateScrollIndicators(lastScrollRef.current.scrollTop, maxY);
        return;
      }

      if (d.type === 'HIDESIGN_VDIFF_WHEEL_RESULT' && typeof d.scrollTop === 'number') {
        const seq = typeof d.seq === 'number' ? d.seq : 0;
        if (seq > 0 && seq < lastAppliedWheelSeqRef.current) {
          return;
        }
        if (seq > 0) lastAppliedWheelSeqRef.current = seq;

        const snap: SyncScrollSnapshot = {
          scope: d.scope === 'inner' ? 'inner' : 'window',
          containerIndex: typeof d.containerIndex === 'number' ? d.containerIndex : 0,
          scrollTop: d.scrollTop,
          scrollLeft: typeof d.scrollLeft === 'number' ? d.scrollLeft : 0,
        };
        lastScrollRef.current = snap;
        // Reconcile sibling strictly on the latest dispatched wheel seq so rapid trackpad bursts never yank backwards
        if (seq === 0 || seq === wheelSeqRef.current) {
          const otherSlot = slot === 'before' ? 'after' : 'before';
          const otherWin = otherSlot === 'before' ? leftWin : rightWin;
          postScrollToIframe(otherWin, snap, otherSlot);
        }
        const reportedMaxY = typeof d.maxScrollY === 'number' ? d.maxScrollY : 0;
        const maxY = Math.max(
          reportedMaxY,
          metricsRef.current.before?.maxScrollY ?? 0,
          metricsRef.current.after?.maxScrollY ?? 0
        );
        updateScrollIndicators(snap.scrollTop, maxY);
        return;
      }

      if (d.type === 'HIDESIGN_VDIFF_SCROLL' && typeof d.scrollTop === 'number') {
        if (modeRef.current !== 'split') return;
        const now = Date.now();
        const scope: 'window' | 'inner' = d.scope === 'inner' ? 'inner' : 'window';
        const scrollLeft = typeof d.scrollLeft === 'number' ? d.scrollLeft : 0;
        const pushed = lastPushedRef.current[slot];
        const m = metricsRef.current[slot];
        const expectedPushedY =
          pushed && m && m.maxScrollY > 0 ? Math.min(pushed.scrollTop, m.maxScrollY) : pushed?.scrollTop ?? -999;

        // Ignore exact echoes of programmatic sync pushes we just sent to this slot
        if (
          pushed &&
          now - pushed.at < 160 &&
          pushed.scope === scope &&
          Math.abs(d.scrollTop - expectedPushedY) <= 4 &&
          Math.abs(scrollLeft - pushed.scrollLeft) <= 4
        ) {
          return;
        }

        const leader = scrollLeaderRef.current;
        if (
          syncScrollRef.current &&
          leader.slot &&
          leader.slot !== slot &&
          now < leader.until &&
          !d.userDriven
        ) {
          // Allow immediate takeover if the user dragged the follower's native scrollbar well away from pushed position
          const divergedFromPush = !pushed || Math.abs(d.scrollTop - expectedPushedY) > 12;
          if (!divergedFromPush) {
            return;
          }
        }

        scrollLeaderRef.current = { slot, until: now + 180 };
        lastPushedRef.current[slot] = null;
        const snap: SyncScrollSnapshot = {
          scope,
          containerIndex: typeof d.containerIndex === 'number' ? d.containerIndex : 0,
          scrollTop: d.scrollTop,
          scrollLeft,
        };
        lastScrollRef.current = snap;
        if (syncScrollRef.current) {
          const otherSlot = slot === 'before' ? 'after' : 'before';
          const otherWin = otherSlot === 'before' ? leftWin : rightWin;
          postScrollToIframe(otherWin, snap, otherSlot);
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [postScrollToIframe, updateScrollIndicators]);

  // Direct DOM update for 120fps zero-React-render curtain dragging (percentage GPU transform never desyncs on resize)
  const applySplitPctDirect = useCallback((pct: number) => {
    const clamped = Math.max(2, Math.min(98, pct));
    splitPctRef.current = clamped;
    const rounded = Math.round(clamped);
    if (afterFrameRef.current) {
      afterFrameRef.current.style.clipPath = `inset(0 0 0 ${clamped}%)`;
    }
    if (curtainHandleRef.current) {
      curtainHandleRef.current.style.transform = `translate3d(${clamped}%, 0, 0)`;
    }
    if (curtainSliderRef.current) {
      curtainSliderRef.current.setAttribute('aria-valuenow', String(rounded));
    }
    if (headerSplitPctRef.current) {
      headerSplitPctRef.current.textContent = isEnRef.current
        ? `Curtain ${rounded}%`
        : `卷帘 ${rounded}%`;
    }
    if (footerSplitPctRef.current) {
      footerSplitPctRef.current.textContent = `${rounded}%`;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (dragRafRef.current) cancelAnimationFrame(dragRafRef.current);
      if (railDragRafRef.current) cancelAnimationFrame(railDragRafRef.current);
    };
  }, []);

  const touchStageScrollRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    axis: 'scroll' | 'curtain' | 'pending';
    rectLeft: number;
    rectWidth: number;
  } | null>(null);
  const lastCurtainTouchTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType !== 'mouse' && (subMode === 'onion' || subMode === 'flash' || subMode === 'curtain')) {
      const rect = e.currentTarget.getBoundingClientRect();
      if (subMode === 'curtain' && rect.width <= 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const touchPct = rect.width > 0 ? ((e.clientX - rect.left) / rect.width) * 100 : 50;
      const nearHandle = subMode === 'curtain' && Math.abs(touchPct - splitPctRef.current) <= 7;
      if (nearHandle) {
        dragRectRef.current = { left: rect.left, width: rect.width };
        draggingRef.current = true;
        if (curtainHandleRef.current) curtainHandleRef.current.style.willChange = 'transform';
        pendingSplitPctRef.current = touchPct;
        applySplitPctDirect(touchPct);
      }
      touchStageScrollRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        axis: subMode !== 'curtain' ? 'scroll' : nearHandle ? 'curtain' : 'pending',
        rectLeft: rect.left,
        rectWidth: rect.width,
      };
      return;
    }
    if (subMode === 'flash') {
      setFlashShowing((prev) => (prev === 'before' ? 'after' : 'before'));
      return;
    }
    if (subMode !== 'curtain') return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRectRef.current = { left: rect.left, width: rect.width };
    draggingRef.current = true;
    if (curtainHandleRef.current) curtainHandleRef.current.style.willChange = 'transform';
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    pendingSplitPctRef.current = pct;
    applySplitPctDirect(pct);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const touchScroll = touchStageScrollRef.current;
    if (touchScroll && touchScroll.pointerId === e.pointerId) {
      const totalDx = e.clientX - touchScroll.startX;
      const totalDy = e.clientY - touchScroll.startY;
      if (!touchScroll.moved && Math.hypot(totalDx, totalDy) > 6) {
        touchScroll.moved = true;
        if (touchScroll.axis === 'pending') {
          if (Math.abs(totalDy) > Math.abs(totalDx) * 1.15) {
            touchScroll.axis = 'scroll';
          } else {
            touchScroll.axis = 'curtain';
            dragRectRef.current = { left: touchScroll.rectLeft, width: touchScroll.rectWidth };
            draggingRef.current = true;
            if (curtainHandleRef.current) curtainHandleRef.current.style.willChange = 'transform';
          }
        }
      }
      if (touchScroll.moved) {
        if (touchScroll.axis === 'curtain' && subMode === 'curtain') {
          if (touchScroll.rectWidth > 0) {
            pendingSplitPctRef.current =
              ((e.clientX - touchScroll.rectLeft) / touchScroll.rectWidth) * 100;
            if (!dragRafRef.current) {
              dragRafRef.current = requestAnimationFrame(() => {
                dragRafRef.current = 0;
                applySplitPctDirect(pendingSplitPctRef.current);
              });
            }
          }
        } else {
          const scale = Math.max(0.1, activeMetricsRef.current.scale);
          const dx = (touchScroll.lastX - e.clientX) / scale;
          const dy = (touchScroll.lastY - e.clientY) / scale;
          touchScroll.lastX = e.clientX;
          touchScroll.lastY = e.clientY;
          const rect = e.currentTarget.getBoundingClientRect();
          const relX =
            rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0.5;
          const relY =
            rect.height > 0 ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) : 0.5;
          scrollStackedBy(dx, dy, relX, relY);
        }
      }
      return;
    }
    if (!draggingRef.current || subMode !== 'curtain') return;
    const rect = dragRectRef.current;
    if (!rect || rect.width <= 0) return;
    pendingSplitPctRef.current = ((e.clientX - rect.left) / rect.width) * 100;
    if (!dragRafRef.current) {
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = 0;
        applySplitPctDirect(pendingSplitPctRef.current);
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const touchScroll = touchStageScrollRef.current;
    if (touchScroll && touchScroll.pointerId === e.pointerId) {
      touchStageScrollRef.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore if already released
      }
      if (draggingRef.current) {
        if (dragRafRef.current) {
          cancelAnimationFrame(dragRafRef.current);
          dragRafRef.current = 0;
          applySplitPctDirect(pendingSplitPctRef.current);
        }
        draggingRef.current = false;
        dragRectRef.current = null;
        if (curtainHandleRef.current) curtainHandleRef.current.style.willChange = '';
        setSplitPct(splitPctRef.current);
      }
      if (!touchScroll.moved && e.type !== 'pointercancel') {
        if (subMode === 'flash') {
          setFlashShowing((prev) => (prev === 'before' ? 'after' : 'before'));
        } else if (subMode === 'curtain' && touchScroll.rectWidth > 0) {
          const now = Date.now();
          const prevTap = lastCurtainTouchTapRef.current;
          if (
            prevTap &&
            now - prevTap.time <= 360 &&
            Math.abs(e.clientX - prevTap.x) <= 26 &&
            Math.abs(e.clientY - prevTap.y) <= 26
          ) {
            lastCurtainTouchTapRef.current = null;
            applySplitPctDirect(50);
            setSplitPct(50);
          } else {
            lastCurtainTouchTapRef.current = { time: now, x: e.clientX, y: e.clientY };
            const tappedPct = ((e.clientX - touchScroll.rectLeft) / touchScroll.rectWidth) * 100;
            applySplitPctDirect(tappedPct);
            setSplitPct(splitPctRef.current);
          }
        }
      } else if (touchScroll.moved) {
        lastCurtainTouchTapRef.current = null;
      }
      return;
    }
    if (!draggingRef.current) return;
    if (dragRafRef.current) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = 0;
      applySplitPctDirect(pendingSplitPctRef.current);
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if pointer already released
    }
    draggingRef.current = false;
    dragRectRef.current = null;
    if (curtainHandleRef.current) curtainHandleRef.current.style.willChange = '';
    setSplitPct(splitPctRef.current);
  };

  // Scroll both stacked iframes synchronously by a vertical/horizontal delta in slider mode
  const scrollStackedBy = useCallback(
    (deltaX: number, deltaY: number, relX = 0.5, relY = 0.5) => {
      const mBefore = metricsRef.current.before;
      const mAfter = metricsRef.current.after;
      const isVertical = Math.abs(deltaY) >= Math.abs(deltaX);
      const anyCanDocY = Boolean(mBefore?.canDocScroll || mAfter?.canDocScroll);
      const anyCanDocX = Boolean(mBefore?.canDocScrollX || mAfter?.canDocScrollX);
      const anyVertInner = Boolean(
        mBefore?.hasVerticalInnerScrollables || mAfter?.hasVerticalInnerScrollables
      );
      const anyHorizInner = Boolean(
        mBefore?.hasHorizontalInnerScrollables || mAfter?.hasHorizontalInnerScrollables
      );

      // Fast canonical path whenever the active scroll axis uses document scrolling without nested same-axis panes:
      // keeps both sides locked across differing heights (no bottom clipping) with zero async round-trips!
      if ((isVertical && anyCanDocY && !anyVertInner) || (!isVertical && anyCanDocX && !anyHorizInner)) {
        const maxY = Math.max(mBefore?.maxScrollY ?? 0, mAfter?.maxScrollY ?? 0);
        const maxX = Math.max(mBefore?.maxScrollX ?? 0, mAfter?.maxScrollX ?? 0);
        const nextY = Math.max(0, Math.min(maxY, lastScrollRef.current.scrollTop + deltaY));
        const nextX = Math.max(0, Math.min(maxX, lastScrollRef.current.scrollLeft + deltaX));
        const nextSnap: SyncScrollSnapshot = {
          scope: 'window',
          containerIndex: 0,
          scrollTop: nextY,
          scrollLeft: nextX,
        };
        lastScrollRef.current = nextSnap;
        postScrollToBoth(nextSnap);
        updateScrollIndicators(nextY, maxY);
        return;
      }

      // Inner-scrollable / mixed layout path (e.g. 100vh overflow:hidden dashboards & Kanban boards):
      // elect the taller ready side as primary so the taller version's bottom is never clipped,
      // and sequence-tag results so rapid 120Hz trackpad ticks never yank the sibling backwards.
      const beforeWin = beforeIframeRef.current?.contentWindow;
      const afterWin = afterIframeRef.current?.contentWindow;
      const beforeSpan = isVertical ? mBefore?.maxScrollY ?? -1 : mBefore?.maxScrollX ?? -1;
      const afterSpan = isVertical ? mAfter?.maxScrollY ?? -1 : mAfter?.maxScrollX ?? -1;
      const preferBefore =
        Boolean(beforeWin) &&
        (!afterWin || (beforeSpan >= 0 && beforeSpan > afterSpan));
      const primaryWin = preferBefore ? beforeWin : afterWin || beforeWin;
      const secondaryWin = primaryWin === afterWin ? beforeWin : afterWin;
      const seq = ++wheelSeqRef.current;

      const primaryPayload = {
        type: 'HIDESIGN_VDIFF_WHEEL',
        seq,
        deltaX,
        deltaY,
        relX,
        relY,
        reportResult: true,
      };
      const secondaryPayload = {
        type: 'HIDESIGN_VDIFF_WHEEL',
        seq,
        deltaX,
        deltaY,
        relX,
        relY,
        reportResult: false,
      };
      try {
        primaryWin?.postMessage(primaryPayload, '*');
        secondaryWin?.postMessage(secondaryPayload, '*');
      } catch {
        // ignore detached iframe
      }
    },
    [postScrollToBoth, updateScrollIndicators]
  );

  // Native non-passive wheel listener on the ENTIRE stage area:
  // - Slider mode: scrolls both stacked prototypes smoothly anywhere over the stage (including gray margins).
  // - Split mode: wheel events inside an iframe never bubble here, so any wheel reaching stageAreaRef is
  //   over the gray margin/bezel around Mobile/Tablet frames — forward cleanly to the hovered pane (+ sibling if synced)!
  useEffect(() => {
    const stageEl = stageAreaRef.current;
    if (!stageEl) return;

    const onNativeWheel = (e: WheelEvent) => {
      // Allow browser pinch-zoom (ctrlKey) to pass through naturally
      if (e.ctrlKey) return;
      e.preventDefault();
      if (Math.abs(e.deltaY) < 0.25 && Math.abs(e.deltaX) < 0.25) return;

      const m = activeMetricsRef.current;
      const dy = normalizeWheelDelta(e.deltaY, e.deltaMode, m.virtualH, m.scale);
      const dx = normalizeWheelDelta(e.deltaX, e.deltaMode, m.virtualW, m.scale);

      if (modeRef.current === 'slider') {
        const rect = curtainSliderRef.current?.getBoundingClientRect();
        const relX =
          rect && rect.width > 0
            ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
            : 0.5;
        const relY =
          rect && rect.height > 0
            ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
            : 0.5;
        scrollStackedBy(dx, dy, relX, relY);
        return;
      }

      // Split mode gray-margin wheel forwarding
      if (syncScrollRef.current) {
        scrollStackedBy(dx, dy, 0.5, 0.5);
        return;
      }
      const inBeforePane = Boolean(
        beforePaneRef.current && e.target instanceof Node && beforePaneRef.current.contains(e.target)
      );
      const targetWin = inBeforePane
        ? beforeIframeRef.current?.contentWindow
        : afterIframeRef.current?.contentWindow;
      try {
        targetWin?.postMessage(
          { type: 'HIDESIGN_VDIFF_WHEEL', deltaX: dx, deltaY: dy, relX: 0.5, relY: 0.5, reportResult: false },
          '*'
        );
      } catch {
        // ignore detached iframe
      }
    };

    stageEl.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => stageEl.removeEventListener('wheel', onNativeWheel);
  }, [scrollStackedBy]);

  // Interactive non-occluding vertical scroll rail in slider mode (native thumb-grab offset, zero jump!)
  const scrollFromRailClientY = useCallback(
    (clientY: number, grabOffsetPx: number) => {
      let rect = railTrackRectRef.current;
      if (!rect) {
        const track = scrollRailTrackRef.current;
        if (!track) return;
        const measured = track.getBoundingClientRect();
        if (measured.height <= 0) return;
        rect = { top: measured.top, height: measured.height };
      }
      if (rect.height <= 0) return;
      const maxY = Math.max(
        metricsRef.current.before?.maxScrollY ?? 0,
        metricsRef.current.after?.maxScrollY ?? 0
      );
      if (maxY <= 0) return;
      const { thumbH, travel } = railThumbMetricsRef.current;
      const effTravel = travel > 0 ? travel : Math.max(1, rect.height - thumbH);
      const ratio = Math.max(0, Math.min(1, (clientY - rect.top - grabOffsetPx) / effTravel));
      const targetY = Math.round(ratio * maxY);
      const hasDocScroll = Boolean(
        metricsRef.current.before?.canDocScroll || metricsRef.current.after?.canDocScroll
      );
      const nextSnap: SyncScrollSnapshot = {
        scope: hasDocScroll ? 'window' : 'inner',
        containerIndex: hasDocScroll ? 0 : lastScrollRef.current.containerIndex,
        scrollTop: targetY,
        scrollLeft: lastScrollRef.current.scrollLeft,
      };
      lastScrollRef.current = nextSnap;
      postScrollToBoth(nextSnap);
      updateScrollIndicators(targetY, maxY);
    },
    [postScrollToBoth, updateScrollIndicators]
  );

  const handleScrollToTop = useCallback(() => {
    lastScrollRef.current = { scope: 'window', containerIndex: 0, scrollTop: 0, scrollLeft: 0 };
    lastPushedRef.current = { before: null, after: null };
    const resetPayload = { type: 'HIDESIGN_VDIFF_RESET_SCROLL' };
    beforeIframeRef.current?.contentWindow?.postMessage(resetPayload, '*');
    afterIframeRef.current?.contentWindow?.postMessage(resetPayload, '*');
    const maxY = Math.max(
      metricsRef.current.before?.maxScrollY ?? 0,
      metricsRef.current.after?.maxScrollY ?? 0
    );
    updateScrollIndicators(0, maxY);
  }, [updateScrollIndicators]);

  const handlePageScroll = useCallback(
    (direction: 1 | -1) => {
      const step = Math.round(activeMetricsRef.current.virtualH * 0.8) * direction;
      scrollStackedBy(0, step, 0.5, 0.5);
    },
    [scrollStackedBy]
  );

  const sliderAvailW = Math.max(180, (stageBox?.width ?? 820) - 36);
  const sliderAvailH = Math.max(180, (stageBox?.height ?? 520) - 20);
  const sliderMetrics = computeScaledViewportMetrics(viewport, sliderAvailW, sliderAvailH, {
    devicePad: 0,
  });

  const splitAvailW = splitSlotBox?.width ?? Math.max(180, (stageBox?.width ?? 960) / 2);
  const splitAvailH = splitSlotBox?.height ?? Math.max(180, (stageBox?.height ?? 520) - 30);
  const splitMetrics = computeScaledViewportMetrics(viewport, splitAvailW, splitAvailH, {
    devicePad: 24,
  });

  const activeMetrics = isSlider ? sliderMetrics : splitMetrics;
  activeMetricsRef.current = activeMetrics;
  const hasMeasuredBox = isSlider ? Boolean(stageBox) : Boolean(splitSlotBox || stageBox);

  // Keep scroll rail thumb synchronized whenever rendered height / rail visibility changes
  useIsomorphicLayoutEffect(() => {
    if (!isSlider || !scrollRailVisible) return;
    const maxY = Math.max(
      metricsRef.current.before?.maxScrollY ?? 0,
      metricsRef.current.after?.maxScrollY ?? 0
    );
    updateScrollIndicators(lastScrollRef.current.scrollTop, maxY);
  }, [isSlider, scrollRailVisible, activeMetrics.renderedH, updateScrollIndicators]);

  const zeroVisualDiffKind = useMemo<'identical' | 'script-only' | null>(() => {
    const a = (beforeRawContent || '').trim();
    const b = (afterRawContent || '').trim();
    if (!a || !b) return null;
    if (beforeRawContent === afterRawContent) return 'identical';
    return arePrototypeStaticVisualsEquivalent(a, b) ? 'script-only' : null;
  }, [beforeRawContent, afterRawContent]);

  const isLetterboxedSplitDesktop =
    !isSlider &&
    viewport === 'desktop' &&
    Boolean(splitSlotBox && activeMetrics.renderedH < splitSlotBox.height - 6);

  const frameRadiusClass = isSlider
    ? viewport === 'desktop'
      ? 'rounded-[8px]'
      : 'rounded-[16px]'
    : viewport === 'desktop'
      ? isLetterboxedSplitDesktop
        ? 'rounded-[6px] ring-1 ring-black/[0.09] shadow-[0_4px_16px_rgba(24,23,21,0.08)]'
        : 'shadow-[0_1px_4px_rgba(24,23,21,0.08)]'
      : 'rounded-[14px] border border-black/[0.14] shadow-[0_10px_28px_rgba(24,23,21,0.12)]';

  return localizeNode(
    <div
      data-prototype-compare-stage={mode}
      className="flex h-full w-full flex-col overflow-hidden bg-[#f4f3ef]"
    >
      {isSlider && (
        <CurtainHeaderStrip
          subMode={subMode}
          beforeLabel={beforeLabel}
          afterLabel={afterLabel}
          splitPct={renderSplitPct}
          splitPctTextRef={headerSplitPctRef}
          opacityPct={opacityPct}
          flashShowing={flashShowing}
          onSelectFlashLayer={setFlashShowing}
          compareOptions={compareOptions}
          beforeSelectedId={beforeSelectedId}
          afterSelectedId={afterSelectedId}
          onSelectBeforeId={onSelectBeforeId}
          onSelectAfterId={onSelectAfterId}
          onSwapSides={onSwapSides}
        />
      )}

      {/* Zero-visual-diff clear notice banner (when static visuals match and only script/logic changed, or 100% identical) */}
      {zeroVisualDiffKind && (
        <div
          data-prototype-zero-diff-notice={zeroVisualDiffKind}
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3.5 py-1.5 text-[11px] text-[#57554e]"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Check className="h-3.5 w-3.5 shrink-0 text-[#15803d]" />
            <span>
              {zeroVisualDiffKind === 'identical'
                ? '两个版本的静态画面与源码完全一致（0 处差异）。'
                : '两个版本的静态画面一致，仅交互或跳转脚本有更新。'}
            </span>
          </span>
          {onRequestViewMode && (
            <div className="flex shrink-0 items-center gap-1.5">
              {zeroVisualDiffKind === 'script-only' && (
                <button
                  type="button"
                  onClick={() => onRequestViewMode('summary')}
                  className="rounded-[5px] border border-black/[0.1] bg-white px-2 py-0.5 text-[10.5px] font-medium text-[#3a3935] transition hover:border-black/[0.25] hover:text-[#181715]"
                >
                  查看变更摘要
                </button>
              )}
              <button
                type="button"
                onClick={() => onRequestViewMode('preview')}
                className="rounded-[5px] border border-black/[0.1] bg-white px-2 py-0.5 text-[10.5px] font-medium text-[#3a3935] transition hover:border-black/[0.25] hover:text-[#181715]"
              >
                单版交互预览
              </button>
            </div>
          )}
        </div>
      )}

      {/* Persistent Dual-Iframe Stage Area (same DOM ancestry across Split <-> Slider) */}
      <div ref={stageAreaRef} className="relative min-h-0 flex-1 overflow-hidden overscroll-contain">
        {/* Pane A: Before */}
        <div
          key="proto-pane-before"
          ref={beforePaneRef}
          className={
            isSlider
              ? 'pointer-events-none absolute inset-0 flex items-center justify-center p-2.5'
              : 'absolute inset-x-0 top-0 flex h-1/2 flex-col overflow-hidden md:inset-y-0 md:left-0 md:right-auto md:h-auto md:w-1/2'
          }
          style={
            isSlider
              ? { opacity: subMode === 'flash' ? (flashShowing === 'before' ? 1 : 0) : 1 }
              : undefined
          }
        >
          {!isSlider && (
            <div
              key="proto-header-before"
              data-split-pane-header="before"
              className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3 py-1.5 text-[11px]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="h-2 w-2 shrink-0 rounded-full bg-[#b84a27]" />
                <span className="shrink-0 font-mono text-[10px] font-semibold text-[#b84a27]">A</span>
                <InlineCompareSideSelect
                  side="A"
                  fallbackLabel={beforeLabel}
                  selectedId={beforeSelectedId}
                  options={compareOptions}
                  onSelectId={onSelectBeforeId}
                />
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {beforeMeta && (
                  <span className="hidden font-mono text-[10px] text-[#8a8880] xl:inline">
                    <RawText>{beforeMeta}</RawText>
                  </span>
                )}
                {onSwapSides && (
                  <button
                    type="button"
                    onClick={onSwapSides}
                    data-compare-swap-btn="true"
                    className="rounded-[5px] border border-black/[0.09] bg-white p-1 text-[#68665f] transition hover:border-black/[0.25] hover:text-[#181715]"
                    title="互换基准 A 与对比 B"
                    aria-label="互换基准 A 与对比 B"
                  >
                    <ArrowLeftRight className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
          )}
          <div
            key="proto-body-before"
            ref={beforeSlotRef}
            className={
              isSlider
                ? 'relative flex h-full w-full items-center justify-center'
                : 'relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#f4f3ef]'
            }
          >
            {beforeSrcDoc ? (
              <div
                className={`relative overflow-hidden ${isDarkHtmlSrcDoc(beforeSrcDoc) ? 'od-proto-surface-dark' : 'od-proto-surface-light'} ${frameRadiusClass}`}
                style={{
                  width: activeMetrics.renderedW,
                  height: activeMetrics.renderedH,
                  opacity: hasMeasuredBox ? 1 : 0,
                }}
              >
                <div
                  className="origin-top-left"
                  style={{
                    width: activeMetrics.virtualW,
                    height: activeMetrics.virtualH,
                    transform: `scale(${activeMetrics.scale})`,
                    pointerEvents: isSlider ? 'none' : 'auto',
                  }}
                >
                  <iframe
                    ref={beforeIframeRef}
                    title={isSlider ? 'version-compare-before' : `split-before-${beforeLabel}`}
                    srcDoc={beforeSrcDoc}
                    sandbox="allow-scripts allow-forms allow-pointer-lock"
                    allow="fullscreen"
                    className={`block h-full w-full border-0 ${isDarkHtmlSrcDoc(beforeSrcDoc) ? 'od-proto-surface-dark' : 'od-proto-surface-light'}`}
                  />
                </div>
              </div>
            ) : (
              <div
                className={
                  isSlider
                    ? `grid place-items-center bg-[#faf9f6] p-6 text-center text-[13px] text-[#8a8880] ${frameRadiusClass}`
                    : 'grid h-full w-full place-items-center bg-[#faf9f6] p-6 text-center text-[12px] text-[#8a8880]'
                }
                style={
                  isSlider
                    ? { width: activeMetrics.renderedW, height: activeMetrics.renderedH }
                    : undefined
                }
              >
                {beforeMissingNotice ? (
                  <RawText>{beforeMissingNotice}</RawText>
                ) : isSlider ? (
                  '基准版本无内容'
                ) : (
                  '基准版本暂无可渲染内容'
                )}
              </div>
            )}
          </div>
        </div>

        {/* Pane B: After */}
        <div
          key="proto-pane-after"
          className={
            isSlider
              ? 'pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-2.5'
              : 'absolute inset-x-0 bottom-0 flex h-1/2 flex-col overflow-hidden border-t border-black/[0.08] md:inset-y-0 md:right-0 md:left-auto md:h-auto md:w-1/2 md:border-t-0 md:border-l'
          }
        >
          {!isSlider && (
            <div
              key="proto-header-after"
              data-split-pane-header="after"
              className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3 py-1.5 text-[11px]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="h-2 w-2 shrink-0 rounded-full bg-[#15803d]" />
                <span className="shrink-0 font-mono text-[10px] font-semibold text-[#15803d]">B</span>
                <InlineCompareSideSelect
                  side="B"
                  fallbackLabel={afterLabel}
                  selectedId={afterSelectedId}
                  options={compareOptions}
                  onSelectId={onSelectAfterId}
                />
              </div>
              {afterMeta && (
                <span className="hidden shrink-0 font-mono text-[10px] text-[#8a8880] xl:inline">
                  <RawText>{afterMeta}</RawText>
                </span>
              )}
            </div>
          )}
          <div
            key="proto-body-after"
            className={
              isSlider
                ? 'relative flex h-full w-full items-center justify-center'
                : 'relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#f4f3ef]'
            }
          >
            {afterSrcDoc ? (
              <div
                ref={afterFrameRef}
                className={`relative overflow-hidden ${isDarkHtmlSrcDoc(afterSrcDoc) ? 'od-proto-surface-dark' : 'od-proto-surface-light'} ${frameRadiusClass}`}
                style={{
                  width: activeMetrics.renderedW,
                  height: activeMetrics.renderedH,
                  opacity: !hasMeasuredBox
                    ? 0
                    : isSlider
                      ? subMode === 'onion'
                        ? opacityPct / 100
                        : subMode === 'flash'
                          ? flashShowing === 'after'
                            ? 1
                            : 0
                          : 1
                      : 1,
                  clipPath:
                    isSlider && subMode === 'curtain'
                      ? `inset(0 0 0 ${renderSplitPct}%)`
                      : undefined,
                  willChange:
                    isSlider && subMode === 'curtain' ? 'clip-path' : undefined,
                }}
              >
                <div
                  className="origin-top-left"
                  style={{
                    width: activeMetrics.virtualW,
                    height: activeMetrics.virtualH,
                    transform: `scale(${activeMetrics.scale})`,
                    pointerEvents: isSlider ? 'none' : 'auto',
                  }}
                >
                  <iframe
                    ref={afterIframeRef}
                    title={isSlider ? 'version-compare-after' : `split-after-${afterLabel}`}
                    srcDoc={afterSrcDoc}
                    sandbox="allow-scripts allow-forms allow-pointer-lock"
                    allow="fullscreen"
                    className={`block h-full w-full border-0 ${isDarkHtmlSrcDoc(afterSrcDoc) ? 'od-proto-surface-dark' : 'od-proto-surface-light'}`}
                  />
                </div>
              </div>
            ) : (
              <div
                ref={afterFrameRef}
                className={
                  isSlider
                    ? `grid place-items-center bg-[#faf9f6] p-6 text-center text-[13px] text-[#8a8880] ${frameRadiusClass}`
                    : 'grid h-full w-full place-items-center bg-[#faf9f6] p-6 text-center text-[12px] text-[#8a8880]'
                }
                style={
                  isSlider
                    ? {
                        width: activeMetrics.renderedW,
                        height: activeMetrics.renderedH,
                        clipPath:
                          subMode === 'curtain' ? `inset(0 0 0 ${renderSplitPct}%)` : undefined,
                        opacity:
                          subMode === 'onion'
                            ? opacityPct / 100
                            : subMode === 'flash'
                              ? flashShowing === 'after'
                                ? 1
                                : 0
                              : 1,
                      }
                    : undefined
                }
              >
                {afterMissingNotice ? (
                  <RawText>{afterMissingNotice}</RawText>
                ) : isSlider ? (
                  '对比版本无内容'
                ) : (
                  '对比版本暂无可渲染内容'
                )}
              </div>
            )}
          </div>
        </div>

        {/* Interactive Curtain / Onion / Flash Overlay + Non-Occluding Scroll Rail */}
        {isSlider && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center p-2.5">
            <div
              className="relative"
              style={{
                width: activeMetrics.renderedW,
                height: activeMetrics.renderedH,
                opacity: hasMeasuredBox ? 1 : 0,
              }}
            >
              <div
                ref={curtainSliderRef}
                role={subMode === 'curtain' ? 'slider' : undefined}
                tabIndex={subMode === 'curtain' || subMode === 'flash' ? 0 : undefined}
                aria-label={
                  subMode === 'curtain' ? '原型卷帘对比滑块位置' : '点击切换原型对比版本'
                }
                aria-valuemin={subMode === 'curtain' ? 2 : undefined}
                aria-valuemax={subMode === 'curtain' ? 98 : undefined}
                aria-valuenow={subMode === 'curtain' ? Math.round(renderSplitPct) : undefined}
                onKeyDown={(e) =>
                  handleCurtainSliderKeyDown(
                    e,
                    subMode,
                    setSplitPct,
                    setFlashShowing,
                    handlePageScroll
                  )
                }
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                onDoubleClick={() => {
                  if (subMode === 'curtain') setSplitPct(50);
                }}
                className={`pointer-events-auto relative h-full w-full select-none overflow-hidden shadow-[0_6px_24px_rgba(24,23,21,0.1)] ring-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#181715]/45 ${
                  viewport === 'desktop'
                    ? 'rounded-[8px] ring-black/[0.1]'
                    : 'rounded-[16px] ring-black/[0.15]'
                } ${
                  subMode === 'curtain'
                    ? 'cursor-ew-resize touch-none'
                    : subMode === 'flash'
                      ? 'cursor-pointer touch-none'
                      : 'cursor-default touch-none'
                }`}
              >
                {subMode === 'curtain' && (
                  <div
                    ref={curtainHandleRef}
                    className="pointer-events-none absolute inset-0 z-20"
                    style={{
                      transform: `translate3d(${renderSplitPct}%, 0, 0)`,
                    }}
                  >
                    <div
                      data-curtain-divider-line="true"
                      className="h-full w-[2px] -translate-x-1/2 bg-[#181715] shadow-[0_0_0_1px_rgba(255,255,255,0.85)]"
                    />
                    <div className="absolute top-1/2 left-0 grid h-8 w-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-black/[0.18] bg-white text-[#181715] shadow-[0_4px_14px_rgba(24,23,21,0.22)]">
                      <GripVertical className="h-3.5 w-3.5" />
                    </div>
                  </div>
                )}
              </div>

              {/* Sleek non-occluding synchronized scroll rail beside frame */}
              {scrollRailVisible && (
                <div
                  ref={scrollRailTrackRef}
                  data-curtain-scroll-rail="true"
                  title="拖动或点击同步滚动对比页面"
                  onPointerDown={(e) => {
                    if (e.pointerType === 'mouse' && e.button !== 0) return;
                    e.stopPropagation();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    railDraggingRef.current = true;
                    const trackRect = e.currentTarget.getBoundingClientRect();
                    railTrackRectRef.current =
                      trackRect.height > 0 ? { top: trackRect.top, height: trackRect.height } : null;
                    const thumb = scrollThumbRef.current;
                    if (thumb && e.target === thumb) {
                      const thumbRect = thumb.getBoundingClientRect();
                      railGrabOffsetRef.current = e.clientY - thumbRect.top;
                    } else {
                      railGrabOffsetRef.current = railThumbMetricsRef.current.thumbH / 2;
                      scrollFromRailClientY(e.clientY, railGrabOffsetRef.current);
                    }
                  }}
                  onPointerMove={(e) => {
                    if (!railDraggingRef.current) return;
                    e.stopPropagation();
                    railPendingClientYRef.current = e.clientY;
                    if (!railDragRafRef.current) {
                      railDragRafRef.current = requestAnimationFrame(() => {
                        railDragRafRef.current = 0;
                        scrollFromRailClientY(
                          railPendingClientYRef.current,
                          railGrabOffsetRef.current
                        );
                      });
                    }
                  }}
                  onPointerUp={(e) => {
                    if (!railDraggingRef.current) return;
                    e.stopPropagation();
                    if (railDragRafRef.current) {
                      cancelAnimationFrame(railDragRafRef.current);
                      railDragRafRef.current = 0;
                      scrollFromRailClientY(
                        railPendingClientYRef.current,
                        railGrabOffsetRef.current
                      );
                    }
                    try {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    } catch {
                      // ignore
                    }
                    railDraggingRef.current = false;
                    railTrackRectRef.current = null;
                  }}
                  onPointerCancel={(e) => {
                    if (!railDraggingRef.current) return;
                    if (railDragRafRef.current) {
                      cancelAnimationFrame(railDragRafRef.current);
                      railDragRafRef.current = 0;
                    }
                    try {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    } catch {
                      // ignore
                    }
                    railDraggingRef.current = false;
                    railTrackRectRef.current = null;
                  }}
                  className="pointer-events-auto absolute top-1.5 bottom-1.5 left-full ml-1.5 w-2.5 touch-none cursor-pointer rounded-full bg-black/[0.06] transition after:absolute after:inset-y-0 after:-inset-x-2.5 after:content-[''] hover:bg-black/[0.11]"
                >
                  <div
                    ref={scrollThumbRef}
                    className="w-full rounded-full bg-[#181715]/45 transition-colors hover:bg-[#181715]/70"
                    style={{ height: 40, willChange: 'transform' }}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {isSlider && (
        <CurtainControlFooter
          subMode={subMode}
          onChangeSubMode={setSubMode}
          splitPct={renderSplitPct}
          splitPctTextRef={footerSplitPctRef}
          opacityPct={opacityPct}
          onChangeOpacityPct={setOpacityPct}
          flashShowing={flashShowing}
          onToggleFlash={() => setFlashShowing((p) => (p === 'before' ? 'after' : 'before'))}
          curtainHint="左右拖动 / 滚轮同步 / 双击复位"
          scrolledDown={scrolledDown}
          onScrollToTop={handleScrollToTop}
        />
      )}
    </div>
  );
});
PrototypeCompareStage.displayName = 'PrototypeCompareStage';

/* ----------------------------------------------------------------------------
   Sketch SVG Renderer + Spatial Overlay Diff Canvas
   ---------------------------------------------------------------------------- */

function resolveSketchLabelFill(
  s: NormalizedSketchItem,
  opts: {
    stroke: string;
    fill: string;
    fillOpacity?: number;
    preserveStyle?: boolean;
    forceLabelColor?: string;
    backdropShapes?: readonly NormalizedSketchItem[];
    shapeIndex?: number;
  }
): string {
  if (opts.forceLabelColor) return opts.forceLabelColor;
  const candidate = s.labelColor || opts.stroke;
  // Compute actual rendered surface luminance — compositing preceding z-order shapes for
  // standalone text, transparent containers, and hachure/translucent fills — so Excalidraw's
  // default bound-text `strokeColor = container.strokeColor` never creates dark-on-dark labels
  // while explicit white/light text overlaid on dark shapes stays crisp and legible.
  const bgLum = computeSketchLabelSurfaceLuminance(s, opts);
  return guardSketchLabelColorContrast(s, candidate, bgLum);
}

function getPolylineTangentAngle(
  pts: Array<[number, number]>,
  at: 'start' | 'end'
): number {
  if (pts.length < 2) return 0;
  if (at === 'end') {
    const end = pts[pts.length - 1];
    for (let i = pts.length - 2; i >= 0; i -= 1) {
      const dx = end[0] - pts[i][0];
      const dy = end[1] - pts[i][1];
      if (Math.hypot(dx, dy) > 0.5) {
        return Math.atan2(dy, dx);
      }
    }
    return 0;
  }
  const start = pts[0];
  for (let i = 1; i < pts.length; i += 1) {
    const dx = start[0] - pts[i][0];
    const dy = start[1] - pts[i][1];
    if (Math.hypot(dx, dy) > 0.5) {
      return Math.atan2(dy, dx);
    }
  }
  return Math.PI;
}

function getPolylineArcMidpoint(pts: Array<[number, number]>): [number, number] {
  if (pts.length === 0) return [0, 0];
  if (pts.length === 1) return pts[0];
  let totalLen = 0;
  const segLens: number[] = [];
  for (let i = 1; i < pts.length; i += 1) {
    const len = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    segLens.push(len);
    totalLen += len;
  }
  if (totalLen <= 0.1) {
    const a = pts[0];
    const b = pts[pts.length - 1];
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  }
  const half = totalLen / 2;
  let acc = 0;
  for (let i = 0; i < segLens.length; i += 1) {
    const len = segLens[i];
    if (acc + len >= half && len > 0) {
      const t = (half - acc) / len;
      const p0 = pts[i];
      const p1 = pts[i + 1];
      return [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t];
    }
    acc += len;
  }
  return pts[pts.length - 1];
}

function renderSketchArrowhead(
  tipX: number,
  tipY: number,
  angle: number,
  headType: string | null | undefined,
  stroke: string,
  opacity: number,
  sw: number,
  key: string
): React.ReactNode {
  if (!headType || headType === 'none') return null;
  const headLen = Math.max(8.5, Math.min(13, sw * 4.5));
  if (headType === 'dot' || headType === 'circle' || headType === 'circle_outline') {
    return (
      <circle
        key={key}
        cx={tipX}
        cy={tipY}
        r={Math.max(3.5, sw * 1.8)}
        fill={headType === 'circle_outline' ? '#ffffff' : stroke}
        fillOpacity={opacity}
        stroke={stroke}
        strokeWidth={sw}
        strokeOpacity={opacity}
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  if (headType === 'bar') {
    const perp = angle + Math.PI / 2;
    const half = headLen * 0.55;
    return (
      <line
        key={key}
        x1={tipX - half * Math.cos(perp)}
        y1={tipY - half * Math.sin(perp)}
        x2={tipX + half * Math.cos(perp)}
        y2={tipY + half * Math.sin(perp)}
        stroke={stroke}
        strokeWidth={sw}
        strokeOpacity={opacity}
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  if (headType === 'diamond' || headType === 'diamond_outline') {
    const midX = tipX - headLen * 0.65 * Math.cos(angle);
    const midY = tipY - headLen * 0.65 * Math.sin(angle);
    const backX = tipX - headLen * 1.3 * Math.cos(angle);
    const backY = tipY - headLen * 1.3 * Math.sin(angle);
    const perp = angle + Math.PI / 2;
    const half = headLen * 0.42;
    const side1X = midX + half * Math.cos(perp);
    const side1Y = midY + half * Math.sin(perp);
    const side2X = midX - half * Math.cos(perp);
    const side2Y = midY - half * Math.sin(perp);
    return (
      <polygon
        key={key}
        points={`${tipX.toFixed(1)},${tipY.toFixed(1)} ${side1X.toFixed(1)},${side1Y.toFixed(1)} ${backX.toFixed(1)},${backY.toFixed(1)} ${side2X.toFixed(1)},${side2Y.toFixed(1)}`}
        fill={headType === 'diamond_outline' ? '#ffffff' : stroke}
        fillOpacity={opacity}
        stroke={stroke}
        strokeWidth={sw}
        strokeOpacity={opacity}
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  const spread = Math.PI / 6.5;
  const ax1 = tipX - headLen * Math.cos(angle - spread);
  const ay1 = tipY - headLen * Math.sin(angle - spread);
  const ax2 = tipX - headLen * Math.cos(angle + spread);
  const ay2 = tipY - headLen * Math.sin(angle + spread);
  if (headType === 'triangle_outline') {
    return (
      <polygon
        key={key}
        points={`${tipX.toFixed(1)},${tipY.toFixed(1)} ${ax1.toFixed(1)},${ay1.toFixed(1)} ${ax2.toFixed(1)},${ay2.toFixed(1)}`}
        fill="#ffffff"
        fillOpacity={opacity}
        stroke={stroke}
        strokeWidth={sw}
        strokeOpacity={opacity}
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  return (
    <polygon
      key={key}
      points={`${tipX.toFixed(1)},${tipY.toFixed(1)} ${ax1.toFixed(1)},${ay1.toFixed(1)} ${ax2.toFixed(1)},${ay2.toFixed(1)}`}
      fill={stroke}
      fillOpacity={opacity}
    />
  );
}

export const SketchSvgPatternDefs: React.FC<{ prefix: string }> = React.memo(({ prefix }) => (
  <defs>
    <pattern
      id={`${prefix}-hachure`}
      width={10}
      height={10}
      patternUnits="userSpaceOnUse"
      patternTransform="rotate(45)"
    >
      <line x1={0} y1={0} x2={0} y2={10} stroke="rgba(24,23,21,0.12)" strokeWidth={1.2} />
    </pattern>
    <pattern
      id={`${prefix}-cross`}
      width={10}
      height={10}
      patternUnits="userSpaceOnUse"
      patternTransform="rotate(45)"
    >
      <line x1={0} y1={0} x2={0} y2={10} stroke="rgba(24,23,21,0.11)" strokeWidth={1.1} />
      <line x1={0} y1={0} x2={10} y2={0} stroke="rgba(24,23,21,0.11)" strokeWidth={1.1} />
    </pattern>
  </defs>
));
SketchSvgPatternDefs.displayName = 'SketchSvgPatternDefs';

export function renderSketchShapeSvg(
  s: NormalizedSketchItem,
  opts: {
    key: string;
    svgPrefix: string;
    stroke: string;
    fill: string;
    fillOpacity?: number;
    strokeOpacity?: number;
    labelOpacity?: number;
    dashed?: boolean;
    strokeWidth?: number;
    forceLabelColor?: string;
    preserveStyle?: boolean;
    textBoxHighlight?: boolean;
    backdropShapes?: readonly NormalizedSketchItem[];
    shapeIndex?: number;
    onHover?: () => void;
    onLeave?: () => void;
  }
) {
  const strokeLower = (opts.stroke || '').trim().toLowerCase();
  const isTransparentStroke = strokeLower === 'transparent' || strokeLower === 'none';
  const effectiveStroke = isTransparentStroke ? 'none' : opts.stroke;
  const sw = opts.strokeWidth ?? (opts.preserveStyle ? s.strokeWidth ?? 1.5 : 1.4);
  const strokeOpacity = opts.strokeOpacity ?? 0.9;
  const labelOpacity = opts.labelOpacity ?? strokeOpacity;
  const dash = opts.dashed
    ? '6 4'
    : s.strokeStyle === 'dotted'
      ? '2 3.5'
      : s.strokeStyle === 'dashed' || s.dashed
        ? '6 4'
        : undefined;
  const groupOpacity =
    s.opacity !== undefined && s.opacity < 1 ? Math.max(0.05, s.opacity) : undefined;
  const rotateTransform =
    s.angle && Math.abs(s.angle) >= 0.005
      ? (() => {
          const { cx, cy } =
            s.kind === 'text'
              ? { cx: s.x + s.w / 2, cy: s.y + s.h / 2 }
              : getSketchItemCenter(s);
          return `rotate(${((s.angle * 180) / Math.PI).toFixed(2)} ${cx} ${cy})`;
        })()
      : undefined;
  const hasVisibleLabel =
    s.kind === 'text' || (s.kind !== 'freedraw' && Boolean(s.rawLabel || s.label));
  const resolvedLabelColor = hasVisibleLabel
    ? resolveSketchLabelFill(s, {
        stroke: opts.stroke,
        fill: opts.fill,
        fillOpacity: opts.fillOpacity,
        preserveStyle: opts.preserveStyle,
        forceLabelColor: opts.forceLabelColor,
        backdropShapes: opts.backdropShapes,
        shapeIndex: opts.shapeIndex,
      })
    : opts.forceLabelColor || s.labelColor || opts.stroke;

  if (s.kind === 'line' || s.kind === 'arrow') {
    const pts: Array<[number, number]> =
      s.points && s.points.length >= 2
        ? s.points
        : [
            [s.x, s.y],
            [s.x2 ?? s.x, s.y2 ?? s.y],
          ];
    const polyStr = pts.map(([px, py]) => `${px},${py}`).join(' ');
    const startPt = pts[0];
    const endPt = pts[pts.length - 1];
    const endHead =
      s.kind === 'arrow' ? (s.endArrowhead === undefined ? 'arrow' : s.endArrowhead) : null;
    const startHead = s.kind === 'arrow' ? s.startArrowhead ?? null : null;
    const [midX, midY] = getPolylineArcMidpoint(pts);
    const arrowText = s.rawLabel || s.label;
    const arrowFontSize = Math.max(10, Math.min(18, s.fontSize ?? 14));
    const arrowLines = arrowText ? wrapSketchLabelLines(arrowText, 240, arrowFontSize, 4) : [];
    const arrowLineH = arrowFontSize * 1.25;

    return (
      <g
        key={opts.key}
        opacity={groupOpacity}
        transform={rotateTransform}
        onMouseEnter={opts.onHover}
        onMouseLeave={opts.onLeave}
      >
        {/* Wide transparent hit target so thin flow arrows are effortless to hover */}
        <polyline
          points={polyStr}
          fill="none"
          stroke="transparent"
          strokeWidth={12}
          vectorEffect="non-scaling-stroke"
        />
        <polyline
          points={polyStr}
          fill="none"
          stroke={effectiveStroke}
          strokeWidth={isTransparentStroke ? 0 : sw + 0.25}
          strokeOpacity={strokeOpacity}
          strokeDasharray={dash}
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        {endHead &&
          !isTransparentStroke &&
          renderSketchArrowhead(
            endPt[0],
            endPt[1],
            getPolylineTangentAngle(pts, 'end'),
            endHead,
            opts.stroke,
            strokeOpacity,
            sw + 0.25,
            `${opts.key}-eh`
          )}
        {startHead &&
          !isTransparentStroke &&
          renderSketchArrowhead(
            startPt[0],
            startPt[1],
            getPolylineTangentAngle(pts, 'start'),
            startHead,
            opts.stroke,
            strokeOpacity,
            sw + 0.25,
            `${opts.key}-sh`
          )}
        {arrowLines.length > 0 && (
          <text
            x={midX}
            y={midY - 6 - (arrowLines.length - 1) * arrowLineH}
            textAnchor="middle"
            fill={resolvedLabelColor}
            fillOpacity={labelOpacity}
            stroke="#fcfbf9"
            strokeWidth={3.2}
            paintOrder="stroke"
            fontSize={arrowFontSize}
            fontFamily="MiSans, PingFang SC, system-ui, sans-serif"
          >
            {arrowLines.map((ln, li) => (
              <tspan key={li} x={midX} dy={li === 0 ? 0 : arrowLineH}>
                {ln}
              </tspan>
            ))}
          </text>
        )}
      </g>
    );
  }

  if (s.kind === 'freedraw') {
    const pts = s.points;
    return (
      <g
        key={opts.key}
        opacity={groupOpacity}
        transform={rotateTransform}
        onMouseEnter={opts.onHover}
        onMouseLeave={opts.onLeave}
      >
        {pts && pts.length >= 2 ? (
          <>
            <polyline
              points={pts.map(([px, py]) => `${px},${py}`).join(' ')}
              fill="none"
              stroke="transparent"
              strokeWidth={12}
              vectorEffect="non-scaling-stroke"
            />
            <polyline
              points={pts.map(([px, py]) => `${px},${py}`).join(' ')}
              fill="none"
              stroke={effectiveStroke}
              strokeWidth={isTransparentStroke ? 0 : sw + 0.4}
              strokeOpacity={strokeOpacity}
              strokeDasharray={dash}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </>
        ) : pts && pts.length === 1 ? (
          <circle
            cx={pts[0][0]}
            cy={pts[0][1]}
            r={Math.max(1.8, sw)}
            fill={effectiveStroke}
            fillOpacity={strokeOpacity}
          />
        ) : (
          <rect
            x={s.x}
            y={s.y}
            width={s.w}
            height={s.h}
            rx={4}
            fill="none"
            stroke={effectiveStroke}
            strokeWidth={isTransparentStroke ? 0 : sw}
            strokeOpacity={strokeOpacity}
            strokeDasharray="4 3"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </g>
    );
  }

  if (s.kind === 'text') {
    const fs = Math.max(9, s.fontSize ?? 20);
    const align = s.textAlign || 'left';
    const textAnchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
    const textX =
      align === 'center'
        ? s.textAnchorX ?? s.x + s.w / 2
        : align === 'right'
          ? s.textAnchorX ?? s.x + s.w
          : s.x;
    const rawLines = (s.rawLabel || s.label).split('\n');
    const lineHeight = fs * 1.25;
    const firstY = s.y + fs * 0.92;
    return (
      <g
        key={opts.key}
        opacity={groupOpacity}
        transform={rotateTransform}
        onMouseEnter={opts.onHover}
        onMouseLeave={opts.onLeave}
      >
        {opts.textBoxHighlight ? (
          <rect
            x={s.x - 3}
            y={s.y - 2}
            width={Math.max(12, s.w + 6)}
            height={Math.max(12, s.h + 4)}
            rx={3}
            fill={opts.fill}
            fillOpacity={opts.fillOpacity ?? 0.25}
            stroke={opts.stroke}
            strokeOpacity={strokeOpacity * 0.85}
            strokeDasharray={dash}
            strokeWidth={1.1}
            vectorEffect="non-scaling-stroke"
          />
        ) : (
          <rect
            x={s.x - 2}
            y={s.y - 2}
            width={Math.max(12, s.w + 4)}
            height={Math.max(12, s.h + 4)}
            fill="transparent"
            stroke="none"
          />
        )}
        <text
          x={textX}
          y={firstY}
          textAnchor={textAnchor}
          fill={resolvedLabelColor}
          fillOpacity={labelOpacity}
          fontSize={fs}
          fontFamily="MiSans, PingFang SC, system-ui, sans-serif"
        >
          {rawLines.map((ln, li) => (
            <tspan key={li} x={textX} dy={li === 0 ? 0 : lineHeight}>
              {ln}
            </tspan>
          ))}
        </text>
      </g>
    );
  }

  const isTransparentFill = opts.fill === 'none' || opts.fillOpacity === 0;
  const isHatchFill =
    !isTransparentFill &&
    Boolean(opts.preserveStyle) &&
    (s.fillStyle === 'hachure' || s.fillStyle === 'cross-hatch');
  const effectiveFillOpacity = isTransparentFill
    ? 0
    : isHatchFill
      ? Math.min(opts.fillOpacity ?? 1, 0.45)
      : opts.fillOpacity ?? 1;
  const hatchPatternId =
    s.fillStyle === 'cross-hatch'
      ? `${opts.svgPrefix}-cross`
      : `${opts.svgPrefix}-hachure`;
  const rx = s.roundness
    ? Math.min(20, Math.round(Math.min(s.w, s.h) * 0.22 * 10) / 10)
    : 0;
  const diamondPts = `${s.x + s.w / 2},${s.y} ${s.x + s.w},${s.y + s.h / 2} ${s.x + s.w / 2},${s.y + s.h} ${s.x},${s.y + s.h / 2}`;

  const shapeEl =
    s.kind === 'ellipse' ? (
      <>
        <ellipse
          cx={s.x + s.w / 2}
          cy={s.y + s.h / 2}
          rx={s.w / 2}
          ry={s.h / 2}
          fill={isTransparentFill ? 'none' : opts.fill}
          fillOpacity={effectiveFillOpacity}
          stroke={effectiveStroke}
          strokeWidth={isTransparentStroke ? 0 : sw}
          strokeOpacity={strokeOpacity}
          strokeDasharray={dash}
          vectorEffect="non-scaling-stroke"
        />
        {isHatchFill && (
          <ellipse
            cx={s.x + s.w / 2}
            cy={s.y + s.h / 2}
            rx={s.w / 2}
            ry={s.h / 2}
            fill={`url(#${hatchPatternId})`}
            stroke="none"
            pointerEvents="none"
          />
        )}
      </>
    ) : s.kind === 'diamond' ? (
      <>
        <polygon
          points={diamondPts}
          fill={isTransparentFill ? 'none' : opts.fill}
          fillOpacity={effectiveFillOpacity}
          stroke={effectiveStroke}
          strokeWidth={isTransparentStroke ? 0 : sw}
          strokeOpacity={strokeOpacity}
          strokeDasharray={dash}
          vectorEffect="non-scaling-stroke"
        />
        {isHatchFill && (
          <polygon
            points={diamondPts}
            fill={`url(#${hatchPatternId})`}
            stroke="none"
            pointerEvents="none"
          />
        )}
      </>
    ) : (
      <>
        <rect
          x={s.x}
          y={s.y}
          width={s.w}
          height={s.h}
          rx={rx}
          fill={isTransparentFill ? 'none' : opts.fill}
          fillOpacity={effectiveFillOpacity}
          stroke={effectiveStroke}
          strokeWidth={isTransparentStroke ? 0 : sw}
          strokeOpacity={strokeOpacity}
          strokeDasharray={dash}
          vectorEffect="non-scaling-stroke"
        />
        {isHatchFill && (
          <rect
            x={s.x}
            y={s.y}
            width={s.w}
            height={s.h}
            rx={rx}
            fill={`url(#${hatchPatternId})`}
            stroke="none"
            pointerEvents="none"
          />
        )}
      </>
    );

  const labelText = s.rawLabel || s.label;
  let labelNode: React.ReactNode = null;
  if (labelText && s.w >= 8 && s.h >= 8) {
    const align = s.textAlign || 'center';
    const vAlign = s.verticalAlign || 'middle';
    // Match Excalidraw's BOUND_TEXT_PADDING (5px) on rectangles so exact auto-grown container
    // heights (N * fontSize * 1.25 + 10, e.g. 35/60/85px) never truncate their final line, while
    // adding gentle corner clearance for spacious rounded top/bottom-aligned note boxes.
    const needsCornerClearance =
      s.kind === 'rect' && Boolean(s.roundness) && vAlign !== 'middle' && s.w >= 160 && s.h >= 60;
    const padX =
      s.kind === 'rect'
        ? needsCornerClearance
          ? 10
          : Math.min(5, Math.max(2, Math.floor(s.w * 0.05)))
        : s.kind === 'ellipse'
          ? Math.min(10, Math.max(3, Math.round(s.w * 0.08)))
          : Math.round(s.w * 0.2);
    const padY =
      s.kind === 'rect'
        ? needsCornerClearance
          ? 8
          : Math.min(5, Math.max(2, Math.floor(s.h * 0.1)))
        : s.kind === 'ellipse'
          ? Math.min(8, Math.max(2, Math.round(s.h * 0.08)))
          : Math.round(s.h * 0.2);
    const innerW = Math.max(8, s.w - padX * 2);
    const innerH = Math.max(8, s.h - padY * 2);
    const baseFont = s.fontSize ?? 20;
    const fs = Math.min(baseFont, Math.max(8, Math.floor(innerH * 0.85)));
    const lineHeight = fs * 1.25;
    const maxLines = Math.max(1, Math.floor((innerH + 1) / lineHeight));
    const wrappedLines = wrapSketchLabelLines(labelText, innerW, fs, maxLines);
    const textAnchor = align === 'left' ? 'start' : align === 'right' ? 'end' : 'middle';
    const textX =
      align === 'left'
        ? s.x + padX
        : align === 'right'
          ? s.x + s.w - padX
          : s.x + s.w / 2;
    const blockH = wrappedLines.length * lineHeight;
    const firstY =
      vAlign === 'top'
        ? s.y + padY + fs * 0.92
        : vAlign === 'bottom'
          ? s.y + s.h - padY - blockH + fs * 0.92
          : s.y + (s.h - blockH) / 2 + fs * 0.96;
    const clipId = `${opts.svgPrefix}-cp-${opts.key.replace(/[^a-zA-Z0-9_-]/g, '')}`;

    labelNode = (
      <>
        <clipPath id={clipId}>
          {s.kind === 'ellipse' ? (
            <ellipse
              cx={s.x + s.w / 2}
              cy={s.y + s.h / 2}
              rx={Math.max(1, s.w / 2 - 1)}
              ry={Math.max(1, s.h / 2 - 1)}
            />
          ) : s.kind === 'diamond' ? (
            <polygon points={diamondPts} />
          ) : (
            <rect
              x={s.x + 1}
              y={s.y + 1}
              width={Math.max(1, s.w - 2)}
              height={Math.max(1, s.h - 2)}
              rx={Math.max(0, rx - 1)}
            />
          )}
        </clipPath>
        <g clipPath={`url(#${clipId})`}>
          <text
            x={textX}
            y={firstY}
            textAnchor={textAnchor}
            fill={resolvedLabelColor}
            fillOpacity={labelOpacity}
            fontSize={fs}
            fontFamily="MiSans, PingFang SC, system-ui, sans-serif"
          >
            {wrappedLines.map((ln, li) => (
              <tspan key={li} x={textX} dy={li === 0 ? 0 : lineHeight}>
                {ln}
              </tspan>
            ))}
          </text>
        </g>
      </>
    );
  }

  return (
    <g
      key={opts.key}
      opacity={groupOpacity}
      transform={rotateTransform}
      onMouseEnter={opts.onHover}
      onMouseLeave={opts.onLeave}
    >
      {shapeEl}
      {labelNode}
    </g>
  );
}

const SKETCH_ZOOM_MIN = 0.5;
const SKETCH_ZOOM_MAX = 3.5;
const SKETCH_ZOOM_STEP = 0.25;

function clampSketchZoom(z: number): number {
  return Math.round(Math.max(SKETCH_ZOOM_MIN, Math.min(SKETCH_ZOOM_MAX, z)) * 100) / 100;
}

const SketchZoomControls: React.FC<{
  zoom: number;
  onChangeZoom: (next: number) => void;
}> = ({ zoom, onChangeZoom }) => {
  const { localizeNode } = useI18n();
  return localizeNode(
  <div
    data-sketch-zoom-controls="true"
    className="inline-flex shrink-0 items-center gap-0.5 rounded-[6px] border border-black/[0.09] bg-[#faf9f6] p-[2px] text-[10.5px]"
  >
    <button
      type="button"
      onClick={() => onChangeZoom(clampSketchZoom(zoom - SKETCH_ZOOM_STEP))}
      disabled={zoom <= SKETCH_ZOOM_MIN}
      aria-label="缩小草图"
      title="缩小草图"
      className="rounded-[3px] p-1 text-[#57554e] transition hover:bg-white hover:text-[#181715] disabled:opacity-35"
    >
      <Minus className="h-3 w-3" />
    </button>
    <span className="w-10 text-center font-mono text-[10.5px] tabular-nums text-[#181715]">
      {Math.round(zoom * 100)}%
    </span>
    <button
      type="button"
      onClick={() => onChangeZoom(clampSketchZoom(zoom + SKETCH_ZOOM_STEP))}
      disabled={zoom >= SKETCH_ZOOM_MAX}
      aria-label="放大草图"
      title="放大草图"
      className="rounded-[3px] p-1 text-[#57554e] transition hover:bg-white hover:text-[#181715] disabled:opacity-35"
    >
      <Plus className="h-3 w-3" />
    </button>
    <button
      type="button"
      onClick={() => onChangeZoom(1)}
      disabled={zoom === 1}
      title="重置缩放至适配画布"
      className="whitespace-nowrap rounded-[3px] px-1.5 py-0.5 text-[10px] font-medium text-[#57554e] transition hover:bg-white hover:text-[#181715] disabled:opacity-40"
    >
      适配
    </button>
  </div>
  );
};

const SketchSingleBoard: React.FC<{
  shapes: NormalizedSketchItem[];
  viewBox: string;
  emptyText?: string;
  zoom?: number;
  onChangeZoom?: React.Dispatch<React.SetStateAction<number>>;
  transparentBg?: boolean;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  onScrollSync?: (scrollLeft: number, scrollTop: number) => void;
}> = React.memo(({
  shapes,
  viewBox,
  emptyText = '空白草图画布（0 元素）',
  zoom = 1,
  onChangeZoom,
  transparentBg = false,
  scrollContainerRef,
  onScrollSync,
}) => {
  const { t } = useI18n();
  const localRef = useRef<HTMLDivElement | null>(null);
  const panRef = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const panRafRef = useRef(0);
  const pendingScrollRef = useRef<{ sl: number; st: number } | null>(null);
  const prevZoomRef = useRef(zoom);
  const [panning, setPanning] = useState(false);
  const svgPrefix = useId().replace(/:/g, '');

  useEffect(() => {
    return () => {
      if (panRafRef.current) {
        cancelAnimationFrame(panRafRef.current);
        panRafRef.current = 0;
      }
    };
  }, []);

  const setContainerRef = (node: HTMLDivElement | null) => {
    localRef.current = node;
    if (scrollContainerRef) {
      (scrollContainerRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
    }
  };

  useIsomorphicLayoutEffect(() => {
    const prevZoom = prevZoomRef.current;
    prevZoomRef.current = zoom;
    const el = localRef.current;
    if (!el || prevZoom === zoom) return;
    if (zoom <= 1) {
      el.scrollLeft = 0;
      el.scrollTop = 0;
    } else if (prevZoom <= 1) {
      el.scrollLeft = Math.max(0, (el.scrollWidth - el.clientWidth) / 2);
      el.scrollTop = Math.max(0, (el.scrollHeight - el.clientHeight) / 2);
    } else {
      const ratio = zoom / prevZoom;
      const cx = el.scrollLeft + el.clientWidth / 2;
      const cy = el.scrollTop + el.clientHeight / 2;
      el.scrollLeft = Math.max(0, cx * ratio - el.clientWidth / 2);
      el.scrollTop = Math.max(0, cy * ratio - el.clientHeight / 2);
    }
  }, [zoom]);

  // Trackpad pinch-to-zoom / Ctrl+Wheel zoom on sketch boards
  useEffect(() => {
    const el = localRef.current;
    if (!el || !onChangeZoom) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (Math.abs(e.deltaY) < 0.25) return;
      e.preventDefault();
      const factor = 1 - Math.max(-0.22, Math.min(0.22, e.deltaY * 0.004));
      onChangeZoom((prev) => clampSketchZoom(prev * factor));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onChangeZoom, shapes.length]);

  if (shapes.length === 0) {
    return (
      <div
        className={`grid h-full w-full place-items-center p-6 text-center text-[12px] text-[#8a8880] ${
          transparentBg ? 'bg-transparent' : 'bg-[#faf9f6]'
        }`}
      >
        {t(emptyText)}
      </div>
    );
  }

  const isZoomedIn = zoom > 1;
  const pctSize = `${Math.round(zoom * 100)}%`;

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!isZoomedIn) return;
    const el = localRef.current;
    if (!el) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    panRef.current = { x: e.clientX, y: e.clientY, sl: el.scrollLeft, st: el.scrollTop };
    setPanning(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panRef.current || !localRef.current) return;
    const dx = e.clientX - panRef.current.x;
    const dy = e.clientY - panRef.current.y;
    pendingScrollRef.current = { sl: panRef.current.sl - dx, st: panRef.current.st - dy };
    if (!panRafRef.current) {
      panRafRef.current = requestAnimationFrame(() => {
        panRafRef.current = 0;
        const pending = pendingScrollRef.current;
        pendingScrollRef.current = null;
        if (!pending || !localRef.current) return;
        localRef.current.scrollLeft = pending.sl;
        localRef.current.scrollTop = pending.st;
      });
    }
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panRef.current) return;
    if (panRafRef.current) {
      cancelAnimationFrame(panRafRef.current);
      panRafRef.current = 0;
    }
    if (pendingScrollRef.current && localRef.current) {
      localRef.current.scrollLeft = pendingScrollRef.current.sl;
      localRef.current.scrollTop = pendingScrollRef.current.st;
    }
    pendingScrollRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    panRef.current = null;
    setPanning(false);
  };

  return (
    <div
      ref={setContainerRef}
      onScroll={(e) => {
        if (onScrollSync) {
          onScrollSync(e.currentTarget.scrollLeft, e.currentTarget.scrollTop);
        }
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      data-sketch-paper-board={transparentBg ? undefined : 'true'}
      className={`thin-scroll relative h-full w-full ${transparentBg ? 'bg-transparent' : 'bg-[#fcfbf9]'} ${
        isZoomedIn
          ? `block overflow-auto ${panning ? 'cursor-grabbing select-none' : 'cursor-grab'}`
          : 'flex items-center justify-center overflow-hidden p-4'
      }`}
      style={
        transparentBg
          ? undefined
          : {
              backgroundImage:
                'radial-gradient(var(--studio-sketch-dot, rgba(24,23,21,0.08)) 1px, transparent 1px)',
              backgroundSize: '18px 18px',
            }
      }
    >
      <div
        className={isZoomedIn ? 'p-4' : 'flex h-full w-full items-center justify-center'}
        style={{ width: pctSize, height: pctSize }}
      >
        <svg
          data-sketch-wireframe-svg="true"
          viewBox={viewBox}
          preserveAspectRatio="xMidYMid meet"
          className="h-full w-full"
        >
          <SketchSvgPatternDefs prefix={svgPrefix} />
          {shapes.map((s, idx) =>
            renderSketchShapeSvg(s, {
              key: `s-${s.key}-${idx}`,
              svgPrefix,
              stroke: s.stroke,
              fill: s.fill,
              fillOpacity: s.fill === 'none' ? 0 : 1,
              strokeOpacity: 0.92,
              strokeWidth: s.strokeWidth ?? 1.5,
              preserveStyle: true,
              backdropShapes: shapes,
              shapeIndex: idx,
            })
          )}
        </svg>
      </div>
    </div>
  );
});
SketchSingleBoard.displayName = 'SketchSingleBoard';

const SketchSpatialOverlaySvg: React.FC<{
  diff: ReturnType<typeof analyzeSketchDiff>;
  showUnchanged: boolean;
  showRemoved: boolean;
  showModified: boolean;
  showAdded: boolean;
  onHoverInfo: (info: string | null) => void;
}> = React.memo(({ diff, showUnchanged, showRemoved, showModified, showAdded, onHoverInfo }) => {
  const { isEn, t, tx } = useI18n();
  const svgPrefix = useId().replace(/:/g, '');
  const renderFullColorContext = diff.identical;

  return (
    <svg
      data-sketch-wireframe-svg="true"
      viewBox={diff.viewBox}
      preserveAspectRatio="xMidYMid meet"
      className="h-full w-full"
    >
      <SketchSvgPatternDefs prefix={svgPrefix} />

      {/* 1. Unchanged Shapes (exact original Z-order preserved; full-color when 0 diff, clean opaque occlusion when diffing) */}
      {showUnchanged &&
        diff.unchanged.map((s, idx) => {
          if (renderFullColorContext) {
            return renderSketchShapeSvg(s, {
              key: `u-${s.key}-${idx}`,
              svgPrefix,
              stroke: s.stroke,
              fill: s.fill,
              fillOpacity: s.fill === 'none' ? 0 : 1,
              strokeOpacity: 0.92,
              strokeWidth: s.strokeWidth ?? 1.5,
              preserveStyle: true,
              backdropShapes: diff.unchanged,
              shapeIndex: idx,
              onHover: () =>
                onHoverInfo(
                  `${tx('未变更：', 'Unchanged: ')}${s.label || t(SKETCH_KIND_LABELS[s.kind])}`
                ),
              onLeave: () => onHoverInfo(null),
            });
          }
          const hasFill = s.kind !== 'text' && s.fill !== 'none';
          const bgLum = hasFill ? parseSketchColorLuminance(s.fill) : null;
          const mutedFill = !hasFill
            ? 'none'
            : bgLum !== null && bgLum < 0.35
              ? '#e6e4de'
              : '#ffffff';
          const mutedFillOpacity = !hasFill
            ? 0
            : s.fillStyle === 'hachure' || s.fillStyle === 'cross-hatch'
              ? 0.55
              : 0.96;
          const isBorderless =
            (s.stroke || '').trim().toLowerCase() === 'transparent' ||
            (s.stroke || '').trim().toLowerCase() === 'none';
          return renderSketchShapeSvg(s, {
            key: `u-${s.key}-${idx}`,
            svgPrefix,
            stroke: isBorderless ? 'transparent' : '#8f8d85',
            fill: mutedFill,
            fillOpacity: mutedFillOpacity,
            strokeOpacity: 0.72,
            labelOpacity: 0.85,
            strokeWidth: Math.max(1, (s.strokeWidth ?? 1.5) * 0.85),
            forceLabelColor: '#5c5a54',
            onHover: () =>
              onHoverInfo(
                `${tx('未变更：', 'Unchanged: ')}${s.label || t(SKETCH_KIND_LABELS[s.kind])}`
              ),
            onLeave: () => onHoverInfo(null),
          });
        })}

      {/* 2. Removed Shapes (vermilion dashed) */}
      {showRemoved &&
        diff.removed.map((s, idx) =>
          renderSketchShapeSvg(s, {
            key: `r-${s.key}-${idx}`,
            svgPrefix,
            stroke: '#dc2626',
            fill: s.kind === 'text' ? '#fee2e2' : s.fill === 'none' ? 'none' : '#fee2e2',
            fillOpacity: s.kind === 'text' ? 0.28 : s.fill === 'none' ? 0 : 0.45,
            strokeOpacity: 0.9,
            dashed: true,
            strokeWidth: 1.8,
            forceLabelColor: '#991b1b',
            textBoxHighlight: true,
            onHover: () =>
              onHoverInfo(
                `${tx('已移除：', 'Removed: ')}${s.label || t(SKETCH_KIND_LABELS[s.kind])} (${s.w}×${s.h})`
              ),
            onLeave: () => onHoverInfo(null),
          })
        )}

      {/* 3. Modified Shapes (faint old ghost + accurate center movement vector + amber new box) */}
      {showModified &&
        diff.modified.map((m, idx) => {
          const { cx: cx1, cy: cy1 } = getSketchItemCenter(m.before);
          const { cx: cx2, cy: cy2 } = getSketchItemCenter(m.after);
          const moved = Math.hypot(cx2 - cx1, cy2 - cy1) > 12;
          const descParts: string[] = [];
          if (m.changeKinds.includes('label')) {
            descParts.push(
              isEn
                ? `Text "${m.before.label || 'empty'}" → "${m.after.label || 'empty'}"`
                : `文案「${m.before.label || '空'}」→「${m.after.label || '空'}」`
            );
          }
          if (m.changeKinds.includes('moved')) {
            descParts.push(
              `${tx('位移', 'Moved')} (${m.dx >= 0 ? '+' : ''}${m.dx}, ${m.dy >= 0 ? '+' : ''}${m.dy})`
            );
          }
          if (m.changeKinds.includes('resized')) {
            descParts.push(`${tx('尺寸', 'Size')} ${m.before.w}×${m.before.h} → ${m.after.w}×${m.after.h}`);
          }
          if (m.changeKinds.includes('path')) {
            descParts.push(tx('路径/方向调整', 'Path/direction adjusted'));
          }
          const info = `${tx('调整：', 'Modified: ')}${descParts.join(' · ')}`;
          return (
            <g key={`m-${m.after.key}-${idx}`}>
              {renderSketchShapeSvg(m.before, {
                key: `mb-${idx}`,
                svgPrefix,
                stroke: '#b45309',
                fill: m.before.kind === 'text' ? '#fef3c7' : m.before.fill === 'none' ? 'none' : '#fef3c7',
                fillOpacity: m.before.kind === 'text' ? 0.1 : m.before.fill === 'none' ? 0 : 0.16,
                strokeOpacity: 0.45,
                dashed: true,
                strokeWidth: 1.2,
                forceLabelColor: '#b45309',
                textBoxHighlight: true,
              })}
              {moved && (
                <line
                  x1={cx1}
                  y1={cy1}
                  x2={cx2}
                  y2={cy2}
                  stroke="#b45309"
                  strokeWidth={1.6}
                  strokeDasharray="4 3"
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {renderSketchShapeSvg(m.after, {
                key: `ma-${idx}`,
                svgPrefix,
                stroke: '#b45309',
                fill: m.after.kind === 'text' ? '#fef3c7' : m.after.fill === 'none' ? 'none' : '#fef3c7',
                fillOpacity: m.after.kind === 'text' ? 0.2 : m.after.fill === 'none' ? 0 : 0.48,
                strokeOpacity: 0.95,
                strokeWidth: 1.8,
                forceLabelColor: '#78350f',
                textBoxHighlight: true,
                onHover: () => onHoverInfo(info),
                onLeave: () => onHoverInfo(null),
              })}
            </g>
          );
        })}

      {/* 4. Added Shapes (emerald solid) */}
      {showAdded &&
        diff.added.map((s, idx) =>
          renderSketchShapeSvg(s, {
            key: `a-${s.key}-${idx}`,
            svgPrefix,
            stroke: '#15803d',
            fill: s.kind === 'text' ? '#dcfce7' : s.fill === 'none' ? 'none' : '#dcfce7',
            fillOpacity: s.kind === 'text' ? 0.24 : s.fill === 'none' ? 0 : 0.52,
            strokeOpacity: 0.95,
            strokeWidth: 1.8,
            forceLabelColor: '#14532d',
            textBoxHighlight: true,
            onHover: () =>
              onHoverInfo(
                `${tx('新增：', 'Added: ')}${s.label || t(SKETCH_KIND_LABELS[s.kind])} (${s.w}×${s.h})`
              ),
            onLeave: () => onHoverInfo(null),
          })
        )}
    </svg>
  );
});
SketchSpatialOverlaySvg.displayName = 'SketchSpatialOverlaySvg';

const SketchSpatialOverlayBoard: React.FC<{
  diff: ReturnType<typeof analyzeSketchDiff>;
  beforeLabel?: string;
  afterLabel?: string;
  compareOptions?: VersionCompareSideOption[];
  beforeSelectedId?: string;
  afterSelectedId?: string;
  onSelectBeforeId?: (id: string) => void;
  onSelectAfterId?: (id: string) => void;
  onSwapSides?: () => void;
}> = ({
  diff,
  beforeLabel = '',
  afterLabel = '',
  compareOptions,
  beforeSelectedId,
  afterSelectedId,
  onSelectBeforeId,
  onSelectAfterId,
  onSwapSides,
}) => {
  const { localizeNode } = useI18n();
  const [showUnchanged, setShowUnchanged] = useState(true);
  const [showAdded, setShowAdded] = useState(true);
  const [showRemoved, setShowRemoved] = useState(true);
  const [showModified, setShowModified] = useState(true);
  const [hoverInfo, setHoverInfo] = useState<string | null>(null);
  const hoverInfoRef = useRef<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const boardScrollRef = useRef<HTMLDivElement | null>(null);
  const panRef = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const panRafRef = useRef(0);
  const pendingScrollRef = useRef<{ sl: number; st: number } | null>(null);
  const prevZoomRef = useRef(zoom);
  const [panning, setPanning] = useState(false);

  useEffect(() => {
    return () => {
      if (panRafRef.current) {
        cancelAnimationFrame(panRafRef.current);
        panRafRef.current = 0;
      }
    };
  }, []);

  const handleHoverInfo = useCallback((info: string | null) => {
    if (panRef.current && info !== null) return;
    if (hoverInfoRef.current === info) return;
    hoverInfoRef.current = info;
    setHoverInfo(info);
  }, []);

  useIsomorphicLayoutEffect(() => {
    const prevZoom = prevZoomRef.current;
    prevZoomRef.current = zoom;
    const el = boardScrollRef.current;
    if (!el || prevZoom === zoom) return;
    if (zoom <= 1) {
      el.scrollLeft = 0;
      el.scrollTop = 0;
    } else if (prevZoom <= 1) {
      el.scrollLeft = Math.max(0, (el.scrollWidth - el.clientWidth) / 2);
      el.scrollTop = Math.max(0, (el.scrollHeight - el.clientHeight) / 2);
    } else {
      const ratio = zoom / prevZoom;
      const cx = el.scrollLeft + el.clientWidth / 2;
      const cy = el.scrollTop + el.clientHeight / 2;
      el.scrollLeft = Math.max(0, cx * ratio - el.clientWidth / 2);
      el.scrollTop = Math.max(0, cy * ratio - el.clientHeight / 2);
    }
  }, [zoom]);

  useEffect(() => {
    const el = boardScrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (Math.abs(e.deltaY) < 0.25) return;
      e.preventDefault();
      const factor = 1 - Math.max(-0.22, Math.min(0.22, e.deltaY * 0.004));
      setZoom((prev) => clampSketchZoom(prev * factor));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [diff.beforeCount, diff.afterCount]);

  const renderCompareHeaderStrip =
    compareOptions && compareOptions.length > 0 && onSelectBeforeId && onSelectAfterId ? (
      <div
        data-overlay-compare-header="true"
        className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3 py-1.5 text-[11px]"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[#181715]">
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#b84a27]" />
          <span className="shrink-0 font-mono text-[10px] font-semibold text-[#b84a27]">A</span>
          <InlineCompareSideSelect
            side="A"
            fallbackLabel={beforeLabel}
            selectedId={beforeSelectedId}
            options={compareOptions}
            onSelectId={onSelectBeforeId}
          />
        </div>
        {onSwapSides && (
          <button
            type="button"
            onClick={onSwapSides}
            data-compare-swap-btn="true"
            className="shrink-0 rounded-[5px] border border-black/[0.09] bg-white p-1 text-[#68665f] transition hover:border-black/[0.25] hover:text-[#181715]"
            title="互换基准 A 与对比 B"
            aria-label="互换基准 A 与对比 B"
          >
            <ArrowLeftRight className="h-3 w-3" />
          </button>
        )}
        <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 text-[#181715]">
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#15803d]" />
          <span className="shrink-0 font-mono text-[10px] font-semibold text-[#15803d]">B</span>
          <InlineCompareSideSelect
            side="B"
            fallbackLabel={afterLabel}
            selectedId={afterSelectedId}
            options={compareOptions}
            onSelectId={onSelectAfterId}
          />
        </div>
      </div>
    ) : null;

  if (diff.beforeCount === 0 && diff.afterCount === 0) {
    return localizeNode(
      <div className="flex h-full w-full flex-col overflow-hidden bg-[#faf9f6]">
        {renderCompareHeaderStrip}
        <div className="grid min-h-0 flex-1 place-items-center p-6 text-center text-[12px] text-[#8a8880]">
          两个草图版本均为空白画布
        </div>
      </div>
    );
  }

  const isZoomedIn = zoom > 1;
  const pctSize = `${Math.round(zoom * 100)}%`;

  const handlePanDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!isZoomedIn) return;
    const el = boardScrollRef.current;
    if (!el) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    panRef.current = { x: e.clientX, y: e.clientY, sl: el.scrollLeft, st: el.scrollTop };
    setPanning(true);
  };

  const handlePanMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panRef.current || !boardScrollRef.current) return;
    pendingScrollRef.current = {
      sl: panRef.current.sl - (e.clientX - panRef.current.x),
      st: panRef.current.st - (e.clientY - panRef.current.y),
    };
    if (!panRafRef.current) {
      panRafRef.current = requestAnimationFrame(() => {
        panRafRef.current = 0;
        const pending = pendingScrollRef.current;
        pendingScrollRef.current = null;
        if (!pending || !boardScrollRef.current) return;
        boardScrollRef.current.scrollLeft = pending.sl;
        boardScrollRef.current.scrollTop = pending.st;
      });
    }
  };

  const handlePanEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panRef.current) return;
    if (panRafRef.current) {
      cancelAnimationFrame(panRafRef.current);
      panRafRef.current = 0;
    }
    if (pendingScrollRef.current && boardScrollRef.current) {
      boardScrollRef.current.scrollLeft = pendingScrollRef.current.sl;
      boardScrollRef.current.scrollTop = pendingScrollRef.current.st;
    }
    pendingScrollRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    panRef.current = null;
    setPanning(false);
  };

  return localizeNode(
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-[#fcfbf9]">
      {renderCompareHeaderStrip}
      {/* Layer Legend, Filter & Zoom Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-white px-3.5 py-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowAdded((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-[5px] border px-2 py-0.5 transition ${
              showAdded
                ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                : 'border-black/[0.08] bg-[#faf9f6] text-[#8a8880]'
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-[#15803d]" />
            <span>新增 ({diff.added.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setShowRemoved((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-[5px] border px-2 py-0.5 transition ${
              showRemoved
                ? 'border-red-300 bg-red-50 text-red-900'
                : 'border-black/[0.08] bg-[#faf9f6] text-[#8a8880]'
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-[#dc2626]" />
            <span>移除 ({diff.removed.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setShowModified((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-[5px] border px-2 py-0.5 transition ${
              showModified
                ? 'border-amber-300 bg-amber-50 text-amber-900'
                : 'border-black/[0.08] bg-[#faf9f6] text-[#8a8880]'
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-[#b45309]" />
            <span>移动 / 调整 ({diff.modified.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setShowUnchanged((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-[5px] border px-2 py-0.5 transition ${
              showUnchanged
                ? 'border-black/[0.14] bg-[#f4f3ef] text-[#3a3935]'
                : 'border-black/[0.08] bg-[#faf9f6] text-[#8a8880]'
            }`}
          >
            <span className="h-2 w-2 rounded-full bg-[#9a9890]" />
            <span>未变更 ({diff.unchanged.length})</span>
          </button>
        </div>

        <div className="flex min-w-0 items-center gap-2">
          {hoverInfo && (
            <span className="hidden max-w-[260px] truncate text-[11px] text-[#68665f] xl:inline">
              <RawText>{hoverInfo}</RawText>
            </span>
          )}
          <InfoTip
            size="xs"
            align="end"
            label="空间叠加说明"
            content="悬停元素查看位置与文案差异；放大后可拖拽平移画布。"
          />
          <SketchZoomControls zoom={zoom} onChangeZoom={setZoom} />
        </div>
      </div>

      {/* Zero-diff clear degradation banner */}
      {diff.identical && diff.unchanged.length > 0 && (
        <div
          data-sketch-zero-diff-notice="true"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3.5 py-1.5 text-[11px] text-[#57554e]"
        >
          <span className="inline-flex items-center gap-1.5">
            <Check className="h-3.5 w-3.5 shrink-0 text-[#15803d]" />
            <span>两个草图版本结构完全一致（0 处差异），当前已按原色清晰展示。</span>
          </span>
        </div>
      )}

      {/* Unified Spatial Diff Drafting Board */}
      <div
        ref={boardScrollRef}
        data-sketch-paper-board="true"
        onPointerDown={handlePanDown}
        onPointerMove={handlePanMove}
        onPointerUp={handlePanEnd}
        onPointerCancel={handlePanEnd}
        className={`thin-scroll relative min-h-0 flex-1 bg-[#fcfbf9] ${
          isZoomedIn
            ? `block overflow-auto ${panning ? 'cursor-grabbing select-none' : 'cursor-grab'}`
            : 'flex items-center justify-center overflow-hidden p-4'
        }`}
        style={{
          backgroundImage:
            'radial-gradient(var(--studio-sketch-dot, rgba(24,23,21,0.08)) 1px, transparent 1px)',
          backgroundSize: '18px 18px',
        }}
      >
        <div
          className={isZoomedIn ? 'p-4' : 'flex h-full w-full items-center justify-center'}
          style={{ width: pctSize, height: pctSize }}
        >
          <SketchSpatialOverlaySvg
            diff={diff}
            showUnchanged={showUnchanged}
            showRemoved={showRemoved}
            showModified={showModified}
            showAdded={showAdded}
            onHoverInfo={handleHoverInfo}
          />
        </div>
      </div>
    </div>
  );
};

/* ----------------------------------------------------------------------------
   Sketch Curtain Slider + Onion Skin + A/B Flash Compare (full parity, 120fps)
   ---------------------------------------------------------------------------- */

const SketchCurtainBoard: React.FC<{
  diff: ReturnType<typeof analyzeSketchDiff>;
  beforeLabel: string;
  afterLabel: string;
  compareOptions?: VersionCompareSideOption[];
  beforeSelectedId?: string;
  afterSelectedId?: string;
  onSelectBeforeId?: (id: string) => void;
  onSelectAfterId?: (id: string) => void;
  onSwapSides?: () => void;
}> = ({
  diff,
  beforeLabel,
  afterLabel,
  compareOptions,
  beforeSelectedId,
  afterSelectedId,
  onSelectBeforeId,
  onSelectAfterId,
  onSwapSides,
}) => {
  const { isEn, localizeNode } = useI18n();
  const isEnRef = useRef(isEn);
  isEnRef.current = isEn;
  const frameRef = useRef<HTMLDivElement>(null);
  const beforeClipRef = useRef<HTMLDivElement>(null);
  const afterClipRef = useRef<HTMLDivElement>(null);
  const beforeZoomLayerRef = useRef<HTMLDivElement>(null);
  const afterZoomLayerRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const headerSplitPctRef = useRef<HTMLSpanElement>(null);
  const footerSplitPctRef = useRef<HTMLSpanElement>(null);

  const [subMode, setSubMode] = useState<CurtainSubMode>('curtain');
  const [splitPct, setSplitPct] = useState(50);
  const [opacityPct, setOpacityPct] = useState(50);
  const [flashShowing, setFlashShowing] = useState<'before' | 'after'>('after');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  zoomRef.current = zoom;
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const panDragRef = useRef<{
    x: number;
    y: number;
    px: number;
    py: number;
    frameW: number;
    frameH: number;
  } | null>(null);
  const panRafRef = useRef(0);
  const pendingPanRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const wheelPanCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [panning, setPanning] = useState(false);
  if (!panDragRef.current && !wheelPanCommitTimerRef.current) {
    panRef.current = pan;
  }
  const spacePanRef = useRef(false);
  const [spacePanHeld, setSpacePanHeld] = useState(false);

  const clampPanWithSize = useCallback(
    (p: { x: number; y: number }, z: number, width: number, height: number) => {
      if (z <= 1) return { x: 0, y: 0 };
      const maxPanX = Math.max(80, width * (z - 1) * 0.65);
      const maxPanY = Math.max(80, height * (z - 1) * 0.65);
      return {
        x: Math.max(-maxPanX, Math.min(maxPanX, p.x)),
        y: Math.max(-maxPanY, Math.min(maxPanY, p.y)),
      };
    },
    []
  );

  const clampPanForZoom = useCallback(
    (p: { x: number; y: number }, z: number) => {
      if (z <= 1) return { x: 0, y: 0 };
      const rect = frameRef.current?.getBoundingClientRect();
      return clampPanWithSize(p, z, rect?.width ?? 600, rect?.height ?? 400);
    },
    [clampPanWithSize]
  );

  const applyPanDirect = useCallback((nextPan: { x: number; y: number }) => {
    panRef.current = nextPan;
    const z = zoomRef.current;
    const transform =
      z === 1 && nextPan.x === 0 && nextPan.y === 0
        ? ''
        : `translate3d(${nextPan.x}px, ${nextPan.y}px, 0) scale(${z})`;
    if (beforeZoomLayerRef.current) {
      beforeZoomLayerRef.current.style.transform = transform;
      beforeZoomLayerRef.current.style.transformOrigin = 'center center';
    }
    if (afterZoomLayerRef.current) {
      afterZoomLayerRef.current.style.transform = transform;
      afterZoomLayerRef.current.style.transformOrigin = 'center center';
    }
  }, []);

  const handleChangeZoom = useCallback(
    (next: number | ((prev: number) => number)) => {
      if (panRafRef.current) {
        cancelAnimationFrame(panRafRef.current);
        panRafRef.current = 0;
      }
      if (wheelPanCommitTimerRef.current) {
        clearTimeout(wheelPanCommitTimerRef.current);
        wheelPanCommitTimerRef.current = null;
      }
      const nextZoom = clampSketchZoom(
        typeof next === 'function' ? next(zoomRef.current) : next
      );
      zoomRef.current = nextZoom;
      const nextPan = clampPanForZoom(panRef.current, nextZoom);
      pendingPanRef.current = nextPan;
      applyPanDirect(nextPan);
      setZoom(nextZoom);
      setPan(nextPan);
    },
    [applyPanDirect, clampPanForZoom]
  );

  // Hold Space while zoomed in Curtain mode to pan with left-drag (ergonomic for mouse users)
  useEffect(() => {
    if (subMode !== 'curtain' || zoom <= 1) {
      spacePanRef.current = false;
      setSpacePanHeld(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (shouldIgnoreFlashSpaceKey(e.target)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        if (!spacePanRef.current) {
          spacePanRef.current = true;
          setSpacePanHeld(true);
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        spacePanRef.current = false;
        setSpacePanHeld(false);
      }
    };
    const onBlur = () => {
      spacePanRef.current = false;
      setSpacePanHeld(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [subMode, zoom]);

  const splitPctRef = useRef(50);
  const draggingRef = useRef(false);
  const dragRectRef = useRef<{ left: number; width: number } | null>(null);
  const dragRafRef = useRef(0);
  const pendingPctRef = useRef(50);
  if (!draggingRef.current) {
    splitPctRef.current = splitPct;
  }
  const renderSplitPct = draggingRef.current ? splitPctRef.current : splitPct;

  useEffect(() => {
    const el = frameRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (draggingRef.current) {
        const r = el.getBoundingClientRect();
        if (r.width > 0) dragRectRef.current = { left: r.left, width: r.width };
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (dragRafRef.current) cancelAnimationFrame(dragRafRef.current);
      if (panRafRef.current) cancelAnimationFrame(panRafRef.current);
      if (wheelPanCommitTimerRef.current) clearTimeout(wheelPanCommitTimerRef.current);
    };
  }, []);

  // Spacebar quick-toggle in Flash mode
  useEffect(() => {
    if (subMode !== 'flash') return;
    const onKey = (e: KeyboardEvent) => {
      if (shouldIgnoreFlashSpaceKey(e.target)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        setFlashShowing((prev) => (prev === 'before' ? 'after' : 'before'));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [subMode]);

  // Pinch-to-zoom (Ctrl/Meta+Wheel) and locked A/B wheel panning while zoomed in
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        if (Math.abs(e.deltaY) < 0.25) return;
        e.preventDefault();
        const factor = 1 - Math.max(-0.22, Math.min(0.22, e.deltaY * 0.004));
        handleChangeZoom((prev) => clampSketchZoom(prev * factor));
        return;
      }
      if (zoomRef.current > 1) {
        e.preventDefault();
        // Allow Shift+Wheel horizontal panning on standard vertical-only mouse wheels
        const dx = e.shiftKey && Math.abs(e.deltaX) < 0.5 ? e.deltaY : e.deltaX;
        const dy = e.shiftKey && Math.abs(e.deltaX) < 0.5 ? 0 : e.deltaY;
        const base = panRafRef.current ? pendingPanRef.current : panRef.current;
        pendingPanRef.current = clampPanForZoom(
          { x: base.x - dx, y: base.y - dy },
          zoomRef.current
        );
        if (!panRafRef.current) {
          panRafRef.current = requestAnimationFrame(() => {
            panRafRef.current = 0;
            applyPanDirect(pendingPanRef.current);
          });
        }
        if (wheelPanCommitTimerRef.current) clearTimeout(wheelPanCommitTimerRef.current);
        wheelPanCommitTimerRef.current = setTimeout(() => {
          wheelPanCommitTimerRef.current = null;
          setPan(panRef.current);
        }, 120);
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [applyPanDirect, handleChangeZoom, clampPanForZoom]);

  const applyPctDirect = useCallback((pct: number) => {
    const clamped = Math.max(2, Math.min(98, pct));
    splitPctRef.current = clamped;
    const rounded = Math.round(clamped);
    if (beforeClipRef.current) {
      beforeClipRef.current.style.clipPath = `inset(0 ${100 - clamped}% 0 0)`;
    }
    if (afterClipRef.current) {
      afterClipRef.current.style.clipPath = `inset(0 0 0 ${clamped}%)`;
    }
    if (handleRef.current) {
      handleRef.current.style.transform = `translate3d(${clamped}%, 0, 0)`;
    }
    if (frameRef.current) {
      frameRef.current.setAttribute('aria-valuenow', String(rounded));
    }
    if (headerSplitPctRef.current) {
      headerSplitPctRef.current.textContent = isEnRef.current
        ? `Curtain ${rounded}%`
        : `卷帘 ${rounded}%`;
    }
    if (footerSplitPctRef.current) {
      footerSplitPctRef.current.textContent = `${rounded}%`;
    }
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const isMiddlePan = e.pointerType === 'mouse' && e.button === 1 && zoom > 1;
    if (e.pointerType === 'mouse' && e.button !== 0 && !isMiddlePan) return;

    // Middle-button drag or Space+Left-drag pans locked A/B layers when zoomed in
    if (isMiddlePan || (subMode === 'curtain' && zoom > 1 && spacePanRef.current)) {
      e.preventDefault();
      if (panRafRef.current) {
        cancelAnimationFrame(panRafRef.current);
        panRafRef.current = 0;
        applyPanDirect(pendingPanRef.current);
      }
      if (wheelPanCommitTimerRef.current) {
        clearTimeout(wheelPanCommitTimerRef.current);
        wheelPanCommitTimerRef.current = null;
      }
      e.currentTarget.setPointerCapture(e.pointerId);
      const rect = frameRef.current?.getBoundingClientRect();
      panDragRef.current = {
        x: e.clientX,
        y: e.clientY,
        px: panRef.current.x,
        py: panRef.current.y,
        frameW: rect?.width ?? 600,
        frameH: rect?.height ?? 400,
      };
      if (beforeZoomLayerRef.current) beforeZoomLayerRef.current.style.willChange = 'transform';
      if (afterZoomLayerRef.current) afterZoomLayerRef.current.style.willChange = 'transform';
      setPanning(true);
      return;
    }

    if (subMode === 'flash') {
      setFlashShowing((prev) => (prev === 'before' ? 'after' : 'before'));
      return;
    }
    if (subMode === 'onion') {
      if (zoom <= 1) return;
      if (panRafRef.current) {
        cancelAnimationFrame(panRafRef.current);
        panRafRef.current = 0;
        applyPanDirect(pendingPanRef.current);
      }
      if (wheelPanCommitTimerRef.current) {
        clearTimeout(wheelPanCommitTimerRef.current);
        wheelPanCommitTimerRef.current = null;
      }
      e.currentTarget.setPointerCapture(e.pointerId);
      const rect = frameRef.current?.getBoundingClientRect();
      panDragRef.current = {
        x: e.clientX,
        y: e.clientY,
        px: panRef.current.x,
        py: panRef.current.y,
        frameW: rect?.width ?? 600,
        frameH: rect?.height ?? 400,
      };
      if (beforeZoomLayerRef.current) beforeZoomLayerRef.current.style.willChange = 'transform';
      if (afterZoomLayerRef.current) afterZoomLayerRef.current.style.willChange = 'transform';
      setPanning(true);
      return;
    }
    if (subMode !== 'curtain') return;
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRectRef.current = { left: rect.left, width: rect.width };
    draggingRef.current = true;
    if (handleRef.current) handleRef.current.style.willChange = 'transform';
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    pendingPctRef.current = pct;
    applyPctDirect(pct);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panDragRef.current) {
      const drag = panDragRef.current;
      const nx = drag.px + (e.clientX - drag.x);
      const ny = drag.py + (e.clientY - drag.y);
      pendingPanRef.current = clampPanWithSize(
        { x: nx, y: ny },
        zoomRef.current,
        drag.frameW,
        drag.frameH
      );
      if (!panRafRef.current) {
        panRafRef.current = requestAnimationFrame(() => {
          panRafRef.current = 0;
          applyPanDirect(pendingPanRef.current);
        });
      }
      return;
    }
    if (!draggingRef.current || subMode !== 'curtain') return;
    const rect = dragRectRef.current;
    if (!rect || rect.width <= 0) return;
    pendingPctRef.current = ((e.clientX - rect.left) / rect.width) * 100;
    if (!dragRafRef.current) {
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = 0;
        applyPctDirect(pendingPctRef.current);
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panDragRef.current) {
      if (panRafRef.current) {
        cancelAnimationFrame(panRafRef.current);
        panRafRef.current = 0;
        applyPanDirect(pendingPanRef.current);
      }
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (beforeZoomLayerRef.current) beforeZoomLayerRef.current.style.willChange = '';
      if (afterZoomLayerRef.current) afterZoomLayerRef.current.style.willChange = '';
      panDragRef.current = null;
      setPan(panRef.current);
      setPanning(false);
      return;
    }
    if (!draggingRef.current) return;
    if (dragRafRef.current) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = 0;
      applyPctDirect(pendingPctRef.current);
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if pointer already released
    }
    draggingRef.current = false;
    dragRectRef.current = null;
    if (handleRef.current) handleRef.current.style.willChange = '';
    setSplitPct(splitPctRef.current);
  };

  const renderPan =
    panDragRef.current || wheelPanCommitTimerRef.current || panRafRef.current
      ? panRef.current
      : pan;
  const zoomTransformStyle: React.CSSProperties | undefined =
    zoom === 1 && renderPan.x === 0 && renderPan.y === 0
      ? undefined
      : {
          transform: `translate3d(${renderPan.x}px, ${renderPan.y}px, 0) scale(${zoom})`,
          transformOrigin: 'center center',
        };

  return localizeNode(
    <div className="flex h-full w-full flex-col overflow-hidden bg-[#f4f3ef]">
      <CurtainHeaderStrip
        subMode={subMode}
        beforeLabel={beforeLabel}
        afterLabel={afterLabel}
        splitPct={renderSplitPct}
        splitPctTextRef={headerSplitPctRef}
        opacityPct={opacityPct}
        flashShowing={flashShowing}
        onSelectFlashLayer={setFlashShowing}
        compareOptions={compareOptions}
        beforeSelectedId={beforeSelectedId}
        afterSelectedId={afterSelectedId}
        onSelectBeforeId={onSelectBeforeId}
        onSelectAfterId={onSelectAfterId}
        onSwapSides={onSwapSides}
      />

      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3">
        <div
          ref={frameRef}
          role={subMode === 'curtain' ? 'slider' : undefined}
          tabIndex={subMode === 'curtain' || subMode === 'flash' ? 0 : undefined}
          aria-label={subMode === 'curtain' ? '草图卷帘对比滑块位置' : '点击切换草图对比版本'}
          aria-valuemin={subMode === 'curtain' ? 2 : undefined}
          aria-valuemax={subMode === 'curtain' ? 98 : undefined}
          aria-valuenow={subMode === 'curtain' ? Math.round(renderSplitPct) : undefined}
          onKeyDown={(e) => handleCurtainSliderKeyDown(e, subMode, setSplitPct, setFlashShowing)}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onDoubleClick={() => {
            if (subMode === 'curtain') setSplitPct(50);
          }}
          data-sketch-paper-board="true"
          className={`relative h-full w-full select-none overflow-hidden rounded-[8px] border border-black/[0.1] bg-[#fcfbf9] shadow-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-[#181715]/40 ${
            panning
              ? 'cursor-grabbing touch-none'
              : subMode === 'curtain'
                ? spacePanHeld && zoom > 1
                  ? 'cursor-grab touch-none'
                  : 'cursor-ew-resize touch-none'
                : subMode === 'flash'
                  ? 'cursor-pointer'
                  : zoom > 1
                    ? 'cursor-grab touch-none'
                    : 'cursor-default'
          }`}
          style={{
            backgroundImage:
              'radial-gradient(var(--studio-sketch-dot, rgba(24,23,21,0.08)) 1px, transparent 1px)',
            backgroundSize: '18px 18px',
          }}
        >
          <div
            ref={beforeClipRef}
            className="pointer-events-none absolute inset-0"
            style={
              subMode === 'curtain'
                ? {
                    clipPath: `inset(0 ${100 - renderSplitPct}% 0 0)`,
                    willChange: 'clip-path',
                  }
                : subMode === 'onion'
                  ? { opacity: (100 - opacityPct) / 100 }
                  : { opacity: flashShowing === 'before' ? 1 : 0 }
            }
          >
            <div ref={beforeZoomLayerRef} className="h-full w-full" style={zoomTransformStyle}>
              <SketchSingleBoard
                shapes={diff.beforeShapes}
                viewBox={diff.viewBox}
                emptyText="基准草图为空"
                transparentBg
              />
            </div>
          </div>
          <div
            ref={afterClipRef}
            className="pointer-events-none absolute inset-0"
            style={
              subMode === 'curtain'
                ? {
                    clipPath: `inset(0 0 0 ${renderSplitPct}%)`,
                    willChange: 'clip-path',
                  }
                : subMode === 'onion'
                  ? { opacity: opacityPct / 100 }
                  : { opacity: flashShowing === 'after' ? 1 : 0 }
            }
          >
            <div ref={afterZoomLayerRef} className="h-full w-full" style={zoomTransformStyle}>
              <SketchSingleBoard
                shapes={diff.afterShapes}
                viewBox={diff.viewBox}
                emptyText="对比草图为空"
                transparentBg
              />
            </div>
          </div>

          {subMode === 'curtain' && (
            <div
              ref={handleRef}
              className="pointer-events-none absolute inset-0 z-20"
              style={{ transform: `translate3d(${renderSplitPct}%, 0, 0)` }}
            >
              <div
                data-sketch-curtain-line="true"
                className="h-full w-[2px] -translate-x-1/2 bg-[#181715] shadow-[0_0_0_1px_rgba(255,255,255,0.85)]"
              />
              <div className="absolute top-1/2 left-0 grid h-8 w-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-black/[0.18] bg-white text-[#181715] shadow-[0_4px_14px_rgba(24,23,21,0.22)]">
                <GripVertical className="h-3.5 w-3.5" />
              </div>
            </div>
          )}
        </div>
      </div>

      <CurtainControlFooter
        subMode={subMode}
        onChangeSubMode={setSubMode}
        splitPct={renderSplitPct}
        splitPctTextRef={footerSplitPctRef}
        opacityPct={opacityPct}
        onChangeOpacityPct={setOpacityPct}
        flashShowing={flashShowing}
        onToggleFlash={() => setFlashShowing((p) => (p === 'before' ? 'after' : 'before'))}
        curtainHint="左右拖动 / 方向键微调 / 放大后双指、Shift+滚轮或按住空格拖拽平移 / 双击复位"
        extraSlot={<SketchZoomControls zoom={zoom} onChangeZoom={handleChangeZoom} />}
      />
    </div>
  );
};

/* ----------------------------------------------------------------------------
   Designer-Friendly Semantic Change Summary View
   ---------------------------------------------------------------------------- */

const SemanticSummaryView: React.FC<{
  kind: 'prototype' | 'sketch';
  beforeContent: string;
  afterContent: string;
  beforeLabel: string;
  afterLabel: string;
  precomputedSketchDiff?: ReturnType<typeof analyzeSketchDiff> | null;
}> = React.memo(({
  kind,
  beforeContent,
  afterContent,
  beforeLabel,
  afterLabel,
  precomputedSketchDiff,
}) => {
  const { isEn, t, tx, localizeNode } = useI18n();
  const [showAllModified, setShowAllModified] = useState(false);
  const [showAllAdded, setShowAllAdded] = useState(false);
  const [showAllRemoved, setShowAllRemoved] = useState(false);

  useEffect(() => {
    setShowAllModified(false);
    setShowAllAdded(false);
    setShowAllRemoved(false);
  }, [beforeContent, afterContent]);

  const protoDiff = useMemo(
    () => (kind === 'prototype' ? analyzePrototypeDiff(beforeContent, afterContent) : null),
    [kind, beforeContent, afterContent]
  );
  const sketchDiff = useMemo(
    () =>
      kind === 'sketch'
        ? precomputedSketchDiff ?? analyzeSketchDiff(beforeContent, afterContent)
        : null,
    [kind, precomputedSketchDiff, beforeContent, afterContent]
  );

  const sortedSketchModified = useMemo(() => {
    if (!sketchDiff) return [];
    return [...sketchDiff.modified].sort((a, b) => {
      const aLabeled = Number(Boolean(a.after.label.trim() || a.before.label.trim()));
      const bLabeled = Number(Boolean(b.after.label.trim() || b.before.label.trim()));
      return bLabeled - aLabeled;
    });
  }, [sketchDiff]);

  const sortedSketchAdded = useMemo(
    () => (sketchDiff ? sortSketchItemsLabeledFirst(sketchDiff.added) : []),
    [sketchDiff]
  );

  const sortedSketchRemoved = useMemo(
    () => (sketchDiff ? sortSketchItemsLabeledFirst(sketchDiff.removed) : []),
    [sketchDiff]
  );

  if (kind === 'sketch' && sketchDiff) {
    const visibleModified = showAllModified
      ? sortedSketchModified
      : sortedSketchModified.slice(0, 24);
    const visibleAdded = showAllAdded ? sortedSketchAdded : sortedSketchAdded.slice(0, 20);
    const visibleRemoved = showAllRemoved ? sortedSketchRemoved : sortedSketchRemoved.slice(0, 20);

    return localizeNode(
      <div className="thin-scroll h-full overflow-y-auto bg-[#fcfbf9] p-5">
        <div className="mx-auto max-w-[820px] space-y-5">
          {/* Header Banner */}
          <div className="rounded-[9px] border border-black/[0.08] bg-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-[#3a3935]">
                <span className="font-medium text-[#181715]">
                  <RawText>{beforeLabel}</RawText>
                </span>
                <ArrowRight className="h-3.5 w-3.5 text-[#8a8880]" />
                <span className="font-medium text-[#181715]">
                  <RawText>{afterLabel}</RawText>
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {sketchDiff.summaryHighlights.map((h, i) => (
                  <span
                    key={i}
                    className="rounded-[5px] bg-[#f4f3ef] px-2 py-0.5 text-[11px] font-medium text-[#181715]"
                  >
                    <RawText>{t(h)}</RawText>
                  </span>
                ))}
              </div>
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-2.5">
                <div className="text-[10.5px] text-[#8a8880]">元素总数</div>
                <div className="mt-1 font-mono text-[15px] font-medium tabular-nums text-[#181715]">
                  {sketchDiff.beforeCount} → {sketchDiff.afterCount}
                </div>
              </div>
              <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-2.5">
                <div className="text-[10.5px] text-[#8a8880]">新增元素</div>
                <div className="mt-1 font-mono text-[15px] font-medium tabular-nums text-[#15803d]">
                  +{sketchDiff.added.length}
                </div>
              </div>
              <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-2.5">
                <div className="text-[10.5px] text-[#8a8880]">移除元素</div>
                <div className="mt-1 font-mono text-[15px] font-medium tabular-nums text-[#dc2626]">
                  -{sketchDiff.removed.length}
                </div>
              </div>
              <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-2.5">
                <div className="text-[10.5px] text-[#8a8880]">位置 / 文案调整</div>
                <div className="mt-1 font-mono text-[15px] font-medium tabular-nums text-[#b45309]">
                  {sketchDiff.modified.length}
                </div>
              </div>
            </div>
          </div>

          {sketchDiff.identical ? (
            <div className="rounded-[9px] border border-dashed border-black/[0.1] bg-white p-8 text-center text-[12.5px] text-[#68665f]">
              两个草图快照的线框结构与元素标注完全一致。
            </div>
          ) : (
            <div className="space-y-4">
              {sortedSketchModified.length > 0 && (
                <section className="rounded-[9px] border border-black/[0.08] bg-white p-4">
                  <h3 className="text-[12.5px] font-medium text-[#181715]">
                    位置、尺寸与文案调整 ({sortedSketchModified.length})
                  </h3>
                  <div className="mt-2.5 divide-y divide-black/[0.06]">
                    {visibleModified.map((m, idx) => (
                      <div key={idx} className="flex flex-wrap items-center justify-between gap-2 py-2 text-[12px]">
                        <div className="min-w-0 flex-1">
                          {m.changeKinds.includes('label') ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[#8a8880] line-through">
                                {m.before.label ? <RawText>{m.before.label}</RawText> : tx('（无文案）', '(No text)')}
                              </span>
                              <MoveRight className="h-3 w-3 text-[#b45309]" />
                              <span className="font-medium text-[#181715]">
                                {m.after.label ? <RawText>{m.after.label}</RawText> : tx('（无文案）', '(No text)')}
                              </span>
                            </div>
                          ) : (
                            <span className="font-medium text-[#181715]">
                              {m.after.label ? (
                                <RawText>{m.after.label}</RawText>
                              ) : isEn ? (
                                `Untitled ${t(SKETCH_KIND_LABELS[m.after.kind])}`
                              ) : (
                                `未命名${SKETCH_KIND_LABELS[m.after.kind]}`
                              )}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums text-[#68665f]">
                          {m.changeKinds.includes('moved') && (
                            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-900">
                              {tx('位移', 'Moved')} {m.dx >= 0 ? `+${m.dx}` : m.dx}, {m.dy >= 0 ? `+${m.dy}` : m.dy}
                            </span>
                          )}
                          {m.changeKinds.includes('resized') && (
                            <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5">
                              {m.before.w}×{m.before.h} → {m.after.w}×{m.after.h}
                            </span>
                          )}
                          {m.changeKinds.includes('path') && (
                            <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-900">
                              路径/方向调整
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                  {sortedSketchModified.length > 24 && (
                    <button
                      type="button"
                      onClick={() => setShowAllModified((v) => !v)}
                      className="mt-2.5 w-full rounded-[6px] border border-black/[0.08] bg-[#faf9f6] py-1.5 text-[11px] font-medium text-[#57554e] transition hover:border-black/[0.2] hover:text-[#181715]"
                    >
                      {showAllModified
                        ? '收起部分调整项'
                        : `展开全部 (${sortedSketchModified.length} 项)`}
                    </button>
                  )}
                </section>
              )}

              {(sortedSketchAdded.length > 0 || sortedSketchRemoved.length > 0) && (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <section className="rounded-[9px] border border-black/[0.08] bg-white p-4">
                    <h3 className="text-[12.5px] font-medium text-[#15803d]">
                      新增草图元素 ({sortedSketchAdded.length})
                    </h3>
                    {sortedSketchAdded.length === 0 ? (
                      <p className="mt-2 text-[11.5px] text-[#8a8880]">无新增元素</p>
                    ) : (
                      <>
                        <ul className="mt-2 space-y-1.5 text-[12px]">
                          {visibleAdded.map((s, i) => (
                            <li
                              key={`${s.key}-${i}`}
                              className="flex items-center justify-between gap-2 rounded-[6px] bg-emerald-50/60 px-2.5 py-1.5"
                            >
                              <span
                                className={`truncate ${
                                  s.label ? 'font-medium text-[#14532d]' : 'text-[#14532d]/70'
                                }`}
                              >
                                {s.label ? (
                                  <RawText>{s.label}</RawText>
                                ) : isEn ? (
                                  `Untitled ${t(SKETCH_KIND_LABELS[s.kind])}`
                                ) : (
                                  `未命名${SKETCH_KIND_LABELS[s.kind]}`
                                )}
                              </span>
                              <span className="shrink-0 font-mono text-[10px] text-emerald-800/80">
                                {s.w}×{s.h}
                              </span>
                            </li>
                          ))}
                        </ul>
                        {sortedSketchAdded.length > 20 && (
                          <button
                            type="button"
                            onClick={() => setShowAllAdded((v) => !v)}
                            className="mt-2.5 w-full rounded-[6px] border border-emerald-200/80 bg-emerald-50/40 py-1.5 text-[11px] font-medium text-[#15803d] transition hover:bg-emerald-50"
                          >
                            {showAllAdded
                              ? '收起列表'
                              : `展开全部 (${sortedSketchAdded.length} 项)`}
                          </button>
                        )}
                      </>
                    )}
                  </section>

                  <section className="rounded-[9px] border border-black/[0.08] bg-white p-4">
                    <h3 className="text-[12.5px] font-medium text-[#dc2626]">
                      移除草图元素 ({sortedSketchRemoved.length})
                    </h3>
                    {sortedSketchRemoved.length === 0 ? (
                      <p className="mt-2 text-[11.5px] text-[#8a8880]">无移除元素</p>
                    ) : (
                      <>
                        <ul className="mt-2 space-y-1.5 text-[12px]">
                          {visibleRemoved.map((s, i) => (
                            <li
                              key={`${s.key}-${i}`}
                              className="flex items-center justify-between gap-2 rounded-[6px] bg-red-50/60 px-2.5 py-1.5"
                            >
                              <span
                                className={`truncate line-through ${
                                  s.label ? 'font-medium text-[#991b1b]' : 'text-[#991b1b]/70'
                                }`}
                              >
                                {s.label ? (
                                  <RawText>{s.label}</RawText>
                                ) : isEn ? (
                                  `Untitled ${t(SKETCH_KIND_LABELS[s.kind])}`
                                ) : (
                                  `未命名${SKETCH_KIND_LABELS[s.kind]}`
                                )}
                              </span>
                              <span className="shrink-0 font-mono text-[10px] text-red-800/80">
                                {s.w}×{s.h}
                              </span>
                            </li>
                          ))}
                        </ul>
                        {sortedSketchRemoved.length > 20 && (
                          <button
                            type="button"
                            onClick={() => setShowAllRemoved((v) => !v)}
                            className="mt-2.5 w-full rounded-[6px] border border-red-200/80 bg-red-50/40 py-1.5 text-[11px] font-medium text-[#dc2626] transition hover:bg-red-50"
                          >
                            {showAllRemoved
                              ? '收起列表'
                              : `展开全部 (${sortedSketchRemoved.length} 项)`}
                          </button>
                        )}
                      </>
                    )}
                  </section>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (!protoDiff) return null;

  const totalTokenChanges = protoDiff.tokens.totalChanges;
  const totalPaletteChanges = protoDiff.palette.totalAdded + protoDiff.palette.totalRemoved;

  return localizeNode(
    <div className="thin-scroll h-full overflow-y-auto bg-[#fcfbf9] p-5">
      <div className="mx-auto max-w-[840px] space-y-5">
        {/* Top Overview Card */}
        <div className="rounded-[9px] border border-black/[0.08] bg-white p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-[#3a3935]">
              <span className="font-medium text-[#181715]">
                <RawText>{beforeLabel}</RawText>
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-[#8a8880]" />
              <span className="font-medium text-[#181715]">
                <RawText>{afterLabel}</RawText>
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {protoDiff.summaryHighlights.map((h, i) => (
                <span
                  key={i}
                  className="rounded-[5px] bg-[#f4f3ef] px-2 py-0.5 text-[11px] font-medium text-[#181715]"
                >
                  <RawText>{t(h)}</RawText>
                </span>
              ))}
            </div>
          </div>

          <div className="mt-3.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-2.5">
              <div className="text-[10.5px] text-[#8a8880]">文件体积</div>
              <div className="mt-1 font-mono text-[13.5px] font-medium tabular-nums text-[#181715]">
                {formatByteSize(protoDiff.structure.bytesBefore)} →{' '}
                {formatByteSize(protoDiff.structure.bytesAfter)}
              </div>
              <div className="mt-0.5 font-mono text-[10px] tabular-nums text-[#68665f]">
                {protoDiff.structure.bytesDelta === 0
                  ? '无变化'
                  : protoDiff.structure.bytesDelta > 0
                    ? `+${formatByteSize(protoDiff.structure.bytesDelta)}`
                    : `-${formatByteSize(Math.abs(protoDiff.structure.bytesDelta))}`}
              </div>
            </div>

            <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-2.5">
              <div className="text-[10.5px] text-[#8a8880]">设计变量与色板</div>
              <div className="mt-1 font-mono text-[13.5px] font-medium tabular-nums text-[#181715]">
                {totalTokenChanges + totalPaletteChanges} 处
              </div>
              <div className="mt-0.5 text-[10px] text-[#68665f]">
                {isEn
                  ? `Vars ${totalTokenChanges} · Colors ${totalPaletteChanges}`
                  : `变量 ${totalTokenChanges} · 色值 ${totalPaletteChanges}`}
              </div>
            </div>

            <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-2.5">
              <div className="text-[10.5px] text-[#8a8880]">页面可见文案</div>
              <div className="mt-1 font-mono text-[13.5px] font-medium tabular-nums text-[#181715]">
                {protoDiff.copy.totalChanges} 处
              </div>
              <div className="mt-0.5 text-[10px] text-[#68665f]">
                {isEn
                  ? `Mod ${protoDiff.copy.modifiedCount} · +${protoDiff.copy.addedCount} · -${protoDiff.copy.removedCount}`
                  : `改 ${protoDiff.copy.modifiedCount} · 增 ${protoDiff.copy.addedCount} · 删 ${protoDiff.copy.removedCount}`}
              </div>
            </div>

            <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-2.5">
              <div className="text-[10.5px] text-[#8a8880]">界面质感自检 (P0)</div>
              <div
                className={`mt-1 font-mono text-[13.5px] font-medium tabular-nums ${
                  protoDiff.craft.afterP0 < protoDiff.craft.beforeP0
                    ? 'text-[#15803d]'
                    : protoDiff.craft.afterP0 > protoDiff.craft.beforeP0
                      ? 'text-[#b84a27]'
                      : 'text-[#181715]'
                }`}
              >
                {protoDiff.craft.beforeP0} → {protoDiff.craft.afterP0}
              </div>
              <div className="mt-0.5 text-[10px] text-[#68665f]">
                P1: {protoDiff.craft.beforeP1} → {protoDiff.craft.afterP1}
              </div>
            </div>
          </div>
        </div>

        {protoDiff.identical ? (
          <div className="rounded-[9px] border border-dashed border-black/[0.1] bg-white p-8 text-center text-[12.5px] text-[#68665f]">
            两个原型版本的源码与渲染结果完全一致。
          </div>
        ) : (
          <>
            {/* Palette & CSS Custom Properties Diff */}
            {(totalTokenChanges > 0 ||
              protoDiff.palette.added.length > 0 ||
              protoDiff.palette.removed.length > 0) && (
              <section className="rounded-[9px] border border-black/[0.08] bg-white p-4">
                <h3 className="text-[12.5px] font-medium text-[#181715]">配色与设计变量变化</h3>

                {(protoDiff.palette.added.length > 0 || protoDiff.palette.removed.length > 0) && (
                  <div className="mt-3 flex flex-wrap gap-4 border-b border-black/[0.06] pb-3 text-[11px]">
                    {protoDiff.palette.added.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[#15803d]">新增色值</div>
                        <div className="flex flex-wrap gap-1.5">
                          {protoDiff.palette.added.map((hex) => (
                            <span
                              key={hex}
                              className="inline-flex items-center gap-1.5 rounded-[5px] border border-black/[0.1] bg-[#faf9f6] p-[2px] pr-1.5 font-mono text-[10.5px] text-[#181715]"
                            >
                              <span
                                className="h-3 w-3 rounded-[2px] border border-black/25 ring-1 ring-inset ring-black/10"
                                style={{ backgroundColor: hex }}
                              />
                              {hex}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {protoDiff.palette.removed.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[#dc2626]">移除色值</div>
                        <div className="flex flex-wrap gap-1.5">
                          {protoDiff.palette.removed.map((hex) => (
                            <span
                              key={hex}
                              className="inline-flex items-center gap-1.5 rounded-[5px] border border-black/[0.1] bg-[#faf9f6] p-[2px] pr-1.5 font-mono text-[10.5px] text-[#68665f] line-through"
                            >
                              <span
                                className="h-3 w-3 rounded-[2px] border border-black/25 ring-1 ring-inset ring-black/10"
                                style={{ backgroundColor: hex }}
                              />
                              {hex}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {totalTokenChanges > 0 && (
                  <div className="mt-2.5 divide-y divide-black/[0.05] text-[11.5px]">
                    {protoDiff.tokens.changed.map((t) => (
                      <div
                        key={t.name}
                        className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                      >
                        <span className="font-mono font-medium text-[#181715]">{t.name}</span>
                        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                          <span className="inline-flex items-center gap-1 rounded bg-red-50 px-1.5 py-0.5 text-red-900">
                            {t.isColor && (
                              <span
                                className="h-2.5 w-2.5 rounded-[2px] border border-black/25 ring-1 ring-inset ring-black/10"
                                style={{ backgroundColor: t.before }}
                              />
                            )}
                            {t.before}
                          </span>
                          <ArrowRight className="h-3 w-3 text-[#8a8880]" />
                          <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-900">
                            {t.isColor && (
                              <span
                                className="h-2.5 w-2.5 rounded-[2px] border border-black/25 ring-1 ring-inset ring-black/10"
                                style={{ backgroundColor: t.after }}
                              />
                            )}
                            {t.after}
                          </span>
                        </div>
                      </div>
                    ))}
                    {protoDiff.tokens.added.map((t) => (
                      <div
                        key={`add-${t.name}`}
                        className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                      >
                        <span className="font-mono text-[#15803d]">+ {t.name}</span>
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 font-mono text-[11px] text-emerald-900">
                          {t.isColor && (
                            <span
                              className="h-2.5 w-2.5 rounded-[2px] border border-black/25 ring-1 ring-inset ring-black/10"
                              style={{ backgroundColor: t.value }}
                            />
                          )}
                          {t.value}
                        </span>
                      </div>
                    ))}
                    {protoDiff.tokens.removed.map((t) => (
                      <div
                        key={`rem-${t.name}`}
                        className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                      >
                        <span className="font-mono text-[#dc2626] line-through">- {t.name}</span>
                        <span className="inline-flex items-center gap-1 rounded bg-red-50 px-1.5 py-0.5 font-mono text-[11px] text-red-900 line-through">
                          {t.isColor && (
                            <span
                              className="h-2.5 w-2.5 rounded-[2px] border border-black/25 ring-1 ring-inset ring-black/10"
                              style={{ backgroundColor: t.value }}
                            />
                          )}
                          {t.value}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Visible Copy & UI Text Changes */}
            {protoDiff.copy.totalChanges > 0 && (
              <section className="rounded-[9px] border border-black/[0.08] bg-white p-4">
                <h3 className="text-[12.5px] font-medium text-[#181715]">
                  可见文案与界面标签变化 ({protoDiff.copy.totalChanges})
                </h3>
                <div className="mt-2.5 space-y-2 text-[12px]">
                  {protoDiff.copy.modified.map((c, idx) => (
                    <div
                      key={`mod-${idx}`}
                      className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-2.5"
                    >
                      <span className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-[#57554e]">
                        {t(c.role)} · {tx('修改', 'Modified')}
                      </span>
                      <div className="mt-1.5 space-y-1">
                        <div className="text-[#8a8880] line-through">
                          <RawText>{c.before}</RawText>
                        </div>
                        <div className="font-medium text-[#181715]">
                          <RawText>{c.after}</RawText>
                        </div>
                      </div>
                    </div>
                  ))}
                  {protoDiff.copy.added.map((c, idx) => (
                    <div
                      key={`add-${idx}`}
                      className="flex items-start gap-2 rounded-[7px] border border-emerald-200/70 bg-emerald-50/50 px-2.5 py-2"
                    >
                      <span className="mt-0.5 shrink-0 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-900">
                        + {t(c.role)}
                      </span>
                      <span className="text-[#14532d]">
                        <RawText>{c.text}</RawText>
                      </span>
                    </div>
                  ))}
                  {protoDiff.copy.removed.map((c, idx) => (
                    <div
                      key={`rem-${idx}`}
                      className="flex items-start gap-2 rounded-[7px] border border-red-200/70 bg-red-50/50 px-2.5 py-2"
                    >
                      <span className="mt-0.5 shrink-0 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-900">
                        - {t(c.role)}
                      </span>
                      <span className="text-[#991b1b] line-through">
                        <RawText>{c.text}</RawText>
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Native View States & Cross-Page Navigation Links Diff */}
            {(protoDiff.viewStates.before.length > 0 ||
              protoDiff.viewStates.after.length > 0 ||
              protoDiff.viewStates.hasJsHookBefore ||
              protoDiff.viewStates.hasJsHookAfter ||
              protoDiff.navLinks.before.length > 0 ||
              protoDiff.navLinks.after.length > 0) && (
              <section
                data-version-summary-states-nav="true"
                className="rounded-[9px] border border-black/[0.08] bg-white p-4"
              >
                <h3 className="text-[12.5px] font-medium text-[#181715]">原生业务态与跨页跳转</h3>
                <div className="mt-2.5 grid grid-cols-1 gap-3 md:grid-cols-2">
                  {(protoDiff.viewStates.before.length > 0 ||
                    protoDiff.viewStates.after.length > 0 ||
                    protoDiff.viewStates.hasJsHookBefore ||
                    protoDiff.viewStates.hasJsHookAfter) && (
                    <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-3">
                      <div className="flex items-center justify-between gap-2 text-[11px] text-[#68665f]">
                        <span>声明式视图态槽位</span>
                        {(protoDiff.viewStates.hasJsHookBefore ||
                          protoDiff.viewStates.hasJsHookAfter) && (
                          <span className="font-mono text-[10px] text-[#57554e]">
                            {protoDiff.viewStates.hasJsHookBefore === protoDiff.viewStates.hasJsHookAfter
                              ? '含 JS 状态钩子'
                              : protoDiff.viewStates.hasJsHookAfter
                                ? '+ JS 状态钩子'
                                : '- JS 状态钩子'}
                          </span>
                        )}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                        {protoDiff.viewStates.before.length === 0 &&
                        protoDiff.viewStates.after.length === 0 ? (
                          <span className="inline-flex items-center rounded-[5px] border border-black/[0.08] bg-white px-2 py-0.5 text-[#57554e]">
                            由脚本钩子动态接管 4 态切换
                          </span>
                        ) : (
                          (
                            [
                              ['populated', '正常态'],
                              ['empty', '空态'],
                              ['loading', '加载态'],
                              ['error', '异常态'],
                            ] as const
                          ).map(([st, label]) => {
                            const inBefore = protoDiff.viewStates.before.includes(st);
                            const inAfter = protoDiff.viewStates.after.includes(st);
                            if (!inBefore && !inAfter) return null;
                            const cls =
                              !inBefore && inAfter
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-900 font-medium'
                                : inBefore && !inAfter
                                  ? 'border-red-200 bg-red-50 text-red-900 line-through'
                                  : 'border-black/[0.08] bg-white text-[#3a3935]';
                            return (
                              <span
                                key={st}
                                className={`inline-flex items-center gap-1 rounded-[5px] border px-2 py-0.5 ${cls}`}
                              >
                                {!inBefore && inAfter ? '+ ' : inBefore && !inAfter ? '- ' : ''}
                                {label}
                              </span>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}

                  {(protoDiff.navLinks.before.length > 0 || protoDiff.navLinks.after.length > 0) && (
                    <div className="rounded-[7px] border border-black/[0.06] bg-[#faf9f6] p-3">
                      <div className="flex items-center justify-between gap-2 text-[11px] text-[#68665f]">
                        <span className="inline-flex items-center gap-1">
                          <Link2 className="h-3 w-3" />
                          <span>跨页跳转目标</span>
                        </span>
                        <span className="font-mono text-[10px] tabular-nums text-[#8a8880]">
                          {protoDiff.navLinks.before.length} → {protoDiff.navLinks.after.length}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5 font-mono text-[10.5px]">
                        {protoDiff.navLinks.added.map((fp) => (
                          <span
                            key={`nav-add-${fp}`}
                            className="rounded-[5px] border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-emerald-900"
                          >
                            + {fp}
                          </span>
                        ))}
                        {protoDiff.navLinks.removed.map((fp) => (
                          <span
                            key={`nav-rem-${fp}`}
                            className="rounded-[5px] border border-red-200 bg-red-50 px-1.5 py-0.5 text-red-900 line-through"
                          >
                            - {fp}
                          </span>
                        ))}
                        {protoDiff.navLinks.after
                          .filter((fp) => protoDiff.navLinks.before.includes(fp))
                          .map((fp) => (
                            <span
                              key={`nav-keep-${fp}`}
                              className="rounded-[5px] border border-black/[0.08] bg-white px-1.5 py-0.5 text-[#57554e]"
                            >
                              {fp}
                            </span>
                          ))}
                      </div>
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* Structure & Craft Audit Delta */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <section className="rounded-[9px] border border-black/[0.08] bg-white p-4">
                <h3 className="text-[12.5px] font-medium text-[#181715]">结构与交互指标</h3>
                <div className="mt-2.5 divide-y divide-black/[0.05] text-[12px]">
                  {[
                    ['语义区块', protoDiff.structure.sectionsBefore, protoDiff.structure.sectionsAfter],
                    ['交互按钮', protoDiff.structure.buttonsBefore, protoDiff.structure.buttonsAfter],
                    ['表单控件', protoDiff.structure.inputsBefore, protoDiff.structure.inputsAfter],
                    ['矢量图标 (SVG)', protoDiff.structure.svgsBefore, protoDiff.structure.svgsAfter],
                    ['响应式断点 (@media)', protoDiff.structure.mediaQueriesBefore, protoDiff.structure.mediaQueriesAfter],
                    ['CSS 规则块', protoDiff.structure.cssRulesBefore, protoDiff.structure.cssRulesAfter],
                  ].map(([label, aVal, bVal]) => {
                    const delta = Number(bVal) - Number(aVal);
                    return (
                      <div key={String(label)} className="flex items-center justify-between py-1.5">
                        <span className="text-[#68665f]">{label}</span>
                        <div className="flex items-center gap-2 font-mono text-[11.5px] tabular-nums">
                          <span className="text-[#181715]">
                            {aVal} → {bVal}
                          </span>
                          {delta !== 0 && (
                            <span
                              className={`rounded px-1 py-px text-[10px] ${
                                delta > 0
                                  ? 'bg-emerald-50 text-emerald-800'
                                  : 'bg-red-50 text-red-800'
                              }`}
                            >
                              {delta > 0 ? `+${delta}` : delta}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  <div className="flex items-center justify-between py-1.5">
                    <span className="text-[#68665f]">交互脚本 (&lt;script&gt;)</span>
                    <span className="text-[11.5px] font-medium text-[#181715]">
                      {protoDiff.structure.scriptChanged ? '已修改' : '未改动'}
                    </span>
                  </div>
                </div>
              </section>

              <section className="rounded-[9px] border border-black/[0.08] bg-white p-4">
                <h3 className="text-[12.5px] font-medium text-[#181715]">界面质感自检对比</h3>
                {protoDiff.craft.fixed.length === 0 &&
                protoDiff.craft.introduced.length === 0 &&
                protoDiff.craft.updated.length === 0 ? (
                  <p className="mt-2.5 text-[12px] leading-relaxed text-[#68665f]">
                    {protoDiff.craft.afterP0 === 0 && protoDiff.craft.afterP1 === 0
                      ? '两个版本均已通过全部界面质感自检，无 P0/P1 告警。'
                      : `质感自检结果未发生变化（当前 P0: ${protoDiff.craft.afterP0}，P1: ${protoDiff.craft.afterP1}）。`}
                  </p>
                ) : (
                  <div className="mt-2.5 space-y-2 text-[11.5px]">
                    {protoDiff.craft.fixed.map((f) => (
                      <div
                        key={`fix-${f.id}`}
                        className="flex items-start gap-1.5 rounded-[6px] bg-emerald-50/70 px-2.5 py-1.5 text-emerald-900"
                      >
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#15803d]" />
                        <span>
                          {tx('已消除', 'Resolved')} [{f.severity}] <RawText>{t(f.title)}</RawText>
                        </span>
                      </div>
                    ))}
                    {protoDiff.craft.updated.map((u) => {
                      const higherIsBetter =
                        u.id === 'cjk-tight-display-leading' || u.id === 'cjk-negative-tracking';
                      const metricImproved =
                        u.beforeMetric !== undefined &&
                        u.afterMetric !== undefined &&
                        (higherIsBetter
                          ? u.afterMetric > u.beforeMetric
                          : u.afterMetric < u.beforeMetric);
                      const countImproved = u.afterCount < u.beforeCount;
                      return (
                        <div
                          key={`upd-${u.id}`}
                          className="rounded-[6px] border border-amber-200/70 bg-amber-50/60 px-2.5 py-1.5 text-amber-950"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5 font-medium">
                            <span>
                              {tx('指标变化', 'Metric Delta')} [{u.severity}]{' '}
                              <RawText>{t(u.title)}</RawText>
                            </span>
                            {u.beforeMetric !== undefined && u.afterMetric !== undefined ? (
                              <span
                                className={`rounded px-1.5 py-px font-mono text-[10.5px] tabular-nums ${
                                  metricImproved
                                    ? 'bg-emerald-100 text-emerald-900'
                                    : 'bg-amber-100 text-amber-950'
                                }`}
                              >
                                {u.beforeMetric} → {u.afterMetric}
                              </span>
                            ) : u.beforeCount !== u.afterCount ? (
                              <span
                                className={`rounded px-1.5 py-px font-mono text-[10.5px] tabular-nums ${
                                  countImproved
                                    ? 'bg-emerald-100 text-emerald-900'
                                    : 'bg-amber-100 text-amber-950'
                                }`}
                              >
                                {isEn ? `${u.beforeCount} → ${u.afterCount}` : `${u.beforeCount} → ${u.afterCount} 处`}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 text-[11px] text-amber-900/85">
                            <RawText>{t(u.afterMessage)}</RawText>
                          </div>
                        </div>
                      );
                    })}
                    {protoDiff.craft.introduced.map((f) => (
                      <div
                        key={`new-${f.id}`}
                        className="flex items-start gap-1.5 rounded-[6px] bg-red-50/70 px-2.5 py-1.5 text-red-900"
                      >
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#b84a27]" />
                        <span>
                          {tx('新增', 'Introduced')} [{f.severity}] <RawText>{t(f.title)}</RawText>
                          {tx('：', ': ')}
                          <RawText>{t(f.message)}</RawText>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </>
        )}
      </div>
    </div>
  );
});
SemanticSummaryView.displayName = 'SemanticSummaryView';

/* ----------------------------------------------------------------------------
   Real LCS Hunk Code Diff View (Unified & Split + Intra-line Token Highlights)
   ---------------------------------------------------------------------------- */

interface AnnotatedUnifiedLine {
  line: DiffLine;
  inlineSegments?: InlineDiffSegment[];
}

interface AnnotatedSplitRow {
  left: {
    num: number | null;
    text: string;
    kind: 'same' | 'del' | 'empty';
    inlineSegments?: InlineDiffSegment[];
  };
  right: {
    num: number | null;
    text: string;
    kind: 'same' | 'add' | 'empty';
    inlineSegments?: InlineDiffSegment[];
  };
}

function buildAnnotatedHunkRows(
  hunk: DiffHunk,
  changesOnly: boolean
): { unified: AnnotatedUnifiedLine[]; split: AnnotatedSplitRow[] } {
  const unified: AnnotatedUnifiedLine[] = [];
  const split: AnnotatedSplitRow[] = [];
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.kind === 'same') {
      if (!changesOnly) {
        unified.push({ line });
        split.push({
          left: { num: line.oldLine, text: line.text, kind: 'same' },
          right: { num: line.newLine, text: line.text, kind: 'same' },
        });
      }
      i += 1;
      continue;
    }

    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].kind === 'del') {
      dels.push(lines[i]);
      i += 1;
    }
    while (i < lines.length && lines[i].kind === 'add') {
      adds.push(lines[i]);
      i += 1;
    }

    const pairCount = Math.min(dels.length, adds.length);
    const delSegments: Array<InlineDiffSegment[] | undefined> = new Array(dels.length);
    const addSegments: Array<InlineDiffSegment[] | undefined> = new Array(adds.length);
    for (let k = 0; k < pairCount; k += 1) {
      const inline = computeInlineTokenDiff(dels[k].text, adds[k].text);
      if (inline) {
        delSegments[k] = inline.before;
        addSegments[k] = inline.after;
      }
    }

    for (let k = 0; k < dels.length; k += 1) {
      unified.push({ line: dels[k], inlineSegments: delSegments[k] });
    }
    for (let k = 0; k < adds.length; k += 1) {
      unified.push({ line: adds[k], inlineSegments: addSegments[k] });
    }

    const max = Math.max(dels.length, adds.length);
    for (let k = 0; k < max; k += 1) {
      const d = dels[k];
      const a = adds[k];
      split.push({
        left: d
          ? { num: d.oldLine, text: d.text, kind: 'del', inlineSegments: delSegments[k] }
          : { num: null, text: '', kind: 'empty' },
        right: a
          ? { num: a.newLine, text: a.text, kind: 'add', inlineSegments: addSegments[k] }
          : { num: null, text: '', kind: 'empty' },
      });
    }
  }

  return { unified, split };
}

function renderInlineHighlightedText(
  text: string,
  segments: InlineDiffSegment[] | undefined,
  kind: 'same' | 'del' | 'add' | 'empty'
): React.ReactNode {
  if (!segments || (kind !== 'del' && kind !== 'add')) return text;
  const highlightClass =
    kind === 'del'
      ? 'rounded-[2px] bg-red-500/35 text-red-50'
      : 'rounded-[2px] bg-emerald-500/35 text-emerald-50';
  return segments.map((seg, idx) =>
    seg.changed ? (
      <span key={idx} data-inline-diff={kind} className={highlightClass}>
        {seg.text}
      </span>
    ) : (
      <React.Fragment key={idx}>{seg.text}</React.Fragment>
    )
  );
}

const CodeDiffView: React.FC<{
  kind: 'prototype' | 'sketch';
  beforeContent: string;
  afterContent: string;
  beforeLabel: string;
  afterLabel: string;
  precomputedSketchDiff?: ReturnType<typeof analyzeSketchDiff> | null;
}> = React.memo(({ kind, beforeContent, afterContent, beforeLabel, afterLabel, precomputedSketchDiff }) => {
  const { locale, isEn, localizeNode } = useI18n();
  const [layout, setLayout] = useState<'unified' | 'split'>('unified');
  const [changesOnly, setChangesOnly] = useState(false);
  const [showAllHunks, setShowAllHunks] = useState(false);
  const [copiedSide, setCopiedSide] = useState<'before' | 'after' | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setShowAllHunks(false);
  }, [beforeContent, afterContent]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const sketchManifestPair = useMemo(() => {
    if (kind !== 'sketch') return null;
    const resolved = precomputedSketchDiff ?? analyzeSketchDiff(beforeContent, afterContent);
    return formatSketchDiffReadablePair(resolved, locale);
  }, [kind, precomputedSketchDiff, beforeContent, afterContent, locale]);

  const beforeText = kind === 'sketch' ? sketchManifestPair?.beforeText ?? '' : beforeContent || '';
  const afterText = kind === 'sketch' ? sketchManifestPair?.afterText ?? '' : afterContent || '';

  const diff = useMemo(() => computeLineDiff(beforeText, afterText, { contextLines: 3 }), [
    beforeText,
    afterText,
  ]);

  const MAX_INITIAL_LINES = 320;
  const totalHunkLines = useMemo(
    () => diff.hunks.reduce((sum, h) => sum + h.lines.length, 0),
    [diff.hunks]
  );
  const visibleHunks = useMemo(() => {
    if (showAllHunks || totalHunkLines <= MAX_INITIAL_LINES) return diff.hunks;
    const out: DiffHunk[] = [];
    let budget = MAX_INITIAL_LINES;
    for (const h of diff.hunks) {
      if (budget <= 0) break;
      if (h.lines.length <= budget) {
        out.push(h);
        budget -= h.lines.length;
      } else {
        out.push({ ...h, lines: h.lines.slice(0, budget) });
        budget = 0;
      }
    }
    return out;
  }, [diff.hunks, showAllHunks, totalHunkLines]);

  const annotatedHunks = useMemo(
    () => visibleHunks.map((hunk) => ({ hunk, ...buildAnnotatedHunkRows(hunk, changesOnly) })),
    [visibleHunks, changesOnly]
  );

  const handleCopy = (side: 'before' | 'after') => {
    const raw = side === 'before' ? beforeContent : afterContent;
    void copyTextToClipboard(raw || '');
    setCopiedSide(side);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedSide(null);
    }, 1600);
  };

  return localizeNode(
    <div
      data-studio-dark-zone="true"
      className="flex h-full flex-col overflow-hidden bg-[#181715] text-[#ebe9e3]"
    >
      {/* Code Diff Header Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#22211e] px-3.5 py-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="font-mono text-[#d6d3cb]">
            {kind === 'sketch' ? '草图结构 Diff' : '源码 Diff'}
          </span>
          <span className="font-mono tabular-nums text-emerald-400">+{diff.addedCount}</span>
          <span className="font-mono tabular-nums text-red-400">-{diff.removedCount}</span>
          <span className="text-[#8e8c84]">· {diff.hunks.length} 处改动区块</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex gap-0.5 rounded-[6px] bg-white/10 p-[2px]">
            <button
              type="button"
              onClick={() => setLayout('unified')}
              className={`rounded-[4px] px-2 py-0.5 text-[10.5px] transition ${
                layout === 'unified' ? 'bg-white text-[#181715] font-medium' : 'text-[#c9c6be] hover:text-white'
              }`}
            >
              统一
            </button>
            <button
              type="button"
              onClick={() => setLayout('split')}
              className={`rounded-[4px] px-2 py-0.5 text-[10.5px] transition ${
                layout === 'split' ? 'bg-white text-[#181715] font-medium' : 'text-[#c9c6be] hover:text-white'
              }`}
            >
              双栏
            </button>
          </div>

          <button
            type="button"
            onClick={() => setChangesOnly((v) => !v)}
            className={`rounded-[5px] border px-2 py-0.5 text-[10.5px] transition ${
              changesOnly
                ? 'border-white/30 bg-white/15 text-white'
                : 'border-white/10 text-[#b8b5ad] hover:text-white'
            }`}
          >
            {changesOnly ? '仅看变更' : '含上下文'}
          </button>

          <button
            type="button"
            onClick={() => handleCopy('before')}
            data-i18n-raw="true"
            className="inline-flex items-center gap-1 whitespace-nowrap rounded-[5px] border border-transparent bg-white/10 px-2 py-0.5 text-[10.5px] text-[#d6d3cb] hover:bg-white/15"
            title={isEn ? `Copy Base A source (${beforeLabel})` : `复制基准源码 (${beforeLabel})`}
          >
            {copiedSide === 'before' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            <span>{isEn ? 'Copy A' : '复制 A'}</span>
          </button>
          <button
            type="button"
            onClick={() => handleCopy('after')}
            data-i18n-raw="true"
            className="inline-flex items-center gap-1 whitespace-nowrap rounded-[5px] border border-transparent bg-white/10 px-2 py-0.5 text-[10.5px] text-[#d6d3cb] hover:bg-white/15"
            title={isEn ? `Copy Compare B source (${afterLabel})` : `复制对比源码 (${afterLabel})`}
          >
            {copiedSide === 'after' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            <span>{isEn ? 'Copy B' : '复制 B'}</span>
          </button>
        </div>
      </div>

      {/* Hunks Body */}
      <div className="thin-scroll min-h-0 flex-1 overflow-auto font-mono text-[11px] leading-[1.6]">
        {diff.identical ? (
          <div className="grid h-full place-items-center p-8 text-[#a5a299]">
            两个版本的{kind === 'sketch' ? '结构清单' : '源代码'}完全一致
          </div>
        ) : (
          <div
            className={`divide-y divide-white/[0.06] ${
              layout === 'unified' ? 'w-max min-w-full' : 'w-full'
            }`}
          >
            {annotatedHunks.map(({ hunk, unified, split }, hIdx) => (
              <div
                key={hIdx}
                className="[content-visibility:auto] [contain-intrinsic-size:auto_220px]"
              >
                <div className="bg-[#252420] px-3 py-1 text-[10.5px] text-[#9b9890]">
                  @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
                  {hunk.skippedBefore > 0 && (
                    <span className="ml-2 opacity-75">（上方省略 {hunk.skippedBefore} 行未改动）</span>
                  )}
                </div>

                {layout === 'unified' ? (
                  <div data-i18n-raw="true">
                    {unified.map(({ line, inlineSegments }, lIdx) => (
                      <div
                        key={lIdx}
                        className={`flex whitespace-pre ${
                          line.kind === 'add'
                            ? 'bg-emerald-950/65 text-emerald-200'
                            : line.kind === 'del'
                              ? 'bg-red-950/65 text-red-200'
                              : 'text-[#c9c6be]'
                        }`}
                      >
                        <span className="w-11 shrink-0 select-none border-r border-white/[0.06] pr-2 text-right text-[10px] tabular-nums text-[#7b7870]">
                          {line.oldLine ?? ''}
                        </span>
                        <span className="w-11 shrink-0 select-none border-r border-white/[0.06] pr-2 text-right text-[10px] tabular-nums text-[#7b7870]">
                          {line.newLine ?? ''}
                        </span>
                        <span className="w-5 shrink-0 select-none text-center">
                          {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
                        </span>
                        <span className="flex-1 pr-4">
                          {renderInlineHighlightedText(line.text, inlineSegments, line.kind)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div data-i18n-raw="true">
                    {split.map((row, rIdx) => (
                      <div key={rIdx} className="grid grid-cols-2 divide-x divide-white/[0.08]">
                        <div
                          className={`flex min-w-0 ${
                            row.left.kind === 'del'
                              ? 'bg-red-950/65 text-red-200'
                              : row.left.kind === 'empty'
                                ? 'bg-white/[0.02]'
                                : 'text-[#c9c6be]'
                          }`}
                        >
                          <span className="w-10 shrink-0 select-none border-r border-white/[0.06] pr-1.5 text-right text-[10px] tabular-nums text-[#7b7870]">
                            {row.left.num ?? ''}
                          </span>
                          <span className="min-w-0 flex-1 whitespace-pre-wrap break-all px-2">
                            {renderInlineHighlightedText(
                              row.left.text,
                              row.left.inlineSegments,
                              row.left.kind
                            )}
                          </span>
                        </div>
                        <div
                          className={`flex min-w-0 ${
                            row.right.kind === 'add'
                              ? 'bg-emerald-950/65 text-emerald-200'
                              : row.right.kind === 'empty'
                                ? 'bg-white/[0.02]'
                                : 'text-[#c9c6be]'
                          }`}
                        >
                          <span className="w-10 shrink-0 select-none border-r border-white/[0.06] pr-1.5 text-right text-[10px] tabular-nums text-[#7b7870]">
                            {row.right.num ?? ''}
                          </span>
                          <span className="min-w-0 flex-1 whitespace-pre-wrap break-all px-2">
                            {renderInlineHighlightedText(
                              row.right.text,
                              row.right.inlineSegments,
                              row.right.kind
                            )}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {!showAllHunks && totalHunkLines > MAX_INITIAL_LINES && (
              <div className="bg-[#22211e] p-3 text-center">
                <button
                  type="button"
                  onClick={() => setShowAllHunks(true)}
                  className="rounded-[6px] border border-white/15 bg-white/10 px-3 py-1 font-sans text-[11.5px] text-[#ebe9e3] transition hover:bg-white/15"
                >
                  展开其余 {totalHunkLines - MAX_INITIAL_LINES} 行差异
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
CodeDiffView.displayName = 'CodeDiffView';

/* ----------------------------------------------------------------------------
   Main VersionVisualStage Component
   ---------------------------------------------------------------------------- */

const VERSION_PREVIEW_STATES: ReadonlyArray<{ id: PrototypeViewState; label: string }> = [
  { id: 'populated', label: '正常' },
  { id: 'empty', label: '空态' },
  { id: 'loading', label: '加载' },
  { id: 'error', label: '异常' },
];

const VERSION_THEME_POLARITIES: ReadonlyArray<{
  id: ThemePolarity;
  label: string;
  title: string;
}> = [
  { id: 'auto', label: '跟随', title: '跟随当前设计规范默认明暗' },
  { id: 'light', label: '浅色', title: '预览浅色主题' },
  { id: 'dark', label: '深色', title: '预览深色主题' },
];

export interface VersionVisualStageProps {
  kind: 'prototype' | 'sketch';
  viewMode: VersionStageViewMode;
  viewport: VersionViewportPreset;
  syncScroll: boolean;
  beforeLabel: string;
  beforeMeta?: string;
  beforeContent: string;
  beforeFilePath?: string;
  beforeResourceLock?: Record<string, string>;
  beforeMissingNotice?: string;
  afterLabel: string;
  afterMeta?: string;
  afterContent: string;
  afterFilePath?: string;
  afterResourceLock?: Record<string, string>;
  afterMissingNotice?: string;
  inspectedContent: string;
  inspectedLabel: string;
  inspectedFilePath?: string;
  inspectedResourceLock?: Record<string, string>;
  inspectedQuery?: string;
  inspectedHash?: string;
  tokensCss: string;
  tokensPending?: boolean;
  tweaks: DesignTweaks;
  previewViewState?: PrototypeViewState;
  onPreviewViewStateChange?: (state: PrototypeViewState) => void;
  previewThemePolarity?: ThemePolarity;
  onPreviewThemePolarityChange?: (polarity: ThemePolarity) => void;
  onPreviewNavigateTarget?: (
    targetFilePath: string,
    nav?: { query?: string; hash?: string; reload?: boolean }
  ) => void;
  onPreviewHistoryNavigate?: (direction: 'back' | 'forward') => void;
  /** Session counter that stays stable across multi-page jumps but increments on manual version switches */
  previewSessionKey?: number;
  /** Suppresses the permanently-expanded inline environment bar when consolidated into a toolbar popover */
  hideInlineEnvBar?: boolean;
  /** Optional 1:1 spatial compare selectors rendered directly inside split/curtain pane headers */
  compareOptions?: VersionCompareSideOption[];
  beforeSelectedId?: string;
  afterSelectedId?: string;
  onSelectBeforeId?: (id: string) => void;
  onSelectAfterId?: (id: string) => void;
  onSwapSides?: () => void;
  onRequestViewMode?: (mode: VersionStageViewMode) => void;
  allowExternalAssets?: boolean;
}

export const VersionVisualStage: React.FC<VersionVisualStageProps> = React.memo(({
  kind,
  viewMode,
  viewport,
  syncScroll,
  beforeLabel,
  beforeMeta,
  beforeContent,
  beforeFilePath,
  beforeResourceLock,
  beforeMissingNotice,
  afterLabel,
  afterMeta,
  afterContent,
  afterFilePath,
  afterResourceLock,
  afterMissingNotice,
  inspectedContent,
  inspectedLabel,
  inspectedFilePath,
  inspectedResourceLock,
  inspectedQuery,
  inspectedHash,
  tokensCss,
  tokensPending = false,
  tweaks,
  previewViewState = 'populated',
  onPreviewViewStateChange,
  previewThemePolarity,
  onPreviewThemePolarityChange,
  onPreviewNavigateTarget,
  onPreviewHistoryNavigate,
  previewSessionKey = 0,
  hideInlineEnvBar = false,
  compareOptions,
  beforeSelectedId,
  afterSelectedId,
  onSelectBeforeId,
  onSelectAfterId,
  onSwapSides,
  onRequestViewMode,
  allowExternalAssets = false,
}) => {
  const { locale, isEn, t, tx, localizeNode } = useI18n();
  const sketchSplitLeftRef = useRef<HTMLDivElement | null>(null);
  const sketchSplitRightRef = useRef<HTMLDivElement | null>(null);
  const sketchScrollGuardRef = useRef<'left' | 'right' | null>(null);
  const sketchScrollRafRef = useRef<number | null>(null);
  const previewIframeRef = useRef<HTMLIFrameElement | null>(null);
  const previewSharedStoreRef = useRef<Record<string, unknown>>({});
  const [previewReloadRev, setPreviewReloadRev] = useState(0);
  const lastPreviewSessionKeyRef = useRef<number>(previewSessionKey);
  if (lastPreviewSessionKeyRef.current !== previewSessionKey) {
    lastPreviewSessionKeyRef.current = previewSessionKey;
    previewSharedStoreRef.current = {};
  }
  const [sketchSplitZoom, setSketchSplitZoom] = useState(1);
  const [sketchPreviewZoom, setSketchPreviewZoom] = useState(1);

  const safeTokensCss = tokensCss || '';
  const safeTweaks: DesignTweaks = useMemo(
    () =>
      tweaks || {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
      },
    [tweaks]
  );

  const resolvedViewState = normalizePrototypeViewState(previewViewState);
  const resolvedThemePolarity: ThemePolarity =
    previewThemePolarity ?? getTweaksThemePolarity(safeTweaks);
  const themeInfo = useMemo(
    () => resolveEffectiveThemePolarity(safeTweaks, safeTokensCss, resolvedThemePolarity),
    [safeTweaks, safeTokensCss, resolvedThemePolarity]
  );
  const liveTweaksCss = useMemo(
    () => buildExplicitTweaksCss(safeTweaks, safeTokensCss, resolvedThemePolarity),
    [safeTweaks, safeTokensCss, resolvedThemePolarity]
  );
  const liveCssVars = useMemo(
    () => buildExplicitTweaksVars(safeTweaks, safeTokensCss, resolvedThemePolarity),
    [safeTweaks, safeTokensCss, resolvedThemePolarity]
  );

  // Ref holds active viewState & themePolarity so initial srcDoc paints accurately with zero flash,
  // while subsequent toggles sync at 0ms via postMessage without reloading iframes!
  const latestPreviewEnvRef = useRef({
    viewState: resolvedViewState,
    themePolarity: resolvedThemePolarity,
    effectivePolarity: themeInfo.effectivePolarity,
    tweaksCss: liveTweaksCss,
    cssVars: liveCssVars,
    locale,
    onPreviewViewStateChange,
    onPreviewNavigateTarget,
    onPreviewHistoryNavigate,
  });
  latestPreviewEnvRef.current = {
    viewState: resolvedViewState,
    themePolarity: resolvedThemePolarity,
    effectivePolarity: themeInfo.effectivePolarity,
    tweaksCss: liveTweaksCss,
    cssVars: liveCssVars,
    locale,
    onPreviewViewStateChange,
    onPreviewNavigateTarget,
    onPreviewHistoryNavigate,
  };

  const effectiveViewMode: VersionStageViewMode =
    kind === 'prototype' && viewMode === 'overlay' ? 'split' : viewMode;

  const isProtoCompareMode =
    kind === 'prototype' && (effectiveViewMode === 'split' || effectiveViewMode === 'slider');
  const isProtoVisualMode =
    kind === 'prototype' &&
    (effectiveViewMode === 'split' ||
      effectiveViewMode === 'slider' ||
      effectiveViewMode === 'preview');
  const needsSketchDiff =
    kind === 'sketch' &&
    (effectiveViewMode === 'overlay' ||
      effectiveViewMode === 'slider' ||
      effectiveViewMode === 'split' ||
      effectiveViewMode === 'summary' ||
      effectiveViewMode === 'code');

  const missingBanner = afterMissingNotice || beforeMissingNotice;

  useEffect(() => {
    return () => {
      if (sketchScrollRafRef.current !== null) {
        cancelAnimationFrame(sketchScrollRafRef.current);
      }
    };
  }, []);

  // Push 0ms live state & theme updates into Standalone Preview iframe + handle recover/navigate events
  useEffect(() => {
    if (kind !== 'prototype' || effectiveViewMode !== 'preview') return;
    previewIframeRef.current?.contentWindow?.postMessage(
      { type: 'HIDESIGN_SET_LOCALE', locale },
      '*'
    );
  }, [kind, effectiveViewMode, locale]);

  useEffect(() => {
    if (kind !== 'prototype' || effectiveViewMode !== 'preview') return;
    previewIframeRef.current?.contentWindow?.postMessage(
      { type: 'HIDESIGN_VDIFF_SET_STATE', mode: resolvedViewState },
      '*'
    );
  }, [kind, effectiveViewMode, resolvedViewState]);

  useEffect(() => {
    if (kind !== 'prototype' || effectiveViewMode !== 'preview') return;
    previewIframeRef.current?.contentWindow?.postMessage(
      {
        type: 'HIDESIGN_VDIFF_SET_THEME',
        polarity: resolvedThemePolarity,
        effectivePolarity: themeInfo.effectivePolarity,
        tweaksCss: liveTweaksCss,
        cssVars: liveCssVars,
      },
      '*'
    );
  }, [
    kind,
    effectiveViewMode,
    resolvedThemePolarity,
    themeInfo.effectivePolarity,
    liveTweaksCss,
    liveCssVars,
  ]);

  useEffect(() => {
    if (kind !== 'prototype' || effectiveViewMode !== 'preview') return;
    const onMsg = (ev: MessageEvent) => {
      const win = previewIframeRef.current?.contentWindow;
      if (!win || ev.source !== win) return;
      const d = ev.data as {
        type?: string;
        ready?: boolean;
        targetState?: string;
        targetScreen?: string;
        query?: string;
        hash?: string;
        reload?: boolean;
        direction?: 'back' | 'forward';
        key?: string;
        value?: unknown;
      } | null;
      if (!d || typeof d.type !== 'string') return;
      if (d.type === 'HIDESIGN_VDIFF_STORE_SET' && typeof d.key === 'string' && d.key) {
        const nextStore = { ...previewSharedStoreRef.current };
        if (d.value === undefined) delete nextStore[d.key];
        else nextStore[d.key] = d.value;
        previewSharedStoreRef.current = nextStore;
        return;
      }
      if (d.type === 'HIDESIGN_VDIFF_STORE_CLEAR') {
        const nextStore: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(previewSharedStoreRef.current)) {
          if (k.startsWith('__hd_ls__:') || k.startsWith('__hd_ss__:')) nextStore[k] = v;
        }
        previewSharedStoreRef.current = nextStore;
        return;
      }
      if (d.type === 'HIDESIGN_VDIFF_METRICS' && d.ready) {
        const env = latestPreviewEnvRef.current;
        try {
          win.postMessage({ type: 'HIDESIGN_SET_LOCALE', locale: env.locale }, '*');
          win.postMessage({ type: 'HIDESIGN_VDIFF_SET_STATE', mode: env.viewState }, '*');
          win.postMessage(
            {
              type: 'HIDESIGN_VDIFF_SET_THEME',
              polarity: env.themePolarity,
              effectivePolarity: env.effectivePolarity,
              tweaksCss: env.tweaksCss,
              cssVars: env.cssVars,
            },
            '*'
          );
        } catch {
          // ignore detached iframe
        }
      } else if (d.type === 'HIDESIGN_VDIFF_STATE_RECOVERED') {
        latestPreviewEnvRef.current.onPreviewViewStateChange?.(
          normalizePrototypeViewState(d.targetState)
        );
      } else if (d.type === 'HIDESIGN_VDIFF_NAVIGATE' && d.targetScreen) {
        if (d.reload) {
          setPreviewReloadRev((r) => r + 1);
        }
        latestPreviewEnvRef.current.onPreviewNavigateTarget?.(d.targetScreen, {
          query: typeof d.query === 'string' ? d.query : '',
          hash: typeof d.hash === 'string' ? d.hash : '',
          reload: Boolean(d.reload),
        });
      } else if (
        d.type === 'HIDESIGN_VDIFF_HISTORY_NAV' &&
        (d.direction === 'back' || d.direction === 'forward')
      ) {
        latestPreviewEnvRef.current.onPreviewHistoryNavigate?.(d.direction);
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [kind, effectiveViewMode]);

  const syncSketchSplitScroll = useCallback((source: 'left' | 'right', sl: number, st: number) => {
    if (sketchScrollGuardRef.current && sketchScrollGuardRef.current !== source) return;
    const target = source === 'left' ? sketchSplitRightRef.current : sketchSplitLeftRef.current;
    if (!target) return;
    if (Math.abs(target.scrollLeft - sl) < 1 && Math.abs(target.scrollTop - st) < 1) return;
    sketchScrollGuardRef.current = source;
    target.scrollLeft = sl;
    target.scrollTop = st;
    if (sketchScrollRafRef.current !== null) {
      cancelAnimationFrame(sketchScrollRafRef.current);
    }
    sketchScrollRafRef.current = requestAnimationFrame(() => {
      sketchScrollRafRef.current = null;
      if (sketchScrollGuardRef.current === source) {
        sketchScrollGuardRef.current = null;
      }
    });
  }, []);

  const syncSketchLeft = useCallback(
    (sl: number, st: number) => syncSketchSplitScroll('left', sl, st),
    [syncSketchSplitScroll]
  );
  const syncSketchRight = useCallback(
    (sl: number, st: number) => syncSketchSplitScroll('right', sl, st),
    [syncSketchSplitScroll]
  );

  const resolveStageParentOrigin = () =>
    typeof window !== 'undefined' &&
    window.location?.origin &&
    window.location.origin !== 'null'
      ? window.location.origin
      : '*';

  // Keep beforeSrcDoc / afterSrcDoc referentially identical across Split <-> Slider & live state/theme toggles
  const beforeSrcDoc = useMemo(
    () =>
      isProtoCompareMode && !tokensPending
        ? buildVersionPreviewSrcDoc(beforeContent, safeTokensCss, safeTweaks, 'before', {
            viewState: latestPreviewEnvRef.current.viewState,
            themePolarity: latestPreviewEnvRef.current.themePolarity,
            filePath: beforeFilePath,
            locale: latestPreviewEnvRef.current.locale,
            allowExternalAssets,
            parentOrigin: resolveStageParentOrigin(),
            resourceLock: beforeResourceLock,
          })
        : '',
    [isProtoCompareMode, tokensPending, beforeContent, safeTokensCss, safeTweaks, beforeFilePath, allowExternalAssets, beforeResourceLock]
  );

  const afterSrcDoc = useMemo(
    () =>
      isProtoCompareMode && !tokensPending
        ? buildVersionPreviewSrcDoc(afterContent, safeTokensCss, safeTweaks, 'after', {
            viewState: latestPreviewEnvRef.current.themePolarity ? latestPreviewEnvRef.current.viewState : latestPreviewEnvRef.current.viewState,
            themePolarity: latestPreviewEnvRef.current.themePolarity,
            filePath: afterFilePath,
            locale: latestPreviewEnvRef.current.locale,
            allowExternalAssets,
            parentOrigin: resolveStageParentOrigin(),
            resourceLock: afterResourceLock,
          })
        : '',
    [isProtoCompareMode, tokensPending, afterContent, safeTokensCss, safeTweaks, afterFilePath, allowExternalAssets, afterResourceLock]
  );

  const previewSrcDoc = useMemo(() => {
    if (kind !== 'prototype' || effectiveViewMode !== 'preview' || tokensPending) return '';
    const base = buildVersionPreviewSrcDoc(inspectedContent, safeTokensCss, safeTweaks, 'preview', {
      viewState: latestPreviewEnvRef.current.viewState,
      themePolarity: latestPreviewEnvRef.current.themePolarity,
      filePath: inspectedFilePath,
      query: inspectedQuery,
      hash: inspectedHash,
      initialStore: previewSharedStoreRef.current,
      locale: latestPreviewEnvRef.current.locale,
      allowExternalAssets,
      parentOrigin: resolveStageParentOrigin(),
      resourceLock: inspectedResourceLock,
    });
    return base && previewReloadRev > 0 ? `${base}\n<!-- vdiff-reload:${previewReloadRev} -->` : base;
  }, [
    kind,
    effectiveViewMode,
    inspectedContent,
    safeTokensCss,
    safeTweaks,
    inspectedFilePath,
    inspectedQuery,
    inspectedHash,
    previewSessionKey,
    previewReloadRev,
    allowExternalAssets,
    tokensPending,
  ]);

  // Synchronous declarative state coverage inspection for A / B / Preview
  const beforeStateInfo = useMemo(
    () => (isProtoCompareMode ? detectHtmlDeclarativeViewStates(beforeContent) : null),
    [isProtoCompareMode, beforeContent]
  );
  const afterStateInfo = useMemo(
    () => (isProtoCompareMode ? detectHtmlDeclarativeViewStates(afterContent) : null),
    [isProtoCompareMode, afterContent]
  );
  const inspectedStateInfo = useMemo(
    () =>
      kind === 'prototype' && effectiveViewMode === 'preview'
        ? detectHtmlDeclarativeViewStates(inspectedContent)
        : null,
    [kind, effectiveViewMode, inspectedContent]
  );

  const sketchDiff = useMemo(
    () => (needsSketchDiff ? analyzeSketchDiff(beforeContent, afterContent) : null),
    [needsSketchDiff, beforeContent, afterContent]
  );

  const sketchPreview = useMemo(
    () =>
      kind === 'sketch' && effectiveViewMode === 'preview'
        ? analyzeSketchDiff(inspectedContent, inspectedContent)
        : null,
    [kind, effectiveViewMode, inspectedContent]
  );

  const showProtoEnvStrip =
    !hideInlineEnvBar &&
    isProtoVisualMode &&
    Boolean(onPreviewViewStateChange || onPreviewThemePolarityChange);

  const renderProtoEnvStrip = () => {
    if (!showProtoEnvStrip) return null;

    const getStateParityBadge = (): { text: string; tone: 'native' | 'mixed' | 'fallback' } | null => {
      if (resolvedViewState === 'populated') return null;
      if (effectiveViewMode === 'preview') {
        const isNative = Boolean(inspectedStateInfo?.nativeStates[resolvedViewState]);
        return isNative
          ? { text: '原生业务态', tone: 'native' }
          : { text: '兜底预览', tone: 'fallback' };
      }
      const aHasContent = Boolean(beforeContent?.trim());
      const bHasContent = Boolean(afterContent?.trim());
      if (!aHasContent && !bHasContent) return null;
      const aNative = aHasContent && Boolean(beforeStateInfo?.nativeStates[resolvedViewState]);
      const bNative = bHasContent && Boolean(afterStateInfo?.nativeStates[resolvedViewState]);
      if (aHasContent && !bHasContent) {
        return aNative
          ? { text: 'A 原生', tone: 'native' }
          : { text: 'A 兜底', tone: 'fallback' };
      }
      if (!aHasContent && bHasContent) {
        return bNative
          ? { text: 'B 原生', tone: 'native' }
          : { text: 'B 兜底', tone: 'fallback' };
      }
      if (aNative && bNative) return { text: '双侧原生', tone: 'native' };
      if (!aNative && bNative) return { text: 'A 兜底 · B 原生', tone: 'mixed' };
      if (aNative && !bNative) return { text: 'A 原生 · B 兜底', tone: 'mixed' };
      return { text: '系统兜底预览', tone: 'fallback' };
    };

    const parityBadge = getStateParityBadge();

    return (
      <div
        data-version-preview-controls="true"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-[#fcfbf9] px-3 py-1 text-[11px]"
      >
        {/* Orthogonal View State Switcher (populated / empty / loading / error) */}
        {onPreviewViewStateChange && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10.5px] text-[#8a8880]">视图态</span>
            <div className="inline-flex gap-0.5 rounded-[6px] bg-[#ebe9e3] p-[2px]">
              {VERSION_PREVIEW_STATES.map((st) => {
                const isSelected = resolvedViewState === st.id;
                const hasNative =
                  st.id === 'populated'
                    ? true
                    : effectiveViewMode === 'preview'
                      ? Boolean(inspectedStateInfo?.nativeStates[st.id])
                      : Boolean(
                          beforeStateInfo?.nativeStates[st.id] ||
                            afterStateInfo?.nativeStates[st.id]
                        );
                return (
                  <button
                    key={st.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onPreviewViewStateChange(st.id)}
                    className={`inline-flex items-center gap-1 whitespace-nowrap rounded-[4px] px-2 py-0.5 text-[10.5px] transition ${
                      isSelected
                        ? 'bg-white font-medium text-[#181715] shadow-xs'
                        : 'text-[#68665f] hover:text-[#181715]'
                    }`}
                    title={
                      st.id === 'populated'
                        ? '查看正常态'
                        : hasNative
                          ? `查看${st.label}（快照含原生业务态）`
                          : `查看${st.label}（当前快照将使用系统兜底预览）`
                    }
                  >
                    <span>{st.label}</span>
                    {st.id !== 'populated' && hasNative && (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-[#15803d]"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </div>
            {parityBadge && (
              <span
                className={`rounded-[4px] px-1.5 py-px text-[10px] font-medium ${
                  parityBadge.tone === 'native'
                    ? 'bg-emerald-50 text-[#15803d]'
                    : parityBadge.tone === 'mixed'
                      ? 'bg-amber-50 text-amber-900'
                      : 'bg-black/[0.05] text-[#68665f]'
                }`}
              >
                {parityBadge.text}
              </span>
            )}
          </div>
        )}

        {/* Independent Theme Polarity Switcher (auto / light / dark — non-destructive preview) */}
        {onPreviewThemePolarityChange && (
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] text-[#8a8880]">主题</span>
            <div className="inline-flex gap-0.5 rounded-[6px] bg-[#ebe9e3] p-[2px]">
              {VERSION_THEME_POLARITIES.map((opt) => {
                const isSelected = resolvedThemePolarity === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onPreviewThemePolarityChange(opt.id)}
                    title={
                      opt.id === 'auto'
                        ? `${opt.title}（当前规范默认：${themeInfo.dsIsNativeDark ? '深色' : '浅色'}）`
                        : opt.title
                    }
                    className={`inline-flex items-center gap-1 whitespace-nowrap rounded-[4px] px-1.5 py-0.5 text-[10.5px] transition ${
                      isSelected
                        ? 'bg-white font-medium text-[#181715] shadow-xs'
                        : 'text-[#68665f] hover:text-[#181715]'
                    }`}
                  >
                    {opt.id === 'light' && <Sun className="h-2.5 w-2.5" />}
                    {opt.id === 'dark' && <Moon className="h-2.5 w-2.5" />}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  const wrapWithStageChrome = (body: React.ReactNode, includeProtoEnv = false) => {
    const envStrip = includeProtoEnv ? renderProtoEnvStrip() : null;
    if (!missingBanner && !envStrip) return localizeNode(body);
    return localizeNode(
      <div className="flex h-full flex-col overflow-hidden">
        {missingBanner && (
          <div className="flex shrink-0 items-center gap-2 border-b border-amber-200 bg-amber-50/80 px-3.5 py-1.5 text-[11.5px] text-amber-950">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-700" />
            <span>
              <RawText>{t(missingBanner)}</RawText>
            </span>
          </div>
        )}
        {envStrip}
        <div className="min-h-0 flex-1 overflow-hidden">{body}</div>
      </div>
    );
  };

  // 1. Semantic Summary Mode
  if (effectiveViewMode === 'summary') {
    return wrapWithStageChrome(
      <SemanticSummaryView
        kind={kind}
        beforeContent={beforeContent}
        afterContent={afterContent}
        beforeLabel={beforeLabel}
        afterLabel={afterLabel}
        precomputedSketchDiff={sketchDiff}
      />
    );
  }

  // 2. Code Diff Mode (Secondary / Engineering View)
  if (effectiveViewMode === 'code') {
    return wrapWithStageChrome(
      <CodeDiffView
        kind={kind}
        beforeContent={beforeContent}
        afterContent={afterContent}
        beforeLabel={beforeLabel}
        afterLabel={afterLabel}
        precomputedSketchDiff={sketchDiff}
      />
    );
  }

  // 3. Standalone Visual Preview Mode
  if (effectiveViewMode === 'preview') {
    if (kind === 'sketch' && sketchPreview) {
      return localizeNode(
        <div className="flex h-full flex-col overflow-hidden">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3.5 py-1.5 text-[11px] text-[#68665f]">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-[#181715]">
              <Eye className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
              <span className="truncate">
                {hideInlineEnvBar ? (
                  `${sketchPreview.afterCount} 元素`
                ) : (
                  <>
                    {tx('草图快照预览 · ', 'Sketch Snapshot · ')}
                    <RawText>{inspectedLabel}</RawText>
                  </>
                )}
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-2.5">
              {!hideInlineEnvBar && (
                <span className="font-mono tabular-nums">{sketchPreview.afterCount} 元素</span>
              )}
              <SketchZoomControls zoom={sketchPreviewZoom} onChangeZoom={setSketchPreviewZoom} />
            </div>
          </div>
          <div className="min-h-0 flex-1">
            <SketchSingleBoard
              shapes={sketchPreview.afterShapes}
              viewBox={sketchPreview.viewBox}
              zoom={sketchPreviewZoom}
              onChangeZoom={setSketchPreviewZoom}
            />
          </div>
        </div>
      );
    }

    return wrapWithStageChrome(
      <div className="flex h-full flex-col overflow-hidden">
        {!hideInlineEnvBar && (
          <div className="flex shrink-0 items-center justify-between border-b border-black/[0.06] bg-[#faf9f6] px-3.5 py-1.5 text-[11px] text-[#68665f]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[#181715]">
              <Eye className="h-3.5 w-3.5 text-[#57554e]" />
              <span>
                {tx('历史预览 · ', 'Snapshot Preview · ')}
                <RawText>{inspectedLabel}</RawText>
              </span>
              <InfoTip
                size="xs"
                label="历史预览说明"
                content="支持直接点击交互与跨页跳转预览，不会影响当前画布。"
              />
            </span>
          </div>
        )}
        <div className="min-h-0 flex-1">
          <ScaledIframeFrame
            key={`vdiff-preview-${previewSessionKey}-${previewReloadRev}`}
            srcDoc={previewSrcDoc}
            title={`preview-${inspectedLabel}`}
            viewport={viewport}
            iframeRef={previewIframeRef}
            interactive
          />
        </div>
      </div>,
      true
    );
  }

  // 4. Sketch Spatial Overlay Mode
  if (kind === 'sketch' && effectiveViewMode === 'overlay' && sketchDiff) {
    return wrapWithStageChrome(
      <SketchSpatialOverlayBoard
        diff={sketchDiff}
        beforeLabel={beforeLabel}
        afterLabel={afterLabel}
        compareOptions={compareOptions}
        beforeSelectedId={beforeSelectedId}
        afterSelectedId={afterSelectedId}
        onSelectBeforeId={onSelectBeforeId}
        onSelectAfterId={onSelectAfterId}
        onSwapSides={onSwapSides}
      />
    );
  }

  // 5. Sketch Curtain Slider & Side-by-Side Modes
  if (kind === 'sketch' && sketchDiff) {
    if (effectiveViewMode === 'slider') {
      return wrapWithStageChrome(
        <SketchCurtainBoard
          diff={sketchDiff}
          beforeLabel={beforeLabel}
          afterLabel={afterLabel}
          compareOptions={compareOptions}
          beforeSelectedId={beforeSelectedId}
          afterSelectedId={afterSelectedId}
          onSelectBeforeId={onSelectBeforeId}
          onSelectAfterId={onSelectAfterId}
          onSwapSides={onSwapSides}
        />
      );
    }

    return wrapWithStageChrome(
      <div className="flex h-full flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-white px-3.5 py-1.5 text-[11px] text-[#68665f]">
          <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] tabular-nums">
            <span>
              {isEn
                ? `A: ${sketchDiff.beforeCount} ${sketchDiff.beforeCount === 1 ? 'element' : 'elements'} · B: ${sketchDiff.afterCount} ${sketchDiff.afterCount === 1 ? 'element' : 'elements'}`
                : `A: ${sketchDiff.beforeCount} 元素 · B: ${sketchDiff.afterCount} 元素`}
            </span>
            {sketchSplitZoom > 1 && <span className="font-sans text-[#8a8880]">· 拖拽同步平移</span>}
          </span>
          <SketchZoomControls zoom={sketchSplitZoom} onChangeZoom={setSketchSplitZoom} />
        </div>
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-black/[0.08] md:grid-cols-2 md:divide-x md:divide-y-0">
          {/* Left: Base A */}
          <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
            <div
              data-split-pane-header="before"
              className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3 py-1.5 text-[11px]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="h-2 w-2 shrink-0 rounded-full bg-[#b84a27]" />
                <span className="shrink-0 font-mono text-[10px] font-semibold text-[#b84a27]">A</span>
                <InlineCompareSideSelect
                  side="A"
                  fallbackLabel={beforeLabel}
                  selectedId={beforeSelectedId}
                  options={compareOptions}
                  onSelectId={onSelectBeforeId}
                />
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {beforeMeta && (
                  <span className="hidden shrink-0 font-mono text-[10px] text-[#8a8880] xl:inline">
                    <RawText>{beforeMeta}</RawText>
                  </span>
                )}
                {onSwapSides && (
                  <button
                    type="button"
                    onClick={onSwapSides}
                    data-compare-swap-btn="true"
                    className="rounded-[5px] border border-black/[0.09] bg-white p-1 text-[#68665f] transition hover:border-black/[0.25] hover:text-[#181715]"
                    title="互换基准 A 与对比 B"
                    aria-label="互换基准 A 与对比 B"
                  >
                    <ArrowLeftRight className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
            <div className="min-h-0 flex-1">
              <SketchSingleBoard
                shapes={sketchDiff.beforeShapes}
                viewBox={sketchDiff.viewBox}
                emptyText="基准草图为空"
                zoom={sketchSplitZoom}
                onChangeZoom={setSketchSplitZoom}
                scrollContainerRef={sketchSplitLeftRef}
                onScrollSync={syncSketchLeft}
              />
            </div>
          </div>

          {/* Right: Compare B */}
          <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
            <div
              data-split-pane-header="after"
              className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3 py-1.5 text-[11px]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="h-2 w-2 shrink-0 rounded-full bg-[#15803d]" />
                <span className="shrink-0 font-mono text-[10px] font-semibold text-[#15803d]">B</span>
                <InlineCompareSideSelect
                  side="B"
                  fallbackLabel={afterLabel}
                  selectedId={afterSelectedId}
                  options={compareOptions}
                  onSelectId={onSelectAfterId}
                />
              </div>
              {afterMeta && (
                <span className="hidden shrink-0 font-mono text-[10px] text-[#8a8880] xl:inline">
                  <RawText>{afterMeta}</RawText>
                </span>
              )}
            </div>
            <div className="min-h-0 flex-1">
              <SketchSingleBoard
                shapes={sketchDiff.afterShapes}
                viewBox={sketchDiff.viewBox}
                emptyText="对比草图为空"
                zoom={sketchSplitZoom}
                onChangeZoom={setSketchSplitZoom}
                scrollContainerRef={sketchSplitRightRef}
                onScrollSync={syncSketchRight}
              />
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 6. Unified Prototype Compare Stage (`split` <-> `slider` with ZERO iframe reload!)
  return wrapWithStageChrome(
    <PrototypeCompareStage
      mode={effectiveViewMode === 'slider' ? 'slider' : 'split'}
      syncScroll={syncScroll}
      beforeSrcDoc={beforeSrcDoc}
      afterSrcDoc={afterSrcDoc}
      beforeRawContent={beforeContent}
      afterRawContent={afterContent}
      beforeLabel={beforeLabel}
      beforeMeta={beforeMeta}
      beforeMissingNotice={beforeMissingNotice}
      afterLabel={afterLabel}
      afterMeta={afterMeta}
      afterMissingNotice={afterMissingNotice}
      viewport={viewport}
      viewState={resolvedViewState}
      themePolarity={resolvedThemePolarity}
      effectivePolarity={themeInfo.effectivePolarity}
      tweaksCss={liveTweaksCss}
      cssVars={liveCssVars}
      onViewStateRecovered={onPreviewViewStateChange}
      compareOptions={compareOptions}
      beforeSelectedId={beforeSelectedId}
      afterSelectedId={afterSelectedId}
      onSelectBeforeId={onSelectBeforeId}
      onSelectAfterId={onSelectAfterId}
      onSwapSides={onSwapSides}
      onRequestViewMode={onRequestViewMode}
    />,
    true
  );
});
VersionVisualStage.displayName = 'VersionVisualStage';

// Keep icon imports referenced cleanly if needed by consumers
export { Layers, SlidersHorizontal };
