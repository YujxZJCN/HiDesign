'use client';

import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  getTweaksThemePolarity,
  pluralEn,
  resolveEffectiveThemePolarity,
  type DesignTweaks,
  type ProductGraph,
  type StageMode,
  type WorkspaceBrandAssetRecord,
} from '@hidesign/shared';
import {
  isParentFontCacheHydrating,
  subscribeParentFontCacheHydration,
} from '../../lib/parentFontCache';
import type { PreInlinedResourceEntry } from '@hidesign/open-design-kit/preview-runtime';
import {
  buildPrototypeThumbnailSrcDoc,
  buildSketchThumbnailPreview,
  computeThumbnailViewportScale,
  createThumbnailWarmPool,
  isDarkHtmlSrcDoc,
  resolveThumbnailCoverMode,
  THUMBNAIL_PRELOAD_ROOT_MARGIN,
  THUMBNAIL_VIRTUAL_WIDTH,
  THUMBNAIL_VISIBLE_ROOT_MARGIN,
  type ThumbnailWarmPool,
} from '../../lib/thumbnailScale';
import { useI18n } from '../../lib/i18n';
import { renderSketchShapeSvg, SketchSvgPatternDefs } from './SketchShapeSvg';

interface ProjectThumbnailCoverProps {
  activeStage?: StageMode;
  html: string;
  filePath?: string;
  title: string;
  sketchSceneJson?: string;
  productGraph?: ProductGraph;
  tokensCss?: string;
  brandFontCss?: string;
  brandAssets?: readonly WorkspaceBrandAssetRecord[];
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  resourceLock?: Record<string, string>;
  tokensPending?: boolean;
  tweaks?: DesignTweaks;
  designSystemOverride?: boolean;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : () => undefined;

const SKETCH_PAPER_DOT_STYLE: React.CSSProperties = {
  backgroundImage:
    'radial-gradient(var(--studio-sketch-thumb-dot, rgba(24,23,21,0.07)) 1px, transparent 1px)',
  backgroundSize: '14px 14px',
};

type BoxSizeListener = (width: number, height: number) => void;

let sharedBoxResizeObserver: ResizeObserver | null = null;
const boxSizeListeners = new Map<Element, BoxSizeListener>();
const pendingBoxSizeUpdates = new Map<Element, { width: number; height: number }>();
let boxResizeRafId = 0;

function flushPendingBoxSizes(): void {
  boxResizeRafId = 0;
  for (const [el, size] of pendingBoxSizeUpdates.entries()) {
    const cb = boxSizeListeners.get(el);
    if (cb) cb(size.width, size.height);
  }
  pendingBoxSizeUpdates.clear();
}

function observeThumbnailBoxSize(el: HTMLElement, onSize: BoxSizeListener): () => void {
  if (typeof ResizeObserver === 'undefined') return () => undefined;
  boxSizeListeners.set(el, onSize);
  if (!sharedBoxResizeObserver) {
    sharedBoxResizeObserver = new ResizeObserver((entries) => {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        const w = entry.contentRect.width;
        const h = entry.contentRect.height;
        if (w > 0 && h > 0) {
          pendingBoxSizeUpdates.set(entry.target, { width: w, height: h });
        }
      }
      if (pendingBoxSizeUpdates.size > 0 && !boxResizeRafId && typeof window !== 'undefined') {
        boxResizeRafId = window.requestAnimationFrame(flushPendingBoxSizes);
      }
    });
  }
  sharedBoxResizeObserver.observe(el);
  return () => {
    boxSizeListeners.delete(el);
    pendingBoxSizeUpdates.delete(el);
    sharedBoxResizeObserver?.unobserve(el);
    if (boxSizeListeners.size === 0) {
      if (boxResizeRafId && typeof window !== 'undefined') {
        window.cancelAnimationFrame(boxResizeRafId);
        boxResizeRafId = 0;
      }
      sharedBoxResizeObserver?.disconnect();
      sharedBoxResizeObserver = null;
    }
  };
}

let browserWarmPool: ThumbnailWarmPool | null = null;
function getBrowserThumbnailWarmPool(): ThumbnailWarmPool {
  if (!browserWarmPool) {
    browserWarmPool = createThumbnailWarmPool();
  }
  return browserWarmPool;
}

export function resetBrowserThumbnailScrollState(scrollTop = 0): void {
  browserWarmPool?.resetScrollState(scrollTop);
  for (const [root, ctrl] of scrollRootObservers.entries()) {
    ctrl.syncScrollHeight(root);
  }
}

interface ViewportBandCallbacks {
  onPreloadChange: (isIntersecting: boolean) => void;
  onVisibleChange?: (isVisible: boolean) => void;
}

interface SharedScrollRootObserver {
  visibleIo: IntersectionObserver;
  preloadIo: IntersectionObserver;
  visibleCallbacks: Map<Element, (isVisible: boolean) => void>;
  preloadCallbacks: Map<Element, (isIntersecting: boolean) => void>;
  syncScrollHeight: (targetRoot: Element | null) => void;
  detachScroll: () => void;
}

const scrollRootObservers = new Map<Element | null, SharedScrollRootObserver>();

function findNearestScrollRoot(el: HTMLElement): HTMLElement | null {
  const marked = el.closest('[data-hidesign-scroll-root="true"]');
  if (marked instanceof HTMLElement) return marked;
  let cur: HTMLElement | null = el.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const oy = window.getComputedStyle(cur).overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function readRootScrollHeight(root: Element | null): number {
  if (root instanceof HTMLElement) return root.scrollHeight;
  if (typeof document !== 'undefined' && document.documentElement) {
    return document.documentElement.scrollHeight;
  }
  return 0;
}

function observeThumbnailViewportBand(
  el: HTMLElement,
  handlers: ViewportBandCallbacks
): () => void {
  const root = findNearestScrollRoot(el);
  let controller = scrollRootObservers.get(root);
  if (!controller) {
    const visibleCallbacks = new Map<Element, (isVisible: boolean) => void>();
    const preloadCallbacks = new Map<Element, (isIntersecting: boolean) => void>();
    // Observe visible band FIRST so visibleIo callbacks precede preloadIo callbacks in the same frame
    const visibleIo = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          const cb = visibleCallbacks.get(entry.target);
          if (cb) cb(entry.isIntersecting);
        }
      },
      {
        root,
        rootMargin: THUMBNAIL_VISIBLE_ROOT_MARGIN,
      }
    );
    const preloadIo = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          const cb = preloadCallbacks.get(entry.target);
          if (cb) cb(entry.isIntersecting);
        }
      },
      {
        root,
        rootMargin: THUMBNAIL_PRELOAD_ROOT_MARGIN,
      }
    );
    const pool = getBrowserThumbnailWarmPool();
    let lastScrollHeight = readRootScrollHeight(root);
    const syncScrollHeight = (targetRoot: Element | null) => {
      lastScrollHeight = readRootScrollHeight(targetRoot);
    };
    let detachScroll: () => void = () => undefined;
    if (root) {
      const onScroll = () => {
        const nextHeight = root.scrollHeight;
        if (Math.abs(nextHeight - lastScrollHeight) > 2) {
          lastScrollHeight = nextHeight;
          pool.resetScrollState(root.scrollTop);
          return;
        }
        pool.notifyScrollPosition(root.scrollTop);
      };
      root.addEventListener('scroll', onScroll, { passive: true });
      detachScroll = () => root.removeEventListener('scroll', onScroll);
    } else if (typeof window !== 'undefined') {
      const onWinScroll = () => {
        const nextHeight = readRootScrollHeight(null);
        const curTop = window.scrollY || 0;
        if (Math.abs(nextHeight - lastScrollHeight) > 2) {
          lastScrollHeight = nextHeight;
          pool.resetScrollState(curTop);
          return;
        }
        pool.notifyScrollPosition(curTop);
      };
      window.addEventListener('scroll', onWinScroll, { passive: true });
      detachScroll = () => window.removeEventListener('scroll', onWinScroll);
    }
    controller = {
      visibleIo,
      preloadIo,
      visibleCallbacks,
      preloadCallbacks,
      syncScrollHeight,
      detachScroll,
    };
    scrollRootObservers.set(root, controller);
  }

  if (handlers.onVisibleChange) {
    controller.visibleCallbacks.set(el, handlers.onVisibleChange);
    controller.visibleIo.observe(el);
  }
  controller.preloadCallbacks.set(el, handlers.onPreloadChange);
  controller.preloadIo.observe(el);

  return () => {
    const active = scrollRootObservers.get(root);
    if (!active) return;
    if (active.visibleCallbacks.delete(el)) {
      active.visibleIo.unobserve(el);
    }
    active.preloadCallbacks.delete(el);
    active.preloadIo.unobserve(el);
    if (active.preloadCallbacks.size === 0 && active.visibleCallbacks.size === 0) {
      active.detachScroll();
      active.visibleIo.disconnect();
      active.preloadIo.disconnect();
      scrollRootObservers.delete(root);
    }
  };
}

/**
 * Renders a crisp, edge-to-edge miniature preview of a project that strictly follows
 * `activeStage` when provided:
 * - `prototype`: sandboxed (`allow-scripts`) live prototype scaled 100% edge-to-edge with
 *   a read-only safety shim and zero double-reload while design tokens settle.
 * - `sketch`: high-fidelity lightweight SVG sharing Version Studio's exact rendering pipeline
 *   (bound labels, arrowheads, transparent fills, borderless shapes, dotted/dashed, hachure,
 *   rotation, freedraw, WCAG contrast guard) with a non-occluding footer badge bar.
 * - `idea`: quiet editorial mini spec preview.
 * - graceful stage-aware empty state when the active stage has no content yet.
 */
export const ProjectThumbnailCover: React.FC<ProjectThumbnailCoverProps> = React.memo(({
  activeStage,
  html,
  filePath,
  title,
  sketchSceneJson,
  productGraph,
  tokensCss,
  brandFontCss,
  brandAssets,
  resourceInlineMap,
  resourceLock,
  tokensPending = false,
  tweaks,
  designSystemOverride = false,
}) => {
  const { isEn, t } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const [boxSize, setBoxSize] = useState<{ width: number; height: number } | null>(null);
  const [isNearViewport, setIsNearViewport] = useState(
    () => typeof IntersectionObserver === 'undefined'
  );
  const [isSketchActivated, setIsSketchActivated] = useState(
    () => typeof IntersectionObserver === 'undefined'
  );
  const svgPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');

  const hasHtml = Boolean(html && html.trim().length > 0);
  const activeTension =
    productGraph?.tensionCards?.find((t) => t.id === productGraph.activeTensionId) ||
    productGraph?.tensionCards?.[0];
  const hasBrief = Boolean(productGraph?.brief && productGraph.brief.trim().length > 0);
  const scopeOptions = (productGraph?.genuiSurfaces || []).flatMap((s) => s.options || []);
  const hasScope = scopeOptions.length > 0;
  const hasIdea = Boolean(activeTension || hasBrief || hasScope);

  const shouldBuildSketch =
    activeStage === 'sketch' || (activeStage === undefined && !hasHtml);

  const sketchThumb = useMemo(
    () => (shouldBuildSketch ? buildSketchThumbnailPreview(sketchSceneJson) : null),
    [shouldBuildSketch, sketchSceneJson]
  );

  const coverKind = resolveThumbnailCoverMode(activeStage, {
    hasHtml,
    hasSketch: Boolean(sketchThumb),
    hasIdea,
  });

  const isPrototypeCover = coverKind === 'prototype';
  const isSketchCover = coverKind === 'sketch' && Boolean(sketchThumb);

  useEffect(() => {
    if (!isPrototypeCover) {
      setIsNearViewport(false);
      return;
    }
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return;
    }
    const pool = getBrowserThumbnailWarmPool();
    const slotId = `thumb-${svgPrefix}`;
    pool.register(slotId, {
      onMount: () => setIsNearViewport(true),
      onEvict: () => setIsNearViewport(false),
    });
    const unobserveViewport = observeThumbnailViewportBand(el, {
      onVisibleChange: (isVisible) => {
        pool.setVisible(slotId, isVisible);
      },
      onPreloadChange: (isIntersecting) => {
        pool.setIntersecting(slotId, isIntersecting);
      },
    });
    return () => {
      unobserveViewport();
      pool.unregister(slotId);
    };
  }, [isPrototypeCover, svgPrefix]);

  useEffect(() => {
    if (!isSketchCover || isSketchActivated) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setIsSketchActivated(true);
      return;
    }
    const unobserve = observeThumbnailViewportBand(el, {
      onPreloadChange: (isIntersecting) => {
        if (isIntersecting) {
          setIsSketchActivated(true);
        }
      },
    });
    return unobserve;
  }, [isSketchCover, isSketchActivated]);

  useIsomorphicLayoutEffect(() => {
    if (!isPrototypeCover || !isNearViewport) return;
    const el = containerRef.current;
    if (!el) return;

    const commitSize = (width: number, height: number) => {
      if (width > 0 && height > 0) {
        setBoxSize((prev) =>
          prev && Math.abs(prev.width - width) < 0.5 && Math.abs(prev.height - height) < 0.5
            ? prev
            : { width, height }
        );
      }
    };

    const cw = el.clientWidth;
    const ch = el.clientHeight;
    if (cw > 0 && ch > 0) {
      commitSize(cw, ch);
    } else {
      const rect = el.getBoundingClientRect();
      commitSize(rect.width, rect.height);
    }

    return observeThumbnailBoxSize(el, commitSize);
  }, [isPrototypeCover, isNearViewport]);

  const allowExternalAssets = Boolean(productGraph?.prototypeConfig?.allowExternalAssets);
  const [fontCacheHydrating, setFontCacheHydrating] = useState(false);
  useIsomorphicLayoutEffect(() => {
    if (!isPrototypeCover || !isParentFontCacheHydrating()) return;
    setFontCacheHydrating(true);
    return subscribeParentFontCacheHydration(() => {
      setFontCacheHydrating(false);
    });
  }, [isPrototypeCover]);
  const effectiveTokensPending = tokensPending || fontCacheHydrating;
  const resolvedScreenFilePath =
    (filePath && filePath.trim()) ||
    productGraph?.prototypeConfig?.entryFilePath ||
    productGraph?.screens?.[0]?.filePath ||
    'index.html';
  const combinedTokensCss = useMemo(
    () => [tokensCss, brandFontCss].filter(Boolean).join('\n'),
    [tokensCss, brandFontCss]
  );
  const brandAssetsSig = useMemo(
    () =>
      brandAssets && brandAssets.length > 0 && html.includes('brand-asset://')
        ? brandAssets.map((a) => `${a.slug}:${a.updatedAt}`).join('|')
        : '',
    [brandAssets, html]
  );
  const tweaksSig = useMemo(() => (tweaks ? JSON.stringify(tweaks) : ''), [tweaks]);
  const mountedThumbDocRef = useRef<{ sig: string; srcDoc: string } | null>(null);
  if (!isPrototypeCover || !isNearViewport) {
    mountedThumbDocRef.current = null;
  }
  const safeHtml = useMemo(() => {
    if (!isPrototypeCover || !isNearViewport || effectiveTokensPending) return '';
    const sig = `${resolvedScreenFilePath}|${allowExternalAssets ? 1 : 0}|${designSystemOverride ? 1 : 0}|${isEn ? 'en' : 'zh'}|${tweaksSig}|${brandAssetsSig}|${combinedTokensCss}|${html}`;
    if (mountedThumbDocRef.current && mountedThumbDocRef.current.sig === sig) {
      return mountedThumbDocRef.current.srcDoc;
    }
    const built = buildPrototypeThumbnailSrcDoc({
      html,
      tokensCss: combinedTokensCss,
      tweaks,
      filePath: resolvedScreenFilePath,
      brandAssets,
      locale: isEn ? 'en' : 'zh',
      allowExternalAssets,
      designSystemOverride,
      renderProfile: 'thumbnail',
      resourceInlineMap,
      resourceLock,
    });
    if (typeof window !== 'undefined' && built && !isParentFontCacheHydrating()) {
      mountedThumbDocRef.current = { sig, srcDoc: built };
    }
    return built;
  }, [
    isPrototypeCover,
    isNearViewport,
    effectiveTokensPending,
    html,
    combinedTokensCss,
    tweaks,
    tweaksSig,
    resolvedScreenFilePath,
    brandAssets,
    brandAssetsSig,
    isEn,
    allowExternalAssets,
    designSystemOverride,
    resourceInlineMap,
    resourceLock,
  ]);

  // 1. Live Prototype HTML Preview (exact 100% width/height fill, warm-pooled with zero mid-scroll reload)
  if (isPrototypeCover) {
    const metrics = computeThumbnailViewportScale(
      boxSize?.width ?? 360,
      boxSize?.height ?? 225,
      THUMBNAIL_VIRTUAL_WIDTH
    );
    const effectiveTweaks = tweaks ?? productGraph?.tweaks;
    const explicitPol = effectiveTweaks ? getTweaksThemePolarity(effectiveTweaks) : 'auto';
    const thumbDark =
      (effectiveTweaks &&
        resolveEffectiveThemePolarity(effectiveTweaks, combinedTokensCss, explicitPol)
          .effectivePolarity === 'dark') ||
      (explicitPol !== 'light' && (isDarkHtmlSrcDoc(safeHtml) || isDarkHtmlSrcDoc(html)));
    const thumbSurfaceBg = thumbDark ? 'od-proto-surface-dark' : 'od-proto-surface-light';
    return (
      <div
        ref={containerRef}
        data-hidesign-thumb-kind="prototype"
        className={`relative aspect-[16/10] w-full overflow-hidden border-b border-[#ededed] [contain:layout_style_paint] ${
          thumbDark ? 'od-proto-surface-dark' : 'od-proto-thumb-light'
        }`}
      >
        {!effectiveTokensPending && safeHtml && (
          <div
            className="pointer-events-none absolute top-0 left-0 origin-top-left"
            style={{
              width: metrics.virtualWidth,
              height: metrics.virtualHeight,
              transform: `scale(${metrics.scale})`,
              opacity: boxSize ? 1 : 0,
            }}
          >
            <iframe
              title={`thumb-${title}`}
              srcDoc={safeHtml}
              sandbox="allow-scripts"
              tabIndex={-1}
              className={`block h-full w-full border-0 ${thumbSurfaceBg}`}
            />
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-black/[0.04] to-transparent" />
      </div>
    );
  }

  // 2. High-Fidelity Sketch Wireframe Miniature (shared Version Studio SVG renderer, non-occluding footer)
  if (coverKind === 'sketch' && sketchThumb) {
    return (
      <div
        ref={containerRef}
        data-hidesign-thumb-kind="sketch"
        data-sketch-paper-board="true"
        className="relative flex aspect-[16/10] w-full flex-col overflow-hidden border-b border-[#ededed] bg-[#fcfbf9] [contain:layout_style_paint]"
        style={SKETCH_PAPER_DOT_STYLE}
      >
        <div className="min-h-0 flex-1 px-3 pt-2.5 pb-1">
          {isSketchActivated && (
            <svg
              data-sketch-wireframe-svg="true"
              viewBox={sketchThumb.viewBox}
              preserveAspectRatio="xMidYMid meet"
              className="h-full w-full"
              aria-hidden="true"
            >
              <SketchSvgPatternDefs prefix={svgPrefix} />
              {sketchThumb.shapes.map((s, idx) =>
                renderSketchShapeSvg(s, {
                  key: `t-${s.key}-${idx}`,
                  svgPrefix,
                  stroke: s.stroke,
                  fill: s.fill,
                  fillOpacity: s.fill === 'none' ? 0 : 1,
                  strokeOpacity: 0.92,
                  strokeWidth: Math.max(0.75, Math.min(1.4, (s.strokeWidth ?? 1.5) * 0.65)),
                  preserveStyle: true,
                  backdropShapes: sketchThumb.shapes,
                  shapeIndex: idx,
                })
              )}
            </svg>
          )}
        </div>
        <div
          data-hidesign-sketch-badge-bar="true"
          className="pointer-events-none flex shrink-0 items-center justify-end px-2.5 pb-1.5"
        >
          <span className="rounded-[5px] border border-black/[0.08] bg-white/90 px-1.5 py-0.5 font-mono text-[10px] leading-tight whitespace-nowrap text-[#666560]">
            {isEn
              ? `Sketch · ${pluralEn(sketchThumb.elementCount, 'element')}`
              : `草图 · ${sketchThumb.elementCount} 元素`}
          </span>
        </div>
      </div>
    );
  }

  // 3. Idea Spec Sheet Miniature when directions, brief, or scope exist
  if (coverKind === 'idea') {
    const tensionCards = productGraph?.tensionCards || [];
    const firstSurface = productGraph?.genuiSurfaces?.[0];
    const summaryCopy =
      productGraph?.brief?.trim() ||
      activeTension?.tagline ||
      firstSurface?.description?.trim() ||
      firstSurface?.title?.trim() ||
      '';
    return (
      <div
        data-hidesign-thumb-kind="idea"
        className="relative flex aspect-[16/10] w-full flex-col justify-between overflow-hidden border-b border-black/[0.06] bg-[#faf9f6] p-4 [contain:layout_style_paint]"
      >
        <div className="space-y-1.5">
          <div className="flex min-w-0 items-center gap-1.5 pr-20 text-[10.5px] font-medium text-[#68665f] sm:pr-0">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#181715]" />
            {isEn ? (
              <span className="shrink-0 whitespace-nowrap">Idea Spec</span>
            ) : (
              <span className="shrink-0 whitespace-nowrap">想法稿</span>
            )}
            {activeTension && (
              <span className="min-w-0 truncate rounded bg-black/[0.05] px-1.5 py-0.5 font-normal text-[#3d3c37]">
                {activeTension.title}
              </span>
            )}
          </div>
          {summaryCopy && (
            <p className="line-clamp-3 text-[11.5px] leading-[1.55] text-[#57554e]">
              {summaryCopy}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {tensionCards.length > 0
            ? tensionCards.slice(0, 3).map((card) => (
                <span
                  key={card.id}
                  className={`max-w-[33%] truncate rounded-[4px] border px-1.5 py-0.5 text-[10px] ${
                    card.id === activeTension?.id
                      ? 'border-[#181715]/25 bg-white font-medium text-[#181715]'
                      : 'border-black/[0.06] bg-white/60 text-[#8a8880]'
                  }`}
                >
                  {card.title}
                </span>
              ))
            : scopeOptions.slice(0, 3).map((opt, idx) => (
                <span
                  key={`${opt.id}-${idx}`}
                  className="max-w-[33%] truncate rounded-[4px] border border-black/[0.06] bg-white/75 px-1.5 py-0.5 text-[10px] text-[#68665f]"
                >
                  {opt.label}
                </span>
              ))}
        </div>
      </div>
    );
  }

  // 4. Graceful stage-aware empty state when the active stage has no content yet
  const blankLabel =
    activeStage === 'sketch'
      ? '空白草图画布'
      : activeStage === 'prototype'
        ? '空白原型画布'
        : activeStage === 'idea'
          ? '空白想法画布'
          : '空白画布';
  const blankSurfaceClass =
    activeStage === 'sketch'
      ? 'bg-[#fcfbf9]'
      : activeStage === 'idea'
        ? 'bg-[#faf9f6]'
        : 'bg-[#f4f3ef]';

  return (
    <div
      data-hidesign-thumb-kind="blank"
      data-hidesign-thumb-stage={activeStage || 'empty'}
      className={`flex aspect-[16/10] w-full flex-col items-center justify-center border-b border-black/[0.06] px-4 text-center [contain:layout_style_paint] ${blankSurfaceClass}`}
      style={activeStage === 'sketch' ? SKETCH_PAPER_DOT_STYLE : undefined}
    >
      <span className="text-[12px] font-medium text-[#68665f]">{t(blankLabel)}</span>
    </div>
  );
});
ProjectThumbnailCover.displayName = 'ProjectThumbnailCover';
