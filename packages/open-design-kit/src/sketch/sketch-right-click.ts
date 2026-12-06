export interface SketchBlockableEvent {
  type?: string;
  button?: number;
  buttons?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  pointerId?: number;
  pointerType?: string;
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation?: () => void;
}

export interface SketchRightClickDetectionOptions {
  /** Override macOS/Apple platform detection for Ctrl+Primary-Click handling. */
  isMac?: boolean;
}

export interface SketchBlockEventOptions {
  /** Also call `stopImmediatePropagation()` on native DOM events (e.g. window capture). */
  stopImmediate?: boolean;
}

export interface SketchRightClickController {
  handleContextMenu: (
    event: SketchBlockableEvent | null | undefined,
    opts?: SketchBlockEventOptions
  ) => boolean;
  handlePointerDown: (
    event: SketchBlockableEvent | null | undefined,
    opts?: SketchBlockEventOptions
  ) => boolean;
  handlePointerUp: (
    event: SketchBlockableEvent | null | undefined,
    opts?: SketchBlockEventOptions
  ) => boolean;
  handlePointerCancel: (
    event: SketchBlockableEvent | null | undefined,
    opts?: SketchBlockEventOptions
  ) => boolean;
  handleMouseDown: (
    event: SketchBlockableEvent | null | undefined,
    opts?: SketchBlockEventOptions
  ) => boolean;
  handleMouseUp: (
    event: SketchBlockableEvent | null | undefined,
    opts?: SketchBlockEventOptions
  ) => boolean;
  handleAuxClick: (
    event: SketchBlockableEvent | null | undefined,
    opts?: SketchBlockEventOptions
  ) => boolean;
  /** Cleans up tracked pointer state when a pointer gesture ends outside the sketch canvas. */
  releaseTrackedPointer: (pointerId: number | undefined) => void;
  /** Cleans up tracked mouse button state when a mouse button is released outside the sketch canvas. */
  releaseTrackedMouseButton: (button: number | undefined) => void;
  reset: () => void;
}

/** Mouse/Pointer `button` value for primary (left-click) input per UI Events spec. */
export const PRIMARY_MOUSE_BUTTON = 0;

/** Mouse/Pointer `button` value for secondary (right-click) input per UI Events spec. */
export const SECONDARY_MOUSE_BUTTON = 2;

/**
 * Detects Apple desktop/tablet platforms where Ctrl+Primary-Click triggers an OS context menu
 * (while Excalidraw uses Cmd/`metaKey` rather than `ctrlKey` for pointer modifiers).
 */
export function isMacPlatform(
  nav?: {
    userAgentData?: { platform?: string };
    platform?: string;
    userAgent?: string;
  } | null
): boolean {
  const source =
    nav === undefined
      ? typeof navigator !== 'undefined'
        ? (navigator as {
            userAgentData?: { platform?: string };
            platform?: string;
            userAgent?: string;
          })
        : null
      : nav;
  if (!source) return false;
  const platform = source.userAgentData?.platform || source.platform || source.userAgent || '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Cached module-level Apple platform flag so hot pointerdown/mousedown capture paths avoid repeated navigator/regex reads. */
export const IS_MAC_PLATFORM = isMacPlatform();

function isMacControlPrimaryClick(
  event: {
    button?: number;
    ctrlKey?: boolean;
    metaKey?: boolean;
    pointerType?: string;
  },
  isMac: boolean
): boolean {
  if (!isMac) return false;
  if (event.pointerType === 'touch') return false;
  return (
    event.button === PRIMARY_MOUSE_BUTTON &&
    event.ctrlKey === true &&
    event.metaKey !== true
  );
}

function suppressSketchEvent(
  event: SketchBlockableEvent,
  stopImmediate = false
): true {
  event.preventDefault();
  event.stopPropagation();
  if (stopImmediate && typeof event.stopImmediatePropagation === 'function') {
    event.stopImmediatePropagation();
  }
  return true;
}

/**
 * Determines whether a mouse/pointer/contextmenu event inside the sketch canvas represents a
 * right-click / context-menu trigger that should be blocked:
 * - Always blocks `contextmenu` (mouse right-click, trackpad two-finger click, macOS Ctrl+Click,
 *   keyboard Shift+F10 / ContextMenu key, and browser touch long-press context menu).
 * - Blocks secondary-button (`button === 2`) down/up/auxclick events.
 * - On macOS, blocks `Ctrl+Primary-Click` (`button === 0 && ctrlKey && !metaKey`) on pointerdown /
 *   mousedown so OS right-click cannot leak into Excalidraw drawing/selection (while preserving
 *   macOS `Cmd+Click` and Windows/Linux `Ctrl+Click`).
 * - Never blocks pointermove/mousemove/wheel, primary left-click (`0`), middle-click pan (`1`),
 *   browser side buttons (`3`, `4`), stylus eraser (`5`), or touch.
 */
export function shouldBlockSketchRightClickEvent(
  event:
    | {
        type?: string;
        button?: number;
        ctrlKey?: boolean;
        metaKey?: boolean;
        pointerType?: string;
      }
    | null
    | undefined,
  opts?: SketchRightClickDetectionOptions
): boolean {
  if (!event || typeof event !== 'object') return false;
  const eventType = typeof event.type === 'string' ? event.type.toLowerCase() : '';
  if (eventType === 'contextmenu') {
    return true;
  }
  if (eventType === 'pointermove' || eventType === 'mousemove' || eventType === 'wheel') {
    return false;
  }
  if (event.button === SECONDARY_MOUSE_BUTTON) {
    return true;
  }
  if (eventType === 'pointerdown' || eventType === 'mousedown' || eventType === '') {
    const isMac = opts?.isMac ?? IS_MAC_PLATFORM;
    if (isMacControlPrimaryClick(event, isMac)) {
      return true;
    }
  }
  return false;
}

/**
 * Unconditionally blocks `contextmenu` events in capture phase before they reach Excalidraw or
 * open the browser's native context menu.
 */
export function blockSketchContextMenuEvent(
  event: SketchBlockableEvent | null | undefined,
  opts?: SketchBlockEventOptions
): boolean {
  if (!event) return false;
  return suppressSketchEvent(event, opts?.stopImmediate);
}

/**
 * Blocks secondary-button (`button === 2`) and macOS Ctrl+Click pointer/mouse/auxclick events
 * while passing primary left-click (`0`), middle-click pan (`1`), stylus eraser (`5`), and touch
 * through.
 */
export function blockSketchSecondaryButtonEvent(
  event: SketchBlockableEvent | null | undefined,
  opts?: SketchRightClickDetectionOptions & SketchBlockEventOptions
): boolean {
  if (!event || !shouldBlockSketchRightClickEvent(event, opts)) return false;
  return suppressSketchEvent(event, opts?.stopImmediate);
}

/**
 * Stateful per-canvas right-click suppression controller.
 *
 * Unlike stateless `button === 2` suppression on `pointerup`/`mouseup`, tracking which `pointerId`
 * and mouse button initiated a blocked secondary click guarantees:
 * 1. Pure right-clicks and macOS `Ctrl+Click`s are blocked end-to-end (down + contextmenu + up),
 *    so Excalidraw never runs `handleCanvasPointerDown`, `handleCanvasPointerUp` (no stray link
 *    opens), or `textWysiwyg`'s capture-phase `pointerdown` submit/blur handlers.
 * 2. Chorded drags (`left down -> right down -> left up -> right up`), where W3C Pointer Events
 *    emit the sole `pointerup` with `button === 2` for the primary-initiated `pointerId`, still
 *    deliver `pointerup` so Excalidraw finishes the active drag/draw cleanly instead of sticking.
 * 3. Right-clicks started outside the sketch canvas and released inside are not swallowed on `up`.
 */
export function createSketchRightClickController(
  opts?: SketchRightClickDetectionOptions
): SketchRightClickController {
  const blockedPointerIds = new Set<number>();
  let blockedAnonymousPointerCount = 0;
  const blockedMouseButtons = new Set<number>();

  const resolveIsMac = () => opts?.isMac ?? IS_MAC_PLATFORM;

  const isBlockedPrimaryOrSecondaryDown = (event: SketchBlockableEvent): boolean =>
    event.button === SECONDARY_MOUSE_BUTTON || isMacControlPrimaryClick(event, resolveIsMac());

  const handleTrackedPointerEnd = (
    event: SketchBlockableEvent | null | undefined,
    blockOpts?: SketchBlockEventOptions
  ): boolean => {
    if (!event) return false;
    if (typeof event.pointerId === 'number') {
      if (!blockedPointerIds.has(event.pointerId)) {
        return false;
      }
      blockedPointerIds.delete(event.pointerId);
      return suppressSketchEvent(event, blockOpts?.stopImmediate);
    }
    if (blockedAnonymousPointerCount > 0) {
      blockedAnonymousPointerCount -= 1;
      return suppressSketchEvent(event, blockOpts?.stopImmediate);
    }
    return false;
  };

  return {
    handleContextMenu(event, blockOpts) {
      return blockSketchContextMenuEvent(event, blockOpts);
    },

    handlePointerDown(event, blockOpts) {
      if (!event) return false;
      if (isBlockedPrimaryOrSecondaryDown(event)) {
        if (typeof event.pointerId === 'number') {
          blockedPointerIds.add(event.pointerId);
        } else {
          blockedAnonymousPointerCount += 1;
        }
        return suppressSketchEvent(event, blockOpts?.stopImmediate);
      }
      if (typeof event.pointerId === 'number') {
        blockedPointerIds.delete(event.pointerId);
      }
      return false;
    },

    handlePointerUp(event, blockOpts) {
      return handleTrackedPointerEnd(event, blockOpts);
    },

    handlePointerCancel(event, blockOpts) {
      return handleTrackedPointerEnd(event, blockOpts);
    },

    handleMouseDown(event, blockOpts) {
      if (!event) return false;
      if (isBlockedPrimaryOrSecondaryDown(event)) {
        if (typeof event.button === 'number') {
          blockedMouseButtons.add(event.button);
        }
        return suppressSketchEvent(event, blockOpts?.stopImmediate);
      }
      if (typeof event.button === 'number') {
        blockedMouseButtons.delete(event.button);
      }
      return false;
    },

    handleMouseUp(event, blockOpts) {
      if (!event) return false;
      if (typeof event.button === 'number' && blockedMouseButtons.has(event.button)) {
        blockedMouseButtons.delete(event.button);
        return suppressSketchEvent(event, blockOpts?.stopImmediate);
      }
      return false;
    },

    handleAuxClick(event, blockOpts) {
      if (!event || event.button !== SECONDARY_MOUSE_BUTTON) return false;
      return suppressSketchEvent(event, blockOpts?.stopImmediate);
    },

    releaseTrackedPointer(pointerId) {
      if (typeof pointerId === 'number') {
        blockedPointerIds.delete(pointerId);
      } else if (blockedAnonymousPointerCount > 0) {
        blockedAnonymousPointerCount -= 1;
      }
    },

    releaseTrackedMouseButton(button) {
      if (typeof button === 'number') {
        blockedMouseButtons.delete(button);
      }
    },

    reset() {
      blockedPointerIds.clear();
      blockedAnonymousPointerCount = 0;
      blockedMouseButtons.clear();
    },
  };
}
