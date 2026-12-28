import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyWireframePresetToSketchSceneJson,
  buildExplicitTweaksCss,
  buildExplicitTweaksVars,
  buildPrototypeDesignSystemCompatCss,
  buildPrototypeDesignSystemCompatCssForBundle,
  captureIdeaSnapshot,
  computeContrastRatio,
  computeIdeaContentRev,
  computeSketchContentRev,
  DEFAULT_DESIGN_TWEAKS,
  detectSketchConfigMismatch,
  dismissPrototypeDesignSystemDrift,
  evaluateStageWorkflow,
  getHtmlThemeAttributes,
  inferLegacyPrototypeBaselineDesignSystemSlug,
  isPrototypeDesignSystemOverridden,
  markPrototypeSynced,
  markReverseSyncedFromPrototype,
  prepareStageSyncBeforeActiveDesignSystemEdit,
  prepareStageSyncBeforeCustomDesignSystemEdit,
  prepareStageSyncBeforeDesignSystemMutation,
  resolveEffectiveThemePolarity,
  resolveWireframeConfig,
  stripProjectForListSummary,
  toProjectListSummary,
  translateUiText,
  type ProjectRecord,
} from '../packages/shared/src/index';
import {
  buildPrototypeDesignSystemCompatCss as kitBuildPrototypeDesignSystemCompatCss,
  buildStreamingPreviewShellHtml,
  injectHiDesignPreviewBridges,
} from '../packages/open-design-kit/src/edit-mode/inject';
import {
  createCustomDesignSystem,
  loadDesignSystemBundle,
} from '../packages/agent-core/src/assetsLoader';
import { executeUpdateDesignSystemTool } from '../packages/agent-core/src/orchestrator';
import { findHeadlessBrowserBinary } from '../packages/agent-core/src/websiteBrowserCapture';
import { buildPrototypeThumbnailSrcDoc } from '../apps/web/src/lib/thumbnailScale';
import {
  buildInteractiveMultiPageBundleHtml,
  buildReactTailwindComponent,
  buildStandaloneInlinedHtml,
} from '../apps/web/src/lib/exporters';
import {
  buildInteractiveNextJsBundle,
  buildInteractiveNextJsScreen,
  buildInteractiveVue3Bundle,
  buildInteractiveVue3Sfc,
} from '../apps/web/src/lib/interactiveCodeExporter';
import { buildMergedProductSpecDocument } from '../apps/web/src/lib/productSpecExporter';
import { sanitizePublicProject } from '../apps/web/src/lib/publicShare';
import {
  flushPendingProjectStoreWrites,
  importProjectFromArchive,
} from '../packages/db/src/index';

const ISOLATED_TEST_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'hidesign-ds-live-apply-test-')
);
process.env.HIDESIGN_DATA_DIR = ISOLATED_TEST_DATA_DIR;

test.after(async () => {
  await flushPendingProjectStoreWrites(ISOLATED_TEST_DATA_DIR).catch(() => undefined);
  await fsp.rm(ISOLATED_TEST_DATA_DIR, { recursive: true, force: true }).catch(() => undefined);
});

const BAKERY_DUOLINGO_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>今日出炉表 · 巷口烘焙</title>
  <style>
    :root {
      --bg: #ffffff;
      --surface: #f7f7f7;
      --fg: #3c3c3c;
      --muted: #666666;
      --border: #e5e5e5;
      --accent: #58cc02;
      --accent-on: #243b13;
      --deep: #58a700;
      --tint: #f0fae8;
      --radius-md: 16px;
      --font-display: "Feather Bold", "DIN Round Pro", "PingFang SC", sans-serif;
      --font-body: "Mona Sans", "PingFang SC", system-ui, sans-serif;
      --font-mono: ui-monospace, monospace;
    }
    body { margin: 0; background: var(--surface); color: var(--fg); font-family: var(--font-body); }
    .shell { background: var(--bg); }
    .card { border: 2px solid var(--border); border-radius: var(--radius-md); background: var(--bg); }
    .featured { background: var(--tint); }
    .primary { background: var(--accent); color: var(--accent-on); box-shadow: 0 4px 0 var(--deep); }
    h2 { font-family: var(--font-display); }
    :root {
      --font-sign: "Kaiti SC", "STKaiti", var(--font-display);
    }
    h1 { font-family: var(--font-sign); }
  </style>
</head>
<body>
  <div class="shell">
    <main data-hidesign-main="true">
      <div data-hidesign-state-view="populated">
        <h1>巷口烘焙</h1>
        <h2>今日出炉表</h2>
        <div class="card featured">海盐黄油卷</div>
        <button type="button" class="primary">立即预订</button>
      </div>
    </main>
  </div>
</body>
</html>`;

function makeBakeryProject(overrides?: Partial<ProjectRecord>): ProjectRecord {
  const baseProductGraph: ProjectRecord['productGraph'] = {
    brief: '社区手工烘焙店每日出炉预约与到店自提小程序',
    activeTensionId: 'batch',
    designSystemSlug: 'duolingo',
    designSystemLocked: true,
    wireframeTemplateSlug: 'wireframe-sketch',
    prototypeTemplateSlug: 'clean-saas',
    tweaks: {
      densityScale: 1,
      fontMood: 'design-system',
      darkMode: false,
      themePolarity: 'auto',
    },
    tensionCards: [
      {
        id: 'batch',
        title: '今日出炉表',
        tagline: '按炉次展示实时余量',
        persona: '社区居民',
        differentiator: '聚焦出炉批次而非外卖商城',
        recommendedDesignSystem: 'claude',
      },
    ],
    genuiSurfaces: [],
    screens: [
      {
        id: 'scr-1',
        code: '01',
        title: '今日出炉表',
        route: '/index',
        filePath: 'index.html',
        purpose: '首页选购',
      },
    ],
  };
  const productGraph = overrides?.productGraph ?? baseProductGraph;
  return {
    id: 'proj-bakery-ds-switch',
    workspaceId: 'ws-ds-switch',
    name: '巷口烘焙 · 今日出炉',
    slug: 'bakery-today',
    activeStage: 'idea',
    productGraph,
    sketchSceneJson: '',
    activeScreenFilePath: 'index.html',
    files: {
      'index.html': BAKERY_DUOLINGO_HTML,
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    stageSync: {
      prototypeSyncedIdeaRev: computeIdeaContentRev(productGraph),
      prototypeSyncedSketchRev: '',
      prototypeBaseline: captureIdeaSnapshot(productGraph),
      prototypeSyncedAt: '2026-12-28T08:10:56.031Z',
    },
    shareSlug: 'share-bakery-ds',
    updatedAt: '2026-12-28T13:42:54.495Z',
    ...overrides,
  };
}

test('Un-switched prototype preserves author :root customizations while switched Design System overrides stale :root across all hosts & exporters', async () => {
  const [duolingoBundle, claudeBundle, spotifyBundle] = await Promise.all([
    loadDesignSystemBundle('duolingo'),
    loadDesignSystemBundle('claude'),
    loadDesignSystemBundle('spotify'),
  ]);

  // 1. Un-switched baseline project (designSystemSlug === prototypeBaseline.designSystemSlug === 'duolingo')
  const baselineProj = makeBakeryProject();
  assert.equal(isPrototypeDesignSystemOverridden(baselineProj), false);
  const baseWf = evaluateStageWorkflow(baselineProj);
  assert.equal(baseWf.prototypeDesignSystemChanged, false);
  assert.equal(baseWf.showPrototypeDesignSystemBanner, false);
  assert.equal(
    buildExplicitTweaksCss(baselineProj.productGraph.tweaks, duolingoBundle.tokensCss, 'auto', {
      designSystemOverride: isPrototypeDesignSystemOverridden(baselineProj),
    }),
    '',
    'un-switched default tweaks must emit empty override CSS so author :root tweaks (e.g. Kaiti signage) stay intact'
  );

  // 2. Switch Stage 1 Step 04 Visual Design System from Duolingo -> Claude
  const switchedProj: ProjectRecord = {
    ...baselineProj,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(baselineProj, 'claude'),
    productGraph: {
      ...baselineProj.productGraph,
      designSystemSlug: 'claude',
    },
  };
  assert.equal(isPrototypeDesignSystemOverridden(switchedProj), true);
  const switchedWf = evaluateStageWorkflow(switchedProj);
  assert.equal(switchedWf.prototypeDesignSystemChanged, true);
  assert.equal(switchedWf.showPrototypeDesignSystemBanner, true);
  assert.equal(switchedWf.showPrototypeSyncBanner, false, 'must not raise hard stale alarm');
  assert.equal(switchedWf.stageStatus.prototype, 'synced');

  // Summary shell for Home cards must also preserve isPrototypeDesignSystemOverridden
  const summaryShell = stripProjectForListSummary(toProjectListSummary(switchedProj));
  assert.equal(
    isPrototypeDesignSystemOverridden(summaryShell),
    true,
    'listSummaryOnly shell must preserve designSystemOverride for Home cover thumbnails'
  );

  const claudeVars = buildExplicitTweaksVars(
    switchedProj.productGraph.tweaks,
    claudeBundle.tokensCss,
    'auto',
    { designSystemOverride: true }
  );
  assert.equal(claudeVars['--bg'], '#f5f4ed');
  assert.equal(claudeVars['--accent'], '#c96442');
  assert.equal(claudeVars['--fg'], '#141413');
  assert.equal(claudeVars['--ink'], '#141413', '--ink alias must override stale prototype --ink');
  assert.equal(claudeVars['--radius-md'], '12px');
  assert.equal(claudeVars['--radius'], '12px', '--radius alias must sync with --radius-md');
  assert.ok(claudeVars['--font-display']?.length > 0);
  assert.ok(claudeVars['--font-body']?.length > 0);
  assert.equal(claudeVars['--font'], claudeVars['--font-body']);
  assert.ok(
    claudeVars['--tint']?.includes('#c96442'),
    'secondary --tint must derive from new accent instead of staying Duolingo green #f0fae8'
  );
  assert.ok(
    claudeVars['--deep'] && !claudeVars['--deep'].includes('#58a700'),
    'secondary --deep must derive from new accent instead of staying Duolingo #58a700'
  );
  assert.equal(
    '--font-sign' in claudeVars,
    false,
    'default design-system fontMood must not clobber bespoke --font-sign (which falls back to var(--font-display))'
  );

  const claudeOverrideCss = buildExplicitTweaksCss(
    switchedProj.productGraph.tweaks,
    claudeBundle.tokensCss,
    'auto',
    { designSystemOverride: true }
  );
  assert.ok(claudeOverrideCss.includes('--accent:#c96442'));
  assert.ok(claudeOverrideCss.includes('color-scheme:light'));

  // 3. Verify post-author placement across Live Preview, Thumbnail/FlowCanvas, Standalone HTML, Bundle, React, Next.js, Vue 3, and Product Spec
  const liveDoc = injectHiDesignPreviewBridges(BAKERY_DUOLINGO_HTML, {
    designTokensCss: claudeBundle.tokensCss,
    explicitTweaksCss: claudeOverrideCss,
    designSystemOverride: true,
    effectiveTheme: 'light',
  });
  assert.ok(
    liveDoc.indexOf('id="hidesign-user-tweaks"') > liveDoc.indexOf('--accent: #58cc02'),
    'switched DS override block must appear AFTER prototype author <style>'
  );

  const thumbDoc = buildPrototypeThumbnailSrcDoc({
    html: BAKERY_DUOLINGO_HTML,
    tokensCss: claudeBundle.tokensCss,
    tweaks: switchedProj.productGraph.tweaks,
    designSystemOverride: true,
  });
  assert.ok(
    thumbDoc.indexOf('id="hidesign-user-tweaks"') > thumbDoc.indexOf('--accent: #58cc02'),
    'thumbnail/flow-canvas srcDoc must place switched DS overrides AFTER author <style>'
  );

  const standaloneHtml = buildStandaloneInlinedHtml(
    BAKERY_DUOLINGO_HTML,
    claudeBundle.tokensCss,
    switchedProj.productGraph.tweaks,
    { designSystemOverride: true }
  );
  assert.ok(
    standaloneHtml.indexOf('id="hidesign-user-tweaks"') >
      standaloneHtml.indexOf('--accent: #58cc02'),
    'standalone exported HTML must place switched DS overrides AFTER author <style>'
  );

  const bundleHtml = buildInteractiveMultiPageBundleHtml(switchedProj, claudeBundle.tokensCss);
  assert.ok(
    bundleHtml.includes('--accent:#c96442'),
    'interactive multi-page bundle export must include switched DS override tokens'
  );

  const reactCode = buildReactTailwindComponent({
    componentName: 'BakeryIndex',
    html: BAKERY_DUOLINGO_HTML,
    tokensCss: claudeBundle.tokensCss,
    tweaks: switchedProj.productGraph.tweaks,
    designSystemSlug: 'claude',
    designSystemOverride: true,
  });
  assert.ok(
    reactCode.indexOf('--accent:#c96442') > reactCode.indexOf('--accent: #58cc02'),
    'React Tailwind component export must place switched DS overrides AFTER author styles'
  );

  const nextEntries = buildInteractiveNextJsBundle({
    project: switchedProj,
    tokensCss: claudeBundle.tokensCss,
  });
  const nextGlobals = nextEntries.find((e) => e.name === 'nextjs/app/globals.css')?.content || '';
  assert.ok(
    nextGlobals.indexOf('--accent:#c96442') > nextGlobals.indexOf('--accent: #58cc02'),
    'Next.js globals.css must place switched DS overrides AFTER extracted screen styles'
  );

  const vueSfc = buildInteractiveVue3Sfc({
    project: switchedProj,
    filePath: 'index.html',
    tokensCss: claudeBundle.tokensCss,
    standaloneStyles: true,
  });
  assert.ok(
    vueSfc.sfcCode.indexOf('--accent:#c96442') > vueSfc.sfcCode.indexOf('--accent: #58cc02'),
    'Vue 3 standalone SFC must place switched DS overrides AFTER extracted screen styles'
  );

  const vueBundle = buildInteractiveVue3Bundle({
    project: switchedProj,
    tokensCss: claudeBundle.tokensCss,
  });
  const vueTokens = vueBundle.find((e) => e.name === 'vue/src/assets/tokens.css')?.content || '';
  assert.ok(vueTokens.includes('--accent:#c96442'));
  const vueBundledView = vueBundle.find((e) => e.name.startsWith('vue/src/views/'))?.content || '';
  assert.ok(
    vueBundledView.indexOf('--accent:#c96442') > vueBundledView.indexOf('--accent: #58cc02'),
    'Vue 3 bundle view SFC must also place switched DS overrides AFTER view author styles'
  );

  const specDoc = buildMergedProductSpecDocument(switchedProj, {
    tokensCss: claudeBundle.tokensCss,
    designMd: claudeBundle.designMd,
  });
  assert.ok(specDoc.html.includes('hidesign-user-tweaks'));

  // 4. Switch Light -> Native-Dark (Spotify) AND Native-Dark -> Light (Duolingo) in 'auto' polarity
  const darkVars = buildExplicitTweaksVars(
    DEFAULT_DESIGN_TWEAKS,
    spotifyBundle.tokensCss,
    'auto',
    { designSystemOverride: true }
  );
  assert.equal(darkVars['--bg'], '#121212');
  assert.equal(darkVars['--accent'], '#1ed760');
  const darkAttrs = getHtmlThemeAttributes(DEFAULT_DESIGN_TWEAKS, spotifyBundle.tokensCss, 'auto', {
    designSystemOverride: true,
  });
  assert.equal(darkAttrs.effectivePolarity, 'dark');
  assert.equal(darkAttrs.hasDarkClass, true);
  assert.equal(darkAttrs.dataTheme, 'dark');

  const darkOrigHtml =
    '<!doctype html><html class="dark app" data-theme="dark" data-mode="dark"><head><style>:root{--bg:#121212;--fg:#fff;--accent:#1ed760}</style></head><body><h1>Dark</h1></body></html>';
  const switchedToLightDoc = injectHiDesignPreviewBridges(darkOrigHtml, {
    designTokensCss: duolingoBundle.tokensCss,
    explicitTweaksCss: buildExplicitTweaksCss(
      DEFAULT_DESIGN_TWEAKS,
      duolingoBundle.tokensCss,
      'auto',
      { designSystemOverride: true }
    ),
    effectiveTheme: 'light',
    designSystemOverride: true,
  });
  assert.match(switchedToLightDoc, /<html[^>]*data-theme="light"/);
  assert.doesNotMatch(
    switchedToLightDoc.match(/<html[^>]*>/)?.[0] || '',
    /\bdark\b.*class=|class="[^"]*\bdark\b/,
    'switching from dark prototype to light DS must strip stale .dark class on <html>'
  );
});

test('Editing the active Custom Design System (via UI or Agent update_design_system) activates live token override & dismissal lifecycle cleanly', async () => {
  const custom = await createCustomDesignSystem(
    {
      name: '巷口蓝印规范',
      description: '暖白底色与蓝印主色',
      bgColor: '#F7F7F2',
      surfaceColor: '#FFFFFF',
      inkColor: '#202839',
      mutedColor: '#596477',
      accentColor: '#2448A6',
      radiusPx: 12,
      skipLlmEnrichment: true,
    },
    'ws-custom-edit'
  );

  let proj = makeBakeryProject({
    workspaceId: 'ws-custom-edit',
    productGraph: {
      ...makeBakeryProject().productGraph,
      designSystemSlug: custom.slug,
    },
  });

  // Before editing custom DS: slug matches baseline, no override needed
  assert.equal(isPrototypeDesignSystemOverridden(proj), false);
  assert.equal(evaluateStageWorkflow(proj).prototypeDesignSystemChanged, false);

  // Agent calls update_design_system on the active custom DS without changing slug
  const toolRes = await executeUpdateDesignSystemTool(
    proj,
    {
      slug: custom.slug,
      accentColor: '#C96442',
      radiusPx: 18,
    },
    {
      emit: () => {},
      actionsTaken: [],
    }
  );
  assert.equal(toolRes.ok, true);
  assert.equal(proj.productGraph.designSystemSlug, custom.slug);
  assert.equal(
    isPrototypeDesignSystemOverridden(proj),
    true,
    'editing active custom DS tokens must mark prototype DS overridden even when slug is unchanged'
  );
  const wfAfterEdit = evaluateStageWorkflow(proj);
  assert.equal(wfAfterEdit.prototypeDesignSystemChanged, true);
  assert.equal(wfAfterEdit.showPrototypeDesignSystemBanner, true);

  // Dismissing soft DS banner hides banner while keeping live CSS token override active!
  proj = {
    ...proj,
    stageSync: dismissPrototypeDesignSystemDrift(proj),
  };
  const wfAfterDismiss = evaluateStageWorkflow(proj);
  assert.equal(
    wfAfterDismiss.prototypeDesignSystemChanged,
    true,
    'dismissing restyle banner must keep live CSS token override active'
  );
  assert.equal(wfAfterDismiss.showPrototypeDesignSystemBanner, false);

  // Another edit to the active custom DS re-surfaces the soft banner with updated key
  proj = {
    ...proj,
    stageSync: prepareStageSyncBeforeActiveDesignSystemEdit(proj, '2026-12-28T15:00:00.000Z'),
  };
  assert.equal(evaluateStageWorkflow(proj).showPrototypeDesignSystemBanner, true);

  // Full AI restyle / markPrototypeSynced clears override & banner cleanly
  proj = {
    ...proj,
    stageSync: markPrototypeSynced(proj, '2026-12-28T15:05:00.000Z'),
  };
  assert.equal(isPrototypeDesignSystemOverridden(proj), false);
  assert.equal(evaluateStageWorkflow(proj).prototypeDesignSystemChanged, false);
  assert.equal(evaluateStageWorkflow(proj).showPrototypeDesignSystemBanner, false);
});

test('Stage 2 applyWireframePresetToSketchSceneJson live-restyles Excalidraw scenes in 0ms with 100% computeSketchContentRev invariance & detectSketchConfigMismatch accuracy', () => {
  const handDrawnScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    appState: {
      viewBackgroundColor: '#fbf6ec',
      gridModeEnabled: true,
      currentItemRoughness: 1,
      currentItemFontFamily: 5,
    },
    elements: [
      {
        id: 'frame-1',
        type: 'rectangle',
        x: 40,
        y: 40,
        width: 360,
        height: 740,
        strokeColor: '#2b2620',
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeWidth: 2,
        roughness: 1,
        version: 2,
        versionNonce: 111,
      },
      {
        id: 'cta-1',
        type: 'rectangle',
        x: 64,
        y: 680,
        width: 312,
        height: 48,
        strokeColor: '#2b2620',
        backgroundColor: '#e5e0d8',
        fillStyle: 'hachure',
        strokeWidth: 2,
        roughness: 1,
        version: 1,
        versionNonce: 112,
      },
      {
        id: 'title-1',
        type: 'text',
        x: 64,
        y: 64,
        width: 180,
        height: 28,
        text: '今日出炉表',
        originalText: '今日出炉表',
        fontFamily: 5,
        fontSize: 20,
        strokeColor: '#2b2620',
        version: 1,
        versionNonce: 113,
      },
      {
        id: 'code-1',
        type: 'text',
        x: 64,
        y: 108,
        width: 90,
        height: 20,
        text: '#A042',
        originalText: '#A042',
        fontFamily: 3,
        fontSize: 14,
        strokeColor: '#2b2620',
        version: 1,
        versionNonce: 114,
      },
      {
        id: 'note-1',
        type: 'rectangle',
        x: 440,
        y: 60,
        width: 240,
        height: 280,
        strokeColor: '#2b2620',
        backgroundColor: '#fff19a',
        fillStyle: 'solid',
        strokeWidth: 2,
        roughness: 1,
        version: 1,
        versionNonce: 115,
      },
      {
        id: 'arrow-1',
        type: 'arrow',
        x: 400,
        y: 380,
        width: 120,
        height: 0,
        points: [
          [0, 0],
          [120, 0],
        ],
        strokeColor: '#574f44',
        strokeStyle: 'solid',
        strokeWidth: 2,
        roughness: 1,
        endArrowhead: 'arrow',
        version: 1,
        versionNonce: 116,
      },
    ],
  });

  const revBefore = computeSketchContentRev(handDrawnScene);
  assert.ok(revBefore.length > 0);

  // Switch Hand-Drawn Sketch -> Annotated Redline Spec
  const annotatedJson = applyWireframePresetToSketchSceneJson(
    handDrawnScene,
    'wireframe-annotated',
    'wireframe-sketch'
  );
  assert.equal(
    computeSketchContentRev(annotatedJson),
    revBefore,
    'restyling wireframe visual preset must preserve semantic sketch revision (zero false Prototype drift)'
  );
  const annotated = JSON.parse(annotatedJson);
  assert.equal(annotated.appState.viewBackgroundColor, '#f6f6f7');
  assert.equal(annotated.appState.gridModeEnabled, false);
  const annCta = annotated.elements.find((e: any) => e.id === 'cta-1');
  assert.equal(annCta.roughness, 0);
  assert.equal(annCta.fillStyle, 'solid');
  assert.equal(annCta.strokeWidth, 1);
  const annTitle = annotated.elements.find((e: any) => e.id === 'title-1');
  assert.equal(annTitle.fontFamily, 2);
  const annCode = annotated.elements.find((e: any) => e.id === 'code-1');
  assert.equal(annCode.fontFamily, 3, 'explicit monospace text must remain fontFamily=3');
  const annNote = annotated.elements.find((e: any) => e.id === 'note-1');
  assert.equal(annNote.backgroundColor, '#fff19a', 'sticky callout fill must remain intact');
  const annArrow = annotated.elements.find((e: any) => e.id === 'arrow-1');
  assert.equal(annArrow.strokeColor, '#d8482b', 'annotated preset uses coral redline arrows');
  assert.equal(annArrow.strokeStyle, 'dashed');

  // Switch Annotated -> Hand-Drawn Sketch back
  const backToSketchJson = applyWireframePresetToSketchSceneJson(
    annotatedJson,
    'wireframe-sketch',
    'wireframe-annotated'
  );
  assert.equal(computeSketchContentRev(backToSketchJson), revBefore);
  const backToSketch = JSON.parse(backToSketchJson);
  assert.equal(backToSketch.appState.viewBackgroundColor, '#fbf6ec');
  assert.equal(backToSketch.appState.gridModeEnabled, true);
  assert.equal(backToSketch.elements.find((e: any) => e.id === 'cta-1').fillStyle, 'hachure');
  assert.equal(backToSketch.elements.find((e: any) => e.id === 'cta-1').roughness, 1);
  assert.equal(backToSketch.elements.find((e: any) => e.id === 'title-1').fontFamily, 5);
  assert.equal(backToSketch.elements.find((e: any) => e.id === 'arrow-1').strokeStyle, 'solid');

  // detectSketchConfigMismatch: 1 mobile portrait screen (360x740) + 1 yellow sticky note (ignored!)
  const mismatchMulti = detectSketchConfigMismatch(
    handDrawnScene,
    resolveWireframeConfig('wireframe-sketch', { device: 'mobile', layout: 'multi-flow' })
  );
  assert.equal(mismatchMulti.deviceMismatch, false);
  assert.equal(mismatchMulti.layoutMismatch, true);
  assert.equal(mismatchMulti.hasMismatch, true);

  const mismatchDesktop = detectSketchConfigMismatch(
    handDrawnScene,
    resolveWireframeConfig('wireframe-sketch', { device: 'desktop', layout: 'single' })
  );
  assert.equal(mismatchDesktop.deviceMismatch, true);
  assert.equal(mismatchDesktop.layoutMismatch, false);
  assert.equal(mismatchDesktop.hasMismatch, true);
});

test('Tweaks densityScale scales standard --space-* ladder and new bilingual notifications translate with zero CJK leaks', () => {
  const scaledVars = buildExplicitTweaksVars({
    densityScale: 1.25,
    fontMood: 'design-system',
    darkMode: false,
  });
  assert.equal(scaledVars['--pad-scale'], '1.25');
  assert.equal(scaledVars['--space-4'], '20px');
  assert.equal(scaledVars['--space-6'], '30px');

  const enLiveToast = translateUiText(
    '已应用设计规范：Duolingo（原型配色与字体已实时生效）',
    'en'
  );
  assert.equal(
    enLiveToast,
    'Applied design system: Duolingo (colors & fonts live on prototype)'
  );
  assert.doesNotMatch(enLiveToast, /[\u4e00-\u9fff]/);
});

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

class MiniCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
      }
    });
  }

  static async connect(url: string): Promise<MiniCdpClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error(`WS connect failed: ${url}`)), {
        once: true,
      });
    });
    return new MiniCdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 10000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = any>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(`CDP eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res?.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

test('Headless Chrome real computed-style proof: live 0ms Design System hot-swap overrides prototype :root across Light & Dark systems', async (t) => {
  const chromeInfo = findHeadlessBrowserBinary();
  if (!chromeInfo) {
    t.skip('Headless Chrome binary not available on this machine');
    return;
  }

  const [duolingoBundle, claudeBundle, spotifyBundle] = await Promise.all([
    loadDesignSystemBundle('duolingo'),
    loadDesignSystemBundle('claude'),
    loadDesignSystemBundle('spotify'),
  ]);

  // Mount initial iframe with Duolingo prototype switched to Claude via SSR/srcDoc override,
  // then live postMessage hot-swap to Spotify (dark) and back to Duolingo (baseline reset)!
  const claudeCss = buildExplicitTweaksCss(DEFAULT_DESIGN_TWEAKS, claudeBundle.tokensCss, 'auto', {
    designSystemOverride: true,
  });
  const initialSrcDoc = injectHiDesignPreviewBridges(BAKERY_DUOLINGO_HTML, {
    designTokensCss: claudeBundle.tokensCss,
    explicitTweaksCss: claudeCss,
    effectiveTheme: 'light',
    designSystemOverride: true,
    filePath: 'index.html',
  });

  const hostHtml = `<!doctype html><html><body><iframe id="f" sandbox="allow-scripts allow-forms"></iframe><script>
    document.getElementById('f').srcdoc = ${JSON.stringify(initialSrcDoc).replace(/<\//g, '<\\/')};
  </script></body></html>`;

  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(hostHtml);
  });
  const httpPort = await getFreePort();
  await new Promise<void>((resolve) => srv.listen(httpPort, '127.0.0.1', () => resolve()));

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-ds-chrome-'));
  let chrome: ReturnType<typeof spawn> | null = null;
  let pageCdp: MiniCdpClient | null = null;
  try {
    const linuxContainerArgs =
      process.platform === 'linux'
        ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        : [];
    chrome = spawn(
      chromeInfo.executablePath,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        ...linuxContainerArgs,
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-proxy-server',
        '--disable-extensions',
        '--disable-default-apps',
        '--disable-background-networking',
        '--disable-sync',
        '--mute-audio',
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );

    const cdpPort = await new Promise<number>((resolve, reject) => {
      let stderrBuf = '';
      let settled = false;
      const launchTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Error(
            `Headless Chrome CDP launch timed out after 20s. stderr: ${stderrBuf.slice(-1200)}`
          )
        );
      }, 20_000);
      chrome?.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return;
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 32_768) stderrBuf = stderrBuf.slice(-16_384);
        const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+/);
        if (m) {
          settled = true;
          clearTimeout(launchTimer);
          resolve(Number(m[1]));
        }
      });
      chrome?.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(launchTimer);
        reject(err);
      });
      chrome?.once('exit', (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(launchTimer);
        reject(
          new Error(
            `Headless Chrome exited before CDP ready (code=${code}, signal=${signal}). stderr: ${stderrBuf.slice(-1200)}`
          )
        );
      });
    });

    let pageWs = '';
    const pageDeadline = Date.now() + 15_000;
    while (Date.now() < pageDeadline) {
      try {
        const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
          r.json()
        )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
        const hit = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
        if (hit?.webSocketDebuggerUrl) {
          pageWs = hit.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // wait for Chrome HTTP target list
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(pageWs, 'Expected Headless Chrome page CDP target');
    pageCdp = await MiniCdpClient.connect(pageWs);
    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');
    await pageCdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` });

    const readFrameComputed = async () => {
      let frameWs = '';
      const frameDeadline = Date.now() + 15_000;
      while (Date.now() < frameDeadline) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
          const hit = list.find(
            (x) => x.type === 'iframe' && x.url === 'about:srcdoc' && x.webSocketDebuggerUrl
          );
          if (hit?.webSocketDebuggerUrl) {
            frameWs = hit.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.ok(frameWs, 'Expected OOP sandboxed srcdoc iframe CDP target');
      const fc = await MiniCdpClient.connect(frameWs);
      try {
        return await fc.evalJson<{
          shellBg: string;
          ctaBg: string;
          cardRadius: string;
          hasDark: boolean;
          dataTheme: string | null;
        }>(`(() => {
          const shell = document.querySelector('.shell');
          const cta = document.querySelector('.primary');
          const card = document.querySelector('.card');
          if (!shell || !cta || !card) return { shellBg: '', ctaBg: '', cardRadius: '', hasDark: false, dataTheme: null };
          return {
            shellBg: getComputedStyle(shell).backgroundColor,
            ctaBg: getComputedStyle(cta).backgroundColor,
            cardRadius: getComputedStyle(card).borderRadius,
            hasDark: document.documentElement.classList.contains('dark'),
            dataTheme: document.documentElement.getAttribute('data-theme'),
          };
        })()`);
      } finally {
        fc.close();
      }
    };

    // Wait for initial Claude override paint: --bg #f5f4ed = rgb(245, 244, 237), --accent #c96442 = rgb(201, 100, 66), --radius-md 12px
    let snap = await readFrameComputed();
    for (let i = 0; i < 25 && !snap.ctaBg; i += 1) {
      await new Promise((r) => setTimeout(r, 60));
      snap = await readFrameComputed();
    }
    assert.equal(snap.shellBg, 'rgb(245, 244, 237)', 'Claude --bg (#f5f4ed) must paint on .shell');
    assert.equal(snap.ctaBg, 'rgb(201, 100, 66)', 'Claude --accent (#c96442) must override Duolingo #58cc02 on .primary');
    assert.equal(snap.cardRadius, '12px', 'Claude --radius-md (12px) must override Duolingo 16px on .card');
    assert.equal(snap.hasDark, false);

    // Live 0ms postMessage switch to native-dark Spotify (#121212 = rgb(18, 18, 18), #1ed760 = rgb(30, 215, 96))
    const spotifyVars = buildExplicitTweaksVars(
      DEFAULT_DESIGN_TWEAKS,
      spotifyBundle.tokensCss,
      'auto',
      { designSystemOverride: true }
    );
    const spotifyInfo = resolveEffectiveThemePolarity(
      DEFAULT_DESIGN_TWEAKS,
      spotifyBundle.tokensCss,
      'auto'
    );
    await pageCdp.evalJson(`(() => {
      const win = document.getElementById('f').contentWindow;
      win.postMessage({ type: 'HIDESIGN_UPDATE_DESIGN_TOKENS', css: ${JSON.stringify(spotifyBundle.tokensCss)} }, '*');
      win.postMessage({ type: 'HIDESIGN_SET_THEME', polarity: 'auto', effectivePolarity: ${JSON.stringify(spotifyInfo.effectivePolarity)}, designSystemOverride: true }, '*');
      win.postMessage({ type: 'HIDESIGN_UPDATE_TOKENS', cssVars: ${JSON.stringify(spotifyVars)} }, '*');
    })()`);

    for (let i = 0; i < 30; i += 1) {
      snap = await readFrameComputed();
      if (snap.ctaBg === 'rgb(30, 215, 96)') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(snap.shellBg, 'rgb(18, 18, 18)', 'Spotify dark --bg (#121212) must hot-swap live at 0ms');
    assert.equal(snap.ctaBg, 'rgb(30, 215, 96)', 'Spotify --accent (#1ed760) must hot-swap live at 0ms');
    assert.equal(snap.hasDark, true);
    assert.equal(snap.dataTheme, 'dark');

    // Switch back to original baseline Duolingo (designSystemOverride: false, cssVars: {}) -> cleanly restores author :root (#fff, #58cc02 = rgb(88, 204, 2), 16px) & strips .dark!
    await pageCdp.evalJson(`(() => {
      const win = document.getElementById('f').contentWindow;
      win.postMessage({ type: 'HIDESIGN_UPDATE_DESIGN_TOKENS', css: ${JSON.stringify(duolingoBundle.tokensCss)} }, '*');
      win.postMessage({ type: 'HIDESIGN_SET_THEME', polarity: 'auto', effectivePolarity: 'light', designSystemOverride: false }, '*');
      win.postMessage({ type: 'HIDESIGN_UPDATE_TOKENS', cssVars: {} }, '*');
    })()`);

    for (let i = 0; i < 30; i += 1) {
      snap = await readFrameComputed();
      if (snap.ctaBg === 'rgb(88, 204, 2)') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(snap.shellBg, 'rgb(255, 255, 255)', 'returning to baseline DS must restore author :root --bg');
    assert.equal(snap.ctaBg, 'rgb(88, 204, 2)', 'returning to baseline DS must restore author :root --accent (#58cc02)');
    assert.equal(snap.cardRadius, '16px', 'returning to baseline DS must restore author :root --radius-md (16px)');
    assert.equal(snap.hasDark, false);
  } finally {
    pageCdp?.close();
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise<void>((resolve) => chrome?.once('exit', () => resolve()));
      chrome.kill('SIGKILL');
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 1500))]);
    }
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fsp
      .rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
      .catch(() => undefined);
  }
});

test('Public Share sanitization strips private stageSync while preserving live designSystemOverride (except on pinned historical version snapshots)', () => {
  const baselineProj = makeBakeryProject();
  const baselinePub = sanitizePublicProject(baselineProj);
  assert.equal('workspaceId' in baselinePub, false);
  assert.equal('stageSync' in baselinePub, false);
  assert.equal(isPrototypeDesignSystemOverridden(baselinePub), false);

  const switchedProj: ProjectRecord = {
    ...baselineProj,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(baselineProj, 'spotify'),
    productGraph: {
      ...baselineProj.productGraph,
      designSystemSlug: 'spotify',
    },
  };
  const switchedPub = sanitizePublicProject(switchedProj);
  assert.equal('workspaceId' in switchedPub, false, 'workspaceId must remain stripped');
  assert.equal('stageSync' in switchedPub, false, 'internal stageSync must remain stripped');
  assert.equal(
    isPrototypeDesignSystemOverridden(switchedPub),
    true,
    'PublicSharePage must receive precomputed designSystemOverride=true when DS was switched'
  );

  // Pinned historical version snapshot must NOT apply post-hoc live DS override
  const pinnedProj: ProjectRecord = {
    ...switchedProj,
    versions: [
      {
        id: 'ver-hist-1',
        projectId: switchedProj.id,
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: 'Initial Duolingo build',
        content: BAKERY_DUOLINGO_HTML,
        createdAt: '2026-12-28T08:10:00.000Z',
      },
    ],
    shareConfig: {
      pinnedVersionId: 'ver-hist-1',
    },
  };
  const pinnedPub = sanitizePublicProject(pinnedProj);
  assert.equal('stageSync' in pinnedPub, false);
  assert.equal(
    isPrototypeDesignSystemOverridden(pinnedPub),
    false,
    'pinned historical snapshot shares must render as-authored without post-hoc DS override'
  );
});

test('Edited Custom Design System remembers override across A -> edit -> B -> A round-trips and inactive-baseline edits', async () => {
  const custom = await createCustomDesignSystem(
    {
      name: '静听蓝印自建规范',
      description: '自建测试规范',
      bgColor: '#F7F7F2',
      surfaceColor: '#FFFFFF',
      inkColor: '#202839',
      mutedColor: '#596477',
      accentColor: '#2448A6',
      radiusPx: 12,
      skipLlmEnrichment: true,
    },
    'ws-custom-roundtrip'
  );

  // Case A: Baseline is custom DS -> edit custom DS -> switch to Spotify -> switch BACK to custom DS
  let proj = makeBakeryProject({
    workspaceId: 'ws-custom-roundtrip',
    productGraph: {
      ...makeBakeryProject().productGraph,
      designSystemSlug: custom.slug,
    },
  });
  assert.equal(isPrototypeDesignSystemOverridden(proj), false);

  proj = {
    ...proj,
    stageSync: prepareStageSyncBeforeCustomDesignSystemEdit(
      proj,
      custom.slug,
      '2026-12-28T16:00:00.000Z'
    ),
  };
  assert.equal(isPrototypeDesignSystemOverridden(proj), true);
  assert.equal(evaluateStageWorkflow(proj).prototypeDesignSystemChanged, true);

  // Switch away to Spotify
  proj = {
    ...proj,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(proj, 'spotify'),
    productGraph: {
      ...proj.productGraph,
      designSystemSlug: 'spotify',
    },
  };
  assert.equal(isPrototypeDesignSystemOverridden(proj), true);

  // Switch BACK to edited baseline custom DS -> must STILL be overridden!
  proj = {
    ...proj,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(proj, custom.slug),
    productGraph: {
      ...proj.productGraph,
      designSystemSlug: custom.slug,
    },
  };
  assert.equal(
    isPrototypeDesignSystemOverridden(proj),
    true,
    'switching away and back to an edited baseline Custom Design System must keep override active'
  );
  assert.equal(evaluateStageWorkflow(proj).prototypeDesignSystemChanged, true);

  // Case B: Baseline is built-in Duolingo -> switch to custom DS -> edit custom DS -> switch back to Duolingo
  let duoBase = makeBakeryProject({ workspaceId: 'ws-custom-roundtrip' });
  duoBase = {
    ...duoBase,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(duoBase, custom.slug),
    productGraph: {
      ...duoBase.productGraph,
      designSystemSlug: custom.slug,
    },
  };
  duoBase = {
    ...duoBase,
    stageSync: prepareStageSyncBeforeCustomDesignSystemEdit(
      duoBase,
      custom.slug,
      '2026-12-28T16:10:00.000Z'
    ),
  };
  assert.equal(isPrototypeDesignSystemOverridden(duoBase), true);

  duoBase = {
    ...duoBase,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(duoBase, 'duolingo'),
    productGraph: {
      ...duoBase.productGraph,
      designSystemSlug: 'duolingo',
    },
  };
  assert.equal(
    isPrototypeDesignSystemOverridden(duoBase),
    false,
    'returning to unedited Duolingo baseline must cleanly restore override=false'
  );

  // Case C: Baseline is custom DS, currently switched to Duolingo, then custom DS is edited via Agent while inactive
  let inactiveEditProj = makeBakeryProject({
    workspaceId: 'ws-custom-roundtrip',
    productGraph: {
      ...makeBakeryProject().productGraph,
      designSystemSlug: custom.slug,
    },
  });
  inactiveEditProj = {
    ...inactiveEditProj,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(inactiveEditProj, 'duolingo'),
    productGraph: {
      ...inactiveEditProj.productGraph,
      designSystemSlug: 'duolingo',
    },
  };
  const updRes = await executeUpdateDesignSystemTool(
    inactiveEditProj,
    {
      slug: custom.slug,
      accentColor: '#DC2626',
    },
    { emit: () => {}, actionsTaken: [] }
  );
  assert.equal(updRes.ok, true);
  // Now user switches back from Duolingo -> custom.slug
  inactiveEditProj = {
    ...inactiveEditProj,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(inactiveEditProj, custom.slug),
    productGraph: {
      ...inactiveEditProj.productGraph,
      designSystemSlug: custom.slug,
    },
  };
  assert.equal(
    isPrototypeDesignSystemOverridden(inactiveEditProj),
    true,
    'editing baseline Custom DS while inactive must keep override active upon switching back'
  );
});

test('Multi-screen partial sync and reverse-sync to Idea never prematurely clear designSystemOverride for un-restyled screens', () => {
  const base = makeBakeryProject({
    files: {
      'index.html': BAKERY_DUOLINGO_HTML,
      'checkout.html': BAKERY_DUOLINGO_HTML,
      'pickup.html': BAKERY_DUOLINGO_HTML,
    },
  });
  let switched: ProjectRecord = {
    ...base,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(base, 'spotify'),
    productGraph: {
      ...base.productGraph,
      designSystemSlug: 'spotify',
    },
  };
  assert.equal(isPrototypeDesignSystemOverridden(switched), true);

  // 1. Reverse-syncing Prototype copy/features back to Idea must NOT overwrite prototypeBaseline.designSystemSlug to spotify
  const afterReverse = {
    ...switched,
    stageSync: markReverseSyncedFromPrototype(switched, 'idea', '2026-12-28T17:00:00.000Z'),
  };
  assert.equal(
    isPrototypeDesignSystemOverridden(afterReverse),
    true,
    'markReverseSyncedFromPrototype must preserve prototypeBaseline.designSystemSlug when DS override is active'
  );
  assert.equal(afterReverse.stageSync?.prototypeBaseline?.designSystemSlug, 'duolingo');

  // 2. Partial multi-screen sync (1 of 3 screens updated so far) must preserve DS override for remaining screens
  const afterScreen1 = {
    ...switched,
    stageSync: markPrototypeSynced(switched, '2026-12-28T17:05:00.000Z', {
      preserveDesignSystemOverride: true,
    }),
  };
  assert.equal(
    isPrototypeDesignSystemOverridden(afterScreen1),
    true,
    'partial multi-screen sync must not clear DS override before all pre-existing screens are restyled'
  );

  // 3. Final screen updated (preserveDesignSystemOverride: false) advances baseline to spotify & clears override
  const afterAllScreens = {
    ...afterScreen1,
    stageSync: markPrototypeSynced(afterScreen1, '2026-12-28T17:06:00.000Z', {
      preserveDesignSystemOverride: false,
    }),
  };
  assert.equal(isPrototypeDesignSystemOverridden(afterAllScreens), false);
  assert.equal(afterAllScreens.stageSync?.prototypeBaseline?.designSystemSlug, 'spotify');
});

test('importProjectFromArchive activates designSystemOverride on fallback to claude and avoids false drift on collision-disambiguated custom DS slugs', async () => {
  // 1. Legacy archive without stageSync whose missing custom DS falls back to 'claude'
  const legacyArchive = makeBakeryProject({
    stageSync: undefined,
    productGraph: {
      ...makeBakeryProject().productGraph,
      designSystemSlug: 'custom-missing-brand-xyz',
    },
  });
  const importedFallback = await importProjectFromArchive(legacyArchive, {
    workspaceId: 'ws-import-ds-test',
    designSystemSlugOverride: 'claude',
    designSystemOverrideIsFallback: true,
  });
  assert.equal(importedFallback.productGraph.designSystemSlug, 'claude');
  assert.equal(
    importedFallback.stageSync?.prototypeBaseline?.designSystemSlug,
    'custom-missing-brand-xyz'
  );
  assert.equal(
    isPrototypeDesignSystemOverridden(importedFallback),
    true,
    'fallback to claude on legacy archive import must immediately activate designSystemOverride'
  );

  // 2. Archive with embedded custom DS whose slug was disambiguated on import (same DS, new unique slug)
  const embeddedArchive = makeBakeryProject({
    productGraph: {
      ...makeBakeryProject().productGraph,
      designSystemSlug: 'custom-bakery-orig',
    },
    stageSync: {
      prototypeSyncedIdeaRev: 'rev1',
      prototypeSyncedSketchRev: '',
      prototypeBaseline: {
        ...captureIdeaSnapshot(makeBakeryProject().productGraph),
        designSystemSlug: 'custom-bakery-orig',
      },
      sketchSyncedIdeaRev: 'rev1',
      sketchBaseline: {
        ...captureIdeaSnapshot(makeBakeryProject().productGraph),
        designSystemSlug: 'custom-bakery-orig',
      },
    },
  });
  const importedRenamed = await importProjectFromArchive(embeddedArchive, {
    workspaceId: 'ws-import-ds-test',
    designSystemSlugOverride: 'custom-bakery-orig-a9f2',
    designSystemOverrideIsFallback: false,
  });
  assert.equal(importedRenamed.productGraph.designSystemSlug, 'custom-bakery-orig-a9f2');
  assert.equal(
    importedRenamed.stageSync?.prototypeBaseline?.designSystemSlug,
    'custom-bakery-orig-a9f2'
  );
  assert.equal(
    importedRenamed.stageSync?.sketchBaseline?.designSystemSlug,
    'custom-bakery-orig-a9f2'
  );
  assert.equal(
    isPrototypeDesignSystemOverridden(importedRenamed),
    false,
    'slug disambiguation of an embedded custom DS must not trigger false DS drift'
  );
});

test('Next.js & Vue 3 exporters sync dark/light theme attributes on screen wrappers and root <html>, real-project secondary aliases emit, and custom semantic sketch boxes stay solid', async () => {
  const spotifyBundle = await loadDesignSystemBundle('spotify');
  const base = makeBakeryProject();
  const switchedToDark: ProjectRecord = {
    ...base,
    stageSync: prepareStageSyncBeforeDesignSystemMutation(base, 'spotify'),
    productGraph: {
      ...base.productGraph,
      designSystemSlug: 'spotify',
    },
  };

  // 1. Next.js single screen + bundle layout.tsx dark theme attrs
  const nextScreen = buildInteractiveNextJsScreen({
    project: switchedToDark,
    filePath: 'index.html',
    tokensCss: spotifyBundle.tokensCss,
  });
  assert.match(nextScreen.pageTsx, /data-theme="dark"/);
  assert.match(nextScreen.pageTsx, /\bdark\b/);

  const nextBundle = buildInteractiveNextJsBundle({
    project: switchedToDark,
    tokensCss: spotifyBundle.tokensCss,
  });
  const nextLayout = nextBundle.find((e) => e.name === 'nextjs/app/layout.tsx')?.content || '';
  assert.match(nextLayout, /<html lang="zh-CN" className="dark" data-theme="dark" data-mode="dark">/);

  // 2. Vue 3 single SFC + bundle index.html dark theme attrs
  const vueSfc = buildInteractiveVue3Sfc({
    project: switchedToDark,
    filePath: 'index.html',
    tokensCss: spotifyBundle.tokensCss,
    standaloneStyles: true,
  });
  assert.match(vueSfc.sfcCode, /data-theme="dark"/);
  assert.match(vueSfc.sfcCode, /\bdark\b/);

  const vueBundle = buildInteractiveVue3Bundle({
    project: switchedToDark,
    tokensCss: spotifyBundle.tokensCss,
  });
  const vueIndex = vueBundle.find((e) => e.name === 'vue/index.html')?.content || '';
  assert.match(vueIndex, /<html lang="zh-CN" class="dark" data-theme="dark" data-mode="dark">/);

  // 3. Real-project secondary custom property aliases
  const vars = buildExplicitTweaksVars(
    DEFAULT_DESIGN_TWEAKS,
    spotifyBundle.tokensCss,
    'auto',
    { designSystemOverride: true }
  );
  for (const aliasKey of [
    '--hover',
    '--hover-strong',
    '--off',
    '--faint',
    '--hair',
    '--hair-2',
    '--pressed',
    '--accent-tint',
    '--accent-line',
    '--r-sm',
    '--r-md',
    '--r-card',
    '--r-lg',
    '--r-pill',
  ]) {
    assert.ok(vars[aliasKey]?.length > 0, `Expected secondary alias ${aliasKey} to be emitted`);
  }

  // 4. Custom user-colored semantic diagram groups in Excalidraw retain strokeColor, backgroundColor, AND fillStyle='solid'
  const semanticScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    appState: { viewBackgroundColor: '#f5f5f7', gridModeEnabled: false },
    elements: [
      {
        id: 'wf-card',
        type: 'rectangle',
        x: 40,
        y: 40,
        width: 240,
        height: 80,
        strokeColor: '#1c1b1a',
        backgroundColor: '#e5e0d8',
        fillStyle: 'solid',
        strokeWidth: 1,
        roughness: 0,
      },
      {
        id: 'status-ok',
        type: 'rectangle',
        x: 40,
        y: 140,
        width: 120,
        height: 40,
        strokeColor: '#4f8a4f',
        backgroundColor: '#b7e4c7',
        fillStyle: 'solid',
        strokeWidth: 1,
        roughness: 0,
      },
      {
        id: 'status-err',
        type: 'rectangle',
        x: 180,
        y: 140,
        width: 120,
        height: 40,
        strokeColor: '#b33a3a',
        backgroundColor: '#f0c9c9',
        fillStyle: 'solid',
        strokeWidth: 1,
        roughness: 0,
      },
      {
        id: 'status-blue',
        type: 'rectangle',
        x: 40,
        y: 200,
        width: 120,
        height: 40,
        strokeColor: '#2448a6',
        backgroundColor: '#edf2ff',
        fillStyle: 'solid',
        strokeWidth: 1,
        roughness: 0,
      },
    ],
  });

  const switchedSketch = JSON.parse(
    applyWireframePresetToSketchSceneJson(semanticScene, 'wireframe-sketch', 'wireframe-greybox')
  );
  const wfCard = switchedSketch.elements.find((e: any) => e.id === 'wf-card');
  assert.equal(wfCard.fillStyle, 'hachure', 'neutral wireframe accent fill converts to hachure');
  for (const [id, stroke, bg] of [
    ['status-ok', '#4f8a4f', '#b7e4c7'],
    ['status-err', '#b33a3a', '#f0c9c9'],
    ['status-blue', '#2448a6', '#edf2ff'],
  ] as const) {
    const el = switchedSketch.elements.find((e: any) => e.id === id);
    assert.equal(el.strokeColor, stroke);
    assert.equal(el.backgroundColor, bg);
    assert.equal(
      el.fillStyle,
      'solid',
      `custom semantic box ${id} must preserve solid fillStyle instead of turning into hachure`
    );
  }
});

// ============================================================================
// Real-world Prototype Visual Fidelity & Cross-Polarity Compat Harmonization
// ============================================================================

const REAL_BAKERY_GREEN_VAR_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>今日出炉表 · 巷口烘焙</title>
  <style>
    :root{--bg:#fff;--surface:#f7f7f7;--fg:#3c3c3c;--muted:#666;--border:#e5e5e5;--accent:#58cc02;--accent-on:#243b13;--deep:#58a700;--tint:#f0fae8;--green:#326205;--radius-md:16px;--font-display:"Feather Bold","DIN Round Pro","PingFang SC","Microsoft YaHei",sans-serif;--font-body:"Mona Sans","PingFang SC","Microsoft YaHei",system-ui,sans-serif;--font-mono:ui-monospace,monospace}
    body{margin:0;background:var(--surface);color:var(--fg);font:15px/1.7 var(--font-body)}
    .shell{max-width:520px;min-height:100dvh;margin:auto;background:var(--bg);border-inline:2px solid var(--border)}
    header{display:flex;align-items:center;justify-content:space-between;padding:12px 24px;border-bottom:2px solid var(--border)}
    header strong{color:var(--green);display:flex;align-items:center;gap:8px;font-size:17px}
    h1,h2,h3{font-family:var(--font-display);margin:0;font-weight:800}
    h1{font-size:32px;color:#292929}
    .accent{color:var(--green)}
    .card{border:2px solid var(--border);border-radius:var(--radius-md);padding:12px 14px;background:var(--bg)}
    .featured{background:var(--tint);border-color:#9dd56c}
    .time{font:800 23px/1.3 var(--font-display);color:#292929}
    .badge{color:var(--green);font-size:12px;font-weight:800}
    .bread{width:52px;height:50px;border-radius:12px;background:#fbefdb}
    .low{color:#875006}
    button{font:750 14px/1.35 var(--font-body);color:var(--fg);border:2px solid var(--border);border-radius:12px;background:var(--bg);box-shadow:0 4px 0 #d7d7d7}
    button:hover:not(:disabled){background:var(--surface);border-color:#adadad}
    button:focus-visible{outline:3px solid var(--green);outline-offset:3px}
    .add{color:var(--green);border-color:#b9dca2}
    .primary{background:var(--accent);border-color:var(--accent);color:var(--accent-on);box-shadow:0 4px 0 var(--deep)}
    .primary:hover:not(:disabled){background:#89e219;border-color:var(--deep)}
    .slot[aria-pressed=true]{background:var(--tint);border-color:#9dd56c;color:var(--green);box-shadow:0 4px 0 #9dd56c}
    .notice{padding:12px 14px;background:#fff4da;border-radius:12px;color:#70460a}
    .success{background:var(--tint);border:2px solid #9dd56c;border-radius:var(--radius-md);padding:18px;color:var(--green)}
  </style>
  <style>:root{--font-sign:"Kaiti SC","STKaiti",var(--font-display)}h1{font-family:var(--font-sign)}</style>
</head>
<body>
  <div class="shell">
    <header><strong id="brand">巷口烘焙</strong><button type="button" id="history-btn">买单记录 ›</button></header>
    <main data-hidesign-main="true">
      <section data-hidesign-state-view="populated">
        <h1>今日出炉</h1>
        <div class="notice">5 分钟暂留提示</div>
        <article class="card featured">
          <div><span class="time">10:30</span> <small class="badge">最近可订 · 已出炉</small></div>
          <div class="bread"></div>
          <h3>原味可颂</h3>
          <small class="low">仅剩 2 个</small>
          <button type="button" class="add">+</button>
        </article>
        <button type="button" class="slot" aria-pressed="true">10:30–11:00 已选</button>
        <div class="success">取餐码 4816</div>
        <button type="button" class="primary">去预订 ›</button>
      </section>
    </main>
  </div>
</body>
</html>`;

test('buildPrototypeDesignSystemCompatCss shared/kit parity, semantic status preservation, cross-polarity neutral/dark adaptation, and CSS parser safety', async () => {
  // 1. Exact parity between @hidesign/shared and @hidesign/open-design-kit implementations
  const antStatusKanbanHtml = `<!doctype html><html><head><style>
    :root {
      --bg:#fff; --surface:#f5f7fa; --fg:#111827; --muted:#606d80; --border:#e5e9ef;
      --accent:#1677ff; --accent-on:#fff;
      --blue:#095cce; --bluewash:#eaf3ff; --today:#f4f8fe; --handle:#b8cbe4;
      --green:#18784b; --amber:#925500; --red:#b42328;
      --success:var(--green); --danger:var(--red);
    }
    .btn { background:#fff; color:var(--fg); }
    .btn-primary { background:var(--fg); color:#fff; }
    .cta { background:var(--accent); color:white; }
  </style></head><body></body></html>`;

  const darkPodcastHtml = `<!doctype html><html><head><style>
    :root { --bg:#121212; --surface:#181818; --fg:#ffffff; --muted:#b3b3b3; --tc:#a6a6a6; --accent:#1ed760; }
    body { background:#0a0a0a; color:var(--fg); }
    .tx { color:#dcdcdc; }
    .hl-q { background:transparent; color:#f0f0f0; }
    .sheet { background:#1a1a1a; border-top:1px solid rgba(255,255,255,.12); }
    .playbtn { background:#ffffff; color:#000; }
  </style></head><body></body></html>`;

  const stickyNoteAndEdgeCss = `
    /* comment with fake block { color: #9dd56c; --green: #326205 } */
    :root {
      --bg:#f5f5f7; --surface:#ffffff; --fg:#1d1d1f; --accent:#0071e3;
      --white:#fff; --sand:#ebe8de; --blocked-bg:#fffaf5;
      --note-yellow:#fdf1c2; --note-yellow-fg:#5b4a1c;
    }
    @keyframes flash { 0% { background:#eef6ff; } 100% { background:#fff; } }
    .art { background-image: url("data:image/svg+xml;utf8,<svg fill='#0071e3'/>"); }
    @media (min-width: 480px) {
      .hero-title { color: #1d1d1f; }
    }
  `;

  for (const sample of [
    REAL_BAKERY_GREEN_VAR_HTML,
    antStatusKanbanHtml,
    darkPodcastHtml,
    stickyNoteAndEdgeCss,
    '<div>no style tag html</div>',
    '',
  ]) {
    assert.equal(
      kitBuildPrototypeDesignSystemCompatCss(sample),
      buildPrototypeDesignSystemCompatCss(sample),
      'open-design-kit and @hidesign/shared compat CSS generators must stay 100% identical'
    );
  }

  // 2. Duolingo bakery (`--green: #326205` shares hue with `--accent: #58cc02`) remaps `--green` -> `var(--accent-ink)`
  const bakeryCompat = buildPrototypeDesignSystemCompatCss(REAL_BAKERY_GREEN_VAR_HTML);
  assert.match(bakeryCompat, /--green:var\(--accent-ink\)/);
  assert.match(bakeryCompat, /:where\(\[data-hidesign-ds-override="true"\]\)\s+h1\{[^}]*color:var\(--fg\)/);
  assert.match(bakeryCompat, /:where\(\[data-hidesign-ds-override="true"\]\)\s+\.featured\{[^}]*border-color:var\(--accent-line\)/);
  assert.match(bakeryCompat, /:where\(\[data-hidesign-ds-override="true"\]\)\s+button\{[^}]*box-shadow:0 4px 0 var\(--border\)/);
  // Self-contained `.notice` and warm `.bread` tile must NOT be altered
  assert.ok(!bakeryCompat.includes('.notice{'), 'self-contained .notice banner must not be rewritten');
  assert.ok(!bakeryCompat.includes('.bread{'), 'warm bakery illustration tile .bread must not be rewritten');

  // 3. Ant kanban (`--accent: #1677ff` blue): `--blue` / `--bluewash` / `--today` remap to accent tokens,
  // while distinct semantic status `--green` / `--amber` / `--red` are NEVER turned into `--accent-ink`!
  const antCompat = buildPrototypeDesignSystemCompatCss(antStatusKanbanHtml);
  assert.match(antCompat, /--blue:var\(--accent-ink\)/);
  assert.match(antCompat, /--bluewash:var\(--tint\)/);
  assert.match(antCompat, /--today:var\(--tint\)/);
  assert.ok(!/--green:var\(--accent/.test(antCompat), 'semantic status --green must never map to brand accent');
  assert.ok(!/--amber:var\(--accent/.test(antCompat), 'semantic status --amber must never map to brand accent');
  assert.ok(!/--red:var\(--accent/.test(antCompat), 'semantic status --red must never map to brand accent');
  // `.btn-primary` preserves `background: var(--fg)` cascade over `.btn` on dark theme and maps `color: var(--bg)`
  assert.match(
    antCompat,
    /:where\(\[data-hidesign-ds-override="true"\]\[data-theme="dark"\]\)\s+\.btn-primary\{background:var\(--fg\);color:var\(--bg\);\}/
  );
  // `.cta` (`color: white` on `background: var(--accent)`) maps to `var(--accent-on)`
  assert.match(
    antCompat,
    /:where\(\[data-hidesign-ds-override="true"\]\)\s+\.cta\{background:var\(--accent\);color:var\(--accent-on\);\}/
  );

  // 4. Sticky-note paired `--note-yellow` + `--note-yellow-fg` stays untouched while `--white`, `--sand`, `--blocked-bg` adapt on dark
  const edgeCompat = buildPrototypeDesignSystemCompatCss(stickyNoteAndEdgeCss);
  assert.match(edgeCompat, /--white:var\(--surface\)/);
  assert.match(edgeCompat, /--sand:var\(--surface-subtle\)/);
  assert.match(edgeCompat, /--blocked-bg:var\(--surface(?:-subtle)?\)/);
  assert.ok(!edgeCompat.includes('--note-yellow'), 'paired sticky-note tokens must stay self-contained');
  assert.ok(!edgeCompat.includes('@keyframes'), '@keyframes blocks must never be rewritten');
  assert.ok(!edgeCompat.includes('data:image/svg+xml'), 'url(...) data URIs must never be rewritten');
  assert.match(edgeCompat, /@media\s*\(min-width:\s*480px\)/, '@media rules must preserve media wrapper');

  // 5. Dark-authored podcast prototype switched to Light DS adapts dark `#0a0a0a` / `#1a1a1a` surfaces & `#dcdcdc` / `#f0f0f0` inks while preserving self-contained `.playbtn`
  const darkCompat = buildPrototypeDesignSystemCompatCss(darkPodcastHtml);
  assert.match(darkCompat, /\[data-theme="light"\][^{]*\{[^}]*background:var\(--bg\)/);
  assert.match(darkCompat, /\[data-theme="light"\][^{]*\.tx\{color:var\(--fg-2\);\}/);
  assert.match(darkCompat, /\[data-theme="light"\][^{]*\.hl-q\{color:var\(--fg\);\}/);
  assert.ok(!darkCompat.includes('.playbtn'), 'self-contained .playbtn (#000 on #ffffff) must stay untouched');

  // 6. All hosts & exporters stamp `data-hidesign-ds-override="true"` and include compat CSS + brand aliases when overridden
  const claudeBundle = await loadDesignSystemBundle('claude');
  const switchedProj = makeBakeryProject({
    files: { 'index.html': REAL_BAKERY_GREEN_VAR_HTML, 'checkout.html': REAL_BAKERY_GREEN_VAR_HTML },
    productGraph: {
      ...makeBakeryProject().productGraph,
      designSystemSlug: 'claude',
      screens: [
        { id: 's1', code: '01', title: '今日出炉', route: '/', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '预订明细', route: '/checkout', filePath: 'checkout.html', purpose: '' },
      ],
    },
    stageSync: {
      prototypeSyncedIdeaRev: 'rev1',
      prototypeBaseline: {
        briefHash: 'bh',
        activeTensionId: 't1',
        activeTensionTitle: '今日出炉',
        scopeKey: 'sk',
        scopeLabels: ['今日出炉'],
        designSystemSlug: 'duolingo',
      },
    },
  });

  const thumbDoc = buildPrototypeThumbnailSrcDoc({
    html: REAL_BAKERY_GREEN_VAR_HTML,
    tokensCss: claudeBundle.tokensCss,
    designSystemOverride: true,
  });
  assert.match(thumbDoc, /data-hidesign-ds-override="true"/);
  assert.match(thumbDoc, /id="hidesign-ds-compat"/);
  assert.match(thumbDoc, /--green:var\(--accent-ink\)/);

  // `<html>`-less fragment still sets `data-hidesign-ds-override` via head sync script
  const fragmentDoc = injectHiDesignPreviewBridges(
    '<style>:root{--accent:#58cc02;--green:#326205}.b{color:var(--green)}</style><div class="b">Hi</div>',
    {
      designTokensCss: claudeBundle.tokensCss,
      explicitTweaksCss: buildExplicitTweaksCss(DEFAULT_DESIGN_TWEAKS, claudeBundle.tokensCss, 'auto', {
        designSystemOverride: true,
      }),
      effectiveTheme: 'light',
      designSystemOverride: true,
    }
  );
  assert.match(fragmentDoc, /setAttribute\('data-hidesign-ds-override','true'\)/);
  assert.match(fragmentDoc, /--green:var\(--accent-ink\)/);

  const standaloneHtml = buildStandaloneInlinedHtml(
    REAL_BAKERY_GREEN_VAR_HTML,
    claudeBundle.tokensCss,
    DEFAULT_DESIGN_TWEAKS,
    { designSystemOverride: true }
  );
  assert.match(standaloneHtml, /data-hidesign-ds-override="true"/);
  assert.match(standaloneHtml, /id="hidesign-ds-compat"/);

  const reactCode = buildReactTailwindComponent({
    componentName: 'BakeryHome',
    html: REAL_BAKERY_GREEN_VAR_HTML,
    tokensCss: claudeBundle.tokensCss,
    tweaks: DEFAULT_DESIGN_TWEAKS,
    designSystemSlug: 'claude',
    designSystemOverride: true,
  });
  assert.match(reactCode, /data-hidesign-ds-override="true"/);
  assert.match(reactCode, /--green:var\(--accent-ink\)/);

  const nextFiles = buildInteractiveNextJsBundle({
    project: switchedProj,
    tokensCss: claudeBundle.tokensCss,
  });
  const nextHomePage = nextFiles.find((f) => f.name === 'nextjs/app/page.tsx')?.content || '';
  const nextGlobals = nextFiles.find((f) => f.name === 'nextjs/app/globals.css')?.content || '';
  assert.match(nextHomePage, /data-hidesign-ds-override="true"/);
  assert.match(nextGlobals, /--green:var\(--accent-ink\)/);
  // Bundle deduplication: 2 identical screen styles must emit `--green:var(--accent-ink)` only once
  assert.equal((nextGlobals.match(/--green:var\(--accent-ink\)/g) || []).length, 1);

  const vueFiles = buildInteractiveVue3Bundle({
    project: switchedProj,
    tokensCss: claudeBundle.tokensCss,
  });
  const vueHome = vueFiles.find((f) => f.name.endsWith('.vue'))?.content || '';
  assert.match(vueHome, /data-hidesign-ds-override="true"/);
  assert.match(vueHome, /--green:var\(--accent-ink\)/);
  assert.equal(
    buildPrototypeDesignSystemCompatCssForBundle([REAL_BAKERY_GREEN_VAR_HTML, REAL_BAKERY_GREEN_VAR_HTML]),
    buildPrototypeDesignSystemCompatCss(REAL_BAKERY_GREEN_VAR_HTML)
  );
});

test('Headless Chrome real computed-style & WCAG contrast proof on real bakery stylesheet (--green, #292929, #9dd56c, #d7d7d7, .low) across Claude, Stripe, Spotify & Duolingo reset', async (t) => {
  const chromeInfo = findHeadlessBrowserBinary();
  if (!chromeInfo) {
    t.skip('Headless Chrome binary not available on this machine');
    return;
  }

  const [duolingoBundle, claudeBundle, stripeBundle, spotifyBundle] = await Promise.all([
    loadDesignSystemBundle('duolingo'),
    loadDesignSystemBundle('claude'),
    loadDesignSystemBundle('stripe'),
    loadDesignSystemBundle('spotify'),
  ]);

  const claudeCss = buildExplicitTweaksCss(DEFAULT_DESIGN_TWEAKS, claudeBundle.tokensCss, 'auto', {
    designSystemOverride: true,
  });
  const initialSrcDoc = injectHiDesignPreviewBridges(REAL_BAKERY_GREEN_VAR_HTML, {
    designTokensCss: claudeBundle.tokensCss,
    explicitTweaksCss: claudeCss,
    effectiveTheme: 'light',
    designSystemOverride: true,
    filePath: 'index.html',
  });

  const hostHtml = `<!doctype html><html><body><iframe id="f" sandbox="allow-scripts allow-forms"></iframe><script>
    document.getElementById('f').srcdoc = ${JSON.stringify(initialSrcDoc).replace(/<\//g, '<\\/')};
  </script></body></html>`;

  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(hostHtml);
  });
  const httpPort = await getFreePort();
  await new Promise<void>((resolve) => srv.listen(httpPort, '127.0.0.1', () => resolve()));

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-ds-bakery-chrome-'));
  let chrome: ReturnType<typeof spawn> | null = null;
  let pageCdp: MiniCdpClient | null = null;

  const rgbStrToHex6 = (rgbStr: string): string => {
    const m = rgbStr.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
    assert.ok(m, `Expected rgb() computed color, got: ${rgbStr}`);
    const toH = (v: string) => Math.max(0, Math.min(255, Math.round(Number(v)))).toString(16).padStart(2, '0');
    return `#${toH(m[1])}${toH(m[2])}${toH(m[3])}`;
  };

  try {
    const linuxContainerArgs =
      process.platform === 'linux'
        ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        : [];
    chrome = spawn(
      chromeInfo.executablePath,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        ...linuxContainerArgs,
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-proxy-server',
        '--disable-extensions',
        '--disable-default-apps',
        '--disable-background-networking',
        '--disable-sync',
        '--mute-audio',
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );

    const cdpPort = await new Promise<number>((resolve, reject) => {
      let stderrBuf = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Chrome CDP timeout: ${stderrBuf.slice(-1200)}`));
      }, 20_000);
      chrome?.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return;
        stderrBuf += chunk.toString('utf8');
        const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+/);
        if (m) {
          settled = true;
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      chrome?.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      chrome?.once('exit', (code, sig) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}/${sig}): ${stderrBuf.slice(-1200)}`));
      });
    });

    let pageWs = '';
    const pageDeadline = Date.now() + 15_000;
    while (Date.now() < pageDeadline) {
      try {
        const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
          r.json()
        )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const hit = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
        if (hit?.webSocketDebuggerUrl) {
          pageWs = hit.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(pageWs, 'Expected Headless Chrome page CDP target');
    pageCdp = await MiniCdpClient.connect(pageWs);
    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');
    await pageCdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` });

    const readBakeryFrame = async () => {
      let frameWs = '';
      const frameDeadline = Date.now() + 15_000;
      while (Date.now() < frameDeadline) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
          const hit = list.find(
            (x) => x.type === 'iframe' && x.url === 'about:srcdoc' && x.webSocketDebuggerUrl
          );
          if (hit?.webSocketDebuggerUrl) {
            frameWs = hit.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.ok(frameWs, 'Expected OOP sandboxed srcdoc iframe CDP target');
      const fc = await MiniCdpClient.connect(frameWs);
      try {
        return await fc.evalJson<{
          dsOverrideAttr: string | null;
          shellBg: string;
          brandColor: string;
          h1Color: string;
          timeColor: string;
          badgeColor: string;
          addColor: string;
          addBorder: string;
          featuredBorder: string;
          slotColor: string;
          successColor: string;
          lowColor: string;
          breadBg: string;
          noticeBg: string;
          noticeColor: string;
          historyBtnShadow: string;
          primaryBg: string;
          primaryColor: string;
          primaryShadow: string;
        }>(`(() => {
          const cs = (s, p) => {
            const el = document.querySelector(s);
            return el ? getComputedStyle(el)[p] : '';
          };
          return {
            dsOverrideAttr: document.documentElement.getAttribute('data-hidesign-ds-override'),
            shellBg: cs('.shell', 'backgroundColor'),
            brandColor: cs('header strong', 'color'),
            h1Color: cs('h1', 'color'),
            timeColor: cs('.time', 'color'),
            badgeColor: cs('.badge', 'color'),
            addColor: cs('.add', 'color'),
            addBorder: cs('.add', 'borderColor'),
            featuredBorder: cs('.featured', 'borderColor'),
            slotColor: cs('.slot[aria-pressed="true"]', 'color'),
            successColor: cs('.success', 'color'),
            lowColor: cs('.low', 'color'),
            breadBg: cs('.bread', 'backgroundColor'),
            noticeBg: cs('.notice', 'backgroundColor'),
            noticeColor: cs('.notice', 'color'),
            historyBtnShadow: cs('#history-btn', 'boxShadow'),
            primaryBg: cs('.primary', 'backgroundColor'),
            primaryColor: cs('.primary', 'color'),
            primaryShadow: cs('.primary', 'boxShadow'),
          };
        })()`);
      } finally {
        fc.close();
      }
    };

    // 1. Initial Claude (Light) override: terracotta brand ink (not Duolingo #326205 = rgb(50, 98, 5)), WCAG >= 4.5:1
    let snap = await readBakeryFrame();
    for (let i = 0; i < 30 && !snap.brandColor; i += 1) {
      await new Promise((r) => setTimeout(r, 80));
      snap = await readBakeryFrame();
    }
    assert.equal(snap.dsOverrideAttr, 'true');
    assert.equal(snap.shellBg, 'rgb(245, 244, 237)');
    assert.notEqual(snap.brandColor, 'rgb(50, 98, 5)', 'brand must no longer stay Duolingo green on Claude');
    assert.equal(snap.badgeColor, snap.brandColor);
    assert.equal(snap.addColor, snap.brandColor);
    assert.equal(snap.slotColor, snap.brandColor);
    assert.equal(snap.successColor, snap.brandColor);
    assert.notEqual(snap.featuredBorder, 'rgb(157, 213, 108)', '.featured border must not stay Duolingo #9dd56c');
    assert.notEqual(snap.addBorder, 'rgb(185, 220, 162)', '.add border must not stay Duolingo #b9dca2');
    assert.equal(snap.h1Color, 'rgb(20, 20, 19)', 'h1 must adopt Claude --fg (#141413)');
    assert.equal(snap.timeColor, 'rgb(20, 20, 19)', '.time must adopt Claude --fg (#141413)');
    assert.ok(
      (computeContrastRatio(rgbStrToHex6(snap.brandColor), rgbStrToHex6(snap.shellBg)) ?? 0) >= 4.5,
      `Expected Claude brand ink WCAG >= 4.5:1, got ${snap.brandColor} on ${snap.shellBg}`
    );
    // `.primary` specificity (0,1,0) must beat `:where([data-hidesign-ds-override]) button` (0,0,1)
    assert.notEqual(snap.primaryShadow, snap.historyBtnShadow, '.primary must keep its --deep 3D shadow');

    // 2. Live 0ms hot-swap to Stripe (Light): Stripe purple (#533afd = rgb(83, 58, 253)) & deep navy headings
    const stripeVars = buildExplicitTweaksVars(DEFAULT_DESIGN_TWEAKS, stripeBundle.tokensCss, 'auto', {
      designSystemOverride: true,
    });
    await pageCdp.evalJson(`(() => {
      const win = document.getElementById('f').contentWindow;
      win.postMessage({ type: 'HIDESIGN_UPDATE_DESIGN_TOKENS', css: ${JSON.stringify(stripeBundle.tokensCss)} }, '*');
      win.postMessage({ type: 'HIDESIGN_SET_THEME', polarity: 'auto', effectivePolarity: 'light', designSystemOverride: true }, '*');
      win.postMessage({ type: 'HIDESIGN_UPDATE_TOKENS', cssVars: ${JSON.stringify(stripeVars)} }, '*');
    })()`);
    for (let i = 0; i < 30; i += 1) {
      snap = await readBakeryFrame();
      if (snap.primaryBg === 'rgb(83, 58, 253)') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(snap.brandColor, 'rgb(83, 58, 253)', 'brand must adopt Stripe violet');
    assert.equal(snap.h1Color, 'rgb(6, 27, 49)', 'h1 must adopt Stripe deep navy --fg');
    assert.ok(
      (computeContrastRatio(rgbStrToHex6(snap.brandColor), rgbStrToHex6(snap.shellBg)) ?? 0) >= 4.5
    );

    // 3. Live 0ms hot-swap to Spotify (Dark): `#121212` canvas, `#ffffff` h1/.time (no 1.3:1 black-on-black!), `#1ed760` brand/badge/+
    const spotifyVars = buildExplicitTweaksVars(DEFAULT_DESIGN_TWEAKS, spotifyBundle.tokensCss, 'auto', {
      designSystemOverride: true,
    });
    await pageCdp.evalJson(`(() => {
      const win = document.getElementById('f').contentWindow;
      win.postMessage({ type: 'HIDESIGN_UPDATE_DESIGN_TOKENS', css: ${JSON.stringify(spotifyBundle.tokensCss)} }, '*');
      win.postMessage({ type: 'HIDESIGN_SET_THEME', polarity: 'auto', effectivePolarity: 'dark', designSystemOverride: true }, '*');
      win.postMessage({ type: 'HIDESIGN_UPDATE_TOKENS', cssVars: ${JSON.stringify(spotifyVars)} }, '*');
    })()`);
    for (let i = 0; i < 30; i += 1) {
      snap = await readBakeryFrame();
      if (snap.shellBg === 'rgb(18, 18, 18)' && snap.h1Color === 'rgb(255, 255, 255)') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(snap.shellBg, 'rgb(18, 18, 18)');
    assert.equal(snap.h1Color, 'rgb(255, 255, 255)', 'h1 must flip to crisp white on Spotify dark canvas');
    assert.equal(snap.timeColor, 'rgb(255, 255, 255)', '.time must flip to crisp white on Spotify dark canvas');
    assert.equal(snap.brandColor, 'rgb(30, 215, 96)', 'brand must lift from #326205 to vibrant #1ed760 on Spotify');
    assert.equal(snap.badgeColor, 'rgb(30, 215, 96)');
    assert.equal(snap.addColor, 'rgb(30, 215, 96)');
    assert.equal(snap.primaryColor, 'rgb(0, 0, 0)', 'Spotify primary CTA text must use dark --accent-on');
    assert.ok(
      !snap.historyBtnShadow.includes('215, 215, 215'),
      'secondary button 3D lip must not stay glaring #d7d7d7 on dark canvas'
    );
    assert.ok(
      (computeContrastRatio(rgbStrToHex6(snap.lowColor), '#121212') ?? 0) >= 4.5,
      `Expected .low amber status ink to lift >= 4.5:1 on Spotify dark, got ${snap.lowColor}`
    );
    assert.equal(snap.breadBg, 'rgb(251, 239, 219)', '.bread warm illustration tile stays intact');
    assert.equal(snap.noticeBg, 'rgb(255, 244, 218)', 'self-contained .notice bg stays intact');
    assert.equal(snap.noticeColor, 'rgb(112, 70, 10)', 'self-contained .notice text stays intact');

    // 4. Live 0ms reset back to baseline Duolingo (`designSystemOverride: false`) restores 100% author CSS verbatim!
    await pageCdp.evalJson(`(() => {
      const win = document.getElementById('f').contentWindow;
      win.postMessage({ type: 'HIDESIGN_UPDATE_DESIGN_TOKENS', css: ${JSON.stringify(duolingoBundle.tokensCss)} }, '*');
      win.postMessage({ type: 'HIDESIGN_SET_THEME', polarity: 'auto', effectivePolarity: 'light', designSystemOverride: false }, '*');
      win.postMessage({ type: 'HIDESIGN_UPDATE_TOKENS', cssVars: {} }, '*');
    })()`);
    for (let i = 0; i < 30; i += 1) {
      snap = await readBakeryFrame();
      if (snap.brandColor === 'rgb(50, 98, 5)') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(snap.dsOverrideAttr, null);
    assert.equal(snap.shellBg, 'rgb(255, 255, 255)');
    assert.equal(snap.brandColor, 'rgb(50, 98, 5)', 'baseline reset restores original --green (#326205)');
    assert.equal(snap.h1Color, 'rgb(41, 41, 41)', 'baseline reset restores original h1 #292929');
    assert.equal(snap.timeColor, 'rgb(41, 41, 41)', 'baseline reset restores original .time #292929');
    assert.equal(snap.featuredBorder, 'rgb(157, 213, 108)', 'baseline reset restores .featured #9dd56c');
    assert.equal(snap.addBorder, 'rgb(185, 220, 162)', 'baseline reset restores .add #b9dca2');
    assert.ok(snap.historyBtnShadow.includes('rgb(215, 215, 215)'), 'baseline reset restores #d7d7d7 button lip');
  } finally {
    pageCdp?.close();
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise<void>((resolve) => chrome?.once('exit', () => resolve()));
      chrome.kill('SIGKILL');
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 1500))]);
    }
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fsp
      .rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
      .catch(() => undefined);
  }
});

test('Cross-polarity multi-screen regressions: .btn.dark compound modifiers, ancestor accent/fg/dark surfaces, translucent/composite washes, status contrast, oklch/nesting, streaming/html-less hosts & legacy pre-stageSync DS switches', async () => {
  const [claudeBundle, spotifyBundle, kumoBundle] = await Promise.all([
    loadDesignSystemBundle('claude'),
    loadDesignSystemBundle('spotify'),
    loadDesignSystemBundle('cloudflare-kumo'),
  ]);

  // 1. Compound modifier `.btn.dark` must NOT be skipped as a root `.dark` theme selector;
  //    descendant rules inside `background: var(--accent)`, `background: var(--fg)`, and `.phone--dark`
  //    must harmonize against their ancestor surface while preserving child `.sent-flag` / `strong` badges.
  const multiSurfaceHtml = `<!doctype html><html><head><style>
    :root { --bg:#f5f1e8; --surface:#ffffff; --fg:#000000; --fg-2:#222222; --muted:#555555; --border:#000000; --accent:#ffef5a; --accent-on:#000000; }
    .btn.dark { background:var(--accent); color:#fff; border-color:var(--accent); }
    .sent.is-now { background:var(--accent); }
    .sent.is-now .sent-x { color:#000; }
    .sent-flag { background:#000; color:var(--accent); }
    .note--key { background:var(--accent); }
    .note p { color:var(--fg-2); }
    .note strong { background:#000; color:var(--accent); }
    .chip.active { background:var(--fg); color:#fff; }
    .chip.active .chip-n { color:rgba(255,255,255,.62); }
    .lane { background:rgba(255,255,255,.62); }
    .track { background:linear-gradient(to right,var(--border) 1px,transparent 1px) 0 0/25% 100%,rgba(241,230,214,.45); }
    .phone--dark { background:#000; }
    .phone--dark .scr-note { color:#7a746a; }
  </style></head><body></body></html>`;

  const multiCompat = buildPrototypeDesignSystemCompatCss(multiSurfaceHtml);
  assert.equal(kitBuildPrototypeDesignSystemCompatCss(multiSurfaceHtml), multiCompat);
  assert.match(
    multiCompat,
    /\.btn\.dark\{background:var\(--accent\);color:var\(--accent-on\);\}/,
    '.btn.dark compound modifier must remap color:#fff -> var(--accent-on)'
  );
  assert.match(
    multiCompat,
    /\.sent\.is-now \.sent-x\{color:var\(--accent-on\);\}/,
    'child #000 text inside background:var(--accent) parent must map to var(--accent-on)'
  );
  assert.match(
    multiCompat,
    /\.note--key :where\([^)]*\):not\([^)]*\.sent-flag[^)]*strong[^)]*\)\{color:var\(--accent-on\);\}/,
    'implicit-ink accent container companion rule must exclude child selectors with explicit backgrounds'
  );
  assert.match(
    multiCompat,
    /\[data-theme="dark"\][^{]*\.chip\.active \.chip-n\{color:color-mix\(in srgb, var\(--bg\) 62%, transparent\);\}/,
    'translucent white counter inside background:var(--fg) pill must flip to var(--bg) mix on dark mode'
  );
  assert.match(
    multiCompat,
    /\[data-theme="dark"\][^{]*\.lane\{background:color-mix\(in srgb, var\(--surface\) 62%, transparent\);\}/,
    'translucent light frosted lane must flip to dark surface mix on dark mode'
  );
  assert.match(
    multiCompat,
    /\[data-theme="dark"\][^{]*\.track\{[^}]*color-mix\(in srgb, var\(--surface\) 45%, transparent\)/,
    'composite linear-gradient + rgba(241,230,214,.45) wash must adapt on dark mode'
  );
  assert.ok(
    !multiCompat.includes('.phone--dark .scr-note'),
    'medium grey text inside explicit .phone--dark section must not darken to var(--fg-2) on light mode'
  );

  // 2. Switched Design System status tokens (`--warn: #eab308`, `--success: #17a34a` in Claude)
  //    must guarantee WCAG AA (>= 4.5:1) against effective `--bg`
  const claudeOverrideVars = buildExplicitTweaksVars(
    DEFAULT_DESIGN_TWEAKS,
    claudeBundle.tokensCss,
    'auto',
    { designSystemOverride: true }
  );
  assert.ok(
    (computeContrastRatio(claudeOverrideVars['--warn'], claudeOverrideVars['--bg']) ?? 0) >= 4.5,
    `Expected contrast-safe Claude --warn on ${claudeOverrideVars['--bg']}, got ${claudeOverrideVars['--warn']}`
  );
  assert.ok(
    (computeContrastRatio(claudeOverrideVars['--success'], claudeOverrideVars['--bg']) ?? 0) >= 4.5,
    `Expected contrast-safe Claude --success on ${claudeOverrideVars['--bg']}, got ${claudeOverrideVars['--success']}`
  );

  // 3. Modern CSS `oklch(...)` / `oklab(...)` (built-in Cloudflare Kumo) & native CSS nesting (`& .title`, `&:hover`)
  const kumoNestedCss = `
    :root {
      --bg: oklch(98.75% 0 0);
      --accent: oklch(0.5772 0.2324 260);
      --kumo-blue: oklch(0.45 0.22 260);
      --kumo-tint: oklch(0.94 0.04 260);
    }
    .card {
      background: oklab(0.99 0 0);
      & .title {
        color: oklch(0.21 0.006 285.885);
      }
      &:hover {
        border-color: oklch(0.72 0.14 260);
      }
    }
  `;
  const kumoCompat = buildPrototypeDesignSystemCompatCss(kumoNestedCss);
  assert.equal(kitBuildPrototypeDesignSystemCompatCss(kumoNestedCss), kumoCompat);
  assert.match(kumoCompat, /--kumo-blue:var\(--accent-ink\)/);
  assert.match(kumoCompat, /--kumo-tint:var\(--tint\)/);
  assert.match(kumoCompat, /\.card \.title\{color:var\(--fg\);\}/);
  assert.match(kumoCompat, /\.card:hover\{border-color:var\(--accent-line\);\}/);
  assert.ok(
    buildExplicitTweaksVars(DEFAULT_DESIGN_TWEAKS, kumoBundle.tokensCss, 'auto', {
      designSystemOverride: true,
    })['--accent']?.includes('oklch')
  );

  // 4. Streaming preview shell `#hidesign-ds-compat`, `<html>`-less standalone export attr sync, and `:has(...)` body scoping
  const streamShell = buildStreamingPreviewShellHtml(REAL_BAKERY_GREEN_VAR_HTML, {
    filePath: 'index.html',
    designTokensCss: claudeBundle.tokensCss,
    explicitTweaksCss: buildExplicitTweaksCss(DEFAULT_DESIGN_TWEAKS, claudeBundle.tokensCss, 'auto', {
      designSystemOverride: true,
    }),
    effectiveTheme: 'light',
    designSystemOverride: true,
  });
  assert.match(streamShell, /data-hidesign-ds-override="true"/);
  assert.match(streamShell, /id="hidesign-ds-compat"/);
  assert.match(streamShell, /--green:var\(--accent-ink\)/);

  const htmlLessStandalone = buildStandaloneInlinedHtml(
    '<style>:root{--accent:#58cc02;--green:#326205}.b{color:var(--green)}</style><div class="b">Hi</div>',
    claudeBundle.tokensCss,
    DEFAULT_DESIGN_TWEAKS,
    { designSystemOverride: true }
  );
  assert.match(htmlLessStandalone, /setAttribute\('data-hidesign-ds-override','true'\)/);
  assert.match(htmlLessStandalone, /id="hidesign-ds-compat"/);

  const darkBodyCompat = buildPrototypeDesignSystemCompatCss(
    ':root{--bg:#121212;--accent:#1ed760}body{background:#0a0a0a}.hint b{color:#a8a8a8}'
  );
  assert.match(
    darkBodyCompat,
    /body:where\(:has\(\[data-hidesign-ds-override="true"\]\[data-theme="light"\]\)\)/,
    'body rules must match via :has(...) when data-hidesign-ds-override sits on inner React/Next/Vue wrapper'
  );
  assert.match(darkBodyCompat, /\.hint b\{color:var\(--fg-2\);\}/);

  // 5. Legacy pre-`stageSync` project already switched from Spotify -> Claude (`proj-1795539452815-th2` shape)
  const legacySpotifyHtml =
    '<!doctype html><html><head><style>:root{--bg:#121212;--surface:#181818;--fg:#ffffff;--accent:#1ed760}</style></head><body><h1>Podcast</h1></body></html>';
  const legacySwitchedProj: ProjectRecord = {
    ...makeBakeryProject(),
    stageSync: undefined,
    activeStage: 'idea',
    files: { 'index.html': legacySpotifyHtml },
    productGraph: {
      ...makeBakeryProject().productGraph,
      designSystemSlug: 'claude',
    },
  };
  assert.equal(
    inferLegacyPrototypeBaselineDesignSystemSlug(legacySwitchedProj.files, 'claude'),
    'spotify'
  );
  assert.equal(isPrototypeDesignSystemOverridden(legacySwitchedProj), true);
  assert.equal(evaluateStageWorkflow(legacySwitchedProj).prototypeDesignSystemChanged, true);
  assert.equal(
    isPrototypeDesignSystemOverridden(
      stripProjectForListSummary(toProjectListSummary(legacySwitchedProj))
    ),
    true,
    'Home summary shell (even when activeStage=idea omits coverHtml) must preserve legacy DS override'
  );
  const seededSync = prepareStageSyncBeforeDesignSystemMutation(legacySwitchedProj, 'stripe');
  assert.equal(
    seededSync?.prototypeBaseline?.designSystemSlug,
    'spotify',
    'subsequent DS switches must preserve true authored baseline (spotify) rather than stamping claude'
  );
  assert.equal(
    isPrototypeDesignSystemOverridden({
      ...legacySwitchedProj,
      stageSync: seededSync,
      productGraph: { ...legacySwitchedProj.productGraph, designSystemSlug: 'claude' },
    }),
    true
  );
  assert.equal(
    isPrototypeDesignSystemOverridden({
      ...legacySwitchedProj,
      stageSync: seededSync,
      productGraph: { ...legacySwitchedProj.productGraph, designSystemSlug: 'spotify' },
    }),
    false
  );
  void spotifyBundle;
});
