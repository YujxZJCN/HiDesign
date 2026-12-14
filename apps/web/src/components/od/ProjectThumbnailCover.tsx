'use client';

import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { pluralEn, type DesignTweaks, type ProductGraph, type StageMode } from '@hidesign/shared';
import {
  buildPrototypeThumbnailSrcDoc,
  buildSketchThumbnailPreview,
  computeThumbnailViewportScale,
  resolveThumbnailCoverMode,
  THUMBNAIL_VIRTUAL_WIDTH,
} from '../../lib/thumbnailScale';
import { useI18n } from '../../lib/i18n';
import { renderSketchShapeSvg, SketchSvgPatternDefs } from './VersionVisualStage';

interface ProjectThumbnailCoverProps {
  activeStage?: StageMode;
  html: string;
  title: string;
  sketchSceneJson?: string;
  productGraph?: ProductGraph;
  tokensCss?: string;
  tokensPending?: boolean;
  tweaks?: DesignTweaks;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : () => undefined;

const SKETCH_PAPER_DOT_STYLE: React.CSSProperties = {
  backgroundImage: 'radial-gradient(rgba(24,23,21,0.07) 1px, transparent 1px)',
  backgroundSize: '14px 14px',
};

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
  title,
  sketchSceneJson,
  productGraph,
  tokensCss,
  tokensPending = false,
  tweaks,
}) => {
  const { isEn, t } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const [boxSize, setBoxSize] = useState<{ width: number; height: number } | null>(null);
  const [isNearViewport, setIsNearViewport] = useState(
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
    let unloadTimer: ReturnType<typeof setTimeout> | null = null;
    const clearUnloadTimer = () => {
      if (unloadTimer !== null) {
        clearTimeout(unloadTimer);
        unloadTimer = null;
      }
    };
    const io = new IntersectionObserver(
      (entries) => {
        const anyVisible = entries.some((entry) => entry.isIntersecting);
        if (anyVisible) {
          clearUnloadTimer();
          setIsNearViewport(true);
        } else if (entries.length > 0) {
          clearUnloadTimer();
          unloadTimer = setTimeout(() => {
            unloadTimer = null;
            setIsNearViewport(false);
          }, 150);
        }
      },
      { rootMargin: '240px' }
    );
    io.observe(el);
    return () => {
      clearUnloadTimer();
      io.disconnect();
    };
  }, [isPrototypeCover]);

  useIsomorphicLayoutEffect(() => {
    if (!isPrototypeCover) return;
    const el = containerRef.current;
    if (!el) return;

    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setBoxSize((prev) =>
          prev &&
          Math.abs(prev.width - rect.width) < 0.5 &&
          Math.abs(prev.height - rect.height) < 0.5
            ? prev
            : { width: rect.width, height: rect.height }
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
  }, [isPrototypeCover]);

  const safeHtml = useMemo(() => {
    if (!isPrototypeCover || !isNearViewport || tokensPending) return '';
    return buildPrototypeThumbnailSrcDoc({ html, tokensCss, tweaks });
  }, [isPrototypeCover, isNearViewport, tokensPending, html, tokensCss, tweaks]);

  // 1. Live Prototype HTML Preview (exact 100% width/height fill, single mount after tokens settle)
  if (isPrototypeCover) {
    const metrics = computeThumbnailViewportScale(
      boxSize?.width ?? 360,
      boxSize?.height ?? 225,
      THUMBNAIL_VIRTUAL_WIDTH
    );
    return (
      <div
        ref={containerRef}
        data-hidesign-thumb-kind="prototype"
        className="relative aspect-[16/10] w-full overflow-hidden border-b border-[#ededed] bg-[#f8f8f7]"
      >
        {!tokensPending && safeHtml && (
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
              loading="lazy"
              tabIndex={-1}
              className="block h-full w-full border-0 bg-white"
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
        data-hidesign-thumb-kind="sketch"
        className="relative flex aspect-[16/10] w-full flex-col overflow-hidden border-b border-[#ededed] bg-[#fcfbf9]"
        style={SKETCH_PAPER_DOT_STYLE}
      >
        <div className="min-h-0 flex-1 px-3 pt-2.5 pb-1">
          <svg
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
        className="relative flex aspect-[16/10] w-full flex-col justify-between overflow-hidden border-b border-black/[0.06] bg-[#faf9f6] p-4"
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
      className={`flex aspect-[16/10] w-full flex-col items-center justify-center border-b border-black/[0.06] px-4 text-center ${blankSurfaceClass}`}
      style={activeStage === 'sketch' ? SKETCH_PAPER_DOT_STYLE : undefined}
    >
      <span className="text-[12px] font-medium text-[#68665f]">{t(blankLabel)}</span>
    </div>
  );
});
ProjectThumbnailCover.displayName = 'ProjectThumbnailCover';
