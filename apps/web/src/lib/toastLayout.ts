export interface ViewportRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ToastLayoutInput {
  viewportWidth: number;
  viewportHeight: number;
  /**
   * Optional horizontal anchor container (e.g., desktop right workspace rect when no
   * full-screen modal is open). When omitted, the toast spans the full viewport width.
   */
  anchorRect?: ViewportRect | null;
  /** Visible bottom docked or floating bars that the toast must never obscure. */
  bottomDocks?: ViewportRect[];
  /** Visible top headers/toolbars/banners that the toast must never obscure. */
  topRegions?: ViewportRect[];
  /** Measured or estimated rendered height of the toast pill (including wrapping). */
  estimatedToastHeightPx?: number;
  /** Minimum horizontal gutter inside the anchor band on each side. */
  horizontalMarginPx?: number;
  /** Default bottom offset when no intersecting bottom dock is visible. */
  defaultBottomPx?: number;
  /** Clearance gap above the highest intersecting bottom dock. */
  dockGapPx?: number;
  /** Clearance gap below the lowest intersecting top banner/header. */
  topGapPx?: number;
  /** Maximum pill width on wide screens. */
  maxPillWidthPx?: number;
}

export interface ToastLayoutStyle {
  left: number;
  width: number;
  bottom: number;
  maxWidth: number;
}

const MIN_ANCHOR_BAND_WIDTH = 200;
const INTERSECTION_EPSILON_PX = 1;
const HORIZONTAL_HALO_PX = 8;

function isFinitePositive(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

function isFiniteNonNegative(n: number): boolean {
  return Number.isFinite(n) && n >= 0;
}

function isVisibleRect(rect: ViewportRect, viewportWidth: number, viewportHeight: number): boolean {
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.bottom) &&
    isFinitePositive(rect.width) &&
    isFinitePositive(rect.height) &&
    rect.right > 0 &&
    rect.left < viewportWidth &&
    rect.bottom > 0 &&
    rect.top < viewportHeight
  );
}

function intersectsHorizontally(rect: ViewportRect, spanLeft: number, spanRight: number): boolean {
  return (
    rect.right > spanLeft + INTERSECTION_EPSILON_PX &&
    rect.left < spanRight - INTERSECTION_EPSILON_PX
  );
}

/**
 * Computes safe fixed-overlay coordinates for the global notification toast so it:
 * 1. Never clips horizontally on narrow viewports (e.g., 375px mobile).
 * 2. Centers within the active right workspace on split-pane desktop (never straddling
 *    the chat divider or overlapping the chat composer).
 * 3. Always sits cleanly above intersecting docked bottom bars (Stage 1 Idea / Stage 2
 *    Sketch action bars, mobile chat composer, prototype runtime error bar, activity pill)
 *    even when those bars wrap onto multiple lines.
 * 4. Never gets pushed up into top headers, stage tabs, toolbars, or upstream drift banners.
 */
export function computeToastLayout(input: ToastLayoutInput): ToastLayoutStyle {
  const viewportWidth = isFinitePositive(input.viewportWidth) ? Math.floor(input.viewportWidth) : 375;
  const viewportHeight = isFinitePositive(input.viewportHeight)
    ? Math.floor(input.viewportHeight)
    : 667;
  const horizontalMarginPx = isFiniteNonNegative(input.horizontalMarginPx ?? Number.NaN)
    ? input.horizontalMarginPx!
    : 12;
  const defaultBottomPx = isFiniteNonNegative(input.defaultBottomPx ?? Number.NaN)
    ? input.defaultBottomPx!
    : 20;
  const dockGapPx = isFiniteNonNegative(input.dockGapPx ?? Number.NaN) ? input.dockGapPx! : 12;
  const topGapPx = isFiniteNonNegative(input.topGapPx ?? Number.NaN) ? input.topGapPx! : 12;
  const maxPillWidthPx = isFinitePositive(input.maxPillWidthPx ?? 0) ? input.maxPillWidthPx! : 460;
  const estimatedToastHeightPx = isFinitePositive(input.estimatedToastHeightPx ?? 0)
    ? Math.ceil(input.estimatedToastHeightPx!)
    : 56;

  let bandLeft = 0;
  let bandRight = viewportWidth;

  if (input.anchorRect && isVisibleRect(input.anchorRect, viewportWidth, viewportHeight)) {
    const clampedLeft = Math.max(0, Math.min(viewportWidth, Math.round(input.anchorRect.left)));
    const clampedRight = Math.max(
      clampedLeft,
      Math.min(viewportWidth, Math.round(input.anchorRect.right))
    );
    if (clampedRight - clampedLeft >= MIN_ANCHOR_BAND_WIDTH) {
      bandLeft = clampedLeft;
      bandRight = clampedRight;
    }
  }

  const bandWidth = Math.max(1, bandRight - bandLeft);
  const rawAvailableWidth = Math.floor(bandWidth - horizontalMarginPx * 2);
  const availablePillWidth =
    rawAvailableWidth > 0 ? rawAvailableWidth : Math.max(1, bandWidth);
  const maxWidth = Math.min(maxPillWidthPx, availablePillWidth);

  const bandCenter = bandLeft + bandWidth / 2;
  const pillSpanLeft = Math.max(bandLeft, bandCenter - maxWidth / 2 - HORIZONTAL_HALO_PX);
  const pillSpanRight = Math.min(bandRight, bandCenter + maxWidth / 2 + HORIZONTAL_HALO_PX);

  let hasIntersectingDock = false;
  let minDockTop = viewportHeight;
  let requiredBottom = defaultBottomPx;
  for (const dock of input.bottomDocks ?? []) {
    if (!isVisibleRect(dock, viewportWidth, viewportHeight)) continue;
    if (!intersectsHorizontally(dock, pillSpanLeft, pillSpanRight)) continue;
    hasIntersectingDock = true;
    if (dock.top < minDockTop) {
      minDockTop = dock.top;
    }
    const clearance = Math.ceil(viewportHeight - dock.top) + dockGapPx;
    if (clearance > requiredBottom) {
      requiredBottom = clearance;
    }
  }

  let topClearanceBottom = 0;
  for (const region of input.topRegions ?? []) {
    if (!isVisibleRect(region, viewportWidth, viewportHeight)) continue;
    if (!intersectsHorizontally(region, pillSpanLeft, pillSpanRight)) continue;
    if (region.bottom > topClearanceBottom) {
      topClearanceBottom = Math.ceil(region.bottom);
    }
  }

  const maxViewportBottom = Math.max(0, viewportHeight - estimatedToastHeightPx);
  const minBottom = Math.min(defaultBottomPx, maxViewportBottom);
  const safeTopEdge = topClearanceBottom > 0 ? topClearanceBottom + topGapPx : topGapPx;
  const idealMaxBottom = Math.floor(viewportHeight - safeTopEdge - estimatedToastHeightPx);

  let bottom: number;
  if (requiredBottom <= idealMaxBottom) {
    // Ample vertical space: preserve full clearance above bottom docks and below top banners
    bottom = Math.max(minBottom, Math.min(requiredBottom, maxViewportBottom));
  } else if (hasIntersectingDock) {
    const dockTopFloor = Math.floor(minDockTop);
    const freeCorridor = dockTopFloor - topClearanceBottom;
    if (freeCorridor >= estimatedToastHeightPx) {
      // Tight corridor that still fits the toast cleanly: center between top region and bottom dock
      // so neither top banners nor bottom action bars are overlapped
      const corridorGap = Math.floor((freeCorridor - estimatedToastHeightPx) / 2);
      const corridorBottom = Math.max(0, viewportHeight - dockTopFloor) + corridorGap;
      bottom = Math.max(0, Math.min(corridorBottom, maxViewportBottom));
    } else {
      // Truly cramped viewport (e.g., short landscape screen): relax topGapPx to 0 before
      // pushing onto bottom docks, while keeping the toast strictly inside [0, viewportHeight]
      const relaxedMaxBottom = Math.floor(
        viewportHeight - topClearanceBottom - estimatedToastHeightPx
      );
      const clampedMax = Math.max(minBottom, Math.min(relaxedMaxBottom, maxViewportBottom));
      bottom = Math.max(minBottom, Math.min(requiredBottom, clampedMax));
    }
  } else {
    bottom = minBottom;
  }

  return {
    left: bandLeft,
    width: bandWidth,
    bottom,
    maxWidth,
  };
}

export type DraggableRegionPlacement = 'top' | 'middle' | 'bottom';

/**
 * Classifies a draggable floating region (such as the draw-overlay toolbar) using its
 * live viewport rect so dragging it down to expose a flush mobile/tablet header never
 * falsely inflates `topRegions` clearance or collides with bottom toasts/docks.
 */
export function classifyDraggableToastRegion(
  rect: ViewportRect,
  viewportHeight: number,
  isDragged: boolean,
  bottomBandPx = 180
): DraggableRegionPlacement {
  if (!isDragged) return 'top';
  if (
    !isFinitePositive(viewportHeight) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.bottom)
  ) {
    return 'top';
  }
  const safeBottomBand = isFinitePositive(bottomBandPx) ? bottomBandPx : 180;
  const effectiveBottomBand = Math.min(safeBottomBand, Math.max(96, viewportHeight * 0.32));
  if (viewportHeight - rect.top <= effectiveBottomBand) {
    return 'bottom';
  }
  const topBandBottom = Math.min(260, viewportHeight * 0.42);
  if (rect.bottom <= topBandBottom) {
    return 'top';
  }
  return 'middle';
}
