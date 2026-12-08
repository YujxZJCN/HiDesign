import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  handleSketchLostPointerCapture,
  normalizeOutgoingSketchPointerButton,
  shouldReleasePointerGestureFromButtons,
  shouldStartSketchPointerGesture,
  SKETCH_ACTIVE_POINTER_BUTTONS_MASK,
} from '../packages/open-design-kit/src/sketch/sketch-collab-cursors';
import { isExcalidrawInteracting } from '../packages/open-design-kit/src/sketch/sketch-model';

const require = createRequire(import.meta.url);
const root = process.cwd();

const patchesModule = require(path.join(root, 'apps/web/webpack/excalidraw-perf-patches.cjs')) as {
  EXPECTED_EXCALIDRAW_VERSION: string;
  TARGET_FILES: Record<string, string>;
  classifyExcalidrawResource: (resourcePath: string) => string | null;
  countOccurrences: (source: string, needle: string) => number;
  replaceExactOnce: (source: string, anchor: string, replacement: string, label: string) => string;
  patchExcalidrawSource: (
    source: string,
    resourcePath: string
  ) => { code: string; appliedPatches: string[] };
};

const loaderFn = require(path.join(root, 'apps/web/webpack/excalidraw-perf-loader.cjs')) as (
  this: {
    resourcePath: string;
    cacheable?: (flag: boolean) => void;
    addBuildDependency?: (dep: string) => void;
  },
  source: string
) => string;

const REAL_EXCALIDRAW_FILES = [
  {
    rel: 'node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js',
    kind: 'dev-chunk',
    expectedPatches: 8,
  },
  {
    rel: 'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    kind: 'dev-index',
    expectedPatches: 16,
  },
  {
    rel: 'node_modules/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js',
    kind: 'prod-chunk',
    expectedPatches: 8,
  },
  {
    rel: 'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
    kind: 'prod-index',
    expectedPatches: 16,
  },
] as const;

function extractFunctionSlice(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `Could not locate start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `Could not locate end marker: ${endMarker}`);
  return source.slice(start, end + endMarker.length);
}

test('Excalidraw Webpack pre-loader patches all 4 real dist/dev & dist/prod bundles with exact-1 anchors, valid ESM syntax, build deps, and fail-fast guards', async () => {
  const pkgJson = JSON.parse(
    await fs.readFile(path.join(root, 'node_modules/@excalidraw/excalidraw/package.json'), 'utf8')
  ) as { version?: string };
  assert.equal(pkgJson.version, patchesModule.EXPECTED_EXCALIDRAW_VERSION);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-excalidraw-loader-test-'));
  try {
    for (const entry of REAL_EXCALIDRAW_FILES) {
      const absPath = path.join(root, entry.rel);
      assert.equal(patchesModule.classifyExcalidrawResource(absPath), entry.kind);
      // Verify Windows backslash path normalization works identically
      assert.equal(
        patchesModule.classifyExcalidrawResource(absPath.replace(/\//g, '\\')),
        entry.kind
      );

      const raw = await fs.readFile(absPath, 'utf8');
      const { code, appliedPatches } = patchesModule.patchExcalidrawSource(raw, absPath);
      assert.equal(
        appliedPatches.length,
        entry.expectedPatches,
        `${entry.rel} expected ${entry.expectedPatches} patches, got ${appliedPatches.join(', ')}`
      );
      assert.notEqual(code, raw);

      // Run through the actual Webpack loader context and verify cacheability + buildDependencies
      let cached = false;
      const buildDeps: string[] = [];
      const loaderOutput = loaderFn.call(
        {
          resourcePath: absPath,
          cacheable: (flag: boolean) => {
            cached = flag;
          },
          addBuildDependency: (dep: string) => {
            buildDeps.push(dep);
          },
        },
        raw
      );
      assert.equal(cached, true);
      assert.equal(loaderOutput, code);
      assert.ok(
        buildDeps.some((d) => d.endsWith('excalidraw-perf-loader.cjs')),
        'loader must register itself as a Webpack buildDependency'
      );
      assert.ok(
        buildDeps.some((d) => d.endsWith('excalidraw-perf-patches.cjs')),
        'loader must register excalidraw-perf-patches.cjs as a Webpack buildDependency'
      );

      // Parse the complete patched ESM bundle via Node's V8 syntax checker
      const outFile = path.join(tmpDir, `${entry.kind}.mjs`);
      await fs.writeFile(outFile, code, 'utf8');
      execFileSync(process.execPath, ['--check', outFile], { stdio: 'pipe' });
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // Fail-fast assertions: 0 matches, >1 matches, chunk hash drift, and unexpected resource path must throw immediately
  assert.throws(
    () => patchesModule.replaceExactOnce('const x = 1;', 'missing-anchor', 'x', 'test-zero'),
    /expected exactly 1 match.*found 0/
  );
  assert.throws(
    () => patchesModule.replaceExactOnce('foo bar foo', 'foo', 'baz', 'test-dup'),
    /expected exactly 1 match.*found 2/
  );
  assert.throws(
    () => patchesModule.patchExcalidrawSource('const x = 1;', '/tmp/other/index.js'),
    /Unexpected resourcePath/
  );
  const devIndexRaw = await fs.readFile(path.join(root, 'node_modules/@excalidraw/excalidraw/dist/dev/index.js'), 'utf8');
  assert.throws(
    () =>
      patchesModule.patchExcalidrawSource(
        devIndexRaw.replace('"./chunk-4FTI6OG3.js"', '"./chunk-DRIFTED0.js"'),
        path.join(root, 'node_modules/@excalidraw/excalidraw/dist/dev/index.js')
      ),
    /dev-index:chunk-hash-pin/
  );
  const prodIndexRaw = await fs.readFile(path.join(root, 'node_modules/@excalidraw/excalidraw/dist/prod/index.js'), 'utf8');
  assert.throws(
    () =>
      patchesModule.patchExcalidrawSource(
        prodIndexRaw.replace('"./chunk-K2UTITRG.js"', '"./chunk-DRIFTED1.js"'),
        path.join(root, 'node_modules/@excalidraw/excalidraw/dist/prod/index.js')
      ),
    /prod-index:chunk-hash-pin/
  );

  // Verify apps/web/next.config.ts wires enforce: 'pre' and config.cache.buildDependencies
  const nextConfigSrc = await fs.readFile(path.join(root, 'apps/web/next.config.ts'), 'utf8');
  assert.match(nextConfigSrc, /enforce:\s*'pre'/);
  assert.match(nextConfigSrc, /excalidraw-perf-loader\.cjs/);
  assert.match(nextConfigSrc, /excalidraw-perf-patches\.cjs/);
  assert.match(nextConfigSrc, /config\.cache\.buildDependencies/);
  assert.match(nextConfigSrc, /chunk-4FTI6OG3/);
  assert.match(nextConfigSrc, /chunk-K2UTITRG/);
});

test('Item 1 (P0-A): browser-authoritative PointerEvent.buttons helpers and HiDesignSketchCanvas wiring keep Hand/Space/Middle-mouse pan active and self-heal off-window pointerup', async () => {
  assert.equal(SKETCH_ACTIVE_POINTER_BUTTONS_MASK, 5);

  // 1. Gesture start targets: left/middle on canvas, middle on HTMLTextAreaElement; reject right-click & left-click on textarea
  assert.equal(
    shouldStartSketchPointerGesture({ button: 0, targetIsCanvas: true, targetIsTextArea: false }),
    true
  );
  assert.equal(
    shouldStartSketchPointerGesture({ button: 1, targetIsCanvas: true, targetIsTextArea: false }),
    true
  );
  assert.equal(
    shouldStartSketchPointerGesture({ button: 1, targetIsCanvas: false, targetIsTextArea: true }),
    true
  );
  assert.equal(
    shouldStartSketchPointerGesture({ button: 0, targetIsCanvas: false, targetIsTextArea: true }),
    false
  );
  assert.equal(
    shouldStartSketchPointerGesture({ button: 2, targetIsCanvas: true, targetIsTextArea: false }),
    false
  );
  assert.equal(
    shouldStartSketchPointerGesture({ button: 2, targetIsCanvas: false, targetIsTextArea: true }),
    false
  );
  assert.equal(
    shouldStartSketchPointerGesture({ button: 0, targetIsCanvas: false, targetIsTextArea: false }),
    false
  );

  // 2. PointerEvent.buttons bitmask self-healing ((buttons & 5) === 0)
  assert.equal(shouldReleasePointerGestureFromButtons(false, 0), false);
  assert.equal(shouldReleasePointerGestureFromButtons(true, 1), false, 'primary button held (left drag / Hand / Space+drag)');
  assert.equal(shouldReleasePointerGestureFromButtons(true, 4), false, 'middle/wheel button held (middle-mouse pan)');
  assert.equal(shouldReleasePointerGestureFromButtons(true, 3), false, 'chorded left+right still holds primary');
  assert.equal(shouldReleasePointerGestureFromButtons(true, 5), false, 'chorded left+middle still holds both');
  assert.equal(shouldReleasePointerGestureFromButtons(true, 0), true, 'all buttons released outside window -> self-heal');
  assert.equal(shouldReleasePointerGestureFromButtons(true, 2), true, 'only secondary button held -> primary/middle released -> self-heal');
  assert.equal(shouldReleasePointerGestureFromButtons(true, undefined), false);
  assert.equal(shouldReleasePointerGestureFromButtons(true, Number.NaN), false);

  // 3. Outgoing button normalization (including laser pan guard so Space+drag / Middle-mouse pan never emits phantom laser trails)
  assert.equal(normalizeOutgoingSketchPointerButton(true, 'up'), 'down');
  assert.equal(normalizeOutgoingSketchPointerButton(true, 'up', 'pointer'), 'down');
  assert.equal(normalizeOutgoingSketchPointerButton(true, 'down', 'pointer'), 'down');
  assert.equal(normalizeOutgoingSketchPointerButton(false, 'up', 'pointer'), 'up');
  assert.equal(normalizeOutgoingSketchPointerButton(false, 'down', 'pointer'), 'down');
  assert.equal(
    normalizeOutgoingSketchPointerButton(true, 'up', 'laser'),
    'up',
    'panning while laser tool is selected must NOT promote button to down'
  );
  assert.equal(
    normalizeOutgoingSketchPointerButton(true, 'down', 'laser'),
    'down',
    'real laser stroke must preserve button down'
  );
  assert.equal(normalizeOutgoingSketchPointerButton(false, 'up', 'laser'), 'up');

  // 4. Source invariants in HiDesignSketchCanvas.tsx
  const sketchSrc = await fs.readFile(
    path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
    'utf8'
  );
  assert.doesNotMatch(
    sketchSrc,
    /if\s*\(\s*pointerDownActiveRef\.current\s*&&\s*payload\.button\s*===\s*'up'\s*\)/,
    'buggy Excalidraw-button-up reset must be removed so Hand/Space/Middle pan stays active'
  );
  assert.match(sketchSrc, /event\.target instanceof HTMLTextAreaElement/);
  assert.match(
    sketchSrc,
    /host\?\.addEventListener\('pointerdown', onHostPointerDown, \{ capture: true, passive: true \}\)/
  );
  assert.match(
    sketchSrc,
    /window\.addEventListener\('pointermove', onWindowPointerMove, \{ capture: true, passive: true \}\)/
  );
  assert.match(
    sketchSrc,
    /window\.addEventListener\('lostpointercapture', onWindowLostPointerCapture, \{/
  );
  assert.match(
    sketchSrc,
    /normalizeOutgoingSketchPointerButton\(\s*pointerDownActiveRef\.current,\s*payload\.button,\s*payload\.pointer\.tool\s*\)/
  );
  assert.match(sketchSrc, /EXCALIDRAW_THROTTLE_RENDER = false/);

  // 5. Verify both dev & prod pan-cursorButton-noop patches avoid synchronous cursorButton:"down" setState on pan start
  //    (eliminating both pan-start React re-renders and phantom laser trails) and make teardown cursorButton:"up" a functional no-op
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code, appliedPatches } = patchesModule.patchExcalidrawSource(
      await fs.readFile(absPath, 'utf8'),
      absPath
    );
    assert.ok(
      appliedPatches.some((name: string) => name.endsWith(':pan-cursorButton-noop')),
      `${rel}: must apply pan-cursorButton-noop`
    );
    assert.match(
      code,
      /\.cursorButton\s*===\s*"up"\s*\?\s*null\s*:\s*\{\s*cursorButton:\s*"up"\s*\}/,
      `${rel}: pan teardown cursorButton:"up" must be a functional no-op when already "up"`
    );
  }
});

test('Patched throttleRAF (dev & prod) delivers latest args in 1 rAF with no trailing multi-frame chaining, preserving flush() and cancel()', async () => {
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');
    const fnSlice = isDev
      ? extractFunctionSlice(code, 'var throttleRAF = (fn, opts) => {', '  return ret;\n};')
      : 'var throttleRAF = ' +
        extractFunctionSlice(code, 'pd=(e,t)=>{', 'cancelAnimationFrame(n),n=null)},a}').slice(3) +
        ';';

    let nextId = 1;
    const queue = new Map<number, () => void>();
    const sandbox = {
      define_import_meta_env_default: { MODE: 'production' },
      M: { MODE: 'production' },
      window: {
        requestAnimationFrame: (cb: () => void) => {
          const id = nextId++;
          queue.set(id, cb);
          return id;
        },
      },
      cancelAnimationFrame: (id: number) => {
        queue.delete(id);
      },
      throttleRAF: null as unknown,
    };
    vm.runInNewContext(fnSlice, sandbox);
    const throttleRAF = sandbox.throttleRAF as <T extends unknown[]>(
      fn: (...args: T) => void,
      opts?: { trailing?: boolean }
    ) => ((...args: T) => void) & { flush: () => void; cancel: () => void };

    // 1. Burst of 3 calls before rAF fires -> exactly ONE rAF scheduled, executes with LATEST args, ZERO trailing follow-up rAF
    const calls: number[] = [];
    const throttled = throttleRAF((v: number) => calls.push(v), { trailing: true });
    throttled(1);
    throttled(2);
    throttled(3);
    assert.equal(queue.size, 1, `${rel}: must schedule only 1 rAF`);
    const firstCb = Array.from(queue.values())[0];
    queue.clear();
    firstCb();
    assert.deepEqual(calls, [3], `${rel}: must invoke once with latest args`);
    assert.equal(queue.size, 0, `${rel}: must NOT schedule a trailing follow-up rAF`);

    // 2. Re-entrant call inside callback schedules next frame cleanly
    let reentrantDone = false;
    const reentrant = throttleRAF((v: number) => {
      calls.push(v);
      if (v === 10 && !reentrantDone) {
        reentrantDone = true;
        reentrant(11);
      }
    });
    reentrant(10);
    assert.equal(queue.size, 1);
    const cb10 = Array.from(queue.values())[0];
    queue.clear();
    cb10();
    assert.deepEqual(calls, [3, 10]);
    assert.equal(queue.size, 1);
    const cb11 = Array.from(queue.values())[0];
    queue.clear();
    cb11();
    assert.deepEqual(calls, [3, 10, 11]);

    // 3. flush() cancels rAF and executes latest args synchronously
    throttled(20);
    throttled(21);
    assert.equal(queue.size, 1);
    throttled.flush();
    assert.equal(queue.size, 0);
    assert.deepEqual(calls, [3, 10, 11, 21]);
    // Second flush is a no-op
    throttled.flush();
    assert.deepEqual(calls, [3, 10, 11, 21]);

    // 4. cancel() drops pending args and cancels rAF
    throttled(30);
    assert.equal(queue.size, 1);
    throttled.cancel();
    assert.equal(queue.size, 0);
    throttled.flush();
    assert.deepEqual(calls, [3, 10, 11, 21]);
  }
});

test('Item 2A: patched generateElementCanvas & generateElementWithCanvas skip boundTextCanvas for non-arrows, preserve cache during labeled wireframe drag, and handle labeled arrow translation vs edit', async () => {
  const absPath = path.join(root, 'node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js');
  const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);

  const genCanvasSlice = extractFunctionSlice(
    code,
    'var generateElementCanvas = (element, elementsMap, zoom, renderConfig, appState) => {',
    '    imageCrop: isImageElement(element) ? element.crop : null\n  };\n};'
  );
  const genWithCanvasSlice = extractFunctionSlice(
    code,
    'var generateElementWithCanvas = (element, elementsMap, renderConfig, appState) => {',
    '  return prevElementWithCanvas;\n};'
  );

  let canvasAllocCount = 0;
  let clearRectCount = 0;
  const makeStubCanvas = () => {
    canvasAllocCount += 1;
    const ctx = {
      translate: () => {},
      save: () => {},
      restore: () => {},
      scale: () => {},
      rotate: () => {},
      drawImage: () => {},
      clearRect: () => {
        clearRectCount += 1;
      },
      filter: '',
    };
    return {
      width: 0,
      height: 0,
      getContext: () => ctx,
    };
  };

  const sandbox = {
    window: { devicePixelRatio: 2 },
    document: { createElement: () => makeStubCanvas() },
    defaultAppState: { zoom: { value: 1 } },
    elementWithCanvasCache: new WeakMap(),
    BOUND_TEXT_PADDING: 5,
    IMAGE_INVERT_FILTER: 'invert(1)',
    rough: { canvas: () => ({}) },
    getCanvasPadding: () => 20,
    cappedElementCanvasSize: () => ({ width: 240, height: 140, scale: 1 }),
    isLinearElement: (el: { type: string }) => el.type === 'arrow' || el.type === 'line',
    isFreeDrawElement: (el: { type: string }) => el.type === 'freedraw',
    isArrowElement: (el: { type: string }) => el.type === 'arrow',
    isImageElement: (el: { type: string }) => el.type === 'image',
    distance: (a: number, b: number) => Math.abs(a - b),
    shouldResetImageFilter: () => false,
    drawElementOnCanvas: () => {},
    getContainingFrame: () => null,
    getBoundTextElement: (el: { boundElements?: Array<{ id: string; type: string }> }, map: Map<string, unknown>) => {
      const ref = el.boundElements?.find((b) => b.type === 'text');
      return ref ? map.get(ref.id) || null : null;
    },
    getElementAbsoluteCoords: (el: { x: number; y: number; width: number; height: number }) => [
      el.x,
      el.y,
      el.x + el.width,
      el.y + el.height,
      el.x + el.width / 2,
      el.y + el.height / 2,
    ],
    generateElementCanvas: null as unknown,
    generateElementWithCanvas: null as unknown,
  };

  vm.runInNewContext(`${genCanvasSlice}\n${genWithCanvasSlice}`, sandbox);
  const generateElementWithCanvas = sandbox.generateElementWithCanvas as (
    el: Record<string, unknown>,
    map: Map<string, Record<string, unknown>>,
    cfg: Record<string, unknown>,
    appState: Record<string, unknown>
  ) => Record<string, unknown>;

  const appState = { zoom: { value: 1 }, theme: 'light', shouldCacheIgnoreZoom: false };

  // 1. Labeled wireframe card (rectangle + bound text)
  const card = {
    id: 'card-1',
    type: 'rectangle',
    x: 100,
    y: 100,
    width: 220,
    height: 120,
    angle: 0,
    boundElements: [{ id: 'txt-1', type: 'text' }],
  };
  const label = {
    id: 'txt-1',
    type: 'text',
    x: 120,
    y: 140,
    width: 180,
    height: 30,
    version: 1,
  };
  const map = new Map<string, Record<string, unknown>>([
    [card.id, card],
    [label.id, label],
  ]);

  const cardEntry1 = generateElementWithCanvas(card, map, {}, appState);
  assert.equal(canvasAllocCount, 1, 'non-arrow must allocate ONLY main canvas, NEVER unused boundTextCanvas');
  assert.equal(cardEntry1.boundTextCanvas, null);

  // Simulate dragging the labeled card for 20 frames (both card & bound text move, boundText.version increments)
  for (let frame = 2; frame <= 21; frame++) {
    card.x += 5;
    label.x += 5;
    label.version = frame;
    const hit = generateElementWithCanvas(card, map, {}, appState);
    assert.equal(hit, cardEntry1, `frame ${frame}: labeled wireframe card drag must reuse cached canvas`);
  }
  assert.equal(canvasAllocCount, 1, '0 extra canvas allocations across 20 drag frames of labeled card');

  // 2. Labeled arrow: lazy boundTextCanvas allocation + pure-translation hit + edit/resize/rotate/detach invalidation
  const arrow = {
    id: 'arr-1',
    type: 'arrow',
    x: 10,
    y: 20,
    width: 200,
    height: 40,
    angle: 0,
    boundElements: [{ id: 'arr-txt', type: 'text' }],
  };
  const arrLabel = {
    id: 'arr-txt',
    type: 'text',
    x: 80,
    y: 30,
    width: 60,
    height: 20,
    version: 1,
  };
  map.set(arrow.id, arrow);
  map.set(arrLabel.id, arrLabel);

  const allocBeforeArrow = canvasAllocCount;
  const arrowEntry1 = generateElementWithCanvas(arrow, map, {}, appState);
  assert.equal(canvasAllocCount - allocBeforeArrow, 2, 'labeled arrow allocates main canvas + boundTextCanvas');
  assert.ok(arrowEntry1.boundTextCanvas !== null);
  assert.equal(clearRectCount, 1);

  // Pure translation of labeled arrow + bound text -> relative punch-hole unchanged -> cache HIT!
  arrow.x += 40;
  arrow.y += 25;
  arrLabel.x += 40;
  arrLabel.y += 25;
  arrLabel.version = 2;
  const arrowAfterTranslate = generateElementWithCanvas(arrow, map, {}, appState);
  assert.equal(arrowAfterTranslate, arrowEntry1, 'purely translated labeled arrow must preserve punch-hole cache');
  assert.equal(canvasAllocCount - allocBeforeArrow, 2);

  // Editing label width -> punch-hole size changed -> MUST regenerate!
  arrLabel.width = 95;
  arrLabel.version = 3;
  const arrowAfterLabelResize = generateElementWithCanvas(arrow, map, {}, appState);
  assert.notEqual(arrowAfterLabelResize, arrowEntry1, 'resized arrow label must regenerate boundTextCanvas');

  // Removing bound text from arrow -> MUST regenerate without boundTextCanvas!
  arrow.boundElements = [];
  const arrowAfterDetach = generateElementWithCanvas(arrow, map, {}, appState);
  assert.notEqual(arrowAfterDetach, arrowAfterLabelResize);
  assert.equal(arrowAfterDetach.boundTextCanvas, null);
});

test('Item 2B: Scene.replaceAllElements WeakMap cache migration preserves caches on JSON pure-translation without mutating prevElement (Undo/Redo safe)', async () => {
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');
    const methodSlice = isDev
      ? extractFunctionSlice(code, '  replaceAllElements(nextElements) {', '    this.triggerUpdate();\n  }')
      : extractFunctionSlice(code, 'replaceAllElements(t){', 'this.triggerUpdate()}');

    const shapeCache = new WeakMap();
    const canvasCache = new WeakMap();
    const pathsCache = new WeakMap();

    const sandbox = {
      ShapeCache: { cache: shapeCache },
      he: { cache: shapeCache },
      elementWithCanvasCache: canvasCache,
      Jo: canvasCache,
      pathsCache,
      C1: pathsCache,
      validateIndicesThrottled: () => {},
      u9: () => {},
      syncInvalidIndices: (els: unknown[]) => els,
      An: (els: unknown[]) => els,
      isFrameLikeElement: () => false,
      de: () => false,
      _Scene: { mapElementToScene: () => {} },
      Hn: { mapElementToScene: () => {} },
      getNonDeletedElements3: (els: Array<{ id: string; isDeleted?: boolean }>) => ({
        elements: els.filter((e) => !e.isDeleted),
        elementsMap: new Map(els.filter((e) => !e.isDeleted).map((e) => [e.id, e])),
      }),
      Zp: (els: Array<{ id: string; isDeleted?: boolean }>) => ({
        elements: els.filter((e) => !e.isDeleted),
        elementsMap: new Map(els.filter((e) => !e.isDeleted).map((e) => [e.id, e])),
      }),
      SceneHarness: null as unknown,
    };

    const SceneHarness = vm.runInNewContext(
      `(class SceneHarness {
        constructor() {
          this.elements = [];
          this.elementsMap = new Map();
          this.nonDeletedElements = [];
          this.nonDeletedElementsMap = new Map();
          this.frames = [];
          this.nonDeletedFramesLikes = [];
        }
        triggerUpdate() {}
        ${methodSlice}
      })`,
      sandbox
    ) as new () => {
      elementsMap: Map<string, Record<string, unknown>>;
      replaceAllElements: (els: Record<string, unknown>[]) => void;
    };
    const scene = new SceneHarness();

    // Freeze prevElement to prove ZERO in-place mutation (Undo/Redo Store.filterUncomittedElements safety!)
    const prevCard = Object.freeze({
      id: 'card-1',
      type: 'rectangle',
      x: 100,
      y: 200,
      width: 240,
      height: 120,
      angle: 0,
      strokeColor: '#1e1e1e',
      backgroundColor: '#ffffff',
      fillStyle: 'solid',
      strokeWidth: 2,
      roughness: 1,
      opacity: 100,
      seed: 42,
      version: 3,
      versionNonce: 1001,
      updated: 1000,
      index: 'a0',
      isDeleted: false,
      groupIds: Object.freeze(['g1']),
      boundElements: Object.freeze([Object.freeze({ id: 'txt-1', type: 'text' })]),
      roundness: Object.freeze({ type: 3 }),
      scale: Object.freeze([1, 1]),
      customData: undefined,
    });
    const prevStroke = Object.freeze({
      id: 'fd-1',
      type: 'freedraw',
      x: 10,
      y: 20,
      width: 80,
      height: 40,
      points: Object.freeze([Object.freeze([0, 0]), Object.freeze([40, 20]), Object.freeze([80, 40])]),
      pressures: Object.freeze([0.5, 0.5, 0.5]),
      simulatePressure: true,
      version: 1,
      versionNonce: 2001,
      updated: 1000,
      index: 'a1',
      isDeleted: false,
    });

    scene.replaceAllElements([prevCard, prevStroke]);

    const fakeShape = { sets: ['rough-card'] };
    const fakeCanvas = { tag: 'card-canvas' };
    const fakeCanvasEntry = Object.freeze({ element: prevCard, canvas: fakeCanvas, zoomValue: 1, theme: 'light' });
    const fakePath = { path: 'M0 0 L80 40' };
    shapeCache.set(prevCard, fakeShape);
    canvasCache.set(prevCard, fakeCanvasEntry);
    pathsCache.set(prevStroke, fakePath);

    // 1. Freshly JSON.parse()d remote translation (note `customData: undefined` omitted by JSON.stringify!)
    const nextCard = JSON.parse(JSON.stringify(prevCard));
    nextCard.x = 360;
    nextCard.y = 410;
    nextCard.version = 4;
    nextCard.versionNonce = 9999;
    nextCard.updated = 2000;
    nextCard.index = 'a2';

    const nextStroke = JSON.parse(JSON.stringify(prevStroke));
    nextStroke.x = 110;
    nextStroke.y = 120;
    nextStroke.version = 2;
    nextStroke.versionNonce = 8888;

    scene.replaceAllElements([nextCard, nextStroke]);

    // Verify caches migrated cleanly AND prevElement was NOT mutated
    assert.equal(prevCard.x, 100, `${rel}: prevCard must remain immutable for Undo/Redo`);
    assert.equal(prevCard.version, 3, `${rel}: prevCard.version must remain immutable for Store.filterUncomittedElements`);
    assert.equal(shapeCache.get(nextCard), fakeShape, `${rel}: ShapeCache must migrate`);
    assert.equal(pathsCache.get(nextStroke), fakePath, `${rel}: pathsCache must migrate`);

    const migratedCanvasEntry = canvasCache.get(nextCard) as { element: unknown; canvas: unknown };
    assert.ok(migratedCanvasEntry, `${rel}: elementWithCanvasCache must migrate`);
    assert.equal(migratedCanvasEntry.canvas, fakeCanvas, `${rel}: underlying offscreen canvas reused`);
    assert.equal(
      migratedCanvasEntry.element,
      nextCard,
      `${rel}: migrated elementWithCanvas.element MUST point to nextCard so drawElementFromCanvas renders at NEW (x, y)`
    );
    assert.equal(
      (canvasCache.get(prevCard) as { element: unknown }).element,
      prevCard,
      `${rel}: prevCard cache entry must stay untouched`
    );

    // 2. Non-translation changes MUST NOT migrate caches
    const resizedCard = JSON.parse(JSON.stringify(nextCard));
    resizedCard.width = 500;
    const recoloredStroke = JSON.parse(JSON.stringify(nextStroke));
    recoloredStroke.points = [[0, 0], [40, 20], [99, 40]];
    scene.replaceAllElements([resizedCard, recoloredStroke]);
    assert.equal(shapeCache.has(resizedCard), false, `${rel}: width change must NOT migrate ShapeCache`);
    assert.equal(canvasCache.has(resizedCard), false, `${rel}: width change must NOT migrate elementWithCanvasCache`);
    assert.equal(pathsCache.has(recoloredStroke), false, `${rel}: points change must NOT migrate pathsCache`);

    // 3. Added key or isDeleted flip MUST NOT migrate caches
    const cardWithLink = JSON.parse(JSON.stringify(resizedCard));
    shapeCache.set(resizedCard, { sets: ['resized'] });
    cardWithLink.link = 'https://example.com';
    scene.replaceAllElements([cardWithLink]);
    assert.equal(shapeCache.has(cardWithLink), false, `${rel}: newly added key must NOT migrate cache`);

    shapeCache.set(cardWithLink, { sets: ['linked'] });
    const deletedCard = JSON.parse(JSON.stringify(cardWithLink));
    deletedCard.isDeleted = true;
    scene.replaceAllElements([deletedCard]);
    assert.equal(shapeCache.has(deletedCard), false, `${rel}: isDeleted flip must NOT migrate cache`);

    // 4. Non-plain object values (Date/Map) and depth > 5 nesting safely reject migration
    const cardWithDateA = { ...prevCard, id: 'card-date', customData: { when: new Date(1000) } };
    scene.replaceAllElements([cardWithDateA]);
    shapeCache.set(cardWithDateA, { sets: ['date'] });
    const cardWithDateB = { ...prevCard, id: 'card-date', x: 500, customData: { when: new Date(1000) } };
    scene.replaceAllElements([cardWithDateB]);
    assert.equal(shapeCache.has(cardWithDateB), false, `${rel}: non-plain Date object must NOT migrate cache`);

    const deepObj = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
    const cardDeepA = { ...prevCard, id: 'card-deep', customData: deepObj };
    scene.replaceAllElements([cardDeepA]);
    shapeCache.set(cardDeepA, { sets: ['deep'] });
    const cardDeepB = { ...prevCard, id: 'card-deep', x: 500, customData: JSON.parse(JSON.stringify(deepObj)) };
    scene.replaceAllElements([cardDeepB]);
    // 5. DB-restored boundElements: [] vs live WS boundElements: null MUST migrate caches (while [] -> [binding] MUST NOT)
    const restoredText = Object.freeze({
      id: 'txt-unbound',
      type: 'text',
      x: 50,
      y: 60,
      width: 100,
      height: 24,
      text: 'Hello',
      originalText: 'Hello',
      fontSize: 20,
      fontFamily: 1,
      boundElements: Object.freeze([]),
      groupIds: Object.freeze([]),
      version: 1,
      versionNonce: 3001,
      updated: 1000,
      index: 'a3',
      isDeleted: false,
    });
    scene.replaceAllElements([restoredText]);
    const textCanvasEntry = Object.freeze({ element: restoredText, canvas: { tag: 'txt-canvas' }, zoomValue: 1, theme: 'light' });
    shapeCache.set(restoredText, null);
    canvasCache.set(restoredText, textCanvasEntry);
    const liveWsText = {
      ...restoredText,
      x: 120,
      y: 140,
      boundElements: null,
      version: 2,
      versionNonce: 3002,
      updated: 2000,
    };
    scene.replaceAllElements([liveWsText]);
    assert.equal(shapeCache.has(liveWsText), true, `${rel}: boundElements [] -> null pure translation must migrate ShapeCache`);
    assert.equal(
      (canvasCache.get(liveWsText) as { canvas: unknown; element: unknown } | undefined)?.canvas,
      textCanvasEntry.canvas,
      `${rel}: boundElements [] -> null pure translation must migrate elementWithCanvasCache`
    );
    assert.equal(
      (canvasCache.get(liveWsText) as { element: unknown }).element,
      liveWsText,
      `${rel}: migrated elementWithCanvas.element must point to liveWsText`
    );
    const boundAfterAttach = {
      ...liveWsText,
      boundElements: [{ id: 'arr-9', type: 'arrow' }],
      version: 3,
    };
    scene.replaceAllElements([boundAfterAttach]);
    assert.equal(canvasCache.has(boundAfterAttach), false, `${rel}: null -> non-empty boundElements must NOT migrate cache`);
  }
});

test('Item 3: patched handleWheel coalescing preserves non-linear MAX_STEP/log10 pinch curve 1:1, shiftKey pan, sync preventDefault, and unmount cancel', async () => {
  const absPath = path.join(root, 'node_modules/@excalidraw/excalidraw/dist/dev/index.js');
  const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);

  const getStateForZoomSlice = extractFunctionSlice(
    code,
    'var getStateForZoom = ({',
    '    zoom: {\n      value: nextZoom\n    }\n  };\n};'
  );
  const wheelSlice = extractFunctionSlice(
    code,
    '    __publicField(this, "_wheelRafId", null);',
    '        this._wheelRafId = window.requestAnimationFrame(this._flushPendingWheel);\n      }\n    });'
  );

  // Reference uncoalesced single-event step matching upstream Excalidraw 0.18.1 exactly
  function referenceZoomStep(
    state: { zoom: { value: number }; scrollX: number; scrollY: number; offsetLeft: number; offsetTop: number },
    deltaY: number,
    viewportX: number,
    viewportY: number
  ) {
    const ZOOM_STEP = 0.1;
    const sign = Math.sign(deltaY);
    const MAX_STEP = ZOOM_STEP * 100;
    const absDelta = Math.abs(deltaY);
    const delta = absDelta > MAX_STEP ? MAX_STEP * sign : deltaY;
    let newZoom = state.zoom.value - delta / 100;
    newZoom += Math.log10(Math.max(1, state.zoom.value)) * -sign * Math.min(1, absDelta / 20);
    const nextZoom = Math.min(30, Math.max(0.1, Number(newZoom.toFixed(6))));
    const appLayerX = viewportX - state.offsetLeft;
    const appLayerY = viewportY - state.offsetTop;
    return {
      ...state,
      scrollX: state.scrollX + (appLayerX - appLayerX / state.zoom.value) - (appLayerX - appLayerX / nextZoom),
      scrollY: state.scrollY + (appLayerY - appLayerY / state.zoom.value) - (appLayerY - appLayerY / nextZoom),
      zoom: { value: nextZoom },
    };
  }

  class FakeCanvas {}
  class FakeTextArea {}
  class FakeIframe {}
  const rafQueue = new Map<number, () => void>();
  let rafId = 1;
  let resetDebouncedCalls = 0;

  const sandbox = {
    HTMLCanvasElement: FakeCanvas,
    HTMLTextAreaElement: FakeTextArea,
    HTMLIFrameElement: FakeIframe,
    KEYS: { CTRL_OR_CMD: 'metaKey' },
    ZOOM_STEP: 0.1,
    isPanning: false,
    __publicField: (obj: Record<string, unknown>, key: string, val: unknown) => {
      obj[key] = val;
    },
    __hidesignFlushInRaf: (cb: () => void) => cb(),
    getNormalizedZoom: (z: number) => Math.min(30, Math.max(0.1, Number(z.toFixed(6)))),
    window: {
      requestAnimationFrame: (cb: () => void) => {
        const id = rafId++;
        rafQueue.set(id, cb);
        return id;
      },
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    onResetDebounced: () => {
      resetDebouncedCalls += 1;
    },
    AppWheelHarness: null as unknown,
  };

  const unmountSlice = extractFunctionSlice(
    code,
    '    this.unmounted = true;\n    if (this._wheelRafId !== null) {',
    '    this._wheelZoomDeltas.length = 0;'
  );

  const AppWheelHarness = vm.runInNewContext(
    `${getStateForZoomSlice}
    (class AppWheelHarness {
      constructor() {
        this.unmounted = false;
        this.lastViewportPosition = { x: 640, y: 420 };
        this.state = { zoom: { value: 1.5 }, scrollX: 100, scrollY: -50, offsetLeft: 40, offsetTop: 20, shouldCacheIgnoreZoom: false };
        this.translateCalls = 0;
        ${wheelSlice}
      }
      translateCanvas(updater) {
        this.translateCalls += 1;
        const patch = typeof updater === 'function' ? updater(this.state) : updater;
        this.state = { ...this.state, ...patch };
      }
      resetShouldCacheIgnoreZoomDebounced() {
        onResetDebounced();
      }
      unmount() {
        ${unmountSlice}
      }
    })`,
    sandbox
  ) as new () => {
    unmounted: boolean;
    _wheelRafId: number | null;
    state: { zoom: { value: number }; scrollX: number; scrollY: number; offsetLeft: number; offsetTop: number; shouldCacheIgnoreZoom: boolean };
    translateCalls: number;
    handleWheel: (ev: Record<string, unknown>) => void;
    unmount: () => void;
  };

  const app = new AppWheelHarness();
  const canvas = new FakeCanvas();

  // 1. Burst of 4 pinch-zoom events (including > MAX_STEP clamp) coalesced into 1 rAF
  const deltas = [-4, -18, -7, 12];
  let expected = { ...app.state };
  let preventedCount = 0;
  for (const dY of deltas) {
    expected = referenceZoomStep(expected, dY, 640, 420);
    app.handleWheel({
      target: canvas,
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      deltaX: 0,
      deltaY: dY,
      preventDefault: () => {
        preventedCount += 1;
      },
    });
  }
  assert.equal(preventedCount, 4, 'event.preventDefault() MUST run synchronously on every wheel event');
  assert.equal(rafQueue.size, 1, '4 wheel events in one frame must schedule only 1 rAF');
  assert.equal(app.translateCalls, 0, 'translateCanvas must wait for the coalesced rAF');

  // Flush the single rAF
  Array.from(rafQueue.values())[0]();
  rafQueue.clear();
  assert.equal(app.translateCalls, 1, '4 coalesced pinch events must invoke translateCanvas ONCE');
  assert.equal(resetDebouncedCalls, 1);
  assert.equal(app.state.shouldCacheIgnoreZoom, true);
  assert.ok(Math.abs(app.state.zoom.value - expected.zoom.value) < 1e-9, 'sequential zoom curve must match 1:1');
  assert.ok(Math.abs(app.state.scrollX - expected.scrollX) < 1e-9, 'scrollX focal projection must match 1:1');
  assert.ok(Math.abs(app.state.scrollY - expected.scrollY) < 1e-9, 'scrollY focal projection must match 1:1');

  // 2. shiftKey folds deltaY (or fallback deltaX on Mac) into horizontal pan
  const scrollXBefore = app.state.scrollX;
  const scrollYBefore = app.state.scrollY;
  app.handleWheel({
    target: canvas,
    ctrlKey: false,
    metaKey: false,
    shiftKey: true,
    deltaX: 0,
    deltaY: 30,
    preventDefault: () => {},
  });
  app.handleWheel({
    target: canvas,
    ctrlKey: false,
    metaKey: false,
    shiftKey: true,
    deltaX: 15,
    deltaY: 0,
    preventDefault: () => {},
  });
  assert.equal(rafQueue.size, 1);
  Array.from(rafQueue.values())[0]();
  rafQueue.clear();
  assert.ok(Math.abs(app.state.scrollX - (scrollXBefore - 45 / app.state.zoom.value)) < 1e-9);
  assert.equal(app.state.scrollY, scrollYBefore);

  // 3. Unmount cancels pending wheel rAF cleanly
  app.handleWheel({
    target: canvas,
    ctrlKey: true,
    metaKey: false,
    shiftKey: false,
    deltaX: 0,
    deltaY: -10,
    preventDefault: () => {},
  });
  assert.equal(rafQueue.size, 1);
  app.unmount();
  assert.equal(rafQueue.size, 0, 'unmount must cancel pending wheel rAF');
  assert.equal(app._wheelRafId, null);
});

test('Item 2A: patched _renderNewElementScene binds rough.canvas(NewElementCanvas) with directDrawFreedraw and balances context.save/restore', async () => {
  const absPath = path.join(root, 'node_modules/@excalidraw/excalidraw/dist/dev/index.js');
  const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
  const slice = extractFunctionSlice(
    code,
    'var __hidesignNewElementRoughCache = /* @__PURE__ */ new WeakMap();',
    '    } finally {\n      context.restore();\n    }\n  }\n};'
  );

  let saveCount = 0;
  let restoreCount = 0;
  const roughBoundCanvases: unknown[] = [];
  const renderCalls: Array<{ rc: unknown; renderConfig: Record<string, unknown> }> = [];
  let shouldThrow = false;

  const ctx = {
    save: () => {
      saveCount += 1;
    },
    restore: () => {
      restoreCount += 1;
    },
    scale: () => {},
    clearRect: () => {},
  };

  const sandbox = {
    rough: {
      canvas: (c: unknown) => {
        roughBoundCanvases.push(c);
        return { boundTo: c };
      },
    },
    getNormalizedCanvasDimensions: () => [800, 600],
    bootstrapCanvas: () => ctx,
    renderElement: (
      _el: unknown,
      _em: unknown,
      _aem: unknown,
      rc: unknown,
      _ctx: unknown,
      renderConfig: Record<string, unknown>
    ) => {
      renderCalls.push({ rc, renderConfig });
      if (shouldThrow) throw new Error('boom');
    },
    _renderNewElementScene: null as unknown,
  };
  vm.runInNewContext(slice, sandbox);
  const _renderNewElementScene = sandbox._renderNewElementScene as (args: Record<string, unknown>) => void;

  const newCanvas = { id: 'new-element-canvas' };
  const staticRc = { boundTo: 'static-canvas' };
  const baseRenderConfig = { isExporting: false, renderGrid: false };

  // 1. Freedraw element uses NewElementCanvas-bound rough.canvas(newCanvas) + directDrawFreedraw: true (NOT isExporting!)
  _renderNewElementScene({
    canvas: newCanvas,
    rc: staticRc,
    newElement: { type: 'freedraw' },
    elementsMap: new Map(),
    allElementsMap: new Map(),
    scale: 2,
    appState: { zoom: { value: 1 } },
    renderConfig: baseRenderConfig,
  });
  _renderNewElementScene({
    canvas: newCanvas,
    rc: staticRc,
    newElement: { type: 'freedraw' },
    elementsMap: new Map(),
    allElementsMap: new Map(),
    scale: 2,
    appState: { zoom: { value: 1 } },
    renderConfig: baseRenderConfig,
  });
  assert.equal(roughBoundCanvases.length, 1, 'rough.canvas(newCanvas) must be cached per canvas in WeakMap');
  assert.equal(roughBoundCanvases[0], newCanvas);
  assert.notEqual(renderCalls[0].rc, staticRc, 'must NOT draw freedraw fills onto StaticCanvas rc');
  assert.equal((renderCalls[0].rc as { boundTo: unknown }).boundTo, newCanvas);
  assert.equal(renderCalls[0].renderConfig.directDrawFreedraw, true);
  assert.equal(renderCalls[0].renderConfig.isExporting, false);
  assert.equal(saveCount, 2);
  assert.equal(restoreCount, 2, 'context.restore() must balance context.save() on every frame');

  // 2. Non-freedraw element keeps original rc & does not set directDrawFreedraw
  _renderNewElementScene({
    canvas: newCanvas,
    rc: staticRc,
    newElement: { type: 'rectangle' },
    elementsMap: new Map(),
    allElementsMap: new Map(),
    scale: 2,
    appState: { zoom: { value: 1 } },
    renderConfig: baseRenderConfig,
  });
  assert.equal(renderCalls[2].rc, staticRc);
  assert.equal(renderCalls[2].renderConfig.directDrawFreedraw, undefined);
  assert.equal(saveCount, 3);
  assert.equal(restoreCount, 3);

  // 3. Even if renderElement throws, finally still calls context.restore()
  shouldThrow = true;
  assert.throws(() => {
    _renderNewElementScene({
      canvas: newCanvas,
      rc: staticRc,
      newElement: { type: 'freedraw' },
      elementsMap: new Map(),
      allElementsMap: new Map(),
      scale: 2,
      appState: { zoom: { value: 1 } },
      renderConfig: baseRenderConfig,
    });
  }, /boom/);
  assert.equal(saveCount, 4);
  assert.equal(restoreCount, 4);
});

test('Item 3: patched LaserTrails (dev & prod) runs at 0Hz idle, skips non-laser peers, ends trail on laser exit, cleans up last collaborator, and stops all collabTrails on stop(); LayerUI skips zoom during shouldCacheIgnoreZoom', async () => {
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    // 1. LaserTrails behavioral test (dev & prod)
    const laserSlice = isDev
      ? extractFunctionSlice(code, 'var LaserTrails = class {', '  }\n};\n\n// element/textWysiwyg.tsx')
          .replace(/\n\n\/\/ element\/textWysiwyg\.tsx$/, '')
      : 'var LaserTrails = ' +
        extractFunctionSlice(
          code,
          'var Pd=class{constructor(o,t){this.animationFrameHandler=o',
          'this.collabTrails.delete(o))}}};'
        ).slice('var Pd='.length);

    const afStarts: unknown[] = [];
    const afStops: unknown[] = [];
    const createdTrails: Array<{ stopped: boolean; started: boolean; hasCurrentTrail: boolean; paths: string[] }> = [];

    class FakeAnimatedTrail {
      stopped = false;
      started = false;
      hasCurrentTrail = false;
      lastPoint: [number, number] | null = null;
      paths: string[] = [];
      start() {
        this.started = true;
      }
      stop() {
        this.stopped = true;
      }
      startPath(x: number, y: number) {
        this.hasCurrentTrail = true;
        this.lastPoint = [x, y];
        this.paths.push(`start:${x},${y}`);
      }
      addPointToPath(x: number, y: number) {
        this.lastPoint = [x, y];
        this.paths.push(`add:${x},${y}`);
      }
      hasLastPoint(x: number, y: number) {
        return Boolean(this.lastPoint && this.lastPoint[0] === x && this.lastPoint[1] === y);
      }
      endPath() {
        this.hasCurrentTrail = false;
        this.lastPoint = null;
        this.paths.push('end');
      }
    }

    const trailCtor = function () {
      const t = new FakeAnimatedTrail();
      createdTrails.push(t);
      return t;
    };
    const laserSandbox = {
      __publicField: (obj: Record<string, unknown>, key: string, val: unknown) => {
        obj[key] = val;
      },
      C: (obj: Record<string, unknown>, key: string, val: unknown) => {
        obj[key] = val;
      },
      DEFAULT_LASER_COLOR: '#ff0000',
      Yd: '#ff0000',
      easeOut: (x: number) => x,
      Zr: (x: number) => x,
      getClientColor: () => '#00ff00',
      Tn: () => '#00ff00',
      AnimatedTrail: trailCtor,
      An: trailCtor,
      LaserTrails: null as unknown,
    };
    vm.runInNewContext(laserSlice, laserSandbox);
    const LaserTrails = laserSandbox.LaserTrails as new (
      af: { register: () => void; start: (k: unknown) => void; stop: (k: unknown) => void },
      app: { state: { collaborators: Map<string, Record<string, unknown>> } }
    ) => {
      start: (container: unknown) => void;
      stop: () => void;
      updateCollabTrails: () => void;
      collabTrails: Map<string, FakeAnimatedTrail>;
    };

    const collaborators = new Map<string, Record<string, unknown>>();
    const af = {
      register: () => {},
      start: (k: unknown) => afStarts.push(k),
      stop: (k: unknown) => afStops.push(k),
    };
    const lt = new LaserTrails(af, { state: { collaborators } });

    // start() in solo mode must NOT register LaserTrails into AnimationFrameHandler (0Hz idle!)
    lt.start({ tag: 'svg' });
    assert.equal(afStarts.length, 0, `${rel}: LaserTrails.start() must NOT start an infinite 120Hz rAF loop`);

    // Selection-only collaborator (no laser pointer) must NOT allocate an AnimatedTrail!
    collaborators.set('peer-sel', { selectedElementIds: { 'card-1': true }, button: 'up' });
    lt.updateCollabTrails();
    assert.equal(lt.collabTrails.size, 0, `${rel}: selection-only collaborator must not create AnimatedTrail`);
    collaborators.clear();

    // Collaborator joins with active laser -> event-driven updateCollabTrails() starts their trail
    collaborators.set('peer-1', { pointer: { x: 10, y: 20, tool: 'laser' }, button: 'down', selectedElementIds: { 'card-1': true } });
    lt.updateCollabTrails();
    assert.equal(lt.collabTrails.size, 1);
    assert.deepEqual(lt.collabTrails.get('peer-1')?.paths, ['start:10,20']);
    assert.equal(lt.collabTrails.get('peer-1')?.hasCurrentTrail, true);

    // Collaborator switches away from laser tool while STILL remaining in collaborators (selection active) -> MUST call endPath() so AnimatedTrail decays & stops instead of spinning at 120Hz forever!
    collaborators.set('peer-1', { selectedElementIds: { 'card-1': true }, button: 'up' });
    lt.updateCollabTrails();
    assert.equal(lt.collabTrails.get('peer-1')?.hasCurrentTrail, false, `${rel}: switching off laser must call endPath()`);
    assert.deepEqual(lt.collabTrails.get('peer-1')?.paths, ['start:10,20', 'end']);

    // Last collaborator leaves (collaborators.size === 0 while collabTrails.size === 1) -> MUST clean up!
    collaborators.clear();
    lt.updateCollabTrails();
    assert.equal(lt.collabTrails.size, 0, `${rel}: last collaborator leaving must stop and delete their trail`);
    assert.equal(createdTrails[createdTrails.length - 1].stopped, true);

    // Unmount stop() stops & clears all active collabTrails
    collaborators.set('peer-2', { pointer: { x: 5, y: 5, tool: 'laser' }, button: 'down' });
    lt.updateCollabTrails();
    assert.equal(lt.collabTrails.size, 1);
    const peer2Trail = lt.collabTrails.get('peer-2')!;
    lt.stop();
    assert.equal(peer2Trail.stopped, true);
    assert.equal(lt.collabTrails.size, 0);

    // 2. LayerUI areEqual2 zoom-skip behavioral test (dev & prod)
    const layerSlice = isDev
      ? `${extractFunctionSlice(
          code,
          'var stripIrrelevantAppStateProps = (appState) => {',
          '  return ret;\n};'
        )}\n${extractFunctionSlice(
          code,
          'var areEqual2 = (prevProps, nextProps) => {',
          '  return __layerUiEqual;\n};'
        )}`
      : `var ${extractFunctionSlice(
          code,
          'A1=e=>{let{suggestedBindings:o,',
          'return!__eq&&o.app&&(o.app._hidesignLayerUiFrozen=!1),__eq}'
        )}; var areEqual2 = e5;`;

    const shallowEq = (
      a: Record<string, unknown>,
      b: Record<string, unknown>,
      comparators?: Record<string, (x: unknown, y: unknown) => boolean>
    ) => {
      const ak = Object.keys(a);
      const bk = Object.keys(b);
      if (ak.length !== bk.length) return false;
      return ak.every((k) => (comparators?.[k] ? comparators[k](a[k], b[k]) : a[k] === b[k]));
    };
    const layerSandbox = {
      isShallowEqual: shallowEq,
      rt: shallowEq,
      areEqual2: null as unknown,
    };
    vm.runInNewContext(layerSlice, layerSandbox);
    const areEqual2 = layerSandbox.areEqual2 as (
      prev: Record<string, unknown>,
      next: Record<string, unknown>
    ) => boolean;

    const baseAppState = {
      zoom: { value: 1 },
      shouldCacheIgnoreZoom: true,
      selectedElementIds: {},
      selectedGroupIds: {},
      scrollX: 0,
      scrollY: 0,
    };
    // Pinch-zoom active on both frames -> zoom change is ignored (0 LayerUI re-renders!)
    assert.equal(
      areEqual2(
        { children: null, canvas: null, appState: baseAppState },
        { children: null, canvas: null, appState: { ...baseAppState, zoom: { value: 1.45 } } }
      ),
      true,
      `${rel}: LayerUI must skip zoom comparison while shouldCacheIgnoreZoom is true`
    );
    // Pinch-zoom settled (shouldCacheIgnoreZoom: true -> false) -> LayerUI updates!
    assert.equal(
      areEqual2(
        { children: null, canvas: null, appState: baseAppState },
        {
          children: null,
          canvas: null,
          appState: { ...baseAppState, zoom: { value: 1.45 }, shouldCacheIgnoreZoom: false },
        }
      ),
      false,
      `${rel}: LayerUI must re-render when shouldCacheIgnoreZoom clears`
    );
    // Normal toolbar zoom click (shouldCacheIgnoreZoom: false on both) -> LayerUI updates!
    assert.equal(
      areEqual2(
        { children: null, canvas: null, appState: { ...baseAppState, shouldCacheIgnoreZoom: false } },
        {
          children: null,
          canvas: null,
          appState: { ...baseAppState, zoom: { value: 1.1 }, shouldCacheIgnoreZoom: false },
        }
      ),
      false,
      `${rel}: LayerUI must re-render on non-pinch zoom changes`
    );
  }
});

test('Item 3 (Tier 3B): __hidesignBatchDepth guards flushSync in rAF while keeping withBatchedUpdates + .flush() batched (dev & prod)', async () => {
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');
    const slice = isDev
      ? extractFunctionSlice(code, 'var __hidesignBatchDepth = 0;', '  });\n};')
      : extractFunctionSlice(
          code,
          'var __hidesignBatchDepth=0,',
          'Ad=e=>Un(o=>{__hidesignFlushInRaf(()=>e(o))}),'
        ).replace(/,$/, ';');

    const log: string[] = [];
    const pending: Array<() => void> = [];
    const makeThrottled = (fn: (ev: unknown) => void) => {
      let last: unknown = null;
      let queued = false;
      const wrapped = (ev: unknown) => {
        last = ev;
        if (!queued) {
          queued = true;
          pending.push(() => {
            queued = false;
            const a = last;
            last = null;
            fn(a);
          });
        }
      };
      wrapped.flush = () => {
        if (queued) {
          queued = false;
          const a = last;
          last = null;
          pending.length = 0;
          fn(a);
        }
      };
      return wrapped;
    };

    const sandbox = {
      flushSync2: (cb: () => void) => {
        log.push('flushSync:start');
        cb();
        log.push('flushSync:end');
      },
      _n: (cb: () => void) => {
        log.push('flushSync:start');
        cb();
        log.push('flushSync:end');
      },
      unstable_batchedUpdates2: (cb: (ev?: unknown) => void, ev?: unknown) => {
        log.push('batched:start');
        cb(ev);
        log.push('batched:end');
      },
      H1: (cb: (ev?: unknown) => void, ev?: unknown) => {
        log.push('batched:start');
        cb(ev);
        log.push('batched:end');
      },
      throttleRAF: makeThrottled,
      Un: makeThrottled,
      withBatchedUpdates: null as unknown,
      withBatchedUpdatesThrottled: null as unknown,
      Fe: null as unknown,
      Ad: null as unknown,
    };

    vm.runInNewContext(slice, sandbox);
    const withBatched = (isDev ? sandbox.withBatchedUpdates : sandbox.Fe) as (
      fn: (ev: unknown) => void
    ) => (ev: unknown) => void;
    const withThrottled = (isDev ? sandbox.withBatchedUpdatesThrottled : sandbox.Ad) as (
      fn: (ev: unknown) => void
    ) => ((ev: unknown) => void) & { flush: () => void };

    // 1. Normal rAF delivery uses flushSync
    const onMove = withThrottled((ev) => log.push(`move:${ev}`));
    onMove('frame-1');
    assert.equal(pending.length, 1);
    pending.shift()!();
    assert.deepEqual(log, ['flushSync:start', 'move:frame-1', 'flushSync:end'], `${rel}: rAF tick must use flushSync`);

    // 2. Calling onMove.flush() inside withBatchedUpdates (pointerup teardown) must stay batched with ZERO flushSync!
    log.length = 0;
    onMove('frame-2');
    const onPointerUp = withBatched(() => {
      log.push('pointerup:before');
      onMove.flush();
      log.push('pointerup:after');
    });
    onPointerUp(null);
    assert.deepEqual(
      log,
      ['batched:start', 'pointerup:before', 'batched:start', 'move:frame-2', 'batched:end', 'pointerup:after', 'batched:end'],
      `${rel}: pointerup flush inside withBatchedUpdates must NOT invoke flushSync`
    );

    // 3. Throwing inside flushSync or withBatchedUpdates still restores __hidesignBatchDepth to 0
    log.length = 0;
    const throwing = withBatched(() => {
      throw new Error('inner-err');
    });
    assert.throws(() => throwing(null), /inner-err/);
    onMove('frame-3');
    pending.shift()!();
    assert.deepEqual(log, ['batched:start', 'flushSync:start', 'move:frame-3', 'flushSync:end'], `${rel}: depth must recover after throw`);
  }
});

test('Safari trackpad pinch-zoom (dev & prod) shares unified viewport rAF scheduler with handleWheel, survives stray pointermove, flushes safely in onGestureEnd, and cleans up on unmount', async () => {
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const batchSlice = isDev
      ? extractFunctionSlice(code, 'var __hidesignBatchDepth = 0;', '  });\n};')
      : extractFunctionSlice(
          code,
          'var __hidesignBatchDepth=0,',
          'Ad=e=>Un(o=>{__hidesignFlushInRaf(()=>e(o))}),'
        ).replace(/,$/, ';');

    const getStateForZoomSlice = isDev
      ? extractFunctionSlice(
          code,
          'var getStateForZoom = ({',
          '    zoom: {\n      value: nextZoom\n    }\n  };\n};'
        )
      : extractFunctionSlice(
          code,
          'var Qo=({viewportX:e,viewportY:o,nextZoom:t},r)=>{',
          'zoom:{value:t}}};'
        );

    const gestureSlice = isDev
      ? extractFunctionSlice(
          code,
          '    // fires only on Safari\n    __publicField(this, "onGestureStart",',
          '      gesture.initialScale = null;\n    }));'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onGestureStart",Fe(',
          'fe.initialScale=null}));'
        );

    const wheelSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "_wheelRafId", null);',
          '        this._wheelRafId = window.requestAnimationFrame(this._flushPendingWheel);\n      }\n    });'
        )
      : extractFunctionSlice(
          code,
          'C(this,"_wheelRafId",null);',
          'this._wheelRafId=window.requestAnimationFrame(this._flushPendingWheel))});'
        );

    const blurSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "onBlur", withBatchedUpdates(() => {',
          '      this.setState((prevState) => prevState.cursorButton === "down" ? { isBindingEnabled: true, cursorButton: "up" } : { isBindingEnabled: true });\n    }));'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onBlur",Fe(()=>{',
          'this.setState(__ps=>__ps.cursorButton==="down"?{isBindingEnabled:!0,cursorButton:"up"}:{isBindingEnabled:!0})}));'
        );

    const unmountSlice = isDev
      ? extractFunctionSlice(
          code,
          '    this.unmounted = true;\n    if (this._wheelRafId !== null) {',
          '    this.resetShouldCacheIgnoreZoomDebounced?.cancel?.();'
        )
      : extractFunctionSlice(
          code,
          'this.unmounted=!0,this._wheelRafId!==null&&',
          'this.resetShouldCacheIgnoreZoomDebounced?.cancel?.(),'
        ).replace(/,$/, ';');

    class FakeCanvas {}
    class FakeTextArea {}
    class FakeIframe {}

    const rafQueue = new Map<number, () => void>();
    let rafId = 1;
    let flushSyncCount = 0;
    let batchedCount = 0;
    let resetDebouncedCalls = 0;
    let resetDebouncedCancels = 0;
    let useRaf = true;
    const gestureObj: { pointers: Map<number, { x: number; y: number }>; initialScale: number | null } = {
      pointers: new Map(),
      initialScale: null,
    };
    const normalizeZoom = (z: number) => Math.min(30, Math.max(0.1, Number(z.toFixed(6))));

    const sandbox: Record<string, unknown> = {
      HTMLCanvasElement: FakeCanvas,
      HTMLTextAreaElement: FakeTextArea,
      HTMLIFrameElement: FakeIframe,
      KEYS: { CTRL_OR_CMD: 'metaKey' },
      y: { CTRL_OR_CMD: 'metaKey' },
      ZOOM_STEP: 0.1,
      Fn: 0.1,
      isPanning: false,
      ll: false,
      isDraggingScrollBar: false,
      Dg: false,
      isHoldingSpace: false,
      Mn: false,
      gesture: gestureObj,
      fe: gestureObj,
      makeNextSelectedElementIds: (next: Record<string, boolean>) => ({ ...next }),
      Ee: (next: Record<string, boolean>) => ({ ...next }),
      __publicField: (obj: Record<string, unknown>, key: string, val: unknown) => {
        obj[key] = val;
      },
      C: (obj: Record<string, unknown>, key: string, val: unknown) => {
        obj[key] = val;
      },
      getNormalizedZoom: normalizeZoom,
      Ao: normalizeZoom,
      flushSync2: (cb: () => void) => {
        flushSyncCount += 1;
        cb();
      },
      _n: (cb: () => void) => {
        flushSyncCount += 1;
        cb();
      },
      unstable_batchedUpdates2: (cb: (ev?: unknown) => void, ev?: unknown) => {
        batchedCount += 1;
        cb(ev);
      },
      H1: (cb: (ev?: unknown) => void, ev?: unknown) => {
        batchedCount += 1;
        cb(ev);
      },
      throttleRAF: (fn: unknown) => fn,
      Un: (fn: unknown) => fn,
      window: {
        get requestAnimationFrame() {
          return useRaf
            ? (cb: () => void) => {
                const id = rafId++;
                rafQueue.set(id, cb);
                return id;
              }
            : undefined;
        },
      },
      cancelAnimationFrame: (id: number) => {
        rafQueue.delete(id);
      },
      onResetDebounced: () => {
        resetDebouncedCalls += 1;
      },
      onResetDebouncedCancel: () => {
        resetDebouncedCancels += 1;
      },
    };

    const AppSafariHarness = vm.runInNewContext(
      `${batchSlice}
      ${getStateForZoomSlice}
      (class AppSafariHarness {
        constructor() {
          this.unmounted = false;
          this.lastViewportPosition = { x: 640, y: 420 };
          this.state = {
            zoom: { value: 1 },
            scrollX: 100,
            scrollY: -50,
            offsetLeft: 40,
            offsetTop: 20,
            shouldCacheIgnoreZoom: false,
            selectedElementIds: { a: true },
            previousSelectedElementIds: { a: true },
            activeEmbeddable: { element: { id: 'e1' }, state: 'active' },
          };
          this.translateCalls = 0;
          this.setStateCalls = 0;
          this.shouldCacheHistory = [];
          this.deferSetState = false;
          this.queuedUpdaters = [];
          const resetFn = () => {
            onResetDebounced();
          };
          resetFn.cancel = () => {
            onResetDebouncedCancel();
          };
          this.resetShouldCacheIgnoreZoomDebounced = resetFn;
          ${wheelSlice}
          ${gestureSlice}
          ${blurSlice}
        }
        isTouchScreenMultiTouchGesture() {
          return gesture.pointers.size >= 2;
        }
        applyStatePatch(updater) {
          const patch = typeof updater === 'function' ? updater(this.state) : updater;
          if (patch) {
            this.state = { ...this.state, ...patch };
            if ('shouldCacheIgnoreZoom' in patch) {
              this.shouldCacheHistory.push(patch.shouldCacheIgnoreZoom);
            }
          }
        }
        flushQueuedSetState() {
          const q = this.queuedUpdaters.splice(0);
          for (let i = 0; i < q.length; i++) {
            this.applyStatePatch(q[i]);
          }
        }
        setState(updater) {
          this.setStateCalls += 1;
          if (this.deferSetState) {
            this.queuedUpdaters.push(updater);
            return;
          }
          this.applyStatePatch(updater);
        }
        translateCanvas(updater) {
          this.translateCalls += 1;
          this.setState(updater);
        }
        unmount() {
          ${unmountSlice}
        }
      })`,
      sandbox
    ) as new () => {
      unmounted: boolean;
      _wheelRafId: number | null;
      _safariGestureInitialScale: number | null;
      _gesturePendingScale: number | null;
      _pendingZoomValue: number | null;
      _skipLayerUiZoom: boolean;
      state: {
        zoom: { value: number };
        scrollX: number;
        scrollY: number;
        offsetLeft: number;
        offsetTop: number;
        shouldCacheIgnoreZoom: boolean;
        selectedElementIds: Record<string, boolean>;
        previousSelectedElementIds: Record<string, boolean>;
        activeEmbeddable: unknown;
      };
      translateCalls: number;
      setStateCalls: number;
      shouldCacheHistory: boolean[];
      deferSetState: boolean;
      flushQueuedSetState: () => void;
      handleWheel: (ev: Record<string, unknown>) => void;
      onGestureStart: (ev: Record<string, unknown>) => void;
      onGestureChange: (ev: Record<string, unknown>) => void;
      onGestureEnd: (ev: Record<string, unknown>) => void;
      onBlur: () => void;
      unmount: () => void;
    };

    const flushNextRaf = () => {
      assert.equal(rafQueue.size, 1, `${rel}: expected exactly 1 scheduled rAF`);
      const cb = Array.from(rafQueue.values())[0];
      rafQueue.clear();
      cb();
    };

    const makeGestureEvent = (scale?: number) => {
      let prevented = 0;
      return {
        scale,
        preventDefault: () => {
          prevented += 1;
        },
        get prevented() {
          return prevented;
        },
      };
    };

    const app = new AppSafariHarness();
    const canvas = new FakeCanvas();

    // 1. Burst of 4 Safari gesturechange events coalesced into 1 rAF + 1 flushSync + 1 translateCanvas + shouldCacheIgnoreZoom: true
    const gs1 = makeGestureEvent(1);
    app.onGestureStart(gs1);
    assert.equal(gs1.prevented, 1, `${rel}: onGestureStart must preventDefault synchronously`);
    assert.equal(app._safariGestureInitialScale, 1);

    const gcEvents = [1.04, 1.11, 1.19, 1.25].map((s) => makeGestureEvent(s));
    for (const ev of gcEvents) {
      app.onGestureChange(ev);
      assert.equal(ev.prevented, 1, `${rel}: onGestureChange must preventDefault synchronously`);
    }
    assert.equal(rafQueue.size, 1, `${rel}: 4 gesturechange events must share 1 rAF`);
    assert.equal(app.translateCalls, 0, `${rel}: gesturechange must defer translateCanvas until rAF`);
    assert.equal(flushSyncCount, 0);

    flushNextRaf();
    assert.equal(flushSyncCount, 1, `${rel}: coalesced gesturechange burst must invoke flushSync ONCE`);
    assert.equal(app.translateCalls, 1, `${rel}: coalesced gesturechange burst must invoke translateCanvas ONCE`);
    assert.equal(resetDebouncedCalls, 1);
    assert.equal(app.state.shouldCacheIgnoreZoom, true, `${rel}: Safari pinch must set shouldCacheIgnoreZoom: true`);
    assert.ok(Math.abs(app.state.zoom.value - 1.25) < 1e-9);

    // 2. Stray handleCanvasPointerMove clearing module-level gesture.initialScale = null MUST NOT drop Safari pinch!
    gestureObj.initialScale = null;
    const gcAfterStrayPointerMove = makeGestureEvent(1.5);
    app.onGestureChange(gcAfterStrayPointerMove);
    assert.equal(rafQueue.size, 1);
    flushNextRaf();
    assert.ok(
      Math.abs(app.state.zoom.value - 1.5) < 1e-9,
      `${rel}: Safari pinch must survive stray pointermove clearing gesture.initialScale`
    );
    assert.equal(flushSyncCount, 2);

    // 3. Interleaved wheel pan + Safari gesturechange in the SAME frame -> 1 rAF, 1 flushSync, 1 translateCanvas!
    const scrollXBefore = app.state.scrollX;
    const scrollYBefore = app.state.scrollY;
    const zoomBefore = app.state.zoom.value;
    flushSyncCount = 0;
    app.translateCalls = 0;
    resetDebouncedCalls = 0;

    app.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 30,
      deltaY: -15,
      preventDefault: () => {},
    });
    app.onGestureChange(makeGestureEvent(1.8));
    assert.equal(rafQueue.size, 1, `${rel}: wheel + gesturechange in same frame must share 1 rAF`);
    flushNextRaf();
    assert.equal(flushSyncCount, 1, `${rel}: interleaved wheel + gesturechange must trigger ONLY 1 flushSync`);
    assert.equal(app.translateCalls, 1, `${rel}: interleaved wheel + gesturechange must trigger ONLY 1 translateCanvas`);
    assert.equal(resetDebouncedCalls, 1);
    assert.ok(Math.abs(app.state.zoom.value - 1.8) < 1e-9);
    // Verify exact pan-then-focal-zoom math
    const appLayerX = 640 - 40;
    const appLayerY = 420 - 20;
    const expectedScrollX =
      scrollXBefore - 30 / zoomBefore + (appLayerX - appLayerX / zoomBefore) - (appLayerX - appLayerX / 1.8);
    const expectedScrollY =
      scrollYBefore - -15 / zoomBefore + (appLayerY - appLayerY / zoomBefore) - (appLayerY - appLayerY / 1.8);
    assert.ok(Math.abs(app.state.scrollX - expectedScrollX) < 1e-9, `${rel}: interleaved scrollX exact`);
    assert.ok(Math.abs(app.state.scrollY - expectedScrollY) < 1e-9, `${rel}: interleaved scrollY exact`);

    // 3b. Reverse order (gesturechange FIRST, then wheel pan) -> STILL 1 rAF, 1 flushSync, 1 translateCanvas!
    flushSyncCount = 0;
    app.translateCalls = 0;
    app.onGestureChange(makeGestureEvent(2.0));
    app.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 18,
      deltaY: 9,
      preventDefault: () => {},
    });
    assert.equal(rafQueue.size, 1);
    flushNextRaf();
    assert.equal(flushSyncCount, 1, `${rel}: gesturechange + wheel must trigger ONLY 1 flushSync`);
    assert.equal(app.translateCalls, 1);
    assert.ok(Math.abs(app.state.zoom.value - 2.0) < 1e-9);

    // 4. onGestureEnd flushes pending final gesture scale inside withBatchedUpdates (0 flushSync!),
    //    never synchronously sets shouldCacheIgnoreZoom: false, calls resetShouldCacheIgnoreZoomDebounced(),
    //    and clears _safariGestureInitialScale + gesture.initialScale!
    flushSyncCount = 0;
    batchedCount = 0;
    app.translateCalls = 0;
    resetDebouncedCalls = 0;
    app.shouldCacheHistory.length = 0;

    app.onGestureChange(makeGestureEvent(2.25));
    assert.equal(rafQueue.size, 1);
    const ge1 = makeGestureEvent(2.25);
    app.onGestureEnd(ge1);
    assert.equal(ge1.prevented, 1, `${rel}: onGestureEnd must preventDefault synchronously`);
    assert.equal(rafQueue.size, 0, `${rel}: onGestureEnd must cancel pending rAF after flushing`);
    assert.equal(flushSyncCount, 0, `${rel}: onGestureEnd flush MUST stay batched (0 flushSync inside withBatchedUpdates)`);
    assert.ok(batchedCount >= 2, `${rel}: onGestureEnd + __hidesignFlushInRaf must use unstable_batchedUpdates`);
    assert.equal(app.translateCalls, 1, `${rel}: onGestureEnd must flush final pending scale`);
    assert.ok(Math.abs(app.state.zoom.value - 2.25) < 1e-9);
    assert.equal(app.state.shouldCacheIgnoreZoom, true, `${rel}: onGestureEnd must NOT synchronously reset shouldCacheIgnoreZoom to false`);
    assert.deepEqual(Array.from(app.shouldCacheHistory), [true]);
    assert.equal(resetDebouncedCalls, 1);
    assert.equal(app._safariGestureInitialScale, null);
    assert.equal(app._gesturePendingScale, null);
    assert.equal(gestureObj.initialScale, null);

    // 5. Rapid consecutive pinch + onGestureEnd when no pending scale remains (still calls debounced reset, keeps cache hot)
    app.onGestureStart(makeGestureEvent(1));
    assert.ok(Math.abs((app._safariGestureInitialScale ?? 0) - 2.25) < 1e-9);
    app.onGestureChange(makeGestureEvent(0.8));
    flushNextRaf();
    assert.ok(Math.abs(app.state.zoom.value - 1.8) < 1e-9);
    resetDebouncedCalls = 0;
    app.translateCalls = 0;
    app.onGestureEnd(makeGestureEvent(0.8));
    assert.equal(app.translateCalls, 0);
    assert.equal(resetDebouncedCalls, 1, `${rel}: onGestureEnd with no pending scale must refresh resetShouldCacheIgnoreZoomDebounced`);
    assert.equal(app.state.shouldCacheIgnoreZoom, true, `${rel}: rapid consecutive pinches stay cache-hot`);

    // 6. Queued wheel zoom BEFORE onGestureStart (with React 18 deferred batched setState!):
    //    onGestureStart flushes it batched (0 flushSync!) & captures exact post-wheel baseline even before React commits!
    const preWheelZoom = app.state.zoom.value;
    const expectedAfterWheel = normalizeZoom(
      preWheelZoom - -10 / 100 + Math.log10(Math.max(1, preWheelZoom)) * 1 * Math.min(1, 10 / 20)
    );
    flushSyncCount = 0;
    app.handleWheel({
      target: canvas,
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      deltaX: 0,
      deltaY: -10,
      preventDefault: () => {},
    });
    assert.equal(rafQueue.size, 1);
    app.deferSetState = true;
    app.onGestureStart(makeGestureEvent(1));
    assert.equal(rafQueue.size, 0, `${rel}: onGestureStart must cancel & flush queued wheel zoom`);
    assert.equal(flushSyncCount, 0, `${rel}: onGestureStart wheel flush must stay batched (0 flushSync)`);
    assert.equal(app.state.zoom.value, preWheelZoom, `${rel}: simulate React 18 deferred batch commit`);
    assert.ok(
      Math.abs((app._safariGestureInitialScale ?? 0) - expectedAfterWheel) < 1e-9,
      `${rel}: onGestureStart baseline must equal post-wheel zoom even when setState is deferred`
    );
    app.deferSetState = false;
    app.flushQueuedSetState();
    assert.ok(Math.abs(app.state.zoom.value - expectedAfterWheel) < 1e-9);
    app.onGestureChange(makeGestureEvent(1.5));
    flushNextRaf();
    assert.ok(Math.abs(app.state.zoom.value - normalizeZoom(expectedAfterWheel * 1.5)) < 1e-9);
    app.onGestureEnd(makeGestureEvent(1.5));

    // 6b. Back-to-back onGestureEnd -> onGestureStart before React 18 async batched setState commits:
    //     second pinch must compose on top of first pinch's flushed zoom (1.0 * 1.5 * 1.2 = 1.8), NOT stale 1.0!
    app.state.zoom = { value: 1 };
    app.deferSetState = true;
    app.onGestureStart(makeGestureEvent(1));
    app.onGestureChange(makeGestureEvent(1.5));
    app.onGestureEnd(makeGestureEvent(1.5));
    assert.equal(app.state.zoom.value, 1, `${rel}: React 18 batched commit still pending`);
    assert.ok(Math.abs((app._pendingZoomValue ?? 0) - 1.5) < 1e-9, `${rel}: _pendingZoomValue tracks flushed 1.5 until commit`);
    app.onGestureStart(makeGestureEvent(1));
    assert.ok(
      Math.abs((app._safariGestureInitialScale ?? 0) - 1.5) < 1e-9,
      `${rel}: back-to-back onGestureStart must use pending 1.5 baseline instead of stale 1.0`
    );
    app.onGestureChange(makeGestureEvent(1.2));
    app.onGestureEnd(makeGestureEvent(1.2));
    app.deferSetState = false;
    app.flushQueuedSetState();
    assert.ok(Math.abs(app.state.zoom.value - 1.8) < 1e-9, `${rel}: back-to-back pinches must compose to 1.8 (180%)`);
    assert.equal(app._pendingZoomValue, null, `${rel}: committed updater clears _pendingZoomValue`);

    // 6c. Dropped gestureend on window blur: onBlur resets _safariGestureInitialScale, _gesturePendingScale,
    //     _pendingZoomValue, and gesture.initialScale so an orphaned gesturechange cannot snap zoom back!
    app.state.zoom = { value: 1 };
    app.onGestureStart(makeGestureEvent(1));
    app.onGestureChange(makeGestureEvent(1.5));
    flushNextRaf();
    assert.ok(Math.abs(app.state.zoom.value - 1.5) < 1e-9);
    // Simulate app switch dropping gestureend -> window blur
    app.onBlur();
    assert.equal(app._safariGestureInitialScale, null, `${rel}: onBlur must clear _safariGestureInitialScale`);
    assert.equal(app._gesturePendingScale, null, `${rel}: onBlur must clear _gesturePendingScale`);
    assert.equal(app._pendingZoomValue, null, `${rel}: onBlur must clear _pendingZoomValue`);
    assert.equal(gestureObj.initialScale, null, `${rel}: onBlur must clear module gesture.initialScale`);
    // User zooms to 2.0 via another mechanism, then an orphaned gesturechange(1.05) arrives
    app.state.zoom = { value: 2.0 };
    app.onGestureChange(makeGestureEvent(1.05));
    assert.equal(rafQueue.size, 0, `${rel}: orphaned gesturechange after blur must be ignored`);
    assert.equal(app.state.zoom.value, 2.0);

    // 7. Invalid scale values & isPanning guard & touchscreen multi-touch guard
    app.onGestureStart(makeGestureEvent(1));
    for (const badScale of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      const ev = makeGestureEvent(badScale);
      app.onGestureChange(ev);
      assert.equal(ev.prevented, 1);
    }
    assert.equal(rafQueue.size, 0, `${rel}: invalid event.scale values must not schedule rAF`);

    sandbox.isPanning = true;
    sandbox.ll = true;
    const panEv = makeGestureEvent(2);
    app.onGestureChange(panEv);
    assert.equal(panEv.prevented, 1, `${rel}: must still preventDefault while isPanning`);
    assert.equal(rafQueue.size, 0, `${rel}: must skip gesture zoom while isPanning`);
    sandbox.isPanning = false;
    sandbox.ll = false;
    app.onGestureEnd(makeGestureEvent(1));

    // Touchscreen 2-finger pinch (isTouchScreenMultiTouchGesture === true)
    gestureObj.pointers.set(1, { x: 100, y: 100 });
    gestureObj.pointers.set(2, { x: 200, y: 200 });
    app.onGestureStart(makeGestureEvent(1));
    assert.deepEqual(app.state.selectedElementIds, {}, `${rel}: touchscreen gesturestart clears selection`);
    assert.equal(app.state.activeEmbeddable, null);
    assert.equal(app._safariGestureInitialScale, null, `${rel}: touchscreen pinch must NOT set _safariGestureInitialScale`);
    assert.equal(gestureObj.initialScale, app.state.zoom.value, `${rel}: touchscreen pinch sets gesture.initialScale`);
    const touchGc = makeGestureEvent(1.4);
    app.onGestureChange(touchGc);
    assert.equal(touchGc.prevented, 1);
    assert.equal(rafQueue.size, 0, `${rel}: touchscreen gesturechange must be ignored by Safari trackpad path`);
    app.onGestureEnd(makeGestureEvent(1.4));
    assert.deepEqual(app.state.selectedElementIds, { a: true }, `${rel}: touchscreen gestureend restores selection`);
    assert.equal(gestureObj.initialScale, null);
    gestureObj.pointers.clear();

    // 8. SSR / no-rAF fallback flushes synchronously
    useRaf = false;
    app.onGestureStart(makeGestureEvent(1));
    const zoomBeforeSsr = app.state.zoom.value;
    app.onGestureChange(makeGestureEvent(0.5));
    assert.ok(Math.abs(app.state.zoom.value - normalizeZoom(zoomBeforeSsr * 0.5)) < 1e-9, `${rel}: no-rAF fallback must flush synchronously`);
    app.onGestureEnd(makeGestureEvent(0.5));
    useRaf = true;

    // 9. componentWillUnmount cancels pending gesture rAF, cancels debounce, and resets gesture & module fields
    resetDebouncedCancels = 0;
    app.onGestureStart(makeGestureEvent(1));
    app.onGestureChange(makeGestureEvent(1.4));
    assert.equal(rafQueue.size, 1);
    assert.notEqual(app._safariGestureInitialScale, null);
    assert.notEqual(app._gesturePendingScale, null);
    assert.notEqual(gestureObj.initialScale, null);
    app.unmount();
    assert.equal(rafQueue.size, 0, `${rel}: unmount must cancel pending Safari gesture rAF`);
    assert.equal(app._wheelRafId, null);
    assert.equal(app._safariGestureInitialScale, null);
    assert.equal(app._gesturePendingScale, null);
    assert.equal(app._pendingZoomValue, null);
    assert.equal(gestureObj.initialScale, null, `${rel}: unmount must clear leaked module gesture.initialScale`);
    assert.equal(resetDebouncedCancels, 1, `${rel}: unmount must cancel pending resetShouldCacheIgnoreZoomDebounced`);
  }
});

test('Keyboard & toolbar zoom (actionZoomIn / actionZoomOut / actionResetZoom in dev & prod) keep 0 mid-burst canvas reallocs while updating LayerUI zoom badge immediately and clearing cache on Cmd+0 reset', async () => {
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const getStateForZoomSlice = isDev
      ? extractFunctionSlice(
          code,
          'var getStateForZoom = ({',
          '    zoom: {\n      value: nextZoom\n    }\n  };\n};'
        )
      : extractFunctionSlice(
          code,
          'var Qo=({viewportX:e,viewportY:o,nextZoom:t},r)=>{',
          'zoom:{value:t}}};'
        );

    const actionsSlice = isDev
      ? extractFunctionSlice(
          code,
          'var actionZoomIn = register({',
          '  keyTest: (event) => (event.code === CODES.ZERO || event.code === CODES.NUM_ZERO) && (event[KEYS.CTRL_OR_CMD] || event.shiftKey)\n});'
        )
      : 'var ' +
        extractFunctionSlice(
          code,
          'pc=D({name:"zoomIn",',
          'keyTest:e=>(e.code===te.ZERO||e.code===te.NUM_ZERO)&&(e[y.CTRL_OR_CMD]||e.shiftKey)})'
        ) +
        ';';

    const layerSlice = isDev
      ? `${extractFunctionSlice(
          code,
          'var stripIrrelevantAppStateProps = (appState) => {',
          '  return ret;\n};'
        )}\n${extractFunctionSlice(
          code,
          'var areEqual2 = (prevProps, nextProps) => {',
          '  return __layerUiEqual;\n};'
        )}`
      : `var ${extractFunctionSlice(
          code,
          'A1=e=>{let{suggestedBindings:o,',
          'return!__eq&&o.app&&(o.app._hidesignLayerUiFrozen=!1),__eq}'
        )}; var areEqual2 = e5;`;

    const normalizeZoom = (z: number) => Math.min(30, Math.max(0.1, Number(z.toFixed(6))));
    const shallowEq = (
      a: Record<string, unknown>,
      b: Record<string, unknown>,
      comparators?: Record<string, (x: unknown, y: unknown) => boolean>
    ) => {
      const ak = Object.keys(a);
      const bk = Object.keys(b);
      if (ak.length !== bk.length) return false;
      return ak.every((k) => (comparators?.[k] ? comparators[k](a[k], b[k]) : a[k] === b[k]));
    };

    const sandbox: Record<string, unknown> = {
      register: (action: unknown) => action,
      D: (action: unknown) => action,
      ZoomInIcon: 'ZoomInIcon',
      am: 'ZoomInIcon',
      ZoomOutIcon: 'ZoomOutIcon',
      lm: 'ZoomOutIcon',
      ZoomResetIcon: 'ZoomResetIcon',
      kf: 'ZoomResetIcon',
      CaptureUpdateAction: { EVENTUALLY: 'EVENTUALLY' },
      L: { EVENTUALLY: 'EVENTUALLY' },
      ZOOM_STEP: 0.1,
      Fn: 0.1,
      MAX_ZOOM: 30,
      Xd: 30,
      MIN_ZOOM: 0.1,
      Kd: 0.1,
      CODES: { EQUAL: 'Equal', NUM_ADD: 'NumpadAdd', MINUS: 'Minus', NUM_SUBTRACT: 'NumpadSubtract', ZERO: 'Digit0', NUM_ZERO: 'Numpad0' },
      te: { EQUAL: 'Equal', NUM_ADD: 'NumpadAdd', MINUS: 'Minus', NUM_SUBTRACT: 'NumpadSubtract', ZERO: 'Digit0', NUM_ZERO: 'Numpad0' },
      KEYS: { CTRL_OR_CMD: 'metaKey' },
      y: { CTRL_OR_CMD: 'metaKey' },
      getNormalizedZoom: normalizeZoom,
      Ao: normalizeZoom,
      isShallowEqual: shallowEq,
      rt: shallowEq,
      jsx36: () => null,
      jsxs21: () => null,
      hc: () => null,
      oI: () => null,
      ToolButton: 'ToolButton',
      X: 'ToolButton',
      Tooltip: 'Tooltip',
      Ut: 'Tooltip',
      t: (s: string) => s,
      g: (s: string) => s,
      getShortcutKey: (s: string) => s,
      A: (s: string) => s,
      areEqual2: null,
    };

    vm.runInNewContext(`${getStateForZoomSlice}\n${actionsSlice}\n${layerSlice}`, sandbox);
    const zoomIn = (isDev ? sandbox.actionZoomIn : sandbox.pc) as {
      perform: (els: unknown[], appState: Record<string, unknown>, val: unknown, app?: Record<string, unknown>) => {
        appState: Record<string, unknown>;
        captureUpdate: string;
      };
    };
    const zoomOut = (isDev ? sandbox.actionZoomOut : sandbox.uc) as typeof zoomIn;
    const resetZoom = (isDev ? sandbox.actionResetZoom : sandbox.gc) as typeof zoomIn;
    const areEqual2 = sandbox.areEqual2 as (prev: Record<string, unknown>, next: Record<string, unknown>) => boolean;

    let debouncedCalls = 0;
    let debouncedCancels = 0;
    const resetDebounced = Object.assign(
      () => {
        debouncedCalls += 1;
      },
      {
        cancel: () => {
          debouncedCancels += 1;
        },
      }
    );
    const fakeApp: Record<string, unknown> = {
      _skipLayerUiZoom: true,
      _pendingZoomToken: 0,
      _pendingZoomValue: 1.5,
      resetShouldCacheIgnoreZoomDebounced: resetDebounced,
    };

    const baseState = {
      width: 1200,
      height: 800,
      offsetLeft: 20,
      offsetTop: 40,
      scrollX: 100,
      scrollY: 50,
      zoom: { value: 1 },
      userToFollow: { socketId: 'peer-1', username: 'Peer' },
      shouldCacheIgnoreZoom: false,
      selectedElementIds: {},
      selectedGroupIds: {},
    };

    // 1. First Cmd+ / toolbar + press -> zoom 1.0 -> 1.1, shouldCacheIgnoreZoom: true, debounce scheduled, LayerUI updates immediately!
    const res1 = zoomIn.perform([], baseState, null, fakeApp);
    assert.equal(res1.captureUpdate, 'EVENTUALLY');
    assert.equal(res1.appState.userToFollow, null);
    assert.equal((res1.appState.zoom as { value: number }).value, 1.1);
    assert.equal(res1.appState.shouldCacheIgnoreZoom, true, `${rel}: actionZoomIn must set shouldCacheIgnoreZoom: true`);
    assert.equal(fakeApp._skipLayerUiZoom, false, `${rel}: actionZoomIn must enable immediate LayerUI zoom display`);
    assert.equal(fakeApp._pendingZoomValue, null, `${rel}: actionZoomIn invalidates stale gesture pending zoom`);
    assert.equal(debouncedCalls, 1, `${rel}: actionZoomIn must schedule resetShouldCacheIgnoreZoomDebounced()`);
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: fakeApp, appState: baseState },
        { children: null, canvas: null, app: fakeApp, appState: res1.appState }
      ),
      false,
      `${rel}: first Cmd+/toolbar+ press updates LayerUI zoom display immediately`
    );

    // 2. Rapid repeat Cmd+ / toolbar + clicks (1.1 -> 1.2 -> 1.3): stays cache-hot (0 offscreen canvas reallocs)
    //    AND updates LayerUI zoom percentage immediately on EVERY click/keypress!
    const res2 = zoomIn.perform([], res1.appState, null, fakeApp);
    assert.equal((res2.appState.zoom as { value: number }).value, 1.2);
    assert.equal(res2.appState.shouldCacheIgnoreZoom, true);
    assert.equal(debouncedCalls, 2);
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: fakeApp, appState: res1.appState },
        { children: null, canvas: null, app: fakeApp, appState: res2.appState }
      ),
      false,
      `${rel}: rapid toolbar/keyboard zoomIn must update LayerUI zoom badge immediately (never freeze at 110%)`
    );

    // 3. Continuous trackpad pinch (`_skipLayerUiZoom === true`) STILL skips LayerUI re-renders during 120Hz pinch!
    fakeApp._skipLayerUiZoom = true;
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: fakeApp, appState: res1.appState },
        { children: null, canvas: null, app: fakeApp, appState: res2.appState }
      ),
      true,
      `${rel}: continuous pinch-zoom (_skipLayerUiZoom=true) must still skip LayerUI re-renders`
    );

    // 4. actionResetZoom (Cmd+0 / clicking zoom badge) DURING active zoom burst (shouldCacheIgnoreZoom: true, even after pinch!):
    //    MUST cancel pending debounce, clear shouldCacheIgnoreZoom: false immediately, and re-render LayerUI to 100% immediately!
    debouncedCancels = 0;
    const resetDuringBurst = resetZoom.perform([], res2.appState, null, fakeApp);
    assert.equal((resetDuringBurst.appState.zoom as { value: number }).value, 1);
    assert.equal(
      resetDuringBurst.appState.shouldCacheIgnoreZoom,
      false,
      `${rel}: actionResetZoom during active zoom burst must clear shouldCacheIgnoreZoom: false immediately`
    );
    assert.equal(debouncedCancels, 1, `${rel}: actionResetZoom must cancel pending resetShouldCacheIgnoreZoomDebounced timer`);
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: fakeApp, appState: res2.appState },
        { children: null, canvas: null, app: fakeApp, appState: resetDuringBurst.appState }
      ),
      false,
      `${rel}: actionResetZoom during active zoom burst must update LayerUI zoom badge to 100% immediately`
    );

    // 5. Simulated 300ms settle + actionZoomOut parity -> zoom 1.2 -> 1.1, shouldCacheIgnoreZoom: true, immediate LayerUI update
    const settledState = { ...res2.appState, shouldCacheIgnoreZoom: false };
    const resOut = zoomOut.perform([], settledState, null, fakeApp);
    assert.equal((resOut.appState.zoom as { value: number }).value, 1.1);
    assert.equal(resOut.appState.shouldCacheIgnoreZoom, true, `${rel}: actionZoomOut must set shouldCacheIgnoreZoom: true`);
    assert.equal(fakeApp._skipLayerUiZoom, false);
    assert.equal(debouncedCalls, 3, `${rel}: actionZoomOut must schedule resetShouldCacheIgnoreZoomDebounced()`);
    const resOut2 = zoomOut.perform([], resOut.appState, null, fakeApp);
    assert.equal((resOut2.appState.zoom as { value: number }).value, 1.0);
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: fakeApp, appState: resOut.appState },
        { children: null, canvas: null, app: fakeApp, appState: resOut2.appState }
      ),
      false,
      `${rel}: rapid toolbar/keyboard zoomOut must update LayerUI zoom badge immediately`
    );

    // 6. Boundary clamps (MAX_ZOOM / MIN_ZOOM): no-op zoom must NOT spuriously set shouldCacheIgnoreZoom: true or schedule debounce
    debouncedCalls = 0;
    const atMax = zoomIn.perform([], { ...baseState, zoom: { value: 30 } }, null, fakeApp);
    assert.equal((atMax.appState.zoom as { value: number }).value, 30);
    assert.equal(atMax.appState.shouldCacheIgnoreZoom, false, `${rel}: zoomIn at MAX_ZOOM must not flip shouldCacheIgnoreZoom`);
    assert.equal(debouncedCalls, 0);

    const atMin = zoomOut.perform([], { ...baseState, zoom: { value: 0.1 } }, null, fakeApp);
    assert.equal((atMin.appState.zoom as { value: number }).value, 0.1);
    assert.equal(atMin.appState.shouldCacheIgnoreZoom, false, `${rel}: zoomOut at MIN_ZOOM must not flip shouldCacheIgnoreZoom`);
    assert.equal(debouncedCalls, 0);

    // 7. Safe degradation when app is undefined (no throw, does not strand shouldCacheIgnoreZoom: true)
    const noAppRes = zoomIn.perform([], baseState, null, undefined);
    assert.equal((noAppRes.appState.zoom as { value: number }).value, 1.1);
    assert.equal(noAppRes.appState.shouldCacheIgnoreZoom, false);
    const noAppReset = resetZoom.perform([], res1.appState, null, undefined);
    assert.equal((noAppReset.appState.zoom as { value: number }).value, 1);
    assert.equal(noAppReset.appState.shouldCacheIgnoreZoom, false);

    // 8. Settled actionResetZoom remains clean without firing debounce
    const resetRes = resetZoom.perform([], settledState, null, fakeApp);
    assert.equal((resetRes.appState.zoom as { value: number }).value, 1);
    assert.equal(resetRes.appState.shouldCacheIgnoreZoom, false, `${rel}: settled actionResetZoom keeps shouldCacheIgnoreZoom false`);
    assert.equal(debouncedCalls, 0);
  }
});

test('P1 LayerUI areEqual2 + SelectedShapeActions deferral (dev & prod) prevents cold pointerdown DOM mount, freezes mid-drag, and reconciles cleanly after in-place resize/rotate/Escape/contextMenu/tool-switch', async () => {
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const layerEqSlice = isDev
      ? `${extractFunctionSlice(
          code,
          'var stripIrrelevantAppStateProps = (appState) => {',
          '  return ret;\n};'
        )}\n${extractFunctionSlice(
          code,
          'var areEqual2 = (prevProps, nextProps) => {',
          '  return __layerUiEqual;\n};'
        )}`
      : `var ${extractFunctionSlice(
          code,
          'A1=e=>{let{suggestedBindings:o,',
          'return!__eq&&o.app&&(o.app._hidesignLayerUiFrozen=!1),__eq}'
        )}; var areEqual2 = e5;`;

    const sideContainerSlice = isDev
      ? `var evalDeferShapeActions = (appState, elements, app) => {\n${extractFunctionSlice(
          code,
          '    const __rawShowShapeActions = Boolean(showSelectedShapeActions(',
          '      app._hidesignShapeActionsMounted = shouldRenderSelectedShapeActions;\n    }'
        )}\n  return shouldRenderSelectedShapeActions;\n};`
      : `var evalDeferShapeActions = (o, n, b) => {\n  ${extractFunctionSlice(
          code,
          'let __rs=Boolean(fi(o,n)),',
          'b&&(b._hidesignShapeActionsDeferred=__df,b._hidesignShapeActionsMounted=O);'
        )}\n  return O;\n};`;

    const shallowEq = (
      a: Record<string, unknown>,
      b: Record<string, unknown>,
      comparators?: Record<string, (x: unknown, y: unknown) => boolean>
    ) => {
      const ak = Object.keys(a);
      const bk = Object.keys(b);
      if (ak.length !== bk.length) return false;
      return ak.every((k) => (comparators?.[k] ? comparators[k](a[k], b[k]) : a[k] === b[k]));
    };

    const showShapeActionsMock = (appState: Record<string, unknown>, elements: unknown[]) => {
      const ids = (appState.selectedElementIds || {}) as Record<string, boolean>;
      return elements.some((el) => Boolean(el && ids[(el as { id: string }).id]));
    };

    const sandbox: Record<string, unknown> = {
      isShallowEqual: shallowEq,
      rt: shallowEq,
      showSelectedShapeActions: showShapeActionsMock,
      fi: showShapeActionsMock,
      areEqual2: null,
      evalDeferShapeActions: null,
    };
    vm.runInNewContext(`${layerEqSlice}\n${sideContainerSlice}`, sandbox);
    const areEqual2 = sandbox.areEqual2 as (
      prev: Record<string, unknown>,
      next: Record<string, unknown>
    ) => boolean;
    const evalDeferShapeActions = sandbox.evalDeferShapeActions as (
      appState: Record<string, unknown>,
      elements: unknown[],
      app: Record<string, unknown>
    ) => boolean;

    const makeBaseState = (overrides: Record<string, unknown> = {}) => ({
      viewModeEnabled: false,
      zenModeEnabled: false,
      openMenu: null,
      openDialog: null,
      contextMenu: null,
      theme: 'light',
      editingTextElement: null,
      activeTool: { type: 'selection', locked: false },
      stats: { open: false },
      cursorButton: 'up',
      scrollX: 0,
      scrollY: 0,
      zoom: { value: 1 },
      shouldCacheIgnoreZoom: false,
      draggingElement: null,
      resizingElement: null,
      selectionElement: null,
      selectedElementsAreBeingDragged: false,
      isResizing: false,
      isRotating: false,
      snapLines: [],
      originSnapOffset: null,
      frameToHighlight: null,
      elementsToHighlight: null,
      suggestedBindings: [],
      startBoundElement: null,
      selectedElementIds: {},
      selectedGroupIds: {},
      ...overrides,
    });

    const appObj: Record<string, unknown> = {};
    const sharedElements = [
      { id: 'r1', type: 'rectangle', x: 10, y: 20, width: 120, height: 80 },
      { id: 't1', type: 'text', x: 40, y: 50, width: 80, height: 24, fontSize: 20 },
    ];

    // 1. Cold unselected pointerdown -> drag -> pointerup:
    //    - pointerdown with selectionElement freezes LayerUI (0 cold SelectedShapeActions mount!)
    //    - even if LayerUI renders while cursorButton === 'down', SelectedShapeActions stays deferred
    //    - pointerup unfreezes and mounts SelectedShapeActions cleanly
    const idleState = makeBaseState();
    assert.equal(evalDeferShapeActions(idleState, sharedElements, appObj), false);
    assert.equal(appObj._hidesignShapeActionsMounted, false);

    const coldDownNoSelectionEl = makeBaseState({
      cursorButton: 'down',
      selectedElementIds: { r1: true },
    });
    assert.equal(
      evalDeferShapeActions(coldDownNoSelectionEl, sharedElements, appObj),
      false,
      `${rel}: cold pointerdown must defer SelectedShapeActions (242 DOM nodes)`
    );
    assert.equal(appObj._hidesignShapeActionsDeferred, true);
    assert.equal(appObj._hidesignShapeActionsMounted, false);

    const coldDownWithSelectionEl = makeBaseState({
      cursorButton: 'down',
      selectionElement: { id: 'sel-box', type: 'selection' },
      selectedElementIds: { r1: true },
    });
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: appObj, elements: sharedElements, appState: idleState },
        { children: null, canvas: null, app: appObj, elements: sharedElements, appState: coldDownWithSelectionEl }
      ),
      true,
      `${rel}: pointerdown with selectionElement freezes LayerUI completely`
    );
    assert.equal(appObj._hidesignLayerUiFrozen, true);

    // 120Hz mid-drag frames with changing snapLines / frameToHighlight / elementsToHighlight / originSnapOffset
    const midDragState = makeBaseState({
      cursorButton: 'down',
      selectedElementsAreBeingDragged: true,
      selectedElementIds: { r1: true },
      snapLines: [{ type: 'points', points: [[0, 0], [10, 10]] }],
      originSnapOffset: { x: 4, y: -2 },
      frameToHighlight: { id: 'frame-1' },
      elementsToHighlight: [{ id: 'r1' }],
      scrollX: 12,
      scrollY: -8,
    });
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: appObj, elements: sharedElements, appState: idleState },
        { children: null, canvas: null, app: appObj, elements: sharedElements, appState: midDragState }
      ),
      true,
      `${rel}: mid-drag frames must keep LayerUI frozen`
    );

    // pointerup after cold grab -> MUST return false and mount SelectedShapeActions cleanly
    const coldReleaseState = makeBaseState({
      cursorButton: 'up',
      selectedElementIds: { r1: true },
    });
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: appObj, elements: sharedElements, appState: idleState },
        { children: null, canvas: null, app: appObj, elements: sharedElements, appState: coldReleaseState }
      ),
      false,
      `${rel}: pointerup after cold grab must unfreeze LayerUI`
    );
    assert.equal(appObj._hidesignLayerUiFrozen, false);
    assert.equal(
      evalDeferShapeActions(coldReleaseState, sharedElements, appObj),
      true,
      `${rel}: SelectedShapeActions must mount on pointerup`
    );
    assert.equal(appObj._hidesignShapeActionsDeferred, false);
    assert.equal(appObj._hidesignShapeActionsMounted, true);

    // 2. CRITICAL REGRESSION GUARD: Already-selected text element `t1` resized in-place (`fontSize: 20 -> 36`
    //    inside the SAME `sharedElements` array reference!). React.memo pins `prevProps` to `preResizeState`.
    //    On `pointerup`, `areEqual2` MUST return `false` once so `SelectedShapeActions` updates to `fontSize: 36`!
    const preResizeState = makeBaseState({
      cursorButton: 'up',
      selectedElementIds: { t1: true },
    });
    assert.equal(evalDeferShapeActions(preResizeState, sharedElements, appObj), true);
    const preResizeProps = {
      children: null,
      canvas: null,
      app: appObj,
      elements: sharedElements,
      appState: preResizeState,
    };

    const resizingState = makeBaseState({
      cursorButton: 'down',
      isResizing: true,
      resizingElement: sharedElements[1],
      selectedElementIds: { t1: true },
    });
    // Mutate t1 in-place inside sharedElements (exactly like Excalidraw's mutateElement!)
    (sharedElements[1] as { fontSize: number }).fontSize = 36;
    assert.equal(
      areEqual2(preResizeProps, {
        children: null,
        canvas: null,
        app: appObj,
        elements: sharedElements,
        appState: resizingState,
      }),
      true,
      `${rel}: mid-resize frames must stay frozen`
    );

    const postResizeUpState = makeBaseState({
      cursorButton: 'up',
      isResizing: false,
      resizingElement: null,
      selectedElementIds: { t1: true },
    });
    const postResizeProps = {
      children: null,
      canvas: null,
      app: appObj,
      elements: sharedElements, // exact same array reference as preResizeProps.elements!
      appState: postResizeUpState,
    };
    assert.equal(
      areEqual2(preResizeProps, postResizeProps),
      false,
      `${rel}: pointerup after in-place resize MUST reconcile LayerUI once instead of comparing stale pre-pointerdown props as equal`
    );
    // Subsequent idle check with identical postResizeProps must return true (no render loop!)
    assert.equal(
      areEqual2(postResizeProps, { ...postResizeProps, appState: { ...postResizeUpState } }),
      true,
      `${rel}: post-reconcile idle frame must memoize cleanly`
    );

    // 3. Mid-gesture right-click contextMenu, activeTool shortcut, and Escape cancel all break freeze immediately
    assert.equal(
      areEqual2(preResizeProps, {
        ...preResizeProps,
        appState: { ...resizingState, contextMenu: { top: 100, left: 120, items: [] } },
      }),
      false,
      `${rel}: opening contextMenu mid-gesture must immediately re-render LayerUI`
    );
    assert.equal(
      areEqual2(preResizeProps, {
        ...preResizeProps,
        appState: { ...resizingState, activeTool: { type: 'rectangle', locked: false } },
      }),
      false,
      `${rel}: switching activeTool via keyboard shortcut mid-gesture must immediately re-render LayerUI`
    );

    // 4. Keyboard selection (`Cmd+A` with cursorButton === 'up') mounts SelectedShapeActions immediately
    const emptyApp: Record<string, unknown> = {};
    evalDeferShapeActions(idleState, sharedElements, emptyApp);
    const keyboardSelectState = makeBaseState({
      cursorButton: 'up',
      selectedElementIds: { r1: true, t1: true },
    });
    assert.equal(
      evalDeferShapeActions(keyboardSelectState, sharedElements, emptyApp),
      true,
      `${rel}: keyboard Cmd+A selection must mount SelectedShapeActions immediately without deferral`
    );

    // 5. Intermediate unfreeze while cursorButton === 'down' & _hidesignShapeActionsDeferred === true MUST NOT
    //    lose _hidesignLayerUiFrozen before pointerup, AND Escape deselect while cursorButton === 'down' reconciles!
    const escApp: Record<string, unknown> = {};
    evalDeferShapeActions(idleState, sharedElements, escApp);
    const coldSelectedDown = makeBaseState({
      cursorButton: 'down',
      selectedElementIds: { r1: true },
    });
    assert.equal(evalDeferShapeActions(coldSelectedDown, sharedElements, escApp), false);
    assert.equal(escApp._hidesignShapeActionsDeferred, true);
    const preColdDragProps = {
      children: null,
      canvas: null,
      app: escApp,
      elements: sharedElements,
      appState: coldSelectedDown,
    };
    // Freeze during drag with in-place element mutation
    (sharedElements[0] as { width: number }).width = 240;
    assert.equal(
      areEqual2(preColdDragProps, {
        ...preColdDragProps,
        appState: { ...coldSelectedDown, selectedElementsAreBeingDragged: true },
      }),
      true
    );
    assert.equal(escApp._hidesignLayerUiFrozen, true);
    // Intermediate tick clears selectedElementsAreBeingDragged while cursorButton is still 'down'
    assert.equal(
      areEqual2(preColdDragProps, {
        ...preColdDragProps,
        appState: { ...coldSelectedDown, selectedElementsAreBeingDragged: false },
      }),
      true,
      `${rel}: intermediate tick while cursorButton === 'down' stays deferred without wasted render`
    );
    assert.equal(
      escApp._hidesignLayerUiFrozen,
      true,
      `${rel}: _hidesignLayerUiFrozen must remain true whenever areEqual2 returns true`
    );
    // Subsequent pointerup MUST still reconcile LayerUI!
    assert.equal(
      areEqual2(preColdDragProps, {
        ...preColdDragProps,
        appState: { ...coldSelectedDown, cursorButton: 'up', selectedElementsAreBeingDragged: false },
      }),
      false,
      `${rel}: pointerup after intermediate tick must still unfreeze and reconcile LayerUI`
    );
    assert.equal(escApp._hidesignLayerUiFrozen, false);

    // Escape cancel mid-drag clearing selectedElementIds while cursorButton === 'down' reconciles immediately
    evalDeferShapeActions(idleState, sharedElements, escApp);
    evalDeferShapeActions(coldSelectedDown, sharedElements, escApp);
    assert.equal(
      areEqual2(preColdDragProps, {
        ...preColdDragProps,
        appState: { ...coldSelectedDown, selectedElementsAreBeingDragged: true },
      }),
      true
    );
    assert.equal(escApp._hidesignLayerUiFrozen, true);
    const escapedDownState = makeBaseState({
      cursorButton: 'down',
      selectedElementsAreBeingDragged: false,
      selectedElementIds: {},
    });
    assert.equal(
      areEqual2(preColdDragProps, {
        ...preColdDragProps,
        appState: escapedDownState,
      }),
      false,
      `${rel}: Escape clearing selection while cursorButton === 'down' must immediately reconcile LayerUI`
    );
    assert.equal(escApp._hidesignLayerUiFrozen, false);
    assert.equal(evalDeferShapeActions(escapedDownState, sharedElements, escApp), false);
    assert.equal(escApp._hidesignShapeActionsDeferred, false);
  }
});

test('Safari/WebKit 120Hz ProMotion throttleRAF & handleWheel (dev & prod) bypass 60fps rAF cap safely while Chrome stays on rAF', async () => {
  const safariUA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  const chromeUA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  // Part A: throttleRAF in both dev & prod chunks under Safari UA vs Chrome UA
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');
    const fnSlice = isDev
      ? extractFunctionSlice(code, 'var throttleRAF = (fn, opts) => {', '  return ret;\n};')
      : 'var throttleRAF = ' +
        extractFunctionSlice(code, 'pd=(e,t)=>{', 'cancelAnimationFrame(n),n=null)},a}').slice(3) +
        ';';

    let nowMs = 100;
    let simulatedRenderDurationMs = 1.5;
    let nextTimerId = 1;
    let rafCalls = 0;
    const timers = new Map<number, { fn: () => void; delay: number }>();

    const makeSandbox = (ua: string) => ({
      define_import_meta_env_default: { MODE: 'production' },
      M: { MODE: 'production' },
      navigator: { userAgent: ua },
      performance: { now: () => nowMs },
      window: {
        requestAnimationFrame: () => {
          rafCalls += 1;
          return 999;
        },
        setTimeout: (fn: () => void, delay: number) => {
          const id = nextTimerId++;
          timers.set(id, { fn, delay });
          return id;
        },
        clearTimeout: (id: number) => {
          timers.delete(id);
        },
      },
      cancelAnimationFrame: () => {},
      throttleRAF: null as unknown,
    });

    const safariBox = makeSandbox(safariUA);
    vm.runInNewContext(fnSlice, safariBox);
    const throttleSafari = safariBox.throttleRAF as <T extends unknown[]>(
      fn: (...args: T) => void
    ) => ((...args: T) => void) & { flush: () => void; cancel: () => void };

    const received: number[] = [];
    const fn = throttleSafari((x: number) => {
      received.push(x);
      nowMs += simulatedRenderDurationMs;
    });

    // Frame 1 at t=100ms -> dispatches immediately (0 rAF calls!)
    fn(1);
    assert.equal(rafCalls, 0, `${rel}: Safari throttleRAF must bypass 60fps rAF`);
    assert.deepEqual(received, [1]);
    assert.equal(timers.size, 0);

    // Burst at t=103ms and t=105ms (< 7.5ms since start=100ms) -> coalesces into 1 setTimeout with latest arg (3)
    nowMs = 103;
    fn(2);
    nowMs = 105;
    fn(3);
    assert.equal(timers.size, 1, `${rel}: sub-8ms Safari burst must schedule 1 coalesced timer`);
    assert.deepEqual(received, [1]);

    // Fire timer at t=108.5ms -> delivers latest arg (3)
    nowMs = 108.5;
    const firstTimer = Array.from(timers.values())[0];
    timers.clear();
    firstTimer.fn();
    assert.deepEqual(received, [1, 3]);

    // Heavy scene guard: if a render took 7.2ms (start=120, end=127.2), next move at t=128ms (< 2ms after end!)
    // MUST defer via setTimeout to leave >=2ms main-thread breathing room
    simulatedRenderDurationMs = 7.2;
    nowMs = 120;
    fn(4); // runs sync: start=120, end=127.2
    assert.deepEqual(received, [1, 3, 4]);
    nowMs = 128.0; // 128 - 120 = 8.0 >= 7.5, BUT 128 - 127.2 = 0.8 < 2.0!
    fn(5);
    assert.equal(received.length, 3, `${rel}: heavy Safari frame must leave >=2ms post-render breathing room`);
    assert.equal(timers.size, 1);
    fn.cancel();
    assert.equal(timers.size, 0);

    // Chrome UA must NOT take Safari setTimeout path -> uses requestAnimationFrame
    const chromeBox = makeSandbox(chromeUA);
    vm.runInNewContext(fnSlice, chromeBox);
    const throttleChrome = chromeBox.throttleRAF as typeof throttleSafari;
    const chromeFn = throttleChrome(() => {});
    chromeFn(10);
    assert.equal(rafCalls, 1, `${rel}: Chrome UA must use native 120Hz requestAnimationFrame`);
  }

  // Part B: handleWheel in both dev & prod index bundles under Safari UA
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const wheelSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "_wheelRafId", null);',
          '      if (this._wheelRafId === null) {\n        this._wheelRafId = window.requestAnimationFrame(this._flushPendingWheel);\n      }\n    });'
        )
      : extractFunctionSlice(
          code,
          'C(this,"_wheelRafId",null);',
          'this._wheelRafId===null&&(this._wheelRafId=window.requestAnimationFrame(this._flushPendingWheel))});'
        );

    let nowMs = 200;
    let rafCalls = 0;
    let nextTimerId = 1;
    const timers = new Map<number, () => void>();
    class FakeCanvas {}

    const sandbox: Record<string, unknown> = {
      __publicField: (obj: Record<string, unknown>, key: string, val: unknown) => {
        obj[key] = val;
      },
      C: (obj: Record<string, unknown>, key: string, val: unknown) => {
        obj[key] = val;
      },
      __hidesignFlushInRaf: (fn: () => void) => fn(),
      HTMLCanvasElement: FakeCanvas,
      HTMLTextAreaElement: class {},
      HTMLIFrameElement: class {},
      KEYS: { CTRL_OR_CMD: 'metaKey' },
      y: { CTRL_OR_CMD: 'metaKey' },
      ZOOM_STEP: 0.1,
      Fn: 0.1,
      isPanning: false,
      ll: false,
      isDraggingScrollBar: false,
      Dg: false,
      getNormalizedZoom: (z: number) => z,
      Ao: (z: number) => z,
      getStateForZoom: (_opts: unknown, s: Record<string, unknown>) => s,
      Qo: (_opts: unknown, s: Record<string, unknown>) => s,
      navigator: { userAgent: safariUA },
      performance: { now: () => nowMs },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
      window: {
        requestAnimationFrame: () => {
          rafCalls += 1;
          return 777;
        },
        setTimeout: (fn: () => void) => {
          const id = nextTimerId++;
          timers.set(id, fn);
          return id;
        },
        clearTimeout: (id: number) => {
          timers.delete(id);
        },
      },
    };

    const appCode = `
      class FakeApp {
        constructor() {
          this.unmounted = false;
          this.state = { zoom: { value: 1 }, scrollX: 0, scrollY: 0, shouldCacheIgnoreZoom: false };
          this.lastViewportPosition = { x: 400, y: 300 };
          this.panCommits = 0;
          this.translateCanvas = (updater) => {
            this.panCommits += 1;
            this.state = { ...this.state, ...updater(this.state) };
          };
          this.resetShouldCacheIgnoreZoomDebounced = () => {};
          this.isTouchScreenMultiTouchGesture = () => false;
          ${wheelSlice}
        }
      }
      globalThis.FakeApp = FakeApp;
    `;
    vm.runInNewContext(appCode, sandbox);
    const FakeApp = sandbox.FakeApp as new () => {
      state: { scrollX: number; scrollY: number };
      panCommits: number;
      _safariWheelTimerId: number | null;
      handleWheel: (ev: Record<string, unknown>) => void;
    };
    const app = new FakeApp();
    const canvas = new FakeCanvas();

    // 1. Pure pan on Safari at t=200ms flushes synchronously at 120Hz (0 rAF calls!)
    app.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 10,
      deltaY: 20,
      preventDefault: () => {},
    });
    assert.equal(rafCalls, 0, `${rel}: Safari pure wheel pan must bypass 60fps rAF`);
    assert.equal(app.panCommits, 1);
    assert.equal(app.state.scrollX, -10);
    assert.equal(app.state.scrollY, -20);

    // 2. Sub-6.5ms pan events at t=203ms & t=205ms coalesce into _safariWheelTimerId
    nowMs = 203;
    app.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 5,
      deltaY: 6,
      preventDefault: () => {},
    });
    nowMs = 205;
    app.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 7,
      deltaY: 8,
      preventDefault: () => {},
    });
    assert.equal(timers.size, 1);
    assert.notEqual(app._safariWheelTimerId, null);
    nowMs = 209;
    Array.from(timers.values())[0]();
    timers.clear();
    assert.equal(app.panCommits, 2);
    assert.equal(app.state.scrollX, -22);
    assert.equal(app.state.scrollY, -34);

    // 3. Transitioning mid-pan to ctrlKey zoom cancels _safariWheelTimerId and routes to unified zoom rAF
    nowMs = 211;
    app.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 4,
      deltaY: 4,
      preventDefault: () => {},
    });
    assert.equal(timers.size, 1);
    app.handleWheel({
      target: canvas,
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      deltaX: 0,
      deltaY: -12,
      preventDefault: () => {},
    });
    assert.equal(timers.size, 0, `${rel}: zoom wheel must cancel pending Safari pan timer`);
    assert.equal(app._safariWheelTimerId, null);
    assert.equal(rafCalls, 1, `${rel}: zoom wheel routes through unified zoom rAF`);

    // 4. Safari two-finger pan queued in _safariWheelTimerId followed by trackpad pinch (onGestureStart)
    //    AND window blur (onBlur) must flush/clean up cleanly with 0 stranded pan deltas or stuck cursorButton!
    const gestureSlice2 = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "onGestureStart", withBatchedUpdates((event) => {',
          '      gesture.initialScale = null;\n    }));'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onGestureStart",Fe(t=>{',
          'this._gesturePendingScale=null,fe.initialScale=null}));'
        );
    const blurSlice2 = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "onBlur", withBatchedUpdates(() => {',
          '      this.setState((prevState) => prevState.cursorButton === "down" ? { isBindingEnabled: true, cursorButton: "up" } : { isBindingEnabled: true });\n    }));'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onBlur",Fe(()=>{',
          'this.setState(__ps=>__ps.cursorButton==="down"?{isBindingEnabled:!0,cursorButton:"up"}:{isBindingEnabled:!0})}));'
        );

    let missingCleanupCalls = 0;
    const gestureObj2 = { pointers: new Map(), initialScale: null as number | null };
    Object.assign(sandbox, {
      withBatchedUpdates: (fn: unknown) => fn,
      Fe: (fn: unknown) => fn,
      isHoldingSpace: true,
      Mn: true,
      gesture: gestureObj2,
      fe: gestureObj2,
      makeNextSelectedElementIds: (next: Record<string, boolean>) => ({ ...next }),
      Ee: (next: Record<string, boolean>) => ({ ...next }),
      cancelAnimationFrame: () => {},
    });
    vm.runInNewContext(
      `
      class FakeAppGestureBlur extends FakeApp {
        constructor() {
          super();
          this.state = { ...this.state, cursorButton: "down", isBindingEnabled: false };
          this.setState = (updater) => {
            const patch = typeof updater === "function" ? updater(this.state) : updater;
            if (patch) this.state = { ...this.state, ...patch };
          };
          this.maybeCleanupAfterMissingPointerUp = () => {
            globalThis.__onCleanupMissing();
          };
          ${gestureSlice2}
          ${blurSlice2}
        }
      }
      globalThis.FakeAppGestureBlur = FakeAppGestureBlur;
      `,
      Object.assign(sandbox, {
        __onCleanupMissing: () => {
          missingCleanupCalls += 1;
        },
      })
    );
    const appGB = new (sandbox.FakeAppGestureBlur as new () => {
      state: { scrollX: number; scrollY: number; cursorButton: string; isBindingEnabled: boolean };
      panCommits: number;
      _safariWheelTimerId: number | null;
      _wheelPanX: number;
      _wheelPanY: number;
      handleWheel: (ev: Record<string, unknown>) => void;
      onGestureStart: (ev: Record<string, unknown>) => void;
      onBlur: () => void;
    })();
    timers.clear();
    nowMs = 300;
    appGB.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 10,
      deltaY: 10,
      preventDefault: () => {},
    });
    // Sub-6.5ms pan queues into _safariWheelTimerId without flushing yet
    nowMs = 302;
    appGB.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 15,
      deltaY: 25,
      preventDefault: () => {},
    });
    assert.equal(timers.size, 1);
    assert.equal(appGB._wheelPanX, 15);
    assert.equal(appGB._wheelPanY, 25);
    // Transitioning into Safari trackpad pinch MUST flush pending _wheelPanX/_wheelPanY before pinch starts!
    appGB.onGestureStart({ scale: 1, preventDefault: () => {} });
    assert.equal(timers.size, 0, `${rel}: onGestureStart must cancel _safariWheelTimerId`);
    assert.equal(appGB._wheelPanX, 0, `${rel}: onGestureStart must flush pending _wheelPanX`);
    assert.equal(appGB._wheelPanY, 0, `${rel}: onGestureStart must flush pending _wheelPanY`);
    assert.equal(appGB.state.scrollX, -25, `${rel}: flushed pan delta must apply before pinch`);
    assert.equal(appGB.state.scrollY, -35);

    // Queue wheel delta mid-pinch (_wheelRafId = 777) -> onBlur cancels _wheelRafId & resets pinch + cursorButton!
    let cancelledRafs = 0;
    sandbox.cancelAnimationFrame = () => {
      cancelledRafs += 1;
    };
    nowMs = 303;
    appGB.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 9,
      deltaY: 9,
      preventDefault: () => {},
    });
    appGB.onBlur();
    assert.equal(cancelledRafs, 1, `${rel}: onBlur mid-pinch must cancel pending _wheelRafId`);
    assert.equal(appGB._wheelPanX, 0, `${rel}: onBlur must zero orphaned _wheelPanX`);
    assert.equal(appGB._wheelPanY, 0, `${rel}: onBlur must zero orphaned _wheelPanY`);
    assert.equal(missingCleanupCalls, 1, `${rel}: onBlur must invoke maybeCleanupAfterMissingPointerUp(null)`);
    assert.equal(appGB.state.cursorButton, 'up', `${rel}: onBlur must reset stuck cursorButton: 'down' -> 'up'`);
    assert.equal(appGB.state.isBindingEnabled, true);

    // Also verify post-pinch sub-6.5ms Safari pure-pan timer (_safariWheelTimerId) is cancelled on onBlur
    nowMs = 320;
    appGB.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 4,
      deltaY: 4,
      preventDefault: () => {},
    });
    nowMs = 322;
    appGB.handleWheel({
      target: canvas,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 6,
      deltaY: 6,
      preventDefault: () => {},
    });
    assert.equal(timers.size, 1);
    appGB.onBlur();
    assert.equal(timers.size, 0, `${rel}: onBlur must cancel orphaned _safariWheelTimerId`);
    assert.equal(appGB._safariWheelTimerId, null);
    assert.equal(appGB._wheelPanX, 0);
    assert.equal(appGB._wheelPanY, 0);
  }
});

test('P1 & P3 hot-path stabilization (dev & prod): O(K) updateBoundElements, O(K_local + K_remote) collaborator selection in renderInteractiveScene, and updateStable binding/highlight no-ops', async () => {
  // 1. Verify O(K_local + K_remote) collaborator selection fast-path in renderInteractiveScene (dev & prod)
  //    AND updateStable functional setState no-ops in maybeSuggestBindingAtCursor / maybeSuggestBindingsForLinearElementAtCoords
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code, appliedPatches } = patchesModule.patchExcalidrawSource(
      await fs.readFile(absPath, 'utf8'),
      absPath
    );
    const isDev = rel.includes('/dev/');
    assert.ok(appliedPatches.some((p: string) => p.endsWith(':drag-resize-hotpath-stabilize')));

    // Verify elementsMap.values() is NEVER called in renderInteractiveScene (neither solo NOR multi-user!)
    if (isDev) {
      assert.doesNotMatch(
        code,
        /renderConfig\.remoteSelectedElementIds\.size === 0 \? selectedElements : elementsMap\.values\(\)/
      );
      assert.match(code, /for \(const __rid of renderConfig\.remoteSelectedElementIds\.keys\(\)\)/);
    } else {
      assert.doesNotMatch(code, /l\.remoteSelectedElementIds\.size===0\?r:o\.values\(\)/);
      assert.match(code, /for\(let __id of l\.remoteSelectedElementIds\.keys\(\)\)/);
    }

    // Behavioral VM test of candidate builder on a 1,000-element scene with 1 local + 1 remote selection:
    // values() must be called 0 times and get() called only for unique remote IDs!
    let valuesCalls = 0;
    let getCalls = 0;
    const rawMap = new Map<string, { id: string }>();
    for (let i = 0; i < 1000; i += 1) {
      rawMap.set(`el-${i}`, { id: `el-${i}` });
    }
    const instrumentedMap = {
      get: (id: string) => {
        getCalls += 1;
        return rawMap.get(id);
      },
      values: () => {
        valuesCalls += 1;
        return rawMap.values();
      },
    };
    const candidateExpr = isDev
      ? extractFunctionSlice(
          code,
          'const __selectionCandidates = renderConfig.remoteSelectedElementIds.size === 0',
          '      })();'
        )
      : 'const __selectionCandidates = ' +
        extractFunctionSlice(
          code,
          'l.remoteSelectedElementIds.size===0?r:(()=>{',
          'return __o})()'
        ) +
        ';';

    const candBox: Record<string, unknown> = {
      selectedElements: [rawMap.get('el-1')!],
      r: [rawMap.get('el-1')!],
      locallySelectedIds: new Map([['el-1', rawMap.get('el-1')!]]),
      T: new Map([['el-1', rawMap.get('el-1')!]]),
      elementsMap: instrumentedMap,
      o: instrumentedMap,
      renderConfig: {
        remoteSelectedElementIds: new Map([
          ['el-1', ['peer-a']],
          ['el-777', ['peer-b']],
        ]),
      },
      l: {
        remoteSelectedElementIds: new Map([
          ['el-1', ['peer-a']],
          ['el-777', ['peer-b']],
        ]),
      },
    };
    vm.runInNewContext(`${candidateExpr}; globalThis.out = __selectionCandidates;`, candBox);
    const out = candBox.out as Array<{ id: string }>;
    assert.deepEqual(
      out.map((e) => e.id),
      ['el-1', 'el-777'],
      `${rel}: must include local + non-duplicate remote selected elements`
    );
    assert.equal(valuesCalls, 0, `${rel}: must NEVER scan O(N) elementsMap.values() even when peers have selections`);
    assert.equal(getCalls, 1, `${rel}: must look up only non-local remoteSelectedElementIds in O(1)`);

    // Behavioral VM test of maybeSuggestBindingAtCursor functional setState stabilization
    const cursorMethodSlice = isDev
      ? extractFunctionSlice(
          code,
          '__publicField(this, "maybeSuggestBindingAtCursor",',
          '    });\n    __publicField(this, "maybeSuggestBindingsForLinearElementAtCoords",'
        ).replace(/\n    __publicField\(this, "maybeSuggestBindingsForLinearElementAtCoords",$/, '')
      : extractFunctionSlice(
          code,
          'C(this,"maybeSuggestBindingAtCursor",',
          '});C(this,"maybeSuggestBindingsForLinearElementAtCoords",'
        ).replace(/C\(this,"maybeSuggestBindingsForLinearElementAtCoords",$/, '');

    let hoveredTarget: Record<string, unknown> | null = null;
    let committedStateUpdates = 0;
    const updateStableMock = <T>(prev: T[], next: T[]) =>
      prev.length === next.length && prev.every((v, idx) => v === next[idx]) ? prev : next;

    const methodBox: Record<string, unknown> = {
      __publicField: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      C: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      getHoveredElementForBinding: () => hoveredTarget,
      Er: () => hoveredTarget,
      updateStable: updateStableMock,
      Yn: updateStableMock,
    };
    vm.runInNewContext(
      `
      class BindingHost {
        constructor() {
          this.state = { zoom: { value: 1 }, suggestedBindings: [] };
          this.scene = { getNonDeletedElements: () => [], getNonDeletedElementsMap: () => new Map() };
          this.setState = (updater) => {
            const patch = typeof updater === 'function' ? updater(this.state) : updater;
            if (patch !== null && patch !== undefined) {
              this.state = { ...this.state, ...patch };
              committedStateUpdates += 1;
            }
          };
          ${cursorMethodSlice}
        }
      }
      globalThis.BindingHost = BindingHost;
    `,
      Object.assign(methodBox, {
        get committedStateUpdates() {
          return committedStateUpdates;
        },
        set committedStateUpdates(v: number) {
          committedStateUpdates = v;
        },
      })
    );
    // Simpler explicit counter wrapper:
    let stateCommits = 0;
    const host = new (methodBox.BindingHost as new () => {
      state: { suggestedBindings: unknown[] };
      setState: (u: unknown) => void;
      maybeSuggestBindingAtCursor: (pt: { x: number; y: number }, all: boolean) => void;
    })();
    host.setState = (updater: unknown) => {
      const patch =
        typeof updater === 'function'
          ? (updater as (s: unknown) => Record<string, unknown> | null)(host.state)
          : (updater as Record<string, unknown> | null);
      if (patch) {
        host.state = { ...host.state, ...patch } as { suggestedBindings: unknown[] };
        stateCommits += 1;
      }
    };

    // 50 empty hover frames -> 0 state commits!
    for (let i = 0; i < 50; i += 1) {
      host.maybeSuggestBindingAtCursor({ x: i, y: i }, false);
    }
    assert.equal(stateCommits, 0, `${rel}: empty arrow hover frames must produce 0 React state commits`);

    // Hovering cardA across 20 frames -> exactly 1 state commit!
    const cardA = { id: 'card-a' };
    hoveredTarget = cardA;
    for (let i = 0; i < 20; i += 1) {
      host.maybeSuggestBindingAtCursor({ x: 100 + i, y: 100 }, false);
    }
    assert.equal(stateCommits, 1, `${rel}: hovering same bindable element across 20 frames commits once`);
    assert.deepEqual(Array.from(host.state.suggestedBindings), [cardA]);
  }

  // 2. Behavioral VM test of dragSelectedElements (dev & prod chunks):
  //    - 0 updateBoundElements calls when selected shapes have no boundElements
  //    - EXACTLY 1 shared simultaneouslyUpdatedIds Set instance reused across 80 bound containers (O(K), not O(K^2)!)
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code, appliedPatches } = patchesModule.patchExcalidrawSource(
      await fs.readFile(absPath, 'utf8'),
      absPath
    );
    const isDev = rel.includes('/dev/');
    assert.ok(
      appliedPatches.some((p: string) => p.endsWith(':drag-boundElements-linear')),
      `${rel}: must apply O(K) drag-boundElements-linear patch`
    );

    const dragSlice = isDev
      ? extractFunctionSlice(
          code,
          'var dragSelectedElements = (pointerDownState, _selectedElements, offset, scene, snapOffset, gridSize) => {',
          '      }\n    }\n  }\n};'
        )
      : 'var dragSelectedElements = ' +
        extractFunctionSlice(
          code,
          'var N9=(e,t,n,r,o,i)=>{',
          '{simultaneouslyUpdated:__arr,simultaneouslyUpdatedIds:__si}))}}},'
        )
          .slice('var N9='.length)
          .replace(/,$/, ';');

    const seenIdSets = new Set<unknown>();
    let updateBoundCalls = 0;

    const dragSandbox: Record<string, unknown> = {
      isElbowArrow: () => false,
      X: () => false,
      isFrameLikeElement: (el: { type?: string }) => el.type === 'frame',
      de: (el: { type?: string }) => el.type === 'frame',
      getCommonBounds: () => [0, 0, 100, 100],
      $e: () => [0, 0, 100, 100],
      calculateOffset: (_b: unknown, off: unknown) => off,
      F9: (_b: unknown, off: unknown) => off,
      updateElementCoords: (
        _pds: unknown,
        el: { x: number; y: number },
        off: { x: number; y: number }
      ) => {
        el.x += off.x;
        el.y += off.y;
      },
      o6: (_pds: unknown, el: { x: number; y: number }, off: { x: number; y: number }) => {
        el.x += off.x;
        el.y += off.y;
      },
      isArrowElement: (el: { type?: string }) => el.type === 'arrow',
      ee: (el: { type?: string }) => el.type === 'arrow',
      getBoundTextElement: () => null,
      oe: () => null,
      updateBoundElements: (
        _el: unknown,
        _map: unknown,
        opts?: { simultaneouslyUpdatedIds?: Set<string> }
      ) => {
        updateBoundCalls += 1;
        seenIdSets.add(opts?.simultaneouslyUpdatedIds);
      },
      Jt: (_el: unknown, _map: unknown, opts?: { simultaneouslyUpdatedIds?: Set<string> }) => {
        updateBoundCalls += 1;
        seenIdSets.add(opts?.simultaneouslyUpdatedIds);
      },
      dragSelectedElements: null,
    };
    vm.runInNewContext(dragSlice, dragSandbox);
    const dragSelectedElements = dragSandbox.dragSelectedElements as (
      pds: { originalElements: Map<string, unknown> },
      selected: Array<Record<string, unknown>>,
      offset: { x: number; y: number },
      scene: {
        getNonDeletedElements: () => unknown[];
        getNonDeletedElementsMap: () => Map<string, unknown>;
        getElementsMapIncludingDeleted: () => Map<string, unknown>;
      },
      snapOffset: { x: number; y: number },
      gridSize: number | null
    ) => void;

    const unboundShapes = Array.from({ length: 40 }, (_, idx) => ({
      id: `u-${idx}`,
      type: 'rectangle',
      x: idx * 10,
      y: 0,
      frameId: null,
      boundElements: [],
    }));
    const sceneStub = {
      getNonDeletedElements: () => unboundShapes,
      getNonDeletedElementsMap: () => new Map(),
      getElementsMapIncludingDeleted: () => new Map(),
    };
    dragSelectedElements(
      { originalElements: new Map() },
      unboundShapes,
      { x: 5, y: 5 },
      sceneStub,
      { x: 0, y: 0 },
      null
    );
    assert.equal(updateBoundCalls, 0, `${rel}: unbound shapes must skip updateBoundElements completely`);

    const boundShapes = Array.from({ length: 80 }, (_, idx) => ({
      id: `b-${idx}`,
      type: 'rectangle',
      x: idx * 10,
      y: 0,
      frameId: null,
      boundElements: [{ id: `arr-${idx}`, type: 'arrow' }],
    }));
    dragSelectedElements(
      { originalElements: new Map() },
      boundShapes,
      { x: 12, y: 8 },
      sceneStub,
      { x: 0, y: 0 },
      null
    );
    assert.equal(updateBoundCalls, 80);
    assert.equal(
      seenIdSets.size,
      1,
      `${rel}: all 80 bound containers in a drag frame MUST share 1 single O(K) simultaneouslyUpdatedIds Set`
    );
  }
});

test('iPad & touch Fix 1: 2-finger pinch-zoom & pan (dev & prod) coalesces dual pointermove into 1 rAF, achieves zero-drift anchor math with non-zero offsets, honors penMode lock-zoom, early-returns, and cleans up rAF on removePointer/onTouchEnd/onBlur/unmount', async () => {
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const getStateForZoomSlice = isDev
      ? extractFunctionSlice(
          code,
          'var getStateForZoom = ({',
          '    zoom: {\n      value: nextZoom\n    }\n  };\n};'
        )
      : extractFunctionSlice(
          code,
          'var Qo=({viewportX:e,viewportY:o,nextZoom:t},r)=>{',
          'zoom:{value:t}}};'
        );

    const pointerMoveSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "_touchPinchRafId", null);',
          '      if (isHoldingSpace || isPanning || isDraggingScrollBar || isHandToolActive(this.state)) {\n        return;\n      }'
        ) + '\n      __onSinglePointerFallthrough();\n    });'
      : extractFunctionSlice(
          code,
          'C(this,"_touchPinchRafId",null);',
          'if(Mn||ll||Dg||Xo(this.state))return;'
        ) + '__onSinglePointerFallthrough()});';

    const removePointerSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "removePointer", (event) => {',
          '          this.setState?.((prevState) => prevState.cursorButton === "down" ? { cursorButton: "up" } : null);\n        }\n      }\n    });'
        )
      : extractFunctionSlice(
          code,
          'C(this,"removePointer",t=>{',
          'this.setState?.(__ps=>__ps.cursorButton==="down"?{cursorButton:"up"}:null))});'
        );

    const rafQueue = new Map<number, () => void>();
    let nextRafId = 1;
    let fallthroughCount = 0;
    let resetDebouncedCalls = 0;
    const gestureObj = {
      pointers: new Map<number, { x: number; y: number }>(),
      lastCenter: null as { x: number; y: number } | null,
      initialDistance: null as number | null,
      initialScale: null as number | null,
    };
    const getCenterFn = (pointers: Map<number, { x: number; y: number }>) => {
      const arr = Array.from(pointers.values());
      return {
        x: arr.reduce((s, p) => s + p.x, 0) / arr.length,
        y: arr.reduce((s, p) => s + p.y, 0) / arr.length,
      };
    };
    const getDistanceFn = ([a, b]: Array<{ x: number; y: number }>) =>
      Math.hypot(b.x - a.x, b.y - a.y);
    const normalizeZoom = (z: number) => Math.min(30, Math.max(0.1, Number(z.toFixed(6))));

    const sandbox: Record<string, unknown> = {
      __publicField: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      C: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      __hidesignFlushInRaf: (cb: () => void) => cb(),
      gesture: gestureObj,
      fe: gestureObj,
      getCenter: getCenterFn,
      Ou: getCenterFn,
      getDistance: getDistanceFn,
      Fu: getDistanceFn,
      getNormalizedZoom: normalizeZoom,
      Ao: normalizeZoom,
      touchTimeout: 0,
      Ur: 0,
      isHoldingSpace: false,
      Mn: false,
      isPanning: false,
      ll: false,
      isDraggingScrollBar: false,
      Dg: false,
      isDraggingScrollBar: false,
      Dg: false,
      isHandToolActive: (s: { activeTool?: { type?: string } }) => s.activeTool?.type === 'hand',
      Xo: (s: { activeTool?: { type?: string } }) => s.activeTool?.type === 'hand',
      __onSinglePointerFallthrough: () => {
        fallthroughCount += 1;
      },
      window: {
        requestAnimationFrame: (cb: () => void) => {
          const id = nextRafId++;
          rafQueue.set(id, cb);
          return id;
        },
      },
      cancelAnimationFrame: (id: number) => {
        rafQueue.delete(id);
      },
    };

    const TouchPinchHarness = vm.runInNewContext(
      `${getStateForZoomSlice}
      (class TouchPinchHarness {
        constructor() {
          this.unmounted = false;
          this._skipLayerUiZoom = false;
          this._pendingZoomToken = 0;
          this._pendingZoomValue = 2.5;
          this.translateCalls = 0;
          this.state = {
            zoom: { value: 1.25 },
            scrollX: 120,
            scrollY: -80,
            offsetLeft: 64,
            offsetTop: 48,
            shouldCacheIgnoreZoom: false,
            cursorButton: 'down',
            activeTool: { type: 'selection' },
            penMode: false,
          };
          ${pointerMoveSlice}
          ${removePointerSlice}
        }
        savePointer() {}
        resetContextMenuTimer() {}
        resetShouldCacheIgnoreZoomDebounced() {
          onReset();
        }
        translateCanvas(updater) {
          this.translateCalls += 1;
          const patch = typeof updater === 'function' ? updater(this.state) : updater;
          if (patch) this.state = { ...this.state, ...patch };
        }
      })`,
      Object.assign(sandbox, {
        onReset: () => {
          resetDebouncedCalls += 1;
        },
      })
    ) as new () => {
      state: {
        zoom: { value: number };
        scrollX: number;
        scrollY: number;
        offsetLeft: number;
        offsetTop: number;
        shouldCacheIgnoreZoom: boolean;
        activeTool: { type: string };
        penMode: boolean;
      };
      _skipLayerUiZoom: boolean;
      _pendingZoomValue: number | null;
      _touchPinchRafId: number | null;
      translateCalls: number;
      handleCanvasPointerMove: (ev: Record<string, unknown>) => void;
      removePointer: (ev: { pointerId: number }) => void;
    };

    const app = new TouchPinchHarness();
    const viewportToScene = (clientX: number, clientY: number) => ({
      x: (clientX - app.state.offsetLeft) / app.state.zoom.value - app.state.scrollX,
      y: (clientY - app.state.offsetTop) / app.state.zoom.value - app.state.scrollY,
    });

    // Initialize 2-finger touchdown at (264, 248) and (464, 448)
    gestureObj.pointers.set(1, { x: 264, y: 248 });
    gestureObj.pointers.set(2, { x: 464, y: 448 });
    gestureObj.lastCenter = getCenterFn(gestureObj.pointers);
    gestureObj.initialScale = app.state.zoom.value;
    gestureObj.initialDistance = getDistanceFn(Array.from(gestureObj.pointers.values()));

    const anchorScenePt = viewportToScene(gestureObj.lastCenter.x, gestureObj.lastCenter.y);

    // 1. 20 frames of asymmetric dual-finger zoom + pan (both fingers move in same frame -> 1 rAF, 1 translateCanvas, 0 fallthrough, 0 drift!)
    for (let frame = 1; frame <= 20; frame += 1) {
      const p1x = 264 - frame * 3.5 + Math.sin(frame) * 6;
      const p1y = 248 - frame * 2.25 + Math.cos(frame) * 5;
      const p2x = 464 + frame * 7.75 + Math.sin(frame * 0.7) * 8;
      const p2y = 448 + frame * 5.5 - Math.cos(frame * 0.5) * 4;

      app.handleCanvasPointerMove({ pointerId: 1, clientX: p1x, clientY: p1y, nativeEvent: {} });
      app.handleCanvasPointerMove({ pointerId: 2, clientX: p2x, clientY: p2y, nativeEvent: {} });

      assert.equal(rafQueue.size, 1, `${rel} frame ${frame}: 2 finger moves must coalesce into 1 rAF`);
      assert.equal(fallthroughCount, 0, `${rel} frame ${frame}: 2-finger branch must early-return without single-pointer hit-testing`);

      const prevCalls = app.translateCalls;
      const cb = Array.from(rafQueue.values())[0];
      rafQueue.clear();
      cb();

      assert.equal(app.translateCalls - prevCalls, 1, `${rel} frame ${frame}: exactly 1 translateCanvas commit per frame`);
      assert.equal(app._skipLayerUiZoom, true, `${rel}: 2-finger pinch must set _skipLayerUiZoom = true`);
      assert.equal(app._pendingZoomValue, null, `${rel}: 2-finger pinch must clear stale _pendingZoomValue`);
      assert.equal(app.state.shouldCacheIgnoreZoom, true);

      const midX = (p1x + p2x) / 2;
      const midY = (p1y + p2y) / 2;
      const currentSceneUnderMid = viewportToScene(midX, midY);
      assert.ok(
        Math.abs(currentSceneUnderMid.x - anchorScenePt.x) < 1e-9 &&
          Math.abs(currentSceneUnderMid.y - anchorScenePt.y) < 1e-9,
        `${rel} frame ${frame}: zero-drift invariant violated! expected (${anchorScenePt.x}, ${anchorScenePt.y}), got (${currentSceneUnderMid.x}, ${currentSceneUnderMid.y})`
      );
    }
    assert.equal(resetDebouncedCalls, 20);

    // 2. freedraw + penMode locks zoom to initialScale while panning 1:1 with finger midpoint
    app.state.activeTool = { type: 'freedraw' };
    app.state.penMode = true;
    const lockedZoom = app.state.zoom.value;
    gestureObj.initialScale = lockedZoom;
    gestureObj.lastCenter = getCenterFn(gestureObj.pointers);
    gestureObj.initialDistance = getDistanceFn(Array.from(gestureObj.pointers.values()));
    const prePanMid = { ...gestureObj.lastCenter };
    const prePanScene = viewportToScene(prePanMid.x, prePanMid.y);

    // Spread fingers wide (would 2x zoom if unlocked) AND shift midpoint by (+40, -30)
    app.handleCanvasPointerMove({ pointerId: 1, clientX: prePanMid.x - 200 + 40, clientY: prePanMid.y - 200 - 30, nativeEvent: {} });
    app.handleCanvasPointerMove({ pointerId: 2, clientX: prePanMid.x + 200 + 40, clientY: prePanMid.y + 200 - 30, nativeEvent: {} });
    Array.from(rafQueue.values())[0]();
    rafQueue.clear();
    assert.equal(app.state.zoom.value, lockedZoom, `${rel}: freedraw + penMode must lock zoom`);
    const postPanScene = viewportToScene(prePanMid.x + 40, prePanMid.y - 30);
    assert.ok(
      Math.abs(postPanScene.x - prePanScene.x) < 1e-9 &&
        Math.abs(postPanScene.y - prePanScene.y) < 1e-9,
      `${rel}: freedraw + penMode 2-finger pan must track 1:1 without 2x magic-number overshoot`
    );

    // 3. Degenerate 0-distance pointers (scaleFactor === 0) preserves current zoom safely without NaN
    app.state.activeTool = { type: 'selection' };
    app.state.penMode = false;
    app.handleCanvasPointerMove({ pointerId: 1, clientX: 300, clientY: 300, nativeEvent: {} });
    app.handleCanvasPointerMove({ pointerId: 2, clientX: 300, clientY: 300, nativeEvent: {} });
    Array.from(rafQueue.values())[0]();
    rafQueue.clear();
    assert.ok(Number.isFinite(app.state.scrollX) && Number.isFinite(app.state.scrollY));
    assert.equal(app.state.zoom.value, lockedZoom);

    // 4. Lifting one finger before rAF fires cancels _touchPinchRafId immediately via removePointer
    app.handleCanvasPointerMove({ pointerId: 1, clientX: 280, clientY: 280, nativeEvent: {} });
    assert.equal(rafQueue.size, 1);
    assert.notEqual(app._touchPinchRafId, null);
    app.removePointer({ pointerId: 2 });
    assert.equal(rafQueue.size, 0, `${rel}: removePointer dropping below 2 pointers must cancel pending _touchPinchRafId`);
    assert.equal(app._touchPinchRafId, null);
  }
});

test('iPad & touch Fix 2: unified onTouchStart/End & onGestureStart/End selection protection eliminates empty-selection setState({}) and iPadOS Safari lost-selection races (dev & prod)', async () => {
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const gestureSlice = isDev
      ? extractFunctionSlice(
          code,
          '    // fires only on Safari\n    __publicField(this, "onGestureStart",',
          '      gesture.initialScale = null;\n    }));'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onGestureStart",Fe(',
          'fe.initialScale=null}));'
        );

    const blurSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "onBlur", withBatchedUpdates(() => {',
          '      this.setState((prevState) => prevState.cursorButton === "down" ? { isBindingEnabled: true, cursorButton: "up" } : { isBindingEnabled: true });\n    }));'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onBlur",Fe(()=>{',
          'this.setState(__ps=>__ps.cursorButton==="down"?{isBindingEnabled:!0,cursorButton:"up"}:{isBindingEnabled:!0})}));'
        );

    const touchSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "onTouchStart", (event) => {',
          '          this.setState?.((prevState) => prevState.cursorButton === "down" ? { cursorButton: "up" } : null);\n        }\n      }\n    });'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onTouchStart",t=>{',
          'this.setState?.(__ps=>__ps.cursorButton==="down"?{cursorButton:"up"}:null))});'
        );

    const gestureObj = {
      pointers: new Map<number, { x: number; y: number }>(),
      lastCenter: null,
      initialDistance: null,
      initialScale: null as number | null,
    };
    const shallowEq = (a: Record<string, unknown>, b: Record<string, unknown>) => {
      const ak = Object.keys(a);
      const bk = Object.keys(b);
      return ak.length === bk.length && ak.every((k) => a[k] === b[k]);
    };
    const makeNextSel = (next: Record<string, boolean>, prev: { selectedElementIds: Record<string, boolean> }) =>
      shallowEq(prev.selectedElementIds, next) ? prev.selectedElementIds : next;

    const sandbox: Record<string, unknown> = {
      __publicField: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      C: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      withBatchedUpdates: (fn: unknown) => fn,
      Fe: (fn: unknown) => fn,
      gesture: gestureObj,
      fe: gestureObj,
      isPanning: false,
      ll: false,
      isDraggingScrollBar: false,
      Dg: false,
      isIOS: true,
      ch: true,
      didTapTwice: false,
      al: false,
      tappedTwiceTimer: 0,
      Mg: 0,
      TAP_TWICE_TIMEOUT: 300,
      Eh: 300,
      _App: { resetTapTwice: () => {} },
      e: { resetTapTwice: () => {} },
      makeNextSelectedElementIds: makeNextSel,
      Ee: makeNextSel,
      clearTimeout: () => {},
      cancelAnimationFrame: () => {},
      window: { setTimeout: () => 1, clearTimeout: () => {} },
    };

    const MultiTouchSelectionHarness = vm.runInNewContext(
      `(class MultiTouchSelectionHarness {
        constructor() {
          this._safariWheelTimerId = null;
          this._touchPinchRafId = null;
          this.setStateCalls = 0;
          this.state = {
            zoom: { value: 1 },
            activeTool: { type: 'hand' },
            selectedElementIds: {},
            previousSelectedElementIds: {},
            activeEmbeddable: null,
          };
          ${gestureSlice}
          ${touchSlice}
        }
        isTouchScreenMultiTouchGesture() {
          return (typeof gesture !== 'undefined' ? gesture : fe).pointers.size >= 2;
        }
        resetContextMenuTimer() {}
        handleCanvasDoubleClick() {}
        resetShouldCacheIgnoreZoomDebounced() {}
        setState(updater) {
          this.setStateCalls += 1;
          const patch = typeof updater === 'function' ? updater(this.state) : updater;
          if (patch) this.state = { ...this.state, ...patch };
        }
      })`,
      sandbox
    ) as new () => {
      state: {
        activeTool: { type: string };
        selectedElementIds: Record<string, boolean>;
        previousSelectedElementIds: Record<string, boolean>;
        activeEmbeddable: unknown;
      };
      setStateCalls: number;
      onTouchStart: (ev: { touches: Array<{ clientX: number; clientY: number }>; preventDefault: () => void }) => void;
      onTouchEnd: (ev: { touches: unknown[] }) => void;
      onGestureStart: (ev: { preventDefault: () => void }) => void;
      onGestureEnd: (ev: { preventDefault: () => void }) => void;
    };

    const app = new MultiTouchSelectionHarness();
    const noop = () => {};

    // 1. Empty selection 2-finger pinch on iPadOS Safari (onTouchStart + onGestureStart -> onGestureEnd + onTouchEnd(1) + onTouchEnd(0)):
    //    MUST trigger ZERO setState calls!
    gestureObj.pointers.set(1, { x: 100, y: 100 });
    gestureObj.pointers.set(2, { x: 200, y: 200 });
    app.onTouchStart({ touches: [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 200 }], preventDefault: noop });
    app.onGestureStart({ preventDefault: noop });
    app.onGestureEnd({ preventDefault: noop });
    gestureObj.pointers.delete(2);
    app.onTouchEnd({ touches: [{}] });
    gestureObj.pointers.delete(1);
    app.onTouchEnd({ touches: [] });
    assert.equal(app.setStateCalls, 0, `${rel}: empty-selection 2-finger pinch must execute 0 setState calls`);

    // 2. Non-empty selection in Selection mode across BOTH iPadOS event orderings:
    //    Ordering A: onTouchStart(2) -> onGestureStart -> onGestureEnd -> onTouchEnd(1) -> onTouchEnd(0)
    //    AND consecutive Pinch #2 immediately afterwards!
    app.state.activeTool = { type: 'selection' };
    // Simulate Finger 1 having hit empty canvas in selection mode (selectedElementIds cleared to {}, previousSelectedElementIds holds { cardA: true })
    app.state.selectedElementIds = {};
    app.state.previousSelectedElementIds = { cardA: true };
    gestureObj.pointers.set(1, { x: 100, y: 100 });
    gestureObj.pointers.set(2, { x: 200, y: 200 });
    app.setStateCalls = 0;

    app.onTouchStart({ touches: [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 200 }], preventDefault: noop });
    app.onGestureStart({ preventDefault: noop });
    assert.equal(app.setStateCalls, 0, `${rel}: already-cleared selectedElementIds needs no duplicate clear setState`);

    // Finger 2 lifts: onGestureEnd fires first, then onTouchEnd(1), then Finger 1 lifts onTouchEnd(0)
    app.onGestureEnd({ preventDefault: noop });
    assert.deepEqual({ ...app.state.selectedElementIds }, { cardA: true }, `${rel}: onGestureEnd must restore { cardA: true }`);
    assert.deepEqual({ ...app.state.previousSelectedElementIds }, {});
    assert.equal(app.setStateCalls, 1);

    gestureObj.pointers.delete(2);
    app.onTouchEnd({ touches: [{}] });
    gestureObj.pointers.delete(1);
    app.onTouchEnd({ touches: [] });
    assert.deepEqual(
      { ...app.state.selectedElementIds },
      { cardA: true },
      `${rel}: trailing onTouchEnd MUST NOT wipe restored { cardA: true } selection!`
    );
    assert.equal(app.setStateCalls, 1, `${rel}: trailing onTouchEnd must be a zero-setState no-op`);

    // Ordering B (Pinch #2 in Hand mode where { cardA: true } is in selectedElementIds and previousSelectedElementIds is {}):
    // pointerup removes pointer 2 BEFORE onGestureEnd fires, and onTouchEnd(1) fires BEFORE onGestureEnd!
    app.state.activeTool = { type: 'hand' };
    gestureObj.pointers.set(1, { x: 100, y: 100 });
    gestureObj.pointers.set(2, { x: 200, y: 200 });
    app.setStateCalls = 0;
    // Cold simultaneous 2-finger touchdown (didTapTwice === false)
    sandbox.didTapTwice = false;
    sandbox.al = false;
    app.onTouchStart({ touches: [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 200 }], preventDefault: noop });
    app.onGestureStart({ preventDefault: noop });
    assert.deepEqual({ ...app.state.selectedElementIds }, {}, `${rel}: cold 2-finger start clears selection once`);
    assert.equal(app.setStateCalls, 1, `${rel}: onTouchStart + onGestureStart must deduplicate into 1 setState`);

    // Pointer 2 lifts first -> onTouchEnd(1) fires -> then onGestureEnd fires with only 1 pointer left
    gestureObj.pointers.delete(2);
    app.onTouchEnd({ touches: [{}] });
    app.onGestureEnd({ preventDefault: noop });
    gestureObj.pointers.delete(1);
    app.onTouchEnd({ touches: [] });
    assert.deepEqual({ ...app.state.selectedElementIds }, { cardA: true }, `${rel}: Pinch #2 reverse event order must keep { cardA: true }`);
    assert.equal(app.setStateCalls, 2, `${rel}: exactly 1 clear + 1 restore setState across entire Pinch #2`);

    // 3. Accidental 1st-finger hit on unselected card B when pre-pinch selection was empty {}
    app.state.activeTool = { type: 'selection' };
    app.state.selectedElementIds = { cardB: true };
    app.state.previousSelectedElementIds = {};
    gestureObj.pointers.set(1, { x: 120, y: 120 });
    gestureObj.pointers.set(2, { x: 240, y: 240 });
    app.setStateCalls = 0;
    app.onTouchStart({ touches: [{ clientX: 120, clientY: 120 }, { clientX: 240, clientY: 240 }], preventDefault: noop });
    assert.deepEqual({ ...app.state.selectedElementIds }, {}, `${rel}: accidental 1st-finger cardB selection must be cleared on 2nd finger`);
    app.onTouchEnd({ touches: [{}] });
    app.onTouchEnd({ touches: [] });
    assert.deepEqual({ ...app.state.selectedElementIds }, {}, `${rel}: accidental cardB selection must stay {} after pinch lift`);
  }
});

test('iPad & touch Fix 3: LayerUI seals all 6 re-render penetration paths (newElement, isCropping, linear isDragging, Frame-1 zoom skip + settle reconcile, primary-touch isTouchScreen init, and MobileMenu <730px flag sync)', async () => {
  // Verify sketch-model isExcalidrawInteracting also covers selectedLinearElement.isDragging
  assert.equal(isExcalidrawInteracting({ selectedLinearElement: { isDragging: true } }), true);
  assert.equal(isExcalidrawInteracting({ selectedLinearElement: { isDragging: false } }), false);
  assert.equal(isExcalidrawInteracting({ editingLinearElement: { isDragging: true } }), true);

  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const layerEqSlice = isDev
      ? `${extractFunctionSlice(
          code,
          'var stripIrrelevantAppStateProps = (appState) => {',
          '  return ret;\n};'
        )}\n${extractFunctionSlice(
          code,
          'var areEqual2 = (prevProps, nextProps) => {',
          '  return __layerUiEqual;\n};'
        )}`
      : `var ${extractFunctionSlice(
          code,
          'A1=e=>{let{suggestedBindings:o,',
          'return!__eq&&o.app&&(o.app._hidesignLayerUiFrozen=!1),__eq}'
        )}; var areEqual2 = e5;`;

    const mobileMenuSyncSlice = isDev
      ? `var evalMobileMenuSync = (appState, elements, app) => {\n${extractFunctionSlice(
          code,
          '  const __mobileShapeActionsMounted = Boolean(',
          '    app._hidesignShapeActionsMounted = __mobileShapeActionsMounted;\n  }'
        )}\n  return __mobileShapeActionsMounted;\n};`
      : `var evalMobileMenuSync = (e, o, u) => {\n  ${extractFunctionSlice(
          code,
          'let __mm=Boolean(e.openMenu==="shape"',
          'u&&(u._hidesignShapeActionsDeferred=!1,u._hidesignShapeActionsMounted=__mm);'
        )}\n  return __mm;\n};`;

    const deviceInitExpr = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "device", (() => {',
          '    })());'
        )
      : extractFunctionSlice(
          code,
          'C(this,"device",(()=>{',
          ':fT})());'
        );

    const shallowEq = (
      a: Record<string, unknown>,
      b: Record<string, unknown>,
      comparators?: Record<string, (x: unknown, y: unknown) => boolean>
    ) => {
      const ak = Object.keys(a);
      const bk = Object.keys(b);
      if (ak.length !== bk.length) return false;
      return ak.every((k) => (comparators?.[k] ? comparators[k](a[k], b[k]) : a[k] === b[k]));
    };

    const sandbox: Record<string, unknown> = {
      isShallowEqual: shallowEq,
      rt: shallowEq,
      showSelectedShapeActions: (s: Record<string, unknown>) =>
        Object.keys((s.selectedElementIds || {}) as Record<string, unknown>).length > 0,
      fi: (s: Record<string, unknown>) =>
        Object.keys((s.selectedElementIds || {}) as Record<string, unknown>).length > 0,
      areEqual2: null,
      evalMobileMenuSync: null,
    };
    vm.runInNewContext(`${layerEqSlice}\n${mobileMenuSyncSlice}`, sandbox);
    const areEqual2 = sandbox.areEqual2 as (
      prev: Record<string, unknown>,
      next: Record<string, unknown>
    ) => boolean;
    const evalMobileMenuSync = sandbox.evalMobileMenuSync as (
      appState: Record<string, unknown>,
      elements: unknown[],
      app: Record<string, unknown>
    ) => boolean;

    const base = {
      viewModeEnabled: false,
      zenModeEnabled: false,
      openMenu: null,
      openDialog: null,
      contextMenu: null,
      theme: 'light',
      editingTextElement: null,
      activeTool: { type: 'selection', locked: false },
      stats: { open: false },
      cursorButton: 'up',
      scrollX: 0,
      scrollY: 0,
      zoom: { value: 1 },
      shouldCacheIgnoreZoom: false,
      lastPointerDownWith: 'mouse',
      previousSelectedElementIds: {},
      newElement: null,
      multiElement: null,
      isCropping: false,
      selectedLinearElement: null,
      editingLinearElement: null,
      draggingElement: null,
      resizingElement: null,
      selectionElement: null,
      selectedElementsAreBeingDragged: false,
      isResizing: false,
      isRotating: false,
      selectedElementIds: {},
      selectedGroupIds: {},
    };

    // 3(a): All 4 newly sealed gesture modes freeze LayerUI mid-gesture AND reconcile once on release
    for (const [label, activePatch, idleAfterPatch] of [
      [
        'newElement single-drag creation',
        { cursorButton: 'down', newElement: { id: 'n1', type: 'rectangle' }, multiElement: null },
        { cursorButton: 'up', newElement: null },
      ],
      [
        'image cropping drag',
        { cursorButton: 'down', isCropping: true },
        { cursorButton: 'up', isCropping: false },
      ],
      [
        'selectedLinearElement endpoint/segment drag',
        {
          cursorButton: 'down',
          selectedElementIds: { arr1: true },
          selectedLinearElement: { elementId: 'arr1', isDragging: true, pointIndex: 1 },
        },
        {
          cursorButton: 'up',
          selectedElementIds: { arr1: true },
          selectedLinearElement: { elementId: 'arr1', isDragging: false, pointIndex: null },
        },
      ],
      [
        'editingLinearElement control-point drag',
        {
          cursorButton: 'down',
          editingLinearElement: { elementId: 'line1', isDragging: true },
        },
        {
          cursorButton: 'up',
          editingLinearElement: { elementId: 'line1', isDragging: false },
        },
      ],
    ] as const) {
      const appObj: Record<string, unknown> = {};
      const preProps = { children: null, canvas: null, app: appObj, appState: base };
      const duringProps = {
        children: null,
        canvas: null,
        app: appObj,
        appState: { ...base, ...activePatch },
      };
      assert.equal(areEqual2(preProps, duringProps), true, `${rel}: LayerUI must stay frozen during ${label}`);
      assert.equal(appObj._hidesignLayerUiFrozen, true);

      const postProps = {
        children: null,
        canvas: null,
        app: appObj,
        appState: { ...base, ...idleAfterPatch },
      };
      assert.equal(areEqual2(preProps, postProps), false, `${rel}: LayerUI must reconcile once on pointerup after ${label}`);
      assert.equal(appObj._hidesignLayerUiFrozen, false);
    }

    // Multi-point polyline (`newElement` + `multiElement` both non-null) MUST NOT freeze so Footer/MobileMenu finalize checkmark renders!
    const polyApp: Record<string, unknown> = {};
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: polyApp, appState: base },
        {
          children: null,
          canvas: null,
          app: polyApp,
          appState: {
            ...base,
            newElement: { id: 'l1', type: 'line' },
            multiElement: { id: 'l1', type: 'line' },
          },
        }
      ),
      false,
      `${rel}: multiElement polyline creation must update LayerUI so finalize button appears`
    );

    // 3(b): Stripped transient props (lastPointerDownWith, previousSelectedElementIds) + Frame-1 pinch zoom skip + settle reconciliation
    const zoomApp: Record<string, unknown> = { _skipLayerUiZoom: true };
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: zoomApp, appState: base },
        {
          children: null,
          canvas: null,
          app: zoomApp,
          appState: {
            ...base,
            lastPointerDownWith: 'touch',
            previousSelectedElementIds: { old: true },
          },
        }
      ),
      true,
      `${rel}: lastPointerDownWith and previousSelectedElementIds mutations must not re-render LayerUI`
    );

    // Frame 1 of pinch-zoom (shouldCacheIgnoreZoom: false -> true, zoom: 1.0 -> 1.18): ZERO LayerUI penetration!
    const z118 = { value: 1.18 };
    const pinchFrame1 = { ...base, shouldCacheIgnoreZoom: true, zoom: z118 };
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: zoomApp, appState: base },
        { children: null, canvas: null, app: zoomApp, appState: pinchFrame1 }
      ),
      true,
      `${rel}: Frame 1 of pinch-zoom (shouldCacheIgnoreZoom false -> true) must NOT penetrate LayerUI`
    );
    assert.equal(zoomApp._hidesignLayerUiZoomSkipped, true);

    // 300ms settle (shouldCacheIgnoreZoom: true -> false) reconciles zoom badge ONCE even against same z118 ref!
    const settledPinch = { ...pinchFrame1, shouldCacheIgnoreZoom: false };
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: zoomApp, appState: pinchFrame1 },
        { children: null, canvas: null, app: zoomApp, appState: settledPinch }
      ),
      false,
      `${rel}: 300ms zoom settle must reconcile LayerUI zoom percentage once`
    );
    assert.equal(zoomApp._hidesignLayerUiZoomSkipped, false);
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: zoomApp, appState: settledPinch },
        { children: null, canvas: null, app: zoomApp, appState: { ...settledPinch } }
      ),
      true,
      `${rel}: post-settle idle frame memoizes cleanly`
    );

    // 3(c): Primary touch device initialization matrix
    const evalDeviceInit = (opts: { coarse: boolean; ua: string; mtp: number }) => {
      const box: Record<string, unknown> = {
        __publicField: (obj: Record<string, unknown>, k: string, v: unknown) => {
          obj[k] = v;
        },
        C: (obj: Record<string, unknown>, k: string, v: unknown) => {
          obj[k] = v;
        },
        deviceContextInitialValue: { isTouchScreen: false, editor: { isMobile: false } },
        fT: { isTouchScreen: false, editor: { isMobile: false } },
        window: {
          matchMedia: (q: string) => ({ matches: q === '(pointer: coarse)' ? opts.coarse : false }),
        },
        navigator: { userAgent: opts.ua, maxTouchPoints: opts.mtp },
        target: {},
      };
      vm.runInNewContext(`(function(){ ${deviceInitExpr} }).call(target);`, box);
      return ((box.target as { device: { isTouchScreen: boolean } }).device).isTouchScreen;
    };

    assert.equal(
      evalDeviceInit({
        coarse: true,
        ua: 'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15',
        mtp: 5,
      }),
      true,
      `${rel}: iPad coarse pointer initializes isTouchScreen: true`
    );
    assert.equal(
      evalDeviceInit({
        coarse: false, // e.g. iPad Pro with Magic Trackpad attached reporting primary pointer:fine
        ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
        mtp: 5,
      }),
      true,
      `${rel}: iPadOS desktop-class UA (Macintosh + maxTouchPoints=5) initializes isTouchScreen: true even with Magic Trackpad`
    );
    assert.equal(
      evalDeviceInit({
        coarse: true,
        ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
        mtp: 5,
      }),
      true,
      `${rel}: Android initializes isTouchScreen: true`
    );
    assert.equal(
      evalDeviceInit({
        coarse: false,
        ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15',
        mtp: 0,
      }),
      false,
      `${rel}: macOS desktop initializes isTouchScreen: false`
    );
    assert.equal(
      evalDeviceInit({
        coarse: false,
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        mtp: 10,
      }),
      false,
      `${rel}: Windows touchscreen laptop with mouse/trackpad (pointer: fine) keeps isTouchScreen: false for double-click text autoSelect`
    );

    // 3(d): MobileMenu (<730px) resets stale _hidesignShapeActionsDeferred = true so areEqual2 never permanently breaks
    const breakpointApp: Record<string, unknown> = {
      _hidesignShapeActionsDeferred: true,
      _hidesignShapeActionsMounted: false,
    };
    const mobileIdle = { ...base, selectedElementIds: { r1: true }, openMenu: null };
    // Before MobileMenu sync, stale _hidesignShapeActionsDeferred === true forces areEqual2 -> false
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: breakpointApp, appState: mobileIdle },
        { children: null, canvas: null, app: breakpointApp, appState: { ...mobileIdle } }
      ),
      false
    );
    // MobileMenu renders once -> resets _hidesignShapeActionsDeferred = false & syncs _hidesignShapeActionsMounted
    assert.equal(evalMobileMenuSync(mobileIdle, [{ id: 'r1' }], breakpointApp), false);
    assert.equal(breakpointApp._hidesignShapeActionsDeferred, false);
    assert.equal(breakpointApp._hidesignShapeActionsMounted, false);
    // Now areEqual2 memoizes cleanly again!
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: breakpointApp, appState: mobileIdle },
        { children: null, canvas: null, app: breakpointApp, appState: { ...mobileIdle } }
      ),
      true,
      `${rel}: MobileMenu must clear _hidesignShapeActionsDeferred so <730px memoization stays intact`
    );
    assert.equal(
      evalMobileMenuSync({ ...mobileIdle, openMenu: 'shape' }, [{ id: 'r1' }], breakpointApp),
      true
    );
    assert.equal(breakpointApp._hidesignShapeActionsMounted, true);
  }
});

test('iPad & touch Fix 4: handleSketchLostPointerCapture guards multi-touch pinch against premature post-drag sync, and handleCanvasPanUsingWheelOrSpaceDrag cleans up on pointercancel (dev & prod)', async () => {
  // Part A: handleSketchLostPointerCapture multi-touch state machine
  const activeTouchIds = new Set<number>([1, 2]);

  // 1. Mid-gesture releasePointerCapture while finger 1 is still physically pressed (buttons = 1) -> keep active
  assert.deepEqual(
    handleSketchLostPointerCapture({
      pointerDownActive: true,
      activeTouchPointerIds: activeTouchIds,
      pointerId: 1,
      pointerType: 'touch',
      buttons: 1,
    }),
    { shouldReleaseGesture: false }
  );
  assert.deepEqual(Array.from(activeTouchIds), [1, 2]);

  // 2. Finger 2 lifts and fires lostpointercapture(buttons = 0) while Finger 1 is STILL down -> MUST NOT release gesture!
  assert.deepEqual(
    handleSketchLostPointerCapture({
      pointerDownActive: true,
      activeTouchPointerIds: activeTouchIds,
      pointerId: 2,
      pointerType: 'touch',
      buttons: 0,
    }),
    { shouldReleaseGesture: false }
  );
  assert.deepEqual(Array.from(activeTouchIds), [1]);

  // 3. Stray mouse lostpointercapture while Finger 1 is still down -> MUST NOT release gesture!
  assert.deepEqual(
    handleSketchLostPointerCapture({
      pointerDownActive: true,
      activeTouchPointerIds: activeTouchIds,
      pointerId: 99,
      pointerType: 'mouse',
      buttons: 0,
    }),
    { shouldReleaseGesture: false }
  );

  // 4. Last finger (Finger 1) loses capture with buttons = 0 while pointerDownActive is still true -> releases cleanly!
  assert.deepEqual(
    handleSketchLostPointerCapture({
      pointerDownActive: true,
      activeTouchPointerIds: activeTouchIds,
      pointerId: 1,
      pointerType: 'touch',
      buttons: 0,
    }),
    { shouldReleaseGesture: true }
  );
  assert.equal(activeTouchIds.size, 0);

  // 5. Trailing lostpointercapture after pointerup already set pointerDownActive = false -> no-op
  assert.deepEqual(
    handleSketchLostPointerCapture({
      pointerDownActive: false,
      activeTouchPointerIds: activeTouchIds,
      pointerId: 1,
      pointerType: 'touch',
      buttons: 0,
    }),
    { shouldReleaseGesture: false }
  );

  // 6. Desktop mouse off-window button release self-heals when no touch pointers remain
  assert.deepEqual(
    handleSketchLostPointerCapture({
      pointerDownActive: true,
      activeTouchPointerIds: activeTouchIds,
      pointerId: 1,
      pointerType: 'mouse',
      buttons: 0,
    }),
    { shouldReleaseGesture: true }
  );

  // Part B: handleCanvasPanUsingWheelOrSpaceDrag pointercancel teardown in dev & prod
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const panSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "handleCanvasPanUsingWheelOrSpaceDrag", (event) => {',
          '      window.addEventListener("pointercancel", teardown);\n      return true;\n    });'
        )
      : extractFunctionSlice(
          code,
          'C(this,"handleCanvasPanUsingWheelOrSpaceDrag",t=>{',
          'window.addEventListener("pointercancel",s),!0});'
        );

    const listeners = new Map<string, Set<() => void>>();
    const sandbox: Record<string, unknown> = {
      __publicField: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      C: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      gesture: { pointers: new Map([[1, { x: 100, y: 100 }]]) },
      fe: { pointers: new Map([[1, { x: 100, y: 100 }]]) },
      POINTER_BUTTON: { WHEEL: 1, MAIN: 0 },
      To: { WHEEL: 1, MAIN: 0 },
      CURSOR_TYPE: { GRABBING: 'grabbing', GRAB: 'grab' },
      we: { GRABBING: 'grabbing', GRAB: 'grab' },
      isHoldingSpace: false,
      Mn: false,
      isPanning: false,
      ll: false,
      isDraggingScrollBar: false,
      Dg: false,
      lastPointerUp: null,
      cl: null,
      isHandToolActive: () => true,
      Xo: () => true,
      setCursor: () => {},
      Te: () => {},
      setCursorForShape: () => {},
      go: () => {},
      withBatchedUpdates: (fn: unknown) => fn,
      Fe: (fn: unknown) => fn,
      withBatchedUpdatesThrottled: (fn: (...args: unknown[]) => void) =>
        Object.assign(fn, { flush: () => {} }),
      Ad: (fn: (...args: unknown[]) => void) => Object.assign(fn, { flush: () => {} }),
      window: {
        navigator: { platform: 'MacIntel' },
        addEventListener: (type: string, cb: () => void) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(cb);
        },
        removeEventListener: (type: string, cb: () => void) => {
          listeners.get(type)?.delete(cb);
        },
      },
    };

    const PanHarness = vm.runInNewContext(
      `(class PanHarness {
        constructor() {
          this.interactiveCanvas = {};
          this.state = { cursorButton: 'up', viewModeEnabled: false, editingTextElement: null, scrollX: 0, scrollY: 0, zoom: { value: 1 } };
          ${panSlice}
        }
        focusContainer() {}
        savePointer() {}
        translateCanvas() {}
        setState(u) {
          const p = typeof u === 'function' ? u(this.state) : u;
          if (p) this.state = { ...this.state, ...p };
        }
      })`,
      sandbox
    ) as new () => { handleCanvasPanUsingWheelOrSpaceDrag: (ev: Record<string, unknown>) => boolean };

    const panApp = new PanHarness();
    const started = panApp.handleCanvasPanUsingWheelOrSpaceDrag({
      button: 0,
      clientX: 200,
      clientY: 150,
      preventDefault: () => {},
    });
    assert.equal(started, true);
    assert.equal(isDev ? sandbox.isPanning : sandbox.ll, true);
    assert.equal(listeners.get('pointercancel')?.size, 1, `${rel}: must bind window pointercancel during pan`);

    // Simulate iPadOS system gesture firing pointercancel (without pointerup or blur!)
    const cancelHandler = Array.from(listeners.get('pointercancel')!)[0];
    cancelHandler();
    assert.equal(isDev ? sandbox.isPanning : sandbox.ll, false, `${rel}: pointercancel must reset isPanning = false`);
    assert.equal(listeners.get('pointermove')?.size ?? 0, 0);
    assert.equal(listeners.get('pointerup')?.size ?? 0, 0);
    assert.equal(listeners.get('pointercancel')?.size ?? 0, 0);
    assert.equal(listeners.get('blur')?.size ?? 0, 0);
  }
});

test('iPad & touch Fix 5: iPadOS & iOS Safari use native VSync requestAnimationFrame in throttleRAF and handleWheel (0 7.5ms setTimeout macrotasks), while desktop macOS Safari retains 120Hz micro-throttling', async () => {
  const ipadDesktopModeSafariUA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
  const iphoneSafariUA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

  // 1. throttleRAF in dev & prod chunks
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');
    const fnSlice = isDev
      ? extractFunctionSlice(code, 'var throttleRAF = (fn, opts) => {', '  return ret;\n};')
      : 'var throttleRAF = ' +
        extractFunctionSlice(code, 'pd=(e,t)=>{', 'cancelAnimationFrame(n),n=null)},a}').slice(3) +
        ';';

    for (const [deviceLabel, ua, mtp] of [
      ['iPadOS Safari (Desktop UA + maxTouchPoints=5)', ipadDesktopModeSafariUA, 5],
      ['iOS Safari (iPhone UA + maxTouchPoints=5)', iphoneSafariUA, 5],
    ] as const) {
      let rafCalls = 0;
      let timeoutCalls = 0;
      const rafCallbacks: Array<() => void> = [];
      const box = {
        define_import_meta_env_default: { MODE: 'production' },
        M: { MODE: 'production' },
        navigator: { userAgent: ua, maxTouchPoints: mtp },
        performance: { now: () => 100 },
        window: {
          requestAnimationFrame: (cb: () => void) => {
            rafCalls += 1;
            rafCallbacks.push(cb);
            return rafCalls;
          },
          setTimeout: () => {
            timeoutCalls += 1;
            return 1;
          },
          clearTimeout: () => {},
        },
        cancelAnimationFrame: () => {},
        throttleRAF: null as unknown,
      };
      vm.runInNewContext(fnSlice, box);
      const throttleRAF = box.throttleRAF as (fn: (v: number) => void) => (v: number) => void;
      const delivered: number[] = [];
      const fn = throttleRAF((v) => delivered.push(v));
      fn(1);
      fn(2);
      assert.equal(timeoutCalls, 0, `${rel} [${deviceLabel}]: must NOT arm 7.5ms setTimeout`);
      assert.equal(rafCalls, 1, `${rel} [${deviceLabel}]: must schedule exactly 1 native VSync rAF`);
      assert.deepEqual(delivered, [], `${rel} [${deviceLabel}]: must wait for VSync rAF instead of synchronous mid-frame draw`);
      rafCallbacks[0]();
      assert.deepEqual(delivered, [2]);
    }
  }

  // 2. handleWheel in dev & prod index (e.g. iPad Pro with Magic Trackpad wheel scrolling)
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');
    const wheelSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "_wheelRafId", null);',
          '      if (this._wheelRafId === null) {\n        this._wheelRafId = window.requestAnimationFrame(this._flushPendingWheel);\n      }\n    });'
        )
      : extractFunctionSlice(
          code,
          'C(this,"_wheelRafId",null);',
          'this._wheelRafId===null&&(this._wheelRafId=window.requestAnimationFrame(this._flushPendingWheel))});'
        );

    let rafCalls = 0;
    let timeoutCalls = 0;
    class FakeCanvas {}
    const box: Record<string, unknown> = {
      __publicField: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      C: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      __hidesignFlushInRaf: (fn: () => void) => fn(),
      HTMLCanvasElement: FakeCanvas,
      HTMLTextAreaElement: class {},
      HTMLIFrameElement: class {},
      KEYS: { CTRL_OR_CMD: 'metaKey' },
      y: { CTRL_OR_CMD: 'metaKey' },
      ZOOM_STEP: 0.1,
      Fn: 0.1,
      isPanning: false,
      ll: false,
      isDraggingScrollBar: false,
      Dg: false,
      getNormalizedZoom: (z: number) => z,
      Ao: (z: number) => z,
      getStateForZoom: (_o: unknown, s: unknown) => s,
      Qo: (_o: unknown, s: unknown) => s,
      navigator: { userAgent: ipadDesktopModeSafariUA, maxTouchPoints: 5 },
      performance: { now: () => 200 },
      window: {
        requestAnimationFrame: () => {
          rafCalls += 1;
          return rafCalls;
        },
        setTimeout: () => {
          timeoutCalls += 1;
          return 1;
        },
        clearTimeout: () => {},
      },
    };
    vm.runInNewContext(
      `class PadWheelApp {
        constructor() {
          this.unmounted = false;
          this.state = { zoom: { value: 1 }, scrollX: 0, scrollY: 0 };
          this.translateCanvas = () => {};
          this.resetShouldCacheIgnoreZoomDebounced = () => {};
          ${wheelSlice}
        }
      }
      globalThis.PadWheelApp = PadWheelApp;`,
      box
    );
    const padApp = new (box.PadWheelApp as new () => { handleWheel: (ev: Record<string, unknown>) => void })();
    const canvas = new FakeCanvas();
    padApp.handleWheel({ target: canvas, deltaX: 8, deltaY: 12, preventDefault: () => {} });
    padApp.handleWheel({ target: canvas, deltaX: 4, deltaY: 6, preventDefault: () => {} });
    assert.equal(timeoutCalls, 0, `${rel}: iPad Magic Trackpad wheel pan must NOT use 7.5ms setTimeout`);
    assert.equal(rafCalls, 1, `${rel}: iPad Magic Trackpad wheel pan must coalesce onto native VSync rAF`);
  }
});

test('iPad & touch Fix 6: onResize guards ShapeCache against 100dvh address-bar resizes, maybeOpenContextMenuAfterPointerDownOnTouchDevices is neutralized, and strokeGrid batches into <=2 dashPeriod-aligned strokes (dev & prod)', async () => {
  // Part A: onResize DPR guard & maybeOpenContextMenuAfterPointerDownOnTouchDevices no-op (dev & prod index)
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const resizeSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "_lastDevicePixelRatio",',
          '      this.setState({});\n    }));'
        )
      : extractFunctionSlice(
          code,
          'C(this,"_lastDevicePixelRatio",',
          'this.setState({})}));'
        );

    const ctxMenuTouchSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "maybeOpenContextMenuAfterPointerDownOnTouchDevices",',
          '() => {});'
        )
      : extractFunctionSlice(
          code,
          'C(this,"maybeOpenContextMenuAfterPointerDownOnTouchDevices",',
          '()=>{});'
        );

    let currentDpr = 2;
    let deletedCount = 0;
    let timeoutArmed = 0;
    let viewportRefreshes = 0;
    let domRectUpdates = 0;
    let stateUpdates = 0;
    const elements = [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }];

    const sandbox: Record<string, unknown> = {
      __publicField: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      C: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      withBatchedUpdates: (fn: unknown) => fn,
      Fe: (fn: unknown) => fn,
      supportsResizeObserver: true,
      Qi: true,
      ShapeCache: {
        delete: () => {
          deletedCount += 1;
        },
      },
      fr: {
        delete: () => {
          deletedCount += 1;
        },
      },
      window: {
        get devicePixelRatio() {
          return currentDpr;
        },
        setTimeout: () => {
          timeoutArmed += 1;
          return 1;
        },
      },
    };

    vm.runInNewContext(
      `class ResizeTouchHarness {
        constructor() {
          this.scene = { getElementsIncludingDeleted: () => elements };
          ${resizeSlice}
          ${ctxMenuTouchSlice}
        }
        refreshViewportBreakpoints() { onVp(); }
        updateDOMRect() { onRect(); }
        refreshEditorBreakpoints() {}
        setState() { onState(); }
        handleCanvasContextMenu() { throw new Error('must never fire touch context menu'); }
      }
      globalThis.ResizeTouchHarness = ResizeTouchHarness;`,
      Object.assign(sandbox, {
        elements,
        onVp: () => {
          viewportRefreshes += 1;
        },
        onRect: () => {
          domRectUpdates += 1;
        },
        onState: () => {
          stateUpdates += 1;
        },
      })
    );
    const app = new (sandbox.ResizeTouchHarness as new () => {
      onResize: () => void;
      maybeOpenContextMenuAfterPointerDownOnTouchDevices: (ev: { pointerType: string }) => void;
    })();

    // 10 consecutive 100dvh Safari URL-bar resizes at constant DPR = 2 -> ZERO ShapeCache deletions!
    for (let i = 0; i < 10; i += 1) {
      app.onResize();
    }
    assert.equal(deletedCount, 0, `${rel}: 100dvh resizes with unchanged DPR must delete 0 ShapeCache entries`);
    assert.equal(viewportRefreshes, 10, `${rel}: onResize must still refresh viewport breakpoints`);
    assert.equal(domRectUpdates, 10, `${rel}: onResize must still update DOM rect`);
    assert.equal(stateUpdates, 10);

    // Actual monitor DPR change (2 -> 3) -> clears ShapeCache once; subsequent resize at DPR 3 deletes 0!
    currentDpr = 3;
    app.onResize();
    assert.equal(deletedCount, 3, `${rel}: actual DPR change 2 -> 3 must invalidate ShapeCache`);
    app.onResize();
    assert.equal(deletedCount, 3, `${rel}: subsequent resize at DPR 3 must keep ShapeCache warm`);

    // Touch pointerdown context menu timer is a strict no-op (0 timers armed)
    app.maybeOpenContextMenuAfterPointerDownOnTouchDevices({ pointerType: 'touch' });
    assert.equal(timeoutArmed, 0, `${rel}: touch pointerdown must arm 0 context-menu timers`);
  }

  // Part B: strokeGrid dual-path batching in dev & prod chunks
  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    const gridSlice = isDev
      ? extractFunctionSlice(
          code,
          'var strokeGrid = (context, gridSize, gridStep, scrollX, scrollY, zoom, width, height) => {',
          '  context.restore();\n};'
        )
      : 'var strokeGrid = ' +
        extractFunctionSlice(
          code,
          'g7=(e,t,n,r,o,i,a,s)=>{',
          'e.restore()}'
        ).slice('g7='.length) +
        ';';

    const makeMockCtx = () => {
      const strokes: Array<{
        strokeStyle: string;
        lineWidth: number;
        lineDash: number[];
        segments: Array<[number, number, number, number]>;
      }> = [];
      let curSegments: Array<[number, number, number, number]> = [];
      let mx = 0;
      let my = 0;
      let currentDash: number[] = [];
      const ctx = {
        lineWidth: 1,
        strokeStyle: '',
        saveCount: 0,
        restoreCount: 0,
        save() {
          this.saveCount += 1;
        },
        restore() {
          this.restoreCount += 1;
        },
        translate() {},
        beginPath() {
          curSegments = [];
        },
        setLineDash(d: number[]) {
          currentDash = d.slice();
        },
        moveTo(x: number, y: number) {
          mx = x;
          my = y;
        },
        lineTo(x: number, y: number) {
          curSegments.push([mx, my, x, y]);
        },
        stroke() {
          strokes.push({
            strokeStyle: this.strokeStyle,
            lineWidth: this.lineWidth,
            lineDash: currentDash.slice(),
            segments: curSegments.slice(),
          });
        },
      };
      return { ctx, strokes };
    };

    const gridBox: Record<string, unknown> = {
      GridLineColor: { Bold: '#dddddd', Regular: '#e5e5e5' },
      Ti: { Bold: '#dddddd', Regular: '#e5e5e5' },
      strokeGrid: null,
    };
    vm.runInNewContext(gridSlice, gridBox);
    const strokeGrid = gridBox.strokeGrid as (
      ctx: unknown,
      gridSize: number,
      gridStep: number,
      scrollX: number,
      scrollY: number,
      zoom: { value: number },
      width: number,
      height: number
    ) => void;

    // 1. 1400x900 viewport with gridSize=20, gridStep=5, fractional scrollX/Y & zoom=1.25 -> EXACTLY 2 stroke() calls!
    const run1 = makeMockCtx();
    strokeGrid(run1.ctx, 20, 5, 17.35, -43.8, { value: 1.25 }, 1400, 900);
    assert.equal(run1.strokes.length, 2, `${rel}: gridStep=5 must emit at most 2 batched stroke() calls (was 120+)`);
    assert.equal(run1.strokes[0].strokeStyle, '#e5e5e5');
    assert.equal(run1.strokes[1].strokeStyle, '#dddddd');
    assert.deepEqual(Array.from(run1.strokes[1].lineDash), []);
    assert.equal(run1.ctx.saveCount, 1);
    assert.equal(run1.ctx.restoreCount, 1);

    // Verify every Regular dashed subpath has exact integer-multiple length of dashPeriod so 0 dash drift occurs across subpaths!
    const regDashPeriod = run1.strokes[0].lineDash[0] + run1.strokes[0].lineDash[1];
    assert.ok(regDashPeriod > 0);
    for (const [x0, y0, x1, y1] of run1.strokes[0].segments) {
      const segLen = Math.hypot(x1 - x0, y1 - y0);
      const multiples = segLen / regDashPeriod;
      assert.ok(
        Math.abs(multiples - Math.round(multiples)) < 1e-9,
        `${rel}: regular grid subpath length ${segLen} must be an exact multiple of dashPeriod ${regDashPeriod}`
      );
    }

    // 2. gridStep=1 -> 1 single Regular stroke() call
    const run2 = makeMockCtx();
    strokeGrid(run2.ctx, 20, 1, 0, 0, { value: 1 }, 1024, 768);
    assert.equal(run2.strokes.length, 1, `${rel}: gridStep=1 must emit 1 single batched stroke()`);
    assert.equal(run2.strokes[0].strokeStyle, '#e5e5e5');

    // 3. Zoomed out (actualGridSize = 20 * 0.3 = 6 < 10, gridStep=5) -> 1 single Bold stroke() call
    const run3 = makeMockCtx();
    strokeGrid(run3.ctx, 20, 5, 0, 0, { value: 0.3 }, 1400, 900);
    assert.equal(run3.strokes.length, 1, `${rel}: actualGridSize < 10 with gridStep=5 must emit 1 Bold stroke()`);
    assert.equal(run3.strokes[0].strokeStyle, '#dddddd');

    // 4. Boundary/invalid inputs (gridSize <= 0 or zoom.value <= 0) safely no-op with 0 strokes
    const runInvalid = makeMockCtx();
    strokeGrid(runInvalid.ctx, 0, 5, 0, 0, { value: 1 }, 800, 600);
    strokeGrid(runInvalid.ctx, 20, 5, 0, 0, { value: 0 }, 800, 600);
    assert.equal(runInvalid.strokes.length, 0);
  }
});

test('Review regressions (dev & prod): multi-touch never strands cursorButton:"down" in hand/penMode, preserves resize-handle & touchcancel/pointercancel selections, avoids onGestureStart hysteresis zoom pop, and freezes LayerUI during elbow-arrow segment drag', async () => {
  // 1. Elbow-arrow fixed-segment drag recognized by isExcalidrawInteracting only while cursorButton === "down"
  assert.equal(
    isExcalidrawInteracting({
      cursorButton: 'down',
      selectedLinearElement: {
        elbowed: true,
        isDragging: false,
        pointerDownState: { segmentMidpoint: { index: 1 } },
      },
    }),
    true
  );
  assert.equal(
    isExcalidrawInteracting({
      cursorButton: 'up',
      selectedLinearElement: {
        elbowed: true,
        isDragging: false,
        pointerDownState: { segmentMidpoint: { index: 1 } },
      },
    }),
    false
  );

  for (const rel of [
    'node_modules/@excalidraw/excalidraw/dist/dev/index.js',
    'node_modules/@excalidraw/excalidraw/dist/prod/index.js',
  ]) {
    const absPath = path.join(root, rel);
    const { code } = patchesModule.patchExcalidrawSource(await fs.readFile(absPath, 'utf8'), absPath);
    const isDev = rel.includes('/dev/');

    // Verify snapLines.length guard and early gesture.pointers.size > 1 exit before cursorButton:"down"
    if (isDev) {
      assert.match(code, /if \(this\.state\.snapLines\.length\) \{\s*this\.setAppState\(\{ snapLines: \[\] \}\);/);
      assert.match(
        code,
        /if \(this\.handleCanvasPanUsingWheelOrSpaceDrag\(event\)\) \{\s*return;\s*\}\s*if \(gesture\.pointers\.size > 1\) \{\s*return;\s*\}\s*this\.setState\(\{\s*lastPointerDownWith: event\.pointerType,\s*cursorButton: "down"/
      );
    } else {
      assert.match(code, /this\.state\.snapLines\.length&&this\.setAppState\(\{snapLines:\[\]\}\)/);
      assert.match(
        code,
        /ll\|\|\(this\.lastPointerDownEvent=t,this\.handleCanvasPanUsingWheelOrSpaceDrag\(t\)\)\|\|fe\.pointers\.size>1\)return;if\(this\.setState\(\{lastPointerDownWith:t\.pointerType,cursorButton:"down"\}\)/
      );
    }

    const updateGestureSlice = isDev
      ? extractFunctionSlice(
          code,
          '  updateGestureOnPointerDown(event) {',
          '      gesture.initialDistance = getDistance(\n        Array.from(gesture.pointers.values())\n      );\n    }\n  }'
        )
      : extractFunctionSlice(
          code,
          'updateGestureOnPointerDown(t){',
          'fe.initialDistance=Fu(Array.from(fe.pointers.values())))}'
        );

    const canvasRefSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "handleInteractiveCanvasRef", (canvas) => {',
          '        );\n      }\n    });'
        )
      : extractFunctionSlice(
          code,
          'C(this,"handleInteractiveCanvasRef",t=>{',
          'this.interactiveCanvas?.removeEventListener("touchcancel",this.onTouchEnd))});'
        );

    const gestureSlice = isDev
      ? extractFunctionSlice(
          code,
          '    // fires only on Safari\n    __publicField(this, "onGestureStart",',
          '      gesture.initialScale = null;\n    }));'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onGestureStart",Fe(',
          'fe.initialScale=null}));'
        );

    const blurSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "onBlur", withBatchedUpdates(() => {',
          '      this.setState((prevState) => prevState.cursorButton === "down" ? { isBindingEnabled: true, cursorButton: "up" } : { isBindingEnabled: true });\n    }));'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onBlur",Fe(()=>{',
          'this.setState(__ps=>__ps.cursorButton==="down"?{isBindingEnabled:!0,cursorButton:"up"}:{isBindingEnabled:!0})}));'
        );

    const touchSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "onTouchStart", (event) => {',
          '          this.setState?.((prevState) => prevState.cursorButton === "down" ? { cursorButton: "up" } : null);\n        }\n      }\n    });'
        )
      : extractFunctionSlice(
          code,
          'C(this,"onTouchStart",t=>{',
          'this.setState?.(__ps=>__ps.cursorButton==="down"?{cursorButton:"up"}:null))});'
        );

    const removePointerSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "removePointer", (event) => {',
          '          this.setState?.((prevState) => prevState.cursorButton === "down" ? { cursorButton: "up" } : null);\n        }\n      }\n    });'
        )
      : extractFunctionSlice(
          code,
          'C(this,"removePointer",t=>{',
          'this.setState?.(__ps=>__ps.cursorButton==="down"?{cursorButton:"up"}:null))});'
        );

    const pointerMoveSlice = isDev
      ? extractFunctionSlice(
          code,
          '    __publicField(this, "_touchPinchRafId", null);',
          '      if (isHoldingSpace || isPanning || isDraggingScrollBar || isHandToolActive(this.state)) {\n        return;\n      }'
        ) + '\n      __onSinglePointerFallthrough();\n    });'
      : extractFunctionSlice(
          code,
          'C(this,"_touchPinchRafId",null);',
          'if(Mn||ll||Dg||Xo(this.state))return;'
        ) + '__onSinglePointerFallthrough()});';

    const layerEqSlice = isDev
      ? `${extractFunctionSlice(
          code,
          'var stripIrrelevantAppStateProps = (appState) => {',
          '  return ret;\n};'
        )}\n${extractFunctionSlice(
          code,
          'var areEqual2 = (prevProps, nextProps) => {',
          '  return __layerUiEqual;\n};'
        )}`
      : `var ${extractFunctionSlice(
          code,
          'A1=e=>{let{suggestedBindings:o,',
          'return!__eq&&o.app&&(o.app._hidesignLayerUiFrozen=!1),__eq}'
        )}; var areEqual2 = e5;`;

    const gestureObj = {
      pointers: new Map<number, { x: number; y: number }>(),
      lastCenter: null as { x: number; y: number } | null,
      initialDistance: null as number | null,
      initialScale: null as number | null,
    };
    const getCenterFn = (pointers: Map<number, { x: number; y: number }>) => {
      const arr = Array.from(pointers.values());
      return {
        x: arr.reduce((s, p) => s + p.x, 0) / arr.length,
        y: arr.reduce((s, p) => s + p.y, 0) / arr.length,
      };
    };
    const getDistanceFn = ([a, b]: Array<{ x: number; y: number }>) =>
      Math.hypot(b.x - a.x, b.y - a.y);
    const shallowEq = (
      a: Record<string, unknown>,
      b: Record<string, unknown>,
      comparators?: Record<string, (x: unknown, y: unknown) => boolean>
    ) => {
      const ak = Object.keys(a);
      const bk = Object.keys(b);
      if (ak.length !== bk.length) return false;
      return ak.every((k) => (comparators?.[k] ? comparators[k](a[k], b[k]) : a[k] === b[k]));
    };
    const makeNextSel = (next: Record<string, boolean>, prev: { selectedElementIds: Record<string, boolean> }) =>
      shallowEq(prev.selectedElementIds, next) ? prev.selectedElementIds : next;

    let fallthroughCount = 0;
    let cleanupCalls = 0;
    const sandbox: Record<string, unknown> = {
      __publicField: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      C: (obj: Record<string, unknown>, k: string, v: unknown) => {
        obj[k] = v;
      },
      __hidesignFlushInRaf: (cb: () => void) => cb(),
      withBatchedUpdates: (fn: unknown) => fn,
      Fe: (fn: unknown) => fn,
      gesture: gestureObj,
      fe: gestureObj,
      getCenter: getCenterFn,
      Ou: getCenterFn,
      getDistance: getDistanceFn,
      Fu: getDistanceFn,
      getNormalizedZoom: (z: number) => z,
      Ao: (z: number) => z,
      getStateForZoom: ({ nextZoom }: { nextZoom: number }, s: Record<string, unknown>) => ({
        ...s,
        zoom: { value: nextZoom },
      }),
      Qo: ({ nextZoom }: { nextZoom: number }, s: Record<string, unknown>) => ({
        ...s,
        zoom: { value: nextZoom },
      }),
      makeNextSelectedElementIds: makeNextSel,
      Ee: makeNextSel,
      isShallowEqual: shallowEq,
      rt: shallowEq,
      touchTimeout: 0,
      Ur: 0,
      isPanning: false,
      ll: false,
      isDraggingScrollBar: false,
      Dg: false,
      isHoldingSpace: false,
      Mn: false,
      isHandToolActive: (s: { activeTool?: { type?: string } }) => s.activeTool?.type === 'hand',
      Xo: (s: { activeTool?: { type?: string } }) => s.activeTool?.type === 'hand',
      isIOS: true,
      ch: true,
      didTapTwice: false,
      al: false,
      tappedTwiceTimer: 0,
      Mg: 0,
      TAP_TWICE_TIMEOUT: 300,
      Eh: 300,
      _App: { resetTapTwice: () => {} },
      e: { resetTapTwice: () => {} },
      clearTimeout: () => {},
      cancelAnimationFrame: () => {},
      window: { setTimeout: () => 1, clearTimeout: () => {} },
      __onSinglePointerFallthrough: () => {
        fallthroughCount += 1;
      },
      areEqual2: null,
    };

    const ReviewHarness = vm.runInNewContext(
      `${layerEqSlice}
      (class ReviewHarness {
        constructor() {
          this.unmounted = false;
          this._safariWheelTimerId = null;
          this._wheelRafId = null;
          this._wheelPanX = 0;
          this._wheelPanY = 0;
          this._wheelZoomDeltas = [];
          this._pendingZoomToken = 0;
          this._pendingZoomValue = null;
          this.interactiveCanvas = null;
          this.missingPointerEventCleanupEmitter = { subscribers: [] };
          this.state = {
            zoom: { value: 1 },
            scrollX: 0,
            scrollY: 0,
            offsetLeft: 0,
            offsetTop: 0,
            cursorButton: 'up',
            activeTool: { type: 'selection', locked: false },
            penMode: false,
            selectedElementIds: {},
            previousSelectedElementIds: {},
            activeEmbeddable: null,
          };
          ${canvasRefSlice}
          ${gestureSlice}
          ${blurSlice}
          ${touchSlice}
          ${removePointerSlice}
          ${pointerMoveSlice}
        }
        ${updateGestureSlice}
        isTouchScreenMultiTouchGesture() {
          return (typeof gesture !== 'undefined' ? gesture : fe).pointers.size >= 2;
        }
        maybeCleanupAfterMissingPointerUp() {
          onCleanup();
        }
        savePointer() {}
        resetContextMenuTimer() {}
        handleCanvasDoubleClick() {}
        resetShouldCacheIgnoreZoomDebounced() {}
        translateCanvas(u) {
          const p = typeof u === 'function' ? u(this.state) : u;
          if (p) this.state = { ...this.state, ...p };
        }
        setState(u) {
          const p = typeof u === 'function' ? u(this.state) : u;
          if (p) this.state = { ...this.state, ...p };
        }
      })`,
      Object.assign(sandbox, {
        onCleanup: () => {
          cleanupCalls += 1;
        },
      })
    ) as new () => {
      state: {
        zoom: { value: number };
        cursorButton: string;
        activeTool: { type: string; locked?: boolean };
        selectedElementIds: Record<string, boolean>;
        previousSelectedElementIds: Record<string, boolean>;
      };
      _multiTouchGestureActive: boolean;
      _multiTouchSavedSelection: Record<string, boolean> | null;
      _preMultiTouchSelectedIds: Record<string, boolean> | undefined;
      missingPointerEventCleanupEmitter: { subscribers: unknown[] };
      updateGestureOnPointerDown: (ev: { pointerId: number; clientX: number; clientY: number }) => void;
      handleInteractiveCanvasRef: (canvas: unknown) => void;
      onTouchStart: (ev: { touches: Array<{ clientX: number; clientY: number }>; preventDefault: () => void }) => void;
      onTouchEnd: (ev: { touches: unknown[] }) => void;
      onGestureStart: (ev: { preventDefault: () => void }) => void;
      onGestureEnd: (ev: { preventDefault: () => void }) => void;
      removePointer: (ev: { pointerId: number; type?: string }) => void;
      handleCanvasPointerMove: (ev: { pointerId: number; clientX: number; clientY: number; nativeEvent: unknown }) => void;
    };

    const app = new ReviewHarness();
    const noop = () => {};

    // A. handleInteractiveCanvasRef binds and unbinds touchcancel alongside touchstart/touchend
    const canvasListeners = new Map<string, Set<(ev: unknown) => void>>();
    const mockCanvas = {
      addEventListener: (type: string, cb: (ev: unknown) => void) => {
        if (!canvasListeners.has(type)) canvasListeners.set(type, new Set());
        canvasListeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: (ev: unknown) => void) => {
        canvasListeners.get(type)?.delete(cb);
      },
    };
    app.handleInteractiveCanvasRef(mockCanvas);
    assert.equal(canvasListeners.get('touchcancel')?.size, 1, `${rel}: must bind touchcancel on interactiveCanvas`);

    // B. Resize-handle 2-finger pinch (selectedElementIds = { cardA: true }, previousSelectedElementIds = {}):
    //    updateGestureOnPointerDown captures pre-gesture { cardA: true } and restores it cleanly on lift!
    app.state.selectedElementIds = { cardA: true };
    app.state.previousSelectedElementIds = {};
    app.updateGestureOnPointerDown({ pointerId: 1, clientX: 100, clientY: 100 }); // Finger 1 hits NW resize handle (selectedElementIds stays { cardA: true }, previousSelectedElementIds stays {})
    app.updateGestureOnPointerDown({ pointerId: 2, clientX: 300, clientY: 300 }); // Finger 2 joins
    app.onTouchStart({ touches: [{ clientX: 100, clientY: 100 }, { clientX: 300, clientY: 300 }], preventDefault: noop });

    // C. Safari delayed onGestureStart hysteresis: suppose pointermove zoomed to 1.12 BEFORE onGestureStart fired ->
    //    onGestureStart MUST NOT overwrite gesture.initialScale = 1.0 with 1.12!
    assert.equal(gestureObj.initialScale, 1);
    app.state.zoom = { value: 1.12 };
    app.onGestureStart({ preventDefault: noop });
    assert.equal(
      gestureObj.initialScale,
      1,
      `${rel}: delayed Safari onGestureStart must preserve paired gesture.initialScale (1.0), not pop to 1.12`
    );
    assert.deepEqual({ ...app.state.selectedElementIds }, {}, `${rel}: selection hidden during resize-handle pinch`);

    // Lift fingers -> { cardA: true } MUST be restored!
    app.removePointer({ pointerId: 2, type: 'pointerup' });
    app.onTouchEnd({ touches: [{}] });
    app.onGestureEnd({ preventDefault: noop });
    app.removePointer({ pointerId: 1, type: 'pointerup' });
    app.onTouchEnd({ touches: [] });
    assert.deepEqual(
      { ...app.state.selectedElementIds },
      { cardA: true },
      `${rel}: resize-handle 2-finger pinch MUST restore { cardA: true }`
    );

    // D. touchcancel / pointercancel mid-pinch restores { cardA: true }, clears _multiTouchGestureActive, and never corrupts next pinch on { cardZ: true }!
    app.state.selectedElementIds = { cardA: true };
    app.state.previousSelectedElementIds = {};
    app.updateGestureOnPointerDown({ pointerId: 10, clientX: 120, clientY: 120 });
    app.updateGestureOnPointerDown({ pointerId: 11, clientX: 280, clientY: 280 });
    app.onTouchStart({ touches: [{ clientX: 120, clientY: 120 }, { clientX: 280, clientY: 280 }], preventDefault: noop });
    assert.equal(app._multiTouchGestureActive, true);
    assert.deepEqual({ ...app.state.selectedElementIds }, {});

    // Fire touchcancel via bound canvas listener + pointercancel via removePointer
    const touchCancelCb = Array.from(canvasListeners.get('touchcancel')!)[0];
    app.removePointer({ pointerId: 10, type: 'pointercancel' });
    app.removePointer({ pointerId: 11, type: 'pointercancel' });
    touchCancelCb({ touches: [] });
    assert.equal(cleanupCalls, 1, `${rel}: final pointercancel must invoke maybeCleanupAfterMissingPointerUp`);
    assert.equal(app._multiTouchGestureActive, false, `${rel}: touchcancel/pointercancel must clear _multiTouchGestureActive`);
    assert.equal(app._multiTouchSavedSelection, null);
    assert.deepEqual({ ...app.state.selectedElementIds }, { cardA: true }, `${rel}: touchcancel must restore { cardA: true }`);

    // Subsequent pinch with { cardZ: true } selected must restore { cardZ: true }, NEVER stale { cardA: true }!
    app.state.selectedElementIds = { cardZ: true };
    app.updateGestureOnPointerDown({ pointerId: 20, clientX: 100, clientY: 100 });
    app.updateGestureOnPointerDown({ pointerId: 21, clientX: 260, clientY: 260 });
    app.onTouchStart({ touches: [{ clientX: 100, clientY: 100 }, { clientX: 260, clientY: 260 }], preventDefault: noop });
    app.removePointer({ pointerId: 21, type: 'pointerup' });
    app.removePointer({ pointerId: 20, type: 'pointerup' });
    app.onTouchEnd({ touches: [] });
    assert.deepEqual({ ...app.state.selectedElementIds }, { cardZ: true }, `${rel}: subsequent pinch must restore { cardZ: true }`);

    // E. 3-finger touch early-returns (0 hover/snap fallthrough) & lifting 3rd finger (3 -> 2) re-baselines 2-finger pinch;
    //    penMode rejected touch resets cursorButton:"down" -> "up" on last pointer removal (while active drag subscriber stays untouched)
    app.updateGestureOnPointerDown({ pointerId: 31, clientX: 100, clientY: 100 });
    app.updateGestureOnPointerDown({ pointerId: 32, clientX: 200, clientY: 200 });
    app.updateGestureOnPointerDown({ pointerId: 33, clientX: 300, clientY: 300 });
    app.handleCanvasPointerMove({ pointerId: 33, clientX: 310, clientY: 310, nativeEvent: {} });
    assert.equal(fallthroughCount, 0, `${rel}: 3-finger pointermove must not fall through to single-pointer hover/snap`);
    app.removePointer({ pointerId: 33, type: 'pointerup' });
    assert.ok(gestureObj.lastCenter && gestureObj.initialDistance && gestureObj.initialScale, `${rel}: 3 -> 2 fingers must re-baseline pinch`);
    app.state.cursorButton = 'down';
    app.missingPointerEventCleanupEmitter.subscribers = [() => {}];
    app.removePointer({ pointerId: 32, type: 'pointerup' });
    app.removePointer({ pointerId: 31, type: 'pointerup' });
    assert.equal(app.state.cursorButton, 'down', `${rel}: must not clear cursorButton while active drag onPointerUp subscriber is pending`);

    // Now with 0 active drag subscribers (e.g. penMode rejected touch), last removePointer resets cursorButton -> "up"!
    app.missingPointerEventCleanupEmitter.subscribers = [];
    app.updateGestureOnPointerDown({ pointerId: 41, clientX: 150, clientY: 150 });
    app.state.cursorButton = 'down';
    app.state.activeTool = { type: 'hand' };
    app.removePointer({ pointerId: 41, type: 'pointerup' });
    assert.equal(app.state.cursorButton, 'up', `${rel}: unsubscribed touch release must reset cursorButton to "up"`);
    assert.equal(isExcalidrawInteracting(app.state as unknown as Record<string, unknown>), false);

    app.handleInteractiveCanvasRef(null);
    assert.equal(canvasListeners.get('touchcancel')?.size ?? 0, 0, `${rel}: must unbind touchcancel on unmount`);

    // E2. Window blur mid-2-finger-pinch (e.g. iPadOS Slide Over / Notification Center) restores stashed selection
    //     and resets cursorButton to "up" instead of discarding _multiTouchSavedSelection
    app.state.selectedElementIds = { card1: true };
    app.state.previousSelectedElementIds = {};
    app.state.cursorButton = 'down';
    app.updateGestureOnPointerDown({ pointerId: 51, clientX: 100, clientY: 100 });
    app.updateGestureOnPointerDown({ pointerId: 52, clientX: 220, clientY: 200 });
    app.onTouchStart({
      touches: [
        { clientX: 100, clientY: 100 },
        { clientX: 220, clientY: 200 },
      ],
      preventDefault() {},
    });
    assert.deepEqual({ ...app.state.selectedElementIds }, {}, `${rel}: stashed during pinch`);
    app.onBlur();
    assert.deepEqual({ ...app.state.selectedElementIds }, { card1: true }, `${rel}: onBlur mid-pinch must restore stashed selection`);
    assert.equal(app._multiTouchGestureActive, false);
    assert.equal(app._multiTouchSavedSelection, null);
    assert.equal(app.state.cursorButton, 'up', `${rel}: onBlur must reset cursorButton to "up"`);

    // F. Elbow-arrow fixed-segment drag freezes LayerUI mid-drag and reconciles once on release
    const areEqual2 = sandbox.areEqual2 as (p: Record<string, unknown>, n: Record<string, unknown>) => boolean;
    const baseState = {
      viewModeEnabled: false,
      zenModeEnabled: false,
      openMenu: null,
      openDialog: null,
      contextMenu: null,
      theme: 'light',
      editingTextElement: null,
      activeTool: { type: 'selection', locked: false },
      stats: { open: false },
      cursorButton: 'up',
      selectedElementIds: { elbow1: true },
      selectedGroupIds: {},
      selectedLinearElement: {
        elementId: 'elbow1',
        elbowed: true,
        isDragging: false,
        pointerDownState: { segmentMidpoint: { index: null } },
      },
    };
    const uiApp: Record<string, unknown> = {};
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: uiApp, appState: baseState },
        {
          children: null,
          canvas: null,
          app: uiApp,
          appState: {
            ...baseState,
            cursorButton: 'down',
            selectedLinearElement: {
              elementId: 'elbow1',
              elbowed: true,
              isDragging: false,
              pointerDownState: { segmentMidpoint: { index: 1 } },
            },
          },
        }
      ),
      true,
      `${rel}: LayerUI must stay frozen during elbow-arrow segment drag`
    );
    assert.equal(
      areEqual2(
        { children: null, canvas: null, app: uiApp, appState: baseState },
        {
          children: null,
          canvas: null,
          app: uiApp,
          appState: {
            ...baseState,
            cursorButton: 'up',
            selectedLinearElement: {
              elementId: 'elbow1',
              elbowed: true,
              isDragging: false,
              pointerDownState: { segmentMidpoint: { index: null } },
            },
          },
        }
      ),
      false,
      `${rel}: LayerUI must reconcile once on pointerup after elbow-arrow segment drag`
    );
  }
});



