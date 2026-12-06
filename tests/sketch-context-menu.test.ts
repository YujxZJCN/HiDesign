import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  PRIMARY_MOUSE_BUTTON,
  SECONDARY_MOUSE_BUTTON,
  blockSketchContextMenuEvent,
  blockSketchSecondaryButtonEvent,
  createSketchRightClickController,
  isMacPlatform,
  shouldBlockSketchRightClickEvent,
  type SketchBlockableEvent,
} from '../packages/open-design-kit/src/sketch/sketch-right-click.ts';
import * as sketchViewportExports from '../packages/open-design-kit/src/sketch/sketch-viewport.ts';

function createMockEvent(
  overrides: Partial<
    Pick<
      SketchBlockableEvent,
      'type' | 'button' | 'buttons' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'pointerId' | 'pointerType'
    >
  > = {}
): SketchBlockableEvent & { prevented: number; stopped: number; stoppedImmediate: number } {
  const event = {
    ...overrides,
    prevented: 0,
    stopped: 0,
    stoppedImmediate: 0,
    preventDefault() {
      event.prevented += 1;
    },
    stopPropagation() {
      event.stopped += 1;
    },
    stopImmediatePropagation() {
      event.stoppedImmediate += 1;
    },
  };
  return event;
}

test('isMacPlatform and shouldBlockSketchRightClickEvent distinguish right-click, macOS Ctrl+Click, and normal controls', () => {
  assert.equal(PRIMARY_MOUSE_BUTTON, 0);
  assert.equal(SECONDARY_MOUSE_BUTTON, 2);

  // Platform detection
  assert.equal(isMacPlatform({ platform: 'MacIntel' }), true);
  assert.equal(isMacPlatform({ userAgentData: { platform: 'macOS' } }), true);
  assert.equal(isMacPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }), true);
  assert.equal(isMacPlatform({ platform: 'iPad' }), true);
  assert.equal(isMacPlatform({ platform: 'Win32' }), false);
  assert.equal(isMacPlatform({ platform: 'Linux x86_64' }), false);
  assert.equal(isMacPlatform(null), false);

  // All contextmenu triggers are blocked regardless of button or platform
  for (const button of [2, 0, -1, undefined]) {
    assert.equal(shouldBlockSketchRightClickEvent({ type: 'contextmenu', button }, { isMac: false }), true);
    assert.equal(shouldBlockSketchRightClickEvent({ type: 'contextmenu', button }, { isMac: true }), true);
  }
  assert.equal(shouldBlockSketchRightClickEvent({ type: 'CONTEXTMENU', button: 0 }), true);

  // Secondary mouse/pointer button (right button = 2) is blocked across down/up/auxclick
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick']) {
    assert.equal(
      shouldBlockSketchRightClickEvent({ type, button: 2 }, { isMac: false }),
      true,
      `expected ${type} with button=2 to be blocked`
    );
  }

  // pointermove / mousemove / wheel NEVER blocked even when button===2 (e.g. chorded drag move)
  for (const type of ['pointermove', 'mousemove', 'wheel']) {
    for (const button of [-1, 0, 1, 2, 5]) {
      assert.equal(
        shouldBlockSketchRightClickEvent({ type, button, ctrlKey: true }, { isMac: true }),
        false,
        `expected ${type} with button=${button} to pass through`
      );
    }
  }

  // macOS Ctrl+Primary-Click is blocked on pointerdown/mousedown (OS right-click alias), while
  // macOS Cmd+Click, touch, and Windows/Linux Ctrl+Click pass through cleanly.
  assert.equal(
    shouldBlockSketchRightClickEvent({ type: 'pointerdown', button: 0, ctrlKey: true, pointerType: 'mouse' }, { isMac: true }),
    true
  );
  assert.equal(
    shouldBlockSketchRightClickEvent({ type: 'mousedown', button: 0, ctrlKey: true }, { isMac: true }),
    true
  );
  assert.equal(
    shouldBlockSketchRightClickEvent({ type: 'pointerdown', button: 0, ctrlKey: true, metaKey: true }, { isMac: true }),
    false
  );
  assert.equal(
    shouldBlockSketchRightClickEvent({ type: 'pointerdown', button: 0, metaKey: true }, { isMac: true }),
    false
  );
  assert.equal(
    shouldBlockSketchRightClickEvent({ type: 'pointerdown', button: 0, ctrlKey: true, pointerType: 'touch' }, { isMac: true }),
    false
  );
  assert.equal(
    shouldBlockSketchRightClickEvent({ type: 'pointerdown', button: 0, ctrlKey: true }, { isMac: false }),
    false
  );
  assert.equal(
    shouldBlockSketchRightClickEvent({ type: 'pointerup', button: 0, ctrlKey: true }, { isMac: true }),
    false
  );

  // Primary left-click (0), middle-click pan (1), side buttons (3, 4), stylus eraser (5), hover (-1) pass through
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick']) {
    for (const button of [-1, 0, 1, 3, 4, 5]) {
      assert.equal(
        shouldBlockSketchRightClickEvent({ type, button }, { isMac: true }),
        false,
        `expected ${type} with button=${button} to pass through`
      );
    }
  }

  // Nullish / empty inputs fail safely without throwing
  assert.equal(shouldBlockSketchRightClickEvent(null), false);
  assert.equal(shouldBlockSketchRightClickEvent(undefined), false);
  assert.equal(shouldBlockSketchRightClickEvent({}), false);
});

test('blockSketchContextMenuEvent and blockSketchSecondaryButtonEvent support normal and immediate propagation stopping', () => {
  for (const button of [2, 0, -1, undefined]) {
    const ev = createMockEvent({ type: 'contextmenu', button });
    assert.equal(blockSketchContextMenuEvent(ev), true);
    assert.equal(ev.prevented, 1);
    assert.equal(ev.stopped, 1);
    assert.equal(ev.stoppedImmediate, 0);
  }
  const immCtx = createMockEvent({ type: 'contextmenu', button: 2 });
  assert.equal(blockSketchContextMenuEvent(immCtx, { stopImmediate: true }), true);
  assert.equal(immCtx.stoppedImmediate, 1);
  assert.equal(blockSketchContextMenuEvent(null), false);

  const rightDown = createMockEvent({ type: 'pointerdown', button: 2 });
  assert.equal(blockSketchSecondaryButtonEvent(rightDown, { stopImmediate: true }), true);
  assert.equal(rightDown.prevented, 1);
  assert.equal(rightDown.stopped, 1);
  assert.equal(rightDown.stoppedImmediate, 1);

  const leftDown = createMockEvent({ type: 'pointerdown', button: 0 });
  assert.equal(blockSketchSecondaryButtonEvent(leftDown), false);
  assert.equal(leftDown.prevented, 0);
  assert.equal(leftDown.stopped, 0);

  // Reverted context-menu clamping helper is no longer exported from sketch-viewport
  assert.equal('computeClampedContextMenuLayout' in sketchViewportExports, false);
});

test('createSketchRightClickController blocks pure right-clicks and macOS Ctrl+Click while preserving chorded drags and cross-boundary releases', () => {
  // 1. Pure right-click sequence is blocked end-to-end (including stopImmediatePropagation)
  const ctrl = createSketchRightClickController({ isMac: false });
  const rDown = createMockEvent({ type: 'pointerdown', button: 2, pointerId: 1 });
  const rMouseDown = createMockEvent({ type: 'mousedown', button: 2 });
  const rCtx = createMockEvent({ type: 'contextmenu', button: 2 });
  const rUp = createMockEvent({ type: 'pointerup', button: 2, pointerId: 1 });
  const rMouseUp = createMockEvent({ type: 'mouseup', button: 2 });
  const rAux = createMockEvent({ type: 'auxclick', button: 2 });

  assert.equal(ctrl.handlePointerDown(rDown, { stopImmediate: true }), true);
  assert.equal(rDown.stoppedImmediate, 1);
  assert.equal(ctrl.handleMouseDown(rMouseDown, { stopImmediate: true }), true);
  assert.equal(ctrl.handleContextMenu(rCtx, { stopImmediate: true }), true);
  assert.equal(ctrl.handlePointerUp(rUp, { stopImmediate: true }), true);
  assert.equal(ctrl.handleMouseUp(rMouseUp, { stopImmediate: true }), true);
  assert.equal(ctrl.handleAuxClick(rAux, { stopImmediate: true }), true);
  assert.equal(rUp.prevented, 1);
  assert.equal(rUp.stoppedImmediate, 1);

  // 2. Chorded drag: Left down (button=0, id=1) -> Right down (mousedown=2) -> Left up -> Right up (pointerup button=2, id=1)!
  // The sole pointerup has button===2, and MUST pass through so Excalidraw finishes the drag cleanly.
  const cLeftPtrDown = createMockEvent({ type: 'pointerdown', button: 0, pointerId: 1 });
  const cLeftMouseDown = createMockEvent({ type: 'mousedown', button: 0 });
  const cRightMouseDown = createMockEvent({ type: 'mousedown', button: 2 });
  const cLeftMouseUp = createMockEvent({ type: 'mouseup', button: 0 });
  const cChordPtrUp = createMockEvent({ type: 'pointerup', button: 2, pointerId: 1 });
  const cRightMouseUp = createMockEvent({ type: 'mouseup', button: 2 });
  const cChordCtx = createMockEvent({ type: 'contextmenu', button: 2 });

  assert.equal(ctrl.handlePointerDown(cLeftPtrDown, { stopImmediate: true }), false);
  assert.equal(ctrl.handleMouseDown(cLeftMouseDown, { stopImmediate: true }), false);
  assert.equal(ctrl.handleMouseDown(cRightMouseDown, { stopImmediate: true }), true);
  assert.equal(ctrl.handleMouseUp(cLeftMouseUp, { stopImmediate: true }), false);
  assert.equal(
    ctrl.handlePointerUp(cChordPtrUp, { stopImmediate: true }),
    false,
    'chorded drag pointerup (button=2 for primary-initiated pointerId) must NOT be blocked'
  );
  assert.equal(cChordPtrUp.prevented, 0);
  assert.equal(cChordPtrUp.stopped, 0);
  assert.equal(ctrl.handleMouseUp(cRightMouseUp, { stopImmediate: true }), true);
  assert.equal(ctrl.handleContextMenu(cChordCtx, { stopImmediate: true }), true);

  // 3. Reverse chord: Right down (id=2) -> Left down -> Right up -> Left up (pointerup button=0, id=2)
  // Because pointerId=2 was initiated by blocked right-click, its closing pointerup is cleanly discarded.
  const revRightDown = createMockEvent({ type: 'pointerdown', button: 2, pointerId: 2 });
  const revLeftUp = createMockEvent({ type: 'pointerup', button: 0, pointerId: 2 });
  const nextLeftDown = createMockEvent({ type: 'pointerdown', button: 0, pointerId: 2 });
  const nextLeftUp = createMockEvent({ type: 'pointerup', button: 0, pointerId: 2 });
  assert.equal(ctrl.handlePointerDown(revRightDown), true);
  assert.equal(ctrl.handlePointerUp(revLeftUp), true);
  assert.equal(ctrl.handlePointerDown(nextLeftDown), false);
  assert.equal(ctrl.handlePointerUp(nextLeftUp), false);

  // 4. Right-click started OUTSIDE canvas and released INSIDE is not swallowed on pointerup
  const outsideRightUp = createMockEvent({ type: 'pointerup', button: 2, pointerId: 99 });
  assert.equal(ctrl.handlePointerUp(outsideRightUp), false);

  // 5. Right-click started INSIDE and released OUTSIDE cleans up via releaseTrackedPointer / reset
  const crossDown = createMockEvent({ type: 'pointerdown', button: 2, pointerId: 7 });
  assert.equal(ctrl.handlePointerDown(crossDown), true);
  ctrl.releaseTrackedPointer(7);
  const laterUp = createMockEvent({ type: 'pointerup', button: 0, pointerId: 7 });
  assert.equal(ctrl.handlePointerUp(laterUp), false);

  // 6. pointercancel cleans up tracked secondary pointer
  const cancelDown = createMockEvent({ type: 'pointerdown', button: 2, pointerId: 8 });
  const cancelEv = createMockEvent({ type: 'pointercancel', button: 0, pointerId: 8 });
  assert.equal(ctrl.handlePointerDown(cancelDown), true);
  assert.equal(ctrl.handlePointerCancel(cancelEv), true);
  assert.equal(ctrl.handlePointerUp(createMockEvent({ type: 'pointerup', button: 0, pointerId: 8 })), false);

  // 7. Middle-click auxclick (button=1) passes through; secondary auxclick (button=2) is blocked
  assert.equal(ctrl.handleAuxClick(createMockEvent({ type: 'auxclick', button: 1 })), false);
  assert.equal(ctrl.handleAuxClick(createMockEvent({ type: 'auxclick', button: 2 })), true);

  // 8. macOS Ctrl+Click blocked end-to-end even if Ctrl key is released before pointerup/mouseup
  const macCtrl = createSketchRightClickController({ isMac: true });
  const macCtrlPtrDown = createMockEvent({ type: 'pointerdown', button: 0, ctrlKey: true, pointerType: 'mouse', pointerId: 3 });
  const macCtrlMouseDown = createMockEvent({ type: 'mousedown', button: 0, ctrlKey: true });
  const macCtrlPtrUpNoCtrl = createMockEvent({ type: 'pointerup', button: 0, ctrlKey: false, pointerType: 'mouse', pointerId: 3 });
  const macCtrlMouseUpNoCtrl = createMockEvent({ type: 'mouseup', button: 0, ctrlKey: false });
  assert.equal(macCtrl.handlePointerDown(macCtrlPtrDown, { stopImmediate: true }), true);
  assert.equal(macCtrl.handleMouseDown(macCtrlMouseDown, { stopImmediate: true }), true);
  assert.equal(macCtrl.handlePointerUp(macCtrlPtrUpNoCtrl, { stopImmediate: true }), true);
  assert.equal(macCtrl.handleMouseUp(macCtrlMouseUpNoCtrl, { stopImmediate: true }), true);

  // macOS Cmd+Click passes through untouched
  const macCmdDown = createMockEvent({ type: 'pointerdown', button: 0, metaKey: true, pointerId: 4 });
  const macCmdUp = createMockEvent({ type: 'pointerup', button: 0, metaKey: true, pointerId: 4 });
  assert.equal(macCtrl.handlePointerDown(macCmdDown), false);
  assert.equal(macCtrl.handlePointerUp(macCmdUp), false);

  // Normal left drag on macOS where user presses Ctrl mid-drag still delivers pointerup cleanly
  const macDragDown = createMockEvent({ type: 'pointerdown', button: 0, ctrlKey: false, pointerId: 5 });
  const macDragUpWithCtrl = createMockEvent({ type: 'pointerup', button: 0, ctrlKey: true, pointerId: 5 });
  assert.equal(macCtrl.handlePointerDown(macDragDown), false);
  assert.equal(macCtrl.handlePointerUp(macDragUpWithCtrl), false);
});

test('HiDesignSketchCanvas, sketch-viewport.ts, and globals.css wire window+React capture suppression and remove unneeded clamping code', async () => {
  const root = process.cwd();
  const [canvasSrc, viewportSrc, cssSrc, kitIndexSrc, sketchIndexSrc] = await Promise.all([
    fs.readFile(
      path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
      'utf8'
    ),
    fs.readFile(
      path.join(root, 'packages/open-design-kit/src/sketch/sketch-viewport.ts'),
      'utf8'
    ),
    fs.readFile(path.join(root, 'apps/web/app/globals.css'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/index.ts'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/index.ts'), 'utf8'),
  ]);

  assert.match(kitIndexSrc, /export \* from '\.\/sketch\/sketch-right-click';/);
  assert.match(sketchIndexSrc, /export \* from '\.\/sketch\/sketch-right-click';|export \* from '\.\/sketch-right-click';/);

  // Window capture listeners registered on mount with stopImmediatePropagation (beating textWysiwyg's lazy window capture)
  assert.match(canvasSrc, /createSketchRightClickController\(\)/);
  assert.match(canvasSrc, /window\.addEventListener\('contextmenu',\s*onWindowContextMenuCapture,\s*true\)/);
  assert.match(canvasSrc, /window\.addEventListener\('pointerdown',\s*onWindowPointerDownCapture,\s*true\)/);
  assert.match(canvasSrc, /window\.addEventListener\('pointerup',\s*onWindowPointerUpCapture,\s*true\)/);
  assert.match(canvasSrc, /window\.addEventListener\('pointercancel',\s*onWindowPointerCancelCapture,\s*true\)/);
  assert.match(canvasSrc, /window\.addEventListener\('mousedown',\s*onWindowMouseDownCapture,\s*true\)/);
  assert.match(canvasSrc, /window\.addEventListener\('mouseup',\s*onWindowMouseUpCapture,\s*true\)/);
  assert.match(canvasSrc, /window\.addEventListener\('auxclick',\s*onWindowAuxClickCapture,\s*true\)/);
  assert.match(canvasSrc, /window\.addEventListener\('blur',\s*onWindowBlur\)/);
  assert.match(canvasSrc, /stopImmediate:\s*true/);
  assert.match(canvasSrc, /root\.contains\(target\)/);

  // React capture handlers wired on HiDesignSketchCanvas root (covers React Portals such as Excalidraw modals)
  assert.match(canvasSrc, /ref=\{sketchRootRef\}/);
  assert.match(canvasSrc, /onContextMenuCapture=\{handleSketchContextMenuCapture\}/);
  assert.match(canvasSrc, /onPointerDownCapture=\{handleSketchPointerDownCapture\}/);
  assert.match(canvasSrc, /onPointerUpCapture=\{handleSketchPointerUpCapture\}/);
  assert.match(canvasSrc, /onPointerCancelCapture=\{handleSketchPointerCancelCapture\}/);
  assert.match(canvasSrc, /onMouseDownCapture=\{handleSketchMouseDownCapture\}/);
  assert.match(canvasSrc, /onMouseUpCapture=\{handleSketchMouseUpCapture\}/);
  assert.match(canvasSrc, /onAuxClickCapture=\{handleSketchAuxClickCapture\}/);

  // Touch long-press safeguard clears appState.contextMenu BEFORE both sceneNonce and signature early returns in handleChange
  const handleChangeStart = canvasSrc.indexOf('const handleChange = useCallback(');
  assert.ok(handleChangeStart !== -1, 'handleChange must exist');
  const handleChangeBody = canvasSrc.slice(handleChangeStart, handleChangeStart + 3200);
  const clearCtxIdx = handleChangeBody.indexOf('if (appState.contextMenu)');
  const nonceReturnIdx = handleChangeBody.indexOf('currentSceneNonce === lastSceneNonceRef.current');
  const sigReturnIdx = handleChangeBody.indexOf('if (signature === lastSignatureRef.current) return;');
  assert.ok(
    clearCtxIdx !== -1 &&
      nonceReturnIdx !== -1 &&
      sigReturnIdx !== -1 &&
      clearCtxIdx < nonceReturnIdx &&
      clearCtxIdx < sigReturnIdx,
    'appState.contextMenu guard must run before both sceneNonce and signature equality early returns'
  );
  assert.match(
    handleChangeBody,
    /appState:\s*\{\s*contextMenu:\s*null\s*\},\s*\n\s*captureUpdate:\s*CaptureUpdateAction\.NEVER/
  );

  // Keeps overflow-clip and isolate contracts to block any focus-triggered container scrolling
  assert.match(
    canvasSrc,
    /className="relative isolate flex h-full w-full flex-col overflow-clip/,
    'HiDesignSketchCanvas root must keep isolate and overflow-clip'
  );
  assert.match(
    canvasSrc,
    /ref=\{canvasHostRef\}\s*\n\s*className="relative flex-1 min-h-\[300px\] overflow-clip"/,
    'canvasHostRef wrapper must keep overflow-clip'
  );

  // Reverted popover clamping code is cleanly removed from both HiDesignSketchCanvas and sketch-viewport
  assert.doesNotMatch(canvasSrc, /computeClampedContextMenuLayout/);
  assert.doesNotMatch(canvasSrc, /popoverStyleObserver/);
  assert.doesNotMatch(canvasSrc, /findContextMenuPopover/);
  assert.doesNotMatch(viewportSrc, /computeClampedContextMenuLayout/);
  assert.doesNotMatch(viewportSrc, /SketchContextMenuLayout/);

  // globals.css enforces overflow: clip on .excalidraw.excalidraw-container and hides .context-menu
  assert.match(
    cssSrc,
    /\.excalidraw\.excalidraw-container\s*\{[\s\S]*?overflow:\s*clip;/,
    'globals.css must keep overflow: clip on .excalidraw.excalidraw-container'
  );
  assert.match(
    cssSrc,
    /\.excalidraw\s+\.popover:has\(>\s*\.context-menu\),\s*\n\.excalidraw\s+\.context-menu\s*\{[\s\S]*?display:\s*none;/,
    'globals.css must hide Excalidraw context-menu popovers as defense-in-depth'
  );
});
