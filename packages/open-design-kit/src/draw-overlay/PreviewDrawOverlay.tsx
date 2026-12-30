'use client';

/**
 * Adapted from nexu-io/open-design apps/web/src/components/PreviewDrawOverlay.tsx (Apache-2.0).
 * Lets users draw boxes, freehand strokes, or inline text notes directly over a live HTML prototype,
 * inspects underlying DOM elements via iframe bridge, renders an annotated visual snapshot PNG,
 * and submits bounds + targeted DOM context + snapshot to the cloud Agent for surgical patching.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, GripVertical, PenTool, Send, Square, Trash2, Type, Undo2, X } from 'lucide-react';
import { useKitLocale, type KitUiLocale } from '../i18n';
import {
  applyHorizontalInsetsToBounds,
  clampFloatingToolbarPosition,
  computeAnchoredPopoverPosition,
  computeFloatingTextLabelPosition,
  computeFramedStageHorizontalClearance,
  computePendingPinAnchor,
  resizeNormalizedBoxFromCorner,
  type AnchoredPopoverInput,
  type AnchoredPopoverPosition,
  type DrawBoxCorner,
  type FloatingLabelInput,
  type FloatingLabelPosition,
  type FloatingPopoverPlacement,
  type FramedStageClearance,
  type HorizontalInsets,
  type NormalizedBounds,
  type PendingPinAnchorInput,
  type RectBox,
  type ResolvedPendingPinAnchor,
} from './geometry';
import {
  FloatingStagePopover,
  measureOverlayDrawerInsets,
  measureStageFrameMetrics,
  useOverlayDrawerInsets,
  useStageFrameMetrics,
  type StageFrameMetrics,
} from './FloatingStagePopover';

export {
  applyHorizontalInsetsToBounds,
  clampFloatingToolbarPosition,
  computeAnchoredPopoverPosition,
  computeFloatingTextLabelPosition,
  computeFramedStageHorizontalClearance,
  computePendingPinAnchor,
  measureOverlayDrawerInsets,
  measureStageFrameMetrics,
  resizeNormalizedBoxFromCorner,
  FloatingStagePopover,
  useOverlayDrawerInsets,
  useStageFrameMetrics,
  type AnchoredPopoverInput,
  type AnchoredPopoverPosition,
  type DrawBoxCorner,
  type FloatingLabelInput,
  type FloatingLabelPosition,
  type FloatingPopoverPlacement,
  type FramedStageClearance,
  type HorizontalInsets,
  type NormalizedBounds,
  type PendingPinAnchorInput,
  type RectBox,
  type ResolvedPendingPinAnchor,
  type StageFrameMetrics,
};

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : () => undefined;

export type DrawToolKind = 'box' | 'pen' | 'arrow' | 'text';

export interface InspectedRegionElement {
  id: string;
  tag: string;
  text: string;
  htmlSnippet: string;
  rect?: NormalizedBounds;
}

export interface DrawAnnotationSubmission {
  tool: DrawToolKind;
  note: string;
  bounds: NormalizedBounds | null;
  markCount: number;
  screenshotBase64?: string;
  targetedElements?: InspectedRegionElement[];
}

interface DrawRectMark {
  id: number;
  kind: 'box';
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DrawStrokeMark {
  id: number;
  kind: 'pen';
  points: { x: number; y: number }[];
}

interface DrawArrowMark {
  id: number;
  kind: 'arrow';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface DrawTextMark {
  id: number;
  kind: 'text';
  x: number;
  y: number;
  text: string;
}

export type DrawOverlayMark = DrawRectMark | DrawStrokeMark | DrawArrowMark | DrawTextMark;

export interface RegionInspectionResult {
  elements: InspectedRegionElement[];
  /** Clean true-pixel viewport base image captured inside the sandboxed iframe before host mark overlay */
  viewportScreenshotBase64?: string;
  /** Pre-composited screenshot fallback */
  screenshotBase64?: string;
}

export interface PreviewDrawOverlayProps {
  active: boolean;
  onClose: () => void;
  /**
   * Optional outer workspace stage container used as the floating host & drag bounds for
   * the annotation toolbar, inline text popover, and placed text badges. Escapes narrow
   * `overflow-hidden` mobile (390px) and tablet (768px) device frames cleanly.
   */
  floatingContainerRef?: React.RefObject<HTMLElement | null>;
  /** Default vertical offset for the undragged floating toolbar inside its floating host. */
  toolbarDefaultTop?: number;
  /** Minimum inner drag/clamp margin for the floating toolbar inside its floating host. */
  toolbarDragMargin?: number;
  /** Optional horizontal insets occupied by `< xl` floating overlay side drawers. */
  safeInsets?: HorizontalInsets | null;
  /** Optional callback reporting the live rendered height of the floating toolbar. */
  onToolbarHeightChange?: (height: number) => void;
  /** Optional layout signature (e.g. viewport/sidebars) triggering immediate geometry re-measurement. */
  layoutKey?: string;
  onInspectRegion?: (payload: {
    bounds: NormalizedBounds | null;
    marks: DrawOverlayMark[];
  }) => Promise<RegionInspectionResult>;
  onSubmitAnnotation: (submission: DrawAnnotationSubmission) => Promise<void> | void;
  locale?: KitUiLocale;
  children: React.ReactNode;
}

export function drawAnnotationMarksOnCanvas(
  ctx: CanvasRenderingContext2D,
  marks: readonly DrawOverlayMark[],
  width: number,
  height: number
): void {
  for (const m of marks) {
    if (m.kind === 'box') {
      const bx = m.x * width;
      const by = m.y * height;
      const bw = m.width * width;
      const bh = m.height * height;
      ctx.fillStyle = 'rgba(225, 29, 72, 0.1)';
      ctx.fillRect(bx, by, bw, bh);
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = '#e11d48';
      ctx.lineWidth = 2.5;
      ctx.strokeRect(bx, by, bw, bh);
      ctx.restore();
    } else if (m.kind === 'pen' && m.points.length > 1) {
      ctx.strokeStyle = '#e11d48';
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(m.points[0].x * width, m.points[0].y * height);
      for (let i = 1; i < m.points.length; i++) {
        ctx.lineTo(m.points[i].x * width, m.points[i].y * height);
      }
      ctx.stroke();
    } else if (m.kind === 'arrow') {
      const ax1 = m.x1 * width;
      const ay1 = m.y1 * height;
      const ax2 = m.x2 * width;
      const ay2 = m.y2 * height;
      const angle = Math.atan2(ay2 - ay1, ax2 - ax1);
      const headLen = 13;
      ctx.strokeStyle = '#e11d48';
      ctx.fillStyle = '#e11d48';
      ctx.lineWidth = 2.75;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(ax1, ay1);
      ctx.lineTo(ax2, ay2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(ax2, ay2);
      ctx.lineTo(
        ax2 - headLen * Math.cos(angle - Math.PI / 6),
        ay2 - headLen * Math.sin(angle - Math.PI / 6)
      );
      ctx.lineTo(
        ax2 - headLen * Math.cos(angle + Math.PI / 6),
        ay2 - headLen * Math.sin(angle + Math.PI / 6)
      );
      ctx.closePath();
      ctx.fill();
    } else if (m.kind === 'text') {
      const tx = m.x * width;
      const ty = m.y * height;
      ctx.font = 'bold 13px sans-serif';
      const metrics = ctx.measureText(m.text);
      const padX = 8;
      ctx.fillStyle = '#141413';
      ctx.fillRect(tx, ty - 14, metrics.width + padX * 2, 24);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(m.text, tx + padX, ty + 2);
    }
  }
}

/**
 * Composites user annotation marks over a true-pixel viewport base image returned by the
 * sandboxed iframe. Resolves `undefined` safely on timeout or decode error so callers fall
 * back seamlessly without blocking annotation submission.
 */
export function compositeAnnotationOnViewportPng(opts: {
  viewportScreenshotBase64?: string;
  marks: readonly DrawOverlayMark[];
  width?: number;
  height?: number;
  timeoutMs?: number;
}): Promise<string | undefined> {
  const baseUrl = (opts.viewportScreenshotBase64 || '').trim();
  if (
    !baseUrl ||
    !baseUrl.startsWith('data:image/') ||
    typeof document === 'undefined' ||
    typeof Image === 'undefined'
  ) {
    return Promise.resolve(undefined);
  }
  const timeoutMs = Math.max(80, opts.timeoutMs ?? 650);
  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const finish = (val: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const naturalW = img.naturalWidth || img.width || 0;
          const naturalH = img.naturalHeight || img.height || 0;
          const baseW = naturalW > 0 ? naturalW : Math.max(1, Math.round(opts.width || 960));
          const baseH = naturalH > 0 ? naturalH : Math.max(1, Math.round(opts.height || 600));
          const scale = baseW > 1100 ? 1100 / baseW : 1;
          const cw = Math.max(1, Math.round(baseW * scale));
          const ch = Math.max(1, Math.round(baseH * scale));
          const canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            finish(undefined);
            return;
          }
          ctx.drawImage(img, 0, 0, cw, ch);
          drawAnnotationMarksOnCanvas(ctx, opts.marks, cw, ch);
          finish(canvas.toDataURL('image/png'));
        } catch {
          finish(undefined);
        }
      };
      img.onerror = () => finish(undefined);
      img.src = baseUrl;
    } catch {
      finish(undefined);
    }
  });
}

/**
 * Generates an annotated PNG visual layout map combining the user's drawn marks (boxes,
 * strokes, text labels) and the live DOM element bounding boxes inspected inside the iframe,
 * safe across cross-origin / null-origin sandboxed iframes without triggering SecurityError.
 */
export function renderAnnotationSnapshotPng(
  marks: DrawOverlayMark[],
  targetedElements: InspectedRegionElement[],
  width = 960,
  height = 600
): string | undefined {
  if (typeof document === 'undefined') return undefined;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    // Background frame
    ctx.fillStyle = '#fafaf9';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = 'rgba(20,20,19,0.12)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, width - 2, height - 2);

    // Subtle 20px spatial grid
    ctx.strokeStyle = 'rgba(20,20,19,0.04)';
    ctx.lineWidth = 1;
    for (let x = 40; x < width; x += 40) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = 40; y < height; y += 40) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }

    // Draw inspected DOM element bounding boxes
    for (const el of targetedElements) {
      if (!el.rect) continue;
      const rx = el.rect.x * width;
      const ry = el.rect.y * height;
      const rw = Math.max(24, el.rect.width * width);
      const rh = Math.max(18, el.rect.height * height);
      ctx.fillStyle = 'rgba(20,20,19,0.05)';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = 'rgba(20,20,19,0.35)';
      ctx.lineWidth = 1.25;
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.fillStyle = '#141413';
      ctx.font = '11px monospace';
      ctx.fillText(`<${el.tag}#${el.id}> ${el.text.slice(0, 22)}`, rx + 5, Math.min(height - 6, ry + 14));
    }

    // Draw user annotation marks in crimson
    drawAnnotationMarksOnCanvas(ctx, marks, width, height);

    return canvas.toDataURL('image/png');
  } catch {
    return undefined;
  }
}

export const PreviewDrawOverlay: React.FC<PreviewDrawOverlayProps> = ({
  active,
  onClose,
  floatingContainerRef,
  toolbarDefaultTop = 12,
  toolbarDragMargin = 12,
  safeInsets = null,
  onToolbarHeightChange,
  layoutKey,
  onInspectRegion,
  onSubmitAnnotation,
  locale: localeProp,
  children,
}) => {
  const { tx } = useKitLocale(localeProp);
  const containerRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const toolbarDragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    lastClientX: number;
    lastClientY: number;
    originX: number;
    originY: number;
    hostW: number;
    hostH: number;
    toolbarW: number;
    toolbarH: number;
    moved: boolean;
  } | null>(null);
  const toolbarDragRafRef = useRef<number>(0);
  const toolbarPendingPosRef = useRef<{ x: number; y: number } | null>(null);
  const toolbarLatestPosRef = useRef<{ x: number; y: number } | null>(null);
  const drawContainerRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const drawMoveRafRef = useRef<number>(0);
  const pendingDrawPointRef = useRef<{ x: number; y: number } | null>(null);
  const activeDraftBoxRef = useRef<DrawRectMark | null>(null);
  const activeStrokeRef = useRef<DrawStrokeMark | null>(null);
  const activeDraftArrowRef = useRef<DrawArrowMark | null>(null);
  const activeDrawPointerIdRef = useRef<number | null>(null);
  const activeResizeRef = useRef<{
    id: number;
    corner: DrawBoxCorner;
    origin: NormalizedBounds;
  } | null>(null);
  const [floatingHost, setFloatingHost] = useState<HTMLElement | null>(null);
  const [toolbarPos, setToolbarPos] = useState<{ x: number; y: number } | null>(null);
  const [draggingToolbar, setDraggingToolbar] = useState(false);
  const [tool, setTool] = useState<DrawToolKind>('box');
  const [marks, setMarks] = useState<DrawOverlayMark[]>([]);
  const [draftBox, setDraftBox] = useState<DrawRectMark | null>(null);
  const [draftStroke, setDraftStroke] = useState<DrawStrokeMark | null>(null);
  const [draftArrow, setDraftArrow] = useState<DrawArrowMark | null>(null);
  const [pendingTextAt, setPendingTextAt] = useState<{ x: number; y: number } | null>(null);
  const [pendingTextVal, setPendingTextVal] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Resolve outer floating host synchronously before paint so SSR stays deterministic and client portals escape narrow frames on commit #1
  useIsomorphicLayoutEffect(() => {
    setFloatingHost(active ? floatingContainerRef?.current ?? null : null);
  }, [active, floatingContainerRef, layoutKey]);

  const activeFloatingHost = active
    ? floatingHost ?? (typeof document !== 'undefined' ? floatingContainerRef?.current ?? null : null)
    : null;

  // Measure both inner device frame (1:1 SVG space) and outer floating stage (toolbar & popover space)
  const stageMetrics = useStageFrameMetrics(floatingContainerRef, containerRef, active, layoutKey);
  const overlaySize = {
    width: stageMetrics.frameOffset.width,
    height: stageMetrics.frameOffset.height,
  };
  const hostSize = activeFloatingHost ? stageMetrics.stageSize : overlaySize;
  const hostFrameOffset = activeFloatingHost
    ? stageMetrics.frameOffset
    : { left: 0, top: 0, width: overlaySize.width, height: overlaySize.height };
  const effectiveSafeInsets = activeFloatingHost ? safeInsets : null;
  const safeInsetLeft = effectiveSafeInsets?.left ?? 0;
  const safeInsetRight = effectiveSafeInsets?.right ?? 0;
  const safeInsetsRef = useRef<HorizontalInsets | null>(effectiveSafeInsets);
  safeInsetsRef.current = effectiveSafeInsets;

  // Optional callback reporting live rendered height of the floating toolbar
  useIsomorphicLayoutEffect(() => {
    if (!onToolbarHeightChange) return;
    if (!active) {
      onToolbarHeightChange(0);
      return;
    }
    if (floatingContainerRef && !activeFloatingHost) return;
    const tb = toolbarRef.current;
    if (!tb) return;
    const report = () => {
      const h = Math.round(tb.getBoundingClientRect().height);
      if (h > 0) onToolbarHeightChange(h);
    };
    report();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(report);
    ro.observe(tb);
    return () => ro.disconnect();
  }, [active, floatingContainerRef, activeFloatingHost, onToolbarHeightChange, layoutKey]);

  // Cancel any pending rAF callbacks on unmount
  useEffect(() => {
    return () => {
      if (toolbarDragRafRef.current) {
        cancelAnimationFrame(toolbarDragRafRef.current);
        toolbarDragRafRef.current = 0;
      }
      if (drawMoveRafRef.current) {
        cancelAnimationFrame(drawMoveRafRef.current);
        drawMoveRafRef.current = 0;
      }
    };
  }, []);

  // Reset transient drag/draft UI whenever the draw overlay closes so reopening starts cleanly aligned
  useEffect(() => {
    if (active) return;
    if (toolbarDragRafRef.current) {
      cancelAnimationFrame(toolbarDragRafRef.current);
      toolbarDragRafRef.current = 0;
    }
    if (drawMoveRafRef.current) {
      cancelAnimationFrame(drawMoveRafRef.current);
      drawMoveRafRef.current = 0;
    }
    toolbarDragRef.current = null;
    toolbarPendingPosRef.current = null;
    toolbarLatestPosRef.current = null;
    drawContainerRectRef.current = null;
    pendingDrawPointRef.current = null;
    activeDraftBoxRef.current = null;
    activeStrokeRef.current = null;
    activeDraftArrowRef.current = null;
    activeDrawPointerIdRef.current = null;
    activeResizeRef.current = null;
    setDraggingToolbar(false);
    setToolbarPos(null);
    setPendingTextAt(null);
    setPendingTextVal('');
    setDraftBox(null);
    setDraftStroke(null);
    setDraftArrow(null);
  }, [active]);

  // Keep dragged floating toolbar cleanly clamped inside unobstructed stage bounds when resizing or toggling drawers
  useIsomorphicLayoutEffect(() => {
    if (!active || !toolbarPos || draggingToolbar) return;
    const tb = toolbarRef.current;
    if (!tb) return;
    const tbRect = tb.getBoundingClientRect();
    if (tbRect.width <= 0 || tbRect.height <= 0) return;
    const clamped = clampFloatingToolbarPosition(
      toolbarPos,
      hostSize,
      { width: tbRect.width, height: tbRect.height },
      toolbarDragMargin,
      effectiveSafeInsets
    );
    if (clamped.x !== toolbarPos.x || clamped.y !== toolbarPos.y) {
      setToolbarPos(clamped);
    }
  }, [
    active,
    draggingToolbar,
    hostSize.width,
    hostSize.height,
    safeInsetLeft,
    safeInsetRight,
    toolbarPos,
    toolbarDragMargin,
  ]);

  const applyToolbarDomPos = (pos: { x: number; y: number }) => {
    const tb = toolbarRef.current;
    if (!tb) return;
    tb.style.left = `${pos.x}px`;
    tb.style.top = `${pos.y}px`;
    tb.style.transform = '';
    tb.setAttribute('data-hidesign-floating-dragged', 'true');
  };

  const flushToolbarDragPos = () => {
    if (toolbarDragRafRef.current) {
      cancelAnimationFrame(toolbarDragRafRef.current);
      toolbarDragRafRef.current = 0;
    }
    const nextPos = toolbarPendingPosRef.current ?? toolbarLatestPosRef.current;
    toolbarPendingPosRef.current = null;
    toolbarLatestPosRef.current = null;
    if (!nextPos) return;
    applyToolbarDomPos(nextPos);
    setToolbarPos((prev) =>
      prev && prev.x === nextPos.x && prev.y === nextPos.y ? prev : nextPos
    );
  };

  const applyToolbarDragClientPos = (clientX: number, clientY: number) => {
    const drag = toolbarDragRef.current;
    if (!drag) return;
    if (drag.moved && drag.lastClientX === clientX && drag.lastClientY === clientY) return;
    drag.lastClientX = clientX;
    drag.lastClientY = clientY;
    const dx = clientX - drag.startClientX;
    const dy = clientY - drag.startClientY;
    if (!drag.moved && Math.hypot(dx, dy) < 2) return;
    drag.moved = true;
    const nextPos = clampFloatingToolbarPosition(
      {
        x: drag.originX + dx,
        y: drag.originY + dy,
      },
      {
        width: drag.hostW,
        height: drag.hostH,
      },
      { width: drag.toolbarW, height: drag.toolbarH },
      toolbarDragMargin,
      safeInsetsRef.current
    );
    toolbarPendingPosRef.current = nextPos;
    if (!toolbarDragRafRef.current) {
      toolbarDragRafRef.current = requestAnimationFrame(() => {
        toolbarDragRafRef.current = 0;
        const pending = toolbarPendingPosRef.current;
        toolbarPendingPosRef.current = null;
        if (!pending) return;
        toolbarLatestPosRef.current = pending;
        applyToolbarDomPos(pending);
      });
    }
  };

  // Window-level pointer fallback ensures dragging stays uninterrupted even if setPointerCapture is unavailable or lost
  useEffect(() => {
    if (!draggingToolbar) return;
    const finishWindowDrag = () => {
      flushToolbarDragPos();
      toolbarDragRef.current = null;
      setDraggingToolbar(false);
    };
    const onWindowMove = (ev: PointerEvent) => {
      const drag = toolbarDragRef.current;
      if (!drag || drag.pointerId !== ev.pointerId) return;
      if (ev.pointerType === 'mouse' && (ev.buttons & 1) === 0) {
        finishWindowDrag();
        return;
      }
      applyToolbarDragClientPos(ev.clientX, ev.clientY);
    };
    const onWindowUp = (ev: PointerEvent) => {
      const drag = toolbarDragRef.current;
      if (!drag || drag.pointerId !== ev.pointerId) return;
      finishWindowDrag();
    };
    window.addEventListener('pointermove', onWindowMove, true);
    window.addEventListener('pointerup', onWindowUp, true);
    window.addEventListener('pointercancel', onWindowUp, true);
    window.addEventListener('blur', finishWindowDrag);
    return () => {
      window.removeEventListener('pointermove', onWindowMove, true);
      window.removeEventListener('pointerup', onWindowUp, true);
      window.removeEventListener('pointercancel', onWindowUp, true);
      window.removeEventListener('blur', finishWindowDrag);
    };
  }, [draggingToolbar, toolbarDragMargin]);

  const handleToolbarPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, select, a')) return;
    const dragHostEl = floatingContainerRef?.current || containerRef.current;
    const toolbarEl = toolbarRef.current;
    if (!dragHostEl || !toolbarEl) return;

    e.preventDefault();
    e.stopPropagation();
    const hostRect = dragHostEl.getBoundingClientRect();
    const toolbarRect = toolbarEl.getBoundingClientRect();
    const originX = toolbarRect.left - (hostRect.left + dragHostEl.clientLeft);
    const originY = toolbarRect.top - (hostRect.top + dragHostEl.clientTop);

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // window-level listeners remain active as fallback
    }

    toolbarPendingPosRef.current = null;
    toolbarLatestPosRef.current = null;
    toolbarDragRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
      originX,
      originY,
      hostW: dragHostEl.clientWidth || hostRect.width,
      hostH: dragHostEl.clientHeight || hostRect.height,
      toolbarW: toolbarRect.width,
      toolbarH: toolbarRect.height,
      moved: false,
    };
    setDraggingToolbar(true);
  };

  const handleToolbarPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = toolbarDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();
    applyToolbarDragClientPos(e.clientX, e.clientY);
  };

  const lastToolbarTouchTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

  const handleToolbarPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = toolbarDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if already released
    }
    const wasStationaryTap = !drag.moved && e.type !== 'pointercancel';
    flushToolbarDragPos();
    toolbarDragRef.current = null;
    setDraggingToolbar(false);

    if (wasStationaryTap && e.pointerType !== 'mouse') {
      const now = Date.now();
      const prev = lastToolbarTouchTapRef.current;
      if (
        prev &&
        now - prev.time <= 360 &&
        Math.abs(e.clientX - prev.x) <= 26 &&
        Math.abs(e.clientY - prev.y) <= 26
      ) {
        lastToolbarTouchTapRef.current = null;
        toolbarLatestPosRef.current = null;
        setToolbarPos(null);
      } else {
        lastToolbarTouchTapRef.current = { time: now, x: e.clientX, y: e.clientY };
      }
    } else if (drag.moved) {
      lastToolbarTouchTapRef.current = null;
    }
  };

  // Close inline text input first, then exit draw overlay on Escape
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('[data-hidesign-notifications-popover="true"]')) return;
      e.preventDefault();
      if (pendingTextAt) {
        setPendingTextAt(null);
        setPendingTextVal('');
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, pendingTextAt, onClose]);

  const getRelPoint = (
    e: React.PointerEvent<HTMLDivElement>,
    cachedRect?: { left: number; top: number; width: number; height: number } | null
  ) => {
    const rect = cachedRect || containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
  };

  const cacheDrawContainerRect = () => {
    const rect = containerRef.current?.getBoundingClientRect();
    drawContainerRectRef.current =
      rect && rect.width > 0 && rect.height > 0
        ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        : null;
    return drawContainerRectRef.current;
  };

  const flushPendingDrawFrame = () => {
    drawMoveRafRef.current = 0;
    const pt = pendingDrawPointRef.current;
    pendingDrawPointRef.current = null;
    const resize = activeResizeRef.current;
    if (resize && pt) {
      const nextBounds = resizeNormalizedBoxFromCorner(resize.origin, resize.corner, pt);
      setMarks((prev) =>
        prev.map((m) =>
          m.kind === 'box' && m.id === resize.id ? { ...m, ...nextBounds } : m
        )
      );
      return;
    }
    const box = activeDraftBoxRef.current;
    if (box && pt) {
      const updated: DrawRectMark = { ...box, width: pt.x - box.x, height: pt.y - box.y };
      activeDraftBoxRef.current = updated;
      setDraftBox(updated);
      return;
    }
    const arrow = activeDraftArrowRef.current;
    if (arrow && pt) {
      const updated: DrawArrowMark = { ...arrow, x2: pt.x, y2: pt.y };
      activeDraftArrowRef.current = updated;
      setDraftArrow(updated);
      return;
    }
    const stroke = activeStrokeRef.current;
    if (stroke) {
      setDraftStroke({ ...stroke, points: stroke.points.slice() });
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!active) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (
      activeDrawPointerIdRef.current !== null &&
      activeDrawPointerIdRef.current !== e.pointerId
    ) {
      return;
    }
    if ((e.target as HTMLElement).closest('[data-draw-chrome="true"]')) return;
    const cachedRect = cacheDrawContainerRect();
    const pt = getRelPoint(e, cachedRect);
    if (tool === 'box') {
      setPendingTextAt(null);
      activeDrawPointerIdRef.current = e.pointerId;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic pointer events without active pointerId
      }
      const nextBox: DrawRectMark = { id: Date.now(), kind: 'box', x: pt.x, y: pt.y, width: 0, height: 0 };
      activeDraftBoxRef.current = nextBox;
      setDraftBox(nextBox);
    } else if (tool === 'pen') {
      setPendingTextAt(null);
      activeDrawPointerIdRef.current = e.pointerId;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic pointer events without active pointerId
      }
      const nextStroke: DrawStrokeMark = { id: Date.now(), kind: 'pen', points: [pt] };
      activeStrokeRef.current = nextStroke;
      setDraftStroke({ ...nextStroke, points: [pt] });
    } else if (tool === 'arrow') {
      setPendingTextAt(null);
      activeDrawPointerIdRef.current = e.pointerId;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic pointer events without active pointerId
      }
      const nextArrow: DrawArrowMark = {
        id: Date.now(),
        kind: 'arrow',
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
      };
      activeDraftArrowRef.current = nextArrow;
      setDraftArrow(nextArrow);
    } else if (tool === 'text') {
      setPendingTextAt(pt);
      setPendingTextVal('');
    }
  };

  const handleStartCornerResize = (
    e: React.PointerEvent<HTMLDivElement>,
    mark: DrawRectMark,
    corner: DrawBoxCorner
  ) => {
    if (
      activeDrawPointerIdRef.current !== null &&
      activeDrawPointerIdRef.current !== e.pointerId
    ) {
      return;
    }
    e.stopPropagation();
    e.preventDefault();
    activeDrawPointerIdRef.current = e.pointerId;
    cacheDrawContainerRect();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
    activeResizeRef.current = {
      id: mark.id,
      corner,
      origin: { x: mark.x, y: mark.y, width: mark.width, height: mark.height },
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!active) return;
    if (
      activeDrawPointerIdRef.current !== null &&
      e.pointerId !== activeDrawPointerIdRef.current
    ) {
      return;
    }
    if (
      !activeResizeRef.current &&
      !activeDraftBoxRef.current &&
      !activeDraftArrowRef.current &&
      !activeStrokeRef.current
    ) {
      return;
    }
    const pt = getRelPoint(e, drawContainerRectRef.current);
    if (activeStrokeRef.current) {
      const pts = activeStrokeRef.current.points;
      const last = pts[pts.length - 1];
      if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 0.0012) {
        pts.push(pt);
      }
    } else {
      pendingDrawPointRef.current = pt;
    }
    if (!drawMoveRafRef.current) {
      drawMoveRafRef.current = requestAnimationFrame(flushPendingDrawFrame);
    }
  };

  const handlePointerUp = (e?: React.PointerEvent<HTMLDivElement>) => {
    if (
      e &&
      activeDrawPointerIdRef.current !== null &&
      e.pointerId !== activeDrawPointerIdRef.current
    ) {
      return;
    }
    activeDrawPointerIdRef.current = null;
    if (drawMoveRafRef.current) {
      cancelAnimationFrame(drawMoveRafRef.current);
      flushPendingDrawFrame();
    }
    drawContainerRectRef.current = null;
    pendingDrawPointRef.current = null;
    if (activeResizeRef.current) {
      activeResizeRef.current = null;
    }
    const finalBox = activeDraftBoxRef.current;
    if (finalBox) {
      activeDraftBoxRef.current = null;
      const normX = finalBox.width < 0 ? finalBox.x + finalBox.width : finalBox.x;
      const normY = finalBox.height < 0 ? finalBox.y + finalBox.height : finalBox.y;
      const normW = Math.abs(finalBox.width);
      const normH = Math.abs(finalBox.height);
      if (normW > 0.01 && normH > 0.01) {
        setMarks((prev) => [
          ...prev,
          { id: finalBox.id, kind: 'box', x: normX, y: normY, width: normW, height: normH },
        ]);
      }
      setDraftBox(null);
    }
    const finalArrow = activeDraftArrowRef.current;
    if (finalArrow) {
      activeDraftArrowRef.current = null;
      if (Math.hypot(finalArrow.x2 - finalArrow.x1, finalArrow.y2 - finalArrow.y1) > 0.015) {
        setMarks((prev) => [...prev, finalArrow]);
      }
      setDraftArrow(null);
    }
    const finalStroke = activeStrokeRef.current;
    if (finalStroke) {
      activeStrokeRef.current = null;
      if (finalStroke.points.length > 2) {
        setMarks((prev) => [...prev, { ...finalStroke, points: finalStroke.points.slice() }]);
      }
      setDraftStroke(null);
    }
  };

  const commitInlineText = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!pendingTextAt) return;
    const trimmed = pendingTextVal.trim();
    if (trimmed) {
      setMarks((prev) => [
        ...prev,
        { id: Date.now(), kind: 'text', x: pendingTextAt.x, y: pendingTextAt.y, text: trimmed },
      ]);
    }
    setPendingTextAt(null);
    setPendingTextVal('');
  };

  const computeUnionBounds = (): NormalizedBounds | null => {
    if (marks.length === 0) return null;
    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    marks.forEach((m) => {
      if (m.kind === 'box') {
        minX = Math.min(minX, m.x);
        minY = Math.min(minY, m.y);
        maxX = Math.max(maxX, m.x + m.width);
        maxY = Math.max(maxY, m.y + m.height);
      } else if (m.kind === 'pen') {
        m.points.forEach((p) => {
          minX = Math.min(minX, p.x);
          minY = Math.min(minY, p.y);
          maxX = Math.max(maxX, p.x);
          maxY = Math.max(maxY, p.y);
        });
      } else if (m.kind === 'arrow') {
        minX = Math.min(minX, m.x1, m.x2);
        minY = Math.min(minY, m.y1, m.y2);
        maxX = Math.max(maxX, m.x1, m.x2);
        maxY = Math.max(maxY, m.y1, m.y2);
      } else {
        minX = Math.min(minX, m.x);
        minY = Math.min(minY, m.y);
        maxX = Math.max(maxX, m.x + 0.1);
        maxY = Math.max(maxY, m.y + 0.05);
      }
    });
    return { x: minX, y: minY, width: Math.max(0.01, maxX - minX), height: Math.max(0.01, maxY - minY) };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const combinedNote = [
      ...marks.filter((m): m is DrawTextMark => m.kind === 'text').map((m) => m.text),
      note.trim(),
    ]
      .filter(Boolean)
      .join('；');
    if (!combinedNote && marks.length === 0) return;
    setSubmitting(true);
    try {
      const bounds = computeUnionBounds();
      let targetedElements: InspectedRegionElement[] = [];
      let viewportBaseScreenshot: string | undefined;
      let preCompositedScreenshot: string | undefined;
      if (onInspectRegion) {
        try {
          const inspected = await Promise.race<RegionInspectionResult>([
            onInspectRegion({ bounds, marks }),
            new Promise<RegionInspectionResult>((resolve) =>
              setTimeout(() => resolve({ elements: [] }), 2200)
            ),
          ]);
          targetedElements = inspected.elements || [];
          viewportBaseScreenshot = inspected.viewportScreenshotBase64;
          preCompositedScreenshot = inspected.screenshotBase64;
        } catch {
          targetedElements = [];
        }
      }
      const rect = containerRef.current?.getBoundingClientRect();
      const snapWidth = Math.round(rect?.width || 960);
      const snapHeight = Math.round(rect?.height || 600);
      const hostComposited = viewportBaseScreenshot
        ? await compositeAnnotationOnViewportPng({
            viewportScreenshotBase64: viewportBaseScreenshot,
            marks,
            width: snapWidth,
            height: snapHeight,
          })
        : undefined;
      const screenshotBase64 =
        hostComposited ||
        preCompositedScreenshot ||
        renderAnnotationSnapshotPng(marks, targetedElements, snapWidth, snapHeight);

      const submission: DrawAnnotationSubmission = {
        tool,
        note:
          combinedNote ||
          tx(
            '请优化红框圈选区域的视觉层级与布局',
            'Please refine the visual hierarchy and layout of the highlighted region'
          ),
        bounds,
        markCount: marks.length,
        screenshotBase64,
        targetedElements,
      };
      // Dismiss the overlay immediately once the snapshot is captured so the canvas is never frozen during the LLM stream
      setMarks([]);
      setNote('');
      setPendingTextAt(null);
      setSubmitting(false);
      onClose();
      void Promise.resolve(onSubmitAnnotation(submission));
    } catch {
      setSubmitting(false);
    }
  };

  return (
    <div ref={containerRef} className="relative h-full w-full">
      {children}

      {active && (
        <div
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className="absolute inset-0 z-30 touch-none select-none cursor-crosshair bg-black/[0.03]"
        >
          {/* 1:1 Pixel-Space SVG Annotation Marks Layer (uniform 2px strokes & crisp 6/4 dashes across all aspect ratios) */}
          <svg
            data-draw-svg="true"
            viewBox={`0 0 ${Math.max(1, Math.round(overlaySize.width))} ${Math.max(1, Math.round(overlaySize.height))}`}
            className="pointer-events-none h-full w-full"
          >
            {marks.map((m) =>
              m.kind === 'box' ? (
                <rect
                  key={m.id}
                  x={m.x * overlaySize.width}
                  y={m.y * overlaySize.height}
                  width={m.width * overlaySize.width}
                  height={m.height * overlaySize.height}
                  rx={4}
                  fill="rgba(225, 29, 72, 0.08)"
                  stroke="#e11d48"
                  strokeWidth={2}
                  strokeDasharray="6 4"
                />
              ) : m.kind === 'pen' ? (
                <polyline
                  key={m.id}
                  fill="none"
                  stroke="#e11d48"
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={m.points
                    .map((p) => `${p.x * overlaySize.width},${p.y * overlaySize.height}`)
                    .join(' ')}
                />
              ) : m.kind === 'arrow' ? (
                (() => {
                  const ax1 = m.x1 * overlaySize.width;
                  const ay1 = m.y1 * overlaySize.height;
                  const ax2 = m.x2 * overlaySize.width;
                  const ay2 = m.y2 * overlaySize.height;
                  const angle = Math.atan2(ay2 - ay1, ax2 - ax1);
                  const headLen = 12;
                  const p1x = ax2 - headLen * Math.cos(angle - Math.PI / 6);
                  const p1y = ay2 - headLen * Math.sin(angle - Math.PI / 6);
                  const p2x = ax2 - headLen * Math.cos(angle + Math.PI / 6);
                  const p2y = ay2 - headLen * Math.sin(angle + Math.PI / 6);
                  return (
                    <g key={m.id} data-draw-arrow="true">
                      <line
                        x1={ax1}
                        y1={ay1}
                        x2={ax2}
                        y2={ay2}
                        stroke="#e11d48"
                        strokeWidth={2.5}
                        strokeLinecap="round"
                      />
                      <polygon
                        points={`${ax2},${ay2} ${p1x},${p1y} ${p2x},${p2y}`}
                        fill="#e11d48"
                      />
                    </g>
                  );
                })()
              ) : null
            )}

            {draftBox && (
              <rect
                x={(draftBox.width < 0 ? draftBox.x + draftBox.width : draftBox.x) * overlaySize.width}
                y={(draftBox.height < 0 ? draftBox.y + draftBox.height : draftBox.y) * overlaySize.height}
                width={Math.abs(draftBox.width) * overlaySize.width}
                height={Math.abs(draftBox.height) * overlaySize.height}
                rx={4}
                fill="rgba(225, 29, 72, 0.12)"
                stroke="#e11d48"
                strokeWidth={2}
                strokeDasharray="6 4"
              />
            )}

            {draftStroke && (
              <polyline
                fill="none"
                stroke="#e11d48"
                strokeWidth={2.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                points={draftStroke.points
                  .map((p) => `${p.x * overlaySize.width},${p.y * overlaySize.height}`)
                  .join(' ')}
              />
            )}

            {draftArrow &&
              (() => {
                const ax1 = draftArrow.x1 * overlaySize.width;
                const ay1 = draftArrow.y1 * overlaySize.height;
                const ax2 = draftArrow.x2 * overlaySize.width;
                const ay2 = draftArrow.y2 * overlaySize.height;
                const angle = Math.atan2(ay2 - ay1, ax2 - ax1);
                const headLen = 12;
                const p1x = ax2 - headLen * Math.cos(angle - Math.PI / 6);
                const p1y = ay2 - headLen * Math.sin(angle - Math.PI / 6);
                const p2x = ax2 - headLen * Math.cos(angle + Math.PI / 6);
                const p2y = ay2 - headLen * Math.sin(angle + Math.PI / 6);
                return (
                  <g data-draw-arrow-draft="true">
                    <line
                      x1={ax1}
                      y1={ay1}
                      x2={ax2}
                      y2={ay2}
                      stroke="#e11d48"
                      strokeWidth={2.5}
                      strokeLinecap="round"
                    />
                    <polygon
                      points={`${ax2},${ay2} ${p1x},${p1y} ${p2x},${p2y}`}
                      fill="#e11d48"
                    />
                  </g>
                );
              })()}
          </svg>

          {/* Interactive Corner Resize Handles for Drawn Boxes */}
          {marks
            .filter((m): m is DrawRectMark => m.kind === 'box')
            .map((m) => (
              <React.Fragment key={`handles-${m.id}`}>
                {(
                  [
                    { corner: 'nw', left: m.x, top: m.y, cursor: 'cursor-nwse-resize' },
                    { corner: 'ne', left: m.x + m.width, top: m.y, cursor: 'cursor-nesw-resize' },
                    { corner: 'sw', left: m.x, top: m.y + m.height, cursor: 'cursor-nesw-resize' },
                    { corner: 'se', left: m.x + m.width, top: m.y + m.height, cursor: 'cursor-nwse-resize' },
                  ] as Array<{ corner: DrawBoxCorner; left: number; top: number; cursor: string }>
                ).map((h) => (
                  <div
                    key={`${m.id}-${h.corner}`}
                    data-draw-chrome="true"
                    data-draw-handle={h.corner}
                    onPointerDown={(e) => handleStartCornerResize(e, m, h.corner)}
                    onPointerMove={(e) => {
                      e.stopPropagation();
                      handlePointerMove(e);
                    }}
                    onPointerUp={(e) => {
                      e.stopPropagation();
                      handlePointerUp(e);
                    }}
                    onPointerCancel={(e) => {
                      e.stopPropagation();
                      handlePointerUp(e);
                    }}
                    style={{ left: `${h.left * 100}%`, top: `${h.top * 100}%` }}
                    className={`absolute z-30 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 touch-none rounded-[2px] border-[1.5px] border-[#e11d48] bg-white shadow-xs transition-transform after:absolute after:-inset-2.5 after:content-[''] hover:scale-125 ${h.cursor}`}
                    title={tx('拖拽调整圈选框大小', 'Drag to resize selection box')}
                  />
                ))}
              </React.Fragment>
            ))}

          {/* Exact Click Anchor Dot for Inline Text Annotation */}
          {pendingTextAt && (
            <span
              aria-hidden="true"
              style={{
                left: `${pendingTextAt.x * 100}%`,
                top: `${pendingTextAt.y * 100}%`,
              }}
              className="pointer-events-none absolute z-30 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#e11d48] ring-2 ring-white shadow-sm"
            />
          )}

          {/* Floating Text Pin Labels (portaled into outer stage so edge notes never clip inside 390px mobile frame) */}
          {(() => {
            const textMarks = marks.filter((m): m is DrawTextMark => m.kind === 'text');
            if (textMarks.length === 0) return null;
            const labelsNode = (
              <>
                {textMarks.map((m) => {
                  const pos = computeFloatingTextLabelPosition({
                    point: { x: m.x, y: m.y },
                    frame: hostFrameOffset,
                    stage: hostSize,
                    safeInsets: effectiveSafeInsets,
                    margin: 12,
                  });
                  return (
                    <div
                      key={m.id}
                      data-draw-text-label="true"
                      style={{
                        position: 'absolute',
                        ...(pos.align === 'left' ? { left: pos.left } : { right: pos.right }),
                        top: pos.top,
                        maxWidth: pos.maxWidth,
                      }}
                      className="pointer-events-none z-[35] -translate-y-1/2 truncate rounded-[6px] bg-[#141413] px-2 py-0.5 text-[11px] font-medium text-white shadow-sm"
                    >
                      {m.text}
                    </div>
                  );
                })}
              </>
            );
            return activeFloatingHost && typeof document !== 'undefined'
              ? createPortal(labelsNode, activeFloatingHost)
              : labelsNode;
          })()}

          {/* Draggable Floating Annotation Toolbar + Prompt Bar (portaled into outer stage so narrow mobile/tablet previews never clip it and users can drag it freely) */}
          {(() => {
            const padBoth = Math.max(8, toolbarDragMargin * 2);
            const corridor =
              activeFloatingHost &&
              stageMetrics.measured &&
              (safeInsetLeft > 0 || safeInsetRight > 0)
                ? applyHorizontalInsetsToBounds(
                    { left: 0, top: 0, width: hostSize.width, height: hostSize.height },
                    effectiveSafeInsets,
                    240
                  )
                : null;
            const toolbarWidthStyle: string | number = corridor
              ? Math.min(672, Math.max(200, Math.floor(corridor.width - padBoth)))
              : `min(672px, calc(100% - ${padBoth}px))`;
            const defaultCenterLeft: string | number = corridor
              ? Math.round(corridor.left + corridor.width / 2)
              : '50%';
            const renderToolbarPos =
              draggingToolbar && toolbarLatestPosRef.current
                ? toolbarLatestPosRef.current
                : toolbarPos;
            const toolbarNode = (
              <div
                ref={toolbarRef}
                data-draw-chrome="true"
                data-draw-toolbar="true"
                data-hidesign-top-region="draw-overlay-toolbar"
                data-hidesign-floating-dragged={renderToolbarPos ? 'true' : undefined}
                data-hidesign-floating-pos={
                  !draggingToolbar && toolbarPos ? `${toolbarPos.x},${toolbarPos.y}` : undefined
                }
                onPointerDown={handleToolbarPointerDown}
                onPointerMove={handleToolbarPointerMove}
                onPointerUp={handleToolbarPointerUp}
                onPointerCancel={handleToolbarPointerUp}
                onDoubleClick={(e) => {
                  const target = e.target as HTMLElement | null;
                  if (target?.closest('button, input, textarea, select, a')) return;
                  e.stopPropagation();
                  toolbarLatestPosRef.current = null;
                  setToolbarPos(null);
                }}
                style={
                  renderToolbarPos
                    ? {
                        position: 'absolute',
                        left: renderToolbarPos.x,
                        top: renderToolbarPos.y,
                        width: toolbarWidthStyle,
                      }
                    : {
                        position: 'absolute',
                        top: toolbarDefaultTop,
                        left: defaultCenterLeft,
                        transform: 'translateX(-50%)',
                        width: toolbarWidthStyle,
                      }
                }
                className={`pointer-events-auto z-40 flex flex-wrap items-center gap-2 rounded-[11px] border border-black/[0.12] bg-white/96 p-[4px] backdrop-blur-md touch-none ${
                  draggingToolbar
                    ? 'cursor-grabbing select-none shadow-[0_16px_38px_rgba(20,20,19,0.2)] ring-1 ring-black/[0.08]'
                    : 'cursor-grab shadow-[0_10px_28px_rgba(20,20,19,0.12)]'
                }`}
              >
                <div
                  data-draw-toolbar-handle="true"
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    toolbarLatestPosRef.current = null;
                    setToolbarPos(null);
                  }}
                  title={tx(
                    '按住拖动移动工具栏位置（双击复位到顶部居中）',
                    'Drag to move toolbar (double-click to reset to top center)'
                  )}
                  className="flex h-8 w-5 shrink-0 items-center justify-center rounded-[6px] text-[#9b9a94] transition hover:bg-black/[0.05] hover:text-[#141413]"
                >
                  <GripVertical className="h-3.5 w-3.5" />
                </div>

                <div className="flex h-8 shrink-0 items-center gap-0.5 rounded-[6px] bg-[#f4f4f2] p-[2px]">
                  {(
                    [
                      { id: 'box', icon: <Square className="h-3.5 w-3.5" />, title: tx('框选区域', 'Region Box') },
                      { id: 'pen', icon: <PenTool className="h-3.5 w-3.5" />, title: tx('手绘标记', 'Freehand Mark') },
                      { id: 'arrow', icon: <ArrowUpRight className="h-3.5 w-3.5" />, title: tx('箭头标注', 'Arrow Mark') },
                      { id: 'text', icon: <Type className="h-3.5 w-3.5" />, title: tx('文字说明', 'Text Callout') },
                    ] as { id: DrawToolKind; icon: React.ReactNode; title: string }[]
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setTool(item.id)}
                      title={item.title}
                      aria-label={item.title}
                      className={`grid h-full w-[22px] place-items-center rounded-[4px] transition ${
                        tool === item.id ? 'bg-[#141413] text-white' : 'text-[#666560] hover:text-[#141413]'
                      }`}
                    >
                      {item.icon}
                    </button>
                  ))}
                </div>

                <form onSubmit={handleSubmit} className="flex min-w-[200px] flex-1 items-center gap-1.5">
                  <input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={tx('框选区域后，描述具体改动...', 'Mark an area and describe the change...')}
                    className="h-8 min-w-0 flex-1 rounded-[6px] border border-black/[0.09] bg-[#f8f8f7] px-2.5 text-xs text-[#141413] outline-none focus:border-black/[0.28] focus:bg-white"
                  />
                  <button
                    type="submit"
                    disabled={submitting || (!note.trim() && marks.length === 0)}
                    className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-transparent bg-[#141413] px-3 text-xs font-medium text-white hover:bg-[#2b2b28] disabled:bg-[#e5e5e2] disabled:text-[#a2a19b]"
                  >
                    <Send className="h-3 w-3 shrink-0" />{' '}
                    {submitting ? tx('处理中...', 'Applying...') : tx('发送修改', 'Apply Edit')}
                  </button>
                </form>

                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => setMarks((prev) => prev.slice(0, -1))}
                    disabled={marks.length === 0}
                    className="grid h-8 w-8 place-items-center rounded-[6px] text-zinc-500 hover:bg-zinc-100 disabled:opacity-30"
                    title={tx('撤销', 'Undo')}
                    aria-label={tx('撤销', 'Undo')}
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setMarks([])}
                    disabled={marks.length === 0}
                    className="grid h-8 w-8 place-items-center rounded-[6px] text-zinc-500 hover:bg-zinc-100 disabled:opacity-30"
                    title={tx('清空标记', 'Clear marks')}
                    aria-label={tx('清空标记', 'Clear marks')}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="grid h-8 w-8 place-items-center rounded-[6px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                    title={tx('退出圈选标注', 'Exit draw overlay')}
                    aria-label={tx('退出圈选标注', 'Exit draw overlay')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
            return activeFloatingHost && typeof document !== 'undefined'
              ? createPortal(toolbarNode, activeFloatingHost)
              : toolbarNode;
          })()}

          {/* Non-blocking Floating Inline Text Annotation Popover (rendered after toolbar so it always paints above when annotating near top edge) */}
          {pendingTextAt && (
            <FloatingStagePopover
              anchor={{
                x: hostFrameOffset.left + pendingTextAt.x * hostFrameOffset.width,
                y: hostFrameOffset.top + pendingTextAt.y * hostFrameOffset.height,
                width: 10,
                height: 10,
              }}
              stageSize={hostSize}
              frameOffset={hostFrameOffset}
              safeInsets={effectiveSafeInsets}
              estimatedWidth={252}
              estimatedHeight={40}
              preferredPlacement="below"
              gap={10}
              margin={12}
              ready={stageMetrics.measured}
              portalHost={activeFloatingHost}
              dataPopoverKind="draw-text-input"
              dataDrawChrome
              onPointerDown={(e) => e.stopPropagation()}
              className="rounded-[9px] border border-black/[0.16] bg-white p-[3px] shadow-[0_8px_24px_rgba(20,20,19,0.16)]"
            >
              <form
                data-draw-chrome="true"
                onSubmit={commitInlineText}
                className="flex items-center gap-1"
              >
                <input
                  autoFocus
                  value={pendingTextVal}
                  onChange={(e) => setPendingTextVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setPendingTextAt(null);
                      setPendingTextVal('');
                    }
                  }}
                  placeholder={tx('输入标注文字...', 'Enter callout text...')}
                  className="h-7 min-w-0 w-44 flex-1 rounded-[5px] bg-[#f8f8f7] px-2 text-[11.5px] text-[#141413] outline-none focus:bg-white"
                />
                <button
                  type="submit"
                  className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-[5px] bg-[#141413] px-2 text-[11px] font-medium text-white"
                >
                  {tx('添加', 'Add')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPendingTextAt(null);
                    setPendingTextVal('');
                  }}
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-[5px] text-[#8e8d87] hover:text-[#141413]"
                >
                  <X className="h-3 w-3" />
                </button>
              </form>
            </FloatingStagePopover>
          )}
        </div>
      )}
    </div>
  );
};
