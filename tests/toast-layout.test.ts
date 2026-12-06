import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  classifyDraggableToastRegion,
  computeToastLayout,
  type ViewportRect,
} from '../apps/web/src/lib/toastLayout';

function rect(left: number, top: number, width: number, height: number): ViewportRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

function toastBox(
  layout: ReturnType<typeof computeToastLayout>,
  viewportHeight: number,
  toastHeight = 40
) {
  const center = layout.left + layout.width / 2;
  const pillWidth = layout.maxWidth;
  return {
    left: center - pillWidth / 2,
    right: center + pillWidth / 2,
    top: viewportHeight - layout.bottom - toastHeight,
    bottom: viewportHeight - layout.bottom,
  };
}

test('Desktop Stage 1 (1 想法): toast centers in right workspace and clears single-row & wrapped docked action bars', () => {
  const vw = 1280;
  const vh = 800;
  const rightPane = rect(413, 42, 867, 758);
  const chatComposer = rect(0, 680, 410, 120);
  const topRegions = [rect(0, 0, 1280, 42), rect(413, 42, 867, 40)];

  // Single-row Idea bottom action bar (52px tall)
  const singleRowDock = rect(413, 748, 867, 52);
  const single = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: rightPane,
    bottomDocks: [chatComposer, singleRowDock],
    topRegions,
  });

  assert.equal(single.left, 413);
  assert.equal(single.width, 867);
  assert.equal(single.bottom, 64); // 52px dock + 12px gap (NOT inflated by 120px left chat composer)
  assert.equal(single.maxWidth, 460);

  const singlePill = toastBox(single, vh);
  assert.ok(singlePill.bottom <= singleRowDock.top - 12, 'toast must clear docked bottom bar');
  assert.ok(singlePill.left >= rightPane.left, 'toast must stay inside right workspace');
  assert.ok(singlePill.top >= topRegions[1].bottom + 12, 'toast must clear top stage bar');

  // Wrapped 2-row Idea drift bottom action bar (88px tall after switching Direction #2)
  const wrappedDock = rect(413, 712, 867, 88);
  const wrapped = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: rightPane,
    bottomDocks: [chatComposer, wrappedDock],
    topRegions,
  });

  assert.equal(wrapped.bottom, 100); // 88px dock + 12px gap
  const wrappedPill = toastBox(wrapped, vh);
  assert.ok(wrappedPill.bottom <= wrappedDock.top - 12);
});

test('Desktop Stage 2 (2 草图): toast clears bottom action bar and top drift banner, and ignores distant activity pill on wide desktop', () => {
  const vw = 1440;
  const vh = 900;
  const rightPane = rect(413, 42, 1027, 858);
  const sketchDock = rect(413, 848, 1027, 52);
  const farRightActivityPill = rect(1224, 796, 200, 36);
  const topRegions = [
    rect(0, 0, 1440, 42),
    rect(413, 42, 1027, 40),
    rect(413, 82, 1027, 42), // amber upstream drift banner
    rect(413, 124, 1027, 36), // wireframe template toolbar
  ];

  const wide = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: rightPane,
    bottomDocks: [sketchDock, farRightActivityPill],
    topRegions,
  });

  assert.equal(wide.bottom, 64); // far-right activity pill does not horizontally intersect centered toast
  const widePill = toastBox(wide, vh);
  assert.ok(widePill.bottom <= sketchDock.top - 12);
  assert.ok(widePill.top >= topRegions[3].bottom + 12);
  assert.ok(widePill.right < farRightActivityPill.left);

  // Narrower desktop (960px) where activity pill horizontally overlaps centered toast -> toast lifts above activity pill
  const narrowRightPane = rect(303, 42, 657, 858);
  const narrowDock = rect(303, 848, 657, 52);
  const overlappingPill = rect(744, 796, 200, 36);
  const narrow = computeToastLayout({
    viewportWidth: 960,
    viewportHeight: vh,
    anchorRect: narrowRightPane,
    bottomDocks: [narrowDock, overlappingPill],
    topRegions: [rect(0, 0, 960, 42), rect(303, 42, 657, 40), rect(303, 82, 657, 42)],
  });

  assert.equal(narrow.bottom, 116); // (900 - 796) + 12 = 116
  const narrowPill = toastBox(narrow, vh);
  assert.ok(narrowPill.bottom <= overlappingPill.top - 12);
});

test('Mobile 375px Stage 1 & Stage 2: toast constrains width without horizontal clipping and clears wrapped bottom bar and top banners', () => {
  const vw = 375;
  const vh = 667;
  const topRegions = [
    rect(0, 0, 375, 42), // WorkspaceChrome
    rect(0, 42, 375, 36), // Mobile pane switcher
    rect(0, 78, 375, 40), // Stage tab bar
    rect(0, 118, 375, 76), // Wrapped Stage 2 amber drift banner
    rect(0, 194, 375, 60), // Wrapped wireframe toolbar
  ];
  const wrappedMobileDock = rect(0, 531, 375, 136);
  const mobileActivityPill = rect(149, 479, 210, 36);

  // Without activity pill
  const base = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: null,
    bottomDocks: [wrappedMobileDock],
    topRegions,
    estimatedToastHeightPx: 48,
  });

  assert.equal(base.left, 0);
  assert.equal(base.width, 375);
  assert.equal(base.maxWidth, 351); // 375 - 2 * 12px margin -> never clips on 375px mobile
  assert.equal(base.bottom, 148); // 136px wrapped bottom dock + 12px gap

  const basePill = toastBox(base, vh, 48);
  assert.ok(basePill.left >= 12 && basePill.right <= 363, 'toast stays within 12px mobile gutters');
  assert.ok(basePill.bottom <= wrappedMobileDock.top - 12, 'toast never overlaps wrapped bottom dock');
  assert.ok(basePill.top >= topRegions[4].bottom + 12, 'toast never overlaps top banners');

  // With activity pill also visible during AI sync
  const withActivity = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: null,
    bottomDocks: [wrappedMobileDock, mobileActivityPill],
    topRegions,
    estimatedToastHeightPx: 48,
  });

  assert.equal(withActivity.bottom, 200); // (667 - 479) + 12 = 200
  const actPill = toastBox(withActivity, vh, 48);
  assert.ok(actPill.bottom <= mobileActivityPill.top - 12);
  assert.ok(actPill.top >= topRegions[4].bottom + 12);
});

test('Mobile 375px Chat pane lifts toast above composer and ignores hidden canvas docks', () => {
  const vw = 375;
  const vh = 667;
  const hiddenCanvasDock = rect(0, 0, 0, 0); // display: none on hidden pane
  const mobileChatComposer = rect(0, 545, 375, 122);
  const topRegions = [rect(0, 0, 375, 42), rect(0, 42, 375, 36), rect(0, 78, 375, 40)];

  const layout = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: null,
    bottomDocks: [hiddenCanvasDock, mobileChatComposer],
    topRegions,
  });

  assert.equal(layout.bottom, 134); // 122px composer + 12px gap
  assert.equal(layout.maxWidth, 351);
});

test('Prototype stage, Home view, Fullscreen modals, and Runtime Error bar compute exact clearance', () => {
  const vw = 1280;
  const vh = 800;
  const rightPane = rect(413, 42, 867, 758);

  // Clean Prototype stage (no docked bottom bar)
  const cleanProto = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: rightPane,
    bottomDocks: [rect(0, 680, 410, 120)], // left chat composer only
    topRegions: [rect(0, 0, 1280, 42), rect(413, 42, 867, 40), rect(413, 82, 867, 38)],
  });
  assert.equal(cleanProto.bottom, 20);
  assert.equal(cleanProto.left, 413);

  // Prototype stage with floating Runtime Error bar (bottom-4 = 16px, height = 44px -> top = 740)
  const errorBar = rect(520, 740, 650, 44);
  const protoWithError = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: rightPane,
    bottomDocks: [errorBar],
  });
  assert.equal(protoWithError.bottom, 72); // (800 - 740) + 12

  // Home view / Fullscreen Modal (no anchorRect, no docks)
  const homeOrModal = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: null,
    bottomDocks: [],
  });
  assert.equal(homeOrModal.left, 0);
  assert.equal(homeOrModal.width, 1280);
  assert.equal(homeOrModal.bottom, 20);
  assert.equal(homeOrModal.maxWidth, 460);
});

test('Clamps gracefully on ultra-short viewports and guards against invalid/zero measurements', () => {
  // Ultra-short viewport where top banners + bottom dock leave tight room
  const tight = computeToastLayout({
    viewportWidth: 375,
    viewportHeight: 300,
    anchorRect: null,
    bottomDocks: [rect(0, 180, 375, 120)],
    topRegions: [rect(0, 0, 375, 190)],
    estimatedToastHeightPx: 48,
  });

  // Must never push toast off the top of the viewport or produce NaN/negative values
  assert.ok(Number.isFinite(tight.bottom) && tight.bottom >= 20);
  assert.ok(300 - tight.bottom - 48 >= 0, 'toast top remains inside viewport');

  // Pathological zero/NaN viewport fallback & tiny anchor pane fallback
  const fallback = computeToastLayout({
    viewportWidth: 0,
    viewportHeight: Number.NaN,
    anchorRect: rect(10, 10, 80, 200), // < 200px anchor falls back to full viewport
    bottomDocks: [rect(0, 0, 0, 0)],
  });
  assert.equal(fallback.left, 0);
  assert.equal(fallback.width, 375);
  assert.equal(fallback.bottom, 20);
  assert.equal(fallback.maxWidth, 351);

  // Degenerate ultra-short viewport (vh=60, toast=56) and ultra-narrow viewport (vw=100)
  const extreme = computeToastLayout({
    viewportWidth: 100,
    viewportHeight: 60,
    anchorRect: null,
    bottomDocks: [],
    topRegions: [],
    estimatedToastHeightPx: 56,
    horizontalMarginPx: Number.NaN,
    defaultBottomPx: -10,
  });
  assert.ok(extreme.maxWidth <= 100, 'maxWidth must never exceed bandWidth');
  assert.ok(60 - extreme.bottom - 56 >= 0, 'toast top must never clip above y=0 on ultra-short viewport');
});

test('Tight vertical corridor centers toast with zero overlap on both top banners and bottom docks', () => {
  // 58px free corridor [260, 318] for a 52px tall toast: fits with 3px clearance on both sides
  const vh = 500;
  const topBanner = rect(0, 0, 375, 260);
  const bottomDock = rect(0, 318, 375, 182);
  const layout = computeToastLayout({
    viewportWidth: 375,
    viewportHeight: vh,
    anchorRect: null,
    bottomDocks: [bottomDock],
    topRegions: [topBanner],
    estimatedToastHeightPx: 52,
  });

  const pill = toastBox(layout, vh, 52);
  assert.ok(pill.top >= topBanner.bottom, `toast top (${pill.top}) must clear top banner (${topBanner.bottom})`);
  assert.ok(pill.bottom <= bottomDock.top, `toast bottom (${pill.bottom}) must clear bottom dock (${bottomDock.top})`);

  // Compact 375x568 mobile Stage 2 including wrapped Excalidraw Stamp Bar (bottom=338) & Sketch action bar (top=432)
  const seVh = 568;
  const stage2StampBar = rect(0, 262, 375, 76); // y=262..338
  const stage2ActionBar = rect(0, 432, 375, 136); // y=432..568
  const seLayout = computeToastLayout({
    viewportWidth: 375,
    viewportHeight: seVh,
    anchorRect: null,
    bottomDocks: [stage2ActionBar],
    topRegions: [rect(0, 0, 375, 254), stage2StampBar],
    estimatedToastHeightPx: 52,
  });
  const sePill = toastBox(seLayout, seVh, 52);
  assert.ok(sePill.top >= stage2StampBar.bottom + 12, 'toast clears Excalidraw Stamp Bar');
  assert.ok(sePill.bottom <= stage2ActionBar.top - 12, 'toast clears wrapped Sketch action bar');
});

test('Fullscreen deck presentation overlay centers across full viewport and ignores background docks', () => {
  const vw = 1280;
  const vh = 800;
  const deckHeader = rect(0, 0, 1280, 44);
  const layout = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: null,
    bottomDocks: [],
    topRegions: [deckHeader],
    estimatedToastHeightPx: 40,
  });

  assert.equal(layout.left, 0);
  assert.equal(layout.width, 1280);
  assert.equal(layout.bottom, 20);
  const pill = toastBox(layout, vh, 40);
  assert.ok(pill.top >= deckHeader.bottom + 12);
});

test('Excalidraw stacking isolation and workspace overlay DOM contracts remain intact', async () => {
  const root = process.cwd();
  const sketchSrc = await fs.readFile(
    path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
    'utf8'
  );
  const drawSrc = await fs.readFile(
    path.join(root, 'packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay.tsx'),
    'utf8'
  );
  const workspaceSrc = await fs.readFile(
    path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  const appSrc = await fs.readFile(
    path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );

  // Excalidraw internal footer uses z-index: 100; outer container MUST create an isolated stacking context
  assert.match(
    sketchSrc,
    /className="relative isolate flex h-full w-full flex-col/,
    'HiDesignSketchCanvas root must use CSS isolate to trap Excalidraw z-index: 100'
  );
  assert.match(
    sketchSrc,
    /data-hidesign-top-region="sketch-stamp-bar"/,
    'HiDesignSketchCanvas stamp bar must declare data-hidesign-top-region'
  );
  assert.match(
    drawSrc,
    /data-hidesign-top-region="draw-overlay-toolbar"/,
    'PreviewDrawOverlay toolbar must declare data-hidesign-top-region'
  );
  assert.match(
    workspaceSrc,
    /data-hidesign-fullscreen-overlay="deck"/,
    'Deck presentation overlay must declare data-hidesign-fullscreen-overlay'
  );
  assert.match(
    appSrc,
    /new MutationObserver\(/,
    'OpenDesignApp must observe dynamically mounted docks/overlays while toast is visible'
  );
  assert.match(
    appSrc,
    /classifyDraggableToastRegion\(/,
    'OpenDesignApp must reclassify dragged floating draw toolbar so bottom-dragged toolbars do not collapse toast clearance'
  );
  assert.match(
    drawSrc,
    /data-hidesign-floating-dragged=/,
    'PreviewDrawOverlay toolbar must declare floating dragged state for toast reclassification'
  );
});

test('Dragged floating draw-overlay toolbar reclassifies cleanly across top, middle, and bottom bands without colliding with toasts or bottom docks', () => {
  const vw = 1440;
  const vh = 900;
  const rightPane = rect(340, 42, 1100, 858);
  const fixedTopRegions = [rect(340, 0, 1100, 42), rect(340, 42, 1100, 38)];
  const errorBar = rect(560, 855, 660, 32);

  // 1. Undragged draw toolbar at default top:12px stays a top region
  const topToolbar = rect(554, 100, 672, 37);
  assert.equal(classifyDraggableToastRegion(topToolbar, vh, false), 'top');
  assert.equal(classifyDraggableToastRegion(topToolbar, vh, true), 'top');

  // 2. Dragged to mid-stage (clearing top header on mobile/tablet preview) is classified as middle (neither top nor bottom obstacle)
  const midToolbar = rect(554, 430, 672, 37);
  assert.equal(classifyDraggableToastRegion(midToolbar, vh, true), 'middle');

  // 3. Dragged to bottom of stage reclassifies into bottomDocks so toast lifts cleanly above BOTH toolbar and runtime error bar
  const bottomToolbar = rect(554, 844, 672, 37);
  assert.equal(classifyDraggableToastRegion(bottomToolbar, vh, true), 'bottom');
  const bottomLayoutWithError = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: rightPane,
    bottomDocks: [errorBar, bottomToolbar],
    topRegions: fixedTopRegions,
    estimatedToastHeightPx: 44,
  });
  const pillWithError = toastBox(bottomLayoutWithError, vh, 44);
  assert.ok(
    pillWithError.bottom <= bottomToolbar.top - 12,
    `toast bottom (${pillWithError.bottom}) must clear bottom-dragged draw toolbar top (${bottomToolbar.top})`
  );
  assert.ok(
    pillWithError.bottom <= errorBar.top - 12,
    `toast bottom (${pillWithError.bottom}) must also clear prototype-error-bar top (${errorBar.top})`
  );

  // 4. Dragged to bottom WITHOUT any error bar still lifts toast above the toolbar input/submit button
  const bottomLayoutSolo = computeToastLayout({
    viewportWidth: vw,
    viewportHeight: vh,
    anchorRect: rightPane,
    bottomDocks: [bottomToolbar],
    topRegions: fixedTopRegions,
    estimatedToastHeightPx: 44,
  });
  const pillSolo = toastBox(bottomLayoutSolo, vh, 44);
  assert.ok(pillSolo.bottom <= bottomToolbar.top - 12);

  // 5. Short DevTools viewport (520px) & degenerate NaN inputs remain safe
  assert.equal(classifyDraggableToastRegion(rect(554, 463, 672, 37), 520, true), 'bottom');
  assert.equal(classifyDraggableToastRegion(rect(0, Number.NaN, 672, 37), 900, true), 'top');
  assert.equal(classifyDraggableToastRegion(bottomToolbar, 0, true), 'top');
});
