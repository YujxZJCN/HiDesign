import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  WIREFRAME_STYLE_IDS,
  WIREFRAME_STYLE_SPECS,
  computeWireframePreviewLayout,
  getWireframeStyleSpec,
  isKnownWireframeStyleId,
} from '../apps/web/src/lib/wireframeStyleMeta';
import { loadAssetCatalog } from '../packages/agent-core/src/assetsLoader';

test('every sketch wireframe template in catalog has dedicated localized preview metadata (3 pure visual styles, no mobile-flow overlap)', async () => {
  const catalog = await loadAssetCatalog('ws-wireframe-preview-test');
  const sketchTemplates = catalog.templates.filter((t) => t.stage === 'sketch');
  assert.deepEqual(
    sketchTemplates.map((t) => t.id),
    ['wireframe-sketch', 'wireframe-greybox', 'wireframe-annotated'],
    'catalog must expose strictly the 3 pure visual wireframe styles (no retired wireframe-mobile-flow)'
  );
  assert.equal(
    sketchTemplates.some((t) => t.id === 'wireframe-mobile-flow'),
    false,
    'wireframe-mobile-flow must not appear as an independent style option'
  );

  const seenLabels = new Set<string>();
  const seenSummaries = new Set<string>();

  for (const tpl of sketchTemplates) {
    assert.equal(
      isKnownWireframeStyleId(tpl.id),
      true,
      `Catalog sketch template "${tpl.id}" should have a dedicated preview specimen spec`
    );
    const spec = getWireframeStyleSpec(tpl.id, tpl.name);
    assert.equal(spec.isFallback, undefined);
    assert.equal(spec.id, tpl.id);
    assert.ok(spec.label.length >= 2);
    assert.ok(spec.subtitle.length >= 2);
    assert.ok(spec.summary.length >= 12);
    assert.ok(spec.highlights.length >= 3);
    assert.ok(spec.bestFor.length >= 4);

    assert.equal(seenLabels.has(spec.label), false, `Duplicate wireframe style label: ${spec.label}`);
    assert.equal(
      seenSummaries.has(spec.summary),
      false,
      `Duplicate wireframe style summary for ${tpl.id}`
    );
    seenLabels.add(spec.label);
    seenSummaries.add(spec.summary);
  }

  assert.deepEqual(
    WIREFRAME_STYLE_IDS.map((id) => WIREFRAME_STYLE_SPECS[id].label),
    ['手绘线框', '灰盒结构', '标注线框']
  );
  assert.equal(isKnownWireframeStyleId('wireframe-mobile-flow'), false);
});

test('getWireframeStyleSpec trims & case-normalizes known slugs, compat-maps legacy wireframe-mobile-flow to greybox, and falls back for unknown ids', () => {
  const trimmed = getWireframeStyleSpec('  wireframe-annotated  ');
  assert.equal(trimmed.id, 'wireframe-annotated');
  assert.equal(trimmed.label, '标注线框');
  assert.equal(trimmed.isFallback, undefined);

  const upperSketch = getWireframeStyleSpec('  WIREFRAME-SKETCH  ');
  assert.equal(upperSketch.id, 'wireframe-sketch');
  assert.equal(upperSketch.label, '手绘线框');
  assert.equal(upperSketch.isFallback, undefined);

  const upperAnnotated = getWireframeStyleSpec('WIREFRAME-ANNOTATED');
  assert.equal(upperAnnotated.id, 'wireframe-annotated');
  assert.equal(upperAnnotated.label, '标注线框');
  assert.equal(upperAnnotated.isFallback, undefined);

  // Legacy historical slug compat-maps cleanly to greybox (never fallback)
  for (const legacySlug of ['wireframe-mobile-flow', '  WIREFRAME-MOBILE-FLOW  ']) {
    const legacySpec = getWireframeStyleSpec(legacySlug);
    assert.equal(legacySpec.id, 'wireframe-greybox');
    assert.equal(legacySpec.label, '灰盒结构');
    assert.equal(legacySpec.isFallback, undefined);
  }

  const customNamed = getWireframeStyleSpec('wireframe-kanban', '看板线框');
  assert.equal(customNamed.isFallback, true);
  assert.equal(customNamed.id, 'wireframe-kanban');
  assert.equal(customNamed.label, '看板线框');
  assert.ok(customNamed.summary.length > 0);
  assert.ok(customNamed.highlights.length >= 2);

  const customUnnamed = getWireframeStyleSpec('wireframe-bento');
  assert.equal(customUnnamed.isFallback, true);
  assert.equal(customUnnamed.label, 'bento');

  const empty = getWireframeStyleSpec('');
  assert.equal(empty.isFallback, true);
  assert.equal(empty.label, '自定义线框');
});

test('computeWireframePreviewLayout positions cleanly across desktop, short DevTools, mobile, and micro viewports', () => {
  const cardWidth = 308;
  const cardHeight = 296;

  // Desktop split-pane: right workspace starts at x=413, toolbar row y=88..110
  const desktopPills = [480, 548, 616, 684];
  for (const pillLeft of desktopPills) {
    const pos = computeWireframePreviewLayout({
      trigger: { left: pillLeft, top: 88, width: 64, height: 22 },
      popover: { width: cardWidth, height: cardHeight },
      viewport: { width: 1280, height: 800 },
      gap: 8,
      maxWidth: cardWidth,
    });
    assert.equal(pos.side, 'bottom');
    assert.equal(pos.top, 88 + 22 + 8);
    assert.equal(pos.compact, false);
    assert.equal(pos.hideFooter, false);
    assert.equal(pos.specimenMaxHeight, null);
    assert.equal(pos.maxHeight, null);
    assert.equal(pos.showCaret, true);
    assert.ok(pos.left >= 413, `Desktop start-aligned preview (${pos.left}) should stay inside right pane`);
    assert.ok(pos.left + cardWidth <= 1280 - 12);
    const pillCenter = pillLeft + 32;
    assert.equal(pos.left + pos.arrowLeft, pillCenter, 'caret should point directly to hovered pill center');
  }

  // Collapsed chat pane (first pill near left edge)
  const nearLeft = computeWireframePreviewLayout({
    trigger: { left: 16, top: 88, width: 64, height: 22 },
    popover: { width: cardWidth, height: cardHeight },
    viewport: { width: 1280, height: 800 },
    gap: 8,
    maxWidth: cardWidth,
  });
  assert.equal(nearLeft.left, 12);
  assert.equal(nearLeft.showCaret, true);
  assert.ok(nearLeft.arrowLeft >= 12 && nearLeft.arrowLeft <= cardWidth - 12);

  // Near right edge of viewport
  const nearRight = computeWireframePreviewLayout({
    trigger: { left: 1200, top: 88, width: 64, height: 22 },
    popover: { width: cardWidth, height: cardHeight },
    viewport: { width: 1280, height: 800 },
    gap: 8,
    maxWidth: cardWidth,
  });
  assert.equal(nearRight.left, 1280 - cardWidth - 12);
  assert.ok(nearRight.arrowLeft >= 12 && nearRight.arrowLeft <= cardWidth - 12);

  // Short viewport (1280x400, e.g. bottom DevTools open): enters compact mode & NEVER overlaps hovered pills
  const shortVp = computeWireframePreviewLayout({
    trigger: { left: 480, top: 94, width: 64, height: 21 },
    popover: { width: cardWidth, height: 305 },
    viewport: { width: 1280, height: 400 },
    gap: 8,
    maxWidth: cardWidth,
  });
  assert.equal(shortVp.side, 'bottom');
  assert.equal(shortVp.compact, true);
  assert.equal(shortVp.hideFooter, false);
  assert.ok(shortVp.specimenMaxHeight !== null && shortVp.specimenMaxHeight >= 88 && shortVp.specimenMaxHeight <= 156);
  assert.ok(shortVp.maxHeight !== null && shortVp.maxHeight <= 265);
  assert.equal(shortVp.top, 94 + 21 + 8, 'compact preview must remain strictly below hovered pills');
  assert.ok(shortVp.top + (shortVp.maxHeight || 0) <= 400 - 12);
  assert.equal(shortVp.showCaret, true);

  // Very short viewport (1280x330): hides secondary footer so specimen + summary remain cleanly below pills
  const veryShort = computeWireframePreviewLayout({
    trigger: { left: 480, top: 94, width: 64, height: 21 },
    popover: { width: cardWidth, height: 305 },
    viewport: { width: 1280, height: 330 },
    gap: 8,
    maxWidth: cardWidth,
  });
  assert.equal(veryShort.side, 'bottom');
  assert.equal(veryShort.compact, true);
  assert.equal(veryShort.hideFooter, true);
  assert.equal(veryShort.top, 94 + 21 + 8);
  assert.equal(veryShort.showCaret, true);

  // Extreme micro viewport (1280x200) where overlap is unavoidable: suppresses detached caret
  const microVp = computeWireframePreviewLayout({
    trigger: { left: 480, top: 94, width: 64, height: 21 },
    popover: { width: cardWidth, height: 170 },
    viewport: { width: 1280, height: 200 },
    gap: 8,
    maxWidth: cardWidth,
  });
  assert.equal(microVp.compact, true);
  assert.equal(microVp.showCaret, false);

  // Narrow 320px viewport clamps card width inside 12px horizontal margins
  const mobile = computeWireframePreviewLayout({
    trigger: { left: 196, top: 198, width: 64, height: 22 },
    popover: { width: cardWidth, height: cardHeight },
    viewport: { width: 320, height: 667 },
    gap: 8,
    maxWidth: cardWidth,
  });
  assert.equal(mobile.maxWidth, 296);
  assert.equal(mobile.left, 12);
  assert.ok(mobile.left + mobile.maxWidth <= 320 - 12);

  // Trigger near bottom flips preview cleanly above trigger
  const nearBottom = computeWireframePreviewLayout({
    trigger: { left: 500, top: 720, width: 64, height: 22 },
    popover: { width: cardWidth, height: cardHeight },
    viewport: { width: 1280, height: 800 },
    gap: 8,
    maxWidth: cardWidth,
  });
  assert.equal(nearBottom.side, 'top');
  assert.equal(nearBottom.top, 720 - cardHeight - 8);
  assert.equal(nearBottom.compact, false);
  assert.equal(nearBottom.showCaret, true);

  // Degenerate NaN/Infinity inputs stay finite
  const degenerate = computeWireframePreviewLayout({
    trigger: { left: Number.NaN, top: Number.POSITIVE_INFINITY, width: -10, height: 0 },
    popover: { width: Number.NaN, height: -20 },
    viewport: { width: 0, height: Number.NaN },
  });
  assert.ok(Number.isFinite(degenerate.left));
  assert.ok(Number.isFinite(degenerate.top));
  assert.ok(Number.isFinite(degenerate.arrowLeft));
});

test('WireframeStyleSelector component & workspace integration satisfy craft, a11y, layering, and SVG contracts', async () => {
  const root = process.cwd();
  const [selectorSrc, infoTipSrc, workspaceSrc, appSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/src/components/od/WireframeStyleSelector.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/InfoTip.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);

  // Portal, accessibility, mutual exclusion with InfoTip, shared early Escape slot, touch guard, keyboard modality guard, non-blocking hover card
  assert.match(selectorSrc, /createPortal\(/);
  assert.match(selectorSrc, /role="tooltip"/);
  assert.match(selectorSrc, /aria-pressed=\{active\}/);
  assert.match(selectorSrc, /aria-describedby=/);
  assert.match(selectorSrc, /pointer-events-none/);
  assert.match(selectorSrc, /hidesign-infotip-open/);
  assert.match(selectorSrc, /claimFloatingEscapeSlot/);
  assert.match(infoTipSrc, /export function claimFloatingEscapeSlot/);
  assert.match(selectorSrc, /pointerType === 'touch'/);
  assert.match(selectorSrc, /:focus-visible/);
  assert.match(selectorSrc, /isTriggerClippedByAncestors/);
  assert.match(selectorSrc, /new ResizeObserver/);
  assert.match(selectorSrc, /new MutationObserver/);
  assert.match(selectorSrc, /document\.addEventListener\('pointerdown'/);
  assert.match(selectorSrc, /z-\[45\]/, 'wireframe preview must stay below z-50 modals & z-[60] toasts');
  assert.equal(selectorSrc.includes('z-[70]'), false, 'wireframe preview must not float above z-50 modals');
  assert.match(selectorSrc, /data-hidesign-wireframe-style=/);
  assert.match(selectorSrc, /data-hidesign-wireframe-preview=/);

  // Distinct inline SVG specimens for all 3 pure visual styles + legacy compat + zero external font URLs
  for (const id of WIREFRAME_STYLE_IDS) {
    assert.ok(
      selectorSrc.includes(`styleId === '${id}'`),
      `WireframeStyleSpecimenSvg must render a dedicated illustration for ${id}`
    );
  }
  assert.equal(
    selectorSrc.includes(`styleId === 'wireframe-mobile-flow'`),
    false,
    'WireframeStyleSpecimenSvg should not keep retired wireframe-mobile-flow branch'
  );
  assert.match(selectorSrc, /isLegacyMobileFlowSlug/);
  assert.match(selectorSrc, /useId\(\)/);
  assert.equal(/https?:\/\//i.test(selectorSrc), false, 'SVG preview must not depend on external network URLs');

  // Workspace wiring, fallback to 3 canonical styles before catalog hydration, & localized toast label
  assert.match(workspaceSrc, /<WireframeStyleSelector\b/);
  assert.match(workspaceSrc, /data-hidesign-top-region="sketch-toolbar"/);
  assert.match(workspaceSrc, /WIREFRAME_STYLE_IDS\.map/, 'Stage 2 toolbar should fall back to the 3 canonical styles before catalog hydration');
  assert.match(selectorSrc, /resolveWireframeConfig\(activeSlug \|\| ''\)/, 'WireframeStyleSelector should canonicalize empty, uppercase, and legacy activeSlug consistently');
  assert.equal(workspaceSrc.includes('移动流程'), false, 'Stage 2 workspace toolbar should not mention retired 移动流程');
  assert.match(appSrc, /getWireframeStyleSpec\(slug,\s*matchedTemplate\?\.name\)\.label/);
});
