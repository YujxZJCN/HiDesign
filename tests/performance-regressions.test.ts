import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  SLIM_SKETCH_ELEMENT_PATCH_FLAG,
  applyProjectPatch,
  applySketchElementPatchesCrdt,
  areRawSketchScenesEquivalent,
  buildCompactSketchKeepaliveDelta,
  countSketchScreenFrames,
  extractLiveSketchElements,
  hasOmittedVersionContent,
  isRawSketchSkeleton,
  isSlimSketchElementPatch,
  mergeAgentResultIntoLatestProject,
  mergeCrdtSketchElementOrSlimPatch,
  mergeSketchElementsCrdt,
  mergeSketchSceneJsonCrdtWithMeta,
  primeLiveSketchElementsCache,
  primeSanitizedSketchSceneFromMemory,
  sanitizeExcalidrawSceneJson,
  stripHistoricalVersionContent,
  countSemanticSketchElements,
  computeSketchContentRev,
  computeLegacySketchContentRev,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  STRIPPED_EXCALIDRAW_APP_STATE_KEYS,
  buildExcalidrawSketchDocument,
  isExcalidrawInteracting,
  parseSketchWorkspaceDocument,
  sanitizeExcalidrawAppState,
  serializeExcalidrawSketchScene,
} from '../packages/open-design-kit/src/sketch/sketch-model.ts';
import {
  guardExcalidrawStaticCanvasBackingStore,
  snapViewportDimensionsForDpr,
} from '../packages/open-design-kit/src/sketch/sketch-viewport.ts';
import {
  SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS,
  SKETCH_POST_GESTURE_FLUSH_RETRY_MS,
  SKETCH_REMOTE_SELECTION_STALE_MS,
  SKETCH_WHEEL_SETTLE_MS,
  areSelectedElementIdsEqual,
  buildSlimSketchElementPatch,
  computeExcalidrawCollaboratorSyncKey,
  computeNonSlimSketchElementSignature,
  computePeerCursorExcalidrawSignature,
  computePostGestureFlushDelayMs,
  createPostGestureCollabFlushScheduler,
  expandIncomingSketchElementsAgainstLocal,
  getWheelGestureRemainingMs,
  haveReconciledElementsChanged,
  mergePendingRemoteSketchElements,
  peerNeedsExcalidrawSync,
  projectSketchCursorToViewport,
} from '../packages/open-design-kit/src/sketch/sketch-collab-cursors.ts';
import { encodeSketchCanvasForPreviewAsync } from '../apps/web/src/lib/sketchPreviewCache.ts';
import {
  arePresencePeerListsStructurallyEqual,
  createCollabCursorStore,
} from '../apps/web/src/lib/collabCursorStore.ts';
import {
  buildManualEditBridge,
  buildManualEditKeyboardGuard,
} from '../packages/open-design-kit/src/edit-mode/bridge.ts';
import {
  injectHiDesignPreviewBridges,
  stampSourceIds,
} from '../packages/open-design-kit/src/edit-mode/inject.ts';

function extractScriptBodies(html: string): string[] {
  const bodies: string[] = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[1]?.trim()) bodies.push(m[1]);
  }
  return bodies;
}

test('createStreamingTextStore coalesces bursts per rAF frame, handles flush/reset/dispose, and degrades cleanly without rAF', async () => {
  const { createStreamingTextStore } = await import('../apps/web/src/components/od/ProjectChatPane.tsx');

  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  try {
    // 1. rAF-batched browser behavior
    let nextId = 1;
    const queue = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      queue.delete(id);
    }) as typeof cancelAnimationFrame;

    const store = createStreamingTextStore();
    let notifications = 0;
    const unsub = store.subscribe(() => {
      notifications += 1;
    });

    // Empty deltas are strict no-ops
    store.appendThinking('');
    store.appendText('');
    assert.equal(queue.size, 0);
    assert.equal(notifications, 0);

    // 50 rapid SSE deltas coalesce into ONE rAF flush
    for (let i = 0; i < 25; i += 1) {
      store.appendThinking(`t${i}`);
      store.appendText(`c${i}`);
    }
    assert.equal(queue.size, 1, 'burst must schedule at most one rAF');
    assert.equal(notifications, 0, 'subscribers must not fire synchronously during burst');
    assert.deepEqual(store.getSnapshot(), { thinking: '', text: '' });

    // Execute scheduled frame
    for (const [id, cb] of [...queue.entries()]) {
      queue.delete(id);
      cb(16);
    }
    assert.equal(notifications, 1, '50 deltas must trigger exactly 1 subscriber notification');
    assert.equal(store.getSnapshot().thinking, Array.from({ length: 25 }, (_, i) => `t${i}`).join(''));
    assert.equal(store.getSnapshot().text, Array.from({ length: 25 }, (_, i) => `c${i}`).join(''));

    // Explicit flush cancels scheduled rAF and delivers synchronously
    store.appendText('!');
    assert.equal(queue.size, 1);
    store.flush();
    assert.equal(queue.size, 0);
    assert.equal(notifications, 2);
    assert.ok(store.getSnapshot().text.endsWith('!'));

    // Reset with initial snapshot (reload recovery)
    store.appendThinking('dropped');
    store.reset({ thinking: 'restored-think', text: 'restored-text' });
    assert.equal(queue.size, 0, 'reset must cancel pending rAF');
    assert.deepEqual(store.getSnapshot(), { thinking: 'restored-think', text: 'restored-text' });
    assert.equal(notifications, 3);

    // Reset to empty, then idempotent second reset does not notify
    store.reset();
    assert.deepEqual(store.getSnapshot(), { thinking: '', text: '' });
    assert.equal(notifications, 4);
    store.reset();
    assert.equal(notifications, 4, 'resetting an already-empty store must be a no-op');

    // Dispose cancels pending rAF and clears listeners
    store.appendText('after');
    assert.equal(queue.size, 1);
    store.dispose();
    assert.equal(queue.size, 0);
    store.flush();
    assert.equal(notifications, 4);
    unsub();

    // 2. SSR / non-rAF fallback flushes immediately
    // @ts-expect-error testing missing browser rAF
    delete globalThis.requestAnimationFrame;
    // @ts-expect-error testing missing browser cancelAnimationFrame
    delete globalThis.cancelAnimationFrame;
    const ssrStore = createStreamingTextStore();
    let ssrHits = 0;
    ssrStore.subscribe(() => {
      ssrHits += 1;
    });
    ssrStore.appendText('hello');
    assert.equal(ssrHits, 1);
    assert.equal(ssrStore.getSnapshot().text, 'hello');
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
});

test('sanitizeExcalidrawAppState strips ephemeral keys before JSON cloning and serializeExcalidrawSketchScene matches document output', () => {
  // Circular object in draggingElement & Map in collaborators would break naive cloneJsonRecord
  const circular: Record<string, unknown> = { id: 'el-1', type: 'rectangle' };
  circular.self = circular;

  const rawAppState: Record<string, unknown> = {
    viewBackgroundColor: '#fafaf9',
    gridModeEnabled: true,
    gridSize: 20,
    scrollX: -120,
    scrollY: 45,
    zoom: { value: 1.25 },
    currentItemFontFamily: 5,
    // All 17 ephemeral interaction keys that MUST be stripped BEFORE serialization
    collaborators: new Map([['u1', { username: 'Alice' }]]),
    draggingElement: circular,
    resizingElement: circular,
    editingElement: circular,
    editingTextElement: circular,
    newElement: circular,
    selectionElement: circular,
    frameToHighlight: circular,
    suggestedBindings: [circular],
    activeTool: { type: 'selection' },
    contextMenu: { top: 10, left: 20 },
    openDialog: { name: 'help' },
    openMenu: 'canvas',
    openPopup: 'compactTextProperties',
    openSidebar: { name: 'library' },
    defaultSidebarDockedPreference: true,
    pendingImageElementId: 'img-1',
    selectedElementIds: { r1: true },
    selectedGroupIds: { g1: true },
    previousSelectedElementIds: { r0: true },
    hoveredElementIds: { r1: true },
    snapLines: [{ type: 'points', points: [[0, 0], [10, 10]] }],
    cursorButton: 'down',
    scrolledOutside: false,
    shouldCacheIgnoreZoom: true,
    width: 1440,
    height: 900,
    offsetLeft: 280,
    offsetTop: 48,
  };

  const sanitized = sanitizeExcalidrawAppState(rawAppState);
  assert.equal(sanitized.viewBackgroundColor, '#fafaf9');
  assert.equal(sanitized.gridModeEnabled, true);
  assert.equal(sanitized.gridSize, 20);
  assert.equal(sanitized.scrollX, -120);
  assert.deepEqual(sanitized.zoom, { value: 1.25 });
  assert.equal(sanitized.currentItemFontFamily, 5);
  assert.equal('draggingElement' in sanitized, false);
  assert.equal('collaborators' in sanitized, false);
  assert.equal('resizingElement' in sanitized, false);
  assert.equal('contextMenu' in sanitized, false);
  assert.equal('activeTool' in sanitized, false);
  assert.equal('openSidebar' in sanitized, false);
  assert.equal('selectedElementIds' in sanitized, false);
  assert.equal('selectedGroupIds' in sanitized, false);
  assert.equal('previousSelectedElementIds' in sanitized, false);
  assert.equal('hoveredElementIds' in sanitized, false);
  assert.equal('snapLines' in sanitized, false);
  assert.equal('cursorButton' in sanitized, false);
  assert.equal('shouldCacheIgnoreZoom' in sanitized, false);
  assert.equal('width' in sanitized, false);
  assert.equal('height' in sanitized, false);

  const scene = {
    elements: [
      { id: 'r1', type: 'rectangle', x: 10, y: 20, width: 120, height: 60, isDeleted: false },
    ],
    appState: rawAppState,
    files: {},
  };
  const serialized = serializeExcalidrawSketchScene(scene);
  const expected = JSON.stringify(buildExcalidrawSketchDocument(scene));
  assert.equal(serialized, expected, 'fast compact serialization must be byte-for-byte identical');
  assert.equal(serialized.includes('\n  '), false, 'serialized sketch JSON must be compact');

  // Empty/null appState edge case
  assert.deepEqual(sanitizeExcalidrawAppState(null), {});
});

test('sketchSanitizer and sketchSemantic bounded LRU caches preserve exact results across hits, mutations, timestamps, and >48 evictions', () => {
  // Empty & invalid edge cases
  assert.equal(countSemanticSketchElements(''), 0);
  assert.equal(countSemanticSketchElements('not-json'), 0);
  assert.equal(computeSketchContentRev(''), '');
  assert.equal(computeLegacySketchContentRev(''), '');
  assert.deepEqual(sanitizeExcalidrawSceneJson(''), { json: '', changed: false });

  // Cache hit returns fresh object wrapper so caller mutation cannot poison cache
  const sample = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'box-1', type: 'rectangle', x: 0, y: 0, width: 100, height: 50, strokeColor: '#1e1e1e' },
      { id: 'txt-1', type: 'text', x: 10, y: 12, width: 80, height: 24, text: 'Header', strokeColor: '#1e1e1e' },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  const first = sanitizeExcalidrawSceneJson(sample);
  first.changed = !first.changed;
  const second = sanitizeExcalidrawSceneJson(sample);
  assert.notEqual(second.changed, first.changed, 'cache must return shallow copy immune to caller mutation');
  assert.equal(second.json, first.json);

  // Explicit `now` bypasses cache cleanly
  const withNowA = sanitizeExcalidrawSceneJson(sample, new Date(1_700_000_000_000));
  const withNowB = sanitizeExcalidrawSceneJson(sample, new Date(1_800_000_000_000));
  assert.equal(typeof withNowA.json, 'string');
  assert.equal(typeof withNowB.json, 'string');

  // Push >60 distinct scenes to exercise LRU eviction without corruption
  const revs: string[] = [];
  for (let i = 0; i < 64; i += 1) {
    const doc = JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [
        {
          id: `rect-${i}`,
          type: 'rectangle',
          x: i * 10,
          y: 0,
          width: 120,
          height: 80,
          strokeColor: '#1e1e1e',
          backgroundColor: 'transparent',
        },
      ],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    });
    const r1 = computeSketchContentRev(doc);
    const r2 = computeSketchContentRev(doc);
    assert.equal(r1, r2);
    assert.equal(countSemanticSketchElements(doc), 1);
    assert.equal(computeLegacySketchContentRev(doc), computeLegacySketchContentRev(doc));
    revs.push(r1);
  }
  assert.equal(new Set(revs).size, 64, 'every distinct scene must produce a distinct content rev');
});

test('bridge.ts and inject.ts generate syntactically valid JS and support alreadyStamped parity', () => {
  const sampleHtml = `<!doctype html>
<html>
<head><title>Perf Check</title></head>
<body>
  <main>
    <h1>Dashboard</h1>
    <button class="cta">Save</button>
    <p>Details</p>
  </main>
</body>
</html>`;

  const stamped = stampSourceIds(sampleHtml);
  const fullInjected = injectHiDesignPreviewBridges(stamped, {
    editModeEnabled: true,
    stateMode: 'populated',
    designTokensCss: ':root { --accent: #141413; }',
    filePath: 'index.html',
    alreadyStamped: false,
  });
  const fastInjected = injectHiDesignPreviewBridges(stamped, {
    editModeEnabled: true,
    stateMode: 'populated',
    designTokensCss: ':root { --accent: #141413; }',
    filePath: 'index.html',
    alreadyStamped: true,
  });

  assert.equal(fastInjected, fullInjected, 'alreadyStamped: true must match alreadyStamped: false byte-for-byte');

  const scripts = [
    ...extractScriptBodies(buildManualEditKeyboardGuard()),
    ...extractScriptBodies(buildManualEditBridge(true)),
    ...extractScriptBodies(buildManualEditBridge(false)),
    ...extractScriptBodies(fastInjected),
  ];
  assert.ok(scripts.length >= 6, 'expected all bridge scripts to be extracted');
  for (const [idx, code] of scripts.entries()) {
    assert.doesNotThrow(() => new Function(code), `generated script #${idx} must parse with zero syntax errors`);
  }
});

test('bridge.ts coalesces drag pointermove to rAF, reuses guide DOM nodes, and restores styles on pointercancel & edit-mode exit', () => {
  const scriptBody = extractScriptBodies(buildManualEditBridge(true))[0];
  assert.ok(scriptBody);

  type Listener = (ev: any) => void;
  const winListeners = new Map<string, Listener[]>();
  const docListeners = new Map<string, Listener[]>();
  const posted: any[] = [];
  let rafIdCounter = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();

  class MockElement {
    tagName: string;
    attrs = new Map<string, string>();
    style: Record<string, string> & {
      setProperty: (k: string, v: string) => void;
      removeProperty: (k: string) => void;
    };
    children: MockElement[] = [];
    parentElement: MockElement | null = null;
    isConnected = true;
    className = '';
    textContent = '';
    id = '';
    nodeType = 1;
    capturedPointers: number[] = [];
    releasedPointers: number[] = [];
    rect = { x: 20, y: 30, left: 20, top: 30, width: 100, height: 40 };

    constructor(tag = 'DIV') {
      this.tagName = tag.toUpperCase();
      const s: any = {};
      s.setProperty = (k: string, v: string) => {
        s[k] = v;
      };
      s.removeProperty = (k: string) => {
        delete s[k];
      };
      this.style = s;
    }
    get attributes() {
      return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    matches(sel: string) {
      const lowerTag = this.tagName.toLowerCase();
      if (sel.includes('[data-od-id]') && this.hasAttribute('data-od-id')) return true;
      return sel
        .split(',')
        .map((part) => part.trim().toLowerCase())
        .includes(lowerTag);
    }
    querySelectorAll(sel: string) {
      if (sel.includes('data-od-id') || sel.includes('button')) {
        return this.children.filter((c) => c.hasAttribute('data-od-id'));
      }
      return [];
    }
    getAttribute(name: string) {
      return this.attrs.has(name) ? this.attrs.get(name)! : null;
    }
    setAttribute(name: string, val: string) {
      this.attrs.set(name, String(val));
      if (name === 'id') this.id = String(val);
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
    }
    hasAttribute(name: string) {
      return this.attrs.has(name);
    }
    toggleAttribute(name: string, force?: boolean) {
      const next = force === undefined ? !this.attrs.has(name) : !!force;
      if (next) this.attrs.set(name, '');
      else this.attrs.delete(name);
      return next;
    }
    closest(sel: string): MockElement | null {
      let cur: MockElement | null = this;
      while (cur) {
        if (sel.includes('data-od-edit-guides-layer') && cur.hasAttribute('data-od-edit-guides-layer')) return cur;
        if (sel.includes('data-od-editing') && cur.getAttribute('data-od-editing') === 'true') return cur;
        if (sel.includes('data-od-edit-bridge') && cur.hasAttribute('data-od-edit-bridge')) return cur;
        if (sel.includes('data-od-sandbox-shim') && cur.hasAttribute('data-od-sandbox-shim')) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    appendChild(child: MockElement | MockFragment) {
      if (child instanceof MockFragment) {
        for (const c of child.children) {
          c.parentElement = this;
          c.isConnected = true;
          this.children.push(c);
        }
        child.children = [];
        return child;
      }
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes: Array<MockElement | MockFragment>) {
      for (const old of this.children) {
        old.parentElement = null;
        old.isConnected = false;
      }
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    getBoundingClientRect() {
      rectReadCount += 1;
      return { ...this.rect };
    }
    setPointerCapture(pid: number) {
      this.capturedPointers.push(pid);
    }
    releasePointerCapture(pid: number) {
      this.releasedPointers.push(pid);
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class MockFragment {
    children: MockElement[] = [];
    appendChild(child: MockElement) {
      this.children.push(child);
      return child;
    }
  }

  const documentElement = new MockElement('HTML');
  const body = new MockElement('BODY');
  body.parentElement = documentElement;
  documentElement.children.push(body);

  const btn = new MockElement('BUTTON');
  btn.setAttribute('data-od-id', 'od-el-1');
  btn.textContent = 'Drag Me';
  body.appendChild(btn);

  let guidesLayer: MockElement | null = null;
  let createElementCount = 0;
  let rectReadCount = 0;

  const btn2 = new MockElement('DIV');
  btn2.setAttribute('data-od-id', 'od-el-2');
  btn2.setAttribute('data-od-edit', 'container');
  btn2.textContent = 'Hover Target';
  btn2.rect = { x: 260, y: 120, left: 260, top: 120, width: 100, height: 36 };
  body.appendChild(btn2);

  const mockDocument: any = {
    readyState: 'complete',
    documentElement,
    body,
    baseURI: 'http://localhost:3000/',
    createElement(tag: string) {
      createElementCount += 1;
      const el = new MockElement(tag);
      return el;
    },
    createDocumentFragment() {
      return new MockFragment();
    },
    getElementById(id: string) {
      return id === 'root' ? body : null;
    },
    querySelector(sel: string) {
      if (sel.includes('data-od-edit-guides-layer')) return guidesLayer;
      if (sel.includes('od-el-1')) return btn;
      if (sel.includes('od-el-2')) return btn2;
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel.includes('data-od-edit-selected')) {
        return btn.hasAttribute('data-od-edit-selected') ? [btn] : [];
      }
      if (sel.includes('data-od-id')) return [btn];
      return [];
    },
    addEventListener(type: string, fn: Listener) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  // Track guides layer append on document.body
  const origAppend = body.appendChild.bind(body);
  body.appendChild = (child: any) => {
    const res = origAppend(child);
    if (child instanceof MockElement && child.hasAttribute('data-od-edit-guides-layer')) {
      guidesLayer = child;
    }
    return res;
  };

  let timerIdCounter = 1;
  const timers = new Map<number, () => void>();
  const mockSetTimeout = (fn: () => void) => {
    const id = timerIdCounter++;
    timers.set(id, fn);
    return id;
  };
  const mockClearTimeout = (id: number) => {
    timers.delete(id);
  };

  const mockWindow: any = {
    innerWidth: 1200,
    innerHeight: 800,
    location: { href: 'http://localhost:3000/' },
    parent: {
      postMessage(msg: any) {
        posted.push(msg);
      },
    },
    requestAnimationFrame(cb: FrameRequestCallback) {
      const id = rafIdCounter++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      rafQueue.delete(id);
    },
    getComputedStyle(el: MockElement) {
      return {
        display: el.style.display || 'inline',
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        color: 'rgb(0,0,0)',
        backgroundColor: 'rgba(0,0,0,0)',
        fontFamily: 'sans-serif',
        fontSize: '14px',
        fontWeight: '400',
        lineHeight: '20px',
        letterSpacing: '0px',
        textAlign: 'left',
        borderRadius: '0px',
        padding: '0px',
        paddingTop: '0px',
        paddingRight: '0px',
        paddingBottom: '0px',
        paddingLeft: '0px',
        margin: '0px',
        marginTop: '0px',
        marginRight: '0px',
        marginBottom: '0px',
        marginLeft: '0px',
        gap: '0px',
        flexDirection: 'row',
        justifyContent: 'normal',
        alignItems: 'normal',
        borderWidth: '0px',
        borderStyle: 'none',
        borderColor: 'rgb(0,0,0)',
        boxShadow: 'none',
        transform: el.style.transform || 'none',
      };
    },
    addEventListener(type: string, fn: Listener) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    setTimeout: mockSetTimeout,
    clearTimeout: mockClearTimeout,
  };

  const dispatchDoc = (type: string, ev: any) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const dispatchWin = (type: string, ev: any) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };
  const flushRaf = () => {
    for (const [id, cb] of [...rafQueue.entries()]) {
      rafQueue.delete(id);
      cb(16);
    }
  };

  const sandbox = {
    window: mockWindow,
    document: mockDocument,
    location: mockWindow.location,
    setTimeout: mockSetTimeout,
    clearTimeout: mockClearTimeout,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    URL,
  };
  vm.runInNewContext(scriptBody, sandbox);

  // 1. Start drag -> burst 5 pointermoves in same frame -> flush rAF -> check node reuse across 2nd frame -> pointerup
  dispatchDoc('pointerdown', { button: 0, pointerId: 1, clientX: 50, clientY: 60, target: btn });
  let prevented = 0;
  for (let step = 1; step <= 5; step += 1) {
    dispatchDoc('pointermove', {
      pointerId: 1,
      clientX: 50 + step * 10,
      clientY: 60 + step * 4,
      target: btn,
      preventDefault() {
        prevented += 1;
      },
    });
  }
  assert.equal(prevented, 5, 'drag pointermove must preventDefault once threshold passed');
  assert.equal(btn.style.willChange, 'transform');
  assert.equal(btn.style.display, 'inline-block', 'inline element must bump to inline-block for visible drag');
  assert.equal(rafQueue.size, 1, '5 rapid pointermoves must schedule exactly 1 drag rAF');

  // Frame 1 creates the 13 reusable guide nodes once (with GPU translate3d and ZERO forced reflows)
  const rectReadsBeforeFrame1 = rectReadCount;
  flushRaf();
  assert.equal(btn.style.transform, 'translate(50px, 20px)');
  assert.equal(rectReadCount, rectReadsBeforeFrame1, 'active drag frame must project cached startRect without forcing layout reflow');
  assert.ok(guidesLayer, 'guides layer must be created');
  const firstFrameGuideNodes = [...guidesLayer!.children];
  assert.equal(firstFrameGuideNodes.length, 13, 'drag guides pool has 4 lines + 1 box + 8 handles');
  assert.equal(firstFrameGuideNodes[4].style.transform, 'translate3d(70px, 50px, 0px)', 'selection box guide must use GPU translate3d');
  const countAfterFrame1 = createElementCount;

  // Frame 2 moves again -> MUST reuse exact same 13 DOM nodes with ZERO createElement calls & ZERO forced reflows!
  dispatchDoc('pointermove', {
    pointerId: 1,
    clientX: 120,
    clientY: 95,
    target: btn,
    preventDefault() {},
  });
  flushRaf();
  assert.equal(btn.style.transform, 'translate(70px, 35px)');
  assert.equal(createElementCount, countAfterFrame1, 'subsequent drag frames must reuse guide nodes (0 DOM allocations)');
  assert.equal(rectReadCount, rectReadsBeforeFrame1, 'subsequent drag frames must not trigger getBoundingClientRect forced reflows');
  assert.equal(firstFrameGuideNodes[4].style.transform, 'translate3d(90px, 65px, 0px)');
  assert.deepEqual(guidesLayer!.children, firstFrameGuideNodes);

  // Unrelated secondary pointerup must be ignored
  dispatchDoc('pointerup', { pointerId: 99, clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} });
  assert.equal(btn.style.willChange, 'transform', 'secondary pointerId must not end active drag');

  // Primary pointerup commits final drop coords synchronously
  dispatchDoc('pointerup', {
    pointerId: 1,
    clientX: 130,
    clientY: 100,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(btn.style.transform, 'translate(80px, 40px)');
  assert.equal(btn.style.willChange, '', 'willChange must be restored on pointerup');
  const commitMsg = posted.find((m) => m.type === 'od-edit-drag-commit');
  assert.ok(commitMsg, 'must post od-edit-drag-commit on pointerup');
  assert.equal(commitMsg.transform, 'translate(80px, 40px)');
  assert.equal(commitMsg.display, 'inline-block');

  // Flushing scheduled macrotask timers must clear justDragged so a later real click is never swallowed
  for (const [id, fn] of [...timers.entries()]) {
    timers.delete(id);
    fn();
  }
  posted.length = 0;
  dispatchDoc('click', { target: btn2, preventDefault() {}, stopPropagation() {} });
  assert.equal(
    posted.some((m) => m.type === 'od-edit-select' && m.target?.id === 'od-el-2'),
    true,
    'real click after drag without intermediate synthetic click must NOT be swallowed by stale justDragged'
  );

  // 2. pointercancel mid-drag must revert transform + bumpedDisplay + willChange without posting commit
  posted.length = 0;
  btn.style.transform = '';
  btn.style.display = '';
  dispatchDoc('pointerdown', { button: 0, pointerId: 2, clientX: 10, clientY: 10, target: btn });
  dispatchDoc('pointermove', { pointerId: 2, clientX: 40, clientY: 40, target: btn, preventDefault() {} });
  flushRaf();
  assert.equal(btn.style.transform, 'translate(30px, 30px)');
  dispatchDoc('pointercancel', { pointerId: 2 });
  assert.equal(btn.style.transform, '', 'pointercancel must revert transform');
  assert.equal(btn.style.display, '', 'pointercancel must revert bumped display');
  assert.equal(btn.style.willChange, '', 'pointercancel must restore willChange');
  assert.equal(posted.some((m) => m.type === 'od-edit-drag-commit'), false);

  // 3. window blur mid-drag must cancel & revert styles so drag never sticks when Alt-Tabbing or leaving iframe
  dispatchDoc('pointerdown', { button: 0, pointerId: 4, clientX: 10, clientY: 10, target: btn });
  dispatchDoc('pointermove', { pointerId: 4, clientX: 50, clientY: 50, target: btn, preventDefault() {} });
  flushRaf();
  assert.equal(btn.style.transform, 'translate(40px, 40px)');
  dispatchWin('blur', {});
  assert.equal(btn.style.transform, '', 'window blur must revert active drag transform');
  assert.equal(btn.style.display, '', 'window blur must revert bumped display');
  assert.equal(btn.style.willChange, '', 'window blur must restore willChange');

  // 4. mouse pointermove with buttons === 0 recovers lost pointerup instead of sticking mid-drag
  posted.length = 0;
  dispatchDoc('pointerdown', { button: 0, pointerId: 5, clientX: 10, clientY: 10, target: btn });
  dispatchDoc('pointermove', { pointerId: 5, pointerType: 'mouse', buttons: 1, clientX: 40, clientY: 35, target: btn, preventDefault() {} });
  flushRaf();
  dispatchDoc('pointermove', { pointerId: 5, pointerType: 'mouse', buttons: 0, clientX: 45, clientY: 40, target: btn, preventDefault() {}, stopPropagation() {} });
  assert.equal(btn.style.willChange, '', 'buttons===0 safety guard must end drag and restore willChange');
  assert.equal(posted.some((m) => m.type === 'od-edit-drag-commit'), true, 'buttons===0 must commit final drag position');

  // 5. Rapid hover sweep across multiple elements coalesces into 1 rAF od-edit-hover message
  posted.length = 0;
  dispatchDoc('pointerover', { target: btn });
  dispatchDoc('pointerover', { target: btn2 });
  dispatchDoc('pointermove', { target: btn });
  dispatchDoc('pointermove', { target: btn2 });
  assert.equal(posted.filter((m) => m.type === 'od-edit-hover').length, 0, 'hover updates must coalesce into rAF');
  flushRaf();
  const hoverMsgs = posted.filter((m) => m.type === 'od-edit-hover');
  assert.equal(hoverMsgs.length, 1, 'rapid hover sweep must emit exactly 1 od-edit-hover per frame');
  assert.equal(hoverMsgs[0].target.id, 'od-el-2');

  // 6. Disabling edit mode mid-drag cancels rAF and restores original styles
  btn.style.transform = '';
  btn.style.display = '';
  dispatchDoc('pointerdown', { button: 0, pointerId: 3, clientX: 10, clientY: 10, target: btn });
  dispatchDoc('pointermove', { pointerId: 3, clientX: 60, clientY: 60, target: btn, preventDefault() {} });
  assert.equal(rafQueue.size, 1);
  dispatchWin('message', { data: { type: 'od-edit-mode', enabled: false } });
  assert.equal(rafQueue.size, 0, 'leaving edit mode must cancel pending drag rAF');
  assert.equal(btn.style.transform, '');
  assert.equal(btn.style.display, '');
  assert.equal(btn.style.willChange, '');
});

test('inject.ts runtime bridge honors HIDESIGN_ANCHOR_TRACKING toggle and caches anchor metadata on scroll/resize', () => {
  const html = injectHiDesignPreviewBridges(
    '<!doctype html><html><head></head><body><main><button data-od-id="od-el-1">Click</button></main></body></html>',
    { alreadyStamped: true, filePath: 'index.html' }
  );
  const bodies = extractScriptBodies(html);
  // Last script is HiDesign runtime bridge
  const runtimeScript = bodies[bodies.length - 1];
  assert.ok(runtimeScript && runtimeScript.includes('HIDESIGN_ANCHOR_TRACKING'));

  type Listener = (ev: any) => void;
  const winListeners = new Map<string, Listener[]>();
  const docListeners = new Map<string, Listener[]>();
  const posted: any[] = [];
  let rafIdCounter = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let outerHtmlReads = 0;

  const btn: any = {
    tagName: 'BUTTON',
    className: 'cta',
    textContent: 'Click',
    nodeType: 1,
    attrs: new Map([['data-od-id', 'od-el-1']]),
    get outerHTML() {
      outerHtmlReads += 1;
      return '<button data-od-id="od-el-1" class="cta">Click</button>';
    },
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    },
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    },
    closest() {
      return null;
    },
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 80, height: 32 };
    },
  };

  const docEl: any = {
    clientWidth: 1000,
    clientHeight: 700,
    attrs: new Map<string, string>(),
    style: { setProperty() {}, removeProperty() {} },
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    },
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    },
  };

  const mockDoc: any = {
    readyState: 'complete',
    documentElement: docEl,
    body: {
      firstElementChild: btn,
      appendChild() {},
    },
    getElementById() {
      return null;
    },
    createElement() {
      return { id: '', setAttribute() {}, style: {} };
    },
    querySelector(sel: string) {
      return sel === '[data-hidesign-main]' ? btn : null;
    },
    querySelectorAll(sel: string) {
      return sel.includes('data-od-id') || sel.includes('button') ? [btn] : [];
    },
    addEventListener(type: string, fn: Listener) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  const mockWin: any = {
    innerWidth: 1000,
    innerHeight: 700,
    parent: {
      postMessage(msg: any) {
        posted.push(msg);
      },
    },
    requestAnimationFrame(cb: FrameRequestCallback) {
      const id = rafIdCounter++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      rafQueue.delete(id);
    },
    addEventListener(type: string, fn: Listener) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };

  const dispatchWin = (type: string, ev: any) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };
  const flushRaf = () => {
    for (const [id, cb] of [...rafQueue.entries()]) {
      rafQueue.delete(id);
      cb(16);
    }
  };

  vm.runInNewContext(runtimeScript, {
    window: mockWin,
    document: mockDoc,
    WeakMap,
    Math,
    String,
    Array,
    Object,
    RegExp,
    setTimeout,
    clearTimeout,
  });

  // Boot schedules initial sync (populates WeakMap cache once)
  flushRaf();
  assert.equal(posted.filter((m) => m.type === 'HIDESIGN_ANCHOR_SNAPSHOTS').length, 1);
  assert.equal(outerHtmlReads, 1);

  // Scroll while tracking is enabled -> posts updated rects WITHOUT re-reading expensive outerHTML
  dispatchWin('scroll', {});
  flushRaf();
  assert.equal(posted.filter((m) => m.type === 'HIDESIGN_ANCHOR_SNAPSHOTS').length, 2);
  assert.equal(outerHtmlReads, 1, 'scroll must reuse cached WeakMap anchor metadata');

  // Disable anchor tracking -> scroll & resize must schedule 0 rAFs and post 0 messages
  dispatchWin('message', { data: { type: 'HIDESIGN_ANCHOR_TRACKING', enabled: false } });
  dispatchWin('scroll', {});
  dispatchWin('resize', {});
  assert.equal(rafQueue.size, 0, 'disabled anchor tracking must not schedule rAF on scroll/resize');
  flushRaf();
  assert.equal(posted.filter((m) => m.type === 'HIDESIGN_ANCHOR_SNAPSHOTS').length, 2);

  // Re-enable anchor tracking -> immediately schedules fresh metadata refresh
  dispatchWin('message', { data: { type: 'HIDESIGN_ANCHOR_TRACKING', enabled: true } });
  assert.equal(rafQueue.size, 1);
  flushRaf();
  assert.equal(posted.filter((m) => m.type === 'HIDESIGN_ANCHOR_SNAPSHOTS').length, 3);
  assert.equal(outerHtmlReads, 2, 're-enabling anchor tracking refreshes static metadata once');
});

test('isExcalidrawInteracting detects real Excalidraw 0.18.x drag/resize/rotate/crop/linear flags and sanitizeExcalidrawAppState strips them', () => {
  assert.equal(isExcalidrawInteracting(null), false);
  assert.equal(isExcalidrawInteracting({}), false);
  assert.equal(isExcalidrawInteracting({ selectedElementsAreBeingDragged: false, isResizing: false, isRotating: false }), false);

  // Real Excalidraw 0.18.1 drag/resize/rotate/crop/draw keys
  assert.equal(isExcalidrawInteracting({ selectedElementsAreBeingDragged: true }), true);
  assert.equal(isExcalidrawInteracting({ isResizing: true }), true);
  assert.equal(isExcalidrawInteracting({ isRotating: true }), true);
  assert.equal(isExcalidrawInteracting({ isCropping: true }), true);
  assert.equal(isExcalidrawInteracting({ newElement: { id: 'n1' } }), true);
  assert.equal(isExcalidrawInteracting({ multiElement: { id: 'm1' } }), true);
  // Legacy fallback
  assert.equal(isExcalidrawInteracting({ draggingElement: { id: 'd1' } }), true);
  assert.equal(isExcalidrawInteracting({ resizingElement: { id: 'r1' } }), true);

  // Linear editor: idle (pointer up) does NOT block sync; active point drag DOES defer sync
  assert.equal(
    isExcalidrawInteracting({ editingLinearElement: { isDragging: false }, cursorButton: 'up' }),
    false
  );
  assert.equal(
    isExcalidrawInteracting({ editingLinearElement: { isDragging: true }, cursorButton: 'up' }),
    true
  );
  assert.equal(
    isExcalidrawInteracting({ editingLinearElement: { isDragging: false }, cursorButton: 'down' }),
    true
  );

  // Ephemeral Excalidraw 0.18.1 interaction keys are stripped before JSON clone
  const sanitized = sanitizeExcalidrawAppState({
    viewBackgroundColor: '#ffffff',
    selectedElementsAreBeingDragged: true,
    isResizing: true,
    isRotating: true,
    isCropping: true,
    cursorButton: 'down',
    editingLinearElement: { elementId: 'arrow-1' },
    multiElement: { id: 'line-1' },
  });
  assert.equal(sanitized.viewBackgroundColor, '#ffffff');
  assert.equal('selectedElementsAreBeingDragged' in sanitized, false);
  assert.equal('isResizing' in sanitized, false);
  assert.equal('isRotating' in sanitized, false);
  assert.equal('isCropping' in sanitized, false);
  assert.equal('cursorButton' in sanitized, false);
  assert.equal('editingLinearElement' in sanitized, false);
  assert.equal('multiElement' in sanitized, false);
});

test('UI drag/resize/tweaks/sketch contracts prevent dropped autosaves, stuck overlays, and ResizeObserver drag storms', async () => {
  const root = process.cwd();
  const [sketchSrc, appSrc, workspaceSrc, popoverSrc, drawSrc, infoTipSrc] = await Promise.all([
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/draw-overlay/FloatingStagePopover.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/InfoTip.tsx'), 'utf8'),
  ]);

  // 1. HiDesignSketchCanvas: getLatestScene reads purely via readLatestScene() without cancelling timers
  assert.match(sketchSrc, /getLatestScene:\s*\(\)\s*=>\s*readLatestScene\(\)/);
  assert.match(sketchSrc, /const readLatestScene = useCallback/);
  assert.match(sketchSrc, /mountedRef\.current = false/);

  // 2. OpenDesignApp: startSplitResize ignores non-primary buttons, WorkspaceChrome gets stable callbacks, tweaks flush wired
  assert.match(appSrc, /const startSplitResize = useCallback\([\s\S]*?if \(e\.button !== 0\) return;/);
  assert.match(appSrc, /onToggleRail=\{handleToggleRail\}/);
  assert.match(appSrc, /onRegisterTweaksFlush=\{handleRegisterTweaksFlush\}/);
  assert.match(appSrc, /tweaksFlushRef\.current\?\.\(\)/);

  // 3. ProjectRightWorkspace: Tweaks drawer isolated in React.memo, preview frame uses transition-[max-width], stage observers gated, stable iframe refs
  assert.match(workspaceSrc, /const TweaksInspectorDrawer: React\.FC<TweaksInspectorDrawerProps> = React\.memo/);
  assert.match(workspaceSrc, /data-prototype-frame=\{isDeviceFramedView \? viewport : 'full'\}[\s\S]*?transition-\[max-width\]/);
  assert.match(workspaceSrc, /stage === 'prototype' && hasAnySideDrawerOpen/);
  assert.match(workspaceSrc, /const needsStageFrameMetrics =/);
  assert.match(workspaceSrc, /ref=\{getIframeRefCallback\(fp\)\}/);

  // 4. FloatingStagePopover & InfoTip: ResizeObserver / resize / scroll coalesced in rAF
  assert.match(popoverSrc, /new ResizeObserver\(scheduleMeasure\)/);
  assert.match(infoTipSrc, /window\.addEventListener\('scroll',\s*scheduleUpdate,\s*true\)/);

  // 5. PreviewDrawOverlay: corner resize handles stop propagation & toolbar drag writes DOM style directly in rAF
  assert.match(drawSrc, /data-draw-handle=\{h\.corner\}[\s\S]*?onPointerMove=\{\(e\)\s*=>\s*\{\s*e\.stopPropagation\(\)/);
  assert.match(drawSrc, /applyToolbarDomPos\(pending\)/);
});

test('snapViewportDimensionsForDpr snaps fractional flex heights to exact DPR-aligned integer CSS pixels across all devicePixelRatios', () => {
  // Reproduces the exact 842.59375px Retina DPR=2 height that triggered per-frame Excalidraw StaticCanvas reallocation
  const retinaSnap = snapViewportDimensionsForDpr(1269.40625, 842.59375, 2);
  assert.deepEqual(retinaSnap, { width: 1269, height: 842 });
  assert.equal(Number.isInteger(retinaSnap!.width * 2), true);
  assert.equal(Number.isInteger(retinaSnap!.height * 2), true);

  // Fractional DPRs (Windows 125%, 150%, 175%, 250%) snap to exact integer multiples of step so CSS*DPR is integer
  for (const dpr of [1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4]) {
    for (const [w, h] of [
      [1269.4, 842.59375],
      [999.9, 601.1],
      [375.5, 667.33],
      [1440, 900],
    ]) {
      const snapped = snapViewportDimensionsForDpr(w, h, dpr);
      assert.ok(snapped, `expected valid snap for ${w}x${h}@${dpr}`);
      assert.ok(snapped!.width <= w && snapped!.height <= h, 'must snap downward without overflowing host');
      assert.equal(Number.isInteger(snapped!.width), true, `width must be integer CSS px at dpr=${dpr}`);
      assert.equal(Number.isInteger(snapped!.height), true, `height must be integer CSS px at dpr=${dpr}`);
      assert.equal(
        Number.isInteger(snapped!.width * dpr),
        true,
        `width*dpr (${snapped!.width}*${dpr}) must be exact integer`
      );
      assert.equal(
        Number.isInteger(snapped!.height * dpr),
        true,
        `height*dpr (${snapped!.height}*${dpr}) must be exact integer`
      );
    }
  }

  // Edge cases: zero, negative, NaN, Infinity, invalid DPR
  assert.equal(snapViewportDimensionsForDpr(0, 500, 2), null);
  assert.equal(snapViewportDimensionsForDpr(500, -1, 2), null);
  assert.equal(snapViewportDimensionsForDpr(Number.NaN, 500, 2), null);
  assert.equal(snapViewportDimensionsForDpr(Infinity, 500, 2), null);
  assert.deepEqual(snapViewportDimensionsForDpr(400.7, 300.9, 0), { width: 400, height: 300 });
  assert.deepEqual(snapViewportDimensionsForDpr(400.7, 300.9, Number.NaN), { width: 400, height: 300 });
});

test('parseSketchWorkspaceDocument preserves fast-path parity with deep sanitization and handles invalid/empty docs', () => {
  const doc = JSON.stringify(
    {
      type: 'excalidraw',
      version: 2,
      source: 'https://hidesign.local',
      elements: [{ id: 'e1', type: 'rectangle', x: 12, y: 24, width: 100, height: 50, isDeleted: false }],
      appState: {
        viewBackgroundColor: '#ffffff',
        gridModeEnabled: true,
        scrollX: 10,
        draggingElement: { id: 'ephemeral' },
      },
      files: { f1: { mimeType: 'image/png', dataURL: 'data:image/png;base64,AA==' } },
    },
    null,
    2
  );
  const parsed = parseSketchWorkspaceDocument(doc);
  assert.equal(parsed.format, 'excalidraw');
  assert.equal(parsed.scene.elements.length, 1);
  assert.equal(parsed.scene.appState?.viewBackgroundColor, '#ffffff');
  assert.equal('draggingElement' in (parsed.scene.appState || {}), false);
  assert.deepEqual(Object.keys(parsed.scene.files), ['f1']);

  assert.equal(parseSketchWorkspaceDocument('').format, 'empty');
  assert.equal(parseSketchWorkspaceDocument('{bad-json').format, 'empty');
});

test('mergeSketchSceneJsonCrdtWithMeta and applyProjectPatch avoid false-positive sketchCrdtMerged on solo saves while preserving concurrent peer merges', () => {
  const existingPretty = JSON.stringify(
    {
      type: 'excalidraw',
      version: 2,
      source: 'https://hidesign.local',
      elements: [
        { id: 'r1', type: 'rectangle', x: 0, y: 0, width: 100, height: 50, version: 1, versionNonce: 10, isDeleted: false },
      ],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    },
    null,
    2
  );
  const soloIncomingPretty = JSON.stringify(
    {
      type: 'excalidraw',
      version: 2,
      source: 'https://hidesign.local',
      elements: [
        { id: 'r1', type: 'rectangle', x: 40, y: 20, width: 100, height: 50, version: 2, versionNonce: 20, isDeleted: false },
      ],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    },
    null,
    2
  );

  // 1. Solo forward edit: incoming strictly supersedes existing -> mergedFromExisting MUST be false & JSON preserved verbatim
  const soloResult = mergeSketchSceneJsonCrdtWithMeta(existingPretty, soloIncomingPretty);
  assert.equal(soloResult.mergedFromExisting, false);
  assert.equal(soloResult.json, soloIncomingPretty);

  // 1b. Excalidraw 0.18 normalization (`boundElements: null` -> `[]` at identical CRDT clock)
  // MUST NOT trigger false-positive sketchCrdtMerged or bloat keepalive deltas!
  const withNullBound = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'r1', type: 'rectangle', x: 0, y: 0, width: 100, height: 50, version: 2, versionNonce: 10, updated: 1000, boundElements: null, isDeleted: false },
      { id: 'r2', type: 'text', x: 10, y: 10, width: 80, height: 24, version: 2, versionNonce: 20, updated: 1000, boundElements: null, isDeleted: false },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  const afterExcalidrawNormalizeAndMoveOne = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'r1', type: 'rectangle', x: 50, y: 20, width: 100, height: 50, version: 3, versionNonce: 99, updated: 2000, boundElements: [], isDeleted: false },
      { id: 'r2', type: 'text', x: 10, y: 10, width: 80, height: 24, version: 2, versionNonce: 20, updated: 1000, boundElements: [], isDeleted: false },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  const normMerge = mergeSketchSceneJsonCrdtWithMeta(withNullBound, afterExcalidrawNormalizeAndMoveOne);
  assert.equal(normMerge.mergedFromExisting, false, 'boundElements null->[] normalization must not trigger false sketchCrdtMerged');
  const normDelta = buildCompactSketchKeepaliveDelta(withNullBound, afterExcalidrawNormalizeAndMoveOne);
  assert.ok(normDelta);
  assert.equal(normDelta!.elements.length, 1, 'keepalive delta must only emit the actually moved element, not untouched boundElements normalizations');
  assert.equal(normDelta!.elements[0].id, 'r1');

  // 2. Concurrent peer added element r2 on server while local user edited r1 -> mergedFromExisting MUST be true
  const serverWithPeerElement = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'https://hidesign.local',
    elements: [
      { id: 'r1', type: 'rectangle', x: 0, y: 0, width: 100, height: 50, version: 1, versionNonce: 10, isDeleted: false },
      { id: 'r2', type: 'ellipse', x: 200, y: 100, width: 80, height: 80, version: 1, versionNonce: 30, isDeleted: false },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: { peerFile: { mimeType: 'image/png', dataURL: 'data:image/png;base64,AA==' } },
  });
  const concurrentResult = mergeSketchSceneJsonCrdtWithMeta(serverWithPeerElement, soloIncomingPretty);
  assert.equal(concurrentResult.mergedFromExisting, true);
  const parsedMerged = JSON.parse(concurrentResult.json);
  assert.equal(parsedMerged.type, 'excalidraw');
  assert.equal(parsedMerged.version, 2);
  assert.deepEqual(
    parsedMerged.elements.map((e: { id: string }) => e.id).sort(),
    ['r1', 'r2']
  );
  assert.ok(parsedMerged.files.peerFile, 'concurrent server file must be preserved');

  // 3. applyProjectPatch integration: solo save must report sketchCrdtMerged=false; concurrent save reports true
  const baseProj: ProjectRecord = {
    id: 'proj-perf-test',
    workspaceId: 'ws-test',
    name: 'Perf Test',
    activeStage: 'sketch',
    activeScreenFilePath: 'index.html',
    productGraph: {
      brief: 'Test',
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-greybox',
      tensionCards: [],
      genuiSurfaces: [],
      screens: [],
      tweaks: { radiusPx: 6, densityScale: 1, fontMood: 'design-system', themePolarity: 'auto' },
    },
    sketchSceneJson: existingPretty,
    files: {},
    messages: [],
    versions: [],
    comments: [],
    critiques: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  let soloSummary: { sketchCrdtMerged?: boolean } | null = null;
  applyProjectPatch(
    baseProj,
    { sketchSceneJson: soloIncomingPretty },
    { onMergeSummary: (s) => { soloSummary = s; } }
  );
  assert.equal(soloSummary!.sketchCrdtMerged, false);

  const concurrentBase: ProjectRecord = { ...baseProj, sketchSceneJson: serverWithPeerElement };
  let concurrentSummary: { sketchCrdtMerged?: boolean } | null = null;
  applyProjectPatch(
    concurrentBase,
    { sketchSceneJson: soloIncomingPretty },
    { onMergeSummary: (s) => { concurrentSummary = s; } }
  );
  assert.equal(concurrentSummary!.sketchCrdtMerged, true);
});

test('sketchSemantic and stageWorkflow caches handle hits, invalid inputs, and >50 evictions cleanly', () => {
  assert.equal(isRawSketchSkeleton(''), false);
  assert.equal(isRawSketchSkeleton('{bad'), false);
  assert.equal(areRawSketchScenesEquivalent('', ''), true);
  assert.equal(countSketchScreenFrames(''), 0);
  assert.equal(countSketchScreenFrames('{bad'), 0);

  for (let i = 0; i < 56; i += 1) {
    const rawDoc = JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [
        {
          id: `frame-${i}`,
          type: 'rectangle',
          x: i * 10,
          y: 0,
          width: 390,
          height: 844,
          label: { text: `Screen ${i}` },
        },
      ],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    });
    assert.equal(isRawSketchSkeleton(rawDoc), true);
    assert.equal(isRawSketchSkeleton(rawDoc), true);
    assert.equal(areRawSketchScenesEquivalent(rawDoc, rawDoc), true);
    assert.equal(countSketchScreenFrames(rawDoc), 1);
    assert.equal(countSketchScreenFrames(rawDoc), 1);
  }
});

test('repository stat-validated cache accelerates reads, writes compact JSON, and invalidates on external disk updates', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-repo-cache-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  try {
    process.env.HIDESIGN_DATA_DIR = tmpDir;
    const repo = await import('../packages/db/src/repository.ts');

    const created = await repo.createNewProject(
      'Cache Test Project',
      'Verify stat-validated repository cache',
      { workspaceId: 'ws-cache-test' }
    );
    assert.ok(created.id);

    // Immediate in-memory visibility BEFORE background disk flush fires
    const immediateRead = await repo.getProjectById(created.id, 'ws-cache-test');
    assert.equal(immediateRead?.name, 'Cache Test Project');

    await repo.flushPendingProjectStoreWrites(tmpDir);

    // Compact JSON persisted on disk (no pretty-print indentation bloat)
    const rawDisk = await fs.readFile(path.join(tmpDir, 'projects.json'), 'utf8');
    assert.equal(rawDisk.includes('\n  '), false, 'projects.json should be stored in compact JSON format');
    assert.doesNotThrow(() => JSON.parse(rawDisk));

    // Repeated reads return exact matching data
    const read1 = await repo.getProjectById(created.id, 'ws-cache-test');
    const read2 = await repo.getProjectById(created.id, 'ws-cache-test');
    assert.equal(read1?.name, 'Cache Test Project');
    assert.equal(read2?.name, 'Cache Test Project');

    // Simulate external process modifying projects.json on disk (different size/mtime/inode)
    const parsedStore = JSON.parse(rawDisk);
    parsedStore.projects[0].name = 'Externally Updated Project';
    const extTmp = path.join(tmpDir, 'projects.json.ext');
    await fs.writeFile(extTmp, JSON.stringify(parsedStore), 'utf8');
    await fs.rename(extTmp, path.join(tmpDir, 'projects.json'));

    const readAfterExternal = await repo.getProjectById(created.id, 'ws-cache-test');
    assert.equal(
      readAfterExternal?.name,
      'Externally Updated Project',
      'stat-validated cache must invalidate immediately when another process replaces projects.json'
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('inject.ts honors HIDESIGN_COLLAB_POINTER_TRACKING toggle to eliminate solo iframe postMessage overhead', () => {
  const html = injectHiDesignPreviewBridges(
    '<!doctype html><html><head></head><body><main><button data-od-id="od-el-1">Click</button></main></body></html>',
    { alreadyStamped: true, filePath: 'index.html' }
  );
  const bodies = extractScriptBodies(html);
  const runtimeScript = bodies[bodies.length - 1];
  assert.ok(runtimeScript && runtimeScript.includes('HIDESIGN_COLLAB_POINTER_TRACKING'));

  type Listener = (ev: any) => void;
  const winListeners = new Map<string, Listener[]>();
  const docListeners = new Map<string, Listener[]>();
  const posted: any[] = [];
  const docEl: any = {
    clientWidth: 1000,
    clientHeight: 700,
    attrs: new Map<string, string>(),
    style: { setProperty() {}, removeProperty() {} },
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    },
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    },
  };
  const mockDoc: any = {
    readyState: 'complete',
    documentElement: docEl,
    body: { firstElementChild: null, appendChild() {} },
    getElementById() {
      return null;
    },
    createElement() {
      return { id: '', setAttribute() {}, style: {} };
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type: string, fn: Listener) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };
  const mockWin: any = {
    innerWidth: 1000,
    innerHeight: 700,
    parent: {
      postMessage(msg: any) {
        posted.push(msg);
      },
    },
    requestAnimationFrame() {
      return 1;
    },
    cancelAnimationFrame() {},
    addEventListener(type: string, fn: Listener) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };

  vm.runInNewContext(runtimeScript, {
    window: mockWin,
    document: mockDoc,
    WeakMap,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Date,
    setTimeout,
    clearTimeout,
  });

  const dispatchDoc = (type: string, ev: any) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const dispatchWin = (type: string, ev: any) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };

  // Enabled by default: pointermove posts HIDESIGN_COLLAB_POINTER
  dispatchDoc('pointermove', { type: 'pointermove', clientX: 200, clientY: 140 });
  assert.equal(
    posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER' && m.active === true).length,
    1
  );

  // Disabling clears active cursor once and suppresses all further pointermove posts
  dispatchWin('message', { data: { type: 'HIDESIGN_COLLAB_POINTER_TRACKING', enabled: false } });
  assert.equal(
    posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER' && m.active === false).length,
    1
  );
  posted.length = 0;
  dispatchDoc('pointermove', { type: 'pointermove', clientX: 400, clientY: 300 });
  dispatchDoc('mousemove', { type: 'mousemove', clientX: 500, clientY: 350 });
  assert.equal(posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER').length, 0);

  // Re-enabling resumes pointer forwarding
  dispatchWin('message', { data: { type: 'HIDESIGN_COLLAB_POINTER_TRACKING', enabled: true } });
  dispatchDoc('pointermove', { type: 'pointermove', clientX: 600, clientY: 280 });
  assert.equal(
    posted.filter((m) => m.type === 'HIDESIGN_COLLAB_POINTER' && m.active === true).length,
    1
  );
});

test('Platform-wide performance contracts keep Excalidraw rAF throttling, DPR snapping, solo collab gating, compact/lite APIs, and memo boundaries intact', async () => {
  const root = process.cwd();
  const [
    sketchSrc,
    collabHookSrc,
    appSrc,
    workspaceSrc,
    chatSrc,
    homeSrc,
    thumbSrc,
    globalsCss,
    projectsRouteSrc,
    projectIdRouteSrc,
    commentsRouteSrc,
  ] = await Promise.all([
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/lib/useProjectCollaboration.ts'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectChatPane.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/EntryHomeView.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectThumbnailCover.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/app/globals.css'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/app/api/projects/route.ts'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/app/api/projects/[id]/route.ts'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/app/api/projects/[id]/comments/route.ts'), 'utf8'),
  ]);

  assert.match(sketchSrc, /EXCALIDRAW_THROTTLE_RENDER = false/);
  assert.match(sketchSrc, /const MemoizedExcalidrawSurface:\s*React\.FC<MemoizedExcalidrawSurfaceProps>\s*=\s*React\.memo/);
  assert.match(sketchSrc, /snapViewportDimensionsForDpr\(/);
  assert.match(collabHookSrc, /if \(peersCountRef\.current === 0\)/);
  assert.match(appSrc, /\/api\/projects\?lite=1/);
  assert.match(appSrc, /\?compact=1/);
  assert.match(appSrc, /\/comments/);
  assert.match(appSrc, /const ProjectPrepaintScripts = React\.memo/);
  assert.match(workspaceSrc, /export const ProjectRightWorkspace: React\.FC<ProjectRightWorkspaceProps> = React\.memo/);
  assert.match(workspaceSrc, /HIDESIGN_COLLAB_POINTER_TRACKING/);
  assert.match(chatSrc, /export const ProjectChatPane: React\.FC<ProjectChatPaneProps> = React\.memo/);
  assert.match(chatSrc, /chat-turn-cv/);
  assert.match(homeSrc, /export const EntryHomeView: React\.FC<EntryHomeViewProps> = React\.memo/);
  assert.match(thumbSrc, /new IntersectionObserver/);
  assert.match(globalsCss, /\.chat-turn-cv\s*\{\s*content-visibility:\s*auto;/);
  assert.match(projectsRouteSrc, /stripHistoricalVersionContent/);
  assert.match(projectIdRouteSrc, /searchParams\.get\('compact'\)/);
  assert.match(projectIdRouteSrc, /searchParams\.get\('lite'\)/);
  assert.match(commentsRouteSrc, /export async function GET\(/);
});

test('guardExcalidrawStaticCanvasBackingStore suppresses redundant fractional-zoom reallocations while allowing genuine resizes', () => {
  let nativeWidthSets = 0;
  let nativeHeightSets = 0;
  let backingW = 0;
  let backingH = 0;

  const proto: Record<string, unknown> = {};
  Object.defineProperty(proto, 'width', {
    configurable: true,
    get() {
      return backingW;
    },
    set(v: number) {
      nativeWidthSets += 1;
      backingW = Math.trunc(Number(v)) || 0;
    },
  });
  Object.defineProperty(proto, 'height', {
    configurable: true,
    get() {
      return backingH;
    },
    set(v: number) {
      nativeHeightSets += 1;
      backingH = Math.trunc(Number(v)) || 0;
    },
  });

  const prevHtmlCanvas = (globalThis as Record<string, unknown>).HTMLCanvasElement;
  (globalThis as Record<string, unknown>).HTMLCanvasElement = { prototype: proto };
  try {
    const canvas = Object.create(proto) as HTMLCanvasElement;
    canvas.width = 1690;
    canvas.height = 1120;
    assert.equal(nativeWidthSets, 1);
    assert.equal(nativeHeightSets, 1);

    const cleanup = guardExcalidrawStaticCanvasBackingStore(canvas);
    // Repeated Excalidraw StaticCanvas writes with fractional browser-zoom float (1690.4 -> 1690)
    for (let i = 0; i < 60; i += 1) {
      canvas.width = 1690.4;
      canvas.height = 1120.25;
    }
    assert.equal(nativeWidthSets, 1, 'redundant fractional width writes must not reallocate backing store');
    assert.equal(nativeHeightSets, 1, 'redundant fractional height writes must not reallocate backing store');

    // Genuine viewport resize must still propagate
    canvas.width = 1920;
    canvas.height = 1080;
    assert.equal(nativeWidthSets, 2);
    assert.equal(nativeHeightSets, 2);
    assert.equal(canvas.width, 1920);
    assert.equal(canvas.height, 1080);

    // Cleanup restores native setter behavior
    cleanup();
    canvas.width = 1920.4;
    assert.equal(nativeWidthSets, 3);
  } finally {
    if (prevHtmlCanvas === undefined) {
      delete (globalThis as Record<string, unknown>).HTMLCanvasElement;
    } else {
      (globalThis as Record<string, unknown>).HTMLCanvasElement = prevHtmlCanvas;
    }
  }
});

test('buildCompactSketchKeepaliveDelta + applySketchElementPatchesCrdt keeps 150-element drags under 60 KiB and handles edge-case fallbacks safely', () => {
  const baseElements = Array.from({ length: 150 }, (_, idx) => ({
    id: `el-${idx}`,
    type: 'rectangle',
    x: (idx % 10) * 140,
    y: Math.floor(idx / 10) * 90,
    width: 120,
    height: 68,
    angle: 0,
    strokeColor: '#1e1e1e',
    backgroundColor: '#f5f5f4',
    fillStyle: 'solid',
    strokeWidth: 1,
    roughness: 1,
    opacity: 100,
    groupIds: [`grp-${idx % 5}`],
    roundness: { type: 3 },
    seed: 1000 + idx,
    version: 3,
    versionNonce: 2000 + idx,
    isDeleted: false,
    boundElements: null,
    updated: 1700000000000 + idx,
    link: null,
    locked: false,
    customData: { label: `模块卡片 ${idx} — 中文描述文本用于验证 UTF-8 体积压缩` },
  }));
  const baseJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'hidesign/sketch',
    elements: baseElements,
    appState: { viewBackgroundColor: '#ffffff', gridModeEnabled: false },
    files: {},
  });

  // Select-All drag shifting all 150 elements by (+42, +18)
  const draggedElements = baseElements.map((el) => ({
    ...el,
    x: el.x + 42,
    y: el.y + 18,
    version: el.version + 1,
    versionNonce: el.versionNonce + 99,
    updated: el.updated + 500,
  }));
  const draggedJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'hidesign/sketch',
    elements: draggedElements,
    appState: { viewBackgroundColor: '#faf9f6', gridModeEnabled: true },
    files: {},
  });

  const fullUtf8Bytes = Buffer.byteLength(draggedJson, 'utf8');
  assert.ok(fullUtf8Bytes > 64_000, `expected 150-element full scene > 64 KiB, got ${fullUtf8Bytes}`);

  const delta = buildCompactSketchKeepaliveDelta(baseJson, draggedJson);
  assert.ok(delta, 'expected compact delta');
  assert.equal(delta!.elements.length, 150);
  assert.deepEqual(delta!.appStateVisual, { viewBackgroundColor: '#faf9f6', gridModeEnabled: true });

  const deltaPayloadBytes = Buffer.byteLength(
    JSON.stringify({ sketchElementPatches: delta!.elements, sketchAppStateVisual: delta!.appStateVisual }),
    'utf8'
  );
  assert.ok(
    deltaPayloadBytes < 30_000,
    `expected compact keepalive delta < 30 KiB UTF-8, got ${deltaPayloadBytes}`
  );

  // Apply via applySketchElementPatchesCrdt and verify exact roundtrip
  const applied = applySketchElementPatchesCrdt(baseJson, delta!.elements, delta!.appStateVisual);
  assert.equal(applied.mergedFromExisting, false);
  const parsedApplied = JSON.parse(applied.json);
  assert.equal(parsedApplied.elements.length, 150);
  assert.equal(parsedApplied.elements[0].x, 42);
  assert.equal(parsedApplied.elements[0].y, 18);
  assert.equal(parsedApplied.elements[0].customData.label, baseElements[0].customData.label);
  assert.equal(parsedApplied.appState.viewBackgroundColor, '#faf9f6');

  // Stale patch (lower CRDT version) must NEVER revert newer server state
  const staleApplied = applySketchElementPatchesCrdt(applied.json, [
    { id: 'el-0', x: 999, y: 999, version: 2, versionNonce: 1, updated: 1000 },
  ]);
  assert.equal(staleApplied.mergedFromExisting, true);
  assert.equal(JSON.parse(staleApplied.json).elements[0].x, 42);

  // Edge case 1: vanished live element without tombstone -> null fallback
  const vanishedJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: draggedElements.slice(1),
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  assert.equal(buildCompactSketchKeepaliveDelta(baseJson, vanishedJson), null);

  // Edge case 2: deleted optional property on existing element -> null fallback
  const { customData: _removed, ...strippedFirst } = draggedElements[0];
  const propRemovedJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [strippedFirst, ...draggedElements.slice(1)],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  assert.equal(buildCompactSketchKeepaliveDelta(baseJson, propRemovedJson), null);

  // Edge case 3: newly added binary image file -> null fallback
  const withNewFileJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: draggedElements,
    appState: { viewBackgroundColor: '#ffffff' },
    files: { img1: { mimeType: 'image/png', dataURL: 'data:image/png;base64,AA==' } },
  });
  assert.equal(buildCompactSketchKeepaliveDelta(baseJson, withNewFileJson), null);
});

test('stripHistoricalVersionContent, hasOmittedVersionContent, and version merge guards protect lite payloads from empty-content corruption', () => {
  const mkVer = (id: string, filePath: string, content: string, idx: number) => ({
    id,
    projectId: 'proj-lite-1',
    parentVersionId: idx > 0 ? `v-${idx - 1}` : null,
    branchName: 'main',
    stage: 'prototype' as const,
    kind: 'prototype_html' as const,
    filePath,
    label: `版本 ${idx}`,
    content,
    createdAt: new Date(1700000000000 + idx * 1000).toISOString(),
  });
  const proj: ProjectRecord = {
    id: 'proj-lite-1',
    workspaceId: 'ws-test',
    name: 'Lite Payload Test',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    productGraph: {
      brief: 'Test',
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-greybox',
      tensionCards: [],
      genuiSurfaces: [],
      screens: [],
      tweaks: { radiusPx: 6, densityScale: 1, fontMood: 'design-system', themePolarity: 'auto' },
    },
    sketchSceneJson: '',
    files: { 'index.html': '<h1>v2</h1>' },
    messages: [],
    versions: [
      mkVer('v-0', 'index.html', '<h1>historical-0</h1>'.repeat(50), 0),
      mkVer('v-1', 'index.html', '<h1>historical-1</h1>'.repeat(50), 1),
      mkVer('v-2', 'index.html', '<h1>v2</h1>', 2),
    ],
    activeVersionByKey: { 'prototype:index.html': 'v-2' },
    comments: [],
    critiques: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  assert.equal(hasOmittedVersionContent(proj), false);
  const lite = stripHistoricalVersionContent(proj);
  assert.equal(hasOmittedVersionContent(lite), true);
  assert.equal(lite.versions[0].content, '');
  assert.equal(lite.versions[0].contentOmitted, true);
  assert.ok((lite.versions[0].contentBytes || 0) > 500);
  assert.equal(lite.versions[1].contentOmitted, true);
  assert.equal(lite.versions[2].content, '<h1>v2</h1>');
  assert.equal(lite.versions[2].contentOmitted, undefined);

  // Server applyProjectPatch must ignore any omitted version sent as a new version and preserve full server content
  const patched = applyProjectPatch(proj, {
    versions: [
      ...lite.versions,
      { ...lite.versions[0], id: 'v-bogus-omitted' },
    ],
    knownVersionIds: lite.versions.map((v) => v.id),
  });
  assert.equal(patched.versions.some((v) => v.id === 'v-bogus-omitted'), false);
  assert.equal(patched.versions[0].content, proj.versions[0].content);

  // mergeAgentResultIntoLatestProject hydrates omitted client versions when server agentResult has full content
  const mergedClient = mergeAgentResultIntoLatestProject(lite, proj, 'prototype');
  assert.equal(hasOmittedVersionContent(mergedClient), false);
  assert.equal(mergedClient.versions[0].content, proj.versions[0].content);
  assert.equal(mergedClient.versions[0].contentOmitted, undefined);
});

test('extractLiveSketchElements LRU cache returns isolated element clones and isExcalidrawInteracting detects marquee & hand pan', () => {
  const sceneJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'box-1', type: 'rectangle', x: 10, y: 20, width: 100, height: 60, isDeleted: false },
      { id: 'box-del', type: 'rectangle', x: 0, y: 0, width: 50, height: 50, isDeleted: true },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  const first = extractLiveSketchElements(sceneJson);
  assert.equal(first.length, 1);
  // Mutating returned object must not poison internal LRU cache
  (first[0] as Record<string, unknown>).type = 'mutated';
  (first[0] as Record<string, unknown>).x = 9999;

  const second = extractLiveSketchElements(sceneJson);
  assert.equal(second.length, 1);
  assert.equal(second[0].type, 'rectangle');
  assert.equal(second[0].x, 10);
  assert.equal(countSemanticSketchElements(sceneJson), 1);

  // Marquee box selection & hand-tool panning must defer background sync
  assert.equal(isExcalidrawInteracting({ selectionElement: { id: 'sel-1' } }), true);
  assert.equal(
    isExcalidrawInteracting({ activeTool: { type: 'hand' }, cursorButton: 'down' }),
    true
  );
  assert.equal(
    isExcalidrawInteracting({ activeTool: { type: 'hand' }, cursorButton: 'up' }),
    false
  );
});

test('collabRuntime.hasOtherPeers gates solo broadcasts and assetsLoader caches immutable built-in catalog/bundles', async () => {
  const { getCollabRuntime } = await import('../apps/web/src/lib/collabRuntime.mjs');
  const runtime = getCollabRuntime();
  const wsId = `ws-perf-peers-${Date.now()}`;
  const projId = 'proj-peers-1';

  assert.equal(runtime.hasOtherPeers(wsId, projId, 'c1'), false);
  const leave1 = runtime.joinRoom({
    clientId: 'c1',
    workspaceId: wsId,
    projectId: projId,
    userId: 'u1',
    userName: 'Alice',
    role: 'owner',
    canWrite: true,
    color: { background: '#fee', stroke: '#f00' },
    send: () => true,
  });
  try {
    assert.equal(runtime.hasOtherPeers(wsId, projId, 'c1'), false, 'solo user must have no other peers');
    assert.equal(runtime.hasOtherPeers(wsId, projId, 'c2'), true);

    const leave2 = runtime.joinRoom({
      clientId: 'c2',
      workspaceId: wsId,
      projectId: projId,
      userId: 'u2',
      userName: 'Bob',
      role: 'editor',
      canWrite: true,
      color: { background: '#eef', stroke: '#00f' },
      send: () => true,
    });
    try {
      assert.equal(runtime.hasOtherPeers(wsId, projId, 'c1'), true);
    } finally {
      leave2();
    }
  } finally {
    leave1();
  }

  const { loadAssetCatalog, loadDesignSystemBundle } = await import(
    '../packages/agent-core/src/assetsLoader.ts'
  );
  const cat1 = await loadAssetCatalog();
  const cat2 = await loadAssetCatalog();
  assert.ok(cat1.designSystems.length > 0);
  assert.equal(cat1.designSystems.length, cat2.designSystems.length);
  const bundle1 = await loadDesignSystemBundle('claude');
  const bundle2 = await loadDesignSystemBundle('claude');
  assert.equal(bundle1.slug, 'claude');
  assert.equal(bundle1.tokensCss, bundle2.tokensCss);
  assert.notEqual(bundle1, bundle2, 'cached bundle must return a shallow clone');
});

test('OpenDesignApp, VersionTreeModal, StudioModals, and HiDesignSketchCanvas maintain callback stabilization, keepalive delta, contentOmitted guards, and closed-modal memo gating', async () => {
  const root = process.cwd();
  const [appSrc, versionModalSrc, studioModalsSrc, cmdSrc, sketchSrc, collabHubSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/VersionTreeModal.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/StudioModals.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/CommandPaletteModal.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/lib/collabHub.ts'), 'utf8'),
  ]);

  // Keepalive CRDT delta + UTF-8 byte length check + lazy version hydration
  assert.match(appSrc, /buildCompactSketchKeepaliveDelta\(/);
  assert.match(appSrc, /utf8ByteLength\(bodyStr\)\s*<\s*60_000/);
  assert.match(appSrc, /!hasOmittedVersionContent\(bootstrappedProject\)/);
  assert.match(appSrc, /if \(ver\.contentOmitted\)/);
  assert.match(appSrc, /if \(targets\.some\(\(t\) => t\.contentOmitted\)\)/);

  // Stabilized callbacks on ProjectRightWorkspace & EntryHomeView
  assert.match(appSrc, /onSelectTension=\{handleSelectTension\}/);
  assert.match(appSrc, /onShuffleTension=\{handleShuffleTension\}/);
  assert.match(appSrc, /onCommitManualEdit=\{handleCommitManualEdit\}/);
  assert.match(appSrc, /onCloseRail=\{handleCloseRail\}/);
  assert.match(appSrc, /onPreviewDesignSystem=\{handlePreviewDesignSystemItem\}/);

  // VersionTreeModal omits restore/fork when contentOmitted is true
  assert.match(versionModalSrc, /selectedVer\.contentOmitted/);
  assert.match(versionModalSrc, /groupHasOmitted/);

  // Closed modals skip expensive HTML/React/Anti-slop/CommandList memos
  assert.match(studioModalsSrc, /open && activeHtml\.trim\(\)/);
  assert.match(studioModalsSrc, /if \(!open \|\| !hasPrototypeFiles\) return null;/);
  assert.match(cmdSrc, /if \(!open\) return \[\];/);

  // HiDesignSketchCanvas defers sync & auto-save during active pointer/wheel gestures + guards backing store
  assert.match(sketchSrc, /guardExcalidrawStaticCanvasBackingStore\(/);
  assert.match(sketchSrc, /const isUserGesturingNow = useCallback/);
  assert.match(sketchSrc, /pointerDownActiveRef/);
  assert.match(sketchSrc, /lastWheelAtRef/);

  // Collab hub strips historical versions & skips solo rooms
  assert.match(collabHubSrc, /runtime\.hasOtherPeers\(/);
  assert.match(collabHubSrc, /stripHistoricalVersionContent\(opts\.project\)/);
});

test('CollabCursorStore isolates 20Hz cursor updates from React presence state, deduplicates no-ops, and handles stage switches & peer departure', () => {
  const store = createCollabCursorStore();
  let notifications = 0;
  let lastChangedId: string | undefined;
  const unsub = store.subscribe((cid) => {
    notifications += 1;
    lastChangedId = cid;
  });

  const peerAliceBase = {
    clientId: 'cli-alice',
    userId: 'u-alice',
    userName: 'Alice',
    role: 'editor' as const,
    color: { background: '#dbeafe', stroke: '#1d4ed8' },
    stage: 'sketch' as const,
    updatedAt: 1000,
  };

  // Presence structural equality ignores ephemeral cursor/selection/updatedAt churn
  const peerAliceWithCursor = {
    ...peerAliceBase,
    cursor: { kind: 'sketch' as const, x: 120, y: 240, tool: 'pointer' as const, button: 'down' as const },
    selectedElementIds: { 'r-1': true as const },
    updatedAt: 9999,
  };
  assert.equal(
    arePresencePeerListsStructurallyEqual([peerAliceBase], [peerAliceWithCursor]),
    true,
    'cursor/selection/timestamp updates must NEVER invalidate structural presence equality'
  );
  assert.equal(
    arePresencePeerListsStructurallyEqual([peerAliceBase], [{ ...peerAliceBase, stage: 'prototype' }]),
    false,
    'stage switch must update presence list'
  );

  // Initial presence sync
  store.syncPresencePeers([peerAliceBase]);
  assert.equal(notifications, 1);
  assert.equal(store.getSnapshot().size, 1);

  // High-frequency cursor updates notify subscribers directly
  store.applyCursorMessage({
    clientId: 'cli-alice',
    userId: 'u-alice',
    userName: 'Alice',
    color: peerAliceBase.color,
    cursor: { kind: 'sketch', x: 100, y: 200, tool: 'pointer', button: 'up' },
    selectedElementIds: { 'el-1': true },
    ts: 2000,
  });
  assert.equal(notifications, 2);
  assert.equal(lastChangedId, 'cli-alice');
  assert.deepEqual(store.getSnapshot().get('cli-alice')?.selectedElementIds, { 'el-1': true });

  // Identical cursor payload is deduplicated without notifying subscribers
  store.applyCursorMessage({
    clientId: 'cli-alice',
    userId: 'u-alice',
    userName: 'Alice',
    color: peerAliceBase.color,
    cursor: { kind: 'sketch', x: 100, y: 200, tool: 'pointer', button: 'up' },
    ts: 2050,
  });
  assert.equal(notifications, 2, 'identical cursor coordinates must not emit redundant notifications');
  assert.deepEqual(
    store.getSnapshot().get('cli-alice')?.selectedElementIds,
    { 'el-1': true },
    'omitted selectedElementIds must preserve previous selection'
  );

  // Stage switch to prototype clears stale sketch cursor & selection
  store.syncPresencePeers([{ ...peerAliceBase, stage: 'prototype', screenFilePath: 'index.html', cursor: null }]);
  assert.equal(notifications, 3);
  assert.equal(store.getSnapshot().get('cli-alice')?.stage, 'prototype');
  assert.equal(store.getSnapshot().get('cli-alice')?.cursor, null);
  assert.equal(store.getSnapshot().get('cli-alice')?.selectedElementIds, undefined);

  // Peer departure prunes entry cleanly; clear() is idempotent
  store.syncPresencePeers([]);
  assert.equal(notifications, 4);
  assert.equal(store.getSnapshot().size, 0);
  store.clear();
  assert.equal(notifications, 4, 'clearing an already-empty store must be a no-op');
  unsub();
});

test('sketch-collab-cursors helpers project/clamp cursors, keep Excalidraw sync key invariant on normal pointer moves, skip no-op reconciles, and CRDT-merge deferred drag ops', () => {
  // 1. Viewport projection + edge clamping + invalid input guards
  assert.equal(
    projectSketchCursorToViewport(
      { x: Number.NaN, y: 10 },
      { scrollX: 0, scrollY: 0, zoom: 1, width: 800, height: 600 }
    ),
    null
  );
  assert.equal(
    projectSketchCursorToViewport(
      { x: 10, y: 10 },
      { scrollX: 0, scrollY: 0, zoom: 0, width: 800, height: 600 }
    ),
    null
  );
  const inBounds = projectSketchCursorToViewport(
    { x: 150, y: 80 },
    { scrollX: -50, scrollY: 20, zoom: 2, width: 800, height: 600 }
  );
  assert.deepEqual(inBounds, { x: 200, y: 200, outOfBounds: false });

  const clamped = projectSketchCursorToViewport(
    { x: 2000, y: -500 },
    { scrollX: 0, scrollY: 0, zoom: 1, width: 800, height: 600 }
  );
  assert.deepEqual(clamped, { x: 788, y: 0, outOfBounds: true });

  // 2. Selection shallow equality
  assert.equal(areSelectedElementIdsEqual({}, undefined), true);
  assert.equal(areSelectedElementIdsEqual({ a: true, b: true }, { b: true, a: true }), true);
  assert.equal(areSelectedElementIdsEqual({ a: true }, { a: true, b: true }), false);

  // 3. Collaborator sync key ignores normal pointer movement (0 api.updateScene calls) while tracking selections & laser
  const peerBase = {
    clientId: 'c1',
    userId: 'u1',
    userName: '张设计师',
    color: { background: '#dbeafe', stroke: '#1d4ed8' },
  };
  const keyAtPosA = computeExcalidrawCollaboratorSyncKey([
    { ...peerBase, pointer: { x: 10, y: 20, tool: 'pointer' }, button: 'up', selectedElementIds: { b: true, a: true } },
  ]);
  const keyAtPosB = computeExcalidrawCollaboratorSyncKey([
    { ...peerBase, pointer: { x: 940, y: 615, tool: 'pointer' }, button: 'down', selectedElementIds: { a: true, b: true } },
  ]);
  assert.equal(
    keyAtPosA,
    keyAtPosB,
    'normal pointer motion & button transitions must produce an identical Excalidraw collaborator sync key'
  );

  const keySelectionChanged = computeExcalidrawCollaboratorSyncKey([
    { ...peerBase, pointer: { x: 940, y: 615, tool: 'pointer' }, button: 'down', selectedElementIds: { a: true } },
  ]);
  assert.notEqual(keySelectionChanged, keyAtPosB, 'remote selection change must trigger Excalidraw sync');

  const keyLaserA = computeExcalidrawCollaboratorSyncKey([
    { ...peerBase, pointer: { x: 100, y: 120, tool: 'laser' }, button: 'down' },
  ]);
  const keyLaserB = computeExcalidrawCollaboratorSyncKey([
    { ...peerBase, pointer: { x: 140, y: 180, tool: 'laser' }, button: 'down' },
  ]);
  assert.notEqual(keyLaserA, keyLaserB, 'active laser tool coordinates must pass through for LaserTrails');

  // 4. Reconcile no-op detection prevents redundant StaticCanvas/InteractiveCanvas redraws on auto-save echo
  const localEls = [
    { id: 'r1', version: 4, versionNonce: 101, isDeleted: false, index: 'a0', x: 10, y: 20 },
    { id: 'r2', version: 2, versionNonce: 202, isDeleted: false, index: 'a1', x: 50, y: 60 },
  ];
  const clonedIdentical = localEls.map((el) => ({ ...el }));
  assert.equal(haveReconciledElementsChanged(localEls, clonedIdentical), false);
  const mutated = [localEls[0], { ...localEls[1], version: 3, versionNonce: 303, x: 90 }];
  assert.equal(haveReconciledElementsChanged(localEls, mutated), true);

  // 5. Deferred remote drag buffer merges via CvRDT rules (higher version wins; equal version -> lower versionNonce wins)
  const pending = new Map<string, Record<string, unknown>>();
  mergePendingRemoteSketchElements(pending, [
    { id: 'r1', version: 5, versionNonce: 400, x: 100 },
    { id: 'r2', version: 2, versionNonce: 500, x: 50 },
    null,
    { noId: true },
  ]);
  mergePendingRemoteSketchElements(pending, [
    { id: 'r1', version: 4, versionNonce: 10, x: 999 }, // stale version -> ignored
    { id: 'r2', version: 2, versionNonce: 120, x: 75 }, // equal version, LOWER nonce -> wins!
    { id: 'r3', version: 1, versionNonce: 10, isDeleted: true },
  ]);
  assert.equal(pending.size, 3);
  assert.equal(pending.get('r1')?.x, 100, 'stale lower version must not overwrite buffered remote element');
  assert.equal(pending.get('r2')?.x, 75, 'equal version with lower versionNonce must win deterministically');
  assert.equal(pending.get('r3')?.isDeleted, true);
});

test('Multi-user Safari sketch drag contracts isolate cursors from React/Canvas CoreText, debounce remote host sync, and guard both canvases', async () => {
  const root = process.cwd();
  const [sketchSrc, collabHookSrc, workspaceSrc, appSrc] = await Promise.all([
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/lib/useProjectCollaboration.ts'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);

  // 1. useProjectCollaboration routes incoming cursor frames to external cursorStore (NEVER setPeers) + checks WS backpressure
  const cursorCaseStart = collabHookSrc.indexOf("case 'cursor':");
  const cursorCaseBody = collabHookSrc.slice(cursorCaseStart, cursorCaseStart + 300);
  assert.ok(cursorCaseStart !== -1 && cursorCaseBody.includes('cursorStore.applyCursorMessage'));
  assert.equal(
    cursorCaseBody.includes('setPeers('),
    false,
    'incoming cursor messages must NOT trigger top-level setPeers React re-renders'
  );
  assert.match(collabHookSrc, /arePresencePeerListsStructurallyEqual\(/);
  assert.match(collabHookSrc, /ws\.bufferedAmount/);

  // 2. HiDesignSketchCanvas renders remote cursors in GPU overlay, never passes renderCursor: true to Excalidraw,
  //    clears cursor on pointerleave/blur, guards both static & interactive canvases, and defers remote ops mid-drag
  assert.match(sketchSrc, /data-hidesign-sketch-cursors="true"/);
  assert.match(sketchSrc, /contain:\s*'layout style'/);
  assert.match(sketchSrc, /api\.onScrollChange/);
  assert.match(sketchSrc, /computeExcalidrawCollaboratorSyncKey\(/);
  assert.match(sketchSrc, /haveReconciledElementsChanged\(/);
  assert.match(sketchSrc, /mergePendingRemoteSketchElements\(/);
  assert.doesNotMatch(
    sketchSrc,
    /renderCursor:\s*true/,
    'normal remote pointers must render in GPU DOM overlay instead of Excalidraw Canvas CoreText measureText/fillText'
  );
  assert.match(sketchSrc, /querySelectorAll\('canvas\.excalidraw__canvas'\)/);
  assert.match(sketchSrc, /addEventListener\('pointerleave'/);
  assert.match(sketchSrc, /onPointerUpdateRef\.current\?\.\(null\)/);

  // 3. ProjectRightWorkspace isolates prototype cursors in memoized overlay & wires collabCursorStore
  assert.match(workspaceSrc, /const PrototypeRemoteCursorsOverlay:/);
  assert.match(workspaceSrc, /collabCursorStore=\{collabCursorStore\}/);
  assert.match(workspaceSrc, /onRemoteSketchApplied=\{onRemoteSketchApplied\}/);

  // 4. OpenDesignApp debounces streaming remote sketch host serialization & skips mid-drag sketch-only re-renders
  assert.match(appSrc, /const handleRemoteSketchApplied = useCallback/);
  assert.match(appSrc, /collabCursorStore=\{collab\.cursorStore\}/);
  assert.match(appSrc, /isSketchOnlySync/);
});

test('Safari multi-user sketch review regressions: idle solo fast-path, cursor-before-presence stage inference, server selection reset on stage switch, and mid-drag wipeout/pause/trailing-cursor guards', async () => {
  // 1. Idle peers and normal pointers stay OUT of Excalidraw's internal collaborators map (size === 0 solo fast path)
  const idlePeer = {
    clientId: 'cli-idle',
    userId: 'u-idle',
    userName: 'Idle Peer',
    color: { background: '#dbeafe', stroke: '#1d4ed8' },
  };
  assert.equal(peerNeedsExcalidrawSync(idlePeer), false);
  assert.equal(
    peerNeedsExcalidrawSync({
      ...idlePeer,
      pointer: { x: 250, y: 180, tool: 'pointer' },
      button: 'down',
      selectedElementIds: {},
    }),
    false,
    'normal pointer and empty selection must not enter Excalidraw collaborators map'
  );
  assert.equal(
    computeExcalidrawCollaboratorSyncKey([
      { ...idlePeer, pointer: { x: 250, y: 180, tool: 'pointer' }, button: 'down', selectedElementIds: {} },
    ]),
    '',
    'idle / pointer-only peers must yield empty Excalidraw sync key'
  );
  assert.equal(
    peerNeedsExcalidrawSync({ ...idlePeer, selectedElementIds: { 'rect-1': true } }),
    true
  );
  assert.equal(
    peerNeedsExcalidrawSync({ ...idlePeer, pointer: { x: 10, y: 20, tool: 'laser' }, button: 'down' }),
    true
  );

  // 2. CollabCursorStore infers stage from explicit cursor.kind even if cursor arrives ahead of presence_state
  const store = createCollabCursorStore();
  store.syncPresencePeers([
    {
      clientId: 'cli-bob',
      userId: 'u-bob',
      userName: 'Bob',
      role: 'editor',
      color: { background: '#fee2e2', stroke: '#dc2626' },
      stage: 'prototype',
      screenFilePath: 'index.html',
      updatedAt: 1000,
    },
  ]);
  store.applyCursorMessage({
    clientId: 'cli-bob',
    userId: 'u-bob',
    userName: 'Bob',
    color: { background: '#fee2e2', stroke: '#dc2626' },
    cursor: { kind: 'sketch', x: 320, y: 140, tool: 'pointer', button: 'up' },
    ts: 2000,
  });
  const bobAfterSketchCursor = store.getSnapshot().get('cli-bob');
  assert.equal(bobAfterSketchCursor?.stage, 'sketch', 'explicit sketch cursor must supersede stale prototype stage');
  assert.equal(bobAfterSketchCursor?.screenFilePath, undefined, 'stage switch via cursor must clear stale screenFilePath');

  // cursor: null preserves current stage without clobbering
  store.applyCursorMessage({
    clientId: 'cli-bob',
    userId: 'u-bob',
    userName: 'Bob',
    color: { background: '#fee2e2', stroke: '#dc2626' },
    cursor: null,
    ts: 2100,
  });
  assert.equal(store.getSnapshot().get('cli-bob')?.stage, 'sketch');
  assert.equal(store.getSnapshot().get('cli-bob')?.cursor, null);

  // 3. collabRuntime clears peer.selectedElementIds on stage switch so returning to Stage 2 has no ghost selection
  const { getCollabRuntime } = await import('../apps/web/src/lib/collabRuntime.mjs');
  const runtime = getCollabRuntime();
  const wsId = `ws-stage-sel-${Date.now()}`;
  const projId = 'proj-stage-sel';
  const aliceMsgs: Array<Record<string, unknown>> = [];
  const leaveAlice = runtime.joinRoom({
    clientId: 'cli-alice',
    workspaceId: wsId,
    projectId: projId,
    userId: 'u-alice',
    userName: 'Alice',
    role: 'owner',
    canWrite: true,
    stage: 'sketch',
    color: { background: '#dbeafe', stroke: '#1d4ed8' },
    send: (msg: Record<string, unknown>) => {
      aliceMsgs.push(msg);
      return true;
    },
  });
  const leaveBob = runtime.joinRoom({
    clientId: 'cli-bob',
    workspaceId: wsId,
    projectId: projId,
    userId: 'u-bob',
    userName: 'Bob',
    role: 'editor',
    canWrite: true,
    stage: 'sketch',
    color: { background: '#fee2e2', stroke: '#dc2626' },
    send: () => true,
  });
  try {
    runtime.handleClientMessage(wsId, projId, 'cli-bob', {
      type: 'cursor',
      cursor: { kind: 'sketch', x: 100, y: 200, tool: 'pointer', button: 'up' },
      selectedElementIds: { 'shape-1': true },
    });
    // Switch Bob from sketch -> prototype -> sketch
    runtime.handleClientMessage(wsId, projId, 'cli-bob', {
      type: 'presence',
      stage: 'prototype',
      screenFilePath: 'index.html',
    });
    aliceMsgs.length = 0;
    runtime.handleClientMessage(wsId, projId, 'cli-bob', {
      type: 'presence',
      stage: 'sketch',
    });
    const lastPresence = aliceMsgs.findLast((m) => m.type === 'presence_state') as
      | { peers?: Array<{ clientId: string; stage: string; selectedElementIds?: Record<string, true> }> }
      | undefined;
    const bobPeer = lastPresence?.peers?.find((p) => p.clientId === 'cli-bob');
    assert.ok(bobPeer);
    assert.equal(bobPeer.stage, 'sketch');
    assert.equal(
      bobPeer.selectedElementIds,
      undefined,
      'switching stages must clear server-cached selectedElementIds so no ghost selection box resurrects'
    );
  } finally {
    leaveBob();
    leaveAlice();
  }

  // 4. Source invariants for mid-drag wipeout prevention, zero-alloc pan fast path, trailing cursor flush,
  //    Safari pinch-zoom tracking, capture-phase pointerup, bounded offline backoff, and O(1) echo cache
  const root = process.cwd();
  const [sketchSrc, appSrc, collabHookSrc] = await Promise.all([
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/lib/useProjectCollaboration.ts'), 'utf8'),
  ]);

  // Mid-drag deferral must NOT drop out on a 220ms mid-drag pause
  assert.doesNotMatch(
    sketchSrc,
    /lastLocalDragActivityAtRef/,
    'mid-drag remote op deferral must rely strictly on isUserGesturingNow() without premature 220ms pause dropout'
  );
  // Gesture-aware debounced remote host sync inside HiDesignSketchCanvas prevents stale-snapshot applyExternalScene mid-drag
  assert.match(sketchSrc, /const scheduleRemoteHostSync = useCallback/);
  assert.match(sketchSrc, /if \(pendingRawSceneRef\.current\)/);
  // Zero-alloc onScrollChange fast path: only schedules rAF when visible cursor nodes exist
  assert.match(sketchSrc, /if \(remoteCursorNodesRef\.current\.size > 0\)\s*\{\s*scheduleRemoteCursorPaintRef\.current\(false\)/);
  assert.match(sketchSrc, /cursorPeersDirtyRef/);
  assert.match(sketchSrc, /formatCursorTranslate3d\(/);
  // Excalidraw collaborator sync filters to active selection/laser peers only & defers during gestures
  assert.match(sketchSrc, /if \(!peerNeedsExcalidrawSync\(peer,\s*filterOpts\)\) continue;/);
  assert.match(sketchSrc, /if \(opts\?\.deferIfGesturing && isUserGesturingNow\(\)\)/);
  // Outgoing pointer throttle has trailing flush timer so cursor resting position never freezes short
  assert.match(sketchSrc, /pendingOutgoingPointerRef/);
  assert.match(sketchSrc, /outgoingPointerTimerRef/);
  // Capture-phase window pointerup + canvas-only pointerdown + Safari gesturestart/gesturechange/gestureend
  assert.match(sketchSrc, /event\.target instanceof HTMLCanvasElement/);
  assert.match(sketchSrc, /addEventListener\('pointerup', onPointerGestureEnd, \{ capture: true, passive: true \}\)/);
  assert.match(sketchSrc, /addEventListener\('gesturestart'/);
  assert.match(sketchSrc, /safariPinchActiveRef/);
  // Bounded retry backoff in flushCollabDeltaBroadcast
  assert.match(sketchSrc, /collabBroadcastRetryCountRef/);
  // Badge display respects outOfBounds even on rename
  assert.match(sketchSrc, /if \(badgeVisibilityDirty\)\s*\{\s*node\.badge\.style\.display =\s*!node\.outOfBounds && node\.userName/);
  // OpenDesignApp preserves p.sketchSceneJson when non-sketch-only project_sync arrives mid-drag + caches serialization
  assert.match(appSrc, /deferredMountedSketchReconcile/);
  assert.match(appSrc, /serializeSketchSceneCached/);
  // useProjectCollaboration clears pendingCursorRef on cleanup
  assert.match(collabHookSrc, /pendingCursorRef\.current = null;\s*lastCursorButtonRef\.current = null;/);
});

test('Post-gesture collaboration flush scheduler clears Safari pinch-zoom and wheel+pointerup settle windows without dropping deferred flushes', async () => {
  // 1. Pure wheel settle remaining-time boundaries (including zero/expired/backward clock jump)
  assert.equal(getWheelGestureRemainingMs(1000, 0), 0);
  assert.equal(getWheelGestureRemainingMs(1000, 1000), SKETCH_WHEEL_SETTLE_MS);
  assert.equal(getWheelGestureRemainingMs(1219, 1000), 1);
  assert.equal(getWheelGestureRemainingMs(1220, 1000), 0);
  assert.equal(getWheelGestureRemainingMs(900, 1000), 0, 'backward clock jump must not jam settle window');
  assert.equal(getWheelGestureRemainingMs(Number.NaN, 1000), 0);

  // 2. Pure delay calculation across active gestures, settle windows, and capture-phase pointerup
  assert.equal(
    computePostGestureFlushDelayMs({
      now: 1000,
      lastWheelAt: 0,
      pointerDownActive: true,
      safariPinchActive: false,
      excalidrawInteracting: false,
      hasPendingWork: true,
    }),
    null,
    'active pointer-down drag must not spin a flush timer'
  );
  assert.equal(
    computePostGestureFlushDelayMs({
      now: 1000,
      lastWheelAt: 1000,
      pointerDownActive: false,
      safariPinchActive: true,
      excalidrawInteracting: false,
      hasPendingWork: true,
    }),
    null,
    'active Safari pinch must not spin a flush timer'
  );
  assert.equal(
    computePostGestureFlushDelayMs({
      now: 1000,
      lastWheelAt: 1000,
      pointerDownActive: false,
      safariPinchActive: false,
      excalidrawInteracting: false,
      hasPendingWork: false,
      fromGestureEndEvent: false,
    }),
    null,
    'idle gestureend with no pending queues must not allocate a timer'
  );
  assert.equal(
    computePostGestureFlushDelayMs({
      now: 1000,
      lastWheelAt: 1000,
      pointerDownActive: false,
      safariPinchActive: false,
      excalidrawInteracting: false,
      hasPendingWork: true,
    }),
    SKETCH_WHEEL_SETTLE_MS + SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS,
    'Safari gestureend with lastWheelAt=now must schedule cleanly past the 220ms settle window'
  );
  assert.equal(
    computePostGestureFlushDelayMs({
      now: 1050,
      lastWheelAt: 1000,
      pointerDownActive: false,
      safariPinchActive: false,
      excalidrawInteracting: true,
      hasPendingWork: true,
      fromGestureEndEvent: true,
    }),
    170 + SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS,
    'pointerup 50ms after wheel must wait past remaining 170ms settle window'
  );
  assert.equal(
    computePostGestureFlushDelayMs({
      now: 2000,
      lastWheelAt: 1000,
      pointerDownActive: false,
      safariPinchActive: false,
      excalidrawInteracting: true,
      hasPendingWork: true,
      fromGestureEndEvent: true,
    }),
    SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS,
    'capture-phase pointerup without active wheel must use 16ms macrotask delay even while Excalidraw bubble listener has not yet cleared draggingElement'
  );
  assert.equal(
    computePostGestureFlushDelayMs({
      now: 2016,
      lastWheelAt: 1000,
      pointerDownActive: false,
      safariPinchActive: false,
      excalidrawInteracting: true,
      hasPendingWork: true,
      fromGestureEndEvent: false,
    }),
    SKETCH_POST_GESTURE_FLUSH_RETRY_MS,
    'non-gesture-end retry while Excalidraw is still interacting must back off to 160ms'
  );

  // 3. End-to-end fake-clock state-machine verification of createPostGestureCollabFlushScheduler
  let now = 1000;
  let nextTimerId = 1;
  const scheduled = new Map<number, { fireAt: number; delayMs: number; fn: () => void }>();
  const setTimer = (fn: () => void, delayMs: number) => {
    const id = nextTimerId++;
    scheduled.set(id, { fireAt: now + delayMs, delayMs, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const clearTimer = (handle: ReturnType<typeof setTimeout>) => {
    scheduled.delete(handle as unknown as number);
  };
  const advanceTo = (targetNow: number) => {
    while (true) {
      let earliestId: number | null = null;
      let earliestFireAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of scheduled.entries()) {
        if (entry.fireAt <= targetNow && entry.fireAt < earliestFireAt) {
          earliestFireAt = entry.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = scheduled.get(earliestId)!;
      scheduled.delete(earliestId);
      now = entry.fireAt;
      entry.fn();
    }
    now = Math.max(now, targetNow);
  };

  const state = {
    mounted: true,
    lastWheelAt: 0,
    pointerDownActive: false,
    safariPinchActive: false,
    excalidrawInteracting: false,
    hasPendingWork: false,
  };
  let flushCount = 0;
  const scheduler = createPostGestureCollabFlushScheduler({
    readState: () => ({ ...state }),
    onFlush: () => {
      flushCount += 1;
      state.hasPendingWork = false;
    },
    now: () => now,
    setTimer,
    clearTimer,
  });

  // Scenario A: Safari pinch-zoom (gesturestart -> remote selection deferred -> gestureend sets lastWheelAt=now)
  state.safariPinchActive = true;
  state.lastWheelAt = now;
  state.hasPendingWork = true;
  scheduler.schedule({ preserveExisting: true });
  assert.equal(scheduler.hasScheduledTimer(), false, 'no timer churn during active Safari pinch');

  now = 1120;
  state.safariPinchActive = false;
  state.lastWheelAt = now;
  scheduler.schedule();
  assert.equal(scheduler.hasScheduledTimer(), true, 'gestureend must arm post-settle flush timer');
  assert.equal(
    [...scheduled.values()][0]?.delayMs,
    SKETCH_WHEEL_SETTLE_MS + SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS
  );
  // 16ms later (still inside 220ms settle window): must NOT have flushed or dropped timer
  advanceTo(1136);
  assert.equal(flushCount, 0);
  assert.equal(scheduler.hasScheduledTimer(), true);
  // Once past 220ms + 16ms settle window: MUST flush deferred collaborator sync cleanly!
  advanceTo(1120 + SKETCH_WHEEL_SETTLE_MS + SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS);
  assert.equal(flushCount, 1, 'deferred flush after Safari gestureend must run once settle window expires');
  assert.equal(state.hasPendingWork, false);
  assert.equal(scheduler.hasScheduledTimer(), false);

  // Scenario B: Wheel scroll + remote sync armed + pointerup within 220ms + chained second wheel
  now = 2000;
  state.lastWheelAt = 2000;
  state.hasPendingWork = true;
  scheduler.schedule({ preserveExisting: true }); // syncExcalidrawCollaborators arms for t=2236
  assert.equal(scheduler.hasScheduledTimer(), true);

  // 50ms later, pointerup fires inside the 220ms wheel settle window
  now = 2050;
  scheduler.schedule({ fromGestureEndEvent: true });
  assert.equal(scheduler.hasScheduledTimer(), true);
  assert.equal([...scheduled.values()][0]?.fireAt, 2236);

  // Another wheel event arrives at t=2180 before the timer fires at t=2236 -> must re-arm to t=2416
  now = 2180;
  state.lastWheelAt = 2180;
  advanceTo(2236);
  assert.equal(flushCount, 1, 'must not flush early while chained wheel is still settling');
  assert.equal(scheduler.hasScheduledTimer(), true, 'must re-schedule cleanly instead of dropping timer');
  assert.equal([...scheduled.values()][0]?.fireAt, 2180 + SKETCH_WHEEL_SETTLE_MS + SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS);

  advanceTo(2416);
  assert.equal(flushCount, 2, 'chained wheel + pointerup must flush once final wheel settles');
  assert.equal(scheduler.hasScheduledTimer(), false);

  // Scenario C: capture-phase pointerup where Excalidraw stays interacting past 16ms -> backs off to 160ms & flushes
  now = 3000;
  state.lastWheelAt = 0;
  state.excalidrawInteracting = true;
  state.hasPendingWork = true;
  scheduler.schedule({ fromGestureEndEvent: true });
  assert.equal([...scheduled.values()][0]?.delayMs, SKETCH_POST_GESTURE_FLUSH_MIN_DELAY_MS);
  advanceTo(3016);
  assert.equal(flushCount, 2, 'must defer when Excalidraw is still interacting at 16ms');
  assert.equal(scheduler.hasScheduledTimer(), true);
  assert.equal([...scheduled.values()][0]?.delayMs, SKETCH_POST_GESTURE_FLUSH_RETRY_MS);
  state.excalidrawInteracting = false;
  advanceTo(3176);
  assert.equal(flushCount, 3, 'must flush once Excalidraw finishes interacting');
  assert.equal(scheduler.hasScheduledTimer(), false);

  // Scenario D: New pointerdown drag interrupts pending wheel settle timer -> stops spinning mid-drag, flushes on pointerup
  now = 4000;
  state.lastWheelAt = 4000;
  state.hasPendingWork = true;
  scheduler.schedule({ preserveExisting: true }); // armed for t=4236
  now = 4100;
  state.pointerDownActive = true;
  advanceTo(4236);
  assert.equal(flushCount, 3);
  assert.equal(scheduler.hasScheduledTimer(), false, 'must stop polling once user starts a new pointer drag');
  now = 4600;
  state.pointerDownActive = false;
  scheduler.schedule({ fromGestureEndEvent: true });
  advanceTo(4616);
  assert.equal(flushCount, 4, 'pointerup after drag must flush deferred queues in 16ms');

  // Scenario E: cancel() and mounted=false prevent stale flushes after unmount
  now = 5000;
  state.lastWheelAt = 0;
  state.hasPendingWork = true;
  scheduler.schedule({ fromGestureEndEvent: true });
  assert.equal(scheduler.hasScheduledTimer(), true);
  scheduler.cancel();
  assert.equal(scheduler.hasScheduledTimer(), false);
  scheduler.schedule({ fromGestureEndEvent: true });
  state.mounted = false;
  advanceTo(5100);
  assert.equal(flushCount, 4, 'unmounted component must never invoke onFlush');

  // 4. Source wiring invariants in HiDesignSketchCanvas.tsx
  const sketchSrc = await fs.readFile(
    path.join(process.cwd(), 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
    'utf8'
  );
  assert.match(sketchSrc, /createPostGestureCollabFlushScheduler\(/);
  assert.match(sketchSrc, /getWheelGestureRemainingMs\(/);
  assert.match(sketchSrc, /getPostGestureFlushScheduler\(\)\.schedule\(\{ preserveExisting: true \}\)/);
  assert.match(sketchSrc, /getPostGestureFlushScheduler\(\)\.schedule\(\{ fromGestureEndEvent: wasGesturing \}\)/);
  assert.match(sketchSrc, /window\.addEventListener\('gestureend', onHostGestureEnd, \{ capture: true, passive: true \}\)/);
  assert.doesNotMatch(
    sketchSrc,
    /postGestureCollabFlushTimerRef/,
    'HiDesignSketchCanvas must not retain the split raw postGestureCollabFlushTimerRef timer'
  );
});

test('P0 self-hosted Excalidraw font assets & async non-blocking preview encoder eliminate esm.sh fetches and main-thread toDataURL stalls', async () => {
  const root = process.cwd();
  const fontsDir = path.join(root, 'apps/web/public/excalidraw-assets/fonts');
  for (const sub of ['Excalifont', 'ComicShanns', 'Liberation', 'Assistant', 'Xiaolai']) {
    const subEntries = await fs.readdir(path.join(fontsDir, sub));
    const woff2Files = subEntries.filter((name) => name.endsWith('.woff2'));
    assert.ok(woff2Files.length >= 1, `Expected synced .woff2 font in ${sub}`);
    for (const file of woff2Files) {
      const absFont = path.join(fontsDir, sub, file);
      const st = await fs.stat(absFont);
      assert.ok(st.size > 100, `Expected non-empty .woff2 font ${sub}/${file}`);
      const fh = await fs.open(absFont, 'r');
      try {
        const hdr = Buffer.alloc(4);
        await fh.read(hdr, 0, 4, 0);
        assert.equal(hdr.toString('ascii'), 'wOF2', `Expected valid wOF2 magic header in ${sub}/${file}`);
      } finally {
        await fh.close();
      }
    }
  }

  const [layoutSrc, cssSrc, hostSrc, canvasSrc, previewCacheSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/app/layout.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/app/globals.css'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/SketchCanvasHost.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/lib/sketchPreviewCache.ts'), 'utf8'),
  ]);

  const { syncExcalidrawFontAssets } = await import('../scripts/sync-excalidraw-assets.mjs');
  const syncRes = syncExcalidrawFontAssets({ monorepoRoot: root, quiet: true });
  assert.ok(syncRes && typeof syncRes === 'object');

  assert.match(layoutSrc, /EXCALIDRAW_ASSET_PATH\s*=\s*['"]\/excalidraw-assets\/['"]/);
  assert.match(hostSrc, /EXCALIDRAW_ASSET_PATH\s*=\s*['"]\/excalidraw-assets\/['"]/);
  assert.match(canvasSrc, /EXCALIDRAW_ASSET_PATH\s*=\s*['"]\/excalidraw-assets\/['"]/);
  assert.match(cssSrc, /\.excalidraw\.excalidraw-container\s*\{[\s\S]*?contain:\s*layout style paint;/);
  assert.doesNotMatch(layoutSrc, /esm\.sh/);
  assert.doesNotMatch(cssSrc, /esm\.sh/);

  // Async preview encoder must downscale & encode via canvas.toBlob + FileReader, never calling toDataURL in SketchCanvasHost
  assert.match(previewCacheSrc, /export async function encodeSketchCanvasForPreviewAsync/);
  assert.match(previewCacheSrc, /canvasToBlobAsync\(/);
  assert.match(previewCacheSrc, /\.toBlob\(/);
  assert.match(hostSrc, /encodeSketchCanvasForPreviewAsync\(/);
  assert.doesNotMatch(hostSrc, /toDataURL\(/);

  const { encodeSketchCanvasForPreviewAsync } = await import(
    '../apps/web/src/lib/sketchPreviewCache.ts'
  );
  let toDataUrlCalls = 0;
  let toBlobCalls = 0;
  const fakeCanvas = {
    width: 1200,
    height: 800,
    toDataURL() {
      toDataUrlCalls += 1;
      return 'data:image/png;base64,AAAA';
    },
    toBlob(cb: (b: Blob | null) => void, mime?: string) {
      toBlobCalls += 1;
      cb(new Blob([Uint8Array.from([1, 2, 3, 4])], { type: mime || 'image/webp' }));
    },
  } as unknown as HTMLCanvasElement;
  if (typeof globalThis.FileReader !== 'undefined') {
    const encodedUrl = await encodeSketchCanvasForPreviewAsync(fakeCanvas, {
      width: 1200,
      height: 800,
    });
    assert.ok(encodedUrl?.startsWith('data:image/webp;base64,'));
    assert.equal(toBlobCalls, 1);
    assert.equal(toDataUrlCalls, 0, 'async preview path must never invoke synchronous toDataURL');
  }
});

test('P1 slim mid-gesture sketch_ops patches (__slim: true) preserve non-geometry styles across CRDT scene merges, patch application, and unmounted-stage buckets', async () => {
  const fullRect = {
    id: 'rect-hero',
    type: 'rectangle',
    x: 40,
    y: 80,
    width: 320,
    height: 180,
    angle: 0,
    strokeColor: '#1d4ed8',
    backgroundColor: '#dbeafe',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'dashed',
    roughness: 0,
    opacity: 92,
    seed: 778899,
    roundness: { type: 3 },
    groupIds: ['grp-header'],
    customData: { role: 'hero-card' },
    link: 'https://example.com',
    version: 3,
    versionNonce: 500,
    updated: 1_700_000_000_000,
    isDeleted: false,
    index: 'a0',
  };

  // 1. Sender builds compact slim patch (~85% smaller, carrying __slim: true and omitting non-geometry styles)
  const draggedV4 = {
    ...fullRect,
    x: 190,
    y: 260,
    width: 360,
    version: 4,
    versionNonce: 321,
    updated: 1_700_000_000_050,
  };
  const slimV4 = buildSlimSketchElementPatch(draggedV4);
  assert.equal(slimV4[SLIM_SKETCH_ELEMENT_PATCH_FLAG], true);
  assert.equal(isSlimSketchElementPatch(slimV4), true);
  assert.equal('type' in slimV4, false);
  assert.equal('strokeColor' in slimV4, false);
  assert.equal('backgroundColor' in slimV4, false);

  // 2. Commutativity & clock ordering in mergeCrdtSketchElementOrSlimPatch
  const forwardJoin = mergeCrdtSketchElementOrSlimPatch(fullRect, slimV4 as any);
  const reverseJoin = mergeCrdtSketchElementOrSlimPatch(slimV4 as any, fullRect);
  assert.deepEqual(forwardJoin, reverseJoin, 'slim/full CvRDT join must be strictly commutative');
  assert.equal(forwardJoin.type, 'rectangle');
  assert.equal(forwardJoin.strokeColor, '#1d4ed8');
  assert.equal(forwardJoin.backgroundColor, '#dbeafe');
  assert.deepEqual(forwardJoin.roundness, { type: 3 });
  assert.deepEqual(forwardJoin.customData, { role: 'hero-card' });
  assert.equal(forwardJoin.x, 190);
  assert.equal(forwardJoin.y, 260);
  assert.equal(forwardJoin.width, 360);
  assert.equal(forwardJoin.version, 4);
  assert.equal(SLIM_SKETCH_ELEMENT_PATCH_FLAG in forwardJoin, false, '__slim flag must never leak');

  // Stale slim patch (version 2 < version 3) must NEVER revert newer full element
  const staleSlimV2 = buildSlimSketchElementPatch({
    ...fullRect,
    x: -999,
    version: 2,
    versionNonce: 111,
    updated: 1_699_999_999_000,
  });
  assert.deepEqual(mergeCrdtSketchElementOrSlimPatch(fullRect, staleSlimV2 as any), fullRect);
  assert.deepEqual(mergeCrdtSketchElementOrSlimPatch(staleSlimV2 as any, fullRect), fullRect);

  // Equal clock (gesture-end full element at exact same version/nonce as final slim patch) keeps full element
  assert.deepEqual(mergeCrdtSketchElementOrSlimPatch(draggedV4, slimV4 as any), draggedV4);
  assert.deepEqual(mergeCrdtSketchElementOrSlimPatch(slimV4 as any, draggedV4), draggedV4);

  // Consecutive slim patches (v4 -> v5) retain __slim until joined with base scene
  const slimV5 = buildSlimSketchElementPatch({
    ...draggedV4,
    x: 410,
    y: 520,
    version: 5,
    versionNonce: 222,
    updated: 1_700_000_000_100,
  });
  const combinedSlim = mergeCrdtSketchElementOrSlimPatch(slimV4 as any, slimV5 as any);
  assert.equal(isSlimSketchElementPatch(combinedSlim), true);
  assert.equal(combinedSlim.x, 410);
  assert.equal(combinedSlim.y, 520);

  // 3. applySketchElementPatchesCrdt (used by off-stage flushPendingOffstageSketchOps)
  const baseSceneJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'hidesign/sketch',
    elements: [fullRect],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  const orphanSlim = {
    id: 'unknown-late-join-el',
    [SLIM_SKETCH_ELEMENT_PATCH_FLAG]: true,
    x: 50,
    y: 50,
    version: 9,
  };
  const patchedRes = applySketchElementPatchesCrdt(baseSceneJson, [
    combinedSlim as any,
    orphanSlim as any,
  ]);
  const patchedDoc = JSON.parse(patchedRes.json) as { elements: Array<Record<string, unknown>> };
  assert.equal(patchedDoc.elements.length, 1, 'orphan typeless slim patch must be dropped cleanly');
  assert.equal(patchedDoc.elements[0].id, 'rect-hero');
  assert.equal(patchedDoc.elements[0].type, 'rectangle');
  assert.equal(patchedDoc.elements[0].strokeColor, '#1d4ed8');
  assert.equal(patchedDoc.elements[0].backgroundColor, '#dbeafe');
  assert.equal(patchedDoc.elements[0].x, 410);
  assert.equal(patchedDoc.elements[0].y, 520);
  assert.equal(SLIM_SKETCH_ELEMENT_PATCH_FLAG in patchedDoc.elements[0], false);

  // No-op orphan/stale call returns existingJson verbatim without extra allocation
  const noopRes = applySketchElementPatchesCrdt(patchedRes.json, [
    staleSlimV2 as any,
    orphanSlim as any,
  ]);
  assert.equal(noopRes.json, patchedRes.json);

  // 4. mergeSketchSceneJsonCrdtWithMeta never takes raw incomingJson shortcut when incoming has slim patches
  const slimSceneJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'hidesign/sketch',
    elements: [slimV5, orphanSlim],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  const mergedSceneRes = mergeSketchSceneJsonCrdtWithMeta(baseSceneJson, slimSceneJson);
  assert.equal(mergedSceneRes.mergedFromExisting, true);
  const mergedSceneDoc = JSON.parse(mergedSceneRes.json) as {
    elements: Array<Record<string, unknown>>;
  };
  assert.equal(mergedSceneDoc.elements.length, 1);
  assert.equal(mergedSceneDoc.elements[0].type, 'rectangle');
  assert.equal(mergedSceneDoc.elements[0].strokeColor, '#1d4ed8');
  assert.equal(mergedSceneDoc.elements[0].x, 410);
  assert.equal(SLIM_SKETCH_ELEMENT_PATCH_FLAG in mergedSceneDoc.elements[0], false);

  // 5. Mounted receiver buffer: out-of-order [slim v5, full v4] hydrates missing styles onto newer geometry
  const pendingMap = new Map<string, Record<string, unknown>>();
  mergePendingRemoteSketchElements(pendingMap, [slimV5, draggedV4]);
  const hydratedPending = pendingMap.get('rect-hero')!;
  assert.equal(hydratedPending.type, 'rectangle');
  assert.equal(hydratedPending.strokeColor, '#1d4ed8');
  assert.equal(hydratedPending.x, 410);
  assert.equal(hydratedPending.version, 5);
  assert.equal(SLIM_SKETCH_ELEMENT_PATCH_FLAG in hydratedPending, false);

  const expandedLocal = expandIncomingSketchElementsAgainstLocal(
    [slimV5, orphanSlim],
    new Map([['rect-hero', fullRect]])
  );
  assert.equal(expandedLocal.length, 1);
  assert.equal(expandedLocal[0].strokeColor, '#1d4ed8');
  assert.equal(expandedLocal[0].x, 410);
});

test('P2 host prop/parse churn elimination keeps SketchCanvasHost & ProjectRightWorkspace memo-stable during local strokes and auto-saves', async () => {
  const root = process.cwd();
  const [appSrc, rightWsSrc, hostSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/SketchCanvasHost.tsx'), 'utf8'),
  ]);

  // Both ProjectRightWorkspace and SketchCanvasHost are wrapped in React.memo
  assert.match(rightWsSrc, /export const ProjectRightWorkspace:\s*React\.FC<ProjectRightWorkspaceProps>\s*=\s*React\.memo\(/);
  assert.match(hostSrc, /export const SketchCanvasHost:\s*React\.FC<SketchCanvasHostProps>\s*=\s*React\.memo\(/);

  // OpenDesignApp shares serializeSketchSceneCached across handleSketchSceneChange, handleSaveSketch & handleRemoteSketchApplied
  assert.match(appSrc, /const serializeSketchSceneCached = useCallback/);
  assert.match(appSrc, /canvasAuthoredSketchJsonByProjectRef/);
  assert.match(appSrc, /canvasSyncedSketchJson=\{activeCanvasSyncedSketchJson\}/);
  // Silent auto-save avoids redundant setProjects re-render when updated === latest
  assert.match(appSrc, /if \(updated !== latest\) \{\s*updateProjectsState\(/);
  // Unmounted-stage flush uses applySketchElementPatchesCrdt directly (zero intermediate JSON.stringify/parse)
  assert.match(appSrc, /applySketchElementPatchesCrdt\(\s*p\.sketchSceneJson,\s*patches,\s*pending\.appStateVisual\s*\)/);
  assert.match(appSrc, /mergeCrdtSketchElementOrSlimPatch\(prevEl,\s*rawEl\)/);

  // ProjectRightWorkspace reuses cached scene/revision/previewRevision when sketchSceneJson matches canvasSyncedSketchJson
  assert.match(rightWsSrc, /externalSketchPropsCacheRef/);
  assert.match(rightWsSrc, /rawJson === canvasSyncedSketchJson/);

  // Stripped appState keys include selection, hover, snapLines, and viewport dimensions
  for (const ephemeralKey of [
    'selectedElementIds',
    'selectedGroupIds',
    'previousSelectedElementIds',
    'hoveredElementIds',
    'snapLines',
    'cursorButton',
    'shouldCacheIgnoreZoom',
    'width',
    'height',
  ]) {
    assert.equal(
      STRIPPED_EXCALIDRAW_APP_STATE_KEYS.has(ephemeralKey),
      true,
      `Expected STRIPPED_EXCALIDRAW_APP_STATE_KEYS to strip ${ephemeralKey}`
    );
  }
});

test('P3 repository coalesced disk flush: immediate in-memory reads, N->1 burst coalescing, strict per-HIDESIGN_DATA_DIR isolation, and synchronous exit durability', async () => {
  const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p3-dirA-'));
  const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p3-dirB-'));
  const dirExit = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p3-exit-'));
  const dirAbandoned = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p3-abandoned-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevDebounce = process.env.HIDESIGN_STORE_FLUSH_DEBOUNCE_MS;

  try {
    process.env.HIDESIGN_STORE_FLUSH_DEBOUNCE_MS = '120';
    const repo = await import('../packages/db/src/repository.ts');

    // 1. Burst of 20 rapid mutations in dirA: immediate in-memory reads + coalesced into 1 disk write
    process.env.HIDESIGN_DATA_DIR = dirA;
    const pA = await repo.createNewProject('Burst Initial', 'Brief A0', { workspaceId: 'ws-p3' });
    assert.equal((await repo.getProjectById(pA.id, 'ws-p3'))?.name, 'Burst Initial');
    assert.equal(repo.getProjectStoreWriteStats(dirA).diskFlushCount, 0, 'must not block on synchronous disk flush');

    for (let i = 1; i <= 19; i += 1) {
      await repo.updateProjectAtomic(pA.id, 'ws-p3', (existing) => ({
        ...existing,
        name: `Burst Step ${i}`,
      }));
    }
    assert.equal((await repo.getProjectById(pA.id, 'ws-p3'))?.name, 'Burst Step 19');
    assert.equal(repo.getProjectStoreWriteStats(dirA).diskFlushCount, 0);

    // 2. Interleaved switch to dirB BEFORE dirA flushes -> strict isolation, zero cross-contamination
    process.env.HIDESIGN_DATA_DIR = dirB;
    assert.equal((await repo.listProjects('ws-p3')).length, 0, 'dirB must not see dirA projects');
    const pB = await repo.createNewProject('Isolated DirB Project', 'Brief B', {
      workspaceId: 'ws-p3',
    });
    assert.equal((await repo.listProjects('ws-p3')).length, 1);
    assert.equal((await repo.getProjectById(pB.id, 'ws-p3'))?.name, 'Isolated DirB Project');
    assert.equal(await repo.getProjectById(pA.id, 'ws-p3'), null);

    // Switch back to dirA -> dirA's 20 uncommitted mutations are still intact in memory
    process.env.HIDESIGN_DATA_DIR = dirA;
    assert.equal((await repo.getProjectById(pA.id, 'ws-p3'))?.name, 'Burst Step 19');
    assert.equal(await repo.getProjectById(pB.id, 'ws-p3'), null);

    // Flush all pending stores -> dirA coalesced 20 mutations into EXACTLY 1 disk write, dirB into 1 disk write
    await repo.flushPendingProjectStoreWrites();
    assert.equal(repo.getProjectStoreWriteStats(dirA).diskFlushCount, 1);
    assert.equal(repo.getProjectStoreWriteStats(dirB).diskFlushCount, 1);

    const diskA = JSON.parse(await fs.readFile(path.join(dirA, 'projects.json'), 'utf8')) as {
      projects: ProjectRecord[];
    };
    const diskB = JSON.parse(await fs.readFile(path.join(dirB, 'projects.json'), 'utf8')) as {
      projects: ProjectRecord[];
    };
    assert.equal(diskA.projects.length, 1);
    assert.equal(diskA.projects[0].name, 'Burst Step 19');
    assert.equal(diskB.projects.length, 1);
    assert.equal(diskB.projects[0].name, 'Isolated DirB Project');

    // 3. Abandoned temp-dir cleanup safety: mutating dirAbandoned, switching away, and deleting dirAbandoned
    //    must NEVER resurrect dirAbandoned when flush runs
    process.env.HIDESIGN_DATA_DIR = dirAbandoned;
    await repo.createNewProject('Ephemeral Project', 'Temp', { workspaceId: 'ws-temp' });
    process.env.HIDESIGN_DATA_DIR = dirA;
    await fs.rm(dirAbandoned, { recursive: true, force: true });
    await repo.flushPendingProjectStoreWrites();
    assert.equal(
      fsSync.existsSync(dirAbandoned),
      false,
      'deleted temp HIDESIGN_DATA_DIR must never be recreated by background flush'
    );

    // 4. Abrupt child-process `process.exit(0)` durability test with long debounce (5000ms):
    //    `process.on('exit')` synchronous writevSync hook must persist dirty projects before exit!
    execFileSync(
      process.execPath,
      [
        '--import',
        './scripts/register-ts-loader.mjs',
        '-e',
        `
          const repo = await import('./packages/db/src/repository.ts');
          const p = await repo.createNewProject('Survived Abrupt Exit', 'Exit hook durability', { workspaceId: 'ws-exit' });
          await repo.updateProjectAtomic(p.id, 'ws-exit', (cur) => ({ ...cur, name: 'Survived Abrupt Exit v2' }));
          process.exit(0);
        `,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          HIDESIGN_DATA_DIR: dirExit,
          HIDESIGN_STORE_FLUSH_DEBOUNCE_MS: '5000',
        },
        stdio: 'pipe',
      }
    );
    const exitDisk = JSON.parse(await fs.readFile(path.join(dirExit, 'projects.json'), 'utf8')) as {
      projects: ProjectRecord[];
    };
    assert.equal(exitDisk.projects.length, 1);
    assert.equal(exitDisk.projects[0].name, 'Survived Abrupt Exit v2');
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevDebounce === undefined) delete process.env.HIDESIGN_STORE_FLUSH_DEBOUNCE_MS;
    else process.env.HIDESIGN_STORE_FLUSH_DEBOUNCE_MS = prevDebounce;
    await Promise.all([
      fs.rm(dirA, { recursive: true, force: true }),
      fs.rm(dirB, { recursive: true, force: true }),
      fs.rm(dirExit, { recursive: true, force: true }),
      fs.rm(dirAbandoned, { recursive: true, force: true }),
    ]);
  }
});

test('P0-1 & P0-2: self-hosted Excalidraw font assets match upstream 1:1 with immutable headers, and concurrent async preview encodes isolate scratch canvases', async () => {
  const root = process.cwd();
  const upstreamFontsDir = path.join(
    root,
    'node_modules/@excalidraw/excalidraw/dist/prod/fonts'
  );
  const publicFontsDir = path.join(root, 'apps/web/public/excalidraw-assets/fonts');

  // 1. Every upstream font family & .woff2 file must exist in apps/web/public/excalidraw-assets/fonts with identical byte size
  const upstreamFamilies = (await fs.readdir(upstreamFontsDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.ok(upstreamFamilies.length >= 6, 'expected Excalidraw font families to exist');

  let verifiedWoff2Count = 0;
  for (const family of upstreamFamilies) {
    const srcFiles = (await fs.readdir(path.join(upstreamFontsDir, family))).filter((f) =>
      f.endsWith('.woff2')
    );
    for (const file of srcFiles) {
      const [srcStat, dstStat] = await Promise.all([
        fs.stat(path.join(upstreamFontsDir, family, file)),
        fs.stat(path.join(publicFontsDir, family, file)),
      ]);
      assert.equal(dstStat.size, srcStat.size, `Self-hosted font ${family}/${file} must match upstream byte-for-byte`);
      assert.ok(dstStat.size > 0);
      verifiedWoff2Count += 1;
    }
  }
  assert.ok(verifiedWoff2Count >= 10, `expected >=10 self-hosted .woff2 files, got ${verifiedWoff2Count}`);

  // 2. Verify EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/' & immutable Cache-Control headers
  const [layoutSrc, nextConfigSrc, hostSrc, canvasSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/app/layout.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/next.config.ts'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/SketchCanvasHost.tsx'), 'utf8'),
    fs.readFile(
      path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
      'utf8'
    ),
  ]);
  assert.match(layoutSrc, /EXCALIDRAW_ASSET_PATH\s*=\s*['"]\/excalidraw-assets\/['"]/);
  assert.match(hostSrc, /EXCALIDRAW_ASSET_PATH\s*=\s*['"]\/excalidraw-assets\/['"]/);
  assert.match(canvasSrc, /EXCALIDRAW_ASSET_PATH\s*=\s*['"]\/excalidraw-assets\/['"]/);
  assert.match(nextConfigSrc, /source:\s*['"]\/excalidraw-assets\/:path\*['"]/);
  assert.match(nextConfigSrc, /public,\s*max-age=31536000,\s*immutable/);
  assert.match(hostSrc, /previewEncodeSeqRef\.current !== encodeSeq/);
  assert.match(canvasSrc, /const persistedElements = retainLivePlusRecentTombstones\(nextElements\);\s*userEditedSinceFitRef\.current = true;/);

  // 3. Concurrent overlapping Retina downscale `encodeSketchCanvasForPreviewAsync` calls must NOT clobber shared scratch canvas
  const origDocument = (globalThis as Record<string, unknown>).document;
  const origFileReader = (globalThis as Record<string, unknown>).FileReader;
  try {
    let createdScratchCount = 0;
    const pendingToBlobResolvers: Array<() => void> = [];

    class FakeScratchCanvas {
      width = 0;
      height = 0;
      drawnLabel = '';
      getContext() {
        return {
          clearRect: () => {},
          drawImage: (src: { label: string }) => {
            this.drawnLabel = src.label;
          },
        };
      }
      toBlob(cb: (blob: Blob | null) => void, mimeType: string) {
        const snapshotAtStart = this.drawnLabel;
        pendingToBlobResolvers.push(() => {
          // Verify scratch canvas was NOT overwritten by a second concurrent call while toBlob was in flight!
          assert.equal(
            this.drawnLabel,
            snapshotAtStart,
            'concurrent encodeSketchCanvasForPreviewAsync must not clobber active scratch canvas'
          );
          cb(new Blob([`${mimeType}:${this.drawnLabel}`], { type: mimeType }));
        });
      }
      toDataURL() {
        return 'data:image/webp;base64,' + Buffer.from(this.drawnLabel).toString('base64');
      }
    }

    class FakeFileReader {
      result: string | null = null;
      onloadend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      readAsDataURL(blob: Blob) {
        void blob.arrayBuffer().then((buf) => {
          const b64 = Buffer.from(buf).toString('base64').padEnd(40, 'A');
          this.result = `data:image/webp;base64,${b64}`;
          this.onloadend?.();
        });
      }
    }

    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => {
        assert.equal(tag, 'canvas');
        createdScratchCount += 1;
        return new FakeScratchCanvas();
      },
    };
    (globalThis as Record<string, unknown>).FileReader = FakeFileReader;

    const retinaA = { width: 2400, height: 1600, label: 'scene-alpha-frame' } as unknown as HTMLCanvasElement;
    const retinaB = { width: 2400, height: 1600, label: 'scene-beta-frame' } as unknown as HTMLCanvasElement;

    const p1 = encodeSketchCanvasForPreviewAsync(retinaA, { width: 1200, height: 800 });
    const p2 = encodeSketchCanvasForPreviewAsync(retinaB, { width: 1200, height: 800 });
    assert.equal(createdScratchCount, 2, 'second overlapping async encode must allocate an isolated scratch canvas');
    assert.equal(pendingToBlobResolvers.length, 2);

    // Resolve out of order (p2 first, then p1)
    pendingToBlobResolvers[1]();
    pendingToBlobResolvers[0]();
    const [url1, url2] = await Promise.all([p1, p2]);
    assert.ok(url1 && url1.startsWith('data:image/webp;base64,'));
    assert.ok(url2 && url2.startsWith('data:image/webp;base64,'));
    assert.notEqual(url1, url2);

    // Subsequent sequential call reuses the primary scratch canvas (createdScratchCount stays 2!)
    const p3 = encodeSketchCanvasForPreviewAsync(retinaA, { width: 1200, height: 800 });
    assert.equal(createdScratchCount, 2, 'once idle, primary scratch canvas must be reused without reallocating');
    pendingToBlobResolvers[2]();
    const url3 = await p3;
    assert.equal(url3, url1);
  } finally {
    if (origDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = origDocument;
    if (origFileReader === undefined) delete (globalThis as Record<string, unknown>).FileReader;
    else (globalThis as Record<string, unknown>).FileReader = origFileReader;
  }
});

test('P1-5, P3-8 & P3-9: legacy dirty appState stripping across sanitizer + CRDT merges, O(1) peer static-selection cursor signature, and globalThis repository singleton', async () => {
  // 1. Legacy saved project with dirty selectedElementIds / snapLines / hoveredElementIds / collaborators / viewport dims
  const legacyDirtyJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'hidesign/sketch',
    elements: [
      { id: 'el-base', type: 'rectangle', x: 20, y: 30, width: 200, height: 100, version: 2, versionNonce: 10 },
    ],
    appState: {
      viewBackgroundColor: '#f8fafc',
      gridModeEnabled: true,
      selectedElementIds: { 'el-base': true },
      previousSelectedElementIds: { 'el-base': true },
      selectedGroupIds: { 'grp-1': true },
      hoveredElementIds: { 'el-base': true },
      snapLines: [{ type: 'points', points: [[0, 0], [10, 10]] }],
      originSnapOffset: { x: 4, y: 4 },
      frameToHighlight: { id: 'f-1' },
      elementsToHighlight: [{ id: 'el-base' }],
      collaborators: [['peer-1', { username: 'Ghost' }]],
      width: 1440,
      height: 900,
      offsetLeft: 260,
      offsetTop: 42,
      scrolledOutside: true,
      shouldCacheIgnoreZoom: true,
      activeTool: { type: 'rectangle', locked: true },
      selectedLinearElement: { elementId: 'arr-1' },
    },
    files: {},
  });

  // 1a. parseSketchWorkspaceDocument strips all dirty keys on hydration while preserving visual settings
  const parsedHydrated = parseSketchWorkspaceDocument(legacyDirtyJson);
  assert.deepEqual(parsedHydrated.scene.appState, {
    viewBackgroundColor: '#f8fafc',
    gridModeEnabled: true,
  });

  // 1b. sanitizeExcalidrawSceneJson cleans persisted dirty appState and marks changed: true
  const sanitized = sanitizeExcalidrawSceneJson(legacyDirtyJson);
  assert.equal(sanitized.changed, true);
  assert.deepEqual(JSON.parse(sanitized.json).appState, {
    viewBackgroundColor: '#f8fafc',
    gridModeEnabled: true,
  });
  // Clean scene stays changed: false
  assert.equal(sanitizeExcalidrawSceneJson(sanitized.json).changed, false);

  // 1c. Concurrent CRDT merge (`mergeSketchSceneJsonCrdtWithMeta`) & `applySketchElementPatchesCrdt`
  //     NEVER resurrect dirty `selectedElementIds` / `snapLines` from legacy `baseDoc.appState`!
  const incomingConcurrentJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'hidesign/sketch',
    elements: [
      { id: 'el-teammate', type: 'ellipse', x: 300, y: 120, width: 80, height: 80, version: 1, versionNonce: 99 },
    ],
    appState: {
      viewBackgroundColor: '#ffffff',
    },
    files: {},
  });
  const merged = mergeSketchSceneJsonCrdtWithMeta(legacyDirtyJson, incomingConcurrentJson);
  assert.equal(merged.mergedFromExisting, true);
  const mergedDoc = JSON.parse(merged.json) as { appState: Record<string, unknown>; elements: unknown[] };
  assert.equal(mergedDoc.elements.length, 2);
  assert.deepEqual(mergedDoc.appState, {
    viewBackgroundColor: '#ffffff',
    gridModeEnabled: true,
  });

  const patchedFromDirty = applySketchElementPatchesCrdt(legacyDirtyJson, [
    { id: 'el-base', x: 55, y: 65, version: 3, versionNonce: 20, [SLIM_SKETCH_ELEMENT_PATCH_FLAG]: true } as any,
  ]);
  assert.deepEqual(JSON.parse(patchedFromDirty.json).appState, {
    viewBackgroundColor: '#f8fafc',
    gridModeEnabled: true,
  });

  // 2. P3-8: computePeerCursorExcalidrawSignature keeps identical signature across 20Hz normal pointer moves
  //    even when peer holds a static multi-selection
  const t0 = 1_700_000_000_000;
  const sigMove1 = computePeerCursorExcalidrawSignature(
    {
      clientId: 'peer-b',
      userId: 'u-b',
      userName: 'Bob',
      color: { background: '#dbeafe', stroke: '#2563eb' },
      stage: 'sketch',
      cursor: { kind: 'sketch', x: 120, y: 240, tool: 'pointer', button: 'up' },
      selectedElementIds: { 'card-2': true, 'card-1': true },
      updatedAt: t0,
    },
    t0
  );
  const sigMove2 = computePeerCursorExcalidrawSignature(
    {
      clientId: 'peer-b',
      userId: 'u-b',
      userName: 'Bob',
      color: { background: '#dbeafe', stroke: '#2563eb' },
      stage: 'sketch',
      cursor: { kind: 'sketch', x: 480, y: 510, tool: 'pointer', button: 'down' },
      selectedElementIds: { 'card-1': true, 'card-2': true },
      updatedAt: t0 + 50,
    },
    t0 + 50
  );
  assert.equal(
    sigMove1,
    sigMove2,
    '20Hz normal pointer moves & button toggles with unchanged selection must keep identical Excalidraw sync signature'
  );
  assert.notEqual(sigMove1, '');

  // Switching to laser changes signature on movement
  const sigLaser = computePeerCursorExcalidrawSignature(
    {
      clientId: 'peer-b',
      userId: 'u-b',
      userName: 'Bob',
      color: { background: '#dbeafe', stroke: '#2563eb' },
      stage: 'sketch',
      cursor: { kind: 'sketch', x: 480, y: 510, tool: 'laser', button: 'down' },
      selectedElementIds: { 'card-1': true, 'card-2': true },
      updatedAt: t0 + 100,
    },
    t0 + 100
  );
  assert.notEqual(sigLaser, sigMove1);

  // Stale selection (> SKETCH_REMOTE_SELECTION_STALE_MS) collapses to ''
  const sigStale = computePeerCursorExcalidrawSignature(
    {
      clientId: 'peer-b',
      userId: 'u-b',
      userName: 'Bob',
      color: { background: '#dbeafe', stroke: '#2563eb' },
      stage: 'sketch',
      cursor: { kind: 'sketch', x: 480, y: 510, tool: 'pointer', button: 'up' },
      selectedElementIds: { 'card-1': true, 'card-2': true },
      updatedAt: t0,
    },
    t0 + SKETCH_REMOTE_SELECTION_STALE_MS + 1000
  );
  assert.equal(sigStale, '');

  // 3. P3-8 & P3-9: deterministic skeleton ID preservation (`regenerateIds: false`) + globalThis singleton & server.mjs graceful shutdown hook
  const sketchCanvasSrc = await fs.readFile(
    path.join(process.cwd(), 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
    'utf8'
  );
  assert.match(sketchCanvasSrc, /regenerateIds:\s*false/);
  assert.match(sketchCanvasSrc, /\$\{copy\.id\}__label/);

  const serverSrc = await fs.readFile(path.join(process.cwd(), 'apps/web/server.mjs'), 'utf8');
  assert.match(serverSrc, /__hidesignFlushPendingProjectStoreWrites/);
  assert.match(serverSrc, /__hidesignFlushPendingProjectStoreWritesSync/);
  await import('../packages/db/src/repository.ts');
  assert.equal(typeof (globalThis as Record<string, unknown>).__hidesignFlushPendingProjectStoreWrites, 'function');
  assert.equal(typeof (globalThis as Record<string, unknown>).__hidesignFlushPendingProjectStoreWritesSync, 'function');
  assert.ok((globalThis as Record<string, unknown>).__hidesignProjectStoreSingleton_v1);
});

test('P2 & P3 equal-clock slim-to-full reconciliation preserves non-geometry style edits and keeps handleSaveSketch callback ref-stable', async () => {
  // 1. computeNonSlimSketchElementSignature ignores undefined keys & slim geometry keys, but detects any style/meta edit
  const baseInMemory = {
    id: 'card-style-1',
    type: 'rectangle',
    x: 100,
    y: 150,
    width: 240,
    height: 120,
    angle: 0,
    version: 10,
    versionNonce: 555,
    updated: 1_700_000_100_000,
    isDeleted: false,
    index: 'a0',
    strokeColor: '#ffffff',
    backgroundColor: '#f8fafc',
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    roundness: { type: 3 },
    customData: { section: 'hero' },
    link: undefined,
  };
  const roundtripped = JSON.parse(JSON.stringify(baseInMemory)) as Record<string, unknown>;
  assert.equal(
    computeNonSlimSketchElementSignature(baseInMemory),
    computeNonSlimSketchElementSignature(roundtripped),
    'JSON roundtrip omitting undefined keys must keep identical non-slim signature'
  );
  assert.equal(
    computeNonSlimSketchElementSignature(baseInMemory),
    computeNonSlimSketchElementSignature({ ...roundtripped, x: 420, y: 580, width: 320, version: 11 }),
    'pure geometry drag/resize must keep identical non-slim signature so slim patches remain active'
  );
  assert.notEqual(
    computeNonSlimSketchElementSignature(baseInMemory),
    computeNonSlimSketchElementSignature({ ...roundtripped, strokeColor: '#141413' }),
    'changing strokeColor must change non-slim signature so sender emits a full element immediately'
  );
  assert.notEqual(
    computeNonSlimSketchElementSignature(baseInMemory),
    computeNonSlimSketchElementSignature({ ...roundtripped, customData: { section: 'footer' } })
  );

  // 2. haveReconciledElementsChanged:
  //    - false when JSON-roundtripped echo matches local scene element (0 redundant updateScene redraws)
  //    - true when gesture-end full element arrives at IDENTICAL (version, versionNonce, x, y) after a __slim
  //      expansion onto stale styles (e.g. '#ffffff' -> '#141413') or updated width/points!
  assert.equal(
    haveReconciledElementsChanged([baseInMemory], [roundtripped]),
    false,
    'identical JSON-roundtripped element must not trigger redundant updateScene'
  );
  const slimPatchV11 = buildSlimSketchElementPatch({
    ...roundtripped,
    strokeColor: '#141413',
    backgroundColor: '#fef08a',
    x: 310,
    y: 410,
    version: 11,
    versionNonce: 777,
    updated: 1_700_000_200_000,
  });
  const localExpandedOnStaleStyle = expandIncomingSketchElementsAgainstLocal(
    [slimPatchV11],
    new Map([['card-style-1', roundtripped]])
  );
  assert.equal(localExpandedOnStaleStyle[0].strokeColor, '#ffffff');
  const authoritativeFullV11 = {
    ...roundtripped,
    strokeColor: '#141413',
    backgroundColor: '#fef08a',
    x: 310,
    y: 410,
    version: 11,
    versionNonce: 777,
    updated: 1_700_000_200_000,
  };
  assert.equal(
    haveReconciledElementsChanged(localExpandedOnStaleStyle, [authoritativeFullV11]),
    true,
    'haveReconciledElementsChanged MUST detect full style reconciliation at identical (version, versionNonce, x, y)'
  );
  assert.equal(
    haveReconciledElementsChanged(
      [authoritativeFullV11],
      [{ ...authoritativeFullV11, width: 480 }]
    ),
    true,
    'haveReconciledElementsChanged MUST detect width/height changes at identical (version, versionNonce, x, y)'
  );

  // 3. mergeCrdtSketchElementOrSlimPatch:
  //    Even when stale '#ffffff' > fresh '#141413' lexicographically, an authoritative full element at V11
  //    MUST deterministically & commutatively beat an expanded slim-derived V11 element in off-stage buckets!
  const slimDerivedV11 = mergeCrdtSketchElementOrSlimPatch(roundtripped as any, slimPatchV11 as any);
  assert.equal(isSlimSketchElementPatch(slimDerivedV11), false);
  assert.equal(slimDerivedV11.strokeColor, '#ffffff');
  const joinedForward = mergeCrdtSketchElementOrSlimPatch(
    slimDerivedV11,
    authoritativeFullV11 as any
  );
  const joinedReverse = mergeCrdtSketchElementOrSlimPatch(
    authoritativeFullV11 as any,
    slimDerivedV11
  );
  assert.deepEqual(joinedForward, joinedReverse, 'equal-clock full vs slim-derived join must be commutative');
  assert.equal(joinedForward.strokeColor, '#141413');
  assert.equal(joinedForward.backgroundColor, '#fef08a');
  assert.equal('__slim' in joinedForward, false);

  // 4. OpenDesignApp.tsx handleSaveSketch uses optimisticVersionActorFieldsRef.current so silent auth refreshes
  //    never invalidate React.memo(ProjectRightWorkspace) or React.memo(SketchCanvasHost)
  const openDesignAppSrc = await fs.readFile(
    path.join(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );
  const saveBlockStart = openDesignAppSrc.indexOf('const handleSaveSketch = useCallback(');
  assert.ok(saveBlockStart > 0);
  const saveBlock = openDesignAppSrc.slice(saveBlockStart, saveBlockStart + 2800);
  assert.match(saveBlock, /\.\.\.optimisticVersionActorFieldsRef\.current/);
  assert.doesNotMatch(saveBlock, /^\s*optimisticVersionActorFields,\s*$/m);

  // 5. P1.5 write-path guard: applyProjectPatch({ replaceSketchScene: true }) + saveProject + updateProjectAtomic
  //    MUST sanitize dirty legacy appState keys BEFORE populating normalizedProjectCache or persisting!
  const dirtyScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [{ id: 'r1', type: 'rectangle', x: 0, y: 0, width: 100, height: 60 }],
    appState: {
      viewBackgroundColor: '#ffffff',
      selectedElementIds: { r1: true },
      snapLines: [{ type: 'points', points: [[0, 0], [1, 1]] }],
      cursorButton: 'down',
      shouldCacheIgnoreZoom: true,
    },
    files: {},
  });
  const tmpRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p15-sanitize-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  process.env.HIDESIGN_DATA_DIR = tmpRepoDir;
  try {
    const repo = await import('../packages/db/src/repository.ts');
    const created = await repo.createNewProject('Dirty Replace Guard', '', { workspaceId: 'ws-p15' });
    const updated = await repo.updateProjectAtomic(created.id, 'ws-p15', (existing) =>
      applyProjectPatch(existing, {
        sketchSceneJson: dirtyScene,
        replaceSketchScene: true,
      })
    );
    assert.ok(updated);
    const parsedUpdated = JSON.parse(updated.sketchSceneJson) as { appState?: Record<string, unknown> };
    assert.equal('selectedElementIds' in (parsedUpdated.appState || {}), false);
    assert.equal('snapLines' in (parsedUpdated.appState || {}), false);
    assert.equal('cursorButton' in (parsedUpdated.appState || {}), false);
    assert.equal('shouldCacheIgnoreZoom' in (parsedUpdated.appState || {}), false);
    assert.equal(parsedUpdated.appState?.viewBackgroundColor, '#ffffff');

    const reloaded = await repo.getProjectById(created.id, 'ws-p15');
    assert.ok(reloaded);
    const parsedReloaded = JSON.parse(reloaded.sketchSceneJson) as { appState?: Record<string, unknown> };
    assert.equal('selectedElementIds' in (parsedReloaded.appState || {}), false);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpRepoDir, { recursive: true, force: true });
  }
});

test('P2.7 primeLiveSketchElementsCache and primeSanitizedSketchSceneFromMemory eliminate reverse JSON.parse on serialized scenes', () => {
  const scene = {
    elements: [
      {
        id: 'prime-rect-1',
        type: 'rectangle',
        x: 40,
        y: 60,
        width: 200,
        height: 120,
        strokeColor: '#141413',
        backgroundColor: '#dbeafe',
        fillStyle: 'solid',
        version: 4,
        versionNonce: 12345,
        isDeleted: false,
      },
      {
        id: 'prime-del-2',
        type: 'rectangle',
        x: 0,
        y: 0,
        width: 50,
        height: 50,
        isDeleted: true,
      },
    ],
    appState: {
      viewBackgroundColor: '#ffffff',
      selectedElementIds: { 'prime-rect-1': true },
    },
    files: {},
  };
  const serialized = serializeExcalidrawSketchScene(scene);
  primeLiveSketchElementsCache(serialized, scene.elements);
  primeSanitizedSketchSceneFromMemory(
    serialized,
    scene.elements,
    sanitizeExcalidrawAppState(scene.appState)
  );

  let parseCalls = 0;
  const origParse = JSON.parse;
  JSON.parse = ((text: string, ...rest: unknown[]) => {
    if (text === serialized) {
      parseCalls += 1;
    }
    return (origParse as (...args: unknown[]) => unknown)(text, ...rest);
  }) as typeof JSON.parse;

  try {
    const sanitized = sanitizeExcalidrawSceneJson(serialized);
    const rev = computeSketchContentRev(serialized);
    const count = countSemanticSketchElements(serialized);
    assert.equal(parseCalls, 0, 'primed scene JSON must not trigger reverse JSON.parse');
    assert.equal(sanitized.json, serialized);
    assert.equal(sanitized.changed, false);
    assert.equal(count, 1);
    assert.ok(rev.length > 0);
  } finally {
    JSON.parse = origParse;
  }
});



