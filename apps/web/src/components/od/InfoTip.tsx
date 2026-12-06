'use client';

import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Info } from 'lucide-react';
import {
  computeInfoTipPosition,
  isTriggerClippedByAncestors,
  type InfoTipLayoutResult,
  type InfoTipRect,
} from '../../lib/infoTipLayout';
import { useI18n } from '../../lib/i18n';

export interface InfoTipProps {
  /** Concise explanation revealed on hover, focus, or click */
  content: React.ReactNode;
  /** Accessible label for the circular `i` trigger button */
  label?: string;
  /** Preferred placement side (automatically flips when viewport space is tight) */
  side?: 'top' | 'bottom';
  /** Preferred horizontal alignment relative to trigger */
  align?: 'center' | 'start' | 'end';
  /** Maximum width of the popover card in pixels */
  maxWidth?: number;
  /** Visual size of the circular `i` icon */
  size?: 'xs' | 'sm';
  /** Color tone for light vs dark chrome surfaces */
  tone?: 'light' | 'dark';
  className?: string;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/**
 * Single HMR-safe global capture-phase Escape interceptor installed on `window` before any
 * modal/drawer `useEffect` registers its own Escape listener. Guarantees that pressing `Escape`
 * while an InfoTip is open dismisses ONLY the InfoTip without closing parent modals or popovers.
 */
interface InfoTipEscapeSlot {
  activeId: string | null;
  dismiss: (() => void) | null;
  installed: boolean;
}

const ESCAPE_SLOT_KEY = '__hidesign_infotip_escape_slot__';

function getEscapeSlot(): InfoTipEscapeSlot {
  const g = globalThis as Record<string, unknown>;
  if (!g[ESCAPE_SLOT_KEY]) {
    g[ESCAPE_SLOT_KEY] = { activeId: null, dismiss: null, installed: false };
  }
  return g[ESCAPE_SLOT_KEY] as InfoTipEscapeSlot;
}

if (typeof window !== 'undefined') {
  const slot = getEscapeSlot();
  if (!slot.installed) {
    slot.installed = true;
    window.addEventListener(
      'keydown',
      (e: KeyboardEvent) => {
        if (e.key === 'Escape' && slot.dismiss) {
          e.preventDefault();
          e.stopImmediatePropagation();
          e.stopPropagation();
          const fn = slot.dismiss;
          slot.activeId = null;
          slot.dismiss = null;
          fn();
        }
      },
      true
    );
  }
}

/**
 * Claims the shared early-installed global capture-phase Escape slot for a floating
 * tooltip/preview popover so `Escape` always dismisses the floating card before any
 * workspace, modal, drawer, or Excalidraw listener runs. Returns a cleanup releaser.
 */
export function claimFloatingEscapeSlot(id: string, dismiss: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const slot = getEscapeSlot();
  slot.activeId = id;
  slot.dismiss = dismiss;
  return () => {
    if (slot.activeId === id) {
      slot.activeId = null;
      slot.dismiss = null;
    }
  };
}

function collectClippingAncestorRects(el: HTMLElement): InfoTipRect[] {
  const rects: InfoTipRect[] = [];
  let node = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const cs = window.getComputedStyle(node);
    const clipX = cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.overflowX === 'hidden' || cs.overflowX === 'clip';
    const clipY = cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowY === 'hidden' || cs.overflowY === 'clip';
    if (clipX || clipY) {
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        rects.push({ left: r.left, top: r.top, width: r.width, height: r.height });
      }
    }
    node = node.parentElement;
  }
  return rects;
}

/**
 * Quiet studio `ⓘ` info trigger paired with a portal-mounted, viewport-clamped popover.
 * Keeps primary surfaces free of redundant explanatory copy while keeping nuanced
 * guidance one hover or tap away.
 */
export const InfoTip: React.FC<InfoTipProps> = ({
  content,
  label = '查看说明',
  side = 'bottom',
  align = 'center',
  maxWidth = 264,
  size = 'sm',
  tone = 'light',
  className = '',
}) => {
  const { t, localizeNode } = useI18n();
  const resolvedLabel = t(label);
  const resolvedContent = localizeNode(content);
  const tooltipId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [layout, setLayout] = useState<InfoTipLayoutResult | null>(null);

  const open = hovered || focused || pinned;

  const cancelPendingClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const dismissAll = useCallback(() => {
    cancelPendingClose();
    setHovered(false);
    setFocused(false);
    setPinned(false);
  }, [cancelPendingClose]);

  const scheduleHoverClose = useCallback(() => {
    cancelPendingClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setHovered(false);
    }, 110);
  }, [cancelPendingClose]);

  // Ensure at most one InfoTip popover is open at a time and register Escape priority
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const releaseEscapeSlot = claimFloatingEscapeSlot(tooltipId, dismissAll);

    window.dispatchEvent(new CustomEvent('hidesign-infotip-open', { detail: tooltipId }));
    const onOtherOpen = (e: Event) => {
      const otherId = (e as CustomEvent<string>).detail;
      if (otherId && otherId !== tooltipId) {
        dismissAll();
      }
    };
    window.addEventListener('hidesign-infotip-open', onOtherOpen);
    return () => {
      window.removeEventListener('hidesign-infotip-open', onOtherOpen);
      releaseEscapeSlot();
    };
  }, [open, tooltipId, dismissAll]);

  useEffect(() => {
    return () => {
      cancelPendingClose();
    };
  }, [cancelPendingClose]);

  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    const popoverEl = popoverRef.current;
    if (!triggerEl || !popoverEl || typeof window === 'undefined') return;

    const triggerRect = triggerEl.getBoundingClientRect();
    if (triggerRect.width === 0 && triggerRect.height === 0) {
      dismissAll();
      return;
    }

    // Dismiss cleanly if trigger scrolled outside viewport or behind a clipping scroll container
    const simpleRect: InfoTipRect = {
      left: triggerRect.left,
      top: triggerRect.top,
      width: triggerRect.width,
      height: triggerRect.height,
    };
    if (
      triggerRect.bottom < 0 ||
      triggerRect.top > window.innerHeight ||
      triggerRect.right < 0 ||
      triggerRect.left > window.innerWidth ||
      isTriggerClippedByAncestors(simpleRect, collectClippingAncestorRects(triggerEl))
    ) {
      dismissAll();
      return;
    }

    const popRect = popoverEl.getBoundingClientRect();
    const next = computeInfoTipPosition({
      trigger: simpleRect,
      popover: {
        width: popRect.width || Math.min(maxWidth, window.innerWidth - 24),
        height: popRect.height || 44,
      },
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      preferredSide: side,
      preferredAlign: align,
      maxWidth,
    });
    setLayout((prev) =>
      prev &&
      prev.left === next.left &&
      prev.top === next.top &&
      prev.side === next.side &&
      prev.arrowLeft === next.arrowLeft &&
      prev.maxWidth === next.maxWidth
        ? prev
        : next
    );
  }, [align, dismissAll, maxWidth, side]);

  useIsomorphicLayoutEffect(() => {
    if (!open) {
      setLayout(null);
      return;
    }
    updatePosition();
    let rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      updatePosition();
    });
    const scheduleUpdate = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        updatePosition();
      });
    };
    window.addEventListener('resize', scheduleUpdate);
    window.addEventListener('scroll', scheduleUpdate, true);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleUpdate);
      window.removeEventListener('scroll', scheduleUpdate, true);
    };
  }, [open, updatePosition, content]);

  // Dismiss open state on outside pointerdown, while stopping native pointer propagation inside popover
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      dismissAll();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown, { passive: true });
    const popEl = popoverRef.current;
    const stopNativePointer = (e: Event) => e.stopPropagation();
    popEl?.addEventListener('mousedown', stopNativePointer);
    popEl?.addEventListener('touchstart', stopNativePointer);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
      popEl?.removeEventListener('mousedown', stopNativePointer);
      popEl?.removeEventListener('touchstart', stopNativePointer);
    };
  }, [open, dismissAll]);

  const iconClass = size === 'xs' ? 'h-3 w-3' : 'h-[14px] w-[14px]';
  const toneClass =
    tone === 'dark'
      ? open
        ? 'text-white'
        : 'text-white/55 hover:text-white/90'
      : open
        ? 'text-[#181715]'
        : 'text-[#8e8c84] hover:text-[#3a3935]';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-hidesign-infotip-trigger="true"
        aria-label={resolvedLabel}
        aria-expanded={open}
        aria-describedby={open ? tooltipId : undefined}
        onPointerEnter={(e) => {
          if (e.pointerType === 'touch') return;
          cancelPendingClose();
          setHovered(true);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'touch') return;
          scheduleHoverClose();
        }}
        onFocus={() => setFocused(true)}
        onBlur={(e) => {
          const nextTarget = e.relatedTarget as Node | null;
          if (nextTarget && popoverRef.current?.contains(nextTarget)) return;
          setFocused(false);
        }}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          cancelPendingClose();
          if (pinned) {
            setPinned(false);
            setHovered(false);
            setFocused(false);
          } else {
            setPinned(true);
          }
        }}
        className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full p-0.5 align-middle transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-black/25 ${toneClass} ${className}`}
      >
        <Info className={iconClass} strokeWidth={1.7} aria-hidden="true" />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            id={tooltipId}
            role="tooltip"
            data-hidesign-infotip-popover="true"
            onPointerEnter={(e) => {
              if (e.pointerType !== 'touch') cancelPendingClose();
            }}
            onPointerLeave={(e) => {
              if (e.pointerType !== 'touch') scheduleHoverClose();
            }}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              left: layout ? layout.left : 0,
              top: layout ? layout.top : 0,
              maxWidth:
                layout?.maxWidth ??
                (typeof window !== 'undefined'
                  ? Math.max(120, Math.min(maxWidth, window.innerWidth - 24))
                  : maxWidth),
              visibility: layout ? 'visible' : 'hidden',
            }}
            className="z-[70] rounded-[8px] border border-black/[0.12] bg-white px-3 py-2 text-left font-sans text-[11.5px] font-normal normal-case tracking-normal leading-[1.55] whitespace-normal text-[#3a3935] shadow-[0_10px_28px_-6px_rgba(24,23,21,0.16),0_2px_6px_rgba(24,23,21,0.06)]"
          >
            {layout && (
              <span
                aria-hidden="true"
                style={{ left: layout.arrowLeft - 4 }}
                className={`pointer-events-none absolute h-2 w-2 rotate-45 border-black/[0.12] bg-white ${
                  layout.side === 'bottom'
                    ? '-top-[5px] border-t border-l'
                    : '-bottom-[5px] border-r border-b'
                }`}
              />
            )}
            <div className="relative">{resolvedContent}</div>
          </div>,
          document.body
        )}
    </>
  );
};
