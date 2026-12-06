import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  applyHorizontalInsetsToBounds,
  clampFloatingToolbarPosition,
  computeAnchoredPopoverPosition,
  computeFloatingTextLabelPosition,
  computeFramedStageHorizontalClearance,
  computePendingPinAnchor,
} from '../packages/open-design-kit/src/draw-overlay/geometry.ts';

function assertInsideBounds(
  pos: { left: number; top: number; maxWidth: number },
  popover: { width: number; height: number },
  bounds: { left: number; top: number; width: number; height: number },
  label: string
) {
  const effectiveW = Math.min(popover.width, pos.maxWidth);
  assert.ok(Number.isFinite(pos.left) && Number.isFinite(pos.top), `${label}: coordinates must be finite`);
  assert.ok(pos.left >= bounds.left, `${label}: left (${pos.left}) clipped past bounds.left (${bounds.left})`);
  assert.ok(
    pos.left + effectiveW <= bounds.left + bounds.width + 0.5,
    `${label}: right (${pos.left + effectiveW}) clipped past bounds.right (${bounds.left + bounds.width})`
  );
  assert.ok(pos.top >= bounds.top, `${label}: top (${pos.top}) clipped past bounds.top (${bounds.top})`);
  assert.ok(
    pos.top + popover.height <= bounds.top + bounds.height + 0.5 || popover.height > bounds.height,
    `${label}: bottom (${pos.top + popover.height}) clipped past bounds.bottom (${bounds.top + bounds.height})`
  );
}

test('Mobile 390px framed preview: pin composer & pin detail popovers float outward into stage margins without clipping', () => {
  const stage = { left: 0, top: 0, width: 1000, height: 720 };
  const mobileFrame = { left: 305, top: 0, width: 390, height: 720 };
  const composer = { width: 288, height: 168 };

  // Screenshot 1 scenario: clicking top-right <header> inside 390px mobile preview
  const topRight = computeAnchoredPopoverPosition({
    anchor: { x: mobileFrame.left + 390 * 0.85, y: 28, width: 20, height: 20 },
    popover: composer,
    bounds: stage,
    frame: mobileFrame,
    preferredPlacement: 'side',
    gap: 12,
    margin: 12,
  });
  assert.equal(topRight.placement, 'right', 'right-half mobile click should float outward into right stage gutter');
  assert.ok(
    topRight.left + composer.width > mobileFrame.left + mobileFrame.width,
    'popover should freely extend beyond 390px phone frame into right stage margin'
  );
  assertInsideBounds(topRight, composer, stage, 'mobile top-right composer');

  // Clicking left side of mobile frame should float outward into left stage gutter
  const topLeft = computeAnchoredPopoverPosition({
    anchor: { x: mobileFrame.left + 390 * 0.15, y: 72, width: 20, height: 20 },
    popover: composer,
    bounds: stage,
    frame: mobileFrame,
    preferredPlacement: 'side',
    gap: 12,
    margin: 12,
  });
  assert.equal(topLeft.placement, 'left', 'left-half mobile click should float outward into left stage gutter');
  assert.ok(topLeft.left < mobileFrame.left, 'popover should extend cleanly into left stage margin');
  assertInsideBounds(topLeft, composer, stage, 'mobile top-left composer');

  // Clicking bottom-right corner must clamp vertically without bottom clipping
  const bottomRight = computeAnchoredPopoverPosition({
    anchor: { x: mobileFrame.left + 390 * 0.9, y: 695, width: 20, height: 20 },
    popover: composer,
    bounds: stage,
    frame: mobileFrame,
    preferredPlacement: 'side',
    gap: 12,
    margin: 12,
  });
  assertInsideBounds(bottomRight, composer, stage, 'mobile bottom-right composer');
  assert.ok(bottomRight.top + composer.height <= stage.height - 12);

  // Sweep every horizontal position across 390px phone (including middle third [134..256] that previously clipped!)
  const detailCard = { width: 256, height: 200 };
  for (const relX of [16, 60, 140, 195, 250, 330, 374]) {
    const pos = computeAnchoredPopoverPosition({
      anchor: { x: mobileFrame.left + relX, y: 320, width: 24, height: 24 },
      popover: detailCard,
      bounds: stage,
      frame: mobileFrame,
      preferredPlacement: 'side',
      gap: 12,
      margin: 12,
    });
    assertInsideBounds(pos, detailCard, stage, `mobile pin detail at relX=${relX}`);
  }
});

test('Tablet 768px, docked sidebars, full-width desktop, and narrow 375px mobile browser clamp cleanly with zero clipping', () => {
  const composer = { width: 288, height: 168 };

  // Tablet 768px in 1040px stage: clicking far-right edge (insufficient right room) flips left
  const tabletStage = { left: 0, top: 0, width: 1040, height: 720 };
  const tabletFrame = { left: 136, top: 0, width: 768, height: 720 };
  const tabletFarRight = computeAnchoredPopoverPosition({
    anchor: { x: tabletFrame.left + 768 * 0.92, y: 180, width: 24, height: 24 },
    popover: composer,
    bounds: tabletStage,
    frame: tabletFrame,
    preferredPlacement: 'side',
  });
  assert.equal(tabletFarRight.placement, 'left');
  assertInsideBounds(tabletFarRight, composer, tabletStage, 'tablet far-right');

  // Tablet mid-right (plenty of right room) floats outward past right border
  const tabletMidRight = computeAnchoredPopoverPosition({
    anchor: { x: tabletFrame.left + 768 * 0.65, y: 180, width: 24, height: 24 },
    popover: composer,
    bounds: tabletStage,
    frame: tabletFrame,
    preferredPlacement: 'side',
  });
  assert.equal(tabletMidRight.placement, 'right');
  assertInsideBounds(tabletMidRight, composer, tabletStage, 'tablet mid-right');

  // Mobile frame squeezed by open sidebar (stage width 620, gutters 115px each): far-right click flips left
  const narrowDesktopStage = { left: 0, top: 0, width: 620, height: 720 };
  const narrowMobileFrame = { left: 115, top: 0, width: 390, height: 720 };
  const squeezedRight = computeAnchoredPopoverPosition({
    anchor: { x: narrowMobileFrame.left + 390 * 0.85, y: 200, width: 20, height: 20 },
    popover: composer,
    bounds: narrowDesktopStage,
    frame: narrowMobileFrame,
    preferredPlacement: 'side',
  });
  assert.equal(squeezedRight.placement, 'left');
  assertInsideBounds(squeezedRight, composer, narrowDesktopStage, 'squeezed mobile right');

  // Full-width desktop flips inward away from outer edges
  const desktopStage = { left: 0, top: 0, width: 1000, height: 720 };
  const desktopRight = computeAnchoredPopoverPosition({
    anchor: { x: 920, y: 200, width: 24, height: 24 },
    popover: composer,
    bounds: desktopStage,
    frame: desktopStage,
    preferredPlacement: 'side',
  });
  assert.equal(desktopRight.placement, 'left');
  assertInsideBounds(desktopRight, composer, desktopStage, 'desktop right edge');

  const desktopLeft = computeAnchoredPopoverPosition({
    anchor: { x: 60, y: 200, width: 24, height: 24 },
    popover: composer,
    bounds: desktopStage,
    frame: desktopStage,
    preferredPlacement: 'side',
  });
  assert.equal(desktopLeft.placement, 'right');
  assertInsideBounds(desktopLeft, composer, desktopStage, 'desktop left edge');

  // 375px mobile browser viewport: falls back to bottom/top without horizontal clipping
  const phoneStage = { left: 0, top: 0, width: 355, height: 560 };
  const phoneMid = computeAnchoredPopoverPosition({
    anchor: { x: 180, y: 160, width: 24, height: 24 },
    popover: composer,
    bounds: phoneStage,
    frame: phoneStage,
    preferredPlacement: 'side',
  });
  assert.equal(phoneMid.placement, 'bottom');
  assertInsideBounds(phoneMid, composer, phoneStage, '375px phone browser mid');

  const phoneBottom = computeAnchoredPopoverPosition({
    anchor: { x: 180, y: 490, width: 24, height: 24 },
    popover: composer,
    bounds: phoneStage,
    frame: phoneStage,
    preferredPlacement: 'side',
  });
  assert.equal(phoneBottom.placement, 'top');
  assertInsideBounds(phoneBottom, composer, phoneStage, '375px phone browser bottom');

  // Extreme degenerate bounds & NaN inputs remain finite and clamped
  const tiny = computeAnchoredPopoverPosition({
    anchor: { x: Number.NaN, y: Number.POSITIVE_INFINITY },
    popover: { width: 320, height: 240 },
    bounds: { left: 0, top: 0, width: 220, height: 180 },
    margin: Number.NaN,
    gap: -5,
  });
  assert.ok(Number.isFinite(tiny.left) && Number.isFinite(tiny.top));
  assert.ok(tiny.maxWidth <= 220 && tiny.maxWidth >= 1);
  assert.ok(tiny.left >= 0 && tiny.top >= 0);
});

test('Draw overlay inline text popover, text badges, and outer-stage toolbar drag never clip in mobile/tablet preview without top reservation', () => {
  const stage = { left: 0, top: 0, width: 1000, height: 720 };
  // Mobile 390px and Tablet 768px frames stay flush at top: 0 (no blank space reserved above device frame)
  const mobileFrame = { left: 305, top: 0, width: 390, height: 720 };
  const tabletFrame = { left: 116, top: 0, width: 768, height: 720 };

  // Inline text input (T tool) near right edge of 390px mobile frame floats cleanly into right stage margin
  const textPopover = { width: 252, height: 40 };
  const textNearRight = computeAnchoredPopoverPosition({
    anchor: { x: mobileFrame.left + 390 * 0.95, y: mobileFrame.top + 100, width: 10, height: 10 },
    popover: textPopover,
    bounds: stage,
    frame: mobileFrame,
    preferredPlacement: 'below',
    gap: 10,
    margin: 12,
  });
  assert.equal(textNearRight.placement, 'bottom');
  assert.ok(textNearRight.left + textPopover.width > mobileFrame.left + mobileFrame.width);
  assertInsideBounds(textNearRight, textPopover, stage, 'draw text popover near mobile right edge');

  // Inline text input near very top of flush (top: 0) mobile/tablet frame stays inside stage bounds
  const textNearTop = computeAnchoredPopoverPosition({
    anchor: { x: tabletFrame.left + 768 * 0.5, y: tabletFrame.top + 14, width: 10, height: 10 },
    popover: textPopover,
    bounds: stage,
    frame: tabletFrame,
    preferredPlacement: 'below',
    gap: 10,
    margin: 12,
  });
  assert.equal(textNearTop.placement, 'bottom');
  assertInsideBounds(textNearTop, textPopover, stage, 'draw text popover near flush tablet top edge');

  // Inline text input near bottom of frame flips above
  const textNearBottom = computeAnchoredPopoverPosition({
    anchor: { x: mobileFrame.left + 200, y: stage.height - 20, width: 10, height: 10 },
    popover: textPopover,
    bounds: stage,
    frame: mobileFrame,
    preferredPlacement: 'below',
    gap: 10,
    margin: 12,
  });
  assert.equal(textNearBottom.placement, 'top');
  assertInsideBounds(textNearBottom, textPopover, stage, 'draw text popover near bottom');

  // Placed text badge near right edge of 390px mobile frame floats into right margin (not clipped at 390px)
  const mobileLabel = computeFloatingTextLabelPosition({
    point: { x: 0.95, y: 0.2 },
    frame: mobileFrame,
    stage: { width: stage.width, height: stage.height },
    margin: 12,
  });
  assert.equal(mobileLabel.align, 'left');
  assert.ok((mobileLabel.left ?? 0) >= mobileFrame.left + 350);
  assert.ok(mobileLabel.maxWidth >= 200);

  // Placed text badge near right edge of full-width desktop flips right-aligned so it never clips
  const desktopLabel = computeFloatingTextLabelPosition({
    point: { x: 0.96, y: 0.2 },
    frame: stage,
    stage: { width: stage.width, height: stage.height },
    margin: 12,
  });
  assert.equal(desktopLabel.align, 'right');
  assert.ok((desktopLabel.right ?? 0) >= 12);

  // Draggable 672x44 single-row draw toolbar drags freely across full 1000x720 outer stage with consistent 12px margin
  const clampedTopOrigin = clampFloatingToolbarPosition({ x: 0, y: 0 }, { width: 1000, height: 720 }, { width: 672, height: 44 }, 12);
  const draggedLeft = clampFloatingToolbarPosition({ x: 20, y: 12 }, { width: 1000, height: 720 }, { width: 672, height: 44 }, 12);
  const draggedBottomRight = clampFloatingToolbarPosition({ x: 500, y: 660 }, { width: 1000, height: 720 }, { width: 672, height: 44 }, 12);
  assert.deepEqual(clampedTopOrigin, { x: 12, y: 12 });
  assert.deepEqual(draggedLeft, { x: 20, y: 12 });
  assert.deepEqual(draggedBottomRight, { x: 316, y: 660 });
});

test('Workspace, DrawOverlay, and Public Share page uphold unclipped floating stage contracts', async () => {
  const root = process.cwd();
  const [drawSrc, workspaceSrc, shareSrc] = await Promise.all([
    fs.readFile(path.join(root, 'packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/app/share/[slug]/page.tsx'), 'utf8'),
  ]);

  // PreviewDrawOverlay escapes narrow frames via floatingContainerRef + createPortal + FloatingStagePopover
  assert.match(drawSrc, /floatingContainerRef\?:/, 'PreviewDrawOverlay must accept floatingContainerRef');
  assert.match(drawSrc, /createPortal\(toolbarNode,\s*activeFloatingHost\)/, 'Draw toolbar must portal into floating stage');
  assert.match(drawSrc, /<FloatingStagePopover[\s\S]*dataPopoverKind="draw-text-input"/, 'Inline draw text popover must use FloatingStagePopover');
  assert.match(drawSrc, /data-hidesign-top-region="draw-overlay-toolbar"/, 'Toast layout top-region contract preserved');
  assert.match(drawSrc, /data-hidesign-floating-dragged=/, 'Draw toolbar must report dragged state for toast reclassification');
  assert.match(drawSrc, /data-draw-toolbar="true"/, 'Draw toolbar marker preserved');
  assert.match(drawSrc, /data-draw-toolbar-handle="true"/, 'Draw toolbar drag handle preserved');
  assert.ok(
    drawSrc.indexOf('data-draw-toolbar="true"') < drawSrc.indexOf('dataPopoverKind="draw-text-input"'),
    'Floating draw toolbar must mount before inline text input popover so top-edge text input paints above the toolbar'
  );
  assert.match(
    drawSrc,
    /handleToolbarPointerDown[\s\S]*?e\.preventDefault\(\)/,
    'Toolbar drag start must prevent default native text selection'
  );
  assert.match(
    drawSrc,
    /prev && prev\.x === nextPos\.x && prev\.y === nextPos\.y \? prev : nextPos/,
    'Toolbar drag updates must deduplicate identical coordinates across capture + bubble pointer listeners'
  );

  // ProjectRightWorkspace mounts floating tools & pin popovers in outer stage outside overflow-hidden device frame
  assert.match(workspaceSrc, /floatingContainerRef=\{previewStageRef\}/, 'Workspace must pass outer stage ref to PreviewDrawOverlay');
  assert.doesNotMatch(
    workspaceSrc,
    /reserveFramedDrawTop/,
    'Workspace must NOT reserve top blank space above mobile/tablet frames when opening draw overlay'
  );
  const stageWrapperMatch = workspaceSrc.match(/data-prototype-stage="true"[\s\S]*?data-prototype-frame=/);
  assert.ok(stageWrapperMatch, 'Workspace must define data-prototype-stage wrapper around device frame');
  assert.doesNotMatch(
    stageWrapperMatch[0],
    /paddingTop/,
    'Prototype stage wrapper must never inject paddingTop above mobile/tablet device frames'
  );
  const drawOverlayUsageMatch = workspaceSrc.match(/<PreviewDrawOverlay[\s\S]*?<\/PreviewDrawOverlay>/);
  assert.ok(drawOverlayUsageMatch, 'Workspace must render PreviewDrawOverlay');
  assert.doesNotMatch(
    drawOverlayUsageMatch[0],
    /onToolbarHeightChange|toolbarDefaultTop|toolbarDragMargin/,
    'Workspace should rely on consistent default floating toolbar inset without top-clearance height coupling'
  );
  assert.match(
    workspaceSrc,
    /const effectiveFrameWidthClass = isDeviceFramedView \? frameWidthClass : 'max-w-full'/,
    'Code editor & spec inspector must stay full-width even when mobile preview is selected'
  );
  assert.match(workspaceSrc, /dataPopoverKind="pin-detail"/, 'Active pin detail must float via FloatingStagePopover');
  assert.match(workspaceSrc, /dataPopoverKind="pin-composer"/, 'Pending pin composer must float via FloatingStagePopover');

  // Public Share page also floats guest pin detail & composer outside overflow-hidden device frame
  assert.match(shareSrc, /data-share-stage="true"/, 'Share page must provide outer stage container');
  assert.match(shareSrc, /dataPopoverKind="share-pin-detail"/, 'Share pin detail must float via FloatingStagePopover');
  assert.match(shareSrc, /dataPopoverKind="share-pin-composer"/, 'Share pin composer must float via FloatingStagePopover');
  assert.match(shareSrc, /computePendingPinAnchor\(/, 'Share page pending pin must live-track iframe scroll');

  // Review regression contracts: < xl overlay drawers, editMode pin isolation, window drag fallback, & live scroll clickOffset
  const [manualEditSrc, injectSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/src/components/od/ManualEditPanel.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/edit-mode/inject.ts'), 'utf8'),
  ]);
  assert.match(workspaceSrc, /data-workspace-drawer="left"/, 'File explorer drawer must expose left drawer marker');
  assert.match(workspaceSrc, /data-workspace-drawer="right"/, 'Tweaks drawer must expose right drawer marker');
  assert.match(manualEditSrc, /data-workspace-drawer="right"/, 'ManualEditPanel must expose right drawer marker');
  assert.match(workspaceSrc, /useOverlayDrawerInsets\(/, 'Workspace must measure active < xl overlay side drawers');
  assert.match(workspaceSrc, /computeFramedStageHorizontalClearance\(/, 'Workspace must shift mobile frame clear of overlay drawers when room permits');
  assert.match(workspaceSrc, /safeInsets=\{overlayDrawerInsets\}/, 'Floating popovers and draw overlay must receive drawer safeInsets');
  assert.match(workspaceSrc, /showPins && !drawOverlayOpen && !editMode/, 'Direct edit mode must hide comment pins and floating pin popovers');
  assert.match(workspaceSrc, /computePendingPinAnchor\(/, 'Workspace pending pin must live-track iframe scroll and viewport reflow');
  assert.match(drawSrc, /window\.addEventListener\('pointermove'/, 'Draw toolbar drag must include window pointermove fallback');
  assert.match(injectSrc, /clickOffset:/, 'Iframe comment picker must report relative clickOffset for live scroll tracking');
});

test('Overlay side drawers (< xl safeInsets), framed horizontal clearance, and live pendingPin scroll tracking', () => {
  // 1. 1150px laptop right workspace (~730px): left file drawer (224px) open + mobile 390px phone
  const stage730 = { left: 0, top: 0, width: 730, height: 600 };
  const leftDrawer = { left: 224, right: 0 };
  const mobileClearanceLeft = computeFramedStageHorizontalClearance(730, 390, leftDrawer);
  assert.deepEqual(mobileClearanceLeft, { paddingLeft: 224, paddingRight: 0 });
  // Mobile frame now centers in unobstructed [224..730] => left = 224 + (506 - 390) / 2 = 282
  const shiftedMobileFrame = { left: 282, top: 0, width: 390, height: 600 };
  const composerLeftClick = computeAnchoredPopoverPosition({
    anchor: { x: shiftedMobileFrame.left + 60, y: 120, width: 20, height: 20 },
    popover: { width: 234, height: 132 },
    bounds: stage730,
    frame: shiftedMobileFrame,
    safeInsets: leftDrawer,
    preferredPlacement: 'side',
  });
  assert.equal(composerLeftClick.placement, 'right', 'must flip away from occupied left file drawer');
  assert.ok(composerLeftClick.left >= leftDrawer.left + 12, 'composer must stay clear of left file drawer');
  assert.ok(composerLeftClick.left + 234 <= stage730.width - 12);

  // 2. 1150px laptop right workspace (~730px): right Tweaks drawer (252px) open + mobile 390px phone
  const rightDrawer = { left: 0, right: 252 };
  const mobileClearanceRight = computeFramedStageHorizontalClearance(730, 390, rightDrawer);
  assert.deepEqual(mobileClearanceRight, { paddingLeft: 0, paddingRight: 252 });
  const shiftedFrameRight = { left: 44, top: 0, width: 390, height: 600 };
  const pinDetailRightClick = computeAnchoredPopoverPosition({
    anchor: { x: shiftedFrameRight.left + 370, y: 80, width: 24, height: 24 },
    popover: { width: 208, height: 140 },
    bounds: stage730,
    frame: shiftedFrameRight,
    safeInsets: rightDrawer,
    preferredPlacement: 'side',
  });
  assert.equal(pinDetailRightClick.placement, 'left', 'must flip left away from right tweaks drawer');
  assert.ok(pinDetailRightClick.left + 208 <= stage730.width - rightDrawer.right - 12);

  // 3. Narrow stage (470px) with 276px ManualEditPanel: must NOT shrink mobile 390px phone
  const tightClearance = computeFramedStageHorizontalClearance(470, 390, { left: 0, right: 276 });
  assert.deepEqual(tightClearance, { paddingLeft: 0, paddingRight: 0 });

  // 4. Degenerate micro-stage with both drawers open scales insets safely without collapsing
  const microBounds = applyHorizontalInsetsToBounds(
    { left: 0, top: 0, width: 400, height: 600 },
    { left: 224, right: 252 },
    220
  );
  assert.ok(microBounds.width >= 220 && microBounds.left >= 0 && microBounds.left + microBounds.width <= 400);

  // 5. Draw toolbar clamp and text labels respect overlay drawer safeInsets with default 12px margin
  const clampedTb = clampFloatingToolbarPosition(
    { x: 10, y: 4 },
    { width: 730, height: 600 },
    { width: 482, height: 37 },
    12,
    leftDrawer
  );
  assert.ok(clampedTb.x >= leftDrawer.left + 12, 'dragged toolbar must stay clear of left file drawer');
  assert.ok(clampedTb.x + 482 <= 730 - 12);
  assert.equal(clampedTb.y, 12, 'dragged toolbar clamps cleanly to 12px top margin');

  const labelWithLeftDrawer = computeFloatingTextLabelPosition({
    point: { x: 0.05, y: 0.3 },
    frame: shiftedMobileFrame,
    stage: { width: 730, height: 600 },
    safeInsets: leftDrawer,
    margin: 12,
  });
  assert.equal(labelWithLeftDrawer.align, 'left');
  assert.ok((labelWithLeftDrawer.left ?? 0) >= leftDrawer.left + 12);

  // 6. Live scroll & responsive viewport tracking for pendingPin
  const scrolled = computePendingPinAnchor({
    xPct: 36,
    yPct: 40,
    clickOffset: { rx: 0.25, ry: 0.5 },
    liveRect: { x: 24, y: 120, width: 342, height: 342 },
    frameSize: { width: 390, height: 690 },
  });
  assert.equal(scrolled.liveTracked, true);
  assert.equal(scrolled.offscreen, false);
  assert.equal(scrolled.x, Math.round(24 + 342 * 0.25));
  assert.equal(scrolled.y, Math.round(120 + 342 * 0.5));

  // Element scrolled above top viewport -> offscreen true and clamped cleanly at y=16
  const scrolledOff = computePendingPinAnchor({
    xPct: 36,
    yPct: 40,
    clickOffset: { rx: 0.5, ry: 0.1 },
    liveRect: { x: 24, y: -120, width: 342, height: 60 },
    frameSize: { width: 390, height: 690 },
  });
  assert.equal(scrolledOff.liveTracked, true);
  assert.equal(scrolledOff.offscreen, true);
  assert.equal(scrolledOff.y, 16);

  // Missing liveRect falls back cleanly to percentage
  const fallback = computePendingPinAnchor({
    xPct: 80,
    yPct: 25,
    liveRect: null,
    frameSize: { width: 390, height: 600 },
  });
  assert.equal(fallback.liveTracked, false);
  assert.equal(fallback.leftStyle, '80%');
  assert.equal(fallback.topStyle, '25%');
});

test('FloatingStagePopover and PreviewDrawOverlay render cleanly in SSR with expected floating coordinates and data attributes', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { FloatingStagePopover, PreviewDrawOverlay } = await import(
    '../packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay.tsx'
  );

  // Mobile 390px frame inside 1000x720 stage: right-side pin composer floats rightward past phone border
  const popoverHtml = renderToStaticMarkup(
    React.createElement(
      FloatingStagePopover,
      {
        anchor: { x: 305 + 390 * 0.85, y: 28, width: 20, height: 20 },
        stageSize: { width: 1000, height: 720 },
        frameOffset: { left: 305, top: 0, width: 390, height: 720 },
        estimatedWidth: 288,
        estimatedHeight: 168,
        preferredPlacement: 'side',
        ready: true,
        dataPopoverKind: 'pin-composer',
        className: 'w-72',
      },
      React.createElement('div', null, '保存图钉')
    )
  );
  assert.match(popoverHtml, /data-floating-popover="pin-composer"/);
  assert.match(popoverHtml, /data-floating-placement="right"/);
  assert.match(popoverHtml, /visibility:visible/);
  assert.match(popoverHtml, /保存图钉/);

  // PreviewDrawOverlay renders active toolbar safely without browser globals (SSR fallback) with default 12px inset
  const drawHtml = renderToStaticMarkup(
    React.createElement(
      PreviewDrawOverlay,
      {
        active: true,
        onClose: () => undefined,
        onSubmitAnnotation: () => undefined,
      },
      React.createElement('div', null, 'iframe-host')
    )
  );
  assert.match(drawHtml, /data-draw-toolbar="true"/);
  assert.match(drawHtml, /data-hidesign-top-region="draw-overlay-toolbar"/);
  assert.match(drawHtml, /top:12px/);
  assert.match(drawHtml, /发送修改/);
});
