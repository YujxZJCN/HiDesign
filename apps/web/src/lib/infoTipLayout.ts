export interface InfoTipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface InfoTipLayoutInput {
  trigger: InfoTipRect;
  popover: { width: number; height: number };
  viewport: { width: number; height: number };
  preferredSide?: 'top' | 'bottom';
  preferredAlign?: 'center' | 'start' | 'end';
  gap?: number;
  margin?: number;
  maxWidth?: number;
}

export interface InfoTipLayoutResult {
  left: number;
  top: number;
  side: 'top' | 'bottom';
  maxWidth: number;
  arrowLeft: number;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Computes viewport-safe fixed coordinates for a floating `ⓘ` InfoTip popover.
 * Automatically flips vertically when space is tight and clamps both axes inside
 * viewport margins so popovers never clip inside sidebars, modals, or narrow screens.
 */
export function computeInfoTipPosition(input: InfoTipLayoutInput): InfoTipLayoutResult {
  const vw = Math.max(200, finiteOr(input.viewport.width, 375));
  const vh = Math.max(160, finiteOr(input.viewport.height, 667));
  const margin = Math.max(4, Math.min(32, finiteOr(input.margin, 12)));
  const gap = Math.max(2, Math.min(20, finiteOr(input.gap, 7)));
  const preferredMaxWidth = Math.max(140, finiteOr(input.maxWidth, 264));

  const maxWidth = Math.max(120, Math.min(preferredMaxWidth, Math.floor(vw - margin * 2)));
  const pw = Math.min(maxWidth, Math.max(0, finiteOr(input.popover.width, maxWidth)));
  const ph = Math.max(0, finiteOr(input.popover.height, 44));

  const tLeft = finiteOr(input.trigger.left, margin);
  const tTop = finiteOr(input.trigger.top, margin);
  const tW = Math.max(0, finiteOr(input.trigger.width, 16));
  const tH = Math.max(0, finiteOr(input.trigger.height, 16));

  const spaceAbove = tTop - margin - gap;
  const spaceBelow = vh - (tTop + tH) - margin - gap;
  const preferredSide = input.preferredSide || 'bottom';

  let side: 'top' | 'bottom';
  if (preferredSide === 'top') {
    side = spaceAbove >= ph || spaceAbove >= spaceBelow ? 'top' : 'bottom';
  } else {
    side = spaceBelow >= ph || spaceBelow >= spaceAbove ? 'bottom' : 'top';
  }

  const rawTop = side === 'bottom' ? tTop + tH + gap : tTop - ph - gap;
  const maxTop = Math.max(margin, vh - ph - margin);
  const top = Math.round(Math.max(margin, Math.min(maxTop, rawTop)));

  const triggerCenterX = tLeft + tW / 2;
  const align = input.preferredAlign || 'center';
  const rawLeft =
    align === 'start'
      ? tLeft - 8
      : align === 'end'
        ? tLeft + tW - pw + 8
        : triggerCenterX - pw / 2;

  const maxLeft = Math.max(margin, vw - pw - margin);
  const left = Math.round(Math.max(margin, Math.min(maxLeft, rawLeft)));

  const arrowEdgePad = 12;
  const arrowLeft = Math.round(
    Math.max(arrowEdgePad, Math.min(Math.max(arrowEdgePad, pw - arrowEdgePad), triggerCenterX - left))
  );

  return {
    left,
    top,
    side,
    maxWidth,
    arrowLeft,
  };
}

/**
 * Returns true if the trigger's center point has scrolled outside any overflow-clipping
 * ancestor container (e.g. tucked behind a sticky stage header or modal scroll viewport),
 * so a portaled InfoTip dismisses instead of floating detached over sticky chrome.
 */
export function isTriggerClippedByAncestors(
  trigger: InfoTipRect,
  containers: InfoTipRect[]
): boolean {
  const cx = finiteOr(trigger.left, 0) + Math.max(0, finiteOr(trigger.width, 0)) / 2;
  const cy = finiteOr(trigger.top, 0) + Math.max(0, finiteOr(trigger.height, 0)) / 2;
  for (const box of containers) {
    const left = finiteOr(box.left, Number.NaN);
    const top = finiteOr(box.top, Number.NaN);
    const width = finiteOr(box.width, Number.NaN);
    const height = finiteOr(box.height, Number.NaN);
    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      continue;
    }
    if (cx < left || cx > left + width || cy < top || cy > top + height) {
      return true;
    }
  }
  return false;
}
