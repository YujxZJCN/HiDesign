'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  computeAnchoredPopoverPosition,
  type AnchoredPopoverPosition,
  type HorizontalInsets,
  type RectBox,
} from './geometry';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface StageFrameMetrics {
  stageSize: { width: number; height: number };
  frameOffset: RectBox;
  measured: boolean;
}

const DEFAULT_STAGE_METRICS: StageFrameMetrics = {
  stageSize: { width: 960, height: 600 },
  frameOffset: { left: 0, top: 0, width: 960, height: 600 },
  measured: false,
};

/**
 * Measures the padding-box dimensions of the outer floating stage and the exact offset +
 * padding-box dimensions of the inner responsive device frame relative to that stage.
 */
export function measureStageFrameMetrics(
  stageEl: HTMLElement | null,
  frameEl: HTMLElement | null
): StageFrameMetrics | null {
  const hostEl = stageEl || frameEl;
  const targetEl = frameEl || stageEl;
  if (!hostEl || !targetEl) return null;

  const hostRect = hostEl.getBoundingClientRect();
  const targetRect = targetEl.getBoundingClientRect();
  const stageWidth = hostEl.clientWidth || hostRect.width;
  const stageHeight = hostEl.clientHeight || hostRect.height;
  const frameWidth = targetEl.clientWidth || targetRect.width;
  const frameHeight = targetEl.clientHeight || targetRect.height;

  if (stageWidth <= 0 || stageHeight <= 0 || frameWidth <= 0 || frameHeight <= 0) {
    return null;
  }

  const hostPadLeft = hostRect.left + hostEl.clientLeft;
  const hostPadTop = hostRect.top + hostEl.clientTop;
  const targetPadLeft = targetRect.left + targetEl.clientLeft;
  const targetPadTop = targetRect.top + targetEl.clientTop;

  return {
    stageSize: { width: stageWidth, height: stageHeight },
    frameOffset: {
      left: targetPadLeft - hostPadLeft,
      top: targetPadTop - hostPadTop,
      width: frameWidth,
      height: frameHeight,
    },
    measured: true,
  };
}

function sameMetrics(a: StageFrameMetrics, b: StageFrameMetrics): boolean {
  return (
    a.measured === b.measured &&
    Math.abs(a.stageSize.width - b.stageSize.width) < 0.5 &&
    Math.abs(a.stageSize.height - b.stageSize.height) < 0.5 &&
    Math.abs(a.frameOffset.left - b.frameOffset.left) < 0.5 &&
    Math.abs(a.frameOffset.top - b.frameOffset.top) < 0.5 &&
    Math.abs(a.frameOffset.width - b.frameOffset.width) < 0.5 &&
    Math.abs(a.frameOffset.height - b.frameOffset.height) < 0.5
  );
}

/**
 * Tracks live geometry between an outer floating workspace stage and an inner device frame
 * (desktop / tablet / mobile) across resizes, sidebar toggles, and CSS width transitions.
 */
export function useStageFrameMetrics(
  stageRef: React.RefObject<HTMLElement | null> | undefined,
  frameRef: React.RefObject<HTMLElement | null>,
  enabled = true,
  layoutKey?: string
): StageFrameMetrics {
  const [metrics, setMetrics] = useState<StageFrameMetrics>(DEFAULT_STAGE_METRICS);

  useIsomorphicLayoutEffect(() => {
    if (!enabled) return;
    const stageEl = stageRef?.current ?? null;
    const frameEl = frameRef.current ?? null;
    if (!stageEl && !frameEl) return;

    let pendingRafId = 0;
    const measure = () => {
      pendingRafId = 0;
      const next = measureStageFrameMetrics(stageRef?.current ?? null, frameRef.current ?? null);
      if (!next) return;
      setMetrics((prev) => (sameMetrics(prev, next) ? prev : next));
    };

    const scheduleMeasure = () => {
      if (typeof window === 'undefined') {
        measure();
        return;
      }
      if (pendingRafId) return;
      pendingRafId = window.requestAnimationFrame(measure);
    };

    measure();
    const rafId = typeof window !== 'undefined' ? window.requestAnimationFrame(measure) : 0;
    const settleTimer = typeof window !== 'undefined' ? window.setTimeout(measure, 220) : 0;

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(scheduleMeasure);
      if (stageEl) ro.observe(stageEl);
      if (frameEl && frameEl !== stageEl) ro.observe(frameEl);
    }

    const onTransitionEnd = () => scheduleMeasure();
    frameEl?.addEventListener('transitionend', onTransitionEnd);
    stageEl?.addEventListener('transitionend', onTransitionEnd);
    window.addEventListener('resize', scheduleMeasure);
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    vv?.addEventListener('resize', scheduleMeasure);
    vv?.addEventListener('scroll', scheduleMeasure);

    return () => {
      if (pendingRafId) window.cancelAnimationFrame(pendingRafId);
      if (rafId) window.cancelAnimationFrame(rafId);
      if (settleTimer) window.clearTimeout(settleTimer);
      ro?.disconnect();
      frameEl?.removeEventListener('transitionend', onTransitionEnd);
      stageEl?.removeEventListener('transitionend', onTransitionEnd);
      window.removeEventListener('resize', scheduleMeasure);
      vv?.removeEventListener('resize', scheduleMeasure);
      vv?.removeEventListener('scroll', scheduleMeasure);
    };
  }, [enabled, stageRef, frameRef, layoutKey]);

  return metrics;
}

const ZERO_DRAWER_INSETS: Required<HorizontalInsets> = { left: 0, right: 0 };

/**
 * Measures horizontal overlap (in CSS pixels) caused by floating (`position: absolute` / `fixed`)
 * workspace side drawers (`[data-workspace-drawer="left"|"right"]`) relative to `stageEl`'s
 * padding box. Returns `{ left: 0, right: 0 }` whenever drawers are closed or docked (`static`).
 */
export function measureOverlayDrawerInsets(
  workspaceEl: HTMLElement | null,
  stageEl: HTMLElement | null,
  breathingGap = 8
): Required<HorizontalInsets> {
  if (!workspaceEl || !stageEl || typeof window === 'undefined') {
    return ZERO_DRAWER_INSETS;
  }
  const stageRect = stageEl.getBoundingClientRect();
  const stageWidth = stageEl.clientWidth || stageRect.width;
  if (stageWidth <= 0) return ZERO_DRAWER_INSETS;

  const stagePadLeft = stageRect.left + stageEl.clientLeft;
  const stagePadRight = stagePadLeft + stageWidth;
  let left = 0;
  let right = 0;

  const drawers = workspaceEl.querySelectorAll<HTMLElement>('[data-workspace-drawer]');
  drawers.forEach((drawer) => {
    const side = drawer.getAttribute('data-workspace-drawer');
    if (side !== 'left' && side !== 'right') return;
    const cs = window.getComputedStyle(drawer);
    if (cs.display === 'none' || cs.visibility === 'hidden') return;
    if (cs.position !== 'absolute' && cs.position !== 'fixed') return;
    const rect = drawer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    if (side === 'left') {
      const overlap = rect.right - stagePadLeft;
      if (overlap > 0) {
        left = Math.max(left, Math.ceil(overlap) + breathingGap);
      }
    } else if (side === 'right') {
      const overlap = stagePadRight - rect.left;
      if (overlap > 0) {
        right = Math.max(right, Math.ceil(overlap) + breathingGap);
      }
    }
  });

  return { left, right };
}

/**
 * Tracks live horizontal insets occupied by `< xl` floating overlay side drawers inside
 * `workspaceRef` so floating toolbars, pin popovers, and mobile device frames avoid colliding
 * with open file/tweaks/edit drawers across all window widths and resizable split panes.
 */
export function useOverlayDrawerInsets(
  workspaceRef: React.RefObject<HTMLElement | null>,
  stageRef: React.RefObject<HTMLElement | null>,
  enabled = true,
  layoutKey?: string
): Required<HorizontalInsets> {
  const [insets, setInsets] = useState<Required<HorizontalInsets>>(ZERO_DRAWER_INSETS);

  useIsomorphicLayoutEffect(() => {
    if (!enabled) {
      setInsets((prev) => (prev.left === 0 && prev.right === 0 ? prev : ZERO_DRAWER_INSETS));
      return;
    }
    const workspaceEl = workspaceRef.current;
    const stageEl = stageRef.current;
    if (!workspaceEl || !stageEl) return;

    let pendingRafId = 0;
    const measure = () => {
      pendingRafId = 0;
      const next = measureOverlayDrawerInsets(workspaceRef.current, stageRef.current);
      setInsets((prev) =>
        prev.left === next.left && prev.right === next.right ? prev : next
      );
    };

    const scheduleMeasure = () => {
      if (typeof window === 'undefined') {
        measure();
        return;
      }
      if (pendingRafId) return;
      pendingRafId = window.requestAnimationFrame(measure);
    };

    measure();
    const rafId = typeof window !== 'undefined' ? window.requestAnimationFrame(measure) : 0;

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(scheduleMeasure);
      ro.observe(workspaceEl);
      if (stageEl !== workspaceEl) ro.observe(stageEl);
      workspaceEl
        .querySelectorAll<HTMLElement>('[data-workspace-drawer]')
        .forEach((drawer) => ro?.observe(drawer));
    }

    window.addEventListener('resize', scheduleMeasure);
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    vv?.addEventListener('resize', scheduleMeasure);
    return () => {
      if (pendingRafId) window.cancelAnimationFrame(pendingRafId);
      if (rafId) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
      vv?.removeEventListener('resize', scheduleMeasure);
    };
  }, [enabled, workspaceRef, stageRef, layoutKey]);

  return insets;
}

export interface FloatingStagePopoverProps {
  /** Anchor center point (and optional target badge size) in `stageSize` coordinates. */
  anchor: { x: number; y: number; width?: number; height?: number };
  /** Outer floating stage dimensions in CSS pixels. */
  stageSize: { width: number; height: number };
  /** Optional device frame rect inside the stage (enables outward-gutter placement on mobile/tablet). */
  frameOffset?: RectBox | null;
  /** Optional horizontal insets occupied by `< xl` overlay side drawers. */
  safeInsets?: HorizontalInsets | null;
  /** Estimated width/height before initial layout measurement. */
  estimatedWidth?: number;
  estimatedHeight?: number;
  /** Preferred anchor axis: 'side' (pins) or 'below' (inline inputs). */
  preferredPlacement?: 'side' | 'below';
  gap?: number;
  margin?: number;
  /** Whether parent stage metrics are ready (avoids initial position flash). */
  ready?: boolean;
  /** Optional DOM host to portal into (renders inline inside current positioned container when omitted). */
  portalHost?: HTMLElement | null;
  className?: string;
  role?: React.AriaRole;
  dataPopoverKind?: string;
  dataDrawChrome?: boolean;
  onPointerDown?: React.PointerEventHandler<HTMLDivElement>;
  children: React.ReactNode;
}

export const FloatingStagePopover: React.FC<FloatingStagePopoverProps> = ({
  anchor,
  stageSize,
  frameOffset = null,
  safeInsets = null,
  estimatedWidth = 280,
  estimatedHeight = 160,
  preferredPlacement = 'side',
  gap = 12,
  margin = 12,
  ready = true,
  portalHost = null,
  className = '',
  role,
  dataPopoverKind,
  dataDrawChrome = false,
  onPointerDown,
  children,
}) => {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({
    width: estimatedWidth,
    height: estimatedHeight,
  });

  useIsomorphicLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el) return;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSize((prev) =>
          Math.abs(prev.width - rect.width) < 0.5 && Math.abs(prev.height - rect.height) < 0.5
            ? prev
            : { width: rect.width, height: rect.height }
        );
      }
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [estimatedWidth, estimatedHeight, portalHost]);

  const layout: AnchoredPopoverPosition = computeAnchoredPopoverPosition({
    anchor,
    popover: size,
    bounds: { left: 0, top: 0, width: stageSize.width, height: stageSize.height },
    frame: frameOffset,
    safeInsets,
    preferredPlacement,
    gap,
    margin,
  });

  const maxHeight = Math.max(80, Math.floor(stageSize.height - Math.min(margin, 12) * 2));

  const node = (
    <div
      ref={popoverRef}
      role={role}
      data-floating-popover={dataPopoverKind}
      data-floating-placement={layout.placement}
      data-draw-chrome={dataDrawChrome ? 'true' : undefined}
      onPointerDown={onPointerDown}
      style={{
        position: 'absolute',
        left: layout.left,
        top: layout.top,
        maxWidth: layout.maxWidth,
        maxHeight,
        visibility: ready ? 'visible' : 'hidden',
      }}
      className={`pointer-events-auto z-40 overflow-y-auto ${className}`}
    >
      {children}
    </div>
  );

  if (portalHost && typeof document !== 'undefined') {
    return createPortal(node, portalHost);
  }
  return node;
};
