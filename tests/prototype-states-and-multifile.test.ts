import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  adaptAccentForPolarity,
  applyProjectPatch,
  buildExplicitTweaksCss,
  buildExplicitTweaksVars,
  collapseProjectToSingleScreen,
  computeContrastRatio,
  computeProjectPatch,
  countSketchScreenFrames,
  deleteScreenFromProject,
  generateSafeScreenFilePath,
  getHtmlThemeAttributes,
  getTweaksThemePolarity,
  isDesignSystemNativeDark,
  lintProjectAntiSlop,
  MANAGED_PREVIEW_TOKEN_KEYS,
  mergeAgentResultIntoLatestProject,
  normalizeProjectScreens,
  normalizePrototypeArchitecture,
  normalizePrototypeViewState,
  normalizeScreenFilePath,
  parseNativeDarkRuleVars,
  parseNavTarget,
  reconcileScreenNavHistory,
  reorderProjectScreens,
  resolveEffectivePrototypeArchitecture,
  resolveEffectiveThemePolarity,
  resolveEntryScreenFilePath,
  rewriteScreenReferencesInProject,
  scanPrototypeScreenLinks,
  withThemePolarity,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  buildManualEditBridge,
  INJECT_MANAGED_TOKEN_KEYS,
  injectHiDesignPreviewBridges,
} from '../packages/open-design-kit/src/edit-mode/index.ts';
import {
  auditPrototypeHtml,
  buildPrototypeStageSystemRules,
  countSketchScreenFrames as countSketchScreenFramesFromAgent,
  getAllowedToolsForStage,
  shouldSyncMultiPageArchitecture,
  shouldSyncSinglePageArchitecture,
  streamCloudDesignAgent,
} from '../packages/agent-core/src/orchestrator.ts';
import { startLocalMcpServer } from '../packages/agent-core/src/localMcpServer.ts';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import {
  buildInteractiveMultiPageBundleHtml,
  buildReactAppRouter,
  buildReactTailwindComponent,
  buildStandaloneInlinedHtml,
} from '../apps/web/src/lib/exporters.ts';
import { buildVersionPreviewSrcDoc } from '../apps/web/src/lib/versionPreviewDoc.ts';
import { sanitizePublicProject } from '../apps/web/src/lib/publicShare.ts';

const ROOT = process.cwd();

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const base: ProjectRecord = {
    id: 'proj-m12',
    workspaceId: 'ws-test',
    name: '测试协作台',
    slug: 'test-app',
    activeStage: 'prototype',
    productGraph: {
      brief: '协作工作台原型',
      activeTensionId: 'dir-a',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-greybox',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
      },
      screens: [],
    },
    sketchSceneJson: '{}',
    activeScreenFilePath: 'index.html',
    files: {},
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    shareSlug: 'share-m12',
    updatedAt: '2026-11-30T00:00:00Z',
  };
  return {
    ...base,
    ...overrides,
    productGraph: {
      ...base.productGraph,
      ...(overrides.productGraph || {}),
      tweaks: {
        ...base.productGraph.tweaks,
        ...(overrides.productGraph?.tweaks || {}),
      },
    },
  };
}

test('Unified Light/Dark Theme Engine covers all 35 built-in design systems with WCAG contrast & zero default leaks', () => {
  const dsDir = path.join(ROOT, 'assets', 'design-systems');
  const slugs = fs
    .readdirSync(dsDir)
    .filter((f) => fs.statSync(path.join(dsDir, f)).isDirectory());
  assert.ok(slugs.length >= 35, `Expected at least 35 design systems, found ${slugs.length}`);

  const detectedDark: string[] = [];
  const defaultTweaks = { densityScale: 1, fontMood: 'design-system' as const, darkMode: false };

  for (const slug of slugs) {
    const tokensPath = path.join(dsDir, slug, 'tokens.css');
    if (!fs.existsSync(tokensPath)) continue;
    const tokensCss = fs.readFileSync(tokensPath, 'utf8');
    const isDark = isDesignSystemNativeDark(tokensCss);
    if (isDark) detectedDark.push(slug);

    // Default auto polarity with untouched tweaks must emit ZERO explicit override CSS
    assert.equal(
      buildExplicitTweaksCss(defaultTweaks, tokensCss),
      '',
      `${slug}: auto default tweaks must not emit override CSS`
    );

    // Explicit dark override must populate core palette tokens cleanly
    const darkVars = buildExplicitTweaksVars(withThemePolarity(defaultTweaks, 'dark'), tokensCss);
    for (const k of [
      '--bg',
      '--surface',
      '--surface-warm',
      '--surface-subtle',
      '--fg',
      '--fg-2',
      '--ink',
      '--muted',
      '--meta',
      '--border',
      '--border-soft',
      '--elev-ring',
      '--elev-raised',
      '--focus-ring',
    ]) {
      assert.ok(darkVars[k], `${slug} dark override must set ${k}`);
    }

    // Explicit light override must populate core light tokens cleanly (especially for native-dark systems!)
    const lightVars = buildExplicitTweaksVars(withThemePolarity(defaultTweaks, 'light'), tokensCss);
    assert.ok(lightVars['--bg'] && lightVars['--fg'] && lightVars['--surface']);
    assert.equal(
      isDesignSystemNativeDark(`:root { --bg: ${lightVars['--bg']}; }`),
      false,
      `${slug} forced light override --bg (${lightVars['--bg']}) must be light`
    );
  }

  for (const expectedDark of ['clickhouse', 'discord', 'framer', 'raycast', 'shopify', 'spotify', 'supabase']) {
    assert.ok(detectedDark.includes(expectedDark), `Native dark DS ${expectedDark} must be detected`);
  }

  // Cloudflare Kumo native [data-theme="dark"] rule should be parsed & reused cleanly
  const kumoCss = fs.readFileSync(path.join(dsDir, 'cloudflare-kumo', 'tokens.css'), 'utf8');
  const kumoNativeDark = parseNativeDarkRuleVars(kumoCss);
  assert.ok(kumoNativeDark['--bg']?.includes('oklch(10%'), 'should parse Kumo native dark rule');
  const kumoDarkVars = buildExplicitTweaksVars(withThemePolarity(defaultTweaks, 'dark'), kumoCss);
  assert.equal(kumoDarkVars['--bg'], kumoNativeDark['--bg']);

  // Dark accent (#181715) on dark bg must auto-lift to >= 4.5 contrast; neon yellow (#faff69) on white must auto-darken
  const liftedDark = adaptAccentForPolarity('#181715', 'dark', '#121316');
  assert.equal(liftedDark.adjusted, true);
  assert.ok((computeContrastRatio(liftedDark.accent, '#121316') || 0) >= 4.5);

  const darkenedLight = adaptAccentForPolarity('#faff69', 'light', '#ffffff');
  assert.equal(darkenedLight.adjusted, true);
  assert.ok((computeContrastRatio(darkenedLight.accent, '#ffffff') || 0) >= 4.5);

  // Backward compatibility & normalization helpers
  assert.equal(normalizePrototypeViewState('dark'), 'populated');
  assert.equal(normalizePrototypeViewState('loading'), 'loading');
  assert.equal(getTweaksThemePolarity({ darkMode: true }), 'dark');
  assert.equal(getTweaksThemePolarity({ darkMode: false }), 'auto');
  assert.equal(getTweaksThemePolarity({ darkMode: false, themePolarity: 'light' }), 'light');
  assert.equal(resolveEffectiveThemePolarity({ darkMode: false }, ':root{--bg:#000000;}').effectivePolarity, 'dark');
  assert.equal(getHtmlThemeAttributes({ darkMode: false, themePolarity: 'light' }, ':root{--bg:#000000;}').dataTheme, 'light');

  // Parity between @hidesign/shared and @hidesign/open-design-kit managed token keys
  assert.deepEqual([...INJECT_MANAGED_TOKEN_KEYS], [...MANAGED_PREVIEW_TOKEN_KEYS]);
});

test('normalizeProjectScreens, safe slug generation, link scanning, rename/delete/reorder, and multi-screen Anti-Slop audit', () => {
  // 1. normalizeProjectScreens fixes stale activeScreenFilePath, removes orphans, adds missing ScreenSpecs
  const brokenProj = makeProject({
    activeScreenFilePath: 'ghost-deleted.html',
    files: {
      'index.html': '<!doctype html><html><head><title>总览工作台</title></head><body><button data-nav-target="./detail.html?id=1#top">详情</button><a href="missing.html?from=home">缺失页</a></body></html>',
      'detail.html': '<!doctype html><html><head><title>任务详情</title></head><body><button data-nav-target="index.html">返回</button></body></html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'nonexistent.html' },
      screens: [
        { id: 's-orphan', code: '01', title: '幽灵页', route: '/orphan', filePath: 'orphan.html', purpose: '' },
        { id: 's-detail', code: '02', title: '详情页', route: '/detail', filePath: 'detail.html', purpose: '' },
      ],
    },
  });

  const norm = normalizeProjectScreens(brokenProj);
  assert.equal(norm.activeScreenFilePath, 'index.html', 'stale activeScreenFilePath must recover to entry screen');
  assert.equal(norm.productGraph.prototypeConfig?.entryFilePath, 'index.html');
  assert.deepEqual(
    norm.productGraph.screens.map((s) => s.filePath),
    ['detail.html', 'index.html']
  );
  assert.equal(
    norm.productGraph.screens.find((s) => s.filePath === 'index.html')?.title,
    '总览工作台',
    'missing ScreenSpec should infer Chinese <title>'
  );
  // Idempotent reference stability
  assert.strictEqual(normalizeProjectScreens(norm), norm);

  // 2. generateSafeScreenFilePath
  assert.equal(generateSafeScreenFilePath('订单管理', {}), 'index.html', 'first screen must default to index.html');
  assert.equal(generateSafeScreenFilePath('订单详情', { 'index.html': '' }), 'detail.html');
  assert.equal(generateSafeScreenFilePath('订单详情', { 'index.html': '', 'detail.html': '' }), 'detail-2.html');
  assert.equal(generateSafeScreenFilePath('系统设置', { 'index.html': '' }), 'settings.html');
  assert.equal(generateSafeScreenFilePath('玄学未知页面', { 'index.html': '' }), 'page-2.html');

  // 3. normalizeScreenFilePath & parseNavTarget security
  assert.equal(normalizeScreenFilePath('./detail.html?id=9#sec'), 'detail.html');
  assert.equal(normalizeScreenFilePath('/settings'), 'settings.html');
  assert.equal(normalizeScreenFilePath('../secret.html'), null);
  assert.equal(normalizeScreenFilePath('https://example.com/a.html'), null);
  assert.equal(normalizeScreenFilePath('styles.css'), null);
  const parsedNav = parseNavTarget('./detail.html?id=42#reviews');
  assert.equal(parsedNav.filePath, 'detail.html');
  assert.equal(parsedNav.query, '?id=42');
  assert.equal(parsedNav.hash, '#reviews');

  // 4. scanPrototypeScreenLinks detects both data-nav-target and <a href="*.html">
  const scan = scanPrototypeScreenLinks(norm.files);
  assert.deepEqual(scan.incomingByFile['detail.html'], ['index.html']);
  assert.equal(scan.brokenLinks.length, 1);
  assert.equal(scan.brokenLinks[0].targetFilePath, 'missing.html');
  assert.equal(scan.brokenLinks[0].source, 'anchor-href');

  // 5. rewriteScreenReferencesInProject rewrites links, comments, critiques, versions, activeVersionByKey & entryFilePath
  const richProj: ProjectRecord = {
    ...norm,
    activeScreenFilePath: 'detail.html',
    comments: [
      {
        id: 'c1',
        projectId: norm.id,
        filePath: 'detail.html',
        author: 'A',
        role: 'PM',
        elementId: 'od-1',
        elementLabel: '<h1>',
        body: '改标题',
        status: 'open',
        createdAt: '2026-11-30T00:00:00Z',
      },
    ],
    critiques: [
      {
        id: 'cr1',
        stage: 'prototype',
        filePath: 'detail.html',
        personaName: 'UX',
        personaRole: '审稿',
        severity: 'warning',
        title: '间距偏紧',
        comment: '增加留白',
        fixPrompt: '调整间距',
        resolved: false,
      },
    ],
    versions: [
      {
        id: 'v1',
        projectId: norm.id,
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'detail.html',
        label: 'v1',
        content: norm.files['detail.html'],
        createdAt: '2026-11-30T00:00:00Z',
      },
    ],
    activeVersionByKey: { 'detail.html': 'v1' },
  };
  const renamed = rewriteScreenReferencesInProject(richProj, 'detail.html', {
    newTitle: '工单明细',
    newFilePath: 'ticket-detail.html',
  });
  assert.equal(renamed.changed, true);
  assert.equal(renamed.rewrittenLinksCount, 1);
  assert.equal(renamed.project.activeScreenFilePath, 'ticket-detail.html');
  assert.ok(renamed.project.files['index.html'].includes('data-nav-target="./ticket-detail.html?id=1#top"'));
  assert.equal(renamed.project.comments[0].filePath, 'ticket-detail.html');
  assert.equal(renamed.project.critiques[0].filePath, 'ticket-detail.html');
  assert.equal(renamed.project.versions[0].filePath, 'ticket-detail.html');
  assert.equal(renamed.project.activeVersionByKey?.['ticket-detail.html'], 'v1');
  assert.equal(renamed.project.activeVersionByKey?.['detail.html'], undefined);

  // Collision check
  const collide = rewriteScreenReferencesInProject(renamed.project, 'ticket-detail.html', {
    newFilePath: 'index.html',
  });
  assert.equal(collide.changed, false);
  assert.ok(collide.error);

  // 6. reorderProjectScreens & entryFilePath
  const reordered = reorderProjectScreens(
    renamed.project,
    ['index.html', 'ticket-detail.html'],
    'ticket-detail.html'
  );
  assert.deepEqual(
    reordered.productGraph.screens.map((s) => `${s.code}:${s.filePath}`),
    ['01:index.html', '02:ticket-detail.html']
  );
  assert.equal(resolveEntryScreenFilePath(reordered), 'ticket-detail.html');

  // 7. deleteScreenFromProject cleans comments & activeVersionByKey and refuses deleting last screen
  const delRes = deleteScreenFromProject(reordered, 'ticket-detail.html');
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.removedCommentsCount, 1);
  assert.equal(delRes.project.comments.length, 0);
  assert.equal(delRes.project.activeVersionByKey, undefined);
  assert.equal(delRes.project.activeScreenFilePath, 'index.html');
  assert.equal(resolveEntryScreenFilePath(delRes.project), 'index.html');

  const delLast = deleteScreenFromProject(delRes.project, 'index.html');
  assert.equal(delLast.deleted, false);
  assert.ok(delLast.error);

  // 8. lintProjectAntiSlop scans across multiple files
  const multiLint = lintProjectAntiSlop({
    'index.html': '<!doctype html><html><body><h1>干净页面</h1></body></html>',
    'pricing.html': '<!doctype html><html><body><button>🚀 立即赋能</button></body></html>',
  });
  assert.equal(multiLint.byFile['index.html'].length, 0);
  assert.ok(multiLint.byFile['pricing.html'].length > 0);
  assert.ok(multiLint.allFindings.every((f) => f.filePath === 'pricing.html'));
});

test('mergeAgentResultIntoLatestProject propagates Agent delete, rename, reorder & prototypeConfig while preserving concurrent user edits', () => {
  const baseBeforeRun = makeProject({
    activeScreenFilePath: 'index.html',
    files: {
      'index.html': '<html>v1-index</html>',
      'page-2.html': '<html>v1-page2</html>',
      'legacy.html': '<html>v1-legacy</html>',
      'edited-by-user.html': '<html>v1-shared</html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '二级页', route: '/page-2', filePath: 'page-2.html', purpose: '' },
        { id: 's3', code: '03', title: '旧页', route: '/legacy', filePath: 'legacy.html', purpose: '' },
        { id: 's4', code: '04', title: '用户页', route: '/edited-by-user', filePath: 'edited-by-user.html', purpose: '' },
      ],
    },
  });

  // Concurrent user edits during the Agent run:
  // - edits index.html & edited-by-user.html
  // - adds a pin comment on page-2.html (which the Agent is renaming to detail.html!)
  const latestOnServer: ProjectRecord = JSON.parse(JSON.stringify(baseBeforeRun));
  latestOnServer.files['index.html'] = '<html>user-manual-edit-index</html>';
  latestOnServer.files['edited-by-user.html'] = '<html>user-concurrent-edit-must-survive</html>';
  latestOnServer.comments.push({
    id: 'cmt-concurrent',
    projectId: baseBeforeRun.id,
    filePath: 'page-2.html',
    author: '用户',
    role: 'Owner',
    elementId: 'od-1',
    elementLabel: '<h1>',
    body: '并发新批注',
    status: 'open',
    createdAt: '2026-11-30T00:01:00Z',
  });

  // Agent run:
  // - renames page-2.html -> detail.html (preserving ScreenSpec.id 's2')
  // - deletes legacy.html (untouched by user) AND tries to delete edited-by-user.html (modified by user!)
  // - reorders detail.html ahead of index.html & sets prototypeConfig.architecture = 'multi-page'
  let agentResult: ProjectRecord = JSON.parse(JSON.stringify(baseBeforeRun));
  agentResult = rewriteScreenReferencesInProject(agentResult, 'page-2.html', {
    newFilePath: 'detail.html',
    newTitle: '详情页',
  }).project;
  agentResult = deleteScreenFromProject(agentResult, 'legacy.html').project;
  agentResult = deleteScreenFromProject(agentResult, 'edited-by-user.html').project;
  agentResult = reorderProjectScreens(agentResult, ['detail.html', 'index.html'], 'detail.html');
  agentResult.productGraph.prototypeConfig = {
    architecture: 'multi-page',
    entryFilePath: 'detail.html',
  };

  const merged = mergeAgentResultIntoLatestProject(
    latestOnServer,
    agentResult,
    'prototype',
    baseBeforeRun
  );

  assert.equal(merged.files['index.html'], '<html>user-manual-edit-index</html>');
  assert.equal('legacy.html' in merged.files, false, 'Agent deletion of untouched file must apply');
  assert.equal('page-2.html' in merged.files, false, 'Old filename of Agent rename must be removed');
  assert.equal('detail.html' in merged.files, true, 'New filename of Agent rename must exist');
  assert.equal(
    merged.files['edited-by-user.html'],
    '<html>user-concurrent-edit-must-survive</html>',
    'Concurrent user edit must NEVER be deleted by Agent'
  );
  assert.equal(
    merged.comments.find((c) => c.id === 'cmt-concurrent')?.filePath,
    'detail.html',
    'Concurrent user comment on renamed screen must migrate to new filePath'
  );
  assert.equal(merged.productGraph.screens[0].filePath, 'detail.html', 'Agent reorder must apply');
  assert.equal(merged.productGraph.prototypeConfig?.architecture, 'multi-page');
});

test('inject.ts declarative state slots, HIDESIGN_STATE_CAPABILITIES, theme attrs, HiDesignNav & HiDesignStore work in VM', () => {
  const htmlWithNativeEmpty = `<!doctype html>
<html>
<head><title>Demo</title></head>
<body>
  <header><nav>顶部导航</nav></header>
  <main data-hidesign-main="true">
    <section data-hidesign-state-view="populated"><button data-od-id="od-el-1">正常内容</button></section>
    <section data-hidesign-state-view="empty">业务空态</section>
  </main>
</body>
</html>`;

  const injected = injectHiDesignPreviewBridges(htmlWithNativeEmpty, {
    filePath: 'index.html',
    stateMode: 'populated',
    themePolarity: 'dark',
    designTokensCss: ':root { --bg: #fff; }',
    explicitTweaksCss: ':root { --bg: #121316; }',
    initialQuery: '?tab=active',
    initialHash: '#list',
    initialStore: { cartCount: 2 },
    alreadyStamped: true,
  });

  // Declarative CSS must NOT use `display: revert !important` (preserves author flex/grid)
  assert.equal(injected.includes('display: revert !important'), false);
  assert.ok(injected.includes('data-theme="dark" data-mode="dark" class="dark"'));

  // Extract runtime bridge script (last <script> tag)
  const scripts = Array.from(injected.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)).map((m) => m[1]);
  const runtimeScript = scripts[scripts.length - 1];
  assert.ok(runtimeScript && runtimeScript.includes('HIDESIGN_STATE_CAPABILITIES'));

  type Listener = (ev: any) => void;
  const winListeners = new Map<string, Listener[]>();
  const posted: any[] = [];
  const stateHookCalls: string[] = [];
  const customEvents: Array<{ name: string; detail: any }> = [];
  const overlayEl: any = { id: 'hidesign-runtime-state-overlay', innerHTML: '', setAttribute() {}, style: {} };

  const docEl: any = {
    clientWidth: 1000,
    clientHeight: 700,
    attrs: new Map<string, string>([['data-hidesign-state', 'populated']]),
    style: { colorScheme: '', setProperty() {}, removeProperty() {} },
    classList: {
      set: new Set<string>(['dark']),
      add(c: string) { this.set.add(c); },
      remove(c: string) { this.set.delete(c); },
    },
    getAttribute(k: string) { return this.attrs.get(k) ?? null; },
    setAttribute(k: string, v: string) { this.attrs.set(k, v); },
    removeAttribute(k: string) { this.attrs.delete(k); },
  };

  const mockDoc: any = {
    readyState: 'complete',
    documentElement: docEl,
    body: { firstElementChild: null, children: [], appendChild() {} },
    getElementById(id: string) {
      return id === 'hidesign-runtime-state-overlay' ? overlayEl : null;
    },
    createElement() { return overlayEl; },
    querySelector(sel: string) {
      if (sel === '[data-hidesign-state-view="empty"]') return { tagName: 'SECTION' };
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
  };

  const mockWin: any = {
    innerWidth: 1000,
    innerHeight: 700,
    __HIDESIGN_SET_STATE__(mode: string) {
      stateHookCalls.push(mode);
    },
    CustomEvent: class {
      type: string;
      detail: any;
      constructor(type: string, init?: { detail?: any }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    dispatchEvent(ev: any) {
      customEvents.push({ name: ev.type, detail: ev.detail });
    },
    parent: { postMessage(msg: any) { posted.push(msg); } },
    requestAnimationFrame(cb: () => void) { cb(); return 1; },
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
    String,
    Array,
    Object,
    RegExp,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
  });

  // Initial boot reports capabilities
  const bootCap = posted.find((m) => m.type === 'HIDESIGN_STATE_CAPABILITIES');
  assert.ok(bootCap, 'boot must post HIDESIGN_STATE_CAPABILITIES');
  assert.equal(bootCap.nativeStates.empty, true);
  assert.equal(bootCap.hasHook, true);

  // Switch to native empty state -> zero fallback overlay markup, invokes __HIDESIGN_SET_STATE__ & event
  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_SET_STATE', mode: 'empty' } });
  }
  assert.equal(docEl.attrs.get('data-hidesign-state'), 'empty');
  assert.equal(docEl.attrs.get('data-hidesign-state-native'), 'true');
  assert.equal(overlayEl.innerHTML, '', 'native state must not render fallback overlay');
  assert.deepEqual(stateHookCalls, ['empty']);
  assert.ok(customEvents.some((e) => e.name === 'hidesign:statechange' && e.detail.mode === 'empty'));

  // Remove JS hook and switch to unimplemented loading state -> renders pure Chinese fallback overlay
  mockWin.__HIDESIGN_SET_STATE__ = undefined;
  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_SET_STATE', mode: 'loading' } });
  }
  assert.equal(docEl.attrs.get('data-hidesign-state-native'), 'false');
  assert.ok(overlayEl.innerHTML.includes('hidesign-skel-bar'));
  assert.ok(overlayEl.innerHTML.includes('系统兜底加载骨架预览'));
  assert.equal(overlayEl.innerHTML.includes('Loading Skeleton'), false, 'must use pure Chinese copy');

  // Theme polarity switch -> syncs attributes and cleans up cleanly on auto
  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_SET_THEME', polarity: 'light', effectivePolarity: 'light' } });
  }
  assert.equal(docEl.attrs.get('data-theme'), 'light');
  assert.equal(docEl.classList.set.has('dark'), false);

  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_SET_THEME', polarity: 'auto', effectivePolarity: 'light' } });
  }
  assert.equal(docEl.attrs.has('data-theme'), false);

  // Declarative state CSS must NOT emit `display: revert` (which breaks author flex/grid)
  assert.equal(injected.includes('display: revert'), false, 'active declarative state slot must preserve author display');

  // Cross-page HiDesignNav & HiDesignStore
  assert.equal(mockWin.HiDesignNav.getQuery(), '?tab=active');
  assert.deepEqual(JSON.parse(JSON.stringify(mockWin.HiDesignNav.getParams())), { tab: 'active' });
  assert.equal(mockWin.HiDesignNav.getHash(), '#list');
  assert.equal(mockWin.HiDesignStore.get('cartCount'), 2);

  mockWin.HiDesignNav.go('./detail.html#comments', { id: '99' });
  const navMsg = posted.find((m) => m.type === 'HIDESIGN_NAVIGATE');
  assert.equal(navMsg?.targetScreen, 'detail.html');
  assert.equal(navMsg?.query, '?id=99');
  assert.equal(navMsg?.hash, '#comments');

  mockWin.HiDesignNav.back();
  assert.ok(posted.some((m) => m.type === 'HIDESIGN_HISTORY_NAV' && m.direction === 'back'));

  let subKey = '';
  mockWin.HiDesignStore.subscribe((_s: any, k: string) => { subKey = k; });
  mockWin.HiDesignStore.set('selectedId', 'item-7');
  assert.equal(subKey, 'selectedId');
  assert.ok(posted.some((m) => m.type === 'HIDESIGN_STORE_SET' && m.key === 'selectedId' && m.value === 'item-7'));

  // bridge.ts clears selection on HIDESIGN_SET_STATE and removes obsolete od:preview-open-file listener
  const bridgeSrc = buildManualEditBridge(true);
  assert.ok(bridgeSrc.includes("ev.data.type === 'HIDESIGN_SET_STATE'"));
  assert.equal(bridgeSrc.includes('od:preview-open-file'), false);
});

test('Agent multi-file toolchain, auditPrototypeHtml link checks, prototypeConfig rules, and local MCP annotations', async () => {
  const protoTools = getAllowedToolsForStage('prototype');
  assert.ok(protoTools.includes('delete_html'));
  assert.ok(protoTools.includes('rename_screen'));
  assert.ok(protoTools.includes('reorder_screens'));

  // auditPrototypeHtml checks both data-nav-target and <a href="*.html?query"> with ./ normalization
  const auditRes = auditPrototypeHtml(
    '<!doctype html><html><body><button data-nav-target="./detail.html?id=1#top">A</button><a href="./missing.html?tab=2">B</a></body></html>',
    { 'index.html': '', 'detail.html': '' }
  );
  assert.equal(auditRes.syntaxError, undefined);
  assert.ok(
    auditRes.warnings.some((w) => w.includes('missing.html') && !w.includes('detail.html')),
    'should resolve ./detail.html?id=1 against detail.html while flagging missing.html'
  );

  // Also accepts string[] cleanly
  const auditArr = auditPrototypeHtml('<a href="index.html">Home</a>', ['index.html']);
  assert.equal(auditArr.warnings.some((w) => w.includes('index.html')), false);

  // prototypeConfig architecture linkage in buildPrototypeStageSystemRules
  const multiRule = buildPrototypeStageSystemRules({
    hasExistingPrototype: false,
    prototypeConfig: { architecture: 'multi-page' },
  });
  assert.ok(multiRule.includes('PAGE ARCHITECTURE = MULTI-SCREEN FLOW (explicit multi-page'));
  assert.ok(multiRule.includes('data-hidesign-state-view="populated"'));
  assert.ok(multiRule.includes('window.HiDesignNav'));

  const singleRule = buildPrototypeStageSystemRules({
    hasExistingPrototype: false,
    prototypeConfig: { architecture: 'single-spa' },
  });
  assert.ok(singleRule.includes('PAGE ARCHITECTURE = SINGLE SCREEN FOCUS (explicit single-file SPA)'));

  assert.equal(
    resolveEffectivePrototypeArchitecture({ wireframeConfig: { device: 'auto', layout: 'multi-flow' } }),
    'multi-page'
  );
  assert.equal(
    resolveEffectivePrototypeArchitecture({
      wireframeConfig: { device: 'auto', layout: 'multi-flow' },
      prototypeConfig: { architecture: 'single-spa' },
    }),
    'single-spa'
  );

  // Local MCP server exposes destructiveHint: true for delete_html
  const mcp = await startLocalMcpServer([
    {
      name: 'read_html',
      description: 'read',
      parameters: z.object({ filePath: z.string() }),
      readOnly: true,
      execute: async () => ({ ok: true }),
    },
    {
      name: 'delete_html',
      description: 'delete',
      parameters: z.object({ filePath: z.string() }),
      destructive: true,
      execute: async () => ({ ok: true }),
    },
  ]);
  try {
    const res = await fetch(mcp.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mcp.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const json = (await res.json()) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }> };
    };
    const readTool = json.result.tools.find((t) => t.name === 'read_html');
    const delTool = json.result.tools.find((t) => t.name === 'delete_html');
    assert.equal(readTool?.annotations.readOnlyHint, true);
    assert.equal(readTool?.annotations.destructiveHint, false);
    assert.equal(delTool?.annotations.destructiveHint, true);
  } finally {
    await mcp.close();
  }
});

test('Exporters: offline multi-page nav script, Single-File Interactive Multi-Page Bundle, and React AppRouter', () => {
  const proj = normalizeProjectScreens(
    makeProject({
      files: {
        'index.html': '<!doctype html><html><head><title>首页</title></head><body><h1>首页</h1><button data-nav-target="detail.html">详情</button></body></html>',
        'detail.html': '<!doctype html><html><head><title>详情</title></head><body><h1>详情</h1><button data-nav-target="index.html">返回</button></body></html>',
      },
    })
  );

  const standalone = buildStandaloneInlinedHtml(
    proj.files['index.html'],
    ':root { --bg: #ffffff; }',
    proj.productGraph.tweaks
  );
  assert.ok(standalone.includes('id="hidesign-offline-nav"'));
  assert.ok(standalone.includes("closest('[data-nav-target]')"));
  assert.ok(standalone.includes('window.HiDesignNav'));
  assert.ok(standalone.includes('window.HiDesignStore'));

  const bundle = buildInteractiveMultiPageBundleHtml(proj, ':root { --bg: #ffffff; }');
  assert.ok(bundle.includes('id="hidesign-bundle-data"'));
  assert.ok(bundle.includes('index.html') && bundle.includes('detail.html'));
  assert.ok(bundle.includes('HIDESIGN_NAVIGATE'));
  assert.ok(bundle.includes('HIDESIGN_SET_STATE'));

  const routerTsx = buildReactAppRouter(proj);
  assert.ok(routerTsx.includes("import Screen1_TestAppIndex from './index';"));
  assert.ok(routerTsx.includes("import Screen2_TestAppDetail from './detail';"));
  assert.ok(routerTsx.includes('export function AppRouter()'));
  assert.ok(routerTsx.includes('data-nav-target'));
});

test('Milestone 1 + 2 UI & edge static invariants (zero <select> in workspace, dead provider removed, XSS-safe new screen)', () => {
  const wsSrc = fs.readFileSync(
    path.join(ROOT, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  const appSrc = fs.readFileSync(
    path.join(ROOT, 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );
  const shareSrc = fs.readFileSync(
    path.join(ROOT, 'apps/web/app/share/[slug]/page.tsx'),
    'utf8'
  );
  const orchestratorSrc = fs.readFileSync(
    path.join(ROOT, 'packages/agent-core/src/orchestrator.ts'),
    'utf8'
  );

  // Zero native <select> JSX elements in ProjectRightWorkspace.tsx (ignore comments)
  const wsNoComments = wsSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  assert.equal(/<select\b/.test(wsNoComments), false, 'ProjectRightWorkspace must use custom Popover instead of <select>');
  // Zero Sparkles icons in touched UI files
  assert.equal(/\bSparkles\b/.test(wsSrc), false, 'ProjectRightWorkspace must not import/use Sparkles');
  // Zero dead IframeKeepAliveProvider in OpenDesignApp.tsx
  assert.equal(appSrc.includes('IframeKeepAliveProvider'), false, 'Dead IframeKeepAliveProvider must be removed');
  // buildNewScreenHtml escapes HTML and avoids hardcoded :root override
  assert.ok(appSrc.includes('escapeHtmlText(projectName)'));
  assert.ok(appSrc.includes('data-hidesign-main="true"'));
  // patch_html never falls back to currentHtml
  assert.equal(orchestratorSrc.includes('next.files[filePath] || currentHtml'), false);
  // Share page respects entry screen and target device viewport
  assert.ok(shareSrc.includes('resolveEntryScreenFilePath('));
  assert.ok(shareSrc.includes('resolveInitialPrototypeViewport('));

  // sanitizePublicProject normalizes stale activeScreenFilePath and orphan specs
  const sanitized = sanitizePublicProject(
    makeProject({
      files: { 'home.html': '<!doctype html><html><body>Home</body></html>' },
      activeScreenFilePath: 'deleted.html',
      productGraph: {
        ...makeProject().productGraph,
        screens: [{ id: 'orphan', filePath: 'ghost.html', title: 'Ghost', purpose: '' }],
      },
    })
  );
  assert.equal(sanitized.activeScreenFilePath, 'home.html');
  assert.deepEqual(
    sanitized.productGraph.screens.map((s) => s.filePath),
    ['home.html']
  );
});

test('End-to-end streamCloudDesignAgent executes Stage 3 multi-file toolchain (write/patch/rename/reorder/delete + broken-link summary)', async () => {
  let step = 0;
  const capturedToolResults: Record<string, unknown> = {};
  const mockModel = new MockLanguageModelV1({
    doStream: async (options) => {
      for (const msg of options.prompt || []) {
        if (msg.role === 'tool' && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part.type === 'tool-result') {
              capturedToolResults[part.toolCallId] = part.result;
            }
          }
        }
      }
      step += 1;
      if (step === 1) {
        // Step 1: batch create 3 screens from blank canvas (with ./ prefixes & a broken link to billing.html)
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-w1',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: './index.html',
                  title: '控制台首页',
                  purpose: '主总览',
                  label: '创建首页',
                  html: '<!doctype html><html><head><title>首页</title></head><body><main data-hidesign-main="true"><div data-hidesign-state-view="populated"><button data-nav-target="detail.html">详情</button><a href="settings.html">设置</a><a href="billing.html">账单</a></div></main></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-w2',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: './detail.html',
                  title: '旧详情',
                  purpose: '查看详情',
                  label: '创建详情页',
                  html: '<!doctype html><html><head><title>详情</title></head><body><main data-hidesign-main="true"><a href="index.html">返回</a></main></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-w3',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'settings.html',
                  title: '系统设置',
                  purpose: '配置参数',
                  label: '创建设置页',
                  html: '<!doctype html><html><head><title>设置</title></head><body><main data-hidesign-main="true"><button data-nav-target="index.html">首页</button></main></body></html>',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 100, completionTokens: 100 } },
            ],
          }),
        };
      }
      if (step === 2) {
        // Step 2: test patch_html on missing file (must refuse, NOT clone), overwrite detail title, rename settings -> preferences, reorder
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-patch-miss',
                toolName: 'patch_html',
                args: JSON.stringify({
                  filePath: 'nonexistent.html',
                  search: 'foo',
                  replace: 'bar',
                  label: '尝试改不存在的文件',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-overwrite',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'detail.html',
                  title: '任务详情页',
                  label: '更新详情标题',
                  html: '<!doctype html><html><head><title>任务详情页</title></head><body><main data-hidesign-main="true"><a href="index.html">返回</a></main></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-rename',
                toolName: 'rename_screen',
                args: JSON.stringify({
                  filePath: 'settings.html',
                  newFilePath: 'preferences.html',
                  newTitle: '偏好设置',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-reorder',
                toolName: 'reorder_screens',
                args: JSON.stringify({
                  orderedFilePaths: ['index.html', 'preferences.html', 'detail.html'],
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 100, completionTokens: 100 } },
            ],
          }),
        };
      }
      if (step === 3) {
        // Step 3: delete preferences.html
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-delete',
                toolName: 'delete_html',
                args: JSON.stringify({ filePath: 'preferences.html' }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 100, completionTokens: 50 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已完成多页原型创建与整理。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 120, completionTokens: 30 } },
          ],
        }),
      };
    },
  });

  const blankProject = makeProject({
    stage: 'prototype',
    files: {},
    activeScreenFilePath: '',
    productGraph: {
      ...makeProject().productGraph,
      screens: [],
      prototypeConfig: { architecture: 'multi-page' },
    },
  });

  const res = await streamCloudDesignAgent(
    blankProject,
    {
      projectId: blankProject.id,
      stage: 'prototype',
      prompt: '生成多页控制台原型',
      previewContext: { stateMode: 'empty', themePolarity: 'dark', viewport: 'desktop' },
    },
    () => {
      // stream listener
    },
    undefined,
    { model: mockModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );

  // 1. patch_html on nonexistent.html was refused without cloning currentHtml
  assert.equal(res.project.files['nonexistent.html'], undefined);
  const missPatch = capturedToolResults['tc-patch-miss'] as { ok?: boolean; availableFiles?: string[] } | undefined;
  assert.ok(missPatch && typeof missPatch === 'object', 'patch_html tool-result should be fed back to LLM');
  assert.equal(missPatch.ok, false);
  assert.ok(Array.isArray(missPatch.availableFiles));
  assert.ok(missPatch.availableFiles.includes('index.html'));

  // 2. Overwrite updated detail.html title
  const detailSpec = res.project.productGraph.screens.find((s) => s.filePath === 'detail.html');
  assert.equal(detailSpec?.title, '任务详情页');

  // 3. rename_screen rewrote settings.html -> preferences.html in index.html, then delete_html removed preferences.html
  assert.equal(res.project.files['settings.html'], undefined);
  assert.equal(res.project.files['preferences.html'], undefined);
  assert.ok(res.project.files['index.html'].includes('preferences.html'));

  // 4. Batch creation from blank canvas landed activeScreenFilePath on entry screen (index.html)
  assert.equal(res.project.activeScreenFilePath, 'index.html');
  assert.deepEqual(
    res.project.productGraph.screens.map((s) => s.filePath),
    ['index.html', 'detail.html']
  );

  // 5. End-of-run project-wide broken link summary reports billing.html and preferences.html after deletion
  assert.ok(
    res.actionsTaken.some(
      (a) => a.includes('未创建的跨页跳转') && a.includes('billing.html') && a.includes('preferences.html')
    ),
    `Expected broken link summary in actionsTaken, got: ${JSON.stringify(res.actionsTaken)}`
  );

  // 6. Verify delete_html refuses deleting the last remaining screen
  let step2 = 0;
  let delLastToolResult: { ok?: boolean; error?: string } | undefined;
  const deleteLastModel = new MockLanguageModelV1({
    doStream: async (options) => {
      for (const msg of options.prompt || []) {
        if (msg.role === 'tool' && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part.type === 'tool-result' && part.toolCallId === 'tc-del-last') {
              delLastToolResult = part.result as { ok?: boolean; error?: string };
            }
          }
        }
      }
      step2 += 1;
      if (step2 === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-del-last',
                toolName: 'delete_html',
                args: JSON.stringify({ filePath: 'index.html' }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 50, completionTokens: 20 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '无法删除唯一页面。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 50, completionTokens: 20 } },
          ],
        }),
      };
    },
  });

  const singleScreenProj = makeProject({
    stage: 'prototype',
    files: { 'index.html': '<!doctype html><html><body>Only</body></html>' },
    activeScreenFilePath: 'index.html',
  });
  const resLast = await streamCloudDesignAgent(
    singleScreenProj,
    { projectId: singleScreenProj.id, stage: 'prototype', prompt: '删除 index.html' },
    () => {
      // stream listener
    },
    undefined,
    { model: deleteLastModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );
  assert.equal(delLastToolResult?.ok, false);
  assert.ok(resLast.project.files['index.html'], 'last remaining screen must not be deleted');
});

test('Regression: inject.ts clears #hidesign-user-tweaks on HIDESIGN_UPDATE_TOKENS, honors effectiveTheme, and guards [data-hidesign-recover]', () => {
  const html = '<!doctype html><html class="antialiased"><head><title>Theme</title></head><body><main><section data-hidesign-state-view="populated">OK</section></main></body></html>';
  const injected = injectHiDesignPreviewBridges(html, {
    filePath: 'index.html',
    stateMode: 'empty',
    themePolarity: 'auto',
    effectiveTheme: 'dark',
    designTokensCss: ':root { --bg: #0f1012; }',
    explicitTweaksCss: ':root { --bg: #161513; --accent: #ff0000; }',
    alreadyStamped: true,
  });

  // 1. Native-dark DS in auto polarity sets .dark class without data-theme/data-mode on <html>
  const htmlOpenTag = injected.match(/<html[^>]*>/i)?.[0] || '';
  assert.match(htmlOpenTag, /class="antialiased dark"/);
  assert.equal(htmlOpenTag.includes('data-theme='), false);
  // 2. Fallback overlay avoids flex vertical stretching
  assert.ok(injected.includes('align-self: flex-start;'));
  assert.ok(injected.includes('html[data-theme="dark"] { color-scheme: dark; }'));

  const scripts = Array.from(injected.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)).map((m) => m[1]);
  const runtimeScript = scripts[scripts.length - 1];

  type Listener = (ev: any) => void;
  const winListeners = new Map<string, Listener[]>();
  const docListeners = new Map<string, Listener[]>();
  const posted: any[] = [];
  const tweaksStyleEl = { id: 'hidesign-user-tweaks', textContent: ':root { --bg: #161513; }' };
  const overlayEl: any = { id: 'hidesign-runtime-state-overlay', innerHTML: '', setAttribute() {}, style: {} };
  const removedProps: string[] = [];
  const docEl: any = {
    clientWidth: 1000,
    clientHeight: 700,
    attrs: new Map<string, string>([['data-hidesign-state', 'empty']]),
    style: {
      colorScheme: '',
      setProperty() {},
      removeProperty(k: string) { removedProps.push(k); },
    },
    classList: { set: new Set<string>(['dark']), add(c: string) { this.set.add(c); }, remove(c: string) { this.set.delete(c); } },
    getAttribute(k: string) { return this.attrs.get(k) ?? null; },
    setAttribute(k: string, v: string) { this.attrs.set(k, v); },
    removeAttribute(k: string) { this.attrs.delete(k); },
  };
  const mockDoc: any = {
    readyState: 'complete',
    documentElement: docEl,
    body: { firstElementChild: null, children: [], appendChild() {} },
    getElementById(id: string) {
      if (id === 'hidesign-user-tweaks') return tweaksStyleEl;
      if (id === 'hidesign-runtime-state-overlay') return overlayEl;
      return null;
    },
    createElement() { return overlayEl; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type: string, fn: Listener) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };
  const mockWin: any = {
    innerWidth: 1000,
    innerHeight: 700,
    CustomEvent: class { type: string; detail: any; constructor(t: string, i?: any) { this.type = t; this.detail = i?.detail; } },
    dispatchEvent() {},
    postMessage(msg: any) { posted.push(msg); },
    parent: { postMessage(msg: any) { posted.push(msg); } },
    requestAnimationFrame(cb: () => void) { cb(); return 1; },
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
    WeakMap, Math, String, Array, Object, RegExp, JSON,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
  });

  // 3. HIDESIGN_UPDATE_TOKENS with {} clears static #hidesign-user-tweaks AND removes managed inline props
  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_UPDATE_TOKENS', cssVars: {} } });
  }
  assert.equal(tweaksStyleEl.textContent, '', '#hidesign-user-tweaks must be cleared on HIDESIGN_UPDATE_TOKENS');
  assert.ok(removedProps.includes('--bg'));

  // 4. [data-hidesign-recover] must NOT fire recovery when in comment mode
  docEl.attrs.set('data-hidesign-comment-mode', 'true');
  const fakeBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    textContent: '返回正常态',
    outerHTML: '<button data-hidesign-recover="populated">返回正常态</button>',
    getAttribute(k: string) { return k === 'data-hidesign-recover' ? 'populated' : null; },
    setAttribute() {},
    getBoundingClientRect() { return { left: 10, top: 20, width: 100, height: 30 }; },
    closest(sel: string) {
      if (sel === '[data-hidesign-recover]') return fakeBtn;
      return null;
    },
  };
  posted.length = 0;
  for (const fn of docListeners.get('click') || []) {
    fn({ target: fakeBtn, clientX: 50, clientY: 30, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  }
  assert.equal(posted.some((m) => m.type === 'HIDESIGN_STATE_RECOVERED'), false, 'comment mode must not trigger state recovery');
  assert.equal(posted.some((m) => m.type === 'HIDESIGN_COMMENT_TARGET_PICKED'), true, 'comment mode should pick comment target instead');

  // 5. Standalone (window.parent === window) recover button directly switches state to populated
  docEl.attrs.set('data-hidesign-comment-mode', 'false');
  mockWin.parent = mockWin;
  for (const fn of docListeners.get('click') || []) {
    fn({ target: fakeBtn, clientX: 50, clientY: 30, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  }
  assert.equal(docEl.attrs.get('data-hidesign-state'), 'populated', 'standalone preview should recover directly');
});

test('Regression: exporters.ts & versionPreviewDoc.ts hide non-populated declarative slots, handle existing html class, and bundle supports Theme Polarity', () => {
  const html4States = `<!doctype html>
<html class="antialiased dark">
<head><title>四态原型</title></head>
<body>
  <main>
    <div data-hidesign-state-view="populated">正常内容</div>
    <div data-hidesign-state-view="empty">空态内容</div>
    <div data-hidesign-state-view="loading">加载中</div>
    <div data-hidesign-state-view="error">出错了</div>
    <a href="/detail.html">绝对相对链接</a>
  </main>
</body>
</html>`;
  const tokens = ':root { --bg: #f5f4ed; --fg: #141413; --accent: #c96442; }';

  // Standalone HTML forcing dark on <html class="antialiased"> appends dark
  const standaloneDark = buildStandaloneInlinedHtml(
    html4States.replace('class="antialiased dark"', 'class="antialiased"'),
    tokens,
    { densityScale: 1, fontMood: 'design-system', darkMode: true, themePolarity: 'dark' }
  );
  assert.ok(standaloneDark.includes('[data-hidesign-state-view]:not([data-hidesign-state-view="populated"])'));
  assert.match(standaloneDark, /<html[^>]*class="antialiased dark"/);
  assert.ok(standaloneDark.includes('a[href]'), 'offline nav script must guard root-relative /foo.html anchors');

  // Standalone HTML forcing light strips existing .dark class
  const standaloneLight = buildStandaloneInlinedHtml(
    html4States,
    tokens,
    { densityScale: 1, fontMood: 'design-system', darkMode: false, themePolarity: 'light' }
  );
  assert.match(standaloneLight, /<html[^>]*data-theme="light"[^>]*>/);
  assert.equal(/\bclass="[^"]*\bdark\b/.test(standaloneLight), false, 'forcing light polarity must strip existing dark class');

  // React component includes declarative state hiding CSS & dark wrapper attrs
  const reactCode = buildReactTailwindComponent({
    componentName: 'DemoPage',
    html: html4States,
    tokensCss: tokens,
    tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: true, themePolarity: 'dark' },
    designSystemSlug: 'claude',
  });
  assert.ok(reactCode.includes('[data-hidesign-state-view]:not([data-hidesign-state-view="populated"])'));
  assert.ok(reactCode.includes('data-theme="dark" data-mode="dark"'));

  // Version Studio preview srcDoc includes declarative state hiding CSS & theme polarity sync
  const versionDoc = buildVersionPreviewSrcDoc(
    html4States.replace('class="antialiased dark"', 'class="antialiased"'),
    tokens,
    { densityScale: 1, fontMood: 'design-system', darkMode: true, themePolarity: 'dark' },
    'v1'
  );
  assert.ok(versionDoc.includes('[data-hidesign-state-view]:not([data-hidesign-state-view="populated"])'));
  const versionHtmlOpen = versionDoc.match(/<html[^>]*>/i)?.[0] || '';
  assert.ok(versionHtmlOpen.includes('data-theme="dark"'));
  assert.ok(versionHtmlOpen.includes('class="antialiased dark"'));

  // Interactive Multi-Page Bundle includes working Theme Polarity controls & presets
  const proj = makeProject({
    files: {
      'index.html': html4States,
      'detail.html': '<!doctype html><html><body>Detail</body></html>',
    },
  });
  const bundle = buildInteractiveMultiPageBundleHtml(proj, tokens);
  assert.ok(bundle.includes('data-theme-btn="auto"'));
  assert.ok(bundle.includes('data-theme-btn="light"'));
  assert.ok(bundle.includes('data-theme-btn="dark"'));
  assert.ok(bundle.includes('"themePresets"'));
  assert.ok(bundle.includes('HIDESIGN_SET_THEME'));
  assert.ok(bundle.includes('HIDESIGN_UPDATE_TOKENS'));
});

test('Regression: stageWorkflow merge & applyProjectPatch handle concurrent rename/edit conflicts and activeVersionByKey cleanup', () => {
  // 1. Agent deletes the sole screen tracked in activeVersionByKey -> must clear activeVersionByKey (no ghost key!)
  const baseDel = makeProject({
    files: {
      'index.html': '<!doctype html><html><body>Home</body></html>',
      'obsolete.html': '<!doctype html><html><body>Old</body></html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '旧页', route: '/obsolete', filePath: 'obsolete.html', purpose: '' },
      ],
    },
    activeVersionByKey: { 'obsolete.html': 'v-old' },
  });
  const afterDel = deleteScreenFromProject(baseDel, 'obsolete.html').project;
  const mergedAfterDel = mergeAgentResultIntoLatestProject(baseDel, afterDel, 'prototype', baseDel);
  assert.equal(mergedAfterDel.activeVersionByKey, undefined, 'deleted sole key must not survive via ...latestBeforeSave');

  // 2. applyProjectPatch JSON round-trip after deleting sole tracked screen prunes stale activeVersionByKey
  const jsonRoundTripPatch = JSON.parse(JSON.stringify({
    files: afterDel.files,
    productGraph: afterDel.productGraph,
    activeScreenFilePath: afterDel.activeScreenFilePath,
    activeVersionByKey: afterDel.activeVersionByKey, // undefined -> dropped by JSON.stringify!
  }));
  const patched = applyProjectPatch(baseDel, jsonRoundTripPatch);
  assert.equal(patched.activeVersionByKey, undefined, 'applyProjectPatch must prune activeVersionByKey keys for removed files');

  // 3. Concurrent user edit on page-2.html + Agent pure rename_screen(page-2.html -> detail.html)
  const baseRen = makeProject({
    files: {
      'index.html': '<!doctype html><html><body><a href="page-2.html">Go</a></body></html>',
      'page-2.html': '<!doctype html><html><body>Original Content</body></html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '第二页', route: '/page-2', filePath: 'page-2.html', purpose: '' },
      ],
    },
    comments: [
      { id: 'c1', filePath: 'page-2.html', author: 'A', elementId: 'e1', elementLabel: 'h1', body: 'note', xPct: 10, yPct: 10, status: 'open', createdAt: new Date().toISOString() },
    ],
    activeVersionByKey: { 'page-2.html': 'v-p2' },
  });
  const latestUserEdited = {
    ...baseRen,
    files: {
      ...baseRen.files,
      'page-2.html': '<!doctype html><html><body>User Edited Content <a href="page-2.html">Self</a></body></html>',
    },
  };
  const agentPureRenamed = rewriteScreenReferencesInProject(baseRen, 'page-2.html', {
    newFilePath: 'detail.html',
    newTitle: '详情页',
  }).project;

  const mergedPure = mergeAgentResultIntoLatestProject(latestUserEdited, agentPureRenamed, 'prototype', baseRen);
  assert.equal(mergedPure.files['page-2.html'], undefined, 'pure rename must not leave duplicate old file');
  assert.ok(mergedPure.files['detail.html']?.includes('User Edited Content'), 'user edits must move cleanly to detail.html');
  assert.ok(mergedPure.files['detail.html']?.includes('href="detail.html"'), 'self-links in moved user HTML must be rewritten');
  assert.equal(mergedPure.comments[0]?.filePath, 'detail.html');
  assert.equal(mergedPure.activeVersionByKey?.['detail.html'], 'v-p2');

  // 4. Concurrent user edit on page-2.html + Agent rename AND rewrite of detail.html (true conflict)
  const agentRenamedAndRewrote = {
    ...agentPureRenamed,
    files: {
      ...agentPureRenamed.files,
      'detail.html': '<!doctype html><html><body>Agent Rewritten Content</body></html>',
    },
  };
  const mergedConflict = mergeAgentResultIntoLatestProject(latestUserEdited, agentRenamedAndRewrote, 'prototype', baseRen);
  assert.ok(mergedConflict.files['page-2.html']?.includes('User Edited Content'), 'true conflict preserves user old file');
  assert.ok(mergedConflict.files['detail.html']?.includes('Agent Rewritten Content'), 'true conflict preserves Agent new file');
  assert.equal(mergedConflict.comments[0]?.filePath, 'page-2.html', 'true conflict keeps page-2.html comment attached to page-2.html');
  assert.equal(mergedConflict.activeVersionByKey?.['page-2.html'], 'v-p2', 'true conflict keeps page-2.html activeVersionByKey');
});

test('Regression: Cloudflare Kumo native dark preserves oklch --focus-ring and neutral --surface-subtle', () => {
  const kumoCss = fs.readFileSync(path.join(ROOT, 'assets/design-systems/cloudflare-kumo/tokens.css'), 'utf8');
  const vars = buildExplicitTweaksVars(
    { densityScale: 1, fontMood: 'design-system', darkMode: true, themePolarity: 'dark' },
    kumoCss
  );
  assert.ok(
    vars['--focus-ring']?.includes('oklch(93.5% 0 0)'),
    `Expected Kumo native dark focus-ring, got: ${vars['--focus-ring']}`
  );
  assert.ok(
    vars['--surface-subtle']?.includes('oklch('),
    `Expected Kumo neutral oklch --surface-subtle, got: ${vars['--surface-subtle']}`
  );
});

test('Regression: orchestrator triggers broken-link audit after pure delete_html & includes previewContext on blank canvas', async () => {
  let capturedBlankSystemPrompt = '';
  const blankModel = new MockLanguageModelV1({
    doStream: async (options) => {
      for (const msg of options.prompt || []) {
        if (msg.role === 'system') capturedBlankSystemPrompt = String(msg.content);
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '收到预览上下文。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 40, completionTokens: 10 } },
          ],
        }),
      };
    },
  });
  const blankProj = makeProject({
    stage: 'prototype',
    files: {},
    activeScreenFilePath: '',
    productGraph: { ...makeProject().productGraph, screens: [] },
  });
  await streamCloudDesignAgent(
    blankProj,
    {
      projectId: blankProj.id,
      stage: 'prototype',
      prompt: '检查空白画布上下文',
      previewContext: { stateMode: 'empty', themePolarity: 'dark', viewport: 'mobile' },
    },
    () => {},
    undefined,
    { model: blankModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: false }
  );
  assert.ok(capturedBlankSystemPrompt.includes('viewState=empty'));
  assert.ok(capturedBlankSystemPrompt.includes('theme=dark'));
  assert.ok(capturedBlankSystemPrompt.includes('viewport=mobile'));

  // Pure delete_html run (no write_html / patch_html) still reports newly broken link
  let step = 0;
  const delOnlyModel = new MockLanguageModelV1({
    doStream: async () => {
      step += 1;
      if (step === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-del-only',
                toolName: 'delete_html',
                args: JSON.stringify({ filePath: 'detail.html' }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 50, completionTokens: 20 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已删除详情页。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 50, completionTokens: 10 } },
          ],
        }),
      };
    },
  });
  const twoPageProj = makeProject({
    files: {
      'index.html': '<!doctype html><html><body><button data-nav-target="detail.html">详情</button></body></html>',
      'detail.html': '<!doctype html><html><body>Detail</body></html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '详情', route: '/detail', filePath: 'detail.html', purpose: '' },
      ],
    },
  });
  const delOnlyRes = await streamCloudDesignAgent(
    twoPageProj,
    { projectId: twoPageProj.id, stage: 'prototype', prompt: '删除 detail.html' },
    () => {},
    undefined,
    { model: delOnlyModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: false }
  );
  assert.ok(
    delOnlyRes.actionsTaken.some((a) => a.includes('未创建的跨页跳转') && a.includes('detail.html')),
    `Pure delete_html should report newly broken link, got: ${JSON.stringify(delOnlyRes.actionsTaken)}`
  );
});

test('Deck fullscreen overlay uses normalized screens, explicit type="button", and non-overlapping top-bar prev/next controls', () => {
  const wsSrc = fs.readFileSync(
    path.join(ROOT, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );

  // Normalized project & screens list derived once at component top level (no lingering direct project.productGraph.screens reads)
  assert.match(
    wsSrc,
    /const project = useMemo\(\(\) => normalizeProjectScreens\(rawProjectProp\), \[rawProjectProp\]\);\s*\n\s*const screens = project\.productGraph\.screens;/
  );
  const directScreensReads = wsSrc.match(/\bproject\.productGraph\.screens\b/g) || [];
  assert.equal(
    directScreensReads.length,
    1,
    `Expected exactly 1 project.productGraph.screens derivation in ProjectRightWorkspace.tsx, found ${directScreensReads.length}`
  );

  // Slice the fullscreen Deck overlay block
  const deckMarker = 'data-hidesign-fullscreen-overlay="deck"';
  const deckStart = wsSrc.indexOf(deckMarker);
  assert.ok(deckStart > 0, 'Deck fullscreen overlay block must exist');
  const deckBlock = wsSrc.slice(deckStart);

  // Deck overlay must NOT read raw project.productGraph.screens directly
  assert.equal(
    deckBlock.includes('project.productGraph.screens'),
    false,
    'Deck overlay must use normalized screens variable instead of project.productGraph.screens'
  );

  // Deck overlay must NOT float prev/next controls over the iframe bottom edge
  assert.equal(
    deckBlock.includes('inset-x-8 bottom-8'),
    false,
    'Deck prev/next controls must not float over the prototype iframe bottom edge'
  );

  // Prev/next controls must live inside deck-header BEFORE the <iframe element
  const headerIdx = deckBlock.indexOf('data-hidesign-overlay-top-region="deck-header"');
  const navIdx = deckBlock.indexOf('data-hidesign-deck-nav="prev-next"');
  const iframeIdx = deckBlock.indexOf('<iframe');
  assert.ok(headerIdx >= 0 && navIdx > headerIdx && iframeIdx > navIdx, 'Deck prev/next controls must sit inside deck-header before the iframe');

  // After <iframe there must be no floating buttons overlaying the prototype stage
  const postIframeBlock = deckBlock.slice(iframeIdx);
  assert.equal(
    /<button\b/.test(postIframeBlock),
    false,
    'Deck iframe stage must not render any overlay buttons after the iframe'
  );

  // Gated to multi-screen only, with disabled states on first/last screen and clean scroll-into-view tabs
  assert.ok(deckBlock.includes('{screens.length > 1 && ('));
  assert.ok(deckBlock.includes('disabled={!prevDeckScreen}'));
  assert.ok(deckBlock.includes('disabled={!nextDeckScreen}'));
  assert.ok(deckBlock.includes('aria-label="上一页"'));
  assert.ok(deckBlock.includes('aria-label="下一页"'));
  assert.ok(deckBlock.includes('ref={deckTabsRef}'));
  assert.ok(deckBlock.includes('no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto'));

  // Deck tabs & prev/next route through selectDeckScreenFile (clears stale navParamsRef) instead of raw onSelectScreenFile
  assert.equal(
    deckBlock.includes('onSelectScreenFile('),
    false,
    'Deck overlay must switch screens via selectDeckScreenFile so stale query/hash params never leak'
  );
  assert.ok(deckBlock.includes('selectDeckScreenFile(scr.filePath)'));
  assert.ok(deckBlock.includes('selectDeckScreenFile(prevDeckScreen.filePath)'));
  assert.ok(deckBlock.includes('selectDeckScreenFile(nextDeckScreen.filePath)'));

  // Same-page nav params sync both workspace iframe and Deck iframe
  assert.ok(wsSrc.includes('deckIframeRef.current?.contentWindow?.postMessage(navPayload'));

  // Deck keyboard nav respects defaultPrevented, ignores modified shortcuts, calls preventDefault, and uses selectDeckScreenFile
  assert.match(wsSrc, /if \(e\.defaultPrevented\) return;/);
  assert.match(wsSrc, /if \(e\.metaKey \|\| e\.ctrlKey \|\| e\.altKey\) return;/);
  assert.ok(wsSrc.includes('selectDeckScreenFile(screens[idx + 1].filePath)'));
  assert.ok(wsSrc.includes('selectDeckScreenFile(screens[idx - 1].filePath)'));

  // Nested Escape inside Deck iframe closes deckStateMenuOpen before exiting Deck, and blur/exit cleans popover state
  assert.match(
    wsSrc,
    /if \(msg\.type === 'HIDESIGN_IFRAME_ESCAPE'\) \{\s*if \(state\.deckMode\) \{\s*if \(state\.deckStateMenuOpen\) setDeckStateMenuOpen\(false\);\s*else setDeckMode\(false\);/
  );
  assert.ok(wsSrc.includes("window.addEventListener('blur', onWindowBlur)"));
  assert.ok(wsSrc.includes("activeTab?.scrollIntoView({ inline: 'nearest', block: 'nearest' })"));

  // Every <button> inside the Deck overlay must declare explicit type="button"
  const buttonTags = deckBlock.match(/<button\b[\s\S]*?>/g) || [];
  assert.ok(buttonTags.length >= 6, `Expected at least 6 Deck buttons, found ${buttonTags.length}`);
  for (const tag of buttonTags) {
    assert.match(tag, /\btype="button"/, `Deck button missing type="button": ${tag}`);
  }
  // Workspace Deck launch button also declares type="button" and guards unsaved code edits
  const deckLaunchIdx = wsSrc.indexOf('setDeckMode(true);');
  assert.ok(deckLaunchIdx > 0, 'Deck launch handler must exist');
  const deckLaunchSlice = wsSrc.slice(Math.max(0, deckLaunchIdx - 700), deckLaunchIdx + 40);
  const deckLaunchBtnStart = deckLaunchSlice.lastIndexOf('<button');
  const deckLaunchBtn = deckLaunchSlice.slice(deckLaunchBtnStart);
  assert.match(deckLaunchBtn, /\btype="button"/, 'Deck launch button must declare type="button"');
  assert.ok(deckLaunchBtn.includes('if (hasUnsavedCodeEdits)'), 'Deck launch button must guard unsaved code edits');
  assert.ok(deckLaunchBtn.includes('setDeckStateMenuOpen(false)'), 'Deck launch button must reset deckStateMenuOpen');

  // Verify normalizeProjectScreens behavior feeding Deck single/multi/empty states
  const orphanNormalized = normalizeProjectScreens(
    makeProject({
      files: { 'index.html': '<!doctype html><html><head><title>首页</title></head><body>Home</body></html>' },
      activeScreenFilePath: 'ghost.html',
      productGraph: {
        ...makeProject().productGraph,
        screens: [
          { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
          { id: 's2', code: '02', title: '幽灵页', route: '/ghost', filePath: 'ghost.html', purpose: '' },
        ],
      },
    })
  );
  assert.equal(orphanNormalized.productGraph.screens.length, 1);
  assert.equal(orphanNormalized.activeScreenFilePath, 'index.html');

  const synthesizedNormalized = normalizeProjectScreens(
    makeProject({
      files: {
        'index.html': '<!doctype html><html><head><title>首页</title></head><body>Home</body></html>',
        'player.html': '<!doctype html><html><head><title>播放器</title></head><body>Player</body></html>',
      },
      activeScreenFilePath: 'index.html',
      productGraph: {
        ...makeProject().productGraph,
        screens: [
          { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        ],
      },
    })
  );
  assert.deepEqual(
    synthesizedNormalized.productGraph.screens.map((s) => s.filePath),
    ['index.html', 'player.html']
  );

  const emptyNormalized = normalizeProjectScreens(
    makeProject({
      files: {},
      productGraph: {
        ...makeProject().productGraph,
        screens: [{ id: 's1', code: '01', title: '旧页', route: '/index', filePath: 'index.html', purpose: '' }],
      },
    })
  );
  assert.deepEqual(emptyNormalized.productGraph.screens, []);
});

test('Bidirectional single <-> multi-page architecture resolution, lossless collapse, persistence round-trip, and field-level merge', () => {
  // 1. normalizePrototypeArchitecture & normalizeProjectScreens (empty stale entryFilePath + malformed architecture)
  assert.equal(normalizePrototypeArchitecture('single-spa'), 'single-spa');
  assert.equal(normalizePrototypeArchitecture('single'), 'single-spa');
  assert.equal(normalizePrototypeArchitecture('multi-page'), 'multi-page');
  assert.equal(normalizePrototypeArchitecture('multi-flow'), 'multi-page');
  assert.equal(normalizePrototypeArchitecture('auto'), 'auto');
  assert.equal(normalizePrototypeArchitecture('garbage'), 'auto');
  assert.equal(normalizePrototypeArchitecture(undefined), 'auto');

  const emptyWithStaleEntry = normalizeProjectScreens(
    makeProject({
      files: {},
      productGraph: {
        ...makeProject().productGraph,
        screens: [],
        prototypeConfig: { architecture: 'single-spa', entryFilePath: 'ghost.html' },
      },
    })
  );
  assert.deepEqual(emptyWithStaleEntry.productGraph.prototypeConfig, { architecture: 'single-spa' });
  assert.strictEqual(normalizeProjectScreens(emptyWithStaleEntry), emptyWithStaleEntry);

  // 2. resolveEffectivePrototypeArchitecture precedence:
  //    explicit prototypeConfig > explicit Stage 2 wireframeConfig.layout > sketchScreenCount > auto
  assert.equal(
    resolveEffectivePrototypeArchitecture(
      {
        wireframeConfig: { device: 'desktop', layout: 'single' },
        prototypeConfig: { architecture: 'auto' },
      },
      3 // stale 3-screen sketch must NOT override explicit Stage 2 'single' layout!
    ),
    'single-spa'
  );
  assert.equal(
    resolveEffectivePrototypeArchitecture(
      {
        wireframeConfig: { device: 'desktop', layout: 'multi-flow' },
        prototypeConfig: { architecture: 'auto' },
      },
      1 // explicit Stage 2 'multi-flow' overrides 1-screen sketch
    ),
    'multi-page'
  );
  assert.equal(
    resolveEffectivePrototypeArchitecture(
      {
        wireframeTemplateSlug: 'wireframe-mobile-flow',
        prototypeConfig: { architecture: 'auto' },
      },
      0
    ),
    'multi-page'
  );
  assert.equal(
    resolveEffectivePrototypeArchitecture(
      {
        wireframeTemplateSlug: 'wireframe-mobile-flow',
        prototypeConfig: { architecture: 'single-spa' },
      },
      3
    ),
    'single-spa'
  );
  assert.equal(
    resolveEffectivePrototypeArchitecture(
      { wireframeConfig: { device: 'auto', layout: 'auto' }, prototypeConfig: { architecture: 'auto' } },
      2
    ),
    'multi-page'
  );
  assert.equal(
    resolveEffectivePrototypeArchitecture(
      { wireframeConfig: { device: 'auto', layout: 'auto' }, prototypeConfig: { architecture: 'auto' } },
      1
    ),
    'single-spa'
  );
  assert.equal(
    resolveEffectivePrototypeArchitecture(
      { wireframeConfig: { device: 'auto', layout: 'auto' }, prototypeConfig: { architecture: 'auto' } },
      0
    ),
    'auto'
  );
  assert.strictEqual(countSketchScreenFrames, countSketchScreenFramesFromAgent);

  // 3. collapseProjectToSingleScreen: lossless multi -> single collapse with backup & cleanup
  const multiProj = makeProject({
    activeScreenFilePath: 'detail.html',
    files: {
      'index.html': '<!doctype html><html><head><title>首页</title></head><body>Home v1</body></html>',
      'detail.html': '<!doctype html><html><head><title>详情</title></head><body>Detail UNARCHIVED</body></html>',
      'settings.html': '<!doctype html><html><head><title>设置</title></head><body>Settings archived</body></html>',
    },
    versions: [
      {
        id: 'v-idx-1',
        projectId: 'proj-m1',
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: '首页初版',
        content: '<!doctype html><html><head><title>首页</title></head><body>Home v1</body></html>',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'v-set-1',
        projectId: 'proj-m1',
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'settings.html',
        label: '设置初版',
        content: '<!doctype html><html><head><title>设置</title></head><body>Settings archived</body></html>',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
    ],
    activeVersionByKey: {
      'index.html': 'v-idx-1',
      'settings.html': 'v-set-1',
    },
    comments: [
      {
        id: 'c-idx',
        projectId: 'proj-m1',
        filePath: 'index.html',
        elementId: 'e1',
        elementLabel: 'Hero',
        xPct: 50,
        yPct: 50,
        author: '设计师',
        text: '保留首页批注',
        status: 'open',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'c-det',
        projectId: 'proj-m1',
        filePath: 'detail.html',
        elementId: 'e2',
        elementLabel: 'Card',
        xPct: 40,
        yPct: 40,
        author: '设计师',
        text: '清理详情页批注',
        status: 'open',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    critiques: [
      {
        id: 'cr-idx',
        stage: 'prototype',
        filePath: 'index.html',
        personaName: '专家',
        personaRole: 'UX',
        severity: 'insight',
        title: '首页建议',
        comment: '保留',
        fixPrompt: 'fix',
        resolved: false,
      },
      {
        id: 'cr-det',
        stage: 'prototype',
        filePath: 'detail.html',
        personaName: '专家',
        personaRole: 'UX',
        severity: 'warning',
        title: '详情页建议',
        comment: '清理',
        fixPrompt: 'fix',
        resolved: false,
      },
    ],
    productGraph: {
      ...makeProject().productGraph,
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '详情', route: '/detail', filePath: 'detail.html', purpose: '' },
        { id: 's3', code: '03', title: '设置', route: '/settings', filePath: 'settings.html', purpose: '' },
      ],
    },
  });

  // Collapse keeping entry screen (index.html)
  const collapsed = collapseProjectToSingleScreen(multiProj, 'index.html');
  assert.equal(collapsed.changed, true);
  assert.equal(collapsed.keptFilePath, 'index.html');
  assert.deepEqual(collapsed.removedFilePaths, ['detail.html', 'settings.html']);
  assert.equal(collapsed.removedCommentsCount, 1);
  assert.equal(collapsed.backedUpCount, 1, 'unarchived detail.html backed up once; archived settings.html skipped');
  assert.deepEqual(Object.keys(collapsed.project.files), ['index.html']);
  assert.deepEqual(collapsed.project.productGraph.screens.map((s) => s.filePath), ['index.html']);
  assert.equal(collapsed.project.activeScreenFilePath, 'index.html');
  assert.deepEqual(collapsed.project.productGraph.prototypeConfig, {
    architecture: 'single-spa',
    entryFilePath: 'index.html',
  });
  assert.deepEqual(collapsed.project.comments.map((c) => c.id), ['c-idx']);
  assert.deepEqual(collapsed.project.critiques.map((c) => c.id), ['cr-idx']);
  assert.deepEqual(collapsed.project.activeVersionByKey, { 'index.html': 'v-idx-1' });
  assert.ok(
    collapsed.project.versions.some((v) => v.filePath === 'detail.html' && v.branchName === 'backup'),
    'removed unarchived detail.html must be backed up in Version Tree for lossless recovery'
  );

  // Idempotent when already collapsed
  const collapsedAgain = collapseProjectToSingleScreen(collapsed.project, 'index.html');
  assert.equal(collapsedAgain.changed, false);
  assert.equal(collapsedAgain.removedFilePaths.length, 0);

  // Collapse keeping a non-entry screen (detail.html) updates entryFilePath & activeScreenFilePath cleanly
  const collapsedKeepDetail = collapseProjectToSingleScreen(multiProj, 'detail.html');
  assert.equal(collapsedKeepDetail.keptFilePath, 'detail.html');
  assert.deepEqual(Object.keys(collapsedKeepDetail.project.files), ['detail.html']);
  assert.deepEqual(collapsedKeepDetail.project.productGraph.prototypeConfig, {
    architecture: 'single-spa',
    entryFilePath: 'detail.html',
  });
  assert.equal(collapsedKeepDetail.project.activeScreenFilePath, 'detail.html');

  // Collapse on empty project still switches architecture to single-spa cleanly
  const collapsedEmpty = collapseProjectToSingleScreen(
    makeProject({ files: {}, productGraph: { ...makeProject().productGraph, screens: [], prototypeConfig: { architecture: 'multi-page' } } })
  );
  assert.equal(collapsedEmpty.changed, true);
  assert.deepEqual(collapsedEmpty.project.productGraph.prototypeConfig, { architecture: 'single-spa' });

  // 4. Full PUT patch round-trip: multi -> collapsed single-spa -> multi -> single-spa -> auto
  const collapsePatch = JSON.parse(JSON.stringify(computeProjectPatch(multiProj, collapsed.project)));
  const afterCollapsePatch = applyProjectPatch(multiProj, collapsePatch);
  assert.deepEqual(Object.keys(afterCollapsePatch.files), ['index.html']);
  assert.deepEqual(afterCollapsePatch.productGraph.prototypeConfig, {
    architecture: 'single-spa',
    entryFilePath: 'index.html',
  });
  assert.deepEqual(afterCollapsePatch.activeVersionByKey, { 'index.html': 'v-idx-1' });

  let cursor = afterCollapsePatch;
  for (const targetArch of ['multi-page', 'single-spa', 'auto', 'multi-page', 'single-spa'] as const) {
    const nextState: ProjectRecord = {
      ...cursor,
      productGraph: {
        ...cursor.productGraph,
        prototypeConfig: {
          ...cursor.productGraph.prototypeConfig,
          architecture: targetArch,
        },
      },
    };
    const roundTripPatch = JSON.parse(JSON.stringify(computeProjectPatch(cursor, nextState)));
    cursor = applyProjectPatch(cursor, roundTripPatch);
    assert.equal(
      cursor.productGraph.prototypeConfig?.architecture,
      targetArch,
      `architecture toggle to ${targetArch} must persist cleanly through computeProjectPatch + applyProjectPatch`
    );
  }

  // 5. Field-level prototypeConfig merge in mergeAgentResultIntoLatestProject:
  //    User toggles architecture to 'single-spa' mid-stream while Agent renames entry screen detail.html -> overview.html
  const baseConcurrent = makeProject({
    files: {
      'index.html': '<!doctype html><html><body>Index</body></html>',
      'detail.html': '<!doctype html><html><body>Detail</body></html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'detail.html' },
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '详情', route: '/detail', filePath: 'detail.html', purpose: '' },
      ],
    },
  });
  const latestUserToggledSingle: ProjectRecord = {
    ...baseConcurrent,
    productGraph: {
      ...baseConcurrent.productGraph,
      prototypeConfig: { architecture: 'single-spa', entryFilePath: 'detail.html' },
    },
  };
  const agentRenamedEntry = rewriteScreenReferencesInProject(baseConcurrent, 'detail.html', {
    newFilePath: 'overview.html',
    newTitle: '总览',
  }).project;
  const mergedConcurrent = mergeAgentResultIntoLatestProject(
    latestUserToggledSingle,
    agentRenamedEntry,
    'prototype',
    baseConcurrent
  );
  assert.deepEqual(
    mergedConcurrent.productGraph.prototypeConfig,
    { architecture: 'single-spa', entryFilePath: 'overview.html' },
    'field-level merge must preserve BOTH user architecture toggle and Agent renamed entryFilePath'
  );
});

test('Agent multi -> single SPA consolidation: set_prototype_architecture tool, consolidation rules, conservative fallback, and UI/Export contracts', async () => {
  assert.ok(getAllowedToolsForStage('prototype').includes('set_prototype_architecture'));
  assert.equal(getAllowedToolsForStage('idea').includes('set_prototype_architecture'), false);
  assert.equal(getAllowedToolsForStage('sketch').includes('set_prototype_architecture'), false);

  // Prompt intent detectors: accurate on explicit switch/merge/split prompts, quiet on normal edits
  assert.equal(shouldSyncSinglePageArchitecture('请将当前多页面合并回单页 SPA'), true);
  assert.equal(shouldSyncSinglePageArchitecture('太散了，帮我切回单页'), true);
  assert.equal(shouldSyncSinglePageArchitecture('merge these screens back into a single-page SPA'), true);
  assert.equal(shouldSyncSinglePageArchitecture('删除多余的 detail.html'), false);
  assert.equal(shouldSyncSinglePageArchitecture('在这个单页里修改标题颜色'), false);

  assert.equal(shouldSyncMultiPageArchitecture('将当前单页 SPA 拆分为多页面流程'), true);
  assert.equal(shouldSyncMultiPageArchitecture('拆成多页'), true);
  assert.equal(shouldSyncMultiPageArchitecture('split into multi-page flow'), true);
  assert.equal(shouldSyncMultiPageArchitecture('优化多页导航条的间距'), false);

  // System rules: explicit single-spa with 3 existing screens includes consolidation instructions,
  // and Stage 2 explicit single layout overrides stale 3-screen sketch when architecture is auto
  const singleConsolidateRule = buildPrototypeStageSystemRules({
    hasExistingPrototype: true,
    existingScreenCount: 3,
    prototypeConfig: { architecture: 'single-spa' },
  });
  assert.ok(singleConsolidateRule.includes('Currently 3 separate `.html` screens exist'));
  assert.ok(singleConsolidateRule.includes('call `delete_html` on EVERY redundant secondary'));
  assert.ok(singleConsolidateRule.includes('set_prototype_architecture'));

  const stage2SingleOverridesStaleSketch = buildPrototypeStageSystemRules({
    hasExistingPrototype: false,
    wireframeConfig: { device: 'desktop', layout: 'single' },
    prototypeConfig: { architecture: 'auto' },
    sketchScreenCount: 3,
    sketchIsStale: false,
  });
  assert.match(stage2SingleOverridesStaleSketch, /PAGE ARCHITECTURE = SINGLE SCREEN FOCUS/);

  // End-to-end 1: Agent consolidates 3-page project back to single-spa via write_html + delete_html + set_prototype_architecture
  let capturedSystem = '';
  let turn1 = 0;
  const mergeModel = new MockLanguageModelV1({
    doStream: async (options) => {
      for (const msg of options.prompt || []) {
        if (msg.role === 'system' && typeof msg.content === 'string') {
          capturedSystem = msg.content;
        }
      }
      turn1 += 1;
      if (turn1 === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-read-det',
                toolName: 'read_html',
                args: JSON.stringify({ filePath: 'detail.html' }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-write-spa',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  title: '合并单页工作台',
                  label: '合并多页为单文件 SPA',
                  html: '<!doctype html><html lang="zh-CN"><head><title>合并单页工作台</title></head><body><main><div data-hidesign-state-view="populated"><button type="button" onclick="window.__tab=\'detail\'">查看详情</button></div></main></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-del-det',
                toolName: 'delete_html',
                args: JSON.stringify({ filePath: 'detail.html', reason: '已合并进入单页 SPA' }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-del-set',
                toolName: 'delete_html',
                args: JSON.stringify({ filePath: 'settings.html', reason: '已合并进入单页 SPA' }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-arch-single',
                toolName: 'set_prototype_architecture',
                args: JSON.stringify({ architecture: 'single-spa', entryFilePath: 'index.html' }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 200, completionTokens: 120 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已将全部页面合并为单文件 SPA，并移除了多余独立页面。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 120, completionTokens: 30 } },
          ],
        }),
      };
    },
  });

  const threePageProject = makeProject({
    stage: 'prototype',
    activeScreenFilePath: 'detail.html',
    files: {
      'index.html': '<!doctype html><html><head><title>首页</title></head><body><button data-nav-target="detail.html">详情</button></body></html>',
      'detail.html': '<!doctype html><html><head><title>详情</title></head><body>详情内容</body></html>',
      'settings.html': '<!doctype html><html><head><title>设置</title></head><body>设置内容</body></html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '详情', route: '/detail', filePath: 'detail.html', purpose: '' },
        { id: 's3', code: '03', title: '设置', route: '/settings', filePath: 'settings.html', purpose: '' },
      ],
    },
  });

  const mergedRun = await streamCloudDesignAgent(
    threePageProject,
    {
      projectId: threePageProject.id,
      stage: 'prototype',
      prompt: '把当前多页面合并回单页 SPA',
    },
    () => {},
    undefined,
    { model: mergeModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );

  assert.ok(
    capturedSystem.includes('Preferred Architecture: multi-page'),
    'existing-project systemPrompt must expose Preferred Architecture'
  );
  assert.deepEqual(Object.keys(mergedRun.project.files), ['index.html']);
  assert.deepEqual(mergedRun.project.productGraph.prototypeConfig, {
    architecture: 'single-spa',
    entryFilePath: 'index.html',
  });
  assert.equal(mergedRun.project.activeScreenFilePath, 'index.html');
  assert.equal(scanPrototypeScreenLinks(mergedRun.project.files).brokenLinks.length, 0);
  assert.ok(
    mergedRun.project.versions.some((v) => v.filePath === 'detail.html' && v.branchName === 'backup'),
    'deleted detail.html must be backed up in Version Tree'
  );

  // End-to-end 2: Conservative architecture fallback syncs multi-page -> single-spa when model omits set_prototype_architecture
  let turn2 = 0;
  const fallbackModel = new MockLanguageModelV1({
    doStream: async () => {
      turn2 += 1;
      if (turn2 === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-fb-write',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  title: '单页总览',
                  label: '合并为单页',
                  html: '<!doctype html><html><head><title>单页总览</title></head><body><main>Merged</main></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-fb-del',
                toolName: 'delete_html',
                args: JSON.stringify({ filePath: 'detail.html' }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 100, completionTokens: 60 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已切回单页。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 60, completionTokens: 15 } },
          ],
        }),
      };
    },
  });

  const twoPageProj = makeProject({
    stage: 'prototype',
    files: {
      'index.html': '<!doctype html><html><body>Home</body></html>',
      'detail.html': '<!doctype html><html><body>Detail</body></html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '详情', route: '/detail', filePath: 'detail.html', purpose: '' },
      ],
    },
  });
  const fbRes = await streamCloudDesignAgent(
    twoPageProj,
    { projectId: twoPageProj.id, stage: 'prototype', prompt: '帮我切回单页模式' },
    () => {},
    undefined,
    { model: fallbackModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );
  assert.deepEqual(Object.keys(fbRes.project.files), ['index.html']);
  assert.equal(fbRes.project.productGraph.prototypeConfig?.architecture, 'single-spa');

  // End-to-end 3: Deleting an extra page WITHOUT asking to switch to single-page preserves 'multi-page'
  let turn3 = 0;
  const deleteOnlyModel = new MockLanguageModelV1({
    doStream: async () => {
      turn3 += 1;
      if (turn3 === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-del-only',
                toolName: 'delete_html',
                args: JSON.stringify({ filePath: 'detail.html' }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 60, completionTokens: 20 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已删除 detail.html。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 40, completionTokens: 15 } },
          ],
        }),
      };
    },
  });
  const delOnlyRes = await streamCloudDesignAgent(
    twoPageProj,
    { projectId: twoPageProj.id, stage: 'prototype', prompt: '删除多余的 detail.html' },
    () => {},
    undefined,
    { model: deleteOnlyModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );
  assert.deepEqual(Object.keys(delOnlyRes.project.files), ['index.html']);
  assert.equal(
    delOnlyRes.project.productGraph.prototypeConfig?.architecture,
    'multi-page',
    'routine single-page deletion must NOT silently flip multi-page strategy to single-spa'
  );

  // End-to-end 4: Conservative fallback also syncs single-spa -> multi-page when Agent creates 2+ screens via split
  let turn4 = 0;
  const splitFallbackModel = new MockLanguageModelV1({
    doStream: async () => {
      turn4 += 1;
      if (turn4 === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-split-idx',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  title: '首页',
                  label: '拆分入口页',
                  html: '<!doctype html><html><head><title>首页</title></head><body><button data-nav-target="detail.html">详情</button></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-split-det',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'detail.html',
                  title: '详情页',
                  label: '拆分详情页',
                  html: '<!doctype html><html><head><title>详情页</title></head><body><button data-nav-target="index.html">返回</button></body></html>',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 100, completionTokens: 80 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已拆分为多页。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 60, completionTokens: 15 } },
          ],
        }),
      };
    },
  });
  const singleProj = makeProject({
    stage: 'prototype',
    files: { 'index.html': '<!doctype html><html><body>Single</body></html>' },
    productGraph: {
      ...makeProject().productGraph,
      prototypeConfig: { architecture: 'single-spa', entryFilePath: 'index.html' },
      screens: [{ id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' }],
    },
  });
  const splitRes = await streamCloudDesignAgent(
    singleProj,
    { projectId: singleProj.id, stage: 'prototype', prompt: '请把当前单页拆成多页' },
    () => {},
    undefined,
    { model: splitFallbackModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );
  assert.deepEqual(Object.keys(splitRes.project.files).sort(), ['detail.html', 'index.html']);
  assert.equal(splitRes.project.productGraph.prototypeConfig?.architecture, 'multi-page');

  // Static UI, OpenDesignApp, Export & Share bidirectional contracts
  const repoRoot = process.cwd();
  const wsSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  const appSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );
  const exportRouteSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/app/api/projects/[id]/export/route.ts'),
    'utf8'
  );
  const modalsSrc = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/StudioModals.tsx'),
    'utf8'
  );

  assert.ok(wsSrc.includes('data-hidesign-arch-action="split-multi"'));
  assert.ok(wsSrc.includes('data-hidesign-arch-action="merge-single"'));
  assert.ok(wsSrc.includes('data-hidesign-arch-action="collapse-single"'));
  assert.ok(wsSrc.includes('countSketchScreenFrames(project.sketchSceneJson)'));
  assert.ok(
    wsSrc.includes('[activeFilePath, project.id, hasPrototypeFiles, fileKeysSignature]'),
    'navHistoryState effect must prune deleted screens when fileKeysSignature changes'
  );
  assert.ok(appSrc.includes('handleMergeToSinglePage'));
  assert.ok(appSrc.includes('handleCollapseToSinglePage'));
  assert.ok(appSrc.includes('buildPrototypeArchDirective'));
  assert.ok(exportRouteSrc.includes('prototypeConfig: project.productGraph.prototypeConfig'));
  assert.ok(exportRouteSrc.includes('entryFilePath: resolveEntryScreenFilePath(project)'));
  assert.ok(modalsSrc.includes('entryFilePath: resolveEntryScreenFilePath(project)'));
});

test('Review Regressions: natural single/multi intent matching, undefined-vs-auto merge parity, relative entryFilePath, query-param navHistory collapse, Stage 2 sync, Share/Export parity, and live ProjectRightWorkspace SSR', async () => {
  // 1. Natural Chinese & English intent matching (including phrases that failed previously + zero false positives)
  for (const singlePrompt of [
    '切换回单页',
    '切换成单页',
    '切换为单页',
    '切换到单页',
    '切到单页',
    '把多页合成一页',
    '合到一个页面里',
    '不要多页了，只要单页',
    '只保留一个页面',
    '请将当前多页面原型完整整合为单个自包含可交互 SPA 页面',
    'switch to single page',
    'combine these views into one page',
  ]) {
    assert.equal(
      shouldSyncSinglePageArchitecture(singlePrompt),
      true,
      `shouldSyncSinglePageArchitecture must match "${singlePrompt}"`
    );
  }

  for (const nonSinglePrompt of [
    '删除多余的 detail.html',
    '在这个单页里修改标题颜色',
    '修改单页标题',
    '在单页里切换一个标签页面',
    '把单页拆成多页',
    '单页切换成多页',
  ]) {
    assert.equal(
      shouldSyncSinglePageArchitecture(nonSinglePrompt),
      false,
      `shouldSyncSinglePageArchitecture must NOT false-positive on "${nonSinglePrompt}"`
    );
  }

  for (const multiPrompt of [
    '单页切换成多页',
    '把单页拆成多页',
    '请将当前单文件 SPA（index.html）合理拆分为多个独立的、完全自包含的 `.html` 页面',
    'expand into multiple pages',
  ]) {
    assert.equal(
      shouldSyncMultiPageArchitecture(multiPrompt),
      true,
      `shouldSyncMultiPageArchitecture must match "${multiPrompt}"`
    );
  }

  // 2. normalizeProjectScreens & resolveEntryScreenFilePath handle relative ./app.html & empty string ""
  const relEntryProj = makeProject({
    files: {
      'home.html': '<!doctype html><html><body>Home</body></html>',
      'app.html': '<!doctype html><html><body>App</body></html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      prototypeConfig: { architecture: 'single-spa', entryFilePath: './app.html' },
    },
  });
  assert.equal(resolveEntryScreenFilePath(relEntryProj), 'app.html');
  const normRel = normalizeProjectScreens(relEntryProj);
  assert.deepEqual(normRel.productGraph.prototypeConfig, {
    architecture: 'single-spa',
    entryFilePath: 'app.html',
  });

  const emptyEntryProj = makeProject({
    files: { 'index.html': '<!doctype html><html><body>Index</body></html>' },
    productGraph: {
      ...makeProject().productGraph,
      prototypeConfig: { architecture: 'single-spa', entryFilePath: '' },
    },
  });
  const normEmptyEntry = normalizeProjectScreens(emptyEntryProj);
  assert.deepEqual(normEmptyEntry.productGraph.prototypeConfig, { architecture: 'single-spa' });
  assert.equal('entryFilePath' in (normEmptyEntry.productGraph.prototypeConfig || {}), false);

  // 3. mergeAgentResultIntoLatestProject preserves Agent architecture switch even when base was undefined
  //    and user concurrently set entryFilePath (materializing architecture: 'auto')
  const baseUnsetArch = normalizeProjectScreens(
    makeProject({
      files: {
        'index.html': '<!doctype html><html><body>Home</body></html>',
        'detail.html': '<!doctype html><html><body>Detail</body></html>',
      },
      productGraph: {
        ...makeProject().productGraph,
        prototypeConfig: undefined,
      },
    })
  );
  const latestUserSetEntry: ProjectRecord = {
    ...baseUnsetArch,
    productGraph: {
      ...baseUnsetArch.productGraph,
      prototypeConfig: { architecture: 'auto', entryFilePath: 'index.html' },
    },
  };
  const agentSwitchedSingle: ProjectRecord = {
    ...baseUnsetArch,
    files: { 'index.html': '<!doctype html><html><body>Merged SPA</body></html>' },
    productGraph: {
      ...baseUnsetArch.productGraph,
      screens: baseUnsetArch.productGraph.screens.filter((s) => s.filePath === 'index.html'),
      prototypeConfig: { architecture: 'single-spa', entryFilePath: 'index.html' },
    },
  };
  const mergedUnsetVsAuto = mergeAgentResultIntoLatestProject(
    latestUserSetEntry,
    agentSwitchedSingle,
    'prototype',
    baseUnsetArch
  );
  assert.deepEqual(
    mergedUnsetVsAuto.productGraph.prototypeConfig,
    { architecture: 'single-spa', entryFilePath: 'index.html' },
    'undefined base architecture and explicit auto latest architecture are semantically equal; Agent switch to single-spa must survive'
  );

  // 4. reconcileScreenNavHistory collapses multi-page query/hash history cleanly when returning to 1 screen
  const queryNavHistory = {
    entries: [
      { filePath: 'index.html', query: '', hash: '' },
      { filePath: 'detail.html', query: '?id=1', hash: '' },
      { filePath: 'index.html', query: '?tab=overview', hash: '#top' },
    ],
    index: 2,
  };
  const afterCollapseHistory = reconcileScreenNavHistory(
    queryNavHistory,
    { 'index.html': '<!doctype html><html><body>SPA</body></html>' },
    'index.html',
    { query: '?tab=overview', hash: '#top' }
  );
  assert.deepEqual(afterCollapseHistory, {
    entries: [{ filePath: 'index.html', query: '', hash: '' }],
    index: 0,
  });
  // Idempotent reference check on second reconciliation
  assert.equal(
    reconcileScreenNavHistory(
      afterCollapseHistory,
      { 'index.html': '<!doctype html><html><body>SPA</body></html>' },
      'index.html'
    ),
    afterCollapseHistory
  );
  // Multi-page deletion prunes deleted middle page while preserving remaining 2-page history
  const multiDelHistory = reconcileScreenNavHistory(
    {
      entries: [
        { filePath: 'index.html', query: '', hash: '' },
        { filePath: 'detail.html', query: '?id=1', hash: '' },
        { filePath: 'settings.html', query: '', hash: '' },
      ],
      index: 2,
    },
    {
      'index.html': '<html></html>',
      'settings.html': '<html></html>',
    },
    'settings.html'
  );
  assert.deepEqual(
    multiDelHistory.entries.map((e) => e.filePath),
    ['index.html', 'settings.html']
  );
  assert.equal(multiDelHistory.index, 1);

  // 5. Stage 2 single layout synced onto multi-page prototype surfaces consolidation rule,
  //    and non-index entryFilePath is reflected accurately
  const stage2SyncSingleRule = buildPrototypeStageSystemRules({
    hasExistingPrototype: true,
    existingScreenCount: 3,
    wireframeConfig: { device: 'desktop', layout: 'single' },
    prototypeConfig: { architecture: 'auto', entryFilePath: 'app.html' },
    syncSource: 'sketch',
  });
  assert.ok(stage2SyncSingleRule.includes('app.html'));
  assert.ok(stage2SyncSingleRule.includes('delete_html'));

  // 6. End-to-end streamCloudDesignAgent:
  //    (a) 1-page project stuck in multi-page syncs back to single-spa on "切换回单页" even without set_prototype_architecture
  //    (b) Blank canvas systemPrompt exposes Preferred Architecture: auto (effective: single-spa) when Stage 2 layout is single
  let capturedBlankSystem = '';
  const onePageMultiProj = normalizeProjectScreens(
    makeProject({
      stage: 'prototype',
      files: { 'index.html': '<!doctype html><html><body>Home</body></html>' },
      productGraph: {
        ...makeProject().productGraph,
        prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
      },
    })
  );
  const onePageSwitchModel = new MockLanguageModelV1({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      stream: simulateReadableStream({
        chunks: [
          { type: 'text-delta', textDelta: '已确认保持在单页 SPA 模式。' },
          { type: 'finish', finishReason: 'stop', usage: { promptTokens: 50, completionTokens: 20 } },
        ],
      }),
    }),
  });
  const onePageSwitchRes = await streamCloudDesignAgent(
    onePageMultiProj,
    { projectId: onePageMultiProj.id, stage: 'prototype', prompt: '切换回单页模式' },
    () => {},
    undefined,
    { model: onePageSwitchModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );
  assert.equal(
    onePageSwitchRes.project.productGraph.prototypeConfig?.architecture,
    'single-spa',
    '1-page project in multi-page mode must sync to single-spa on explicit "切换回单页模式"'
  );

  // (b) 2-page project in single-spa expanding on explicit "切换成多页，再加设置页" syncs to multi-page
  let turnExpand = 0;
  const expandFromTwoModel = new MockLanguageModelV1({
    doStream: async () => {
      turnExpand += 1;
      if (turnExpand === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-exp-set',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'settings.html',
                  title: '设置页',
                  label: '新增设置页',
                  html: '<!doctype html><html><head><title>设置页</title></head><body><main>Settings</main></body></html>',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 50, completionTokens: 40 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已按多页模式新增设置页。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 40, completionTokens: 15 } },
          ],
        }),
      };
    },
  });
  const twoPageSingleMismatch = normalizeProjectScreens(
    makeProject({
      stage: 'prototype',
      files: {
        'index.html': '<!doctype html><html><body>Home</body></html>',
        'detail.html': '<!doctype html><html><body>Detail</body></html>',
      },
      productGraph: {
        ...makeProject().productGraph,
        prototypeConfig: { architecture: 'single-spa', entryFilePath: 'index.html' },
      },
    })
  );
  const expandRes = await streamCloudDesignAgent(
    twoPageSingleMismatch,
    { projectId: twoPageSingleMismatch.id, stage: 'prototype', prompt: '切换成多页，再加设置页' },
    () => {},
    undefined,
    { model: expandFromTwoModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );
  assert.equal(expandRes.project.productGraph.prototypeConfig?.architecture, 'multi-page');
  assert.ok('settings.html' in expandRes.project.files);

  // (c) Blank canvas systemPrompt exposes effective single-spa when Stage 2 layout is single
  const blankStage2SingleProj = makeProject({
    stage: 'prototype',
    files: {},
    productGraph: {
      ...makeProject().productGraph,
      wireframeConfig: { device: 'desktop', layout: 'single' },
      prototypeConfig: { architecture: 'auto' },
    },
  });
  const blankPromptModel = new MockLanguageModelV1({
    doStream: async (options) => {
      for (const m of options.prompt || []) {
        if (m.role === 'system' && typeof m.content === 'string') capturedBlankSystem = m.content;
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '收到。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 30, completionTokens: 10 } },
          ],
        }),
      };
    },
  });
  await streamCloudDesignAgent(
    blankStage2SingleProj,
    { projectId: blankStage2SingleProj.id, stage: 'prototype', prompt: '你好' },
    () => {},
    undefined,
    { model: blankPromptModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );
  assert.ok(
    capturedBlankSystem.includes('Preferred Architecture: auto (effective: single-spa)'),
    'blank canvas systemPrompt must surface resolved Stage 2 effective architecture'
  );

  // 7. Single-page interactive bundle hides unused Back/Forward arrows and single-screen tab pill
  const singleBundle = buildInteractiveMultiPageBundleHtml(
    normalizeProjectScreens(
      makeProject({
        files: { 'index.html': '<!doctype html><html><head><title>单页</title></head><body>SPA</body></html>' },
      })
    ),
    ':root { --bg: #ffffff; }'
  );
  assert.ok(singleBundle.includes('var isMulti = screens.length > 1;'));
  assert.ok(singleBundle.includes("backBtn.style.display = isMulti ? '' : 'none';"));

  // 8. Real React SSR rendering of <ProjectRightWorkspace> across bidirectional single <-> multi-page states
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ProjectRightWorkspace } = await import(
    '../apps/web/src/components/od/ProjectRightWorkspace.tsx'
  );

  const noop = () => {};
  const asyncNoop = async () => {};
  const baseWsProps = {
    stage: 'prototype' as const,
    chatCollapsed: false,
    catalog: null,
    designMd: '',
    tokensCss: ':root { --bg: #ffffff; --fg: #141413; }',
    isLiveModel: true,
    agentBusy: false,
    agentStage: null,
    critiqueOpen: false,
    versionsOpen: false,
    onToggleChat: noop,
    onChangeStage: noop,
    onSelectTension: noop,
    onSelectDesignSystem: noop,
    onSelectWireframeTemplate: noop,
    onGenerateIdeaSpec: asyncNoop,
    onUpdateIdeaScope: noop,
    onRefineIdeaScope: noop,
    onSyncSketchFromIdea: asyncNoop,
    onSyncPrototypeFromIdea: asyncNoop,
    onSyncPrototypeFromSketch: asyncNoop,
    onDismissSketchDrift: noop,
    onDismissPrototypeDrift: noop,
    onUpdateBrief: noop,
    onGenerateWireframeSketch: asyncNoop,
    onSketchSceneChange: noop,
    onSaveSketch: asyncNoop,
    onSelectScreenFile: noop,
    onAddScreenFile: noop,
    onRenameScreenFile: noop,
    onDeleteScreenFile: noop,
    onUpdatePrototypeConfig: noop,
    onSplitToMultiPage: noop,
    onMergeToSinglePage: noop,
    onCollapseToSinglePage: noop,
    onCreateBrokenLinkScreen: noop,
    onConvertBrokenLinksToInPage: noop,
    onUpdateTweaks: noop,
    onCommitManualEdit: noop,
    onSubmitDrawAnnotation: asyncNoop,
    onCreateCanvasComment: asyncNoop,
    onResolveComment: asyncNoop,
    onDeleteComment: asyncNoop,
    onQuoteToChat: noop,
    onDigestAllComments: noop,
    onToggleCritique: noop,
    onToggleVersions: noop,
    onOpenShare: noop,
  };

  // SSR (a): 3-page project switched to single-spa -> sidebar renders mismatch cue, AI merge, AND instant collapse
  const threePageSingleProj = normalizeProjectScreens(
    makeProject({
      activeScreenFilePath: 'index.html',
      files: {
        'index.html': '<!doctype html><html><head><title>首页</title></head><body>Home</body></html>',
        'detail.html': '<!doctype html><html><head><title>详情</title></head><body>Detail</body></html>',
        'settings.html': '<!doctype html><html><head><title>设置</title></head><body>Settings</body></html>',
      },
      productGraph: {
        ...makeProject().productGraph,
        prototypeConfig: { architecture: 'single-spa', entryFilePath: 'index.html' },
      },
    })
  );
  const ssrMismatchOpen = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWsProps,
      project: threePageSingleProj,
      defaultShowFiles: true,
    })
  );
  assert.ok(ssrMismatchOpen.includes('当前仍有 3 个独立页面，可合并或精简为单页'));
  assert.ok(ssrMismatchOpen.includes('data-hidesign-arch-action="merge-single"'));
  assert.ok(ssrMismatchOpen.includes('data-hidesign-arch-action="collapse-single"'));
  assert.ok(ssrMismatchOpen.includes('仅保留「首页」（其余存至版本树）'));
  assert.equal(ssrMismatchOpen.includes('data-hidesign-arch-action="split-multi"'), false);

  // SSR (b): Collapsed sidebar still surfaces mismatch indicator dot on FolderTree button
  const ssrMismatchClosed = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWsProps,
      project: threePageSingleProj,
      defaultShowFiles: false,
    })
  );
  assert.ok(ssrMismatchClosed.includes('data-hidesign-pages-indicator="true"'));

  // SSR (c): Offline (!isLiveModel) multi-page project exposes instant lossless collapse without AI button
  const ssrOfflineMulti = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWsProps,
      isLiveModel: false,
      project: normalizeProjectScreens({
        ...threePageSingleProj,
        productGraph: {
          ...threePageSingleProj.productGraph,
          prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
        },
      }),
      defaultShowFiles: true,
    })
  );
  assert.equal(ssrOfflineMulti.includes('data-hidesign-arch-action="merge-single"'), false);
  assert.ok(ssrOfflineMulti.includes('data-hidesign-arch-action="collapse-single"'));

  // SSR (d): 1-page single-spa project with leftover broken link surfaces "让 AI 改为页内交互（保持单页）"
  const collapsedWithBrokenLink = normalizeProjectScreens(
    makeProject({
      activeScreenFilePath: 'index.html',
      files: {
        'index.html':
          '<!doctype html><html><head><title>首页</title></head><body><button data-nav-target="detail.html">详情</button></body></html>',
      },
      productGraph: {
        ...makeProject().productGraph,
        prototypeConfig: { architecture: 'single-spa', entryFilePath: 'index.html' },
      },
    })
  );
  const ssrSingleBroken = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWsProps,
      project: collapsedWithBrokenLink,
      defaultShowFiles: true,
    })
  );
  assert.ok(ssrSingleBroken.includes('data-hidesign-broken-links="true"'));
  assert.ok(ssrSingleBroken.includes('data-hidesign-broken-link-action="convert-in-page"'));
  assert.ok(ssrSingleBroken.includes('让 AI 改为页内交互（保持单页）'));
  assert.equal(ssrSingleBroken.includes('aria-label="返回上一页"'), false, 'single-page toolbar must hide Back/Forward arrows');

  // SSR (e): 1-page project in multi-page mode renders mismatch cue + split button + closed-sidebar dot
  const onePageMultiMismatchProj = normalizeProjectScreens(
    makeProject({
      activeScreenFilePath: 'index.html',
      files: {
        'index.html': '<!doctype html><html><head><title>首页</title></head><body>Home</body></html>',
      },
      productGraph: {
        ...makeProject().productGraph,
        prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
      },
    })
  );
  const ssrOnePageMultiOpen = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWsProps,
      project: onePageMultiMismatchProj,
      defaultShowFiles: true,
    })
  );
  assert.ok(ssrOnePageMultiOpen.includes('当前仅 1 个页面，尚未拆分为多页'));
  assert.ok(ssrOnePageMultiOpen.includes('data-hidesign-arch-action="split-multi"'));
  assert.equal(ssrOnePageMultiOpen.includes('data-hidesign-arch-action="merge-single"'), false);

  const ssrOnePageMultiClosed = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWsProps,
      project: onePageMultiMismatchProj,
      defaultShowFiles: false,
    })
  );
  assert.ok(ssrOnePageMultiClosed.includes('data-hidesign-pages-indicator="true"'));

  // SSR (f): Blank prototype canvas respects Stage 2 single layout when architecture is auto
  const ssrBlankSingle = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWsProps,
      project: blankStage2SingleProj,
      defaultShowFiles: false,
    })
  );
  assert.ok(ssrBlankSingle.includes('当前关联草图：默认单页聚焦'));

  // 8b. Isolated repository persistence round-trip (single -> multi -> collapse back to single -> read by id & shareSlug)
  const { saveProject, updateProjectAtomic, getProjectById, getProjectByShareSlug } = await import(
    '../packages/db/src/repository.ts'
  );
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hidesign-arch-rt-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  process.env.HIDESIGN_DATA_DIR = tmpDataDir;
  try {
    const savedMulti = await saveProject(threePageSingleProj);
    assert.equal(Object.keys(savedMulti.files).length, 3);
    assert.equal(savedMulti.productGraph.prototypeConfig?.architecture, 'single-spa');

    const collapsedState = collapseProjectToSingleScreen(savedMulti, 'index.html').project;
    const wirePatch = JSON.parse(JSON.stringify(computeProjectPatch(savedMulti, collapsedState)));
    const persistedSingle = await updateProjectAtomic(savedMulti.id, savedMulti.workspaceId, (existing) =>
      applyProjectPatch(existing, wirePatch)
    );
    assert.ok(persistedSingle);
    assert.deepEqual(Object.keys(persistedSingle.files), ['index.html']);
    assert.deepEqual(persistedSingle.productGraph.prototypeConfig, {
      architecture: 'single-spa',
      entryFilePath: 'index.html',
    });

    const reloadedById = await getProjectById(savedMulti.id, savedMulti.workspaceId);
    const reloadedByShare = await getProjectByShareSlug(savedMulti.shareSlug);
    assert.deepEqual(Object.keys(reloadedById?.files || {}), ['index.html']);
    assert.equal(reloadedById?.productGraph.prototypeConfig?.architecture, 'single-spa');
    assert.deepEqual(Object.keys(reloadedByShare?.files || {}), ['index.html']);
    assert.equal(reloadedByShare?.productGraph.prototypeConfig?.architecture, 'single-spa');
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }

  // 9. Share POST route + OpenDesignApp onRestore + ShareExportModal MCP parity contracts
  const shareApiSrc = fs.readFileSync(
    path.join(ROOT, 'apps/web/app/api/share/[slug]/route.ts'),
    'utf8'
  );
  const sharePageSrc = fs.readFileSync(
    path.join(ROOT, 'apps/web/app/share/[slug]/page.tsx'),
    'utf8'
  );
  const appSrc = fs.readFileSync(
    path.join(ROOT, 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );
  const modalsSrc = fs.readFileSync(
    path.join(ROOT, 'apps/web/src/components/StudioModals.tsx'),
    'utf8'
  );
  assert.ok(
    shareApiSrc.includes('requestedFile in project.files') &&
      shareApiSrc.includes('resolveEntryScreenFilePath(project)'),
    'POST /api/share/[slug] must validate filePath against live files so collapsed pages never receive orphan comments'
  );
  assert.ok(
    sharePageSrc.includes('reconcileScreenNavHistory(') &&
      sharePageSrc.includes('syncUrlParams(nextActive'),
    'PublicSharePage must reconcile nav history and sync URL params when activeFile falls back after collapse'
  );
  assert.ok(
    appSrc.includes('didReviveDeletedPage &&') && appSrc.includes('handleConvertBrokenLinksToInPage'),
    'OpenDesignApp must promote single-spa on single-file deleted-page revival and wire single-SPA broken-link conversion'
  );
  assert.ok(
    modalsSrc.includes('files: Object.keys(project.files)') && modalsSrc.includes('slug: project.slug'),
    'ShareExportModal MCP handoff JSON must match ZIP hidesign-handoff.mcp.json schema'
  );
});
