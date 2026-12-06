import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeBoundsFromExcalidrawElements,
  computeFittedViewportFromBounds,
  computeInitialFittedViewport,
} from '../packages/open-design-kit/src/sketch/sketch-viewport.ts';
import {
  DEFAULT_SKETCH_ACTIVE_TOOL,
  sanitizeExcalidrawAppState,
} from '../packages/open-design-kit/src/sketch/sketch-model.ts';

test('computeBoundsFromExcalidrawElements handles shapes, arrows/points, rotation, negative dims, and deleted items', () => {
  assert.equal(computeBoundsFromExcalidrawElements([]), null);
  assert.equal(
    computeBoundsFromExcalidrawElements([
      null,
      undefined,
      { id: 'del', type: 'rectangle', x: 0, y: 0, width: 500, height: 500, isDeleted: true },
      { id: 'bad', type: 'rectangle', x: Number.NaN, y: 10, width: 100, height: 100 },
    ]),
    null
  );

  // Mixed live shapes + arrow points + deleted outlier
  const bounds = computeBoundsFromExcalidrawElements([
    { id: 'r1', type: 'rectangle', x: 60, y: -15, width: 240, height: 120 },
    { id: 'r2', type: 'rectangle', x: 500, y: 300, width: -100, height: -50 },
    {
      id: 'a1',
      type: 'arrow',
      x: 300,
      y: 100,
      points: [
        [0, 0],
        [450, 20],
        [450, 320],
      ],
    },
    { id: 'del', type: 'rectangle', x: -9999, y: -9999, width: 20000, height: 20000, isDeleted: true },
  ]);
  assert.deepEqual(bounds, [60, -15, 750, 420]);

  // 90-degree rotated 200x100 rectangle centered at (100, 50) becomes 100x200 -> [50, -50, 150, 150]
  const rotated = computeBoundsFromExcalidrawElements([
    { id: 'rot', type: 'rectangle', x: 0, y: 0, width: 200, height: 100, angle: Math.PI / 2 },
  ]);
  assert.ok(rotated);
  assert.ok(Math.abs(rotated[0] - 50) < 1e-6);
  assert.ok(Math.abs(rotated[1] - -50) < 1e-6);
  assert.ok(Math.abs(rotated[2] - 150) < 1e-6);
  assert.ok(Math.abs(rotated[3] - 150) < 1e-6);

  // 45-degree rotated 1000x400 diamond uses 4 edge midpoints (not rectangle corners), matching Excalidraw getCommonBounds
  const rotatedDiamond = computeBoundsFromExcalidrawElements([
    { id: 'dia', type: 'diamond', x: 100, y: 100, width: 1000, height: 400, angle: Math.PI / 4 },
  ]);
  assert.ok(rotatedDiamond);
  const expectedDiaHalf = 500 * Math.SQRT1_2; // 353.55339...
  assert.ok(Math.abs(rotatedDiamond[0] - (600 - expectedDiaHalf)) < 1e-5);
  assert.ok(Math.abs(rotatedDiamond[1] - (300 - expectedDiaHalf)) < 1e-5);
  assert.ok(Math.abs(rotatedDiamond[2] - (600 + expectedDiaHalf)) < 1e-5);
  assert.ok(Math.abs(rotatedDiamond[3] - (300 + expectedDiaHalf)) < 1e-5);

  // 30-degree rotated 1000x400 ellipse uses analytic rotated ellipse extents, matching Excalidraw getCommonBounds
  const rotatedEllipse = computeBoundsFromExcalidrawElements([
    { id: 'ell', type: 'ellipse', x: 100, y: 100, width: 1000, height: 400, angle: Math.PI / 6 },
  ]);
  assert.ok(rotatedEllipse);
  const expectedEllHalfW = Math.hypot(500 * Math.cos(Math.PI / 6), 200 * Math.sin(Math.PI / 6));
  const expectedEllHalfH = Math.hypot(500 * Math.sin(Math.PI / 6), 200 * Math.cos(Math.PI / 6));
  assert.ok(Math.abs(rotatedEllipse[0] - (600 - expectedEllHalfW)) < 1e-5);
  assert.ok(Math.abs(rotatedEllipse[1] - (300 - expectedEllHalfH)) < 1e-5);
  assert.ok(Math.abs(rotatedEllipse[2] - (600 + expectedEllHalfW)) < 1e-5);
  assert.ok(Math.abs(rotatedEllipse[3] - (300 + expectedEllHalfH)) < 1e-5);
});

test('computeFittedViewportFromBounds matches Excalidraw fitToContent zoom and centers content inside viewport', () => {
  const cases: Array<{
    name: string;
    bounds: [number, number, number, number];
    viewport: { width: number; height: number };
    expectedZoom: number;
  }> = [
    {
      name: 'large multi-screen sketch on desktop (2520x1652 in 1042x654.59)',
      bounds: [60, -15, 2580, 1637],
      viewport: { width: 1042, height: 654.5859375 },
      expectedZoom: 0.3,
    },
    {
      name: 'medium wireframe on desktop (1496x817 in 1042x654.59)',
      bounds: [48, 28, 1544, 845],
      viewport: { width: 1042, height: 654.5859375 },
      expectedZoom: 0.6,
    },
    {
      name: 'wide desktop viewport (1362x904 in 1132x697.84)',
      bounds: [60, 36, 1422, 940],
      viewport: { width: 1132, height: 697.8359375 },
      expectedZoom: 0.7,
    },
    {
      name: 'mobile viewport (1320x1144 in 375x530.67)',
      bounds: [40, 14, 1360, 1158],
      viewport: { width: 375, height: 530.671875 },
      expectedZoom: 0.2,
    },
    {
      name: 'small sketch never zooms in past 100%',
      bounds: [200, 120, 520, 340],
      viewport: { width: 1042, height: 655 },
      expectedZoom: 1,
    },
    {
      name: 'enormous sketch clamps cleanly at Excalidraw MIN_ZOOM (0.1)',
      bounds: [0, 0, 25000, 18000],
      viewport: { width: 1042, height: 655 },
      expectedZoom: 0.1,
    },
  ];

  for (const c of cases) {
    const fitted = computeFittedViewportFromBounds(c.bounds, c.viewport);
    assert.ok(fitted, `expected fitted viewport for ${c.name}`);
    assert.equal(fitted.zoom.value, c.expectedZoom, `zoom mismatch for ${c.name}`);

    // Verify exact viewport centering: screenCoord = (sceneCoord + scroll) * zoom
    const cx = (c.bounds[0] + c.bounds[2]) / 2;
    const cy = (c.bounds[1] + c.bounds[3]) / 2;
    const screenCx = (cx + fitted.scrollX) * fitted.zoom.value;
    const screenCy = (cy + fitted.scrollY) * fitted.zoom.value;
    assert.ok(
      Math.abs(screenCx - c.viewport.width / 2) < 1e-6,
      `horizontal center mismatch for ${c.name}: got ${screenCx}, expected ${c.viewport.width / 2}`
    );
    assert.ok(
      Math.abs(screenCy - c.viewport.height / 2) < 1e-6,
      `vertical center mismatch for ${c.name}: got ${screenCy}, expected ${c.viewport.height / 2}`
    );

    // For scenes that fit above MIN_ZOOM, all corners must lie within the visible viewport
    if (c.expectedZoom > 0.1) {
      const leftPx = (c.bounds[0] + fitted.scrollX) * fitted.zoom.value;
      const rightPx = (c.bounds[2] + fitted.scrollX) * fitted.zoom.value;
      const topPx = (c.bounds[1] + fitted.scrollY) * fitted.zoom.value;
      const bottomPx = (c.bounds[3] + fitted.scrollY) * fitted.zoom.value;
      assert.ok(leftPx >= -1e-6 && rightPx <= c.viewport.width + 1e-6, `x clipped for ${c.name}`);
      assert.ok(topPx >= -1e-6 && bottomPx <= c.viewport.height + 1e-6, `y clipped for ${c.name}`);
    }
  }
});

test('computeInitialFittedViewport guards hidden/zero viewports, degenerate lines/points, and throwing getBounds callbacks', () => {
  const sampleElements = [
    { id: 'r1', type: 'rectangle', x: 100, y: 80, width: 1200, height: 900 },
  ];

  // Hidden / invalid viewport dimensions must return null so mount defers fit until ResizeObserver sees real size
  assert.equal(computeInitialFittedViewport(sampleElements, null), null);
  assert.equal(computeInitialFittedViewport(sampleElements, { width: 0, height: 0 }), null);
  assert.equal(computeInitialFittedViewport(sampleElements, { width: 0, height: 600 }), null);
  assert.equal(computeInitialFittedViewport(sampleElements, { width: -100, height: 600 }), null);
  assert.equal(computeInitialFittedViewport(sampleElements, { width: Number.NaN, height: 600 }), null);
  assert.equal(computeInitialFittedViewport([], { width: 1000, height: 600 }), null);

  // Zero-height horizontal line & zero-area single point must stay finite at zoom=1 and center cleanly
  const horizLine = computeInitialFittedViewport(
    [{ id: 'l1', type: 'line', x: 100, y: 200, points: [[0, 0], [400, 0]] }],
    { width: 1000, height: 600 }
  );
  assert.ok(horizLine);
  assert.equal(horizLine.zoom.value, 1);
  assert.equal(horizLine.scrollX, 200); // center x=300 -> 500 - 300 = 200
  assert.equal(horizLine.scrollY, 100); // center y=200 -> 300 - 200 = 100

  const pointOnly = computeInitialFittedViewport(
    [{ id: 'p1', type: 'rectangle', x: 50, y: 75, width: 0, height: 0 }],
    { width: 800, height: 600 }
  );
  assert.ok(pointOnly);
  assert.equal(pointOnly.zoom.value, 1);
  assert.equal(pointOnly.scrollX, 350);
  assert.equal(pointOnly.scrollY, 225);

  // Uses custom getBounds (Excalidraw getCommonBounds) when provided and valid
  const customFitted = computeInitialFittedViewport(
    sampleElements,
    { width: 1000, height: 600 },
    { getBounds: () => [0, 0, 2000, 1000] }
  );
  assert.ok(customFitted);
  assert.equal(customFitted.zoom.value, 0.5);
  assert.equal(customFitted.scrollX, 0); // 1000/2/0.5 - 1000 = 0
  assert.equal(customFitted.scrollY, 100); // 600/2/0.5 - 500 = 100

  // Falls back cleanly to pure geometric bounds when getBounds throws or returns non-finite values
  const fallbackOnThrow = computeInitialFittedViewport(
    sampleElements,
    { width: 1000, height: 600 },
    {
      getBounds: () => {
        throw new Error('excalidraw bounds threw');
      },
    }
  );
  assert.ok(fallbackOnThrow);
  assert.equal(fallbackOnThrow.zoom.value, 0.6); // min(1000/1200=0.833, 600/900=0.666) -> 0.6

  const fallbackOnNaN = computeInitialFittedViewport(
    sampleElements,
    { width: 1000, height: 600 },
    { getBounds: () => [Number.NaN, 0, 100, 100] }
  );
  assert.ok(fallbackOnNaN);
  assert.equal(fallbackOnNaN.zoom.value, 0.6);
});

test('HiDesignSketchCanvas computes fitted viewport inside initialData before first paint and removes post-mount setTimeout zoom jump', async () => {
  const src = await fs.readFile(
    path.join(process.cwd(), 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
    'utf8'
  );

  // Regression guard: never schedule a delayed post-mount scrollToContent(fitToContent) timer
  assert.doesNotMatch(
    src,
    /setTimeout\s*\([\s\S]{0,220}scrollToContent[\s\S]{0,120}fitToContent\s*:\s*true/,
    'HiDesignSketchCanvas must not delay initial fitToContent via setTimeout (causes large-to-fit flash on refresh)'
  );

  // Must pass function-form initialData so Excalidraw evaluates it AFTER updateDOMRect measures the real container
  assert.match(src, /const resolveInitialData = useCallback\(\(\) => \{/);
  assert.match(src, /initialData=\{resolveInitialData\}/);
  assert.match(src, /ref=\{canvasHostRef\}/);
  assert.match(src, /computeInitialFittedViewport\(/);
  assert.match(src, /getCommonBounds/);
  assert.match(src, /getNonDeletedElements/);

  // Fitted viewport must override stale savedAppState zoom/scrollX/scrollY
  const nextAppStateBlock = src.match(/const nextAppState[\s\S]*?\};/);
  assert.ok(nextAppStateBlock, 'nextAppState object must exist in resolveInitialData');
  const savedIdx = nextAppStateBlock[0].indexOf('...savedAppState');
  const fittedIdx = nextAppStateBlock[0].indexOf('...(fittedViewport ?? {})');
  assert.ok(
    savedIdx !== -1 && fittedIdx !== -1 && fittedIdx > savedIdx,
    'fittedViewport must be spread AFTER savedAppState so stale saved zoom/scroll never flashes on refresh'
  );

  // Hidden-mount fallback via ResizeObserver (e.g. mobile chat tab) + atomic external scene fit
  assert.match(src, /new ResizeObserver\(/);
  assert.match(src, /needsViewportFitRef/);
  assert.match(src, /appState:\s*\{\s*\.\.\.visualAppState,\s*\.\.\.\(fittedViewport \?\? \{\}\)\s*\}/);

  // Regression guards for boot-time queue, deleted-element counting, unmeasurable-element latch,
  // undo-neutral programmatic fit, and pre-ready 100%/white veil
  assert.match(src, /countLiveElements\(initialHydratedElements\)/);
  assert.match(src, /countLiveElements\(activeElements\)/);
  assert.match(src, /hasLiveElements\s*&&\s*!viewport/);
  assert.match(src, /CaptureUpdateAction\.NEVER/);
  assert.match(src, /canvasViewportReady/);
  assert.match(src, /opacity:\s*canvasViewportReady\s*\?\s*1\s*:\s*0/);
  // Boot-time queueing must check !ready BEFORE echo-suppression so reverted scenes overwrite stale queued scenes
  const effectBlock = src.match(/useEffect\(\(\) => \{\s*if \(!sceneRevision[\s\S]*?\}, \[sceneRevision/);
  assert.ok(effectBlock, 'external scene sync useEffect must exist');
  const bootQueueIdx = effectBlock[0].indexOf('pendingExternalSceneRef.current = { scene, rev: sceneRevision }');
  const echoReturnIdx = effectBlock[0].indexOf('incomingSig === lastSignatureRef.current');
  assert.ok(
    bootQueueIdx !== -1 && echoReturnIdx !== -1 && bootQueueIdx < echoReturnIdx,
    'boot-time external scene queue must run before echo-suppression so reverted revisions supersede stale queued scenes'
  );

  // Default active tool on mount/reload must be the Hand (pan) tool, overriding any stale saved activeTool
  assert.equal(DEFAULT_SKETCH_ACTIVE_TOOL.type, 'hand');
  assert.equal(DEFAULT_SKETCH_ACTIVE_TOOL.locked, false);
  const sanitized = sanitizeExcalidrawAppState({
    viewBackgroundColor: '#ffffff',
    activeTool: { type: 'selection', customType: null, locked: false, lastActiveTool: null },
  });
  assert.equal('activeTool' in sanitized, false, 'sanitizeExcalidrawAppState must not persist ephemeral activeTool');
  const activeToolIdx = nextAppStateBlock[0].indexOf('activeTool: { ...DEFAULT_SKETCH_ACTIVE_TOOL }');
  assert.ok(
    activeToolIdx !== -1 && activeToolIdx > savedIdx,
    'resolveInitialData must set activeTool to DEFAULT_SKETCH_ACTIVE_TOOL AFTER savedAppState so canvas opens with Hand tool'
  );
});
