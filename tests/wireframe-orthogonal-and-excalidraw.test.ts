import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zodSchema } from 'ai';
import {
  analyzeSketchDiff,
  applyProjectPatch,
  buildWireframePromptDirective,
  evaluateStageWorkflow,
  formatWireframeConfigLabel,
  getWireframeTemplatePreset,
  isLegacyMobileFlowSlug,
  mergeAgentResultIntoLatestProject,
  migrateLegacyWireframeSelection,
  normalizeProjectWireframeCompat,
  normalizeWireframeLayoutConfig,
  resolveWireframeConfig,
  type ProjectRecord,
} from '../packages/shared/src/index';
import {
  duplicateProject,
  getProjectById,
  getProjectByShareSlug,
  listProjects,
  updateProjectAtomic,
} from '../packages/db/src/index';
import {
  buildGeneratedSketchScene,
  buildSketchStageSystemRules,
  GENERATE_WIREFRAME_SKETCH_PARAMETERS,
  loadTemplateGuide,
  MAX_AGENT_SKETCH_ELEMENTS,
  MAX_TOTAL_SKETCH_ELEMENTS,
  normalizeAgentSketchElements,
  summarizeSketchForPrompt,
} from '../packages/agent-core/src/index';
import { buildSketchThumbnailPreview } from '../apps/web/src/lib/thumbnailScale';

test('orthogonal wireframe config decouples 3 pure visual styles from device target and layout, with legacy mobile-flow compat', () => {
  // Default (auto/auto) leaves all 3 pure visual styles flexible (auto)
  for (const style of ['wireframe-sketch', 'wireframe-greybox', 'wireframe-annotated'] as const) {
    const res = resolveWireframeConfig(style, undefined);
    assert.equal(res.styleSlug, style);
    assert.equal(res.requestedDevice, 'auto');
    assert.equal(res.requestedLayout, 'auto');
    assert.equal(res.effectiveDevice, 'auto', `${style} must not hard-lock desktop`);
    assert.equal(res.effectiveLayout, 'auto', `${style} must not hard-lock single screen`);
  }

  // Legacy wireframe-mobile-flow maps seamlessly to wireframe-greybox + mobile + multi-flow
  assert.equal(isLegacyMobileFlowSlug('wireframe-mobile-flow'), true);
  assert.equal(isLegacyMobileFlowSlug('  WIREFRAME-MOBILE-FLOW  '), true);
  assert.equal(isLegacyMobileFlowSlug('wireframe-greybox'), false);

  const defaultMobileFlow = resolveWireframeConfig('wireframe-mobile-flow', undefined);
  assert.equal(defaultMobileFlow.styleSlug, 'wireframe-greybox');
  assert.equal(defaultMobileFlow.requestedDevice, 'mobile');
  assert.equal(defaultMobileFlow.requestedLayout, 'multi-flow');
  assert.equal(defaultMobileFlow.effectiveDevice, 'mobile');
  assert.equal(defaultMobileFlow.effectiveLayout, 'multi-flow');
  assert.equal(formatWireframeConfigLabel('wireframe-mobile-flow', undefined), '移动端 · 多屏流程');

  // Legacy mobile-flow with explicit auto/auto also maps to mobile + multi-flow
  const autoMobileFlow = migrateLegacyWireframeSelection('wireframe-mobile-flow', {
    device: 'auto',
    layout: 'auto',
  });
  assert.deepEqual(autoMobileFlow, {
    styleSlug: 'wireframe-greybox',
    config: { device: 'mobile', layout: 'multi-flow' },
    migratedFromLegacyMobileFlow: true,
  });

  // Legacy mobile-flow with partial explicit override preserves explicit axis and fills auto axis
  const partialDeviceOverride = migrateLegacyWireframeSelection('wireframe-mobile-flow', {
    device: 'desktop',
    layout: 'auto',
  });
  assert.deepEqual(partialDeviceOverride, {
    styleSlug: 'wireframe-greybox',
    config: { device: 'desktop', layout: 'multi-flow' },
    migratedFromLegacyMobileFlow: true,
  });

  const partialLayoutOverride = migrateLegacyWireframeSelection('wireframe-mobile-flow', {
    device: 'auto',
    layout: 'single',
  });
  assert.deepEqual(partialLayoutOverride, {
    styleSlug: 'wireframe-greybox',
    config: { device: 'mobile', layout: 'single' },
    migratedFromLegacyMobileFlow: true,
  });

  // Explicit orthogonal combinations across the 3 pure visual styles
  const desktopSketchFlow = resolveWireframeConfig('wireframe-sketch', {
    device: 'desktop',
    layout: 'multi-flow',
  });
  assert.equal(desktopSketchFlow.effectiveDevice, 'desktop');
  assert.equal(desktopSketchFlow.effectiveLayout, 'multi-flow');
  assert.equal(formatWireframeConfigLabel('wireframe-sketch', { device: 'desktop', layout: 'multi-flow' }), '桌面端 · 多屏流程');

  const mobileAnnotatedSingle = resolveWireframeConfig('wireframe-annotated', {
    device: 'mobile',
    layout: 'single',
  });
  assert.equal(mobileAnnotatedSingle.effectiveDevice, 'mobile');
  assert.equal(mobileAnnotatedSingle.effectiveLayout, 'single');

  const desktopOverrideOnMobileFlow = resolveWireframeConfig('wireframe-mobile-flow', {
    device: 'desktop',
    layout: 'single',
  });
  assert.equal(desktopOverrideOnMobileFlow.styleSlug, 'wireframe-greybox');
  assert.equal(desktopOverrideOnMobileFlow.effectiveDevice, 'desktop');
  assert.equal(desktopOverrideOnMobileFlow.effectiveLayout, 'single');

  // Alias & degenerate input normalization
  assert.deepEqual(
    normalizeWireframeLayoutConfig({ device: 'web' as never, layout: 'flow' as never }),
    { device: 'desktop', layout: 'multi-flow' }
  );
  assert.deepEqual(
    normalizeWireframeLayoutConfig({ device: 'invalid' as never, layout: null as never }),
    { device: 'auto', layout: 'auto' }
  );

  // Prompt directive & Stage 2 system rules reflect orthogonal config & style-matched multi-flow step arrows
  const directive = buildWireframePromptDirective('wireframe-annotated', {
    device: 'mobile',
    layout: 'multi-flow',
  });
  assert.match(directive, /wireframe-annotated/);
  assert.match(directive, /移动端/);
  assert.match(directive, /多屏流程/);

  const legacyDirective = buildWireframePromptDirective('wireframe-mobile-flow', undefined);
  assert.match(legacyDirective, /wireframe-greybox/);
  assert.match(legacyDirective, /移动端/);
  assert.match(legacyDirective, /多屏流程/);

  const sketchFlowRules = buildSketchStageSystemRules({
    wireframeTemplateSlug: 'wireframe-sketch',
    wireframeConfig: { device: 'mobile', layout: 'multi-flow' },
    existingPrototypeScreenCount: 0,
  });
  assert.match(sketchFlowRules, /TARGET DEVICE = MOBILE/);
  assert.match(sketchFlowRules, /SCREEN LAYOUT = MULTI-SCREEN FLOW/);
  assert.match(sketchFlowRules, /hand-drawn numbered step arrows/);

  const greyboxFlowRules = buildSketchStageSystemRules({
    wireframeTemplateSlug: 'wireframe-greybox',
    wireframeConfig: { device: 'desktop', layout: 'multi-flow' },
    existingPrototypeScreenCount: 0,
  });
  assert.match(greyboxFlowRules, /TARGET DEVICE = DESKTOP/);
  assert.match(greyboxFlowRules, /SCREEN LAYOUT = MULTI-SCREEN FLOW/);
  assert.match(greyboxFlowRules, /crisp dashed numbered step arrows/);
  assert.match(greyboxFlowRules, /100% DOMAIN-DRIVEN CONTENT/);
  assert.match(greyboxFlowRules, /strokeStyle/);
  assert.match(greyboxFlowRules, /mode: "append"/);

  const annotatedFlowRules = buildSketchStageSystemRules({
    wireframeTemplateSlug: 'wireframe-annotated',
    wireframeConfig: { device: 'mobile', layout: 'multi-flow' },
    existingPrototypeScreenCount: 0,
  });
  assert.match(annotatedFlowRules, /coral redline dashed numbered step arrows/);
  assert.match(annotatedFlowRules, /#d8482b/);

  // Direct legacy call to buildSketchStageSystemRules preserves migrated greybox + mobile + multi-flow in directive & rules
  const legacyStageRules = buildSketchStageSystemRules({
    wireframeTemplateSlug: 'wireframe-mobile-flow',
    wireframeConfig: undefined,
    existingPrototypeScreenCount: 0,
  });
  assert.match(legacyStageRules, /视觉样式：wireframe-greybox｜目标设备：移动端手机竖屏｜页面组织：多屏流程/);
  assert.match(legacyStageRules, /TARGET DEVICE = MOBILE/);
  assert.match(legacyStageRules, /SCREEN LAYOUT = MULTI-SCREEN FLOW/);

  // Padded / uppercase canonical slugs normalize cleanly and preserve style-matched multi-flow arrow guidance
  const upperSketchSel = migrateLegacyWireframeSelection('  WIREFRAME-SKETCH  ', { layout: 'multi-flow' });
  assert.equal(upperSketchSel.styleSlug, 'wireframe-sketch');
  const upperSketchRules = buildSketchStageSystemRules({
    wireframeTemplateSlug: '  WIREFRAME-SKETCH  ',
    wireframeConfig: { layout: 'multi-flow' },
    existingPrototypeScreenCount: 0,
  });
  assert.match(upperSketchRules, /hand-drawn numbered step arrows/);

  const upperAnnotatedRules = buildSketchStageSystemRules({
    wireframeTemplateSlug: 'WIREFRAME-ANNOTATED',
    wireframeConfig: { layout: 'multi-flow' },
    existingPrototypeScreenCount: 0,
  });
  assert.match(upperAnnotatedRules, /coral redline dashed numbered step arrows/);
});

test('Excalidraw presets & normalizeAgentSketchElements enforce accurate roughness, dashed lines, alignment, contrast, and null-safety', () => {
  // 1. Verify all 3 pure visual style presets + legacy mobile-flow mapping to greybox
  const sketchPreset = getWireframeTemplatePreset('wireframe-sketch');
  const greyboxPreset = getWireframeTemplatePreset('wireframe-greybox');
  const annotatedPreset = getWireframeTemplatePreset('wireframe-annotated');
  const legacyFlowPreset = getWireframeTemplatePreset('wireframe-mobile-flow');

  assert.equal(sketchPreset.defaultRoughness, 1);
  assert.equal(sketchPreset.canvasAppState.gridModeEnabled, true);
  assert.equal(sketchPreset.canvasAppState.viewBackgroundColor, '#fbf6ec');
  assert.equal(sketchPreset.defaultFontFamily, 5);

  assert.equal(greyboxPreset.defaultRoughness, 0);
  assert.equal(greyboxPreset.defaultArrowStrokeStyle, 'dashed');
  assert.equal(greyboxPreset.canvasAppState.gridModeEnabled, false);
  assert.equal(greyboxPreset.defaultFontFamily, 2);

  assert.equal(annotatedPreset.defaultRoughness, 0, 'wireframe-annotated must be crisp flat roughness=0');
  assert.equal(annotatedPreset.defaultArrowStrokeStyle, 'dashed');
  assert.equal(annotatedPreset.defaultArrowStrokeColor, '#d8482b');

  assert.equal(legacyFlowPreset.id, 'wireframe-greybox', 'legacy wireframe-mobile-flow must map to greybox preset');
  assert.equal(legacyFlowPreset.defaultRoughness, 0);
  assert.equal(legacyFlowPreset.defaultArrowStrokeStyle, 'dashed');
  assert.deepEqual(legacyFlowPreset, greyboxPreset);

  // Empty/null/undefined slug defaults to wireframe-sketch consistently with resolveWireframeConfig('')
  assert.deepEqual(getWireframeTemplatePreset(''), sketchPreset);
  assert.deepEqual(getWireframeTemplatePreset(undefined), sketchPreset);
  assert.deepEqual(getWireframeTemplatePreset(null), sketchPreset);

  // Arrow & line labels provided via `text` (instead of `label`) are preserved, and faint arrow strokes auto-contrast label ink
  const textAliasArrows = normalizeAgentSketchElements(
    [
      { type: 'arrow', x: 360, y: 300, width: 120, height: 0, text: '① 点击进入详情' },
      { type: 'line', x: 40, y: 200, width: 200, height: 0, text: '分组标题' },
      { type: 'arrow', x: 360, y: 360, width: 120, height: 0, strokeColor: '#c9c9cf', label: '② 浅灰箭头' },
      { type: 'arrow', x: 360, y: 420, width: 120, height: 0, strokeColor: '#d8482b', label: '③ 红线箭头' },
    ],
    'wireframe-greybox'
  );
  assert.deepEqual(textAliasArrows[0].label, { text: '① 点击进入详情' });
  assert.equal(textAliasArrows[1].type, 'line');
  assert.equal(textAliasArrows[2].type, 'text');
  assert.equal(textAliasArrows[2].text, '分组标题');
  assert.deepEqual(textAliasArrows[3].label, { text: '② 浅灰箭头', strokeColor: '#2b2b28' });
  assert.deepEqual(textAliasArrows[4].label, { text: '③ 红线箭头' });

  // 2. Verify wireframe-annotated & wireframe-mobile-flow normalize to roughness=0 and dashed arrows
  const annotatedEls = normalizeAgentSketchElements(
    [
      { type: 'rectangle', x: 40, y: 40, width: 760, height: 640, strokeWidth: 2 },
      { type: 'ellipse', x: 56, y: 60, width: 26, height: 26, backgroundColor: '#d8482b', strokeColor: '#d8482b', fontFamily: 'mono', fontSize: 13, label: '1' },
      { type: 'arrow', x: 380, y: 120, width: 100, height: 0, label: '① 展开详情' },
    ],
    'wireframe-annotated'
  );
  assert.equal(annotatedEls[0].roughness, 0);
  assert.equal(annotatedEls[0].strokeWidth, 2);
  assert.equal(annotatedEls[1].width, 26, 'numbered pin must preserve compact 26px diameter');
  assert.equal(annotatedEls[1].height, 26);
  assert.deepEqual(annotatedEls[1].label, {
    text: '1',
    fontSize: 13,
    fontFamily: 3,
    strokeColor: '#ffffff',
  });
  assert.equal(annotatedEls[2].roughness, 0);
  assert.equal(annotatedEls[2].strokeStyle, 'dashed');

  const flowEls = normalizeAgentSketchElements(
    [
      { type: 'rectangle', x: 40, y: 60, width: 320, height: 620, label: '01 发现页', textAlign: 'left', verticalAlign: 'top' },
      { type: 'arrow', x: 360, y: 320, points: [[0, 0], [40, 0], [40, 60], [100, 60]], label: '① 点击进入', endArrowhead: 'triangle' },
    ],
    'wireframe-mobile-flow'
  );
  assert.equal(flowEls[0].roughness, 0);
  assert.deepEqual(flowEls[0].label, {
    text: '01 发现页',
    textAlign: 'left',
    verticalAlign: 'top',
  });
  assert.equal(flowEls[1].strokeStyle, 'dashed');
  assert.deepEqual(flowEls[1].points, [
    [0, 0],
    [40, 0],
    [40, 60],
    [100, 60],
  ]);
  assert.equal(flowEls[1].width, 100);
  assert.equal(flowEls[1].height, 60);
  assert.equal(flowEls[1].endArrowhead, 'triangle');

  // 3. Verify nullish fields never coerce to 0 via Number(null), plus sketch auto-hachure, opacity scaling, small lorem bars, & contrast guard
  const sketchEls = normalizeAgentSketchElements(
    [
      { type: 'rectangle', x: null, y: null, width: null, height: null, roughness: null, backgroundColor: '#f9d27c' },
      { type: 'rectangle', x: 20, y: 20, width: 140, height: 8, backgroundColor: '#d4d4dc', strokeColor: '#d4d4dc', roundness: false },
      { type: 'rectangle', x: 20, y: 50, width: 160, height: 40, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid', label: '立即订阅' },
      { type: 'rectangle', x: 20, y: 110, width: 220, height: 80, backgroundColor: '#ffffff', strokeColor: '#c9c9cf', strokeStyle: 'dotted', opacity: 0.65, label: '节目卡片' },
      { type: 'text', x: 20, y: 210, text: '规格说明', fontFamily: 'mono', textAlign: 'right', opacity: 0.8 },
      { type: 'rectangle', x: 20, y: 240, width: 110, height: 32, strokeColor: 'transparent', backgroundColor: '#e5e5ea', fillStyle: 'solid', label: '无边框徽章' },
      { type: 'arrow', x: 200, y: 240, points: [[0, 0], [0, 0]], width: 90, height: 0 },
    ],
    'wireframe-sketch'
  );
  assert.equal(sketchEls[0].x, 80, 'null x must fall back to 80 instead of 0');
  assert.equal(sketchEls[0].width, 240, 'null width must fall back to 240 instead of clamping 0');
  assert.equal(sketchEls[0].roughness, 1, 'null roughness on wireframe-sketch must remain 1 instead of Number(null)=0');
  assert.equal(sketchEls[0].fillStyle, 'hachure', 'shaded non-frame accent in wireframe-sketch should default to hachure');

  assert.equal(sketchEls[1].width, 140);
  assert.equal(sketchEls[1].height, 8, 'slim lorem placeholder bar must keep 8px height');
  assert.equal('roundness' in sketchEls[1], false, 'roundness=false must omit rounded corners');

  assert.deepEqual(sketchEls[2].label, { text: '立即订阅', strokeColor: '#ffffff' }, 'dark CTA fill must auto-contrast label ink to white');
  assert.equal(sketchEls[3].strokeStyle, 'dotted');
  assert.equal(sketchEls[3].opacity, 65, 'fractional 0..1 opacity must scale cleanly to Excalidraw 0..100');
  assert.deepEqual(sketchEls[3].label, { text: '节目卡片', strokeColor: '#2b2b28' }, 'faint grey border must keep label ink legible');

  assert.equal(sketchEls[4].fontFamily, 3);
  assert.equal(sketchEls[4].textAlign, 'right');
  assert.equal(sketchEls[4].opacity, 80);
  assert.deepEqual(sketchEls[5].label, { text: '无边框徽章', strokeColor: '#2b2b28' }, 'transparent stroke must not produce invisible label text');
  assert.deepEqual(sketchEls[6].points, [[0, 0], [90, 0]], 'degenerate zero-length points must recover cleanly');
});

test('multi-screen sketches exceed old 160-element cap cleanly, warn on overflow, and support incremental append mode', () => {
  assert.ok(MAX_AGENT_SKETCH_ELEMENTS >= 400, 'per-call element budget must comfortably exceed 160');
  assert.ok(MAX_TOTAL_SKETCH_ELEMENTS >= 800, 'total canvas element budget must support multi-call append');

  // 1. 320-element 4-screen flow passes with zero truncation
  const fourScreenElements = Array.from({ length: 4 }, (_, screenIdx) => {
    const baseX = 40 + screenIdx * 420;
    return [
      { type: 'rectangle', x: baseX, y: 40, width: 320, height: 640, label: `0${screenIdx + 1} 页面` },
      ...Array.from({ length: 79 }, (_, j) => ({
        type: 'rectangle',
        x: baseX + 16,
        y: 80 + (j % 12) * 44,
        width: 288,
        height: 36,
        label: `区块 ${screenIdx + 1}-${j + 1}`,
      })),
    ];
  }).flat();
  assert.equal(fourScreenElements.length, 320);

  const built320 = buildGeneratedSketchScene({
    rawElements: fourScreenElements,
    templateSlug: 'wireframe-mobile-flow',
  });
  assert.equal(built320.addedCount, 320);
  assert.equal(built320.totalCount, 320);
  assert.equal(built320.truncatedCount, 0);
  assert.equal(built320.warning, undefined);

  const parsed320 = JSON.parse(built320.sceneJson) as {
    elements: unknown[];
    appState: Record<string, unknown>;
  };
  assert.equal(parsed320.elements.length, 320);
  // Legacy wireframe-mobile-flow maps cleanly to wireframe-greybox visual preset
  assert.equal(parsed320.appState.viewBackgroundColor, '#f5f5f7');
  assert.equal(parsed320.appState.gridModeEnabled, false);
  assert.equal(parsed320.appState.currentItemRoughness, 0);

  // Thumbnail & prompt summary both handle 4-screen / 320-element scenes without chopping off later screens
  const thumb = buildSketchThumbnailPreview(built320.sceneJson);
  assert.ok(thumb);
  assert.equal(thumb.elementCount, 320);
  assert.equal(thumb.shapes.length, 320, 'thumbnail must render all 320 elements instead of capping at 140');

  const summary = summarizeSketchForPrompt(built320.sceneJson);
  assert.match(summary, /01 页面/);
  assert.match(summary, /04 页面/);

  // 2. Overflow above MAX_AGENT_SKETCH_ELEMENTS surfaces explicit truncation warning instead of silent drop
  const oversized = Array.from({ length: MAX_AGENT_SKETCH_ELEMENTS + 35 }, (_, idx) => ({
    type: 'rectangle',
    x: 20 + (idx % 10) * 120,
    y: 20 + Math.floor(idx / 10) * 50,
    width: 100,
    height: 36,
    label: `节点 ${idx + 1}`,
  }));
  const builtOverflow = buildGeneratedSketchScene({
    rawElements: oversized,
    templateSlug: 'wireframe-greybox',
  });
  assert.equal(builtOverflow.totalCount, MAX_AGENT_SKETCH_ELEMENTS);
  assert.equal(builtOverflow.truncatedCount, 35);
  assert.ok(builtOverflow.warning && builtOverflow.warning.includes('mode="append"'));

  // 3. Incremental append preserves already-hydrated Excalidraw elements, appState, and files
  const hydratedExistingScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'existing-frame-1',
        type: 'rectangle',
        x: 40,
        y: 40,
        width: 320,
        height: 620,
        version: 2,
        versionNonce: 991122,
        boundElements: [{ id: 'existing-text-1', type: 'text' }],
      },
      {
        id: 'existing-text-1',
        type: 'text',
        x: 60,
        y: 60,
        width: 120,
        height: 24,
        text: '01 首页',
        originalText: '01 首页',
        containerId: 'existing-frame-1',
        version: 2,
        versionNonce: 991123,
      },
    ],
    appState: { viewBackgroundColor: '#fbf6ec', gridModeEnabled: true, gridSize: 24 },
    files: { 'img-1': { id: 'img-1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AA==' } },
  });

  const appended = buildGeneratedSketchScene({
    rawElements: [
      { type: 'rectangle', x: 480, y: 40, width: 320, height: 620, label: '02 详情页' },
      { type: 'arrow', x: 360, y: 320, width: 120, height: 0, strokeStyle: 'dashed', label: '① 查看详情' },
    ],
    templateSlug: 'wireframe-sketch',
    mode: 'append',
    existingSceneJson: hydratedExistingScene,
  });
  assert.equal(appended.mode, 'append');
  assert.equal(appended.addedCount, 2);
  assert.equal(appended.totalCount, 4);
  assert.equal(appended.truncatedCount, 0);

  const parsedAppended = JSON.parse(appended.sceneJson) as {
    elements: Array<Record<string, unknown>>;
    appState: Record<string, unknown>;
    files: Record<string, unknown>;
  };
  assert.equal(parsedAppended.elements[0].id, 'existing-frame-1');
  assert.equal(parsedAppended.elements[0].versionNonce, 991122);
  assert.equal(parsedAppended.elements[1].containerId, 'existing-frame-1');
  assert.deepEqual(parsedAppended.elements[2].label, { text: '02 详情页' });
  assert.equal(parsedAppended.elements[3].strokeStyle, 'dashed');
  assert.equal(parsedAppended.appState.viewBackgroundColor, '#fbf6ec');
  assert.ok('img-1' in parsedAppended.files);
});

test('all 3 pure wireframe SKILL.md guides are Excalidraw-native, orthogonal, domain-neutral, include style-matched step arrows, and legacy mobile-flow redirects to greybox', async () => {
  const expectedHeaders: Record<string, string> = {
    'wireframe-sketch': '# Wireframe Sketch Skill',
    'wireframe-greybox': '# Wireframe Greybox Skill',
    'wireframe-annotated': '# Wireframe Annotated Skill',
  };

  for (const [slug, heading] of Object.entries(expectedHeaders)) {
    const guide = await loadTemplateGuide(slug);
    assert.ok(guide.startsWith(heading), `${slug} must start with "${heading}"`);
    assert.ok(guide.length < 3800, `${slug} body (${guide.length} chars) must fit well under loadTemplateGuide limit`);
    assert.ok(guide.includes('## Self-Check'), `${slug} must not be truncated before Self-Check`);

    // Issue 2: Zero legacy HTML/CSS instructions
    assert.equal(/linear-gradient/i.test(guide), false, `${slug} must not mention CSS linear-gradient`);
    assert.equal(/inline\s+svg/i.test(guide), false, `${slug} must not mention inline SVG`);
    assert.equal(/data-od-id/i.test(guide), false, `${slug} must not mention HTML data-od-id`);
    assert.equal(/index\.html/i.test(guide), false, `${slug} must not reference index.html`);
    assert.equal(/IBM Plex Mono|JetBrains Mono/i.test(guide), false, `${slug} must not reference web CSS font stacks`);

    // Issue 3: Zero hardcoded SaaS dashboard / landing page / e-commerce boilerplate recipes
    assert.equal(/Lay out the dashboard/i.test(guide), false, `${slug} must not force dashboard layout`);
    assert.equal(/4-up KPI|KPI tiles/i.test(guide), false, `${slug} must not prescribe KPI tile blocks`);
    assert.equal(/5 partner logos|5 small greybox partner logos/i.test(guide), false, `${slug} must not prescribe logo wall`);
    assert.equal(/title\/price blocks/i.test(guide), false, `${slug} must not prescribe e-commerce price blocks`);
    assert.match(guide, /100% Domain-Driven/i, `${slug} must mandate domain-driven layouts`);

    // Issue 1 & 2: Explicit orthogonality (desktop + mobile, single + multi), style-matched numbered step arrows, & Excalidraw properties
    assert.match(guide, /desktop/i, `${slug} must document desktop support`);
    assert.match(guide, /mobile/i, `${slug} must document mobile support`);
    assert.match(guide, /multi-flow|multi-screen/i, `${slug} must document multi-screen flow support`);
    assert.match(guide, /numbered step/i, `${slug} must document numbered step arrows for multi-screen flow`);
    assert.match(guide, /①/, `${slug} must illustrate numbered Chinese step triggers`);
    assert.match(guide, /roughness/i, `${slug} must document Excalidraw roughness`);
    assert.match(guide, /strokeStyle/i, `${slug} must document Excalidraw strokeStyle`);
    assert.match(guide, /fillStyle/i, `${slug} must document Excalidraw fillStyle`);
  }

  // Backward-compat: loading retired wireframe-mobile-flow transparently returns wireframe-greybox guide
  const legacyGuide = await loadTemplateGuide('wireframe-mobile-flow');
  const greyboxGuide = await loadTemplateGuide('wireframe-greybox');
  assert.equal(legacyGuide, greyboxGuide);
  assert.ok(legacyGuide.startsWith('# Wireframe Greybox Skill'));

  // Legacy HTML wireframe example.html files must not remain on disk, and catalog.json fileCount must match
  const root = process.cwd();
  const catalogRaw = await fs.readFile(path.join(root, 'assets/catalog.json'), 'utf8');
  const catalog = JSON.parse(catalogRaw) as {
    templates: Array<{ id: string; stage: string; fileCount: number }>;
  };
  for (const slug of Object.keys(expectedHeaders)) {
    const dirEntries = await fs.readdir(path.join(root, 'assets/templates', slug));
    assert.deepEqual(
      dirEntries,
      ['SKILL.md'],
      `${slug} template directory should only contain SKILL.md (no legacy example.html)`
    );
    const entry = catalog.templates.find((t) => t.id === slug);
    assert.ok(entry, `${slug} must exist in assets/catalog.json`);
    assert.equal(entry.fileCount, 1, `${slug} fileCount in catalog.json must be 1`);
  }
});

test('Stage 2 UI, Excalidraw canvas, and concurrent project merge uphold orthogonal wireframe & visual appState contracts', async () => {
  const root = process.cwd();
  const [workspaceSrc, appSrc, canvasSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
  ]);

  // Orthogonal toolbar controls
  assert.match(workspaceSrc, /data-hidesign-wireframe-device-group="true"/);
  assert.match(workspaceSrc, /data-hidesign-wireframe-layout-group="true"/);
  assert.match(workspaceSrc, /data-hidesign-wireframe-device=/);
  assert.match(workspaceSrc, /data-hidesign-wireframe-layout=/);
  assert.match(workspaceSrc, /onChangeWireframeConfig/);

  // App persistence + prompt directives
  assert.match(appSrc, /onChangeWireframeConfig=/);
  assert.match(appSrc, /buildWireframePromptDirective\(/);

  // Canvas applies incoming template visual appState, reconciles fractional indices on mixed append, and tracks visual appState signature
  assert.match(canvasSrc, /extractCanvasVisualAppState/);
  assert.match(canvasSrc, /computeVisualAppStateSignature/);
  assert.match(canvasSrc, /restoreElements/);
  assert.match(canvasSrc, /isHydratedExcalidrawElement/);
  assert.match(canvasSrc, /gridModeEnabled/);
  assert.match(canvasSrc, /currentItemFontFamily/);

  // Concurrent Stage 2 Agent merge preserves user's orthogonal wireframeConfig change made mid-run
  const baseProject: ProjectRecord = {
    id: 'proj-wf-merge',
    workspaceId: 'ws-test',
    name: '播客收听',
    slug: 'podcast',
    activeStage: 'sketch',
    activeScreenFilePath: 'index.html',
    shareSlug: 'podcast-live',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '中文播客收听工具',
      activeTensionId: 't1',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'clean',
      wireframeTemplateSlug: 'wireframe-sketch',
      wireframeConfig: { device: 'auto', layout: 'auto' },
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [],
    },
    files: {},
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: new Date().toISOString(),
  };

  const latestAfterUserToggle: ProjectRecord = {
    ...baseProject,
    productGraph: {
      ...baseProject.productGraph,
      wireframeTemplateSlug: 'wireframe-annotated',
      wireframeConfig: { device: 'mobile', layout: 'multi-flow' },
    },
  };
  const agentResult: ProjectRecord = {
    ...baseProject,
    sketchSceneJson: JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [{ type: 'rectangle', x: 40, y: 40, width: 320, height: 640 }],
      appState: { viewBackgroundColor: '#fbf6ec', gridModeEnabled: true },
      files: {},
    }),
  };

  const merged = mergeAgentResultIntoLatestProject(latestAfterUserToggle, agentResult, 'sketch', baseProject);
  assert.equal(merged.productGraph.wireframeTemplateSlug, 'wireframe-annotated');
  assert.deepEqual(merged.productGraph.wireframeConfig, { device: 'mobile', layout: 'multi-flow' });
  assert.equal(merged.sketchSceneJson, agentResult.sketchSceneJson);
});

test('generate_wireframe_sketch schema is provider-universal (Gemini/OpenAI/Anthropic safe) and handles imperfect LLM args', () => {
  const jsonSchema = zodSchema(GENERATE_WIREFRAME_SKETCH_PARAMETERS).jsonSchema as Record<string, unknown>;

  // Walk the generated JSON Schema to assert zero Gemini-rejected constructs:
  // 1) No multi-primitive array `type` like ["string", "number"] (only nullable ["<prim>", "null"] allowed)
  // 2) No empty `type: "object"` without `properties`
  // 3) No nested `anyOf` unions
  const walk = (node: unknown, pointer: string) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${pointer}[${idx}]`));
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.type)) {
      const nonNull = obj.type.filter((t) => t !== 'null');
      assert.equal(
        nonNull.length,
        1,
        `${pointer}.type (${JSON.stringify(obj.type)}) must not mix multiple non-null primitive types (breaks Gemini OpenAPI schema)`
      );
    }
    if (obj.type === 'object') {
      assert.ok(
        obj.properties && Object.keys(obj.properties as Record<string, unknown>).length > 0,
        `${pointer} must not emit an empty object schema without properties`
      );
    }
    if (Array.isArray(obj.anyOf)) {
      for (const branch of obj.anyOf) {
        if (branch && typeof branch === 'object') {
          assert.equal(
            'anyOf' in (branch as Record<string, unknown>),
            false,
            `${pointer}.anyOf must not contain nested anyOf unions`
          );
        }
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      walk(v, `${pointer}.${k}`);
    }
  };
  walk(jsonSchema, '$');

  // Verify points has no brittle minItems/maxItems that would reject a whole batch on one empty array
  const elProps = (
    (jsonSchema.properties as Record<string, Record<string, unknown>>).elements.items as Record<string, unknown>
  ).properties as Record<string, Record<string, unknown>>;
  const pointsBranches = (elProps.points.anyOf as Array<Record<string, unknown>>) || [];
  const pointsArrayBranch = pointsBranches.find((b) => b.type === 'array');
  assert.ok(pointsArrayBranch, 'points must declare an array branch');
  assert.equal('minItems' in pointsArrayBranch, false);
  assert.equal('maxItems' in pointsArrayBranch, false);

  // Runtime coercion safety: null x/y, empty-string roughness, numeric fontFamily, object/numeric roundness, empty points
  const parsed = GENERATE_WIREFRAME_SKETCH_PARAMETERS.parse({
    elements: [
      {
        type: 'rectangle',
        x: null,
        y: '',
        width: null,
        roughness: '',
        opacity: '',
        fontFamily: 3,
        roundness: { type: 3 },
        points: [],
        label: '播客封面',
      },
      {
        type: 'rectangle',
        x: '120',
        y: 60,
        width: '200',
        height: '44',
        roundness: 0,
        fontFamily: 'sans',
        label: '直角按钮',
      },
    ],
  });
  assert.equal(parsed.elements[0].x, null, 'null x must not coerce to 0 in Zod');
  assert.equal(parsed.elements[0].y, undefined, 'empty string y must not coerce to 0 in Zod');
  assert.equal(parsed.elements[0].roughness, undefined, 'empty string roughness must not coerce to 0 in Zod');
  assert.equal(parsed.elements[0].fontFamily, '3');
  assert.equal(parsed.elements[0].roundness, true);
  assert.equal(parsed.elements[1].roundness, false);

  const normalized = normalizeAgentSketchElements(parsed.elements, 'wireframe-sketch');
  assert.equal(normalized[0].x, 80, 'null x must resolve to default 80');
  assert.equal(normalized[0].roughness, 1, 'empty roughness on wireframe-sketch must preserve roughness=1');
  assert.equal((normalized[0].label as Record<string, unknown>).fontFamily, 3);
  assert.equal('roundness' in normalized[1], false);
});

test('WCAG contrast guard, dark sketch CTAs, labeled lines, Version Studio diff, thumbnails, and dense prompt summaries work end-to-end', () => {
  // 1. Template color pairs: sticky note (#c9b35b on #fff19a), greybox media (#b8b8c2 on #e3e3e8),
  //    annotated SPEC badge (#d8482b on #fff5f2), dark sketch CTA without fillStyle, and labeled line
  const sketchChecks = normalizeAgentSketchElements(
    [
      {
        type: 'rectangle',
        x: 20,
        y: 20,
        width: 220,
        height: 90,
        backgroundColor: '#fff19a',
        strokeColor: '#c9b35b',
        fillStyle: 'solid',
        label: '便利贴批注说明',
      },
      {
        type: 'rectangle',
        x: 20,
        y: 130,
        width: 160,
        height: 44,
        backgroundColor: '#1c1b1a',
        strokeColor: '#1c1b1a',
        label: '立即收听',
      },
      {
        type: 'line',
        x: 40,
        y: 210,
        width: 360,
        height: 0,
        strokeStyle: 'dashed',
        strokeColor: '#c9c9cf',
        label: '分割线标题',
      },
    ],
    'wireframe-sketch'
  );

  // Sticky note auto-contrasts yellow-on-yellow to dark ink
  assert.equal((sketchChecks[0].label as Record<string, unknown>).strokeColor, '#2b2b28');
  // Dark CTA in wireframe-sketch stays solid (never black-on-black hachure) with white text
  assert.equal(sketchChecks[1].fillStyle, 'solid');
  assert.equal((sketchChecks[1].label as Record<string, unknown>).strokeColor, '#ffffff');
  // Labeled line emits the line (without Excalidraw-ignored label) + centered sibling text element
  assert.equal(sketchChecks[2].type, 'line');
  assert.equal('label' in sketchChecks[2], false);
  assert.equal(sketchChecks[3].type, 'text');
  assert.equal(sketchChecks[3].text, '分割线标题');
  assert.equal(sketchChecks[3].x, 220);
  assert.equal(sketchChecks[3].textAlign, 'center');
  assert.equal(sketchChecks[3].strokeColor, '#2b2b28');

  const annotatedChecks = normalizeAgentSketchElements(
    [
      {
        type: 'rectangle',
        x: 20,
        y: 20,
        width: 180,
        height: 120,
        backgroundColor: '#e3e3e8',
        strokeColor: '#b8b8c2',
        label: '专辑封面占位',
      },
      {
        type: 'ellipse',
        x: 240,
        y: 20,
        width: 32,
        height: 32,
        backgroundColor: '#fff5f2',
        strokeColor: '#d8482b',
        label: '1',
      },
    ],
    'wireframe-annotated'
  );
  // Greybox media placeholder auto-contrasts faint #b8b8c2 text on #e3e3e8 to #2b2b28
  assert.equal((annotatedChecks[0].label as Record<string, unknown>).strokeColor, '#2b2b28');
  // Annotated SPEC badge (#d8482b on #fff5f2, CR=4.01) keeps coral ink without override
  assert.equal((annotatedChecks[1].label as Record<string, unknown>).strokeColor, undefined);

  // 2. Large 460-element multi-screen scene works without truncation in BOTH Version Studio diff & Home thumbnail
  const elements460 = Array.from({ length: 4 }, (_, sIdx) => {
    const bx = 40 + sIdx * 420;
    return [
      { type: 'rectangle', x: bx, y: 40, width: 320, height: 640, label: `0${sIdx + 1} 屏幕` },
      { type: 'rectangle', x: bx + 16, y: 80, width: 160, height: 8, backgroundColor: '#d4d4dc', strokeColor: '#d4d4dc', roundness: false },
      ...(sIdx < 3
        ? [{ type: 'arrow', x: bx + 320, y: 320, points: [[0, 0], [45, 0], [45, 40], [100, 40]], strokeStyle: 'dashed', label: `步骤 ${sIdx + 1}` }]
        : []),
      ...Array.from({ length: 112 }, (_, j) => ({
        type: 'rectangle',
        x: bx + 16,
        y: 100 + (j % 12) * 42,
        width: 288,
        height: 32,
        label: `项 ${sIdx + 1}-${j + 1}`,
      })),
    ];
  }).flat();
  assert.equal(elements460.length, 459);

  const builtBefore = buildGeneratedSketchScene({ rawElements: elements460, templateSlug: 'wireframe-greybox' });
  const modifiedList = elements460.map((el, idx) =>
    idx === elements460.length - 1 ? { ...el, label: '项 4-112（已改）' } : el
  );
  const builtAfter = buildGeneratedSketchScene({ rawElements: modifiedList, templateSlug: 'wireframe-greybox' });

  const diff = analyzeSketchDiff(builtBefore.sceneJson, builtAfter.sceneJson);
  assert.equal(diff.beforeCount, 459, 'Version Studio diff must not truncate at legacy 240 cap');
  assert.equal(diff.afterCount, 459);
  assert.equal(diff.identical, false, 'edit on Screen 4 element #459 must be detected');
  assert.ok(diff.afterShapes.some((s) => s.kind === 'arrow' && s.dashed === true), 'dashed arrows must be preserved in diff');
  assert.ok(diff.afterShapes.some((s) => s.kind === 'rect' && s.h === 8), 'slim 8px lorem bars must not be inflated to 12px');

  const thumb = buildSketchThumbnailPreview(builtAfter.sceneJson);
  assert.ok(thumb);
  assert.equal(thumb.shapes.length, 459, 'Home thumbnail must not truncate at legacy 400 cap');
  assert.ok(
    thumb.shapes.some(
      (s) =>
        s.kind === 'arrow' &&
        s.dashed === true &&
        s.endArrowhead === 'arrow' &&
        Array.isArray(s.points) &&
        s.points.length === 4
    ),
    'Home thumbnail must preserve multi-point elbow arrow polylines, dashed style, and arrowheads'
  );
  assert.ok(thumb.shapes.some((s) => s.kind === 'rect' && s.h === 8));

  // 3. Dense single-screen greybox with 35 unnamed placeholder bars + 12 labeled bottom controls keeps ALL labeled controls in prompt summary
  const denseGreybox = buildGeneratedSketchScene({
    templateSlug: 'wireframe-greybox',
    rawElements: [
      { type: 'rectangle', x: 40, y: 40, width: 1080, height: 700, label: '播客单集工作台' },
      ...Array.from({ length: 35 }, (_, i) => ({
        type: 'rectangle',
        x: 60 + (i % 5) * 180,
        y: 80 + Math.floor(i / 5) * 20,
        width: 140,
        height: 8,
        backgroundColor: '#d4d4dc',
        strokeColor: '#d4d4dc',
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        type: 'rectangle',
        x: 60 + (i % 4) * 240,
        y: 500 + Math.floor(i / 4) * 56,
        width: 210,
        height: 44,
        label: `底部控件 ${i + 1}`,
      })),
    ],
  });
  const denseSummary = summarizeSketchForPrompt(denseGreybox.sceneJson);
  assert.match(denseSummary, /底部控件 12/, 'labeled bottom controls must not be starved out by unnamed placeholder bars');
});

test('historical wireframe-mobile-flow projects migrate cleanly across repository reads, patches, Agent merges, and UI compat without losing any sketch data', async () => {
  const historicalSketchScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'hist-phone-1', type: 'rectangle', x: 40, y: 40, width: 320, height: 640, label: { text: '01 历史发现页' } },
      { id: 'hist-arrow-1', type: 'arrow', x: 360, y: 320, width: 120, height: 0, points: [[0, 0], [120, 0]], strokeStyle: 'dashed', label: { text: '① 进入详情' } },
      { id: 'hist-phone-2', type: 'rectangle', x: 480, y: 40, width: 320, height: 640, label: { text: '02 历史详情页' } },
    ],
    appState: { viewBackgroundColor: '#f4f4f2', gridModeEnabled: true },
    files: {},
  });

  const makeLegacyProject = (overrides?: Partial<ProjectRecord['productGraph']>): ProjectRecord => ({
    id: 'proj-legacy-mobile-flow',
    workspaceId: 'ws-legacy-compat',
    name: '历史移动流程项目',
    slug: 'legacy-mobile-flow',
    activeStage: 'sketch',
    activeScreenFilePath: 'index.html',
    shareSlug: 'legacy-mobile-flow-live',
    sketchSceneJson: historicalSketchScene,
    productGraph: {
      brief: '移动端语音笔记应用',
      activeTensionId: 't1',
      tensionCards: [
        {
          id: 't1',
          title: '极简录音笔记',
          tagline: '一键记录灵感并自动转文字',
          persona: '通勤记录灵感的知识工作者',
          differentiator: '单手大按钮 + 离线转写',
          accentHint: '#141413',
          recommendedDesignSystem: 'clean',
        },
      ],
      genuiSurfaces: [],
      designSystemSlug: 'clean',
      wireframeTemplateSlug: 'wireframe-mobile-flow',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [],
      ...overrides,
    },
    files: {},
    versions: [
      {
        id: 'ver-legacy-sketch-1',
        projectId: 'proj-legacy-mobile-flow',
        parentVersionId: null,
        branchName: 'main',
        stage: 'sketch',
        kind: 'excalidraw_scene',
        filePath: 'sketch.excalidraw.json',
        label: '历史草图 v1',
        content: historicalSketchScene,
        createdAt: '2026-10-01T10:00:00.000Z',
      },
    ],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: '2026-10-01T10:00:00.000Z',
  });

  // 1. Direct normalizeProjectWireframeCompat maps legacy mobile-flow -> greybox + mobile + multi-flow without touching sketch/versions/sync
  const legacyRaw = makeLegacyProject();
  const migrated = normalizeProjectWireframeCompat(legacyRaw);
  assert.equal(migrated.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
  assert.deepEqual(migrated.productGraph.wireframeConfig, { device: 'mobile', layout: 'multi-flow' });
  assert.equal(migrated.sketchSceneJson, historicalSketchScene, 'historical sketchSceneJson must stay 100% intact');
  assert.equal(migrated.versions.length, 1);
  assert.equal(migrated.versions[0].content, historicalSketchScene, 'historical sketch versions must stay 100% intact');
  assert.deepEqual(evaluateStageWorkflow(migrated), evaluateStageWorkflow(legacyRaw), 'migration must never create false stage drift');

  // Non-legacy project returns exact same reference untouched
  const modernProj = makeLegacyProject({ wireframeTemplateSlug: 'wireframe-sketch', wireframeConfig: undefined });
  assert.equal(normalizeProjectWireframeCompat(modernProj), modernProj);

  // Explicit override on legacy project (e.g. desktop + auto) is respected
  const legacyDesktopOverride = normalizeProjectWireframeCompat(
    makeLegacyProject({ wireframeConfig: { device: 'desktop', layout: 'auto' } })
  );
  assert.equal(legacyDesktopOverride.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
  assert.deepEqual(legacyDesktopOverride.productGraph.wireframeConfig, { device: 'desktop', layout: 'multi-flow' });

  // 2. applyProjectPatch migrates even if a stale client tab sends back wireframe-mobile-flow or touches unrelated fields
  const patchedNameOnly = applyProjectPatch(legacyRaw, { name: '重命名后的历史项目' });
  assert.equal(patchedNameOnly.name, '重命名后的历史项目');
  assert.equal(patchedNameOnly.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
  assert.deepEqual(patchedNameOnly.productGraph.wireframeConfig, { device: 'mobile', layout: 'multi-flow' });
  assert.equal(patchedNameOnly.sketchSceneJson, historicalSketchScene);

  const patchedStaleTab = applyProjectPatch(legacyRaw, {
    productGraph: {
      ...legacyRaw.productGraph,
      wireframeTemplateSlug: 'wireframe-mobile-flow',
      wireframeConfig: { device: 'auto', layout: 'single' },
    },
  });
  assert.equal(patchedStaleTab.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
  assert.deepEqual(patchedStaleTab.productGraph.wireframeConfig, { device: 'mobile', layout: 'single' });

  // 3. mergeAgentResultIntoLatestProject preserves migrated config & historical sketch/versions
  const mergedLegacy = mergeAgentResultIntoLatestProject(legacyRaw, legacyRaw, 'sketch', legacyRaw);
  assert.equal(mergedLegacy.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
  assert.deepEqual(mergedLegacy.productGraph.wireframeConfig, { device: 'mobile', layout: 'multi-flow' });
  assert.equal(mergedLegacy.sketchSceneJson, historicalSketchScene);

  // 4. Repository persistence round-trip in an isolated temp HIDESIGN_DATA_DIR (never touches .hidesign-data/)
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-legacy-wf-'));
  const prevDir = process.env.HIDESIGN_DATA_DIR;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  try {
    await fs.writeFile(
      path.join(tmpDir, 'projects.json'),
      JSON.stringify({ projects: [legacyRaw] }, null, 2),
      'utf8'
    );

    const listed = await listProjects('ws-legacy-compat');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].productGraph.wireframeTemplateSlug, 'wireframe-greybox');
    assert.deepEqual(listed[0].productGraph.wireframeConfig, { device: 'mobile', layout: 'multi-flow' });
    assert.equal(listed[0].sketchSceneJson, historicalSketchScene);

    const byId = await getProjectById('proj-legacy-mobile-flow', 'ws-legacy-compat');
    assert.ok(byId);
    assert.equal(byId.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
    assert.deepEqual(byId.productGraph.wireframeConfig, { device: 'mobile', layout: 'multi-flow' });
    assert.equal(byId.versions.length, 1);

    const byShare = await getProjectByShareSlug('legacy-mobile-flow-live');
    assert.ok(byShare);
    assert.equal(byShare.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
    assert.deepEqual(byShare.productGraph.wireframeConfig, { device: 'mobile', layout: 'multi-flow' });

    const duplicated = await duplicateProject('proj-legacy-mobile-flow', 'ws-legacy-compat');
    assert.ok(duplicated);
    assert.equal(duplicated.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
    assert.deepEqual(duplicated.productGraph.wireframeConfig, { device: 'mobile', layout: 'multi-flow' });
    assert.equal(duplicated.sketchSceneJson, historicalSketchScene);
    assert.equal(duplicated.versions.length, 1);

    const updatedAtomic = await updateProjectAtomic(
      'proj-legacy-mobile-flow',
      'ws-legacy-compat',
      (existing) => {
        // existing passed into updater is already migrated cleanly
        assert.equal(existing.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
        assert.deepEqual(existing.productGraph.wireframeConfig, { device: 'mobile', layout: 'multi-flow' });
        return {
          ...existing,
          productGraph: {
            ...existing.productGraph,
            wireframeConfig: { ...existing.productGraph.wireframeConfig, device: 'desktop' },
          },
        };
      }
    );
    assert.ok(updatedAtomic);
    assert.equal(updatedAtomic.productGraph.wireframeTemplateSlug, 'wireframe-greybox');
    assert.deepEqual(updatedAtomic.productGraph.wireframeConfig, { device: 'desktop', layout: 'multi-flow' });
    assert.equal(updatedAtomic.sketchSceneJson, historicalSketchScene);
  } finally {
    if (prevDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
