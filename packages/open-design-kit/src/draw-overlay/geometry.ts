export interface NormalizedBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface HorizontalInsets {
  left?: number;
  right?: number;
}

export type DrawBoxCorner = 'nw' | 'ne' | 'sw' | 'se';

export type FloatingPopoverPlacement = 'right' | 'left' | 'bottom' | 'top';

export interface AnchoredPopoverInput {
  /** Anchor center point (and optional badge dimensions) in `bounds` coordinate space. */
  anchor: { x: number; y: number; width?: number; height?: number };
  /** Rendered or estimated popover dimensions in CSS pixels. */
  popover: { width: number; height: number };
  /** Outer floating bounds (e.g. full workspace stage) inside which the popover must stay visible. */
  bounds: RectBox;
  /**
   * Optional device frame rect inside `bounds`. When narrower than `bounds` (mobile 390px
   * or tablet 768px preview centered in a wider workspace stage), side-anchored popovers
   * prefer floating outward into the surrounding margins so they never clip and minimize
   * covering the device screen.
   */
  frame?: RectBox | null;
  /**
   * Optional horizontal insets occupied by floating overlay side drawers (e.g. `< xl` file
   * explorer on the left or tweaks/edit drawer on the right). Keeps floating popovers inside
   * the unobstructed workspace corridor whenever room exists.
   */
  safeInsets?: HorizontalInsets | null;
  /** Preferred anchor axis: 'side' (pin cards/composers) or 'below' (inline text popovers). */
  preferredPlacement?: 'side' | 'below';
  /** Distance in px between anchor box and popover edge (default 12). */
  gap?: number;
  /** Inner margin from `bounds` edges in px (default 12). */
  margin?: number;
}

export interface AnchoredPopoverPosition {
  left: number;
  top: number;
  maxWidth: number;
  placement: FloatingPopoverPlacement;
}

export interface FloatingLabelInput {
  /** Normalized [0..1] point inside the device frame. */
  point: { x: number; y: number };
  /** Device frame box inside the floating stage. */
  frame: RectBox;
  /** Outer floating stage dimensions. */
  stage: { width: number; height: number };
  /** Optional horizontal insets occupied by overlay side drawers. */
  safeInsets?: HorizontalInsets | null;
  margin?: number;
}

export interface FloatingLabelPosition {
  left?: number;
  right?: number;
  top: number;
  maxWidth: number;
  align: 'left' | 'right';
}

export interface PendingPinAnchorInput {
  xPct: number;
  yPct: number;
  anchorRect?: { x: number; y: number; width: number; height: number };
  /** Normalized [0..1] click offset inside the clicked element's bounding rect. */
  clickOffset?: { rx: number; ry: number };
  /** Live DOM bounding rect of the target element inside the iframe (from anchorSnapshots). */
  liveRect?: { x: number; y: number; width: number; height: number } | null;
  /** Rendered device frame size in CSS pixels. */
  frameSize: { width: number; height: number };
}

export interface ResolvedPendingPinAnchor {
  x: number;
  y: number;
  leftStyle: string;
  topStyle: string;
  offscreen: boolean;
  liveTracked: boolean;
}

export interface FramedStageClearance {
  paddingLeft: number;
  paddingRight: number;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Subtracts overlay side-drawer horizontal insets from `bounds` while guaranteeing
 * a usable corridor of at least `Math.min(bounds.width, minUsableWidth)` so narrow
 * viewports never collapse or produce inverted coordinates.
 */
export function applyHorizontalInsetsToBounds(
  bounds: RectBox,
  insets?: HorizontalInsets | null,
  minUsableWidth = 220
): RectBox {
  const bLeft = finiteOr(bounds.left, 0);
  const bTop = finiteOr(bounds.top, 0);
  const bW = Math.max(1, finiteOr(bounds.width, 390));
  const bH = Math.max(1, finiteOr(bounds.height, 600));

  const rawLeft = Math.max(0, finiteOr(insets?.left, 0));
  const rawRight = Math.max(0, finiteOr(insets?.right, 0));
  const total = rawLeft + rawRight;
  if (total <= 0) {
    return { left: bLeft, top: bTop, width: bW, height: bH };
  }

  const floorW = Math.min(bW, Math.max(1, finiteOr(minUsableWidth, 220)));
  const maxTotal = Math.max(0, bW - floorW);
  const scale = total > maxTotal ? (maxTotal > 0 ? maxTotal / total : 0) : 1;
  const effLeft = Math.round(rawLeft * scale);
  const effRight = Math.round(rawRight * scale);
  const usableW = Math.max(1, bW - effLeft - effRight);

  return {
    left: bLeft + effLeft,
    top: bTop,
    width: usableW,
    height: bH,
  };
}

/**
 * Computes optional horizontal padding for a framed mobile/tablet stage when overlay side
 * drawers (`< xl`) are open. If the remaining corridor still fits the full target device
 * width without shrinking it, shifting the frame keeps the entire device screen unoccluded;
 * otherwise returns 0 so the device frame is never crushed below its real width.
 */
export function computeFramedStageHorizontalClearance(
  stageWidth: number,
  targetFrameWidth: number,
  insets?: HorizontalInsets | null,
  minBreathingGap = 12
): FramedStageClearance {
  const sw = finiteOr(stageWidth, 0);
  const targetW = finiteOr(targetFrameWidth, 0);
  const left = Math.max(0, Math.ceil(finiteOr(insets?.left, 0)));
  const right = Math.max(0, Math.ceil(finiteOr(insets?.right, 0)));
  if (sw <= 0 || targetW <= 0 || (left === 0 && right === 0)) {
    return { paddingLeft: 0, paddingRight: 0 };
  }
  const gap = Math.max(0, finiteOr(minBreathingGap, 12));
  if (sw - left - right >= targetW + gap) {
    return { paddingLeft: left, paddingRight: right };
  }
  return { paddingLeft: 0, paddingRight: 0 };
}

/**
 * Resolves the live frame-local position of a pending (unsaved) comment pin so both the
 * temporary `+` marker and floating composer follow iframe scrolling and responsive
 * Desktop/Tablet/Mobile layout reflows seamlessly.
 */
export function computePendingPinAnchor(
  input: PendingPinAnchorInput
): ResolvedPendingPinAnchor {
  const frameW = Math.max(1, finiteOr(input.frameSize.width, 390));
  const frameH = Math.max(1, finiteOr(input.frameSize.height, 600));
  const safeXPct = Math.max(0, Math.min(100, finiteOr(input.xPct, 50)));
  const safeYPct = Math.max(0, Math.min(100, finiteOr(input.yPct, 50)));

  const live = input.liveRect;
  if (
    live &&
    Number.isFinite(live.x) &&
    Number.isFinite(live.y) &&
    Number.isFinite(live.width) &&
    Number.isFinite(live.height) &&
    (live.width > 0 || live.height > 0)
  ) {
    let rx = 0.5;
    let ry = 0.5;
    if (
      input.clickOffset &&
      Number.isFinite(input.clickOffset.rx) &&
      Number.isFinite(input.clickOffset.ry)
    ) {
      rx = Math.max(0, Math.min(1, input.clickOffset.rx));
      ry = Math.max(0, Math.min(1, input.clickOffset.ry));
    } else if (
      input.anchorRect &&
      Number.isFinite(input.anchorRect.width) &&
      input.anchorRect.width > 0 &&
      Number.isFinite(input.anchorRect.height) &&
      input.anchorRect.height > 0
    ) {
      const approxX = (safeXPct / 100) * frameW;
      const approxY = (safeYPct / 100) * frameH;
      rx = Math.max(0, Math.min(1, (approxX - input.anchorRect.x) / input.anchorRect.width));
      ry = Math.max(0, Math.min(1, (approxY - input.anchorRect.y) / input.anchorRect.height));
    }

    const rawX = live.x + live.width * rx;
    const rawY = live.y + live.height * ry;
    const offscreen = rawY < -12 || rawY > frameH + 12 || rawX < -12 || rawX > frameW + 12;
    const maxX = Math.max(16, frameW - 16);
    const maxY = Math.max(16, frameH - 16);
    const x = Math.round(Math.max(16, Math.min(maxX, rawX)));
    const y = Math.round(Math.max(16, Math.min(maxY, rawY)));
    return {
      x,
      y,
      leftStyle: `${x}px`,
      topStyle: `${y}px`,
      offscreen,
      liveTracked: true,
    };
  }

  const x = (safeXPct / 100) * frameW;
  const y = (safeYPct / 100) * frameH;
  return {
    x,
    y,
    leftStyle: `${safeXPct}%`,
    topStyle: `${safeYPct}%`,
    offscreen: false,
    liveTracked: false,
  };
}

export function resizeNormalizedBoxFromCorner(
  box: NormalizedBounds,
  corner: DrawBoxCorner,
  point: { x: number; y: number },
  minSize = 0.015
): NormalizedBounds {
  const px = Math.max(0, Math.min(1, point.x));
  const py = Math.max(0, Math.min(1, point.y));
  const anchorX = corner === 'nw' || corner === 'sw' ? box.x + box.width : box.x;
  const anchorY = corner === 'nw' || corner === 'ne' ? box.y + box.height : box.y;
  const x1 = Math.min(anchorX, px);
  const y1 = Math.min(anchorY, py);
  const x2 = Math.max(anchorX, px);
  const y2 = Math.max(anchorY, py);
  const width = Math.max(minSize, x2 - x1);
  const height = Math.max(minSize, y2 - y1);
  return {
    x: Math.min(x1, 1 - width),
    y: Math.min(y1, 1 - height),
    width,
    height,
  };
}

export function clampFloatingToolbarPosition(
  pos: { x: number; y: number },
  container: { width: number; height: number },
  toolbar: { width: number; height: number },
  margin = 12,
  insets?: HorizontalInsets | null
): { x: number; y: number } {
  const safeMargin = Math.max(0, finiteOr(margin, 12));
  const cW = Math.max(1, finiteOr(container.width, 390));
  const cH = Math.max(1, finiteOr(container.height, 600));
  const tW = Math.max(0, finiteOr(toolbar.width, 0));
  const tH = Math.max(0, finiteOr(toolbar.height, 0));

  const safeBounds = applyHorizontalInsetsToBounds(
    { left: 0, top: 0, width: cW, height: cH },
    insets,
    Math.min(cW, tW + safeMargin * 2)
  );
  const minX = safeBounds.left + safeMargin;
  const maxX = Math.max(minX, safeBounds.left + safeBounds.width - tW - safeMargin);
  const maxY = Math.max(safeMargin, cH - tH - safeMargin);
  return {
    x: Math.round(Math.max(minX, Math.min(maxX, finiteOr(pos.x, minX)))),
    y: Math.round(Math.max(safeMargin, Math.min(maxY, finiteOr(pos.y, safeMargin)))),
  };
}

/**
 * Computes unclipped floating coordinates for a popover anchored to a point or badge
 * inside a responsive device preview (desktop / tablet / mobile).
 *
 * - In framed mobile/tablet preview (where `frame` sits inside wider `bounds`), side-anchored
 *   popovers prefer floating outward into the empty stage margins rather than clipping inside
 *   the 390px/768px frame.
 * - When `< xl` overlay side drawers occupy left/right edges (`safeInsets`), popovers stay
 *   inside the unobstructed corridor and flip cleanly away from open drawers.
 * - In full-width desktop preview, popovers flip inward away from outer edges.
 * - On tight viewports, automatically falls back across sides and clamps strictly inside `bounds`.
 */
export function computeAnchoredPopoverPosition(
  input: AnchoredPopoverInput
): AnchoredPopoverPosition {
  const rawBounds: RectBox = {
    left: finiteOr(input.bounds.left, 0),
    top: finiteOr(input.bounds.top, 0),
    width: Math.max(1, finiteOr(input.bounds.width, 390)),
    height: Math.max(1, finiteOr(input.bounds.height, 600)),
  };
  const rawPW = Math.max(1, finiteOr(input.popover.width, 280));
  const rawPH = Math.max(1, finiteOr(input.popover.height, 140));
  const rawMargin = Math.max(0, Math.min(32, finiteOr(input.margin, 12)));

  const effectiveBounds = applyHorizontalInsetsToBounds(
    rawBounds,
    input.safeInsets,
    Math.min(rawBounds.width, Math.min(260, rawPW + rawMargin * 2))
  );
  const bLeft = effectiveBounds.left;
  const bTop = effectiveBounds.top;
  const bW = effectiveBounds.width;
  const bH = effectiveBounds.height;

  const marginX = Math.min(rawMargin, Math.floor(Math.max(0, (bW - 120) / 2)));
  const marginY = Math.min(rawMargin, Math.floor(Math.max(0, (bH - 60) / 2)));
  const gap = Math.max(0, Math.min(28, finiteOr(input.gap, 12)));

  const minLeft = bLeft + marginX;
  const maxRight = bLeft + bW - marginX;
  const minTop = bTop + marginY;
  const maxBottom = bTop + bH - marginY;
  const availW = Math.max(1, maxRight - minLeft);
  const availH = Math.max(1, maxBottom - minTop);

  const maxWidth = Math.max(1, Math.floor(availW));
  const pw = Math.min(rawPW, availW);
  const ph = Math.min(rawPH, availH);

  const aW = Math.max(0, finiteOr(input.anchor.width, 0));
  const aH = Math.max(0, finiteOr(input.anchor.height, 0));
  const aCenterX = finiteOr(input.anchor.x, bLeft + bW / 2);
  const aCenterY = finiteOr(input.anchor.y, bTop + bH / 2);
  const aLeft = aCenterX - aW / 2;
  const aRight = aCenterX + aW / 2;
  const aTop = aCenterY - aH / 2;
  const aBottom = aCenterY + aH / 2;

  const clampLeft = (raw: number) =>
    Math.max(minLeft, Math.min(Math.max(minLeft, maxRight - pw), raw));
  const clampTop = (raw: number) =>
    Math.max(minTop, Math.min(Math.max(minTop, maxBottom - ph), raw));

  const frame =
    input.frame &&
    Number.isFinite(input.frame.left) &&
    Number.isFinite(input.frame.width) &&
    input.frame.width > 0
      ? input.frame
      : null;

  const leftGutter = frame ? Math.max(0, frame.left - minLeft) : 0;
  const rightGutter = frame ? Math.max(0, maxRight - (frame.left + frame.width)) : 0;
  const isFramedWithGutters = Boolean(frame && (leftGutter >= 48 || rightGutter >= 48));
  const refCenterX = frame ? frame.left + frame.width / 2 : bLeft + bW / 2;

  const preferredPlacement = input.preferredPlacement || 'side';

  const order: FloatingPopoverPlacement[] =
    preferredPlacement === 'below'
      ? ['bottom', 'top', 'right', 'left']
      : isFramedWithGutters
        ? aCenterX >= refCenterX
          ? ['right', 'left', 'bottom', 'top']
          : ['left', 'right', 'bottom', 'top']
        : aCenterX <= refCenterX
          ? ['right', 'left', 'bottom', 'top']
          : ['left', 'right', 'bottom', 'top'];

  const sideTopAlign = clampTop(aCenterY - Math.min(28, ph * 0.28));
  const belowLeftAlign =
    preferredPlacement === 'below'
      ? clampLeft(aCenterX - 24)
      : clampLeft(aCenterX - pw / 2);

  const candidates: Record<
    FloatingPopoverPlacement,
    { fits: boolean; left: number; top: number; room: number }
  > = {
    right: {
      fits: aRight + gap + pw <= maxRight,
      left: clampLeft(aRight + gap),
      top: sideTopAlign,
      room: maxRight - (aRight + gap),
    },
    left: {
      fits: aLeft - gap - pw >= minLeft,
      left: clampLeft(aLeft - gap - pw),
      top: sideTopAlign,
      room: aLeft - gap - minLeft,
    },
    bottom: {
      fits: aBottom + gap + ph <= maxBottom,
      left: belowLeftAlign,
      top: clampTop(aBottom + gap),
      room: maxBottom - (aBottom + gap),
    },
    top: {
      fits: aTop - gap - ph >= minTop,
      left: belowLeftAlign,
      top: clampTop(aTop - gap - ph),
      room: aTop - gap - minTop,
    },
  };

  let chosen: FloatingPopoverPlacement | null = null;
  for (const placement of order) {
    if (candidates[placement].fits) {
      chosen = placement;
      break;
    }
  }

  if (!chosen) {
    // Tight viewport fallback: prefer vertical (bottom/top) when neither side clears width,
    // picking whichever placement has the most breathing room relative to required dimension.
    chosen = order.reduce((best, next) => {
      const bestReq = best === 'left' || best === 'right' ? pw : ph;
      const nextReq = next === 'left' || next === 'right' ? pw : ph;
      const bestRatio = candidates[best].room / Math.max(1, bestReq);
      const nextRatio = candidates[next].room / Math.max(1, nextReq);
      return nextRatio > bestRatio ? next : best;
    }, order[0]);
  }

  return {
    left: Math.round(candidates[chosen].left),
    top: Math.round(candidates[chosen].top),
    maxWidth,
    placement: chosen,
  };
}

/**
 * Positions a floating text annotation badge in outer stage coordinates so text notes
 * placed near the edge of a 390px mobile frame extend smoothly into the surrounding
 * stage margins instead of being clipped by `overflow-hidden` or covered by overlay drawers.
 */
export function computeFloatingTextLabelPosition(
  input: FloatingLabelInput
): FloatingLabelPosition {
  const stageW = Math.max(1, finiteOr(input.stage.width, 390));
  const stageH = Math.max(1, finiteOr(input.stage.height, 600));
  const margin = Math.max(0, Math.min(24, finiteOr(input.margin, 12)));
  const px = Math.max(0, Math.min(1, finiteOr(input.point.x, 0.5)));
  const py = Math.max(0, Math.min(1, finiteOr(input.point.y, 0.5)));

  const safeBounds = applyHorizontalInsetsToBounds(
    { left: 0, top: 0, width: stageW, height: stageH },
    input.safeInsets,
    180
  );
  const minX = safeBounds.left + margin;
  const maxX = Math.max(minX, safeBounds.left + safeBounds.width - margin);

  const ax = finiteOr(input.frame.left, 0) + px * Math.max(0, finiteOr(input.frame.width, stageW));
  const ay = finiteOr(input.frame.top, 0) + py * Math.max(0, finiteOr(input.frame.height, stageH));

  const minTop = Math.min(stageH / 2, margin + 12);
  const maxTop = Math.max(minTop, stageH - margin - 12);
  const top = Math.round(Math.max(minTop, Math.min(maxTop, ay)));

  const clampedAx = Math.max(minX, Math.min(maxX, ax));
  const spaceRight = Math.max(0, maxX - clampedAx);
  const spaceLeft = Math.max(0, clampedAx - minX);

  if (spaceRight >= 160 || spaceRight >= spaceLeft) {
    return {
      left: Math.round(clampedAx),
      top,
      maxWidth: Math.max(64, Math.floor(Math.min(280, Math.max(64, spaceRight)))),
      align: 'left',
    };
  }

  return {
    right: Math.round(Math.max(margin, stageW - clampedAx)),
    top,
    maxWidth: Math.max(64, Math.floor(Math.min(280, Math.max(64, spaceLeft)))),
    align: 'right',
  };
}
