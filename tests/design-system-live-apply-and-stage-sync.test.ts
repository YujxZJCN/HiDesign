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
  captureIdeaSnapshot,
  computeIdeaContentRev,
  computeSketchContentRev,
  DEFAULT_DESIGN_TWEAKS,
  detectSketchConfigMismatch,
  dismissPrototypeDesignSystemDrift,
  evaluateStageWorkflow,
  getHtmlThemeAttributes,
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
import { injectHiDesignPreviewBridges } from '../packages/open-design-kit/src/edit-mode/inject';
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

  const cdpPort = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-ds-chrome-'));
  let chrome: ReturnType<typeof spawn> | null = null;
  let pageCdp: MiniCdpClient | null = null;
  try {
    chrome = spawn(chromeInfo.executablePath, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-proxy-server',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      `http://127.0.0.1:${httpPort}/`,
    ]);
    let pageWs = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
          r.json()
        )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
        const hit = list.find(
          (x) => x.type === 'page' && x.url?.includes(`127.0.0.1:${httpPort}`) && x.webSocketDebuggerUrl
        );
        if (hit?.webSocketDebuggerUrl) {
          pageWs = hit.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // wait for Chrome
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(pageWs, 'Expected Headless Chrome page CDP target');
    pageCdp = await MiniCdpClient.connect(pageWs);
    await pageCdp.send('Runtime.enable');

    const readFrameComputed = async () => {
      let frameWs = '';
      for (let i = 0; i < 40; i += 1) {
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
        await new Promise((r) => setTimeout(r, 60));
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
    chrome?.kill('SIGKILL');
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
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
