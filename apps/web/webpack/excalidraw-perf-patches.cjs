'use strict';

/**
 * Reproducible, fail-fast build-time performance patches for @excalidraw/excalidraw@0.18.1.
 *
 * Every patch uses exact-1 anchor assertions (`replaceExactOnce`) so any upstream version
 * drift or chunk hash change fails the build immediately instead of silently degrading or
 * emitting broken code.
 *
 * Targets:
 *   - dist/dev/chunk-4FTI6OG3.js & dist/prod/chunk-K2UTITRG.js
 *     1. `throttleRAF`: read & clear latest `lastArgs` inside rAF callback; remove `lastArgsTrailing` multi-frame chaining;
 *        restrict 7.5ms ProMotion `setTimeout` pacing strictly to desktop macOS Safari (`maxTouchPoints === 0`) so iPadOS/iOS Safari uses native VSync rAF.
 *     2. `generateElementCanvas`: lazy-allocate `boundTextCanvas` only for labeled arrows + record relative punch-hole geometry.
 *     3. `generateElementWithCanvas`: gate `boundTextElementVersion` cache invalidation to arrows + pure-translation punch-hole check.
 *     4. `renderElement` (`freedraw`): honor dedicated `renderConfig.directDrawFreedraw` flag (NOT `isExporting`).
 *     5. `Scene.replaceAllElements`: immutable WeakMap cache migration (`ShapeCache.cache`, `elementWithCanvasCache`, `pathsCache`)
 *        for pure-translation remote JSON updates without mutating `prevElement` (preserving `Store.filterUncomittedElements` Undo/Redo).
 *     6. `Scene.triggerUpdate`: collision-free monotonic 32-bit `sceneNonce`.
 *     7. `updateBoundElements` & `dragSelectedElements`: early-exit when unbound + shared O(K) `simultaneouslyUpdatedIds` Set.
 *     8. `strokeGrid`: dual-path batching (dashPeriod-aligned regular dashed path + bold solid path) reducing 100+ `stroke()` calls/frame to <= 2.
 *
 *   - dist/dev/index.js & dist/prod/index.js
 *     0. Synchronous VSync-aligned rAF flush (`__hidesignFlushInRaf` / `flushSync`) + `useLayoutEffect` on Static/Interactive/NewElement canvases.
 *     1. `_renderNewElementScene`: direct-draw freedraw via a `NewElementCanvas`-bound `rough.canvas(canvas)` + `directDrawFreedraw: true`,
 *        and fix the missing `context.restore()` save-stack leak.
 *     2. `handleWheel` + `componentWillUnmount` + Safari `onGestureStart`/`onGestureChange`/`onGestureEnd` (desktop macOS Safari `maxTouchPoints === 0` guard + multi-touch selection stash/restore).
 *     3. `App.render`: include `"theme--dark": this.state.theme === THEME.DARK` in container `clsx` so DOM class updates before child effects.
 *     4. `InteractiveCanvas`: cache `--color-selection` keyed on `[props.appState.theme, props.containerRef?.current]`.
 *     5. `LaserTrails` + `App.componentDidUpdate`: event-driven collab trail updates (0Hz idle rAF), fix last-collaborator cleanup guard,
 *        and stop/clear `collabTrails` in `LaserTrails.stop()`.
 *     6. `App` snapLines (create / resize / drag): stabilize all 3 `setState({ snapLines })` sites via `updateStable`.
 *     7. `LayerUI` + `MobileMenu` (`areEqual2` / `stripIrrelevantAppStateProps` / `renderFixedSideContainer`): seal all 6 re-render penetration paths
 *        (`newElement && !multiElement`, `isCropping`, `selectedLinearElement?.isDragging`, `editingLinearElement?.isDragging`, transient props stripping,
 *        Frame-1 zoom skip + single settle reconciliation, and `<MobileMenu>` `<730px` flag sync).
 *     8. `handleCanvasPanUsingWheelOrSpaceDrag`: functional no-op `cursorButton: "up"` + `window` `pointercancel` teardown listener.
 *     9. `actionZoomIn` / `actionZoomOut` / `actionResetZoom` + `onBlur`.
 *    10. `toggleOverscrollBehavior`: neutralize `<html>` inline overscroll mutation.
 *    11. `getSceneNonce`: expose monotonic `scene.getSceneNonce()` on Excalidraw imperative API.
 *    12. Drag/resize/nudge hot-path stabilization (`suggestedBindings`, `elementsToHighlight`, `maybeCacheVisibleGaps`, `renderInteractiveScene`).
 *    13. Touch & iPad 60/120Hz pipeline: single-rAF coalesced 2-finger pinch-zoom & pan with zero-drift `prevCenter` anchor math + early `return`,
 *        `removePointer` rAF cleanup, `onTouchStart`/`onTouchEnd` race-free selection protection, primary-touch `device.isTouchScreen: true` init,
 *        `onResize` `devicePixelRatio` guard, and `maybeOpenContextMenuAfterPointerDownOnTouchDevices` timer neutralization.
 */

const EXPECTED_EXCALIDRAW_VERSION = '0.18.1';

const TARGET_FILES = {
  DEV_INDEX: 'dev-index',
  DEV_CHUNK: 'dev-chunk',
  PROD_INDEX: 'prod-index',
  PROD_CHUNK: 'prod-chunk',
};

function normalizePath(resourcePath) {
  return String(resourcePath || '').replace(/\\/g, '/');
}

function classifyExcalidrawResource(resourcePath) {
  const normalized = normalizePath(resourcePath);
  if (normalized.endsWith('/@excalidraw/excalidraw/dist/dev/index.js')) {
    return TARGET_FILES.DEV_INDEX;
  }
  if (normalized.endsWith('/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js')) {
    return TARGET_FILES.DEV_CHUNK;
  }
  if (normalized.endsWith('/@excalidraw/excalidraw/dist/prod/index.js')) {
    return TARGET_FILES.PROD_INDEX;
  }
  if (normalized.endsWith('/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js')) {
    return TARGET_FILES.PROD_CHUNK;
  }
  return null;
}

function countOccurrences(source, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = source.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function replaceExactOnce(source, anchor, replacement, label) {
  const count = countOccurrences(source, anchor);
  if (count !== 1) {
    throw new Error(
      `[excalidraw-perf-loader] Anchor "${label}" expected exactly 1 match for @excalidraw/excalidraw@${EXPECTED_EXCALIDRAW_VERSION}, found ${count}.`
    );
  }
  const idx = source.indexOf(anchor);
  return source.slice(0, idx) + replacement + source.slice(idx + anchor.length);
}

function assertExactOnce(source, needle, label) {
  const count = countOccurrences(source, needle);
  if (count !== 1) {
    throw new Error(
      `[excalidraw-perf-loader] Assertion "${label}" expected exactly 1 match for @excalidraw/excalidraw@${EXPECTED_EXCALIDRAW_VERSION}, found ${count}.`
    );
  }
}

/**
 * Generates the self-contained immutable WeakMap cache migration snippet injected inside
 * `Scene.replaceAllElements` (Item 2B). Never mutates `prevEl` or `nextEl`.
 */
function buildSceneCacheMigrationSnippet({ shapeCacheExpr, canvasCacheExpr, pathsCacheExpr }) {
  return [
    'const __hidesignIgnoredKeys = Object.assign(Object.create(null), { x: 1, y: 1, version: 1, versionNonce: 1, updated: 1, index: 1 });',
    'const __hidesignIsEmptyList = (v) => v == null || (Array.isArray(v) && v.length === 0);',
    'const __hidesignIsPlainObj = (v) => {',
    '  const p = Object.getPrototypeOf(v);',
    '  return p === null || Object.getPrototypeOf(p) === null;',
    '};',
    'const __hidesignStructEq = (a, b, depth, budget) => {',
    '  if (a === b) return true;',
    '  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);',
    '  if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;',
    '  if (depth > 5 || ++budget.n > 4096) return false;',
    '  if (Array.isArray(a) || Array.isArray(b)) {',
    '    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;',
    '    for (let i = 0; i < a.length; i++) {',
    '      if (!__hidesignStructEq(a[i], b[i], depth + 1, budget)) return false;',
    '    }',
    '    return true;',
    '  }',
    '  if (!__hidesignIsPlainObj(a) || !__hidesignIsPlainObj(b)) return false;',
    '  const ak = Object.keys(a);',
    '  const bk = Object.keys(b);',
    '  for (let i = 0; i < ak.length; i++) {',
    '    const k = ak[i];',
    '    if (!__hidesignStructEq(a[k], b[k], depth + 1, budget)) return false;',
    '  }',
    '  for (let i = 0; i < bk.length; i++) {',
    '    const k = bk[i];',
    '    if (!Object.prototype.hasOwnProperty.call(a, k) && b[k] !== void 0) return false;',
    '  }',
    '  return true;',
    '};',
    'const __hidesignPropEq = (k, a, b, budget) => {',
    '  if (k === "boundElements" && __hidesignIsEmptyList(a) && __hidesignIsEmptyList(b)) return true;',
    '  return __hidesignStructEq(a, b, 0, budget);',
    '};',
    'const __hidesignCanMigrateCaches = (prevEl, nextEl) => {',
    '  if (!prevEl || !nextEl || prevEl === nextEl) return false;',
    '  if (prevEl.type !== nextEl.type || prevEl.isDeleted || nextEl.isDeleted) return false;',
    '  const budget = { n: 0 };',
    '  const pk = Object.keys(prevEl);',
    '  for (let i = 0; i < pk.length; i++) {',
    '    const k = pk[i];',
    '    if (__hidesignIgnoredKeys[k]) continue;',
    '    if (!__hidesignPropEq(k, prevEl[k], nextEl[k], budget)) return false;',
    '  }',
    '  const nk = Object.keys(nextEl);',
    '  for (let i = 0; i < nk.length; i++) {',
    '    const k = nk[i];',
    '    if (__hidesignIgnoredKeys[k]) continue;',
    '    if (!Object.prototype.hasOwnProperty.call(prevEl, k) && !__hidesignPropEq(k, void 0, nextEl[k], budget)) return false;',
    '  }',
    '  return true;',
    '};',
    'if (this.elementsMap.size > 0) {',
    '  for (let __hi = 0; __hi < this.elements.length; __hi++) {',
    '    const __nextEl = this.elements[__hi];',
    '    const __prevEl = this.elementsMap.get(__nextEl.id);',
    '    if (__prevEl && __prevEl !== __nextEl && __hidesignCanMigrateCaches(__prevEl, __nextEl)) {',
    `      if (${shapeCacheExpr}.has(__prevEl) && !${shapeCacheExpr}.has(__nextEl)) {`,
    `        ${shapeCacheExpr}.set(__nextEl, ${shapeCacheExpr}.get(__prevEl));`,
    '      }',
    `      if (${pathsCacheExpr}.has(__prevEl) && !${pathsCacheExpr}.has(__nextEl)) {`,
    `        ${pathsCacheExpr}.set(__nextEl, ${pathsCacheExpr}.get(__prevEl));`,
    '      }',
    `      if (${canvasCacheExpr}.has(__prevEl) && !${canvasCacheExpr}.has(__nextEl)) {`,
    `        ${canvasCacheExpr}.set(__nextEl, { ...${canvasCacheExpr}.get(__prevEl), element: __nextEl });`,
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');
}

function patchDevChunk(source) {
  let code = source;
  const appliedPatches = [];

  // 1. throttleRAF: read & clear latest lastArgs inside rAF; remove lastArgsTrailing chaining;
  //    on Safari/WebKit, bypass Safari's 60Hz rAF cap via ~7.5ms performance.now() ProMotion pacing
  //    with 2ms post-render breathing room and trailing timer fallback.
  code = replaceExactOnce(
    code,
    `var throttleRAF = (fn, opts) => {
  let timerId = null;
  let lastArgs = null;
  let lastArgsTrailing = null;
  const scheduleFunc = (args) => {
    timerId = window.requestAnimationFrame(() => {
      timerId = null;
      fn(...args);
      lastArgs = null;
      if (lastArgsTrailing) {
        lastArgs = lastArgsTrailing;
        lastArgsTrailing = null;
        scheduleFunc(lastArgs);
      }
    });
  };
  const ret = (...args) => {
    if (define_import_meta_env_default.MODE === "test") {
      fn(...args);
      return;
    }
    lastArgs = args;
    if (timerId === null) {
      scheduleFunc(lastArgs);
    } else if (opts?.trailing) {
      lastArgsTrailing = args;
    }
  };
  ret.flush = () => {
    if (timerId !== null) {
      cancelAnimationFrame(timerId);
      timerId = null;
    }
    if (lastArgs) {
      fn(...lastArgsTrailing || lastArgs);
      lastArgs = lastArgsTrailing = null;
    }
  };
  ret.cancel = () => {
    lastArgs = lastArgsTrailing = null;
    if (timerId !== null) {
      cancelAnimationFrame(timerId);
      timerId = null;
    }
  };
  return ret;
};`,
    `var throttleRAF = (fn, opts) => {
  let timerId = null;
  let safariTimerId = null;
  let lastArgs = null;
  let isSafariWebKit = null;
  let lastStartAt = -100;
  let lastEndAt = -100;
  const runSafari = (args) => {
    const now = performance.now();
    lastStartAt = now;
    try {
      fn(...args);
    } finally {
      lastEndAt = performance.now();
    }
  };
  const scheduleFunc = () => {
    timerId = window.requestAnimationFrame(() => {
      timerId = null;
      const args = lastArgs;
      lastArgs = null;
      if (args) {
        fn(...args);
      }
    });
  };
  const ret = (...args) => {
    if (define_import_meta_env_default.MODE === "test") {
      fn(...args);
      return;
    }
    if (isSafariWebKit === null) {
      const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
      const mtp = typeof navigator !== "undefined" ? navigator.maxTouchPoints || 0 : 0;
      isSafariWebKit = Boolean(
        ua &&
        mtp === 0 &&
        /AppleWebKit/i.test(ua) &&
        !/Chrome|Chromium|CriOS|Edg|OPR|FxiOS|Firefox|iPad|iPhone|iPod|Mobile/i.test(ua) &&
        typeof performance !== "undefined" &&
        typeof performance.now === "function" &&
        typeof window !== "undefined" &&
        typeof window.setTimeout === "function"
      );
    }
    if (isSafariWebKit) {
      const now = performance.now();
      if (now - lastStartAt >= 7.5 && now - lastEndAt >= 2) {
        if (safariTimerId !== null) {
          window.clearTimeout(safariTimerId);
          safariTimerId = null;
        }
        lastArgs = null;
        runSafari(args);
        return;
      }
      lastArgs = args;
      if (safariTimerId === null) {
        const waitMs = Math.max(1, Math.ceil(Math.max(7.8 - (now - lastStartAt), 2 - (now - lastEndAt))));
        safariTimerId = window.setTimeout(() => {
          safariTimerId = null;
          const pending = lastArgs;
          lastArgs = null;
          if (pending) {
            runSafari(pending);
          }
        }, waitMs);
      }
      return;
    }
    lastArgs = args;
    if (timerId === null) {
      scheduleFunc();
    }
  };
  ret.flush = () => {
    if (safariTimerId !== null) {
      window.clearTimeout(safariTimerId);
      safariTimerId = null;
    }
    if (timerId !== null) {
      cancelAnimationFrame(timerId);
      timerId = null;
    }
    if (lastArgs) {
      const args = lastArgs;
      lastArgs = null;
      if (isSafariWebKit) {
        runSafari(args);
      } else {
        fn(...args);
      }
    }
  };
  ret.cancel = () => {
    lastArgs = null;
    if (safariTimerId !== null) {
      window.clearTimeout(safariTimerId);
      safariTimerId = null;
    }
    if (timerId !== null) {
      cancelAnimationFrame(timerId);
      timerId = null;
    }
  };
  return ret;
};`,
    'dev-chunk:throttleRAF'
  );
  appliedPatches.push('dev-chunk:throttleRAF');

  // 2. generateElementCanvas: lazy boundTextCanvas allocation + arrow punch-hole geometry
  code = replaceExactOnce(
    code,
    `  const boundTextElement = getBoundTextElement(element, elementsMap);
  const boundTextCanvas = document.createElement("canvas");
  const boundTextCanvasContext = boundTextCanvas.getContext("2d");
  if (isArrowElement(element) && boundTextElement) {
    const [x1, y1, x2, y2] = getElementAbsoluteCoords(element, elementsMap);
    const maxDim = Math.max(distance(x1, x2), distance(y1, y2));
    boundTextCanvas.width = maxDim * window.devicePixelRatio * scale + padding * scale * 10;
    boundTextCanvas.height = maxDim * window.devicePixelRatio * scale + padding * scale * 10;
    boundTextCanvasContext.translate(
      boundTextCanvas.width / 2,
      boundTextCanvas.height / 2
    );
    boundTextCanvasContext.rotate(element.angle);
    boundTextCanvasContext.drawImage(
      canvas,
      -canvas.width / 2,
      -canvas.height / 2,
      canvas.width,
      canvas.height
    );
    const [, , , , boundTextCx, boundTextCy] = getElementAbsoluteCoords(
      boundTextElement,
      elementsMap
    );
    boundTextCanvasContext.rotate(-element.angle);
    const offsetX = (boundTextCanvas.width - canvas.width) / 2;
    const offsetY = (boundTextCanvas.height - canvas.height) / 2;
    const shiftX = boundTextCanvas.width / 2 - (boundTextCx - x1) * window.devicePixelRatio * scale - offsetX - padding * scale;
    const shiftY = boundTextCanvas.height / 2 - (boundTextCy - y1) * window.devicePixelRatio * scale - offsetY - padding * scale;
    boundTextCanvasContext.translate(-shiftX, -shiftY);
    boundTextCanvasContext.clearRect(
      -(boundTextElement.width / 2 + BOUND_TEXT_PADDING) * window.devicePixelRatio * scale,
      -(boundTextElement.height / 2 + BOUND_TEXT_PADDING) * window.devicePixelRatio * scale,
      (boundTextElement.width + BOUND_TEXT_PADDING * 2) * window.devicePixelRatio * scale,
      (boundTextElement.height + BOUND_TEXT_PADDING * 2) * window.devicePixelRatio * scale
    );
  }
  return {
    element,
    canvas,
    theme: appState.theme,
    scale,
    zoomValue: zoom.value,
    canvasOffsetX,
    canvasOffsetY,
    boundTextElementVersion: getBoundTextElement(element, elementsMap)?.version || null,
    containingFrameOpacity: getContainingFrame(element, elementsMap)?.opacity || 100,
    boundTextCanvas,
    angle: element.angle,
    imageCrop: isImageElement(element) ? element.crop : null
  };`,
    `  const isArrow = isArrowElement(element);
  const boundTextElement = isArrow ? getBoundTextElement(element, elementsMap) : null;
  let boundTextCanvas = null;
  let arrowBoundTextHole = null;
  if (isArrow && boundTextElement) {
    boundTextCanvas = document.createElement("canvas");
    const boundTextCanvasContext = boundTextCanvas.getContext("2d");
    const [x1, y1, x2, y2] = getElementAbsoluteCoords(element, elementsMap);
    const maxDim = Math.max(distance(x1, x2), distance(y1, y2));
    boundTextCanvas.width = maxDim * window.devicePixelRatio * scale + padding * scale * 10;
    boundTextCanvas.height = maxDim * window.devicePixelRatio * scale + padding * scale * 10;
    boundTextCanvasContext.translate(
      boundTextCanvas.width / 2,
      boundTextCanvas.height / 2
    );
    boundTextCanvasContext.rotate(element.angle);
    boundTextCanvasContext.drawImage(
      canvas,
      -canvas.width / 2,
      -canvas.height / 2,
      canvas.width,
      canvas.height
    );
    const [, , , , boundTextCx, boundTextCy] = getElementAbsoluteCoords(
      boundTextElement,
      elementsMap
    );
    arrowBoundTextHole = {
      relX: boundTextCx - x1,
      relY: boundTextCy - y1,
      w: boundTextElement.width,
      h: boundTextElement.height
    };
    boundTextCanvasContext.rotate(-element.angle);
    const offsetX = (boundTextCanvas.width - canvas.width) / 2;
    const offsetY = (boundTextCanvas.height - canvas.height) / 2;
    const shiftX = boundTextCanvas.width / 2 - (boundTextCx - x1) * window.devicePixelRatio * scale - offsetX - padding * scale;
    const shiftY = boundTextCanvas.height / 2 - (boundTextCy - y1) * window.devicePixelRatio * scale - offsetY - padding * scale;
    boundTextCanvasContext.translate(-shiftX, -shiftY);
    boundTextCanvasContext.clearRect(
      -(boundTextElement.width / 2 + BOUND_TEXT_PADDING) * window.devicePixelRatio * scale,
      -(boundTextElement.height / 2 + BOUND_TEXT_PADDING) * window.devicePixelRatio * scale,
      (boundTextElement.width + BOUND_TEXT_PADDING * 2) * window.devicePixelRatio * scale,
      (boundTextElement.height + BOUND_TEXT_PADDING * 2) * window.devicePixelRatio * scale
    );
  }
  return {
    element,
    canvas,
    theme: appState.theme,
    scale,
    zoomValue: zoom.value,
    canvasOffsetX,
    canvasOffsetY,
    boundTextElementVersion: isArrow ? boundTextElement?.version || null : null,
    containingFrameOpacity: getContainingFrame(element, elementsMap)?.opacity || 100,
    boundTextCanvas,
    arrowBoundTextHole,
    angle: element.angle,
    imageCrop: isImageElement(element) ? element.crop : null
  };`,
    'dev-chunk:lazy-boundTextCanvas'
  );
  appliedPatches.push('dev-chunk:lazy-boundTextCanvas');

  // 3. generateElementWithCanvas: gate boundTextElementVersion invalidation to arrows + punch-hole check
  code = replaceExactOnce(
    code,
    `var generateElementWithCanvas = (element, elementsMap, renderConfig, appState) => {
  const zoom = renderConfig ? appState.zoom : defaultAppState.zoom;
  const prevElementWithCanvas = elementWithCanvasCache.get(element);
  const shouldRegenerateBecauseZoom = prevElementWithCanvas && prevElementWithCanvas.zoomValue !== zoom.value && !appState?.shouldCacheIgnoreZoom;
  const boundTextElement = getBoundTextElement(element, elementsMap);
  const boundTextElementVersion = boundTextElement?.version || null;
  const imageCrop = isImageElement(element) ? element.crop : null;
  const containingFrameOpacity = getContainingFrame(element, elementsMap)?.opacity || 100;
  if (!prevElementWithCanvas || shouldRegenerateBecauseZoom || prevElementWithCanvas.theme !== appState.theme || prevElementWithCanvas.boundTextElementVersion !== boundTextElementVersion || prevElementWithCanvas.imageCrop !== imageCrop || prevElementWithCanvas.containingFrameOpacity !== containingFrameOpacity || // since we rotate the canvas when copying from cached canvas, we don't
  // regenerate the cached canvas. But we need to in case of labels which are
  // cached alongside the arrow, and we want the labels to remain unrotated
  // with respect to the arrow.
  isArrowElement(element) && boundTextElement && element.angle !== prevElementWithCanvas.angle) {
    const elementWithCanvas = generateElementCanvas(
      element,
      elementsMap,
      zoom,
      renderConfig,
      appState
    );
    if (!elementWithCanvas) {
      return null;
    }
    elementWithCanvasCache.set(element, elementWithCanvas);
    return elementWithCanvas;
  }
  return prevElementWithCanvas;
};`,
    `var generateElementWithCanvas = (element, elementsMap, renderConfig, appState) => {
  const zoom = renderConfig ? appState.zoom : defaultAppState.zoom;
  const prevElementWithCanvas = elementWithCanvasCache.get(element);
  const shouldRegenerateBecauseZoom = prevElementWithCanvas && prevElementWithCanvas.zoomValue !== zoom.value && !appState?.shouldCacheIgnoreZoom;
  const isArrow = isArrowElement(element);
  const boundTextElement = isArrow ? getBoundTextElement(element, elementsMap) : null;
  const boundTextElementVersion = boundTextElement?.version || null;
  const imageCrop = isImageElement(element) ? element.crop : null;
  const containingFrameOpacity = getContainingFrame(element, elementsMap)?.opacity || 100;
  let shouldRegenerateForArrowBoundText = false;
  if (isArrow && prevElementWithCanvas) {
    if (boundTextElement) {
      if (!prevElementWithCanvas.boundTextCanvas || element.angle !== prevElementWithCanvas.angle) {
        shouldRegenerateForArrowBoundText = true;
      } else if (prevElementWithCanvas.boundTextElementVersion !== boundTextElementVersion) {
        const hole = prevElementWithCanvas.arrowBoundTextHole;
        if (!hole) {
          shouldRegenerateForArrowBoundText = true;
        } else {
          const [x1, y1] = getElementAbsoluteCoords(element, elementsMap);
          const [, , , , boundTextCx, boundTextCy] = getElementAbsoluteCoords(boundTextElement, elementsMap);
          if (Math.abs(boundTextCx - x1 - hole.relX) > 1e-6 || Math.abs(boundTextCy - y1 - hole.relY) > 1e-6 || Math.abs(boundTextElement.width - hole.w) > 1e-6 || Math.abs(boundTextElement.height - hole.h) > 1e-6) {
            shouldRegenerateForArrowBoundText = true;
          }
        }
      }
    } else if (prevElementWithCanvas.boundTextCanvas || prevElementWithCanvas.boundTextElementVersion !== null) {
      shouldRegenerateForArrowBoundText = true;
    }
  }
  if (!prevElementWithCanvas || shouldRegenerateBecauseZoom || prevElementWithCanvas.theme !== appState.theme || shouldRegenerateForArrowBoundText || prevElementWithCanvas.imageCrop !== imageCrop || prevElementWithCanvas.containingFrameOpacity !== containingFrameOpacity) {
    const elementWithCanvas = generateElementCanvas(
      element,
      elementsMap,
      zoom,
      renderConfig,
      appState
    );
    if (!elementWithCanvas) {
      return null;
    }
    elementWithCanvasCache.set(element, elementWithCanvas);
    return elementWithCanvas;
  }
  return prevElementWithCanvas;
};`,
    'dev-chunk:gate-boundTextElementVersion'
  );
  appliedPatches.push('dev-chunk:gate-boundTextElementVersion');

  // 4. renderElement freedraw: support dedicated directDrawFreedraw flag
  code = replaceExactOnce(
    code,
    `    case "freedraw": {
      ShapeCache.generateElementShape(element, null);
      if (renderConfig.isExporting) {`,
    `    case "freedraw": {
      ShapeCache.generateElementShape(element, null);
      if (renderConfig.isExporting || renderConfig.directDrawFreedraw) {`,
    'dev-chunk:freedraw-directDraw'
  );
  appliedPatches.push('dev-chunk:freedraw-directDraw');

  // 5. Scene.replaceAllElements: immutable WeakMap cache migration
  const devMigrate = buildSceneCacheMigrationSnippet({
    shapeCacheExpr: 'ShapeCache.cache',
    canvasCacheExpr: 'elementWithCanvasCache',
    pathsCacheExpr: 'pathsCache',
  });
  code = replaceExactOnce(
    code,
    `  replaceAllElements(nextElements) {
    const _nextElements = (
      // ts doesn't like \`Array.isArray\` of \`instanceof Map\`
      nextElements instanceof Array ? nextElements : Array.from(nextElements.values())
    );
    const nextFrameLikes = [];
    validateIndicesThrottled(_nextElements);
    this.elements = syncInvalidIndices(_nextElements);
    this.elementsMap.clear();`,
    `  replaceAllElements(nextElements) {
    const _nextElements = (
      // ts doesn't like \`Array.isArray\` of \`instanceof Map\`
      nextElements instanceof Array ? nextElements : Array.from(nextElements.values())
    );
    const nextFrameLikes = [];
    validateIndicesThrottled(_nextElements);
    this.elements = syncInvalidIndices(_nextElements);
${devMigrate}
    this.elementsMap.clear();`,
    'dev-chunk:scene-cache-migration'
  );
  appliedPatches.push('dev-chunk:scene-cache-migration');

  // 6. Scene.triggerUpdate: collision-free monotonic 32-bit sceneNonce
  code = replaceExactOnce(
    code,
    `  triggerUpdate() {
    this.sceneNonce = randomInteger();`,
    `  triggerUpdate() {
    this.sceneNonce = ((this.sceneNonce || 0) + 1) >>> 0 || 1;`,
    'dev-chunk:scene-triggerUpdate-monotonic'
  );
  appliedPatches.push('dev-chunk:scene-triggerUpdate-monotonic');

  // 7. updateBoundElements & dragSelectedElements: early-exit when unbound + O(K) single Set allocation per frame
  code = replaceExactOnce(
    code,
    `var updateBoundElements = (changedElement, elementsMap, options) => {
  const { newSize, simultaneouslyUpdated } = options ?? {};
  const simultaneouslyUpdatedElementIds = getSimultaneouslyUpdatedElementIds(
    simultaneouslyUpdated
  );
  if (!isBindableElement(changedElement)) {
    return;
  }`,
    `var updateBoundElements = (changedElement, elementsMap, options) => {
  if (!isBindableElement(changedElement) || !changedElement.boundElements?.length) {
    return;
  }
  const { newSize, simultaneouslyUpdated, simultaneouslyUpdatedIds } = options ?? {};
  const simultaneouslyUpdatedElementIds = simultaneouslyUpdatedIds ?? getSimultaneouslyUpdatedElementIds(
    simultaneouslyUpdated
  );`,
    'dev-chunk:updateBoundElements-fast'
  );
  code = replaceExactOnce(
    code,
    `var dragSelectedElements = (pointerDownState, _selectedElements, offset, scene, snapOffset, gridSize) => {
  if (_selectedElements.length === 1 && isElbowArrow(_selectedElements[0]) && (_selectedElements[0].startBinding || _selectedElements[0].endBinding)) {
    return;
  }
  const selectedElements = _selectedElements.filter((element) => {
    if (isElbowArrow(element) && element.startBinding && element.endBinding) {
      const startElement = _selectedElements.find(
        (el) => el.id === element.startBinding?.elementId
      );
      const endElement = _selectedElements.find(
        (el) => el.id === element.endBinding?.elementId
      );
      return startElement && endElement;
    }
    return true;
  });
  const elementsToUpdate = new Set(
    selectedElements
  );
  const frames = selectedElements.filter((e) => isFrameLikeElement(e)).map((f) => f.id);
  if (frames.length > 0) {
    for (const element of scene.getNonDeletedElements()) {
      if (element.frameId !== null && frames.includes(element.frameId)) {
        elementsToUpdate.add(element);
      }
    }
  }
  const commonBounds = getCommonBounds(
    Array.from(elementsToUpdate).map(
      (el) => pointerDownState.originalElements.get(el.id) ?? el
    )
  );
  const adjustedOffset = calculateOffset(
    commonBounds,
    offset,
    snapOffset,
    gridSize
  );
  elementsToUpdate.forEach((element) => {
    updateElementCoords(pointerDownState, element, adjustedOffset);
    if (!isArrowElement(element)) {
      const textElement = getBoundTextElement(
        element,
        scene.getNonDeletedElementsMap()
      );
      if (textElement) {
        updateElementCoords(pointerDownState, textElement, adjustedOffset);
      }
      updateBoundElements(element, scene.getElementsMapIncludingDeleted(), {
        simultaneouslyUpdated: Array.from(elementsToUpdate)
      });
    }
  });
};`,
    `var dragSelectedElements = (pointerDownState, _selectedElements, offset, scene, snapOffset, gridSize) => {
  if (_selectedElements.length === 1 && isElbowArrow(_selectedElements[0]) && (_selectedElements[0].startBinding || _selectedElements[0].endBinding)) {
    return;
  }
  let _selectedIdsSet = null;
  const selectedElements = _selectedElements.filter((element) => {
    if (isElbowArrow(element) && element.startBinding && element.endBinding) {
      if (!_selectedIdsSet) {
        _selectedIdsSet = new Set(_selectedElements.map((el) => el.id));
      }
      return _selectedIdsSet.has(element.startBinding.elementId) && _selectedIdsSet.has(element.endBinding.elementId);
    }
    return true;
  });
  const elementsToUpdate = new Set(
    selectedElements
  );
  let framesSet = null;
  for (let i = 0; i < selectedElements.length; i++) {
    const e = selectedElements[i];
    if (isFrameLikeElement(e)) {
      if (!framesSet) framesSet = new Set();
      framesSet.add(e.id);
    }
  }
  if (framesSet) {
    for (const element of scene.getNonDeletedElements()) {
      if (element.frameId !== null && framesSet.has(element.frameId)) {
        elementsToUpdate.add(element);
      }
    }
  }
  const elementsToUpdateArray = Array.from(elementsToUpdate);
  const commonBounds = getCommonBounds(
    elementsToUpdateArray.map(
      (el) => pointerDownState.originalElements.get(el.id) ?? el
    )
  );
  const adjustedOffset = calculateOffset(
    commonBounds,
    offset,
    snapOffset,
    gridSize
  );
  const nonDeletedMap = scene.getNonDeletedElementsMap();
  const allElementsMap = scene.getElementsMapIncludingDeleted();
  let simultaneouslyUpdatedIds = null;
  for (let i = 0; i < elementsToUpdateArray.length; i++) {
    const element = elementsToUpdateArray[i];
    updateElementCoords(pointerDownState, element, adjustedOffset);
    if (!isArrowElement(element)) {
      const textElement = getBoundTextElement(
        element,
        nonDeletedMap
      );
      if (textElement) {
        updateElementCoords(pointerDownState, textElement, adjustedOffset);
      }
      if (element.boundElements?.length) {
        if (!simultaneouslyUpdatedIds) {
          simultaneouslyUpdatedIds = new Set(elementsToUpdateArray.map((el) => el.id));
        }
        updateBoundElements(element, allElementsMap, {
          simultaneouslyUpdated: elementsToUpdateArray,
          simultaneouslyUpdatedIds
        });
      }
    }
  }
};`,
    'dev-chunk:dragSelectedElements-linear'
  );
  appliedPatches.push('dev-chunk:drag-boundElements-linear');

  // 8. strokeGrid: batch regular dashed lines (with dashPeriod-aligned offscreen endpoints) and bold solid lines into <= 2 stroke() calls
  code = replaceExactOnce(
    code,
    `var strokeGrid = (context, gridSize, gridStep, scrollX, scrollY, zoom, width, height) => {
  const offsetX = scrollX % gridSize - gridSize;
  const offsetY = scrollY % gridSize - gridSize;
  const actualGridSize = gridSize * zoom.value;
  const spaceWidth = 1 / zoom.value;
  context.save();
  if (zoom.value === 1) {
    context.translate(offsetX % 1 ? 0 : 0.5, offsetY % 1 ? 0 : 0.5);
  }
  for (let x = offsetX; x < offsetX + width + gridSize * 2; x += gridSize) {
    const isBold = gridStep > 1 && Math.round(x - scrollX) % (gridStep * gridSize) === 0;
    if (!isBold && actualGridSize < 10) {
      continue;
    }
    const lineWidth = Math.min(1 / zoom.value, isBold ? 4 : 1);
    context.lineWidth = lineWidth;
    const lineDash = [lineWidth * 3, spaceWidth + (lineWidth + spaceWidth)];
    context.beginPath();
    context.setLineDash(isBold ? [] : lineDash);
    context.strokeStyle = isBold ? GridLineColor.Bold : GridLineColor.Regular;
    context.moveTo(x, offsetY - gridSize);
    context.lineTo(x, Math.ceil(offsetY + height + gridSize * 2));
    context.stroke();
  }
  for (let y = offsetY; y < offsetY + height + gridSize * 2; y += gridSize) {
    const isBold = gridStep > 1 && Math.round(y - scrollY) % (gridStep * gridSize) === 0;
    if (!isBold && actualGridSize < 10) {
      continue;
    }
    const lineWidth = Math.min(1 / zoom.value, isBold ? 4 : 1);
    context.lineWidth = lineWidth;
    const lineDash = [lineWidth * 3, spaceWidth + (lineWidth + spaceWidth)];
    context.beginPath();
    context.setLineDash(isBold ? [] : lineDash);
    context.strokeStyle = isBold ? GridLineColor.Bold : GridLineColor.Regular;
    context.moveTo(offsetX - gridSize, y);
    context.lineTo(Math.ceil(offsetX + width + gridSize * 2), y);
    context.stroke();
  }
  context.restore();
};`,
    `var strokeGrid = (context, gridSize, gridStep, scrollX, scrollY, zoom, width, height) => {
  if (!gridSize || gridSize <= 0 || !zoom?.value || zoom.value <= 0) {
    return;
  }
  const offsetX = scrollX % gridSize - gridSize;
  const offsetY = scrollY % gridSize - gridSize;
  const actualGridSize = gridSize * zoom.value;
  const spaceWidth = 1 / zoom.value;
  const xStart = offsetX - gridSize;
  const yStart = offsetY - gridSize;
  const xLimit = offsetX + width + gridSize * 2;
  const yLimit = offsetY + height + gridSize * 2;
  const boldXEnd = Math.ceil(xLimit);
  const boldYEnd = Math.ceil(yLimit);
  const boldStride = gridStep > 1 ? gridStep * gridSize : 0;
  context.save();
  if (zoom.value === 1) {
    context.translate(offsetX % 1 ? 0 : 0.5, offsetY % 1 ? 0 : 0.5);
  }
  if (actualGridSize >= 10) {
    const regLineWidth = Math.min(spaceWidth, 1);
    const lineDash = [regLineWidth * 3, spaceWidth + (regLineWidth + spaceWidth)];
    const dashPeriod = lineDash[0] + lineDash[1];
    const regXEnd = dashPeriod > 0 ? xStart + Math.ceil((boldXEnd - xStart) / dashPeriod) * dashPeriod : boldXEnd;
    const regYEnd = dashPeriod > 0 ? yStart + Math.ceil((boldYEnd - yStart) / dashPeriod) * dashPeriod : boldYEnd;
    let hasRegular = false;
    context.beginPath();
    for (let x = offsetX; x < xLimit; x += gridSize) {
      if (boldStride > 0 && Math.round(x - scrollX) % boldStride === 0) {
        continue;
      }
      hasRegular = true;
      context.moveTo(x, yStart);
      context.lineTo(x, regYEnd);
    }
    for (let y = offsetY; y < yLimit; y += gridSize) {
      if (boldStride > 0 && Math.round(y - scrollY) % boldStride === 0) {
        continue;
      }
      hasRegular = true;
      context.moveTo(xStart, y);
      context.lineTo(regXEnd, y);
    }
    if (hasRegular) {
      context.lineWidth = regLineWidth;
      context.setLineDash(lineDash);
      context.strokeStyle = GridLineColor.Regular;
      context.stroke();
    }
  }
  if (boldStride > 0) {
    let hasBold = false;
    context.beginPath();
    for (let x = offsetX; x < xLimit; x += gridSize) {
      if (Math.round(x - scrollX) % boldStride !== 0) {
        continue;
      }
      hasBold = true;
      context.moveTo(x, yStart);
      context.lineTo(x, boldYEnd);
    }
    for (let y = offsetY; y < yLimit; y += gridSize) {
      if (Math.round(y - scrollY) % boldStride !== 0) {
        continue;
      }
      hasBold = true;
      context.moveTo(xStart, y);
      context.lineTo(boldXEnd, y);
    }
    if (hasBold) {
      context.lineWidth = Math.min(spaceWidth, 4);
      context.setLineDash([]);
      context.strokeStyle = GridLineColor.Bold;
      context.stroke();
    }
  }
  context.restore();
};`,
    'dev-chunk:strokeGrid-batched'
  );
  appliedPatches.push('dev-chunk:strokeGrid-batched');

  return { code, appliedPatches };
}

function patchProdChunk(source) {
  let code = source;
  const appliedPatches = [];

  // 1. throttleRAF (pd): latest-args rAF + Safari/WebKit 120Hz ProMotion micro-throttling
  code = replaceExactOnce(
    code,
    `pd=(e,t)=>{let n=null,r=null,o=null,i=s=>{n=window.requestAnimationFrame(()=>{n=null,e(...s),r=null,o&&(r=o,o=null,i(r))})},a=(...s)=>{if(M.MODE==="test"){e(...s);return}r=s,n===null?i(r):t?.trailing&&(o=s)};return a.flush=()=>{n!==null&&(cancelAnimationFrame(n),n=null),r&&(e(...o||r),r=o=null)},a.cancel=()=>{r=o=null,n!==null&&(cancelAnimationFrame(n),n=null)},a}`,
    `pd=(e,t)=>{let n=null,__st=null,r=null,__sw=null,__ls=-100,__le=-100,__rs=s=>{__ls=performance.now();try{e(...s)}finally{__le=performance.now()}},i=()=>{n=window.requestAnimationFrame(()=>{n=null;let s=r;r=null,s&&e(...s)})},a=(...s)=>{if(M.MODE==="test"){e(...s);return}if(__sw===null){let __u=typeof navigator!="undefined"?navigator.userAgent||"":"",__mt=typeof navigator!="undefined"?navigator.maxTouchPoints||0:0;__sw=Boolean(__u&&__mt===0&&/AppleWebKit/i.test(__u)&&!/Chrome|Chromium|CriOS|Edg|OPR|FxiOS|Firefox|iPad|iPhone|iPod|Mobile/i.test(__u)&&typeof performance!="undefined"&&typeof performance.now=="function"&&typeof window!="undefined"&&typeof window.setTimeout=="function")}if(__sw){let __nw=performance.now();if(__nw-__ls>=7.5&&__nw-__le>=2){__st!==null&&(window.clearTimeout(__st),__st=null),r=null,__rs(s);return}r=s,__st===null&&(__st=window.setTimeout(()=>{__st=null;let __p=r;r=null,__p&&__rs(__p)},Math.max(1,Math.ceil(Math.max(7.8-(__nw-__ls),2-(__nw-__le))))));return}r=s,n===null&&i()};return a.flush=()=>{if(__st!==null&&(window.clearTimeout(__st),__st=null),n!==null&&(cancelAnimationFrame(n),n=null),r){let s=r;r=null,__sw?__rs(s):e(...s)}},a.cancel=()=>{r=null,__st!==null&&(window.clearTimeout(__st),__st=null),n!==null&&(cancelAnimationFrame(n),n=null)},a}`,
    'prod-chunk:throttleRAF'
  );
  appliedPatches.push('prod-chunk:throttleRAF');

  // 2. generateElementCanvas (K1): lazy boundTextCanvas allocation + arrow punch-hole
  code = replaceExactOnce(
    code,
    `let b=oe(e,t),E=document.createElement("canvas"),g=E.getContext("2d");if(ee(e)&&b){let[h,x,y,w]=C(e,t),I=Math.max(dt(h,y),dt(x,w));E.width=I*window.devicePixelRatio*l+s*l*10,E.height=I*window.devicePixelRatio*l+s*l*10,g.translate(E.width/2,E.height/2),g.rotate(e.angle),g.drawImage(i,-i.width/2,-i.height/2,i.width,i.height);let[,,,,S,v]=C(b,t);g.rotate(-e.angle);let D=(E.width-i.width)/2,$=(E.height-i.height)/2,N=E.width/2-(S-h)*window.devicePixelRatio*l-D-s*l,B=E.height/2-(v-x)*window.devicePixelRatio*l-$-s*l;g.translate(-N,-B),g.clearRect(-(b.width/2+Se)*window.devicePixelRatio*l,-(b.height/2+Se)*window.devicePixelRatio*l,(b.width+Se*2)*window.devicePixelRatio*l,(b.height+Se*2)*window.devicePixelRatio*l)}return{element:e,canvas:i,theme:o.theme,scale:l,zoomValue:n.value,canvasOffsetX:U,canvasOffsetY:p,boundTextElementVersion:oe(e,t)?.version||null,containingFrameOpacity:We(e,t)?.opacity||100,boundTextCanvas:E,angle:e.angle,imageCrop:Ye(e)?e.crop:null}}`,
    `let __ia=ee(e),b=__ia?oe(e,t):null,E=null,__ah=null;if(__ia&&b){E=document.createElement("canvas");let g=E.getContext("2d"),[h,x,y,w]=C(e,t),I=Math.max(dt(h,y),dt(x,w));E.width=I*window.devicePixelRatio*l+s*l*10,E.height=I*window.devicePixelRatio*l+s*l*10,g.translate(E.width/2,E.height/2),g.rotate(e.angle),g.drawImage(i,-i.width/2,-i.height/2,i.width,i.height);let[,,,,S,v]=C(b,t);__ah={relX:S-h,relY:v-x,w:b.width,h:b.height},g.rotate(-e.angle);let D=(E.width-i.width)/2,$=(E.height-i.height)/2,N=E.width/2-(S-h)*window.devicePixelRatio*l-D-s*l,B=E.height/2-(v-x)*window.devicePixelRatio*l-$-s*l;g.translate(-N,-B),g.clearRect(-(b.width/2+Se)*window.devicePixelRatio*l,-(b.height/2+Se)*window.devicePixelRatio*l,(b.width+Se*2)*window.devicePixelRatio*l,(b.height+Se*2)*window.devicePixelRatio*l)}return{element:e,canvas:i,theme:o.theme,scale:l,zoomValue:n.value,canvasOffsetX:U,canvasOffsetY:p,boundTextElementVersion:__ia?b?.version||null:null,containingFrameOpacity:We(e,t)?.opacity||100,boundTextCanvas:E,arrowBoundTextHole:__ah,angle:e.angle,imageCrop:Ye(e)?e.crop:null}}`,
    'prod-chunk:lazy-boundTextCanvas'
  );
  appliedPatches.push('prod-chunk:lazy-boundTextCanvas');

  // 3. generateElementWithCanvas (F1): gate boundTextElementVersion to arrows + punch-hole check
  code = replaceExactOnce(
    code,
    `F1=(e,t,n,r)=>{let o=n?r.zoom:$m.zoom,i=Jo.get(e),a=i&&i.zoomValue!==o.value&&!r?.shouldCacheIgnoreZoom,s=oe(e,t),d=s?.version||null,c=Ye(e)?e.crop:null,l=We(e,t)?.opacity||100;if(!i||a||i.theme!==r.theme||i.boundTextElementVersion!==d||i.imageCrop!==c||i.containingFrameOpacity!==l||ee(e)&&s&&e.angle!==i.angle){let U=K1(e,t,o,n,r);return U?(Jo.set(e,U),U):null}return i},ya=`,
    `F1=(e,t,n,r)=>{let o=n?r.zoom:$m.zoom,i=Jo.get(e),a=i&&i.zoomValue!==o.value&&!r?.shouldCacheIgnoreZoom,__ia=ee(e),s=__ia?oe(e,t):null,d=s?.version||null,c=Ye(e)?e.crop:null,l=We(e,t)?.opacity||100,__rb=!1;if(__ia&&i){if(s){if(!i.boundTextCanvas||e.angle!==i.angle)__rb=!0;else if(i.boundTextElementVersion!==d){let __h=i.arrowBoundTextHole;if(!__h)__rb=!0;else{let[__x1,__y1]=C(e,t),[,,,,__cx,__cy]=C(s,t);(Math.abs(__cx-__x1-__h.relX)>1e-6||Math.abs(__cy-__y1-__h.relY)>1e-6||Math.abs(s.width-__h.w)>1e-6||Math.abs(s.height-__h.h)>1e-6)&&(__rb=!0)}}}else(i.boundTextCanvas||i.boundTextElementVersion!==null)&&(__rb=!0)}if(!i||a||i.theme!==r.theme||__rb||i.imageCrop!==c||i.containingFrameOpacity!==l){let U=K1(e,t,o,n,r);return U?(Jo.set(e,U),U):null}return i},ya=`,
    'prod-chunk:gate-boundTextElementVersion'
  );
  appliedPatches.push('prod-chunk:gate-boundTextElementVersion');

  // 4. renderElement freedraw: support dedicated directDrawFreedraw flag
  code = replaceExactOnce(
    code,
    `case"freedraw":{if(he.generateElementShape(e,null),i.isExporting){`,
    `case"freedraw":{if(he.generateElementShape(e,null),i.isExporting||i.directDrawFreedraw){`,
    'prod-chunk:freedraw-directDraw'
  );
  appliedPatches.push('prod-chunk:freedraw-directDraw');

  // 5. Scene.replaceAllElements: immutable WeakMap cache migration
  const prodMigrate = buildSceneCacheMigrationSnippet({
    shapeCacheExpr: 'he.cache',
    canvasCacheExpr: 'Jo',
    pathsCacheExpr: 'C1',
  });
  code = replaceExactOnce(
    code,
    `replaceAllElements(t){let n=t instanceof Array?t:Array.from(t.values()),r=[];u9(n),this.elements=An(n),this.elementsMap.clear(),`,
    `replaceAllElements(t){let n=t instanceof Array?t:Array.from(t.values()),r=[];u9(n),this.elements=An(n);\n${prodMigrate}\nthis.elementsMap.clear(),`,
    'prod-chunk:scene-cache-migration'
  );
  appliedPatches.push('prod-chunk:scene-cache-migration');

  // 6. Scene.triggerUpdate: collision-free monotonic 32-bit sceneNonce
  code = replaceExactOnce(
    code,
    `triggerUpdate(){this.sceneNonce=Vt();for(let t of Array.from(this.callbacks))t()}`,
    `triggerUpdate(){this.sceneNonce=((this.sceneNonce||0)+1)>>>0||1;for(let t of Array.from(this.callbacks))t()}`,
    'prod-chunk:scene-triggerUpdate-monotonic'
  );
  appliedPatches.push('prod-chunk:scene-triggerUpdate-monotonic');

  // 7. updateBoundElements (Jt) & dragSelectedElements (N9): early-exit when unbound + O(K) single Set allocation per frame
  code = replaceExactOnce(
    code,
    `Jt=(e,t,n)=>{let{newSize:r,simultaneouslyUpdated:o}=n??{},i=fb(o);xt(e)&&ci(t,e,a=>{`,
    `Jt=(e,t,n)=>{if(!xt(e)||!e.boundElements?.length)return;let{newSize:r,simultaneouslyUpdated:o,simultaneouslyUpdatedIds:__si}=n??{},i=__si??fb(o);ci(t,e,a=>{`,
    'prod-chunk:updateBoundElements-fast'
  );
  code = replaceExactOnce(
    code,
    `var N9=(e,t,n,r,o,i)=>{if(t.length===1&&X(t[0])&&(t[0].startBinding||t[0].endBinding))return;let a=t.filter(U=>{if(X(U)&&U.startBinding&&U.endBinding){let p=t.find(b=>b.id===U.startBinding?.elementId),m=t.find(b=>b.id===U.endBinding?.elementId);return p&&m}return!0}),s=new Set(a),d=a.filter(U=>de(U)).map(U=>U.id);if(d.length>0)for(let U of r.getNonDeletedElements())U.frameId!==null&&d.includes(U.frameId)&&s.add(U);let c=$e(Array.from(s).map(U=>e.originalElements.get(U.id)??U)),l=F9(c,n,o,i);s.forEach(U=>{if(o6(e,U,l),!ee(U)){let p=oe(U,r.getNonDeletedElementsMap());p&&o6(e,p,l),Jt(U,r.getElementsMapIncludingDeleted(),{simultaneouslyUpdated:Array.from(s)})}})},`,
    `var N9=(e,t,n,r,o,i)=>{if(t.length===1&&X(t[0])&&(t[0].startBinding||t[0].endBinding))return;let __ss=null,a=t.filter(U=>X(U)&&U.startBinding&&U.endBinding?(__ss||(__ss=new Set(t.map(b=>b.id))),__ss.has(U.startBinding.elementId)&&__ss.has(U.endBinding.elementId)):!0),s=new Set(a),__fs=null;for(let U=0;U<a.length;U++){let p=a[U];de(p)&&(__fs||(__fs=new Set),__fs.add(p.id))}if(__fs)for(let U of r.getNonDeletedElements())U.frameId!==null&&__fs.has(U.frameId)&&s.add(U);let __arr=Array.from(s),c=$e(__arr.map(U=>e.originalElements.get(U.id)??U)),l=F9(c,n,o,i),__ndm=r.getNonDeletedElementsMap(),__am=r.getElementsMapIncludingDeleted(),__si=null;for(let U=0;U<__arr.length;U++){let p=__arr[U];if(o6(e,p,l),!ee(p)){let m=oe(p,__ndm);m&&o6(e,m,l),p.boundElements?.length&&(__si||(__si=new Set(__arr.map(b=>b.id))),Jt(p,__am,{simultaneouslyUpdated:__arr,simultaneouslyUpdatedIds:__si}))}}},`,
    'prod-chunk:dragSelectedElements-linear'
  );
  appliedPatches.push('prod-chunk:drag-boundElements-linear');

  // 8. strokeGrid (g7): batch regular dashed lines (dashPeriod-aligned) and bold solid lines into <= 2 stroke() calls
  code = replaceExactOnce(
    code,
    `g7=(e,t,n,r,o,i,a,s)=>{let d=r%t-t,c=o%t-t,l=t*i.value,U=1/i.value;e.save(),i.value===1&&e.translate(d%1?0:.5,c%1?0:.5);for(let p=d;p<d+a+t*2;p+=t){let m=n>1&&Math.round(p-r)%(n*t)===0;if(!m&&l<10)continue;let b=Math.min(1/i.value,m?4:1);e.lineWidth=b;let E=[b*3,U+(b+U)];e.beginPath(),e.setLineDash(m?[]:E),e.strokeStyle=m?Ti.Bold:Ti.Regular,e.moveTo(p,c-t),e.lineTo(p,Math.ceil(c+s+t*2)),e.stroke()}for(let p=c;p<c+s+t*2;p+=t){let m=n>1&&Math.round(p-o)%(n*t)===0;if(!m&&l<10)continue;let b=Math.min(1/i.value,m?4:1);e.lineWidth=b;let E=[b*3,U+(b+U)];e.beginPath(),e.setLineDash(m?[]:E),e.strokeStyle=m?Ti.Bold:Ti.Regular,e.moveTo(d-t,p),e.lineTo(Math.ceil(d+a+t*2),p),e.stroke()}e.restore()}`,
    `g7=(e,t,n,r,o,i,a,s)=>{if(!t||t<=0||!i?.value||i.value<=0)return;let d=r%t-t,c=o%t-t,l=t*i.value,U=1/i.value,__xs=d-t,__ys=c-t,__xl=d+a+t*2,__yl=c+s+t*2,__bx=Math.ceil(__xl),__by=Math.ceil(__yl),__bs=n>1?n*t:0;if(e.save(),i.value===1&&e.translate(d%1?0:.5,c%1?0:.5),l>=10){let __rw=Math.min(U,1),__ld=[__rw*3,U+(__rw+U)],__dp=__ld[0]+__ld[1],__rx=__dp>0?__xs+Math.ceil((__bx-__xs)/__dp)*__dp:__bx,__ry=__dp>0?__ys+Math.ceil((__by-__ys)/__dp)*__dp:__by,__hr=!1;e.beginPath();for(let p=d;p<__xl;p+=t)__bs>0&&Math.round(p-r)%__bs===0||(__hr=!0,e.moveTo(p,__ys),e.lineTo(p,__ry));for(let p=c;p<__yl;p+=t)__bs>0&&Math.round(p-o)%__bs===0||(__hr=!0,e.moveTo(__xs,p),e.lineTo(__rx,p));__hr&&(e.lineWidth=__rw,e.setLineDash(__ld),e.strokeStyle=Ti.Regular,e.stroke())}if(__bs>0){let __hb=!1;e.beginPath();for(let p=d;p<__xl;p+=t)Math.round(p-r)%__bs===0&&(__hb=!0,e.moveTo(p,__ys),e.lineTo(p,__by));for(let p=c;p<__yl;p+=t)Math.round(p-o)%__bs===0&&(__hb=!0,e.moveTo(__xs,p),e.lineTo(__bx,p));__hb&&(e.lineWidth=Math.min(U,4),e.setLineDash([]),e.strokeStyle=Ti.Bold,e.stroke())}e.restore()}`,
    'prod-chunk:strokeGrid-batched'
  );
  appliedPatches.push('prod-chunk:strokeGrid-batched');

  return { code, appliedPatches };
}

function patchDevIndex(source) {
  let code = source;
  const appliedPatches = [];

  // Fail fast if a future @excalidraw/excalidraw patch rehashes the chunk filename so chunk patches can never be silently skipped.
  assertExactOnce(code, '"./chunk-4FTI6OG3.js"', 'dev-index:chunk-hash-pin');

  // 0. Tier 3B: synchronous VSync-aligned rAF flush (`flushSync` with re-entrancy/batch guard)
  //    + `useLayoutEffect` on StaticCanvas / InteractiveCanvas / NewElementCanvas so all 2D canvas
  //    draws complete INSIDE the rAF callback BEFORE browser VSync paint (eliminating +1 frame
  //    post-paint MessageChannel lag while remaining SSR-safe and batch-safe on pointerup.flush()).
  code = replaceExactOnce(
    code,
    `var withBatchedUpdates = (func) => (event) => {
  unstable_batchedUpdates2(func, event);
};
var withBatchedUpdatesThrottled = (func) => {
  return throttleRAF((event) => {
    unstable_batchedUpdates2(func, event);
  });
};`,
    `var __hidesignBatchDepth = 0;
var __hidesignFlushInRaf = (cb) => {
  if (__hidesignBatchDepth > 0) {
    unstable_batchedUpdates2(cb);
  } else {
    __hidesignBatchDepth += 1;
    try {
      flushSync2(cb);
    } finally {
      __hidesignBatchDepth -= 1;
    }
  }
};
var withBatchedUpdates = (func) => (event) => {
  __hidesignBatchDepth += 1;
  try {
    unstable_batchedUpdates2(func, event);
  } finally {
    __hidesignBatchDepth -= 1;
  }
};
var withBatchedUpdatesThrottled = (func) => {
  return throttleRAF((event) => {
    __hidesignFlushInRaf(() => func(event));
  });
};`,
    'dev-index:flushSync-raf-batched'
  );
  code = replaceExactOnce(
    code,
    `var StaticCanvas = (props) => {
  const wrapperRef = useRef37(null);
  const isComponentMounted = useRef37(false);
  useEffect42(() => {`,
    `var StaticCanvas = (props) => {
  const wrapperRef = useRef37(null);
  const isComponentMounted = useRef37(false);
  (typeof window !== "undefined" ? useLayoutEffect : useEffect42)(() => {`,
    'dev-index:staticCanvas-layoutEffect'
  );
  code = replaceExactOnce(
    code,
    `var NewElementCanvas = (props) => {
  const canvasRef = useRef39(null);
  useEffect44(() => {`,
    `var NewElementCanvas = (props) => {
  const canvasRef = useRef39(null);
  (typeof window !== "undefined" ? useLayoutEffect : useEffect44)(() => {`,
    'dev-index:newElementCanvas-layoutEffect'
  );
  appliedPatches.push('dev-index:sync-vsync-pipeline');

  // 1. _renderNewElementScene: freedraw direct-draw via NewElementCanvas-bound rough.canvas(canvas) + context.restore()
  code = replaceExactOnce(
    code,
    `var _renderNewElementScene = ({
  canvas,
  rc,
  newElement: newElement2,
  elementsMap,
  allElementsMap,
  scale,
  appState,
  renderConfig
}) => {
  if (canvas) {
    const [normalizedWidth, normalizedHeight] = getNormalizedCanvasDimensions(
      canvas,
      scale
    );
    const context = bootstrapCanvas({
      canvas,
      scale,
      normalizedWidth,
      normalizedHeight
    });
    context.save();
    context.scale(appState.zoom.value, appState.zoom.value);
    if (newElement2 && newElement2.type !== "selection") {
      renderElement(
        newElement2,
        elementsMap,
        allElementsMap,
        rc,
        context,
        renderConfig,
        appState
      );
    } else {
      context.clearRect(0, 0, normalizedWidth, normalizedHeight);
    }
  }
};`,
    `var __hidesignNewElementRoughCache = /* @__PURE__ */ new WeakMap();
var _renderNewElementScene = ({
  canvas,
  rc,
  newElement: newElement2,
  elementsMap,
  allElementsMap,
  scale,
  appState,
  renderConfig
}) => {
  if (canvas) {
    const [normalizedWidth, normalizedHeight] = getNormalizedCanvasDimensions(
      canvas,
      scale
    );
    const context = bootstrapCanvas({
      canvas,
      scale,
      normalizedWidth,
      normalizedHeight
    });
    context.save();
    try {
      context.scale(appState.zoom.value, appState.zoom.value);
      if (newElement2 && newElement2.type !== "selection") {
        let targetRc = rc;
        let targetRenderConfig = renderConfig;
        if (newElement2.type === "freedraw") {
          targetRc = __hidesignNewElementRoughCache.get(canvas);
          if (!targetRc) {
            targetRc = rough.canvas(canvas);
            __hidesignNewElementRoughCache.set(canvas, targetRc);
          }
          targetRenderConfig = { ...renderConfig, directDrawFreedraw: true };
        }
        renderElement(
          newElement2,
          elementsMap,
          allElementsMap,
          targetRc,
          context,
          targetRenderConfig,
          appState
        );
      } else {
        context.clearRect(0, 0, normalizedWidth, normalizedHeight);
      }
    } finally {
      context.restore();
    }
  }
};`,
    'dev-index:newElement-freedraw-and-restore'
  );
  appliedPatches.push('dev-index:newElement-freedraw-and-restore');

  // 2. handleWheel: rAF-coalesced pan & pinch-zoom with synchronous preventDefault + sequential zoom folding
  code = replaceExactOnce(
    code,
    `    __publicField(this, "handleWheel", withBatchedUpdates(
      (event) => {
        if (!(event.target instanceof HTMLCanvasElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLIFrameElement)) {
          if (event[KEYS.CTRL_OR_CMD]) {
            event.preventDefault();
          }
          return;
        }
        event.preventDefault();
        if (isPanning) {
          return;
        }
        const { deltaX, deltaY } = event;
        if (event.metaKey || event.ctrlKey) {
          const sign = Math.sign(deltaY);
          const MAX_STEP = ZOOM_STEP * 100;
          const absDelta = Math.abs(deltaY);
          let delta = deltaY;
          if (absDelta > MAX_STEP) {
            delta = MAX_STEP * sign;
          }
          let newZoom = this.state.zoom.value - delta / 100;
          newZoom += Math.log10(Math.max(1, this.state.zoom.value)) * -sign * // reduced amplification for small deltas (small movements on a trackpad)
          Math.min(1, absDelta / 20);
          this.translateCanvas((state) => ({
            ...getStateForZoom(
              {
                viewportX: this.lastViewportPosition.x,
                viewportY: this.lastViewportPosition.y,
                nextZoom: getNormalizedZoom(newZoom)
              },
              state
            ),
            shouldCacheIgnoreZoom: true
          }));
          this.resetShouldCacheIgnoreZoomDebounced();
          return;
        }
        if (event.shiftKey) {
          this.translateCanvas(({ zoom, scrollX }) => ({
            // on Mac, shift+wheel tends to result in deltaX
            scrollX: scrollX - (deltaY || deltaX) / zoom.value
          }));
          return;
        }
        this.translateCanvas(({ zoom, scrollX, scrollY }) => ({
          scrollX: scrollX - deltaX / zoom.value,
          scrollY: scrollY - deltaY / zoom.value
        }));
      }
    ));`,
    `    __publicField(this, "_wheelRafId", null);
    __publicField(this, "_safariWheelTimerId", null);
    __publicField(this, "_isSafariWebKit", null);
    __publicField(this, "_lastSafariWheelPanAt", -100);
    __publicField(this, "_lastSafariWheelEndAt", -100);
    __publicField(this, "_wheelPanX", 0);
    __publicField(this, "_wheelPanY", 0);
    __publicField(this, "_wheelZoomDeltas", []);
    __publicField(this, "_safariGestureInitialScale", null);
    __publicField(this, "_gesturePendingScale", null);
    __publicField(this, "_pendingZoomValue", null);
    __publicField(this, "_pendingZoomToken", 0);
    __publicField(this, "_skipLayerUiZoom", true);
    __publicField(this, "_flushPendingWheel", () => {
      this._wheelRafId = null;
      if (this.unmounted || isPanning) {
        this._wheelPanX = 0;
        this._wheelPanY = 0;
        this._wheelZoomDeltas.length = 0;
        this._gesturePendingScale = null;
        return;
      }
      const panX = this._wheelPanX;
      const panY = this._wheelPanY;
      const zoomDeltas = this._wheelZoomDeltas.length ? this._wheelZoomDeltas.splice(0) : null;
      const gestureScale = this._gesturePendingScale;
      const gestureInitialScale = this._safariGestureInitialScale;
      this._wheelPanX = 0;
      this._wheelPanY = 0;
      this._gesturePendingScale = null;
      const hasGestureZoom = gestureScale !== null && Boolean(gestureInitialScale) && !this.isTouchScreenMultiTouchGesture?.();
      if (!zoomDeltas && !hasGestureZoom && !panX && !panY) {
        return;
      }
      __hidesignFlushInRaf(() => {
        if (zoomDeltas || hasGestureZoom) {
          const MAX_STEP = ZOOM_STEP * 100;
          this._skipLayerUiZoom = true;
          let predictedZoom = this._pendingZoomValue ?? this.state.zoom.value;
          if (zoomDeltas) {
            for (let i = 0; i < zoomDeltas.length; i++) {
              const dY = zoomDeltas[i];
              const sign = Math.sign(dY);
              const absDelta = Math.abs(dY);
              const delta = absDelta > MAX_STEP ? MAX_STEP * sign : dY;
              let newZoom = predictedZoom - delta / 100;
              newZoom += Math.log10(Math.max(1, predictedZoom)) * -sign * Math.min(1, absDelta / 20);
              predictedZoom = getNormalizedZoom(newZoom);
            }
          }
          if (hasGestureZoom) {
            predictedZoom = getNormalizedZoom(gestureInitialScale * gestureScale);
          }
          const __zoomToken = ++this._pendingZoomToken;
          this._pendingZoomValue = predictedZoom;
          this.translateCanvas((state) => {
            if (this._pendingZoomToken === __zoomToken) {
              this._pendingZoomValue = null;
            }
            let cur = state;
            if (panX || panY) {
              cur = {
                ...cur,
                scrollX: cur.scrollX - panX / cur.zoom.value,
                scrollY: cur.scrollY - panY / cur.zoom.value
              };
            }
            if (zoomDeltas) {
              for (let i = 0; i < zoomDeltas.length; i++) {
                const dY = zoomDeltas[i];
                const sign = Math.sign(dY);
                const absDelta = Math.abs(dY);
                let delta = dY;
                if (absDelta > MAX_STEP) {
                  delta = MAX_STEP * sign;
                }
                let newZoom = cur.zoom.value - delta / 100;
                newZoom += Math.log10(Math.max(1, cur.zoom.value)) * -sign * Math.min(1, absDelta / 20);
                cur = {
                  ...cur,
                  ...getStateForZoom(
                    {
                      viewportX: this.lastViewportPosition.x,
                      viewportY: this.lastViewportPosition.y,
                      nextZoom: getNormalizedZoom(newZoom)
                    },
                    cur
                  ),
                  shouldCacheIgnoreZoom: true
                };
              }
            }
            if (hasGestureZoom) {
              cur = {
                ...cur,
                ...getStateForZoom(
                  {
                    viewportX: this.lastViewportPosition.x,
                    viewportY: this.lastViewportPosition.y,
                    nextZoom: getNormalizedZoom(gestureInitialScale * gestureScale)
                  },
                  cur
                ),
                shouldCacheIgnoreZoom: true
              };
            }
            return {
              zoom: cur.zoom,
              scrollX: cur.scrollX,
              scrollY: cur.scrollY,
              shouldCacheIgnoreZoom: true
            };
          });
          this.resetShouldCacheIgnoreZoomDebounced();
        } else if (panX || panY) {
          this.translateCanvas(({ zoom, scrollX, scrollY }) => ({
            scrollX: scrollX - panX / zoom.value,
            scrollY: scrollY - panY / zoom.value
          }));
        }
      });
    });
    __publicField(this, "handleWheel", (event) => {
      if (!(event.target instanceof HTMLCanvasElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLIFrameElement)) {
        if (event[KEYS.CTRL_OR_CMD]) {
          event.preventDefault();
        }
        return;
      }
      event.preventDefault();
      if (isPanning) {
        return;
      }
      const { deltaX, deltaY } = event;
      const isZoomWheel = Boolean(event.metaKey || event.ctrlKey);
      if (isZoomWheel) {
        if (this._safariWheelTimerId !== null) {
          (typeof clearTimeout === "function" ? clearTimeout : window?.clearTimeout)?.(this._safariWheelTimerId);
          this._safariWheelTimerId = null;
        }
        this._wheelZoomDeltas.push(deltaY);
      } else if (event.shiftKey) {
        // on Mac, shift+wheel tends to result in deltaX
        this._wheelPanX += deltaY || deltaX;
      } else {
        this._wheelPanX += deltaX;
        this._wheelPanY += deltaY;
      }
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        this._flushPendingWheel();
        return;
      }
      if (this._isSafariWebKit === null) {
        const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
        const mtp = typeof navigator !== "undefined" ? navigator.maxTouchPoints || 0 : 0;
        this._isSafariWebKit = Boolean(
          ua && mtp === 0 && /AppleWebKit/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|FxiOS|Firefox|iPad|iPhone|iPod|Mobile/i.test(ua) && typeof performance !== "undefined" && typeof performance.now === "function" && typeof window.setTimeout === "function"
        );
      }
      if (!isZoomWheel && this._isSafariWebKit && this._safariGestureInitialScale === null && this._wheelZoomDeltas.length === 0 && this._wheelRafId === null) {
        const now = performance.now();
        if (now - this._lastSafariWheelPanAt >= 6.5 && now - this._lastSafariWheelEndAt >= 2) {
          if (this._safariWheelTimerId !== null) {
            (typeof clearTimeout === "function" ? clearTimeout : window?.clearTimeout)?.(this._safariWheelTimerId);
            this._safariWheelTimerId = null;
          }
          this._lastSafariWheelPanAt = now;
          try {
            this._flushPendingWheel();
          } finally {
            this._lastSafariWheelEndAt = performance.now();
          }
          return;
        }
        if (this._safariWheelTimerId === null && typeof window.setTimeout === "function") {
          const waitMs = Math.max(1, Math.ceil(Math.max(7.5 - (now - this._lastSafariWheelPanAt), 2 - (now - this._lastSafariWheelEndAt))));
          this._safariWheelTimerId = window.setTimeout(() => {
            this._safariWheelTimerId = null;
            this._lastSafariWheelPanAt = performance.now();
            try {
              this._flushPendingWheel();
            } finally {
              this._lastSafariWheelEndAt = performance.now();
            }
          }, waitMs);
        }
        return;
      }
      if (this._wheelRafId === null) {
        this._wheelRafId = window.requestAnimationFrame(this._flushPendingWheel);
      }
    });`,
    'dev-index:handleWheel-raf'
  );
  code = replaceExactOnce(
    code,
    `    __publicField(this, "resetShouldCacheIgnoreZoomDebounced", debounce(() => {
      if (!this.unmounted) {
        this.setState({ shouldCacheIgnoreZoom: false });
      }
    }, 300));`,
    `    __publicField(this, "resetShouldCacheIgnoreZoomDebounced", debounce(() => {
      if (!this.unmounted) {
        this._skipLayerUiZoom = true;
        this.setState({ shouldCacheIgnoreZoom: false });
      }
    }, 300));`,
    'dev-index:resetShouldCacheIgnoreZoom-layerUi'
  );
  appliedPatches.push('dev-index:handleWheel-raf');

  // 2b. componentWillUnmount: cancel pending wheel/gesture rAF & reset gesture fields
  code = replaceExactOnce(
    code,
    `    this.unmounted = true;
    this.removeEventListeners();`,
    `    this.unmounted = true;
    if (this._wheelRafId !== null) {
      cancelAnimationFrame(this._wheelRafId);
      this._wheelRafId = null;
    }
    this._wheelPanX = 0;
    this._wheelPanY = 0;
    this._wheelZoomDeltas.length = 0;
    if (this._touchPinchRafId != null) {
      cancelAnimationFrame(this._touchPinchRafId);
      this._touchPinchRafId = null;
    }
    this._multiTouchGestureActive = false;
    this._multiTouchSavedSelection = null;
    this._preMultiTouchSelectedIds = void 0;
    gesture.pointers?.clear?.();
    gesture.lastCenter = gesture.initialDistance = null;
    if (this._safariWheelTimerId !== null) {
      (typeof clearTimeout === "function" ? clearTimeout : window?.clearTimeout)?.(this._safariWheelTimerId);
      this._safariWheelTimerId = null;
    }
    this._lastSafariWheelPanAt = -100;
    this._lastSafariWheelEndAt = -100;
    if (this._safariGestureInitialScale !== null) {
      gesture.initialScale = null;
    }
    this._safariGestureInitialScale = null;
    this._gesturePendingScale = null;
    this._pendingZoomToken += 1;
    this._pendingZoomValue = null;
    this._skipLayerUiZoom = true;
    this.resetShouldCacheIgnoreZoomDebounced?.cancel?.();
    this.removeEventListeners();`,
    'dev-index:unmount-cancel-wheel-raf'
  );
  appliedPatches.push('dev-index:unmount-cancel-wheel-raf');

  // 2c. Safari trackpad pinch-zoom (onGestureStart / onGestureChange / onGestureEnd + onBlur):
  //     share the unified viewport rAF scheduler with handleWheel, isolate desktop pinch baseline
  //     on `_safariGestureInitialScale` (immune to stray pointermove clearing `gesture.initialScale`),
  //     preserve exact baseline across React 18 deferred batched commits via `_pendingZoomValue`,
  //     route through `translateCanvas` with `shouldCacheIgnoreZoom: true` + `resetShouldCacheIgnoreZoomDebounced()`,
  //     flush any final pending gesture scale inside `onGestureEnd`'s `withBatchedUpdates`,
  //     and clear in-flight Safari gesture state on `onBlur` if Safari drops `gestureend`.
  code = replaceExactOnce(
    code,
    `    // fires only on Safari
    __publicField(this, "onGestureStart", withBatchedUpdates((event) => {
      event.preventDefault();
      if (this.isTouchScreenMultiTouchGesture()) {
        this.setState({
          selectedElementIds: makeNextSelectedElementIds({}, this.state),
          activeEmbeddable: null
        });
      }
      gesture.initialScale = this.state.zoom.value;
    }));
    // fires only on Safari
    __publicField(this, "onGestureChange", withBatchedUpdates((event) => {
      event.preventDefault();
      if (this.isTouchScreenMultiTouchGesture()) {
        return;
      }
      const initialScale = gesture.initialScale;
      if (initialScale) {
        this.setState((state) => ({
          ...getStateForZoom(
            {
              viewportX: this.lastViewportPosition.x,
              viewportY: this.lastViewportPosition.y,
              nextZoom: getNormalizedZoom(initialScale * event.scale)
            },
            state
          )
        }));
      }
    }));
    // fires only on Safari
    __publicField(this, "onGestureEnd", withBatchedUpdates((event) => {
      event.preventDefault();
      if (this.isTouchScreenMultiTouchGesture()) {
        this.setState({
          previousSelectedElementIds: {},
          selectedElementIds: makeNextSelectedElementIds(
            this.state.previousSelectedElementIds,
            this.state
          )
        });
      }
      gesture.initialScale = null;
    }));`,
    `    // fires only on Safari
    __publicField(this, "onGestureStart", withBatchedUpdates((event) => {
      event.preventDefault();
      if (this._safariWheelTimerId !== null) {
        (typeof clearTimeout === "function" ? clearTimeout : window?.clearTimeout)?.(this._safariWheelTimerId);
        this._safariWheelTimerId = null;
      }
      if (this.isTouchScreenMultiTouchGesture()) {
        this._stashMultiTouchSelection();
        this._safariGestureInitialScale = null;
        this._gesturePendingScale = null;
        if (!gesture.initialScale) {
          gesture.initialScale = this.state.zoom.value;
        }
        return;
      }
      if (isPanning) {
        this._wheelPanX = 0;
        this._wheelPanY = 0;
        this._safariGestureInitialScale = null;
        this._gesturePendingScale = null;
        gesture.initialScale = null;
        return;
      }
      if (this._wheelPanX !== 0 || this._wheelPanY !== 0 || this._wheelZoomDeltas.length > 0 || this._gesturePendingScale !== null && this._safariGestureInitialScale) {
        if (this._wheelRafId !== null) {
          cancelAnimationFrame(this._wheelRafId);
          this._wheelRafId = null;
        }
        this._flushPendingWheel();
      }
      const baseZoom = this._pendingZoomValue ?? this.state.zoom.value;
      this._safariGestureInitialScale = baseZoom;
      this._gesturePendingScale = null;
      gesture.initialScale = baseZoom;
    }));
    __publicField(this, "_multiTouchGestureActive", false);
    __publicField(this, "_multiTouchSavedSelection", null);
    __publicField(this, "_preMultiTouchSelectedIds", void 0);
    __publicField(this, "_stashMultiTouchSelection", () => {
      const curSel = this.state.selectedElementIds;
      let hasCur = false;
      if (curSel) {
        for (const _k in curSel) {
          if (Object.prototype.hasOwnProperty.call(curSel, _k)) {
            hasCur = true;
            break;
          }
        }
      }
      if (!this._multiTouchGestureActive) {
        this._multiTouchGestureActive = true;
        let candidate = curSel;
        let hasCandidate = hasCur;
        if (this._preMultiTouchSelectedIds !== void 0) {
          candidate = this._preMultiTouchSelectedIds;
          this._preMultiTouchSelectedIds = void 0;
          hasCandidate = false;
          if (candidate) {
            for (const _k in candidate) {
              if (Object.prototype.hasOwnProperty.call(candidate, _k)) {
                hasCandidate = true;
                break;
              }
            }
          }
        } else if (this.state.activeTool?.type === "selection" && gesture.pointers.size >= 2) {
          candidate = this.state.previousSelectedElementIds;
          hasCandidate = false;
          if (candidate) {
            for (const _k in candidate) {
              if (Object.prototype.hasOwnProperty.call(candidate, _k)) {
                hasCandidate = true;
                break;
              }
            }
          }
        }
        this._multiTouchSavedSelection = hasCandidate ? candidate : null;
      }
      if (hasCur || this.state.activeEmbeddable != null) {
        this.setState({
          selectedElementIds: makeNextSelectedElementIds({}, this.state),
          activeEmbeddable: null
        });
      }
    });
    __publicField(this, "_restoreMultiTouchSelection", () => {
      if (!this._multiTouchGestureActive) {
        return;
      }
      this._multiTouchGestureActive = false;
      const saved = this._multiTouchSavedSelection;
      this._multiTouchSavedSelection = null;
      if (saved) {
        this.setState({
          previousSelectedElementIds: {},
          selectedElementIds: makeNextSelectedElementIds(saved, this.state)
        });
        return;
      }
      const prevSel = this.state.previousSelectedElementIds;
      if (prevSel) {
        for (const _k in prevSel) {
          if (Object.prototype.hasOwnProperty.call(prevSel, _k)) {
            this.setState({ previousSelectedElementIds: {} });
            return;
          }
        }
      }
    });
    // fires only on Safari
    __publicField(this, "onGestureChange", (event) => {
      event.preventDefault();
      if (isPanning || this.isTouchScreenMultiTouchGesture()) {
        return;
      }
      if (!this._safariGestureInitialScale || typeof event.scale !== "number" || !Number.isFinite(event.scale) || event.scale <= 0) {
        return;
      }
      this._gesturePendingScale = event.scale;
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        this._flushPendingWheel();
        return;
      }
      if (this._wheelRafId === null) {
        this._wheelRafId = window.requestAnimationFrame(this._flushPendingWheel);
      }
    });
    // fires only on Safari
    __publicField(this, "onGestureEnd", withBatchedUpdates((event) => {
      event.preventDefault();
      if (this._multiTouchGestureActive || this.isTouchScreenMultiTouchGesture()) {
        this._restoreMultiTouchSelection();
        this._safariGestureInitialScale = null;
        this._gesturePendingScale = null;
        gesture.initialScale = null;
        return;
      }
      const hadGesture = this._safariGestureInitialScale !== null;
      if (this._gesturePendingScale !== null && this._safariGestureInitialScale) {
        if (this._wheelRafId !== null) {
          cancelAnimationFrame(this._wheelRafId);
          this._wheelRafId = null;
        }
        this._flushPendingWheel();
      } else if (hadGesture && !isPanning) {
        this.resetShouldCacheIgnoreZoomDebounced();
      }
      this._safariGestureInitialScale = null;
      this._gesturePendingScale = null;
      gesture.initialScale = null;
    }));`,
    'dev-index:safari-gesture-raf'
  );
  code = replaceExactOnce(
    code,
    `    __publicField(this, "onBlur", withBatchedUpdates(() => {
      isHoldingSpace = false;
      this.setState({ isBindingEnabled: true });
    }));`,
    `    __publicField(this, "onBlur", withBatchedUpdates(() => {
      isHoldingSpace = false;
      if (this._safariWheelTimerId !== null) {
        (typeof clearTimeout === "function" ? clearTimeout : window?.clearTimeout)?.(this._safariWheelTimerId);
        this._safariWheelTimerId = null;
      }
      if (this._wheelRafId !== null) {
        cancelAnimationFrame(this._wheelRafId);
        this._wheelRafId = null;
      }
      if (this._touchPinchRafId != null) {
        cancelAnimationFrame(this._touchPinchRafId);
        this._touchPinchRafId = null;
      }
      this.maybeCleanupAfterMissingPointerUp?.(null);
      if (this._multiTouchGestureActive) {
        this._restoreMultiTouchSelection();
      }
      this._multiTouchGestureActive = false;
      this._multiTouchSavedSelection = null;
      this._preMultiTouchSelectedIds = void 0;
      gesture.pointers?.clear?.();
      gesture.lastCenter = gesture.initialDistance = gesture.initialScale = null;
      this._wheelPanX = 0;
      this._wheelPanY = 0;
      this._wheelZoomDeltas.length = 0;
      if (this._safariGestureInitialScale !== null) {
        gesture.initialScale = null;
      }
      this._safariGestureInitialScale = null;
      this._gesturePendingScale = null;
      this._pendingZoomToken += 1;
      this._pendingZoomValue = null;
      this.setState((prevState) => prevState.cursorButton === "down" ? { isBindingEnabled: true, cursorButton: "up" } : { isBindingEnabled: true });
    }));`,
    'dev-index:blur-reset-safari-gesture'
  );
  appliedPatches.push('dev-index:safari-gesture-raf');

  // 3. App.render: include "theme--dark" in clsx55 so DOM class updates before child effects
  code = replaceExactOnce(
    code,
    `className: clsx55("excalidraw excalidraw-container", {
          "excalidraw--view-mode": this.state.viewModeEnabled || this.state.openDialog?.name === "elementLinkSelector",
          "excalidraw--mobile": this.device.editor.isMobile
        }),`,
    `className: clsx55("excalidraw excalidraw-container", {
          "excalidraw--view-mode": this.state.viewModeEnabled || this.state.openDialog?.name === "elementLinkSelector",
          "excalidraw--mobile": this.device.editor.isMobile,
          "theme--dark": this.state.theme === THEME.DARK
        }),`,
    'dev-index:app-render-theme-dark'
  );
  appliedPatches.push('dev-index:app-render-theme-dark');

  // 4. InteractiveCanvas: cache --color-selection keyed on [props.appState.theme, props.containerRef?.current]
  code = replaceExactOnce(
    code,
    `var InteractiveCanvas = (props) => {
  const isComponentMounted = useRef36(false);
  useEffect41(() => {`,
    `var InteractiveCanvas = (props) => {
  const isComponentMounted = useRef36(false);
  const selectionColorCacheRef = useRef36({ container: null, theme: null, color: "#6965db" });
  (typeof window !== "undefined" ? useLayoutEffect : useEffect41)(() => {`,
    'dev-index:interactive-selection-color-ref'
  );
  code = replaceExactOnce(
    code,
    `    const selectionColor = props.containerRef?.current && getComputedStyle(props.containerRef.current).getPropertyValue(
      "--color-selection"
    ) || "#6965db";`,
    `    const __selContainer = props.containerRef?.current || null;
    let selectionColor = selectionColorCacheRef.current.color;
    if (selectionColorCacheRef.current.container !== __selContainer || selectionColorCacheRef.current.theme !== props.appState.theme) {
      selectionColor = __selContainer && getComputedStyle(__selContainer).getPropertyValue("--color-selection") || "#6965db";
      selectionColorCacheRef.current = { container: __selContainer, theme: props.appState.theme, color: selectionColor };
    }`,
    'dev-index:interactive-selection-color-cache'
  );
  appliedPatches.push('dev-index:interactive-selection-color-cache');

  // 5. LaserTrails: event-driven collab trails + lazy trail creation + endPath on laser exit + stop cleanup + last-collaborator guard
  code = replaceExactOnce(
    code,
    `  start(container) {
    this.container = container;
    this.animationFrameHandler.start(this);
    this.localTrail.start(container);
  }
  stop() {
    this.animationFrameHandler.stop(this);
    this.localTrail.stop();
  }
  onFrame() {
    this.updateCollabTrails();
  }
  updateCollabTrails() {
    if (!this.container || this.app.state.collaborators.size === 0) {
      return;
    }
    for (const [key, collaborator] of this.app.state.collaborators.entries()) {
      let trail;
      if (!this.collabTrails.has(key)) {
        trail = new AnimatedTrail(this.animationFrameHandler, this.app, {
          ...this.getTrailOptions(),
          fill: () => collaborator.pointer?.laserColor || getClientColor(key, collaborator)
        });
        trail.start(this.container);
        this.collabTrails.set(key, trail);
      } else {
        trail = this.collabTrails.get(key);
      }
      if (collaborator.pointer && collaborator.pointer.tool === "laser") {
        if (collaborator.button === "down" && !trail.hasCurrentTrail) {
          trail.startPath(collaborator.pointer.x, collaborator.pointer.y);
        }
        if (collaborator.button === "down" && trail.hasCurrentTrail && !trail.hasLastPoint(collaborator.pointer.x, collaborator.pointer.y)) {
          trail.addPointToPath(collaborator.pointer.x, collaborator.pointer.y);
        }
        if (collaborator.button === "up" && trail.hasCurrentTrail) {
          trail.addPointToPath(collaborator.pointer.x, collaborator.pointer.y);
          trail.endPath();
        }
      }
    }`,
    `  start(container) {
    this.container = container;
    this.localTrail.start(container);
    if (this.app.state.collaborators.size > 0 || this.collabTrails.size > 0) {
      this.updateCollabTrails();
    }
  }
  stop() {
    this.animationFrameHandler.stop(this);
    this.localTrail.stop();
    for (const trail of this.collabTrails.values()) {
      trail.stop();
    }
    this.collabTrails.clear();
  }
  onFrame() {
    this.updateCollabTrails();
  }
  updateCollabTrails() {
    if (!this.container || this.app.state.collaborators.size === 0 && this.collabTrails.size === 0) {
      return;
    }
    for (const [key, collaborator] of this.app.state.collaborators.entries()) {
      const isLaser = Boolean(collaborator.pointer && collaborator.pointer.tool === "laser");
      let trail = this.collabTrails.get(key);
      if (!isLaser) {
        if (trail && trail.hasCurrentTrail) {
          trail.endPath();
        }
        continue;
      }
      if (!trail) {
        trail = new AnimatedTrail(this.animationFrameHandler, this.app, {
          ...this.getTrailOptions(),
          fill: () => collaborator.pointer?.laserColor || getClientColor(key, collaborator)
        });
        trail.start(this.container);
        this.collabTrails.set(key, trail);
      }
      if (collaborator.button === "down" && !trail.hasCurrentTrail) {
        trail.startPath(collaborator.pointer.x, collaborator.pointer.y);
      }
      if (collaborator.button === "down" && trail.hasCurrentTrail && !trail.hasLastPoint(collaborator.pointer.x, collaborator.pointer.y)) {
        trail.addPointToPath(collaborator.pointer.x, collaborator.pointer.y);
      }
      if (collaborator.button === "up" && trail.hasCurrentTrail) {
        trail.addPointToPath(collaborator.pointer.x, collaborator.pointer.y);
        trail.endPath();
      }
    }`,
    'dev-index:laser-trails-event-driven'
  );
  code = replaceExactOnce(
    code,
    `    const hasFollowedPersonLeft = prevState.userToFollow && !this.state.collaborators.has(prevState.userToFollow.socketId);
    if (hasFollowedPersonLeft) {
      this.maybeUnfollowRemoteUser();
    }`,
    `    if (prevState.collaborators !== this.state.collaborators) {
      this.laserTrails.updateCollabTrails();
    }
    const hasFollowedPersonLeft = prevState.userToFollow && !this.state.collaborators.has(prevState.userToFollow.socketId);
    if (hasFollowedPersonLeft) {
      this.maybeUnfollowRemoteUser();
    }`,
    'dev-index:componentDidUpdate-laser-trails'
  );
  appliedPatches.push('dev-index:laser-trails-event-driven');

  // 6. Stabilize all 3 setState({ snapLines }) sites via updateStable (create, resize, drag)
  code = replaceExactOnce(
    code,
    `      gridX += snapOffset.x;
      gridY += snapOffset.y;
      this.setState({
        snapLines
      });`,
    `      gridX += snapOffset.x;
      gridY += snapOffset.y;
      this.setState((prevState) => {
        const nextSnapLines = updateStable(prevState.snapLines, snapLines);
        return prevState.snapLines === nextSnapLines ? null : { snapLines: nextSnapLines };
      });`,
    'dev-index:snapLines-create'
  );
  code = replaceExactOnce(
    code,
    `        resizeX += snapOffset.x;
        resizeY += snapOffset.y;
        this.setState({
          snapLines
        });`,
    `        resizeX += snapOffset.x;
        resizeY += snapOffset.y;
        this.setState((prevState) => {
          const nextSnapLines = updateStable(prevState.snapLines, snapLines);
          return prevState.snapLines === nextSnapLines ? null : { snapLines: nextSnapLines };
        });`,
    'dev-index:snapLines-resize'
  );
  code = replaceExactOnce(
    code,
    `          this.setState({ snapLines });
          if (!this.state.editingFrame) {`,
    `          this.setState((prevState) => {
            const nextSnapLines = updateStable(prevState.snapLines, snapLines);
            return prevState.snapLines === nextSnapLines ? null : { snapLines: nextSnapLines };
          });
          if (!this.state.editingFrame) {`,
    'dev-index:snapLines-drag'
  );
  appliedPatches.push('dev-index:snapLines-stable');

  // 7. LayerUI + MobileMenu:
  //    - sync _hidesignShapeActionsDeferred = false & _hidesignShapeActionsMounted in MobileMenu (<730px)
  //    - strip all transient drag/zoom/touch props in stripIrrelevantAppStateProps
  //    - defer cold SelectedShapeActions (242 DOM nodes) mount on pointerdown while pointer is held down, revealing cleanly on pointerup
  //    - freeze areEqual2 across all 6+ active gesture modes (including newElement, isCropping, selectedLinearElement/editingLinearElement isDragging)
  //      AND skip zoom comparison across every continuous pinch frame (including Frame 1) with single settle reconciliation
  code = replaceExactOnce(
    code,
    `  return /* @__PURE__ */ jsxs49(Fragment12, { children: [
    renderSidebars(),
    !appState.viewModeEnabled && appState.openDialog?.name !== "elementLinkSelector" && renderToolbar(),
    /* @__PURE__ */ jsx90(
      "div",
      {
        className: "App-bottom-bar",
        style: {
          marginBottom: SCROLLBAR_WIDTH + SCROLLBAR_MARGIN * 2,
          marginLeft: SCROLLBAR_WIDTH + SCROLLBAR_MARGIN * 2,
          marginRight: SCROLLBAR_WIDTH + SCROLLBAR_MARGIN * 2
        },
        children: /* @__PURE__ */ jsxs49(Island, { padding: 0, children: [
          appState.openMenu === "shape" && !appState.viewModeEnabled && appState.openDialog?.name !== "elementLinkSelector" && showSelectedShapeActions(appState, elements) ? /* @__PURE__ */ jsx90(Section, { className: "App-mobile-menu", heading: "selectedShapeActions",`,
    `  const __mobileShapeActionsMounted = Boolean(
    appState.openMenu === "shape" && !appState.viewModeEnabled && appState.openDialog?.name !== "elementLinkSelector" && showSelectedShapeActions(appState, elements)
  );
  if (app) {
    app._hidesignShapeActionsDeferred = false;
    app._hidesignShapeActionsMounted = __mobileShapeActionsMounted;
  }
  return /* @__PURE__ */ jsxs49(Fragment12, { children: [
    renderSidebars(),
    !appState.viewModeEnabled && appState.openDialog?.name !== "elementLinkSelector" && renderToolbar(),
    /* @__PURE__ */ jsx90(
      "div",
      {
        className: "App-bottom-bar",
        style: {
          marginBottom: SCROLLBAR_WIDTH + SCROLLBAR_MARGIN * 2,
          marginLeft: SCROLLBAR_WIDTH + SCROLLBAR_MARGIN * 2,
          marginRight: SCROLLBAR_WIDTH + SCROLLBAR_MARGIN * 2
        },
        children: /* @__PURE__ */ jsxs49(Island, { padding: 0, children: [
          __mobileShapeActionsMounted ? /* @__PURE__ */ jsx90(Section, { className: "App-mobile-menu", heading: "selectedShapeActions",`,
    'dev-index:mobileMenu-sync-shapeActions-flags'
  );
  code = replaceExactOnce(
    code,
    `  const renderFixedSideContainer = () => {
    const shouldRenderSelectedShapeActions = showSelectedShapeActions(
      appState,
      elements
    );`,
    `  const renderFixedSideContainer = () => {
    const __rawShowShapeActions = Boolean(showSelectedShapeActions(
      appState,
      elements
    ));
    const __deferShapeActions = Boolean(
      __rawShowShapeActions && !app?._hidesignShapeActionsMounted && (appState.cursorButton === "down" || appState.draggingElement || appState.newElement && !appState.multiElement || appState.resizingElement || appState.selectionElement || appState.selectedElementsAreBeingDragged || appState.isResizing || appState.isRotating || appState.isCropping || appState.selectedLinearElement?.isDragging || appState.cursorButton === "down" && appState.selectedLinearElement?.elbowed && appState.selectedLinearElement?.pointerDownState?.segmentMidpoint?.index != null || appState.editingLinearElement?.isDragging)
    );
    const shouldRenderSelectedShapeActions = __rawShowShapeActions && !__deferShapeActions;
    if (app) {
      app._hidesignShapeActionsDeferred = __deferShapeActions;
      app._hidesignShapeActionsMounted = shouldRenderSelectedShapeActions;
    }`,
    'dev-index:layerUI-defer-shapeActions'
  );
  code = replaceExactOnce(
    code,
    `var stripIrrelevantAppStateProps = (appState) => {
  const {
    suggestedBindings,
    startBoundElement,
    cursorButton,
    scrollX,
    scrollY,
    ...ret
  } = appState;
  return ret;
};
var areEqual2 = (prevProps, nextProps) => {
  if (prevProps.children !== nextProps.children) {
    return false;
  }
  const { canvas: _pC, appState: prevAppState, ...prev } = prevProps;
  const { canvas: _nC, appState: nextAppState, ...next } = nextProps;
  return isShallowEqual(
    // asserting AppState because we're being passed the whole AppState
    // but resolve to only the UI-relevant props
    stripIrrelevantAppStateProps(prevAppState),
    stripIrrelevantAppStateProps(nextAppState),
    {
      selectedElementIds: isShallowEqual,
      selectedGroupIds: isShallowEqual
    }
  ) && isShallowEqual(prev, next);
};`,
    `var stripIrrelevantAppStateProps = (appState) => {
  const {
    suggestedBindings,
    startBoundElement,
    cursorButton,
    scrollX,
    scrollY,
    snapLines,
    originSnapOffset,
    frameToHighlight,
    elementsToHighlight,
    selectedElementsAreBeingDragged,
    selectionElement,
    previousSelectedElementIds,
    shouldCacheIgnoreZoom,
    lastPointerDownWith,
    newElement,
    isCropping,
    ...ret
  } = appState;
  return ret;
};
var areEqual2 = (prevProps, nextProps) => {
  if (prevProps.children !== nextProps.children) {
    return false;
  }
  const { canvas: _pC, appState: prevAppState, ...prev } = prevProps;
  const { canvas: _nC, appState: nextAppState, ...next } = nextProps;
  const __nextGesturing = Boolean(
    nextAppState.draggingElement ||
    nextAppState.newElement && !nextAppState.multiElement ||
    nextAppState.resizingElement ||
    nextAppState.selectionElement ||
    nextAppState.selectedElementsAreBeingDragged ||
    nextAppState.isResizing ||
    nextAppState.isRotating ||
    nextAppState.isCropping ||
    nextAppState.selectedLinearElement?.isDragging ||
    nextAppState.cursorButton === "down" && nextAppState.selectedLinearElement?.elbowed && nextAppState.selectedLinearElement?.pointerDownState?.segmentMidpoint?.index != null ||
    nextAppState.editingLinearElement?.isDragging
  );
  if (__nextGesturing && !nextAppState.stats?.open && prevAppState.viewModeEnabled === nextAppState.viewModeEnabled && prevAppState.zenModeEnabled === nextAppState.zenModeEnabled && prevAppState.openMenu === nextAppState.openMenu && prevAppState.openDialog === nextAppState.openDialog && prevAppState.contextMenu === nextAppState.contextMenu && prevAppState.theme === nextAppState.theme && prevAppState.editingTextElement === nextAppState.editingTextElement && prevAppState.activeTool?.type === nextAppState.activeTool?.type && prevAppState.activeTool?.locked === nextAppState.activeTool?.locked) {
    if (nextProps.app) {
      nextProps.app._hidesignLayerUiFrozen = true;
    }
    return true;
  }
  if (nextProps.app?._hidesignLayerUiFrozen) {
    if (!(nextProps.app._hidesignShapeActionsDeferred && nextAppState.cursorButton === "down")) {
      nextProps.app._hidesignLayerUiFrozen = false;
      nextProps.app._hidesignLayerUiZoomSkipped = false;
      return false;
    }
  }
  if (nextProps.app?._hidesignShapeActionsDeferred && nextAppState.cursorButton !== "down" && !__nextGesturing) {
    nextProps.app._hidesignLayerUiFrozen = false;
    nextProps.app._hidesignLayerUiZoomSkipped = false;
    return false;
  }
  const __skipZoomNow = Boolean(nextAppState.shouldCacheIgnoreZoom && nextProps.app?._skipLayerUiZoom !== false);
  if (!__skipZoomNow && !nextAppState.shouldCacheIgnoreZoom && nextProps.app?._hidesignLayerUiZoomSkipped) {
    nextProps.app._hidesignLayerUiZoomSkipped = false;
    nextProps.app._hidesignLayerUiFrozen = false;
    return false;
  }
  const __layerUiEqual = isShallowEqual(
    // asserting AppState because we're being passed the whole AppState
    // but resolve to only the UI-relevant props
    stripIrrelevantAppStateProps(prevAppState),
    stripIrrelevantAppStateProps(nextAppState),
    {
      selectedElementIds: isShallowEqual,
      selectedGroupIds: isShallowEqual,
      ...__skipZoomNow ? { zoom: () => true } : null
    }
  ) && isShallowEqual(prev, next);
  if (__skipZoomNow && __layerUiEqual && nextProps.app && prevAppState.zoom?.value !== nextAppState.zoom?.value) {
    nextProps.app._hidesignLayerUiZoomSkipped = true;
  }
  if (!__layerUiEqual && nextProps.app) {
    nextProps.app._hidesignLayerUiFrozen = false;
    nextProps.app._hidesignLayerUiZoomSkipped = false;
  }
  return __layerUiEqual;
};`,
    'dev-index:layerUI-zoom-and-drag-freeze'
  );
  appliedPatches.push('dev-index:layerUI-zoom-and-drag-freeze');

  // 8. handleCanvasPanUsingWheelOrSpaceDrag: functional no-op cursorButton: "up" + bind window pointercancel so cancelled touch pan never strands isPanning
  code = replaceExactOnce(
    code,
    `          this.setState({
            cursorButton: "up"
          });
          this.savePointer(event.clientX, event.clientY, "up");
          window.removeEventListener("pointermove" /* POINTER_MOVE */, onPointerMove);
          window.removeEventListener("pointerup" /* POINTER_UP */, teardown);
          window.removeEventListener("blur" /* BLUR */, teardown);
          onPointerMove.flush();
        }
      );
      window.addEventListener("blur" /* BLUR */, teardown);
      window.addEventListener("pointermove" /* POINTER_MOVE */, onPointerMove, {
        passive: true
      });
      window.addEventListener("pointerup" /* POINTER_UP */, teardown);`,
    `          this.setState((prevState) => prevState.cursorButton === "up" ? null : { cursorButton: "up" });
          this.savePointer(event.clientX, event.clientY, "up");
          window.removeEventListener("pointermove" /* POINTER_MOVE */, onPointerMove);
          window.removeEventListener("pointerup" /* POINTER_UP */, teardown);
          window.removeEventListener("pointercancel", teardown);
          window.removeEventListener("blur" /* BLUR */, teardown);
          onPointerMove.flush();
        }
      );
      window.addEventListener("blur" /* BLUR */, teardown);
      window.addEventListener("pointermove" /* POINTER_MOVE */, onPointerMove, {
        passive: true
      });
      window.addEventListener("pointerup" /* POINTER_UP */, teardown);
      window.addEventListener("pointercancel", teardown);`,
    'dev-index:pan-cursorButton-noop'
  );
  appliedPatches.push('dev-index:pan-cursorButton-noop');

  // 9. actionZoomIn / actionZoomOut / actionResetZoom:
  //    - actionZoomIn / actionZoomOut set shouldCacheIgnoreZoom: true + call app.resetShouldCacheIgnoreZoomDebounced()
  //      while setting app._skipLayerUiZoom = false so toolbar/keyboard zoom display updates immediately on every click/press
  //      and elements re-rasterize crisply 300ms after stopping (0 mid-burst offscreen canvas regenerations).
  //    - actionResetZoom cancels any pending zoom cache debounce and explicitly clears shouldCacheIgnoreZoom: false so
  //      Cmd+0 / Reset Zoom button snaps crisp & updates the zoom badge to 100% immediately even within 300ms of a zoom burst.
  code = replaceExactOnce(
    code,
    `var actionZoomIn = register({
  name: "zoomIn",
  label: "buttons.zoomIn",
  viewMode: true,
  icon: ZoomInIcon,
  trackEvent: { category: "canvas" },
  perform: (_elements, appState, _, app) => {
    return {
      appState: {
        ...appState,
        ...getStateForZoom(
          {
            viewportX: appState.width / 2 + appState.offsetLeft,
            viewportY: appState.height / 2 + appState.offsetTop,
            nextZoom: getNormalizedZoom(appState.zoom.value + ZOOM_STEP)
          },
          appState
        ),
        userToFollow: null
      },
      captureUpdate: CaptureUpdateAction.EVENTUALLY
    };
  },`,
    `var actionZoomIn = register({
  name: "zoomIn",
  label: "buttons.zoomIn",
  viewMode: true,
  icon: ZoomInIcon,
  trackEvent: { category: "canvas" },
  perform: (_elements, appState, _, app) => {
    const nextZoom = getNormalizedZoom(appState.zoom.value + ZOOM_STEP);
    const shouldDeferZoomCache = nextZoom !== appState.zoom.value && typeof app?.resetShouldCacheIgnoreZoomDebounced === "function";
    if (shouldDeferZoomCache) {
      app._skipLayerUiZoom = false;
      app._pendingZoomToken = (app._pendingZoomToken || 0) + 1;
      app._pendingZoomValue = null;
      app.resetShouldCacheIgnoreZoomDebounced();
    }
    return {
      appState: {
        ...appState,
        ...getStateForZoom(
          {
            viewportX: appState.width / 2 + appState.offsetLeft,
            viewportY: appState.height / 2 + appState.offsetTop,
            nextZoom
          },
          appState
        ),
        userToFollow: null,
        ...shouldDeferZoomCache ? { shouldCacheIgnoreZoom: true } : null
      },
      captureUpdate: CaptureUpdateAction.EVENTUALLY
    };
  },`,
    'dev-index:actionZoomIn-cache-ignore'
  );
  code = replaceExactOnce(
    code,
    `var actionZoomOut = register({
  name: "zoomOut",
  label: "buttons.zoomOut",
  icon: ZoomOutIcon,
  viewMode: true,
  trackEvent: { category: "canvas" },
  perform: (_elements, appState, _, app) => {
    return {
      appState: {
        ...appState,
        ...getStateForZoom(
          {
            viewportX: appState.width / 2 + appState.offsetLeft,
            viewportY: appState.height / 2 + appState.offsetTop,
            nextZoom: getNormalizedZoom(appState.zoom.value - ZOOM_STEP)
          },
          appState
        ),
        userToFollow: null
      },
      captureUpdate: CaptureUpdateAction.EVENTUALLY
    };
  },`,
    `var actionZoomOut = register({
  name: "zoomOut",
  label: "buttons.zoomOut",
  icon: ZoomOutIcon,
  viewMode: true,
  trackEvent: { category: "canvas" },
  perform: (_elements, appState, _, app) => {
    const nextZoom = getNormalizedZoom(appState.zoom.value - ZOOM_STEP);
    const shouldDeferZoomCache = nextZoom !== appState.zoom.value && typeof app?.resetShouldCacheIgnoreZoomDebounced === "function";
    if (shouldDeferZoomCache) {
      app._skipLayerUiZoom = false;
      app._pendingZoomToken = (app._pendingZoomToken || 0) + 1;
      app._pendingZoomValue = null;
      app.resetShouldCacheIgnoreZoomDebounced();
    }
    return {
      appState: {
        ...appState,
        ...getStateForZoom(
          {
            viewportX: appState.width / 2 + appState.offsetLeft,
            viewportY: appState.height / 2 + appState.offsetTop,
            nextZoom
          },
          appState
        ),
        userToFollow: null,
        ...shouldDeferZoomCache ? { shouldCacheIgnoreZoom: true } : null
      },
      captureUpdate: CaptureUpdateAction.EVENTUALLY
    };
  },`,
    'dev-index:actionZoomOut-cache-ignore'
  );
  code = replaceExactOnce(
    code,
    `var actionResetZoom = register({
  name: "resetZoom",
  label: "buttons.resetZoom",
  icon: ZoomResetIcon,
  viewMode: true,
  trackEvent: { category: "canvas" },
  perform: (_elements, appState, _, app) => {
    return {
      appState: {
        ...appState,
        ...getStateForZoom(
          {
            viewportX: appState.width / 2 + appState.offsetLeft,
            viewportY: appState.height / 2 + appState.offsetTop,
            nextZoom: getNormalizedZoom(1)
          },
          appState
        ),
        userToFollow: null
      },
      captureUpdate: CaptureUpdateAction.EVENTUALLY
    };
  },`,
    `var actionResetZoom = register({
  name: "resetZoom",
  label: "buttons.resetZoom",
  icon: ZoomResetIcon,
  viewMode: true,
  trackEvent: { category: "canvas" },
  perform: (_elements, appState, _, app) => {
    if (app) {
      app.resetShouldCacheIgnoreZoomDebounced?.cancel?.();
      app._skipLayerUiZoom = true;
      app._pendingZoomToken = (app._pendingZoomToken || 0) + 1;
      app._pendingZoomValue = null;
    }
    return {
      appState: {
        ...appState,
        ...getStateForZoom(
          {
            viewportX: appState.width / 2 + appState.offsetLeft,
            viewportY: appState.height / 2 + appState.offsetTop,
            nextZoom: getNormalizedZoom(1)
          },
          appState
        ),
        userToFollow: null,
        shouldCacheIgnoreZoom: false
      },
      captureUpdate: CaptureUpdateAction.EVENTUALLY
    };
  },`,
    'dev-index:actionResetZoom-cache-clear'
  );
  appliedPatches.push('dev-index:actionZoom-cache-ignore');

  // 10. Neutralize toggleOverscrollBehavior DOM style mutation on <html> (handled statically by CSS overscroll-behavior: none on sketch containers)
  code = replaceExactOnce(
    code,
    `  toggleOverscrollBehavior(event) {
    document.documentElement.style.overscrollBehaviorX = event.type === "pointerenter" ? "none" : "auto";
  }`,
    `  toggleOverscrollBehavior() {}`,
    'dev-index:overscroll-toggle-noop'
  );
  code = replaceExactOnce(
    code,
    `    touchTimeout = 0;
    document.documentElement.style.overscrollBehaviorX = "";`,
    `    touchTimeout = 0;`,
    'dev-index:overscroll-unmount-noop'
  );
  appliedPatches.push('dev-index:overscroll-neutralize');

  // 11. Expose collision-free monotonic sceneNonce on Excalidraw imperative API
  code = replaceExactOnce(
    code,
    `        getSceneElementsIncludingDeleted: this.getSceneElementsIncludingDeleted,`,
    `        getSceneElementsIncludingDeleted: this.getSceneElementsIncludingDeleted,
        getSceneNonce: () => this.scene.getSceneNonce(),`,
    'dev-index:imperative-getSceneNonce'
  );
  appliedPatches.push('dev-index:imperative-getSceneNonce');

  // 12. Drag/resize/nudge hot-path stabilization:
  //     - stabilize suggestedBindings + elementsToHighlight + selectedElementsAreBeingDragged via updateStable / functional no-op
  //     - cap maybeCacheVisibleGaps O(N^2) pair scan when >180 visible elements
  //     - fast-path renderInteractiveScene bounding-box loop when remoteSelectedElementIds.size === 0
  code = replaceExactOnce(
    code,
    `          this.setState({
            suggestedBindings: getSuggestedBindingsForArrows(
              selectedElements.filter(
                (element) => element.id !== elbowArrow?.id || step !== 0
              ),
              this.scene.getNonDeletedElementsMap(),
              this.state.zoom
            )
          });`,
    `          {
            const __nextBindings = getSuggestedBindingsForArrows(
              selectedElements.filter(
                (element) => element.id !== elbowArrow?.id || step !== 0
              ),
              this.scene.getNonDeletedElementsMap(),
              this.state.zoom
            );
            this.setState((prevState) => {
              const stableBindings = updateStable(prevState.suggestedBindings, __nextBindings);
              return prevState.suggestedBindings === stableBindings ? null : { suggestedBindings: stableBindings };
            });
          }`,
    'dev-index:suggestedBindings-nudge'
  );
  code = replaceExactOnce(
    code,
    `        this.setState({
          elementsToHighlight: [...elementsToHighlight],
          suggestedBindings
        });`,
    `        {
          const __nextHighlight = [...elementsToHighlight];
          this.setState((prevState) => {
            const stableHighlight = updateStable(prevState.elementsToHighlight || [], __nextHighlight);
            const stableBindings = updateStable(prevState.suggestedBindings, suggestedBindings);
            if (prevState.elementsToHighlight === stableHighlight && prevState.suggestedBindings === stableBindings) {
              return null;
            }
            return {
              elementsToHighlight: stableHighlight,
              suggestedBindings: stableBindings
            };
          });
        }`,
    'dev-index:suggestedBindings-resize'
  );
  code = replaceExactOnce(
    code,
    `          this.setState({
            selectedElementsAreBeingDragged: true,
            // element is being dragged and selectionElement that was created on pointer down
            // should be removed
            selectionElement: null
          });
          if (selectedElements.length !== 1 || !isElbowArrow(selectedElements[0])) {
            this.setState({
              suggestedBindings: getSuggestedBindingsForArrows(
                selectedElements,
                this.scene.getNonDeletedElementsMap(),
                this.state.zoom
              )
            });
          }`,
    `          this.setState((prevState) => prevState.selectedElementsAreBeingDragged === true && prevState.selectionElement === null ? null : {
            selectedElementsAreBeingDragged: true,
            selectionElement: null
          });
          if (selectedElements.length !== 1 || !isElbowArrow(selectedElements[0])) {
            const __nextBindings = getSuggestedBindingsForArrows(
              selectedElements,
              this.scene.getNonDeletedElementsMap(),
              this.state.zoom
            );
            this.setState((prevState) => {
              const stableBindings = updateStable(prevState.suggestedBindings, __nextBindings);
              return prevState.suggestedBindings === stableBindings ? null : { suggestedBindings: stableBindings };
            });
          }`,
    'dev-index:suggestedBindings-drag'
  );
  code = replaceExactOnce(
    code,
    `  maybeCacheVisibleGaps(event, selectedElements, recomputeAnyways = false) {
    if (isSnappingEnabled({
      event,
      app: this,
      selectedElements
    }) && (recomputeAnyways || !SnapCache.getVisibleGaps())) {
      SnapCache.setVisibleGaps(`,
    `  maybeCacheVisibleGaps(event, selectedElements, recomputeAnyways = false) {
    if (isSnappingEnabled({
      event,
      app: this,
      selectedElements
    }) && (recomputeAnyways || !SnapCache.getVisibleGaps())) {
      if ((this.visibleElements?.length ?? 0) > 180) {
        SnapCache.setVisibleGaps({ horizontalGaps: [], verticalGaps: [] });
        return;
      }
      SnapCache.setVisibleGaps(`,
    'dev-index:visibleGaps-cap'
  );
  code = replaceExactOnce(
    code,
    `    if (showBoundingBox) {
      const locallySelectedIds = arrayToMap(selectedElements);
      const selections = [];
      for (const element of elementsMap.values()) {`,
    `    if (showBoundingBox) {
      const locallySelectedIds = arrayToMap(selectedElements);
      const selections = [];
      const __selectionCandidates = renderConfig.remoteSelectedElementIds.size === 0 ? selectedElements : (() => {
        const __out = selectedElements.slice();
        for (const __rid of renderConfig.remoteSelectedElementIds.keys()) {
          if (!locallySelectedIds.has(__rid)) {
            const __rel = elementsMap.get(__rid);
            if (__rel) {
              __out.push(__rel);
            }
          }
        }
        return __out;
      })();
      for (const element of __selectionCandidates) {`,
    'dev-index:interactive-selection-fastpath'
  );
  code = replaceExactOnce(
    code,
    `        if (editingLinearElement?.lastUncommittedPoint != null) {
          this.maybeSuggestBindingAtCursor(
            scenePointer,
            editingLinearElement.elbowed
          );
        } else {
          flushSync2(() => {
            this.setState({ suggestedBindings: [] });
          });
        }`,
    `        if (editingLinearElement?.lastUncommittedPoint != null) {
          this.maybeSuggestBindingAtCursor(
            scenePointer,
            editingLinearElement.elbowed
          );
        } else if (this.state.suggestedBindings.length > 0) {
          flushSync2(() => {
            this.setState((prevState) => prevState.suggestedBindings.length === 0 ? null : { suggestedBindings: [] });
          });
        }`,
    'dev-index:suggestedBindings-linear-flushSync'
  );
  code = replaceExactOnce(
    code,
    `      this.setState({
        suggestedBindings: hoveredBindableElement != null ? [hoveredBindableElement] : []
      });
    });
    __publicField(this, "maybeSuggestBindingsForLinearElementAtCoords",`,
    `      const __nextCursorBindings = hoveredBindableElement != null ? [hoveredBindableElement] : [];
      this.setState((prevState) => {
        const stableBindings = updateStable(prevState.suggestedBindings, __nextCursorBindings);
        return prevState.suggestedBindings === stableBindings ? null : { suggestedBindings: stableBindings };
      });
    });
    __publicField(this, "maybeSuggestBindingsForLinearElementAtCoords",`,
    'dev-index:suggestedBindings-cursor'
  );
  code = replaceExactOnce(
    code,
    `          return acc;
        },
        []
      );
      this.setState({ suggestedBindings });
    });`,
    `          return acc;
        },
        []
      );
      this.setState((prevState) => {
        const stableBindings = updateStable(prevState.suggestedBindings, suggestedBindings);
        return prevState.suggestedBindings === stableBindings ? null : { suggestedBindings: stableBindings };
      });
    });`,
    'dev-index:suggestedBindings-linear-coords'
  );
  code = replaceExactOnce(
    code,
    `      if (this.state.activeTool.type === TOOL_TYPE.frame || this.state.activeTool.type === TOOL_TYPE.magicframe) {
        this.setState({
          elementsToHighlight: getElementsInResizingFrame(
            this.scene.getNonDeletedElements(),
            newElement2,
            this.state,
            this.scene.getNonDeletedElementsMap()
          )
        });
      }`,
    `      if (this.state.activeTool.type === TOOL_TYPE.frame || this.state.activeTool.type === TOOL_TYPE.magicframe) {
        const __nextFrameHighlight = getElementsInResizingFrame(
          this.scene.getNonDeletedElements(),
          newElement2,
          this.state,
          this.scene.getNonDeletedElementsMap()
        );
        this.setState((prevState) => {
          const stableHighlight = updateStable(prevState.elementsToHighlight || [], __nextFrameHighlight);
          return prevState.elementsToHighlight === stableHighlight ? null : { elementsToHighlight: stableHighlight };
        });
      }`,
    'dev-index:elementsToHighlight-frame-create'
  );
  appliedPatches.push('dev-index:drag-resize-hotpath-stabilize');

  // 13. Touch & iPad 60/120Hz smooth interaction pipeline:
  //     - single-rAF coalesced 2-finger pinch-zoom & pan with zero-drift prevCenter anchor math, penMode lock-zoom, _skipLayerUiZoom, and early return
  //     - clean up pending _touchPinchRafId in removePointer / onTouchEnd
  //     - deduplicate empty-selection setState({}) & race-free selection stash/restore across onTouchStart/onTouchEnd
  //     - initialize this.device.isTouchScreen = true on primary touch devices (pointer:coarse or iPadOS/iOS/Android) to avoid first-touch DeviceContext flip
  //     - gate onResize ShapeCache wipe behind actual window.devicePixelRatio change (preventing 100dvh address-bar cache avalanche)
  //     - neutralize unused maybeOpenContextMenuAfterPointerDownOnTouchDevices timer
  code = replaceExactOnce(
    code,
    `    __publicField(this, "device", deviceContextInitialValue);`,
    `    __publicField(this, "device", (() => {
      if (typeof window === "undefined") return deviceContextInitialValue;
      if (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) {
        return { ...deviceContextInitialValue, isTouchScreen: true };
      }
      const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
      const mtp = typeof navigator !== "undefined" ? navigator.maxTouchPoints || 0 : 0;
      if (/iPad|iPhone|iPod|Android/i.test(ua) || /Macintosh/i.test(ua) && mtp > 1) {
        return { ...deviceContextInitialValue, isTouchScreen: true };
      }
      return deviceContextInitialValue;
    })());`,
    'dev-index:device-primary-touch-init'
  );
  code = replaceExactOnce(
    code,
    `    __publicField(this, "onResize", withBatchedUpdates(() => {
      this.scene.getElementsIncludingDeleted().forEach((element) => ShapeCache.delete(element));
      this.refreshViewportBreakpoints();
      this.updateDOMRect();
      if (!supportsResizeObserver) {
        this.refreshEditorBreakpoints();
      }
      this.setState({});
    }));`,
    `    __publicField(this, "_lastDevicePixelRatio", typeof window !== "undefined" ? window.devicePixelRatio : 1);
    __publicField(this, "onResize", withBatchedUpdates(() => {
      const nextDpr = typeof window !== "undefined" ? window.devicePixelRatio : 1;
      if (nextDpr !== this._lastDevicePixelRatio) {
        this._lastDevicePixelRatio = nextDpr;
        this.scene.getElementsIncludingDeleted().forEach((element) => ShapeCache.delete(element));
      }
      this.refreshViewportBreakpoints();
      this.updateDOMRect();
      if (!supportsResizeObserver) {
        this.refreshEditorBreakpoints();
      }
      this.setState({});
    }));`,
    'dev-index:onResize-dpr-guard'
  );
  code = replaceExactOnce(
    code,
    `    __publicField(this, "onTouchStart", (event) => {
      if (isIOS) {
        event.preventDefault();
      }
      if (!didTapTwice) {
        didTapTwice = true;
        clearTimeout(tappedTwiceTimer);
        tappedTwiceTimer = window.setTimeout(
          _App.resetTapTwice,
          TAP_TWICE_TIMEOUT
        );
        return;
      }
      if (didTapTwice && event.touches.length === 1) {
        const touch = event.touches[0];
        this.handleCanvasDoubleClick({
          clientX: touch.clientX,
          clientY: touch.clientY
        });
        didTapTwice = false;
        clearTimeout(tappedTwiceTimer);
      }
      if (event.touches.length === 2) {
        this.setState({
          selectedElementIds: makeNextSelectedElementIds({}, this.state),
          activeEmbeddable: null
        });
      }
    });
    __publicField(this, "onTouchEnd", (event) => {
      this.resetContextMenuTimer();
      if (event.touches.length > 0) {
        this.setState({
          previousSelectedElementIds: {},
          selectedElementIds: makeNextSelectedElementIds(
            this.state.previousSelectedElementIds,
            this.state
          )
        });
      } else {
        gesture.pointers.clear();
      }
    });`,
    `    __publicField(this, "onTouchStart", (event) => {
      if (isIOS) {
        event.preventDefault();
      }
      if (!didTapTwice) {
        didTapTwice = true;
        clearTimeout(tappedTwiceTimer);
        tappedTwiceTimer = window.setTimeout(
          _App.resetTapTwice,
          TAP_TWICE_TIMEOUT
        );
        if (event.touches.length === 2) {
          this._stashMultiTouchSelection();
        }
        return;
      }
      if (didTapTwice && event.touches.length === 1) {
        const touch = event.touches[0];
        this.handleCanvasDoubleClick({
          clientX: touch.clientX,
          clientY: touch.clientY
        });
        didTapTwice = false;
        clearTimeout(tappedTwiceTimer);
      }
      if (event.touches.length === 2) {
        this._stashMultiTouchSelection();
      }
    });
    __publicField(this, "onTouchEnd", (event) => {
      this.resetContextMenuTimer();
      if (event.touches.length > 0) {
        this._restoreMultiTouchSelection();
      } else {
        this._preMultiTouchSelectedIds = void 0;
        this._restoreMultiTouchSelection();
        if (this._touchPinchRafId != null) {
          cancelAnimationFrame(this._touchPinchRafId);
          this._touchPinchRafId = null;
        }
        gesture.pointers.clear();
        if (this.state?.cursorButton === "down" && !isPanning && !isDraggingScrollBar && !this.missingPointerEventCleanupEmitter?.subscribers?.length) {
          this.setState?.((prevState) => prevState.cursorButton === "down" ? { cursorButton: "up" } : null);
        }
      }
    });`,
    'dev-index:onTouch-selection-guard'
  );
  code = replaceExactOnce(
    code,
    `    __publicField(this, "handleInteractiveCanvasRef", (canvas) => {
      if (canvas !== null) {
        this.interactiveCanvas = canvas;
        this.interactiveCanvas.addEventListener(
          "touchstart" /* TOUCH_START */,
          this.onTouchStart,
          { passive: false }
        );
        this.interactiveCanvas.addEventListener("touchend" /* TOUCH_END */, this.onTouchEnd);
      } else {
        this.interactiveCanvas?.removeEventListener(
          "touchstart" /* TOUCH_START */,
          this.onTouchStart
        );
        this.interactiveCanvas?.removeEventListener(
          "touchend" /* TOUCH_END */,
          this.onTouchEnd
        );
      }
    });`,
    `    __publicField(this, "handleInteractiveCanvasRef", (canvas) => {
      if (canvas !== null) {
        this.interactiveCanvas = canvas;
        this.interactiveCanvas.addEventListener(
          "touchstart" /* TOUCH_START */,
          this.onTouchStart,
          { passive: false }
        );
        this.interactiveCanvas.addEventListener("touchend" /* TOUCH_END */, this.onTouchEnd);
        this.interactiveCanvas.addEventListener("touchcancel", this.onTouchEnd);
      } else {
        this.interactiveCanvas?.removeEventListener(
          "touchstart" /* TOUCH_START */,
          this.onTouchStart
        );
        this.interactiveCanvas?.removeEventListener(
          "touchend" /* TOUCH_END */,
          this.onTouchEnd
        );
        this.interactiveCanvas?.removeEventListener(
          "touchcancel",
          this.onTouchEnd
        );
      }
    });`,
    'dev-index:interactiveCanvas-touchcancel'
  );
  code = replaceExactOnce(
    code,
    `      if (this.state.snapLines) {
        this.setAppState({ snapLines: [] });
      }
      this.updateGestureOnPointerDown(event);`,
    `      if (this.state.snapLines.length) {
        this.setAppState({ snapLines: [] });
      }
      this.updateGestureOnPointerDown(event);`,
    'dev-index:pointerDown-snapLines-noop'
  );
  code = replaceExactOnce(
    code,
    `      this.lastPointerDownEvent = event;
      if (this.handleCanvasPanUsingWheelOrSpaceDrag(event)) {
        return;
      }
      this.setState({
        lastPointerDownWith: event.pointerType,
        cursorButton: "down"
      });`,
    `      this.lastPointerDownEvent = event;
      if (this.handleCanvasPanUsingWheelOrSpaceDrag(event)) {
        return;
      }
      if (gesture.pointers.size > 1) {
        return;
      }
      this.setState({
        lastPointerDownWith: event.pointerType,
        cursorButton: "down"
      });`,
    'dev-index:pointerDown-multitouch-no-stranded-cursorButton'
  );
  code = replaceExactOnce(
    code,
    `  updateGestureOnPointerDown(event) {
    gesture.pointers.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY
    });`,
    `  updateGestureOnPointerDown(event) {
    if (gesture.pointers.size === 0 && !this._multiTouchGestureActive) {
      this._preMultiTouchSelectedIds = this.state.selectedElementIds;
    }
    gesture.pointers.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY
    });`,
    'dev-index:updateGestureOnPointerDown-preSelection'
  );
  code = replaceExactOnce(
    code,
    `    __publicField(this, "removePointer", (event) => {
      if (touchTimeout) {
        this.resetContextMenuTimer();
      }
      gesture.pointers.delete(event.pointerId);
    });`,
    `    __publicField(this, "removePointer", (event) => {
      if (touchTimeout) {
        this.resetContextMenuTimer();
      }
      gesture.pointers.delete(event.pointerId);
      if (gesture.pointers.size !== 2 && this._touchPinchRafId != null) {
        cancelAnimationFrame(this._touchPinchRafId);
        this._touchPinchRafId = null;
      }
      if (gesture.pointers.size === 2 && this.state?.zoom?.value) {
        gesture.lastCenter = getCenter(gesture.pointers);
        gesture.initialScale = this.state.zoom.value;
        gesture.initialDistance = getDistance(Array.from(gesture.pointers.values()));
      } else if (gesture.pointers.size === 0) {
        this._preMultiTouchSelectedIds = void 0;
        if (event?.type === "pointercancel") {
          this.maybeCleanupAfterMissingPointerUp?.(event);
        }
        if (this._multiTouchGestureActive) {
          this._restoreMultiTouchSelection?.();
        }
        if (this.state?.cursorButton === "down" && !isPanning && !isDraggingScrollBar && !this.missingPointerEventCleanupEmitter?.subscribers?.length) {
          this.setState?.((prevState) => prevState.cursorButton === "down" ? { cursorButton: "up" } : null);
        }
      }
    });`,
    'dev-index:removePointer-cancel-pinch-raf'
  );
  code = replaceExactOnce(
    code,
    `    __publicField(this, "handleCanvasPointerMove", (event) => {
      this.savePointer(event.clientX, event.clientY, this.state.cursorButton);
      this.lastPointerMoveEvent = event.nativeEvent;
      if (gesture.pointers.has(event.pointerId)) {
        gesture.pointers.set(event.pointerId, {
          x: event.clientX,
          y: event.clientY
        });
      }
      const initialScale = gesture.initialScale;
      if (gesture.pointers.size === 2 && gesture.lastCenter && initialScale && gesture.initialDistance) {
        const center = getCenter(gesture.pointers);
        const deltaX = center.x - gesture.lastCenter.x;
        const deltaY = center.y - gesture.lastCenter.y;
        gesture.lastCenter = center;
        const distance2 = getDistance(Array.from(gesture.pointers.values()));
        const scaleFactor = this.state.activeTool.type === "freedraw" && this.state.penMode ? 1 : distance2 / gesture.initialDistance;
        const nextZoom = scaleFactor ? getNormalizedZoom(initialScale * scaleFactor) : this.state.zoom.value;
        this.setState((state) => {
          const zoomState = getStateForZoom(
            {
              viewportX: center.x,
              viewportY: center.y,
              nextZoom
            },
            state
          );
          this.translateCanvas({
            zoom: zoomState.zoom,
            // 2x multiplier is just a magic number that makes this work correctly
            // on touchscreen devices (note: if we get report that panning is slower/faster
            // than actual movement, consider swapping with devicePixelRatio)
            scrollX: zoomState.scrollX + 2 * (deltaX / nextZoom),
            scrollY: zoomState.scrollY + 2 * (deltaY / nextZoom),
            shouldCacheIgnoreZoom: true
          });
        });
        this.resetShouldCacheIgnoreZoomDebounced();
      } else {
        gesture.lastCenter = gesture.initialDistance = gesture.initialScale = null;
      }`,
    `    __publicField(this, "_touchPinchRafId", null);
    __publicField(this, "_flushTouchPinch", () => {
      this._touchPinchRafId = null;
      const initialScale = gesture.initialScale;
      if (this.unmounted || gesture.pointers.size !== 2 || !gesture.lastCenter || !initialScale || !gesture.initialDistance) {
        return;
      }
      const prevCenter = gesture.lastCenter;
      const center = getCenter(gesture.pointers);
      gesture.lastCenter = center;
      const distance2 = getDistance(Array.from(gesture.pointers.values()));
      const scaleFactor = this.state.activeTool?.type === "freedraw" && Boolean(this.state.penMode) ? 1 : distance2 / gesture.initialDistance;
      this._pendingZoomToken = (this._pendingZoomToken || 0) + 1;
      this._pendingZoomValue = null;
      this._skipLayerUiZoom = true;
      __hidesignFlushInRaf(() => {
        this.translateCanvas((state) => {
          const nextZoom = scaleFactor ? getNormalizedZoom(initialScale * scaleFactor) : state.zoom.value;
          const zoomState = getStateForZoom(
            {
              viewportX: prevCenter.x,
              viewportY: prevCenter.y,
              nextZoom
            },
            state
          );
          return {
            zoom: zoomState.zoom,
            scrollX: zoomState.scrollX + (center.x - prevCenter.x) / nextZoom,
            scrollY: zoomState.scrollY + (center.y - prevCenter.y) / nextZoom,
            shouldCacheIgnoreZoom: true
          };
        });
        this.resetShouldCacheIgnoreZoomDebounced();
      });
    });
    __publicField(this, "handleCanvasPointerMove", (event) => {
      this.savePointer(event.clientX, event.clientY, this.state.cursorButton);
      this.lastPointerMoveEvent = event.nativeEvent;
      if (gesture.pointers.has(event.pointerId)) {
        gesture.pointers.set(event.pointerId, {
          x: event.clientX,
          y: event.clientY
        });
      }
      const initialScale = gesture.initialScale;
      if (gesture.pointers.size === 2 && gesture.lastCenter && initialScale && gesture.initialDistance) {
        if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
          this._flushTouchPinch();
          return;
        }
        if (this._touchPinchRafId == null) {
          this._touchPinchRafId = window.requestAnimationFrame(this._flushTouchPinch);
        }
        return;
      } else {
        if (this._touchPinchRafId != null) {
          cancelAnimationFrame(this._touchPinchRafId);
          this._touchPinchRafId = null;
        }
        gesture.lastCenter = gesture.initialDistance = gesture.initialScale = null;
        if (gesture.pointers.size >= 2) {
          return;
        }
      }`,
    'dev-index:touch-pinch-raf-zero-drift'
  );
  code = replaceExactOnce(
    code,
    `    __publicField(this, "maybeOpenContextMenuAfterPointerDownOnTouchDevices", (event) => {
      if (event.pointerType === "touch") {
        invalidateContextMenu = false;
        if (touchTimeout) {
          invalidateContextMenu = true;
        } else {
          touchTimeout = window.setTimeout(() => {
            touchTimeout = 0;
            if (!invalidateContextMenu) {
              this.handleCanvasContextMenu(event);
            }
          }, TOUCH_CTX_MENU_TIMEOUT);
        }
      }
    });`,
    `    __publicField(this, "maybeOpenContextMenuAfterPointerDownOnTouchDevices", () => {});`,
    'dev-index:touch-contextmenu-timer-noop'
  );
  appliedPatches.push('dev-index:touch-pinch-and-ipad-smoothness');

  return { code, appliedPatches };
}

function patchProdIndex(source) {
  let code = source;
  const appliedPatches = [];

  // Fail fast if a future @excalidraw/excalidraw patch rehashes the chunk filename so chunk patches can never be silently skipped.
  assertExactOnce(code, '"./chunk-K2UTITRG.js"', 'prod-index:chunk-hash-pin');

  // 0. Tier 3B: synchronous VSync-aligned rAF flush (`flushSync` with re-entrancy/batch guard)
  //    + `useLayoutEffect` on StaticCanvas / InteractiveCanvas / NewElementCanvas.
  code = replaceExactOnce(
    code,
    `var Fe=e=>o=>{H1(e,o)},Ad=e=>Un(o=>{H1(e,o)}),`,
    `var __hidesignBatchDepth=0,__hidesignFlushInRaf=e=>{if(__hidesignBatchDepth>0)H1(e);else{__hidesignBatchDepth+=1;try{_n(e)}finally{__hidesignBatchDepth-=1}}},Fe=e=>o=>{__hidesignBatchDepth+=1;try{H1(e,o)}finally{__hidesignBatchDepth-=1}},Ad=e=>Un(o=>{__hidesignFlushInRaf(()=>e(o))}),`,
    'prod-index:flushSync-raf-batched'
  );
  code = replaceExactOnce(
    code,
    `var P5=e=>{let o=q1(null),t=q1(!1);return D5(()=>{`,
    `var P5=e=>{let o=q1(null),t=q1(!1);return(typeof window!="undefined"?vy:D5)(()=>{`,
    'prod-index:staticCanvas-layoutEffect'
  );
  code = replaceExactOnce(
    code,
    `var j5=e=>{let o=Z5(null);return $5(()=>{`,
    `var j5=e=>{let o=Z5(null);return(typeof window!="undefined"?vy:$5)(()=>{`,
    'prod-index:newElementCanvas-layoutEffect'
  );
  appliedPatches.push('prod-index:sync-vsync-pipeline');

  // 1. _renderNewElementScene (sT): freedraw direct-draw via NewElementCanvas-bound rough.canvas(canvas) + restore()
  code = replaceExactOnce(
    code,
    `var sT=({canvas:e,rc:o,newElement:t,elementsMap:r,allElementsMap:n,scale:i,appState:a,renderConfig:l})=>{if(e){let[s,c]=Cs(e,i),m=Is({canvas:e,scale:i,normalizedWidth:s,normalizedHeight:c});m.save(),m.scale(a.zoom.value,a.zoom.value),t&&t.type!=="selection"?dE(t,r,n,o,m,l,a):m.clearRect(0,0,s,c)}},`,
    `var __hidesignNewElementRoughCache=new WeakMap,sT=({canvas:e,rc:o,newElement:t,elementsMap:r,allElementsMap:n,scale:i,appState:a,renderConfig:l})=>{if(e){let[s,c]=Cs(e,i),m=Is({canvas:e,scale:i,normalizedWidth:s,normalizedHeight:c});m.save();try{if(m.scale(a.zoom.value,a.zoom.value),t&&t.type!=="selection"){let __rc=o,__cfg=l;if(t.type==="freedraw"){__rc=__hidesignNewElementRoughCache.get(e),__rc||(__rc=q5.canvas(e),__hidesignNewElementRoughCache.set(e,__rc)),__cfg={...l,directDrawFreedraw:!0}}dE(t,r,n,__rc,m,__cfg,a)}else m.clearRect(0,0,s,c)}finally{m.restore()}}},`,
    'prod-index:newElement-freedraw-and-restore'
  );
  appliedPatches.push('prod-index:newElement-freedraw-and-restore');

  // 2. handleWheel: unified viewport rAF scheduler (pan + wheel pinch-zoom + Safari gesture scale) + Safari/WebKit 120Hz pure-pan fast-path
  code = replaceExactOnce(
    code,
    `C(this,"handleWheel",Fe(t=>{if(!(t.target instanceof HTMLCanvasElement||t.target instanceof HTMLTextAreaElement||t.target instanceof HTMLIFrameElement)){t[y.CTRL_OR_CMD]&&t.preventDefault();return}if(t.preventDefault(),ll)return;let{deltaX:r,deltaY:n}=t;if(t.metaKey||t.ctrlKey){let i=Math.sign(n),a=Fn*100,l=Math.abs(n),s=n;l>a&&(s=a*i);let c=this.state.zoom.value-s/100;c+=Math.log10(Math.max(1,this.state.zoom.value))*-i*Math.min(1,l/20),this.translateCanvas(m=>({...Qo({viewportX:this.lastViewportPosition.x,viewportY:this.lastViewportPosition.y,nextZoom:Ao(c)},m),shouldCacheIgnoreZoom:!0})),this.resetShouldCacheIgnoreZoomDebounced();return}if(t.shiftKey){this.translateCanvas(({zoom:i,scrollX:a})=>({scrollX:a-(n||r)/i.value}));return}this.translateCanvas(({zoom:i,scrollX:a,scrollY:l})=>({scrollX:a-r/i.value,scrollY:l-n/i.value}))}));`,
    `C(this,"_wheelRafId",null);C(this,"_safariWheelTimerId",null);C(this,"_isSafariWebKit",null);C(this,"_lastSafariWheelPanAt",-100);C(this,"_lastSafariWheelEndAt",-100);C(this,"_wheelPanX",0);C(this,"_wheelPanY",0);C(this,"_wheelZoomDeltas",[]);C(this,"_safariGestureInitialScale",null);C(this,"_gesturePendingScale",null);C(this,"_pendingZoomValue",null);C(this,"_pendingZoomToken",0);C(this,"_skipLayerUiZoom",!0);C(this,"_flushPendingWheel",()=>{if(this._wheelRafId=null,this.unmounted||ll){this._wheelPanX=0,this._wheelPanY=0,this._wheelZoomDeltas.length=0,this._gesturePendingScale=null;return}let r=this._wheelPanX,n=this._wheelPanY,i=this._wheelZoomDeltas.length?this._wheelZoomDeltas.splice(0):null,__gs=this._gesturePendingScale,__gi=this._safariGestureInitialScale;this._wheelPanX=0,this._wheelPanY=0,this._gesturePendingScale=null;let __hg=__gs!==null&&Boolean(__gi)&&!this.isTouchScreenMultiTouchGesture?.();if(!i&&!__hg&&!r&&!n)return;__hidesignFlushInRaf(()=>{if(i||__hg){let a=Fn*100;this._skipLayerUiZoom=!0;let __pz=this._pendingZoomValue??this.state.zoom.value;if(i)for(let c=0;c<i.length;c++){let m=i[c],d=Math.sign(m),p=Math.abs(m),u=p>a?a*d:m,f=__pz-u/100;f+=Math.log10(Math.max(1,__pz))*-d*Math.min(1,p/20),__pz=Ao(f)}__hg&&(__pz=Ao(__gi*__gs));let __zt=++this._pendingZoomToken;this._pendingZoomValue=__pz,this.translateCanvas(l=>{this._pendingZoomToken===__zt&&(this._pendingZoomValue=null);let s=l;(r||n)&&(s={...s,scrollX:s.scrollX-r/s.zoom.value,scrollY:s.scrollY-n/s.zoom.value});if(i)for(let c=0;c<i.length;c++){let m=i[c],d=Math.sign(m),p=Math.abs(m),u=p>a?a*d:m,f=s.zoom.value-u/100;f+=Math.log10(Math.max(1,s.zoom.value))*-d*Math.min(1,p/20),s={...s,...Qo({viewportX:this.lastViewportPosition.x,viewportY:this.lastViewportPosition.y,nextZoom:Ao(f)},s),shouldCacheIgnoreZoom:!0}}__hg&&(s={...s,...Qo({viewportX:this.lastViewportPosition.x,viewportY:this.lastViewportPosition.y,nextZoom:Ao(__gi*__gs)},s),shouldCacheIgnoreZoom:!0});return{zoom:s.zoom,scrollX:s.scrollX,scrollY:s.scrollY,shouldCacheIgnoreZoom:!0}}),this.resetShouldCacheIgnoreZoomDebounced()}else(r||n)&&this.translateCanvas(({zoom:a,scrollX:l,scrollY:s})=>({scrollX:l-r/a.value,scrollY:s-n/a.value}))})});C(this,"handleWheel",t=>{if(!(t.target instanceof HTMLCanvasElement||t.target instanceof HTMLTextAreaElement||t.target instanceof HTMLIFrameElement)){t[y.CTRL_OR_CMD]&&t.preventDefault();return}if(t.preventDefault(),ll)return;let{deltaX:r,deltaY:n}=t,__zw=Boolean(t.metaKey||t.ctrlKey);if(__zw)this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this._wheelZoomDeltas.push(n);else if(t.shiftKey)this._wheelPanX+=n||r;else this._wheelPanX+=r,this._wheelPanY+=n;if(typeof window=="undefined"||typeof window.requestAnimationFrame!="function"){this._flushPendingWheel();return}if(this._isSafariWebKit===null){let __u=typeof navigator!="undefined"?navigator.userAgent||"":"",__mt=typeof navigator!="undefined"?navigator.maxTouchPoints||0:0;this._isSafariWebKit=Boolean(__u&&__mt===0&&/AppleWebKit/i.test(__u)&&!/Chrome|Chromium|CriOS|Edg|OPR|FxiOS|Firefox|iPad|iPhone|iPod|Mobile/i.test(__u)&&typeof performance!="undefined"&&typeof performance.now=="function"&&typeof window.setTimeout=="function")}if(!__zw&&this._isSafariWebKit&&this._safariGestureInitialScale===null&&this._wheelZoomDeltas.length===0&&this._wheelRafId===null){let __nw=performance.now();if(__nw-this._lastSafariWheelPanAt>=6.5&&__nw-this._lastSafariWheelEndAt>=2){this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this._lastSafariWheelPanAt=__nw;try{this._flushPendingWheel()}finally{this._lastSafariWheelEndAt=performance.now()}return}if(this._safariWheelTimerId===null&&typeof window.setTimeout=="function"){let __wm=Math.max(1,Math.ceil(Math.max(7.5-(__nw-this._lastSafariWheelPanAt),2-(__nw-this._lastSafariWheelEndAt))));this._safariWheelTimerId=window.setTimeout(()=>{this._safariWheelTimerId=null,this._lastSafariWheelPanAt=performance.now();try{this._flushPendingWheel()}finally{this._lastSafariWheelEndAt=performance.now()}},__wm)}return}this._wheelRafId===null&&(this._wheelRafId=window.requestAnimationFrame(this._flushPendingWheel))});`,
    'prod-index:handleWheel-raf'
  );
  code = replaceExactOnce(
    code,
    `C(this,"resetShouldCacheIgnoreZoomDebounced",$r(()=>{this.unmounted||this.setState({shouldCacheIgnoreZoom:!1})},300));`,
    `C(this,"resetShouldCacheIgnoreZoomDebounced",$r(()=>{this.unmounted||(this._skipLayerUiZoom=!0,this.setState({shouldCacheIgnoreZoom:!1}))},300));`,
    'prod-index:resetShouldCacheIgnoreZoom-layerUi'
  );
  appliedPatches.push('prod-index:handleWheel-raf');

  // 2b. componentWillUnmount: cancel pending wheel/gesture rAF & reset gesture fields
  code = replaceExactOnce(
    code,
    `this.unmounted=!0,this.removeEventListeners(),`,
    `this.unmounted=!0,this._wheelRafId!==null&&(cancelAnimationFrame(this._wheelRafId),this._wheelRafId=null),this._wheelPanX=0,this._wheelPanY=0,this._wheelZoomDeltas.length=0,this._touchPinchRafId!=null&&(cancelAnimationFrame(this._touchPinchRafId),this._touchPinchRafId=null),this._multiTouchGestureActive=!1,this._multiTouchSavedSelection=null,this._preMultiTouchSelectedIds=void 0,fe.pointers?.clear?.(),fe.lastCenter=fe.initialDistance=null,this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this._lastSafariWheelPanAt=-100,this._lastSafariWheelEndAt=-100,this._safariGestureInitialScale!==null&&(fe.initialScale=null),this._safariGestureInitialScale=null,this._gesturePendingScale=null,this._pendingZoomToken+=1,this._pendingZoomValue=null,this._skipLayerUiZoom=!0,this.resetShouldCacheIgnoreZoomDebounced?.cancel?.(),this.removeEventListeners(),`,
    'prod-index:unmount-cancel-wheel-raf'
  );
  appliedPatches.push('prod-index:unmount-cancel-wheel-raf');

  // 2c. Safari trackpad pinch-zoom (onGestureStart / onGestureChange / onGestureEnd + onBlur)
  code = replaceExactOnce(
    code,
    `C(this,"onGestureStart",Fe(t=>{t.preventDefault(),this.isTouchScreenMultiTouchGesture()&&this.setState({selectedElementIds:Ee({},this.state),activeEmbeddable:null}),fe.initialScale=this.state.zoom.value}));C(this,"onGestureChange",Fe(t=>{if(t.preventDefault(),this.isTouchScreenMultiTouchGesture())return;let r=fe.initialScale;r&&this.setState(n=>({...Qo({viewportX:this.lastViewportPosition.x,viewportY:this.lastViewportPosition.y,nextZoom:Ao(r*t.scale)},n)}))}));C(this,"onGestureEnd",Fe(t=>{t.preventDefault(),this.isTouchScreenMultiTouchGesture()&&this.setState({previousSelectedElementIds:{},selectedElementIds:Ee(this.state.previousSelectedElementIds,this.state)}),fe.initialScale=null}));`,
    `C(this,"onGestureStart",Fe(t=>{if(t.preventDefault(),this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this.isTouchScreenMultiTouchGesture()){this._stashMultiTouchSelection(),this._safariGestureInitialScale=null,this._gesturePendingScale=null,fe.initialScale||(fe.initialScale=this.state.zoom.value);return}if(ll){this._wheelPanX=0,this._wheelPanY=0,this._safariGestureInitialScale=null,this._gesturePendingScale=null,fe.initialScale=null;return}(this._wheelPanX!==0||this._wheelPanY!==0||this._wheelZoomDeltas.length>0||this._gesturePendingScale!==null&&this._safariGestureInitialScale)&&(this._wheelRafId!==null&&(cancelAnimationFrame(this._wheelRafId),this._wheelRafId=null),this._flushPendingWheel());let r=this._pendingZoomValue??this.state.zoom.value;this._safariGestureInitialScale=r,this._gesturePendingScale=null,fe.initialScale=r}));C(this,"_multiTouchGestureActive",!1);C(this,"_multiTouchSavedSelection",null);C(this,"_preMultiTouchSelectedIds",void 0);C(this,"_stashMultiTouchSelection",()=>{let __cs=this.state.selectedElementIds,__hc=!1;if(__cs){for(let __k in __cs)if(Object.prototype.hasOwnProperty.call(__cs,__k)){__hc=!0;break}}if(!this._multiTouchGestureActive){this._multiTouchGestureActive=!0;let __cd=__cs,__hd=__hc;if(this._preMultiTouchSelectedIds!==void 0){__cd=this._preMultiTouchSelectedIds,this._preMultiTouchSelectedIds=void 0,__hd=!1;if(__cd){for(let __k in __cd)if(Object.prototype.hasOwnProperty.call(__cd,__k)){__hd=!0;break}}}else if(this.state.activeTool?.type==="selection"&&fe.pointers.size>=2){__cd=this.state.previousSelectedElementIds,__hd=!1;if(__cd){for(let __k in __cd)if(Object.prototype.hasOwnProperty.call(__cd,__k)){__hd=!0;break}}}this._multiTouchSavedSelection=__hd?__cd:null}(__hc||this.state.activeEmbeddable!=null)&&this.setState({selectedElementIds:Ee({},this.state),activeEmbeddable:null})});C(this,"_restoreMultiTouchSelection",()=>{if(!this._multiTouchGestureActive)return;this._multiTouchGestureActive=!1;let __sv=this._multiTouchSavedSelection;if(this._multiTouchSavedSelection=null,__sv){this.setState({previousSelectedElementIds:{},selectedElementIds:Ee(__sv,this.state)});return}let __ps=this.state.previousSelectedElementIds;if(__ps){for(let __k in __ps)if(Object.prototype.hasOwnProperty.call(__ps,__k)){this.setState({previousSelectedElementIds:{}});return}}});C(this,"onGestureChange",t=>{if(t.preventDefault(),ll||this.isTouchScreenMultiTouchGesture())return;if(!this._safariGestureInitialScale||typeof t.scale!="number"||!Number.isFinite(t.scale)||t.scale<=0)return;if(this._gesturePendingScale=t.scale,typeof window=="undefined"||typeof window.requestAnimationFrame!="function"){this._flushPendingWheel();return}this._wheelRafId===null&&(this._wheelRafId=window.requestAnimationFrame(this._flushPendingWheel))});C(this,"onGestureEnd",Fe(t=>{if(t.preventDefault(),this._multiTouchGestureActive||this.isTouchScreenMultiTouchGesture()){this._restoreMultiTouchSelection(),this._safariGestureInitialScale=null,this._gesturePendingScale=null,fe.initialScale=null;return}let r=this._safariGestureInitialScale!==null;this._gesturePendingScale!==null&&this._safariGestureInitialScale?(this._wheelRafId!==null&&(cancelAnimationFrame(this._wheelRafId),this._wheelRafId=null),this._flushPendingWheel()):r&&!ll&&this.resetShouldCacheIgnoreZoomDebounced(),this._safariGestureInitialScale=null,this._gesturePendingScale=null,fe.initialScale=null}));`,
    'prod-index:safari-gesture-raf'
  );
  code = replaceExactOnce(
    code,
    `C(this,"onBlur",Fe(()=>{Mn=!1,this.setState({isBindingEnabled:!0})}));`,
    `C(this,"onBlur",Fe(()=>{Mn=!1,this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this._wheelRafId!==null&&(cancelAnimationFrame(this._wheelRafId),this._wheelRafId=null),this._touchPinchRafId!=null&&(cancelAnimationFrame(this._touchPinchRafId),this._touchPinchRafId=null),this.maybeCleanupAfterMissingPointerUp?.(null),this._multiTouchGestureActive&&this._restoreMultiTouchSelection(),this._multiTouchGestureActive=!1,this._multiTouchSavedSelection=null,this._preMultiTouchSelectedIds=void 0,fe.pointers?.clear?.(),fe.lastCenter=fe.initialDistance=fe.initialScale=null,this._wheelPanX=0,this._wheelPanY=0,this._wheelZoomDeltas.length=0,this._safariGestureInitialScale!==null&&(fe.initialScale=null),this._safariGestureInitialScale=null,this._gesturePendingScale=null,this._pendingZoomToken+=1,this._pendingZoomValue=null,this.setState(__ps=>__ps.cursorButton==="down"?{isBindingEnabled:!0,cursorButton:"up"}:{isBindingEnabled:!0})}));`,
    'prod-index:blur-reset-safari-gesture'
  );
  appliedPatches.push('prod-index:safari-gesture-raf');

  // 3. App.render: include "theme--dark" in container clsx (mT)
  code = replaceExactOnce(
    code,
    `className:mT("excalidraw excalidraw-container",{"excalidraw--view-mode":this.state.viewModeEnabled||this.state.openDialog?.name==="elementLinkSelector","excalidraw--mobile":this.device.editor.isMobile}),`,
    `className:mT("excalidraw excalidraw-container",{"excalidraw--view-mode":this.state.viewModeEnabled||this.state.openDialog?.name==="elementLinkSelector","excalidraw--mobile":this.device.editor.isMobile,"theme--dark":this.state.theme===re.DARK}),`,
    'prod-index:app-render-theme-dark'
  );
  appliedPatches.push('prod-index:app-render-theme-dark');

  // 4. InteractiveCanvas (L5): cache --color-selection keyed on [theme, containerRef?.current]
  code = replaceExactOnce(
    code,
    `var L5=e=>{let o=k5(!1);return S5(()=>{`,
    `var L5=e=>{let o=k5(!1),__sc=k5({container:null,theme:null,color:"#6965db"});return(typeof window!="undefined"?vy:S5)(()=>{`,
    'prod-index:interactive-selection-color-ref'
  );
  code = replaceExactOnce(
    code,
    `let l=e.containerRef?.current&&getComputedStyle(e.containerRef.current).getPropertyValue("--color-selection")||"#6965db";`,
    `let __ce=e.containerRef?.current||null,l=__sc.current.color;(__sc.current.container!==__ce||__sc.current.theme!==e.appState.theme)&&(l=__ce&&getComputedStyle(__ce).getPropertyValue("--color-selection")||"#6965db",__sc.current={container:__ce,theme:e.appState.theme,color:l});`,
    'prod-index:interactive-selection-color-cache'
  );
  appliedPatches.push('prod-index:interactive-selection-color-cache');

  // 5. LaserTrails: event-driven collab trails + lazy trail creation + endPath on laser exit + stop cleanup + last-collaborator guard
  code = replaceExactOnce(
    code,
    `start(o){this.container=o,this.animationFrameHandler.start(this),this.localTrail.start(o)}stop(){this.animationFrameHandler.stop(this),this.localTrail.stop()}onFrame(){this.updateCollabTrails()}updateCollabTrails(){if(!(!this.container||this.app.state.collaborators.size===0)){for(let[o,t]of this.app.state.collaborators.entries()){let r;this.collabTrails.has(o)?r=this.collabTrails.get(o):(r=new An(this.animationFrameHandler,this.app,{...this.getTrailOptions(),fill:()=>t.pointer?.laserColor||Tn(o,t)}),r.start(this.container),this.collabTrails.set(o,r)),t.pointer&&t.pointer.tool==="laser"&&(t.button==="down"&&!r.hasCurrentTrail&&r.startPath(t.pointer.x,t.pointer.y),t.button==="down"&&r.hasCurrentTrail&&!r.hasLastPoint(t.pointer.x,t.pointer.y)&&r.addPointToPath(t.pointer.x,t.pointer.y),t.button==="up"&&r.hasCurrentTrail&&(r.addPointToPath(t.pointer.x,t.pointer.y),r.endPath()))}`,
    `start(o){this.container=o,this.localTrail.start(o),(this.app.state.collaborators.size>0||this.collabTrails.size>0)&&this.updateCollabTrails()}stop(){this.animationFrameHandler.stop(this),this.localTrail.stop();for(let o of this.collabTrails.values())o.stop();this.collabTrails.clear()}onFrame(){this.updateCollabTrails()}updateCollabTrails(){if(!(!this.container||this.app.state.collaborators.size===0&&this.collabTrails.size===0)){for(let[o,t]of this.app.state.collaborators.entries()){let __il=Boolean(t.pointer&&t.pointer.tool==="laser"),r=this.collabTrails.get(o);if(!__il){r&&r.hasCurrentTrail&&r.endPath();continue}r||(r=new An(this.animationFrameHandler,this.app,{...this.getTrailOptions(),fill:()=>t.pointer?.laserColor||Tn(o,t)}),r.start(this.container),this.collabTrails.set(o,r)),t.button==="down"&&!r.hasCurrentTrail&&r.startPath(t.pointer.x,t.pointer.y),t.button==="down"&&r.hasCurrentTrail&&!r.hasLastPoint(t.pointer.x,t.pointer.y)&&r.addPointToPath(t.pointer.x,t.pointer.y),t.button==="up"&&r.hasCurrentTrail&&(r.addPointToPath(t.pointer.x,t.pointer.y),r.endPath())}`,
    'prod-index:laser-trails-event-driven'
  );
  code = replaceExactOnce(
    code,
    `r.userToFollow&&!this.state.collaborators.has(r.userToFollow.socketId)&&this.maybeUnfollowRemoteUser(),`,
    `r.collaborators!==this.state.collaborators&&this.laserTrails.updateCollabTrails(),r.userToFollow&&!this.state.collaborators.has(r.userToFollow.socketId)&&this.maybeUnfollowRemoteUser(),`,
    'prod-index:componentDidUpdate-laser-trails'
  );
  appliedPatches.push('prod-index:laser-trails-event-driven');

  // 6. Stabilize all 3 setState({ snapLines }) sites via updateStable (Yn)
  code = replaceExactOnce(
    code,
    `s+=p.x,c+=p.y,this.setState({snapLines:u}),ip({`,
    `s+=p.x,c+=p.y,this.setState(__ps=>{let __ns=Yn(__ps.snapLines,u);return __ps.snapLines===__ns?null:{snapLines:__ns}}),ip({`,
    'prod-index:snapLines-create'
  );
  code = replaceExactOnce(
    code,
    `s+=f.x,c+=f.y,this.setState({snapLines:b})}if(DE(`,
    `s+=f.x,c+=f.y,this.setState(__ps=>{let __ns=Yn(__ps.snapLines,b);return __ps.snapLines===__ns?null:{snapLines:__ns}})}if(DE(`,
    'prod-index:snapLines-resize'
  );
  code = replaceExactOnce(
    code,
    `if(this.setState({snapLines:w}),this.state.editingFrame||FE(`,
    `if(this.setState(__ps=>{let __ns=Yn(__ps.snapLines,w);return __ps.snapLines===__ns?null:{snapLines:__ns}}),this.state.editingFrame||FE(`,
    'prod-index:snapLines-drag'
  );
  appliedPatches.push('prod-index:snapLines-stable');

  // 7. LayerUI + MobileMenu (Qw / Q_ / A1 / e5): sync MobileMenu flags + defer cold SelectedShapeActions + strip transient props + freeze across all 6+ gesture modes + zoom-skip
  code = replaceExactOnce(
    code,
    `return ir(IL,{children:[c(),!e.viewModeEnabled&&e.openDialog?.name!=="elementLinkSelector"&&x(),dt("div",{className:"App-bottom-bar",style:{marginBottom:Oo+Eo*2,marginLeft:Oo+Eo*2,marginRight:Oo+Eo*2},children:ir(Qe,{padding:0,children:[e.openMenu==="shape"&&!e.viewModeEnabled&&e.openDialog?.name!=="elementLinkSelector"&&fi(e,o)?dt(Nr,{className:"App-mobile-menu",heading:"selectedShapeActions",`,
    `let __mm=Boolean(e.openMenu==="shape"&&!e.viewModeEnabled&&e.openDialog?.name!=="elementLinkSelector"&&fi(e,o));u&&(u._hidesignShapeActionsDeferred=!1,u._hidesignShapeActionsMounted=__mm);return ir(IL,{children:[c(),!e.viewModeEnabled&&e.openDialog?.name!=="elementLinkSelector"&&x(),dt("div",{className:"App-bottom-bar",style:{marginBottom:Oo+Eo*2,marginLeft:Oo+Eo*2,marginRight:Oo+Eo*2},children:ir(Qe,{padding:0,children:[__mm?dt(Nr,{className:"App-mobile-menu",heading:"selectedShapeActions",`,
    'prod-index:mobileMenu-sync-shapeActions-flags'
  );
  code = replaceExactOnce(
    code,
    `G=()=>{let O=fi(o,n),j=o.stats.open&&!o.zenModeEnabled&&!o.viewModeEnabled&&o.openDialog?.name!=="elementLinkSelector";`,
    `G=()=>{let __rs=Boolean(fi(o,n)),__df=Boolean(__rs&&!b?._hidesignShapeActionsMounted&&(o.cursorButton==="down"||o.draggingElement||o.newElement&&!o.multiElement||o.resizingElement||o.selectionElement||o.selectedElementsAreBeingDragged||o.isResizing||o.isRotating||o.isCropping||o.selectedLinearElement?.isDragging||o.cursorButton==="down"&&o.selectedLinearElement?.elbowed&&o.selectedLinearElement?.pointerDownState?.segmentMidpoint?.index!=null||o.editingLinearElement?.isDragging)),O=__rs&&!__df,j=o.stats.open&&!o.zenModeEnabled&&!o.viewModeEnabled&&o.openDialog?.name!=="elementLinkSelector";b&&(b._hidesignShapeActionsDeferred=__df,b._hidesignShapeActionsMounted=O);`,
    'prod-index:layerUI-defer-shapeActions'
  );
  code = replaceExactOnce(
    code,
    `A1=e=>{let{suggestedBindings:o,startBoundElement:t,cursorButton:r,scrollX:n,scrollY:i,...a}=e;return a},e5=(e,o)=>{if(e.children!==o.children)return!1;let{canvas:t,appState:r,...n}=e,{canvas:i,appState:a,...l}=o;return rt(A1(r),A1(a),{selectedElementIds:rt,selectedGroupIds:rt})&&rt(n,l)},`,
    `A1=e=>{let{suggestedBindings:o,startBoundElement:t,cursorButton:r,scrollX:n,scrollY:i,snapLines:__sl,originSnapOffset:__os,frameToHighlight:__fh,elementsToHighlight:__eh,selectedElementsAreBeingDragged:__sd,selectionElement:__se,previousSelectedElementIds:__ps,shouldCacheIgnoreZoom:__sc,lastPointerDownWith:__lp,newElement:__ne,isCropping:__ic,...a}=e;return a},e5=(e,o)=>{if(e.children!==o.children)return!1;let{canvas:t,appState:r,...n}=e,{canvas:i,appState:a,...l}=o,__ng=Boolean(a.draggingElement||a.newElement&&!a.multiElement||a.resizingElement||a.selectionElement||a.selectedElementsAreBeingDragged||a.isResizing||a.isRotating||a.isCropping||a.selectedLinearElement?.isDragging||a.cursorButton==="down"&&a.selectedLinearElement?.elbowed&&a.selectedLinearElement?.pointerDownState?.segmentMidpoint?.index!=null||a.editingLinearElement?.isDragging);if(__ng&&!a.stats?.open&&r.viewModeEnabled===a.viewModeEnabled&&r.zenModeEnabled===a.zenModeEnabled&&r.openMenu===a.openMenu&&r.openDialog===a.openDialog&&r.contextMenu===a.contextMenu&&r.theme===a.theme&&r.editingTextElement===a.editingTextElement&&r.activeTool?.type===a.activeTool?.type&&r.activeTool?.locked===a.activeTool?.locked)return o.app&&(o.app._hidesignLayerUiFrozen=!0),!0;if(o.app?._hidesignLayerUiFrozen&&!(o.app._hidesignShapeActionsDeferred&&a.cursorButton==="down"))return o.app._hidesignLayerUiFrozen=!1,o.app._hidesignLayerUiZoomSkipped=!1,!1;if(o.app?._hidesignShapeActionsDeferred&&a.cursorButton!=="down"&&!__ng)return o.app._hidesignLayerUiFrozen=!1,o.app._hidesignLayerUiZoomSkipped=!1,!1;let __sz=Boolean(a.shouldCacheIgnoreZoom&&o.app?._skipLayerUiZoom!==!1);if(!__sz&&!a.shouldCacheIgnoreZoom&&o.app?._hidesignLayerUiZoomSkipped)return o.app._hidesignLayerUiZoomSkipped=!1,o.app._hidesignLayerUiFrozen=!1,!1;let __eq=rt(A1(r),A1(a),{selectedElementIds:rt,selectedGroupIds:rt,...__sz?{zoom:()=>!0}:null})&&rt(n,l);if(__sz&&__eq&&o.app&&r.zoom?.value!==a.zoom?.value)o.app._hidesignLayerUiZoomSkipped=!0;else!__eq&&o.app&&(o.app._hidesignLayerUiZoomSkipped=!1);return!__eq&&o.app&&(o.app._hidesignLayerUiFrozen=!1),__eq},`,
    'prod-index:layerUI-zoom-and-drag-freeze'
  );
  appliedPatches.push('prod-index:layerUI-zoom-and-drag-freeze');

  // 8. handleCanvasPanUsingWheelOrSpaceDrag: functional no-op cursorButton: "up" + bind window pointercancel so cancelled touch pan never strands isPanning
  code = replaceExactOnce(
    code,
    `cl=null,ll=!1,Mn||(this.state.viewModeEnabled?Te(this.interactiveCanvas,we.GRAB):go(this.interactiveCanvas,this.state)),this.setState({cursorButton:"up"}),this.savePointer(t.clientX,t.clientY,"up"),window.removeEventListener("pointermove",l),window.removeEventListener("pointerup",s),window.removeEventListener("blur",s),l.flush()});return window.addEventListener("blur",s),window.addEventListener("pointermove",l,{passive:!0}),window.addEventListener("pointerup",s),!0`,
    `cl=null,ll=!1,Mn||(this.state.viewModeEnabled?Te(this.interactiveCanvas,we.GRAB):go(this.interactiveCanvas,this.state)),this.setState(__ps=>__ps.cursorButton==="up"?null:{cursorButton:"up"}),this.savePointer(t.clientX,t.clientY,"up"),window.removeEventListener("pointermove",l),window.removeEventListener("pointerup",s),window.removeEventListener("pointercancel",s),window.removeEventListener("blur",s),l.flush()});return window.addEventListener("blur",s),window.addEventListener("pointermove",l,{passive:!0}),window.addEventListener("pointerup",s),window.addEventListener("pointercancel",s),!0`,
    'prod-index:pan-cursorButton-noop'
  );
  appliedPatches.push('prod-index:pan-cursorButton-noop');

  // 9. actionZoomIn (pc) / actionZoomOut (uc) / actionResetZoom (gc):
  //    - pc / uc: set shouldCacheIgnoreZoom: true + app._skipLayerUiZoom = false + call app.resetShouldCacheIgnoreZoomDebounced()
  //    - gc: cancel zoom debounce & explicitly clear shouldCacheIgnoreZoom: false so reset snaps crisp & updates badge immediately
  code = replaceExactOnce(
    code,
    `pc=D({name:"zoomIn",label:"buttons.zoomIn",viewMode:!0,icon:am,trackEvent:{category:"canvas"},perform:(e,o,t,r)=>({appState:{...o,...Qo({viewportX:o.width/2+o.offsetLeft,viewportY:o.height/2+o.offsetTop,nextZoom:Ao(o.zoom.value+Fn)},o),userToFollow:null},captureUpdate:L.EVENTUALLY}),`,
    `pc=D({name:"zoomIn",label:"buttons.zoomIn",viewMode:!0,icon:am,trackEvent:{category:"canvas"},perform:(e,o,t,r)=>{let __nz=Ao(o.zoom.value+Fn),__dz=__nz!==o.zoom.value&&typeof r?.resetShouldCacheIgnoreZoomDebounced=="function";return __dz&&(r._skipLayerUiZoom=!1,r._pendingZoomToken=(r._pendingZoomToken||0)+1,r._pendingZoomValue=null,r.resetShouldCacheIgnoreZoomDebounced()),{appState:{...o,...Qo({viewportX:o.width/2+o.offsetLeft,viewportY:o.height/2+o.offsetTop,nextZoom:__nz},o),userToFollow:null,...__dz?{shouldCacheIgnoreZoom:!0}:null},captureUpdate:L.EVENTUALLY}},`,
    'prod-index:actionZoomIn-cache-ignore'
  );
  code = replaceExactOnce(
    code,
    `uc=D({name:"zoomOut",label:"buttons.zoomOut",icon:lm,viewMode:!0,trackEvent:{category:"canvas"},perform:(e,o,t,r)=>({appState:{...o,...Qo({viewportX:o.width/2+o.offsetLeft,viewportY:o.height/2+o.offsetTop,nextZoom:Ao(o.zoom.value-Fn)},o),userToFollow:null},captureUpdate:L.EVENTUALLY}),`,
    `uc=D({name:"zoomOut",label:"buttons.zoomOut",icon:lm,viewMode:!0,trackEvent:{category:"canvas"},perform:(e,o,t,r)=>{let __nz=Ao(o.zoom.value-Fn),__dz=__nz!==o.zoom.value&&typeof r?.resetShouldCacheIgnoreZoomDebounced=="function";return __dz&&(r._skipLayerUiZoom=!1,r._pendingZoomToken=(r._pendingZoomToken||0)+1,r._pendingZoomValue=null,r.resetShouldCacheIgnoreZoomDebounced()),{appState:{...o,...Qo({viewportX:o.width/2+o.offsetLeft,viewportY:o.height/2+o.offsetTop,nextZoom:__nz},o),userToFollow:null,...__dz?{shouldCacheIgnoreZoom:!0}:null},captureUpdate:L.EVENTUALLY}},`,
    'prod-index:actionZoomOut-cache-ignore'
  );
  code = replaceExactOnce(
    code,
    `gc=D({name:"resetZoom",label:"buttons.resetZoom",icon:kf,viewMode:!0,trackEvent:{category:"canvas"},perform:(e,o,t,r)=>({appState:{...o,...Qo({viewportX:o.width/2+o.offsetLeft,viewportY:o.height/2+o.offsetTop,nextZoom:Ao(1)},o),userToFollow:null},captureUpdate:L.EVENTUALLY}),`,
    `gc=D({name:"resetZoom",label:"buttons.resetZoom",icon:kf,viewMode:!0,trackEvent:{category:"canvas"},perform:(e,o,t,r)=>(r&&(r.resetShouldCacheIgnoreZoomDebounced?.cancel?.(),r._skipLayerUiZoom=!0,r._pendingZoomToken=(r._pendingZoomToken||0)+1,r._pendingZoomValue=null),{appState:{...o,...Qo({viewportX:o.width/2+o.offsetLeft,viewportY:o.height/2+o.offsetTop,nextZoom:Ao(1)},o),userToFollow:null,shouldCacheIgnoreZoom:!1},captureUpdate:L.EVENTUALLY}),`,
    'prod-index:actionResetZoom-cache-clear'
  );
  appliedPatches.push('prod-index:actionZoom-cache-ignore');

  // 10. Neutralize toggleOverscrollBehavior DOM style mutation on <html>
  code = replaceExactOnce(
    code,
    `toggleOverscrollBehavior(t){document.documentElement.style.overscrollBehaviorX=t.type==="pointerenter"?"none":"auto"}`,
    `toggleOverscrollBehavior(){}`,
    'prod-index:overscroll-toggle-noop'
  );
  code = replaceExactOnce(
    code,
    `,Ur=0,document.documentElement.style.overscrollBehaviorX=""}`,
    `,Ur=0}`,
    'prod-index:overscroll-unmount-noop'
  );
  appliedPatches.push('prod-index:overscroll-neutralize');

  // 11. Expose collision-free monotonic sceneNonce on Excalidraw imperative API
  code = replaceExactOnce(
    code,
    `getSceneElementsIncludingDeleted:this.getSceneElementsIncludingDeleted,`,
    `getSceneElementsIncludingDeleted:this.getSceneElementsIncludingDeleted,getSceneNonce:()=>this.scene.getSceneNonce(),`,
    'prod-index:imperative-getSceneNonce'
  );
  appliedPatches.push('prod-index:imperative-getSceneNonce');

  // 12. Drag/resize/nudge hot-path stabilization (suggestedBindings, elementsToHighlight, selectedElementsAreBeingDragged, maybeCacheVisibleGaps, renderInteractiveScene)
  code = replaceExactOnce(
    code,
    `this.setState({suggestedBindings:gs(a.filter(p=>p.id!==l?.id||c!==0),this.scene.getNonDeletedElementsMap(),this.state.zoom)}),this.scene.triggerUpdate()`,
    `(()=>{let __nb=gs(a.filter(p=>p.id!==l?.id||c!==0),this.scene.getNonDeletedElementsMap(),this.state.zoom);this.setState(__ps=>{let __sb=Yn(__ps.suggestedBindings,__nb);return __ps.suggestedBindings===__sb?null:{suggestedBindings:__sb}})})(),this.scene.triggerUpdate()`,
    'prod-index:suggestedBindings-nudge'
  );
  code = replaceExactOnce(
    code,
    `this.setState({elementsToHighlight:[...p],suggestedBindings:d}),!0}`,
    `(()=>{let __nh=[...p];this.setState(__ps=>{let __sh=Yn(__ps.elementsToHighlight||[],__nh),__sb=Yn(__ps.suggestedBindings,d);return __ps.elementsToHighlight===__sh&&__ps.suggestedBindings===__sb?null:{elementsToHighlight:__sh,suggestedBindings:__sb}})})(),!0}`,
    'prod-index:suggestedBindings-resize'
  );
  code = replaceExactOnce(
    code,
    `this.setState({selectedElementsAreBeingDragged:!0,selectionElement:null}),(p.length!==1||!ee(p[0]))&&this.setState({suggestedBindings:gs(p,this.scene.getNonDeletedElementsMap(),this.state.zoom)}),`,
    `this.setState(__ps=>__ps.selectedElementsAreBeingDragged===!0&&__ps.selectionElement===null?null:{selectedElementsAreBeingDragged:!0,selectionElement:null}),(p.length!==1||!ee(p[0]))&&(()=>{let __nb=gs(p,this.scene.getNonDeletedElementsMap(),this.state.zoom);this.setState(__ps=>{let __sb=Yn(__ps.suggestedBindings,__nb);return __ps.suggestedBindings===__sb?null:{suggestedBindings:__sb}})})(),`,
    'prod-index:suggestedBindings-drag'
  );
  code = replaceExactOnce(
    code,
    `maybeCacheVisibleGaps(t,r,n=!1){jm({event:t,app:this,selectedElements:r})&&(n||!wr.getVisibleGaps())&&wr.setVisibleGaps(mE(this.scene.getNonDeletedElements(),r,this.state,this.scene.getNonDeletedElementsMap()))}`,
    `maybeCacheVisibleGaps(t,r,n=!1){if(jm({event:t,app:this,selectedElements:r})&&(n||!wr.getVisibleGaps())){if((this.visibleElements?.length??0)>180){wr.setVisibleGaps({horizontalGaps:[],verticalGaps:[]});return}wr.setVisibleGaps(mE(this.scene.getNonDeletedElements(),r,this.state,this.scene.getNonDeletedElementsMap()))}}`,
    'prod-index:visibleGaps-cap'
  );
  code = replaceExactOnce(
    code,
    `if(f){let T=Q(r),E=[];for(let S of o.values()){`,
    `if(f){let T=Q(r),E=[],__sc=l.remoteSelectedElementIds.size===0?r:(()=>{let __o=r.slice();for(let __id of l.remoteSelectedElementIds.keys())if(!T.has(__id)){let __el=o.get(__id);__el&&__o.push(__el)}return __o})();for(let S of __sc){`,
    'prod-index:interactive-selection-fastpath'
  );
  code = replaceExactOnce(
    code,
    `u?.lastUncommittedPoint!=null?this.maybeSuggestBindingAtCursor(a,u.elbowed):_n(()=>{this.setState({suggestedBindings:[]})})}`,
    `u?.lastUncommittedPoint!=null?this.maybeSuggestBindingAtCursor(a,u.elbowed):this.state.suggestedBindings.length>0&&_n(()=>{this.setState(__ps=>__ps.suggestedBindings.length===0?null:{suggestedBindings:[]})})}`,
    'prod-index:suggestedBindings-linear-flushSync'
  );
  code = replaceExactOnce(
    code,
    `C(this,"maybeSuggestBindingAtCursor",(t,r)=>{let n=Er(t,this.scene.getNonDeletedElements(),this.scene.getNonDeletedElementsMap(),this.state.zoom,!1,r);this.setState({suggestedBindings:n!=null?[n]:[]})});`,
    `C(this,"maybeSuggestBindingAtCursor",(t,r)=>{let n=Er(t,this.scene.getNonDeletedElements(),this.scene.getNonDeletedElementsMap(),this.state.zoom,!1,r),__nb=n!=null?[n]:[];this.setState(__ps=>{let __sb=Yn(__ps.suggestedBindings,__nb);return __ps.suggestedBindings===__sb?null:{suggestedBindings:__sb}})});`,
    'prod-index:suggestedBindings-cursor'
  );
  code = replaceExactOnce(
    code,
    `this.setState({suggestedBindings:i})});C(this,"handleInteractiveCanvasRef",`,
    `this.setState(__ps=>{let __sb=Yn(__ps.suggestedBindings,i);return __ps.suggestedBindings===__sb?null:{suggestedBindings:__sb}})});C(this,"handleInteractiveCanvasRef",`,
    'prod-index:suggestedBindings-linear-coords'
  );
  code = replaceExactOnce(
    code,
    `(this.state.activeTool.type===kt.frame||this.state.activeTool.type===kt.magicframe)&&this.setState({elementsToHighlight:di(this.scene.getNonDeletedElements(),l,this.state,this.scene.getNonDeletedElementsMap())})});C(this,"maybeHandleCrop",`,
    `(this.state.activeTool.type===kt.frame||this.state.activeTool.type===kt.magicframe)&&(()=>{let __nh=di(this.scene.getNonDeletedElements(),l,this.state,this.scene.getNonDeletedElementsMap());this.setState(__ps=>{let __sh=Yn(__ps.elementsToHighlight||[],__nh);return __ps.elementsToHighlight===__sh?null:{elementsToHighlight:__sh}})})()});C(this,"maybeHandleCrop",`,
    'prod-index:elementsToHighlight-frame-create'
  );
  appliedPatches.push('prod-index:drag-resize-hotpath-stabilize');

  // 13. Touch & iPad 60/120Hz smooth interaction pipeline:
  //     - single-rAF coalesced 2-finger pinch-zoom & pan with zero-drift prevCenter anchor math, penMode lock-zoom, _skipLayerUiZoom, and early return
  //     - clean up pending _touchPinchRafId in removePointer / onTouchEnd
  //     - deduplicate empty-selection setState({}) & race-free selection stash/restore across onTouchStart/onTouchEnd
  //     - initialize this.device.isTouchScreen = true on primary touch devices (pointer:coarse or iPadOS/iOS/Android)
  //     - gate onResize ShapeCache wipe behind actual window.devicePixelRatio change
  //     - neutralize unused maybeOpenContextMenuAfterPointerDownOnTouchDevices timer
  code = replaceExactOnce(
    code,
    `C(this,"device",fT);`,
    `C(this,"device",(()=>{if(typeof window=="undefined")return fT;if(typeof window.matchMedia=="function"&&window.matchMedia("(pointer: coarse)").matches)return{...fT,isTouchScreen:!0};let __u=typeof navigator!="undefined"?navigator.userAgent||"":"",__mt=typeof navigator!="undefined"?navigator.maxTouchPoints||0:0;return/iPad|iPhone|iPod|Android/i.test(__u)||/Macintosh/i.test(__u)&&__mt>1?{...fT,isTouchScreen:!0}:fT})());`,
    'prod-index:device-primary-touch-init'
  );
  code = replaceExactOnce(
    code,
    `C(this,"onResize",Fe(()=>{this.scene.getElementsIncludingDeleted().forEach(t=>fr.delete(t)),this.refreshViewportBreakpoints(),this.updateDOMRect(),Qi||this.refreshEditorBreakpoints(),this.setState({})}));`,
    `C(this,"_lastDevicePixelRatio",typeof window!="undefined"?window.devicePixelRatio:1);C(this,"onResize",Fe(()=>{let __dp=typeof window!="undefined"?window.devicePixelRatio:1;__dp!==this._lastDevicePixelRatio&&(this._lastDevicePixelRatio=__dp,this.scene.getElementsIncludingDeleted().forEach(t=>fr.delete(t))),this.refreshViewportBreakpoints(),this.updateDOMRect(),Qi||this.refreshEditorBreakpoints(),this.setState({})}));`,
    'prod-index:onResize-dpr-guard'
  );
  code = replaceExactOnce(
    code,
    `C(this,"onTouchStart",t=>{if(ch&&t.preventDefault(),!al){al=!0,clearTimeout(Mg),Mg=window.setTimeout(e.resetTapTwice,Eh);return}if(al&&t.touches.length===1){let r=t.touches[0];this.handleCanvasDoubleClick({clientX:r.clientX,clientY:r.clientY}),al=!1,clearTimeout(Mg)}t.touches.length===2&&this.setState({selectedElementIds:Ee({},this.state),activeEmbeddable:null})});C(this,"onTouchEnd",t=>{this.resetContextMenuTimer(),t.touches.length>0?this.setState({previousSelectedElementIds:{},selectedElementIds:Ee(this.state.previousSelectedElementIds,this.state)}):fe.pointers.clear()});`,
    `C(this,"onTouchStart",t=>{if(ch&&t.preventDefault(),!al){al=!0,clearTimeout(Mg),Mg=window.setTimeout(e.resetTapTwice,Eh),t.touches.length===2&&this._stashMultiTouchSelection();return}if(al&&t.touches.length===1){let r=t.touches[0];this.handleCanvasDoubleClick({clientX:r.clientX,clientY:r.clientY}),al=!1,clearTimeout(Mg)}t.touches.length===2&&this._stashMultiTouchSelection()});C(this,"onTouchEnd",t=>{this.resetContextMenuTimer(),t.touches.length>0?this._restoreMultiTouchSelection():(this._preMultiTouchSelectedIds=void 0,this._restoreMultiTouchSelection(),this._touchPinchRafId!=null&&(cancelAnimationFrame(this._touchPinchRafId),this._touchPinchRafId=null),fe.pointers.clear(),this.state?.cursorButton==="down"&&!ll&&!Dg&&!this.missingPointerEventCleanupEmitter?.subscribers?.length&&this.setState?.(__ps=>__ps.cursorButton==="down"?{cursorButton:"up"}:null))});`,
    'prod-index:onTouch-selection-guard'
  );
  code = replaceExactOnce(
    code,
    `C(this,"handleInteractiveCanvasRef",t=>{t!==null?(this.interactiveCanvas=t,this.interactiveCanvas.addEventListener("touchstart",this.onTouchStart,{passive:!1}),this.interactiveCanvas.addEventListener("touchend",this.onTouchEnd)):(this.interactiveCanvas?.removeEventListener("touchstart",this.onTouchStart),this.interactiveCanvas?.removeEventListener("touchend",this.onTouchEnd))});`,
    `C(this,"handleInteractiveCanvasRef",t=>{t!==null?(this.interactiveCanvas=t,this.interactiveCanvas.addEventListener("touchstart",this.onTouchStart,{passive:!1}),this.interactiveCanvas.addEventListener("touchend",this.onTouchEnd),this.interactiveCanvas.addEventListener("touchcancel",this.onTouchEnd)):(this.interactiveCanvas?.removeEventListener("touchstart",this.onTouchStart),this.interactiveCanvas?.removeEventListener("touchend",this.onTouchEnd),this.interactiveCanvas?.removeEventListener("touchcancel",this.onTouchEnd))});`,
    'prod-index:interactiveCanvas-touchcancel'
  );
  code = replaceExactOnce(
    code,
    `this.state.snapLines&&this.setAppState({snapLines:[]}),this.updateGestureOnPointerDown(t),`,
    `this.state.snapLines.length&&this.setAppState({snapLines:[]}),this.updateGestureOnPointerDown(t),`,
    'prod-index:pointerDown-snapLines-noop'
  );
  code = replaceExactOnce(
    code,
    `ll||(this.lastPointerDownEvent=t,this.handleCanvasPanUsingWheelOrSpaceDrag(t)))return;`,
    `ll||(this.lastPointerDownEvent=t,this.handleCanvasPanUsingWheelOrSpaceDrag(t))||fe.pointers.size>1)return;`,
    'prod-index:pointerDown-multitouch-no-stranded-cursorButton'
  );
  code = replaceExactOnce(
    code,
    `updateGestureOnPointerDown(t){fe.pointers.set(t.pointerId,{x:t.clientX,y:t.clientY}),`,
    `updateGestureOnPointerDown(t){fe.pointers.size===0&&!this._multiTouchGestureActive&&(this._preMultiTouchSelectedIds=this.state.selectedElementIds),fe.pointers.set(t.pointerId,{x:t.clientX,y:t.clientY}),`,
    'prod-index:updateGestureOnPointerDown-preSelection'
  );
  code = replaceExactOnce(
    code,
    `C(this,"removePointer",t=>{Ur&&this.resetContextMenuTimer(),fe.pointers.delete(t.pointerId)});`,
    `C(this,"removePointer",t=>{Ur&&this.resetContextMenuTimer(),fe.pointers.delete(t.pointerId),fe.pointers.size!==2&&this._touchPinchRafId!=null&&(cancelAnimationFrame(this._touchPinchRafId),this._touchPinchRafId=null),fe.pointers.size===2&&this.state?.zoom?.value?(fe.lastCenter=Ou(fe.pointers),fe.initialScale=this.state.zoom.value,fe.initialDistance=Fu(Array.from(fe.pointers.values()))):fe.pointers.size===0&&(this._preMultiTouchSelectedIds=void 0,t?.type==="pointercancel"&&this.maybeCleanupAfterMissingPointerUp?.(t),this._multiTouchGestureActive&&this._restoreMultiTouchSelection?.(),this.state?.cursorButton==="down"&&!ll&&!Dg&&!this.missingPointerEventCleanupEmitter?.subscribers?.length&&this.setState?.(__ps=>__ps.cursorButton==="down"?{cursorButton:"up"}:null))});`,
    'prod-index:removePointer-cancel-pinch-raf'
  );
  code = replaceExactOnce(
    code,
    `C(this,"handleCanvasPointerMove",t=>{this.savePointer(t.clientX,t.clientY,this.state.cursorButton),this.lastPointerMoveEvent=t.nativeEvent,fe.pointers.has(t.pointerId)&&fe.pointers.set(t.pointerId,{x:t.clientX,y:t.clientY});let r=fe.initialScale;if(fe.pointers.size===2&&fe.lastCenter&&r&&fe.initialDistance){let u=Ou(fe.pointers),h=u.x-fe.lastCenter.x,f=u.y-fe.lastCenter.y;fe.lastCenter=u;let b=Fu(Array.from(fe.pointers.values())),x=this.state.activeTool.type==="freedraw"&&this.state.penMode?1:b/fe.initialDistance,T=x?Ao(r*x):this.state.zoom.value;this.setState(E=>{let w=Qo({viewportX:u.x,viewportY:u.y,nextZoom:T},E);this.translateCanvas({zoom:w.zoom,scrollX:w.scrollX+2*(h/T),scrollY:w.scrollY+2*(f/T),shouldCacheIgnoreZoom:!0})}),this.resetShouldCacheIgnoreZoomDebounced()}else fe.lastCenter=fe.initialDistance=fe.initialScale=null;`,
    `C(this,"_touchPinchRafId",null);C(this,"_flushTouchPinch",()=>{this._touchPinchRafId=null;let r=fe.initialScale;if(this.unmounted||fe.pointers.size!==2||!fe.lastCenter||!r||!fe.initialDistance)return;let __pc=fe.lastCenter,u=Ou(fe.pointers);fe.lastCenter=u;let b=Fu(Array.from(fe.pointers.values())),x=this.state.activeTool?.type==="freedraw"&&Boolean(this.state.penMode)?1:b/fe.initialDistance;this._pendingZoomToken=(this._pendingZoomToken||0)+1,this._pendingZoomValue=null,this._skipLayerUiZoom=!0,__hidesignFlushInRaf(()=>{this.translateCanvas(E=>{let T=x?Ao(r*x):E.zoom.value,w=Qo({viewportX:__pc.x,viewportY:__pc.y,nextZoom:T},E);return{zoom:w.zoom,scrollX:w.scrollX+(u.x-__pc.x)/T,scrollY:w.scrollY+(u.y-__pc.y)/T,shouldCacheIgnoreZoom:!0}}),this.resetShouldCacheIgnoreZoomDebounced()})});C(this,"handleCanvasPointerMove",t=>{this.savePointer(t.clientX,t.clientY,this.state.cursorButton),this.lastPointerMoveEvent=t.nativeEvent,fe.pointers.has(t.pointerId)&&fe.pointers.set(t.pointerId,{x:t.clientX,y:t.clientY});let r=fe.initialScale;if(fe.pointers.size===2&&fe.lastCenter&&r&&fe.initialDistance){if(typeof window=="undefined"||typeof window.requestAnimationFrame!="function"){this._flushTouchPinch();return}this._touchPinchRafId==null&&(this._touchPinchRafId=window.requestAnimationFrame(this._flushTouchPinch));return}else{if(this._touchPinchRafId!=null&&(cancelAnimationFrame(this._touchPinchRafId),this._touchPinchRafId=null),fe.lastCenter=fe.initialDistance=fe.initialScale=null,fe.pointers.size>=2)return}`,
    'prod-index:touch-pinch-raf-zero-drift'
  );
  code = replaceExactOnce(
    code,
    `C(this,"maybeOpenContextMenuAfterPointerDownOnTouchDevices",t=>{t.pointerType==="touch"&&(sl=!1,Ur?sl=!0:Ur=window.setTimeout(()=>{Ur=0,sl||this.handleCanvasContextMenu(t)},yh))});`,
    `C(this,"maybeOpenContextMenuAfterPointerDownOnTouchDevices",()=>{});`,
    'prod-index:touch-contextmenu-timer-noop'
  );
  appliedPatches.push('prod-index:touch-pinch-and-ipad-smoothness');

  return { code, appliedPatches };
}

function patchExcalidrawSource(source, resourcePath) {
  const kind = classifyExcalidrawResource(resourcePath);
  if (!kind) {
    throw new Error(
      `[excalidraw-perf-loader] Unexpected resourcePath "${resourcePath}" matched by loader rule.`
    );
  }
  switch (kind) {
    case TARGET_FILES.DEV_CHUNK:
      return patchDevChunk(source);
    case TARGET_FILES.PROD_CHUNK:
      return patchProdChunk(source);
    case TARGET_FILES.DEV_INDEX:
      return patchDevIndex(source);
    case TARGET_FILES.PROD_INDEX:
      return patchProdIndex(source);
    default:
      throw new Error(`[excalidraw-perf-loader] Unhandled target kind "${kind}".`);
  }
}

module.exports = {
  EXPECTED_EXCALIDRAW_VERSION,
  TARGET_FILES,
  classifyExcalidrawResource,
  countOccurrences,
  replaceExactOnce,
  patchExcalidrawSource,
};
