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
 *     1. `throttleRAF`: read & clear latest `lastArgs` inside rAF callback; remove `lastArgsTrailing` multi-frame chaining.
 *     2. `generateElementCanvas`: lazy-allocate `boundTextCanvas` only for labeled arrows + record relative punch-hole geometry.
 *     3. `generateElementWithCanvas`: gate `boundTextElementVersion` cache invalidation to arrows + pure-translation punch-hole check.
 *     4. `renderElement` (`freedraw`): honor dedicated `renderConfig.directDrawFreedraw` flag (NOT `isExporting`).
 *     5. `Scene.replaceAllElements`: immutable WeakMap cache migration (`ShapeCache.cache`, `elementWithCanvasCache`, `pathsCache`)
 *        for pure-translation remote JSON updates without mutating `prevElement` (preserving `Store.filterUncomittedElements` Undo/Redo).
 *
 *   - dist/dev/index.js & dist/prod/index.js
 *     1. `_renderNewElementScene`: direct-draw freedraw via a `NewElementCanvas`-bound `rough.canvas(canvas)` + `directDrawFreedraw: true`,
 *        and fix the missing `context.restore()` save-stack leak.
 *     2. `handleWheel` + `componentWillUnmount` + Safari `onGestureStart`/`onGestureChange`/`onGestureEnd`:
 *        unified viewport rAF scheduler coalescing wheel pan, wheel pinch-zoom, and Safari trackpad pinch-zoom into ONE
 *        `__hidesignFlushInRaf(() => this.translateCanvas(...))` commit per VSync while keeping `event.preventDefault()` synchronous,
 *        tracking Safari's desktop pinch baseline on `_safariGestureInitialScale` (immune to stray `pointermove` clearing `gesture.initialScale`),
 *        enabling `shouldCacheIgnoreZoom: true` + `resetShouldCacheIgnoreZoomDebounced()`, flushing final pending gesture scale on `onGestureEnd`,
 *        and cleaning up rAF + gesture fields in `componentWillUnmount`.
 *     3. `App.render`: include `"theme--dark": this.state.theme === THEME.DARK` in container `clsx` so DOM class updates before child effects.
 *     4. `InteractiveCanvas`: cache `--color-selection` keyed on `[props.appState.theme, props.containerRef?.current]`.
 *     5. `LaserTrails` + `App.componentDidUpdate`: event-driven collab trail updates (0Hz idle rAF), fix last-collaborator cleanup guard,
 *        and stop/clear `collabTrails` in `LaserTrails.stop()`.
 *     6. `App` snapLines (create / resize / drag): stabilize all 3 `setState({ snapLines })` sites via `updateStable`.
 *     7. `LayerUI` `areEqual2`: skip `zoom` comparison while `prevAppState.shouldCacheIgnoreZoom && nextAppState.shouldCacheIgnoreZoom`
 *        for continuous trackpad/touch pinch gestures (`_skipLayerUiZoom !== false`), while still updating zoom display immediately on
 *        discrete keyboard (`Cmd+`/`Cmd-`), toolbar (`+`/`-`), and reset-zoom (`Cmd+0`) actions.
 *     8. `handleCanvasPanUsingWheelOrSpaceDrag`: sync `cursorButton: "down"` on pan start to match teardown's `cursorButton: "up"`.
 *     9. `actionZoomIn` / `actionZoomOut` / `actionResetZoom` + `onBlur`: set `shouldCacheIgnoreZoom: true` +
 *        `app.resetShouldCacheIgnoreZoomDebounced()` for smooth keyboard (`Cmd+`/`Cmd-`) and toolbar (`+`/`-`) zooming with immediate
 *        toolbar zoom display updates and crisp re-rasterization 300ms after stopping; cancel debounce & reset `shouldCacheIgnoreZoom: false`
 *        in `actionResetZoom` (`Cmd+0`/badge click); reset in-flight Safari gesture fields on `onBlur` so dropped `gestureend` cannot leak.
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
      isSafariWebKit = Boolean(
        ua &&
        /AppleWebKit/i.test(ua) &&
        !/Chrome|Chromium|CriOS|Edg|OPR|FxiOS|Firefox/i.test(ua) &&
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

  return { code, appliedPatches };
}

function patchProdChunk(source) {
  let code = source;
  const appliedPatches = [];

  // 1. throttleRAF (pd): latest-args rAF + Safari/WebKit 120Hz ProMotion micro-throttling
  code = replaceExactOnce(
    code,
    `pd=(e,t)=>{let n=null,r=null,o=null,i=s=>{n=window.requestAnimationFrame(()=>{n=null,e(...s),r=null,o&&(r=o,o=null,i(r))})},a=(...s)=>{if(M.MODE==="test"){e(...s);return}r=s,n===null?i(r):t?.trailing&&(o=s)};return a.flush=()=>{n!==null&&(cancelAnimationFrame(n),n=null),r&&(e(...o||r),r=o=null)},a.cancel=()=>{r=o=null,n!==null&&(cancelAnimationFrame(n),n=null)},a}`,
    `pd=(e,t)=>{let n=null,__st=null,r=null,__sw=null,__ls=-100,__le=-100,__rs=s=>{__ls=performance.now();try{e(...s)}finally{__le=performance.now()}},i=()=>{n=window.requestAnimationFrame(()=>{n=null;let s=r;r=null,s&&e(...s)})},a=(...s)=>{if(M.MODE==="test"){e(...s);return}if(__sw===null){let __u=typeof navigator!="undefined"?navigator.userAgent||"":"";__sw=Boolean(__u&&/AppleWebKit/i.test(__u)&&!/Chrome|Chromium|CriOS|Edg|OPR|FxiOS|Firefox/i.test(__u)&&typeof performance!="undefined"&&typeof performance.now=="function"&&typeof window!="undefined"&&typeof window.setTimeout=="function")}if(__sw){let __nw=performance.now();if(__nw-__ls>=7.5&&__nw-__le>=2){__st!==null&&(window.clearTimeout(__st),__st=null),r=null,__rs(s);return}r=s,__st===null&&(__st=window.setTimeout(()=>{__st=null;let __p=r;r=null,__p&&__rs(__p)},Math.max(1,Math.ceil(Math.max(7.8-(__nw-__ls),2-(__nw-__le))))));return}r=s,n===null&&i()};return a.flush=()=>{if(__st!==null&&(window.clearTimeout(__st),__st=null),n!==null&&(cancelAnimationFrame(n),n=null),r){let s=r;r=null,__sw?__rs(s):e(...s)}},a.cancel=()=>{r=null,__st!==null&&(window.clearTimeout(__st),__st=null),n!==null&&(cancelAnimationFrame(n),n=null)},a}`,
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
        this._isSafariWebKit = Boolean(
          ua && /AppleWebKit/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|FxiOS|Firefox/i.test(ua) && typeof performance !== "undefined" && typeof performance.now === "function" && typeof window.setTimeout === "function"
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
        this.setState({
          selectedElementIds: makeNextSelectedElementIds({}, this.state),
          activeEmbeddable: null
        });
        this._safariGestureInitialScale = null;
        this._gesturePendingScale = null;
        gesture.initialScale = this.state.zoom.value;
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
      if (this.isTouchScreenMultiTouchGesture()) {
        this.setState({
          previousSelectedElementIds: {},
          selectedElementIds: makeNextSelectedElementIds(
            this.state.previousSelectedElementIds,
            this.state
          )
        });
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
      this.maybeCleanupAfterMissingPointerUp?.(null);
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

  // 7. LayerUI:
  //    - strip snapLines, originSnapOffset, frameToHighlight, selectedElementsAreBeingDragged, selectionElement in stripIrrelevantAppStateProps
  //    - defer cold SelectedShapeActions (242 DOM nodes) mount on pointerdown while pointer is held down, revealing cleanly on pointerup
  //    - freeze areEqual2 during active drag/resize/rotate/marquee selection AND skip zoom comparison during continuous pinch gestures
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
      __rawShowShapeActions && !app?._hidesignShapeActionsMounted && (appState.cursorButton === "down" || appState.draggingElement || appState.resizingElement || appState.selectionElement || appState.selectedElementsAreBeingDragged)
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
  if ((nextAppState.draggingElement || nextAppState.resizingElement || nextAppState.selectionElement || nextAppState.selectedElementsAreBeingDragged || nextAppState.isResizing || nextAppState.isRotating) && !nextAppState.stats?.open && prevAppState.viewModeEnabled === nextAppState.viewModeEnabled && prevAppState.zenModeEnabled === nextAppState.zenModeEnabled && prevAppState.openMenu === nextAppState.openMenu && prevAppState.openDialog === nextAppState.openDialog && prevAppState.contextMenu === nextAppState.contextMenu && prevAppState.theme === nextAppState.theme && prevAppState.editingTextElement === nextAppState.editingTextElement && prevAppState.activeTool?.type === nextAppState.activeTool?.type && prevAppState.activeTool?.locked === nextAppState.activeTool?.locked) {
    if (nextProps.app) {
      nextProps.app._hidesignLayerUiFrozen = true;
    }
    return true;
  }
  if (nextProps.app?._hidesignLayerUiFrozen) {
    if (!(nextProps.app._hidesignShapeActionsDeferred && nextAppState.cursorButton === "down")) {
      nextProps.app._hidesignLayerUiFrozen = false;
      return false;
    }
  }
  if (nextProps.app?._hidesignShapeActionsDeferred && nextAppState.cursorButton !== "down" && !nextAppState.draggingElement && !nextAppState.resizingElement && !nextAppState.selectionElement && !nextAppState.selectedElementsAreBeingDragged) {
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
      ...prevAppState.shouldCacheIgnoreZoom && nextAppState.shouldCacheIgnoreZoom && nextProps.app?._skipLayerUiZoom !== false ? { zoom: () => true } : null
    }
  ) && isShallowEqual(prev, next);
  if (!__layerUiEqual && nextProps.app) {
    nextProps.app._hidesignLayerUiFrozen = false;
  }
  return __layerUiEqual;
};`,
    'dev-index:layerUI-zoom-and-drag-freeze'
  );
  appliedPatches.push('dev-index:layerUI-zoom-and-drag-freeze');

  // 8. handleCanvasPanUsingWheelOrSpaceDrag: avoid synchronous setState on pan start and make teardown cursorButton: "up" a functional no-op when already "up"
  code = replaceExactOnce(
    code,
    `          this.setState({
            cursorButton: "up"
          });
          this.savePointer(event.clientX, event.clientY, "up");`,
    `          this.setState((prevState) => prevState.cursorButton === "up" ? null : { cursorButton: "up" });
          this.savePointer(event.clientX, event.clientY, "up");`,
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
    `C(this,"_wheelRafId",null);C(this,"_safariWheelTimerId",null);C(this,"_isSafariWebKit",null);C(this,"_lastSafariWheelPanAt",-100);C(this,"_lastSafariWheelEndAt",-100);C(this,"_wheelPanX",0);C(this,"_wheelPanY",0);C(this,"_wheelZoomDeltas",[]);C(this,"_safariGestureInitialScale",null);C(this,"_gesturePendingScale",null);C(this,"_pendingZoomValue",null);C(this,"_pendingZoomToken",0);C(this,"_skipLayerUiZoom",!0);C(this,"_flushPendingWheel",()=>{if(this._wheelRafId=null,this.unmounted||ll){this._wheelPanX=0,this._wheelPanY=0,this._wheelZoomDeltas.length=0,this._gesturePendingScale=null;return}let r=this._wheelPanX,n=this._wheelPanY,i=this._wheelZoomDeltas.length?this._wheelZoomDeltas.splice(0):null,__gs=this._gesturePendingScale,__gi=this._safariGestureInitialScale;this._wheelPanX=0,this._wheelPanY=0,this._gesturePendingScale=null;let __hg=__gs!==null&&Boolean(__gi)&&!this.isTouchScreenMultiTouchGesture?.();if(!i&&!__hg&&!r&&!n)return;__hidesignFlushInRaf(()=>{if(i||__hg){let a=Fn*100;this._skipLayerUiZoom=!0;let __pz=this._pendingZoomValue??this.state.zoom.value;if(i)for(let c=0;c<i.length;c++){let m=i[c],d=Math.sign(m),p=Math.abs(m),u=p>a?a*d:m,f=__pz-u/100;f+=Math.log10(Math.max(1,__pz))*-d*Math.min(1,p/20),__pz=Ao(f)}__hg&&(__pz=Ao(__gi*__gs));let __zt=++this._pendingZoomToken;this._pendingZoomValue=__pz,this.translateCanvas(l=>{this._pendingZoomToken===__zt&&(this._pendingZoomValue=null);let s=l;(r||n)&&(s={...s,scrollX:s.scrollX-r/s.zoom.value,scrollY:s.scrollY-n/s.zoom.value});if(i)for(let c=0;c<i.length;c++){let m=i[c],d=Math.sign(m),p=Math.abs(m),u=p>a?a*d:m,f=s.zoom.value-u/100;f+=Math.log10(Math.max(1,s.zoom.value))*-d*Math.min(1,p/20),s={...s,...Qo({viewportX:this.lastViewportPosition.x,viewportY:this.lastViewportPosition.y,nextZoom:Ao(f)},s),shouldCacheIgnoreZoom:!0}}__hg&&(s={...s,...Qo({viewportX:this.lastViewportPosition.x,viewportY:this.lastViewportPosition.y,nextZoom:Ao(__gi*__gs)},s),shouldCacheIgnoreZoom:!0});return{zoom:s.zoom,scrollX:s.scrollX,scrollY:s.scrollY,shouldCacheIgnoreZoom:!0}}),this.resetShouldCacheIgnoreZoomDebounced()}else(r||n)&&this.translateCanvas(({zoom:a,scrollX:l,scrollY:s})=>({scrollX:l-r/a.value,scrollY:s-n/a.value}))})});C(this,"handleWheel",t=>{if(!(t.target instanceof HTMLCanvasElement||t.target instanceof HTMLTextAreaElement||t.target instanceof HTMLIFrameElement)){t[y.CTRL_OR_CMD]&&t.preventDefault();return}if(t.preventDefault(),ll)return;let{deltaX:r,deltaY:n}=t,__zw=Boolean(t.metaKey||t.ctrlKey);if(__zw)this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this._wheelZoomDeltas.push(n);else if(t.shiftKey)this._wheelPanX+=n||r;else this._wheelPanX+=r,this._wheelPanY+=n;if(typeof window=="undefined"||typeof window.requestAnimationFrame!="function"){this._flushPendingWheel();return}if(this._isSafariWebKit===null){let __u=typeof navigator!="undefined"?navigator.userAgent||"":"";this._isSafariWebKit=Boolean(__u&&/AppleWebKit/i.test(__u)&&!/Chrome|Chromium|CriOS|Edg|OPR|FxiOS|Firefox/i.test(__u)&&typeof performance!="undefined"&&typeof performance.now=="function"&&typeof window.setTimeout=="function")}if(!__zw&&this._isSafariWebKit&&this._safariGestureInitialScale===null&&this._wheelZoomDeltas.length===0&&this._wheelRafId===null){let __nw=performance.now();if(__nw-this._lastSafariWheelPanAt>=6.5&&__nw-this._lastSafariWheelEndAt>=2){this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this._lastSafariWheelPanAt=__nw;try{this._flushPendingWheel()}finally{this._lastSafariWheelEndAt=performance.now()}return}if(this._safariWheelTimerId===null&&typeof window.setTimeout=="function"){let __wm=Math.max(1,Math.ceil(Math.max(7.5-(__nw-this._lastSafariWheelPanAt),2-(__nw-this._lastSafariWheelEndAt))));this._safariWheelTimerId=window.setTimeout(()=>{this._safariWheelTimerId=null,this._lastSafariWheelPanAt=performance.now();try{this._flushPendingWheel()}finally{this._lastSafariWheelEndAt=performance.now()}},__wm)}return}this._wheelRafId===null&&(this._wheelRafId=window.requestAnimationFrame(this._flushPendingWheel))});`,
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
    `this.unmounted=!0,this._wheelRafId!==null&&(cancelAnimationFrame(this._wheelRafId),this._wheelRafId=null),this._wheelPanX=0,this._wheelPanY=0,this._wheelZoomDeltas.length=0,this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this._lastSafariWheelPanAt=-100,this._lastSafariWheelEndAt=-100,this._safariGestureInitialScale!==null&&(fe.initialScale=null),this._safariGestureInitialScale=null,this._gesturePendingScale=null,this._pendingZoomToken+=1,this._pendingZoomValue=null,this._skipLayerUiZoom=!0,this.resetShouldCacheIgnoreZoomDebounced?.cancel?.(),this.removeEventListeners(),`,
    'prod-index:unmount-cancel-wheel-raf'
  );
  appliedPatches.push('prod-index:unmount-cancel-wheel-raf');

  // 2c. Safari trackpad pinch-zoom (onGestureStart / onGestureChange / onGestureEnd + onBlur)
  code = replaceExactOnce(
    code,
    `C(this,"onGestureStart",Fe(t=>{t.preventDefault(),this.isTouchScreenMultiTouchGesture()&&this.setState({selectedElementIds:Ee({},this.state),activeEmbeddable:null}),fe.initialScale=this.state.zoom.value}));C(this,"onGestureChange",Fe(t=>{if(t.preventDefault(),this.isTouchScreenMultiTouchGesture())return;let r=fe.initialScale;r&&this.setState(n=>({...Qo({viewportX:this.lastViewportPosition.x,viewportY:this.lastViewportPosition.y,nextZoom:Ao(r*t.scale)},n)}))}));C(this,"onGestureEnd",Fe(t=>{t.preventDefault(),this.isTouchScreenMultiTouchGesture()&&this.setState({previousSelectedElementIds:{},selectedElementIds:Ee(this.state.previousSelectedElementIds,this.state)}),fe.initialScale=null}));`,
    `C(this,"onGestureStart",Fe(t=>{if(t.preventDefault(),this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this.isTouchScreenMultiTouchGesture()){this.setState({selectedElementIds:Ee({},this.state),activeEmbeddable:null}),this._safariGestureInitialScale=null,this._gesturePendingScale=null,fe.initialScale=this.state.zoom.value;return}if(ll){this._wheelPanX=0,this._wheelPanY=0,this._safariGestureInitialScale=null,this._gesturePendingScale=null,fe.initialScale=null;return}(this._wheelPanX!==0||this._wheelPanY!==0||this._wheelZoomDeltas.length>0||this._gesturePendingScale!==null&&this._safariGestureInitialScale)&&(this._wheelRafId!==null&&(cancelAnimationFrame(this._wheelRafId),this._wheelRafId=null),this._flushPendingWheel());let r=this._pendingZoomValue??this.state.zoom.value;this._safariGestureInitialScale=r,this._gesturePendingScale=null,fe.initialScale=r}));C(this,"onGestureChange",t=>{if(t.preventDefault(),ll||this.isTouchScreenMultiTouchGesture())return;if(!this._safariGestureInitialScale||typeof t.scale!="number"||!Number.isFinite(t.scale)||t.scale<=0)return;if(this._gesturePendingScale=t.scale,typeof window=="undefined"||typeof window.requestAnimationFrame!="function"){this._flushPendingWheel();return}this._wheelRafId===null&&(this._wheelRafId=window.requestAnimationFrame(this._flushPendingWheel))});C(this,"onGestureEnd",Fe(t=>{if(t.preventDefault(),this.isTouchScreenMultiTouchGesture()){this.setState({previousSelectedElementIds:{},selectedElementIds:Ee(this.state.previousSelectedElementIds,this.state)}),this._safariGestureInitialScale=null,this._gesturePendingScale=null,fe.initialScale=null;return}let r=this._safariGestureInitialScale!==null;this._gesturePendingScale!==null&&this._safariGestureInitialScale?(this._wheelRafId!==null&&(cancelAnimationFrame(this._wheelRafId),this._wheelRafId=null),this._flushPendingWheel()):r&&!ll&&this.resetShouldCacheIgnoreZoomDebounced(),this._safariGestureInitialScale=null,this._gesturePendingScale=null,fe.initialScale=null}));`,
    'prod-index:safari-gesture-raf'
  );
  code = replaceExactOnce(
    code,
    `C(this,"onBlur",Fe(()=>{Mn=!1,this.setState({isBindingEnabled:!0})}));`,
    `C(this,"onBlur",Fe(()=>{Mn=!1,this._safariWheelTimerId!==null&&((typeof clearTimeout=="function"?clearTimeout:window?.clearTimeout)?.(this._safariWheelTimerId),this._safariWheelTimerId=null),this._wheelRafId!==null&&(cancelAnimationFrame(this._wheelRafId),this._wheelRafId=null),this._wheelPanX=0,this._wheelPanY=0,this._wheelZoomDeltas.length=0,this._safariGestureInitialScale!==null&&(fe.initialScale=null),this._safariGestureInitialScale=null,this._gesturePendingScale=null,this._pendingZoomToken+=1,this._pendingZoomValue=null,this.maybeCleanupAfterMissingPointerUp?.(null),this.setState(__ps=>__ps.cursorButton==="down"?{isBindingEnabled:!0,cursorButton:"up"}:{isBindingEnabled:!0})}));`,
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

  // 7. LayerUI (Q_ / A1 / e5): defer cold SelectedShapeActions on pointerdown + strip transient drag props + freeze during drag/resize/rotate/marquee + zoom-skip
  code = replaceExactOnce(
    code,
    `G=()=>{let O=fi(o,n),j=o.stats.open&&!o.zenModeEnabled&&!o.viewModeEnabled&&o.openDialog?.name!=="elementLinkSelector";`,
    `G=()=>{let __rs=Boolean(fi(o,n)),__df=Boolean(__rs&&!b?._hidesignShapeActionsMounted&&(o.cursorButton==="down"||o.draggingElement||o.resizingElement||o.selectionElement||o.selectedElementsAreBeingDragged)),O=__rs&&!__df,j=o.stats.open&&!o.zenModeEnabled&&!o.viewModeEnabled&&o.openDialog?.name!=="elementLinkSelector";b&&(b._hidesignShapeActionsDeferred=__df,b._hidesignShapeActionsMounted=O);`,
    'prod-index:layerUI-defer-shapeActions'
  );
  code = replaceExactOnce(
    code,
    `A1=e=>{let{suggestedBindings:o,startBoundElement:t,cursorButton:r,scrollX:n,scrollY:i,...a}=e;return a},e5=(e,o)=>{if(e.children!==o.children)return!1;let{canvas:t,appState:r,...n}=e,{canvas:i,appState:a,...l}=o;return rt(A1(r),A1(a),{selectedElementIds:rt,selectedGroupIds:rt})&&rt(n,l)},`,
    `A1=e=>{let{suggestedBindings:o,startBoundElement:t,cursorButton:r,scrollX:n,scrollY:i,snapLines:__sl,originSnapOffset:__os,frameToHighlight:__fh,elementsToHighlight:__eh,selectedElementsAreBeingDragged:__sd,selectionElement:__se,...a}=e;return a},e5=(e,o)=>{if(e.children!==o.children)return!1;let{canvas:t,appState:r,...n}=e,{canvas:i,appState:a,...l}=o;if((a.draggingElement||a.resizingElement||a.selectionElement||a.selectedElementsAreBeingDragged||a.isResizing||a.isRotating)&&!a.stats?.open&&r.viewModeEnabled===a.viewModeEnabled&&r.zenModeEnabled===a.zenModeEnabled&&r.openMenu===a.openMenu&&r.openDialog===a.openDialog&&r.contextMenu===a.contextMenu&&r.theme===a.theme&&r.editingTextElement===a.editingTextElement&&r.activeTool?.type===a.activeTool?.type&&r.activeTool?.locked===a.activeTool?.locked)return o.app&&(o.app._hidesignLayerUiFrozen=!0),!0;if(o.app?._hidesignLayerUiFrozen&&!(o.app._hidesignShapeActionsDeferred&&a.cursorButton==="down"))return o.app._hidesignLayerUiFrozen=!1,!1;if(o.app?._hidesignShapeActionsDeferred&&a.cursorButton!=="down"&&!a.draggingElement&&!a.resizingElement&&!a.selectionElement&&!a.selectedElementsAreBeingDragged)return o.app._hidesignLayerUiFrozen=!1,!1;let __eq=rt(A1(r),A1(a),{selectedElementIds:rt,selectedGroupIds:rt,...r.shouldCacheIgnoreZoom&&a.shouldCacheIgnoreZoom&&o.app?._skipLayerUiZoom!==!1?{zoom:()=>!0}:null})&&rt(n,l);return!__eq&&o.app&&(o.app._hidesignLayerUiFrozen=!1),__eq},`,
    'prod-index:layerUI-zoom-and-drag-freeze'
  );
  appliedPatches.push('prod-index:layerUI-zoom-and-drag-freeze');

  // 8. handleCanvasPanUsingWheelOrSpaceDrag: avoid synchronous setState on pan start and make teardown cursorButton: "up" a functional no-op when already "up"
  code = replaceExactOnce(
    code,
    `cl=null,ll=!1,Mn||(this.state.viewModeEnabled?Te(this.interactiveCanvas,we.GRAB):go(this.interactiveCanvas,this.state)),this.setState({cursorButton:"up"}),this.savePointer(t.clientX,t.clientY,"up"),`,
    `cl=null,ll=!1,Mn||(this.state.viewModeEnabled?Te(this.interactiveCanvas,we.GRAB):go(this.interactiveCanvas,this.state)),this.setState(__ps=>__ps.cursorButton==="up"?null:{cursorButton:"up"}),this.savePointer(t.clientX,t.clientY,"up"),`,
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
