import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  applyDesignTweaksPatch,
  buildBrandAssetsFontFaceCss,
  buildExplicitTweaksCss,
  buildExplicitTweaksVars,
  DESIGN_SYSTEM_BODY_FONT_PRESETS,
  DESIGN_SYSTEM_DISPLAY_FONT_PRESETS,
  getDefaultFontsForMood,
  MANAGED_PREVIEW_TOKEN_KEYS,
  type ProjectRecord,
} from '../packages/shared/src/index';
import { createWorkspaceBrandAsset } from '../packages/db/src/index';
import { auditPrototypeHtml } from '../packages/agent-core/src/orchestrator';
import {
  buildRuntimeDynamicWebFontLoaderJs,
  buildStreamingPreviewShellHtml,
  countFirstFrameTelemetryIssues,
  formatSelfHealPromptFromTelemetry,
  hasActionableFirstFrameTelemetry,
  hoistCssImportsInHtmlStyles,
  hoistCssImportsInStyleText,
  INJECT_MANAGED_TOKEN_KEYS,
  injectHiDesignPreviewBridges,
  resolveAutoGoogleFontLinkTag,
  resolveAutoGoogleFontResolution,
  resolveAutoGoogleFontsHref,
} from '../packages/open-design-kit/src/edit-mode/inject';
import {
  buildVersionPreviewSrcDoc,
  wrapDesignSystemSpecimenSrcDoc,
} from '../apps/web/src/lib/versionPreviewDoc';
import { buildPrototypeThumbnailSrcDoc } from '../apps/web/src/lib/thumbnailScale';
import {
  buildReactTailwindComponent,
  buildStandaloneInlinedHtml,
} from '../apps/web/src/lib/exporters';
import {
  buildInteractiveNextJsBundle,
  buildInteractiveVue3Bundle,
} from '../apps/web/src/lib/interactiveCodeExporter';
import {
  buildHiDesignProjectArchiveJson,
  parseHiDesignProjectArchive,
} from '../apps/web/src/lib/productSpecExporter';

test('Google Fonts auto-resolver loads Chinese artistic & Latin web fonts while skipping OS-shadowed fallbacks and duplicates', () => {
  // 1. Chinese artistic signage + Duolingo Mona Sans / Nunito
  const bakeryHtml = `<!doctype html><html lang="zh-CN"><head><style>
    :root {
      --font-display: "Feather Bold", "DIN Round Pro", "Nunito", "PingFang SC", sans-serif;
      --font-body: "Mona Sans", "PingFang SC", system-ui, sans-serif;
      --font-sign: "ZCOOL XiaoWei", "Ma Shan Zheng", "Kaiti SC", STKaiti, serif;
    }
    header #brand, main h1 { font-family: var(--font-sign); font-weight: 400; }
    .time { font: 800 23px/1.3 "Space Grotesk", sans-serif; }
  </style></head><body><h1>今日出炉</h1></body></html>`;

  const href = resolveAutoGoogleFontsHref(bakeryHtml);
  assert.ok(href.startsWith('https://fonts.googleapis.com/css2?'));
  assert.ok(href.includes('family=Nunito:'), 'must resolve Nunito for display stack');
  assert.ok(href.includes('family=Mona+Sans:'), 'must resolve Mona Sans for body stack');
  assert.ok(href.includes('family=ZCOOL+XiaoWei'), 'must resolve ZCOOL XiaoWei artistic Chinese font');
  assert.ok(href.includes('family=Ma+Shan+Zheng'), 'must resolve Ma Shan Zheng brush Chinese font');
  assert.ok(href.includes('family=Space+Grotesk:'), 'must resolve shorthand `font:` family');
  assert.equal(href.includes('MiSans'), false, 'must never leak host MiSans font');

  // 2. Fallback ordering guard: do NOT fetch Noto Sans SC when positioned behind installed PingFang SC,
  //    and do NOT fetch Inter when positioned behind -apple-system / system-ui
  const pureSystemFallbackHtml = `<!doctype html><html><head><style>
    body { font-family: -apple-system, BlinkMacSystemFont, Inter, "PingFang SC", "Noto Sans SC", sans-serif; }
  </style></head><body>Hi</body></html>`;
  assert.equal(
    resolveAutoGoogleFontsHref(pureSystemFallbackHtml),
    '',
    'must not fetch web fonts shadowed behind installed OS system fonts'
  );

  // 3. Lead Latin web font + OS CJK fallback -> loads ONLY Inter, NOT shadowed Noto Sans SC
  const leadInterHtml = `<!doctype html><html><head><style>
    body { font-family: Inter, -apple-system, "PingFang SC", "Noto Sans SC", sans-serif; }
  </style></head><body>Hi</body></html>`;
  const interHref = resolveAutoGoogleFontsHref(leadInterHtml);
  assert.ok(interHref.includes('family=Inter:'));
  assert.equal(interHref.includes('Noto+Sans+SC'), false);

  // 4. Deduplication against existing <link> and @font-face (workspace brand fonts)
  const alreadyCoveredHtml = `<!doctype html><html><head>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;600&display=swap">
    <style>
      :root { --font-sans: "Geist", sans-serif; --font-brand: "Space Grotesk", sans-serif; }
    </style>
  </head><body></body></html>`;
  const brandCss = `@font-face { font-family: "Space Grotesk"; src: url("data:font/woff2;base64,AAAA") format("woff2"); }`;
  assert.equal(
    resolveAutoGoogleFontLinkTag(alreadyCoveredHtml, [brandCss]),
    '',
    'must skip families already covered by <link> or @font-face'
  );
});

test('CSS @import hoister normalizes misplaced @import rules without touching comments, strings, or scripts', () => {
  const unchanged = `@import url("https://fonts.googleapis.com/css2?family=Inter&display=swap");\n:root { --bg: #fff; }`;
  assert.equal(hoistCssImportsInStyleText(unchanged), unchanged);

  const patchedStyle = [
    '@charset "UTF-8";',
    '@layer reset, tokens;',
    ':root { --bg: #ffffff; --note: "@import url(https://fake.example/in-string.css);"; }',
    '/* @import url("https://fake.example/in-comment.css"); */',
    '.hero::after { content: "@import \'not-an-import.css\';"; }',
    '@import url("https://fonts.googleapis.com/css2?family=Ma+Shan+Zheng&display=swap");',
    'h1 { font-family: "Ma Shan Zheng", serif; }',
  ].join('\n');

  const hoisted = hoistCssImportsInStyleText(patchedStyle);
  const charsetIdx = hoisted.indexOf('@charset');
  const layerStmtIdx = hoisted.indexOf('@layer reset, tokens;');
  const importIdx = hoisted.indexOf('@import url("https://fonts.googleapis.com/css2?family=Ma+Shan+Zheng');
  const rootIdx = hoisted.indexOf(':root {');
  assert.ok(charsetIdx === 0 && layerStmtIdx > charsetIdx);
  assert.ok(importIdx > layerStmtIdx && importIdx < rootIdx, 'misplaced @import must precede :root');
  assert.ok(hoisted.includes('"@import url(https://fake.example/in-string.css);"'));
  assert.ok(hoisted.includes('/* @import url("https://fake.example/in-comment.css"); */'));

  const htmlWithScript = `<!doctype html><html><head><style>:root{--a:1}@import url("https://fonts.googleapis.com/css2?family=ZCOOL+XiaoWei&display=swap");</style></head><body><script>const s = ":root{} @import url('x');";</script></body></html>`;
  const hoistedHtml = hoistCssImportsInHtmlStyles(htmlWithScript);
  assert.ok(
    hoistedHtml.indexOf('@import url("https://fonts.googleapis.com/css2?family=ZCOOL+XiaoWei') <
      hoistedHtml.indexOf(':root{--a:1}')
  );
  assert.ok(hoistedHtml.includes(`const s = ":root{} @import url('x');";`));
});

test('Cross-host font loading & @import parity across Preview, Streaming, Version Diff, Specimen, Thumbnail & Exports', async () => {
  const protoHtml = `<!doctype html><html lang="zh-CN"><head><style>
    :root { --bg: #fff; --fg: #222; }
    @import url("https://fonts.googleapis.com/css2?family=Long+Cang&display=swap");
    h1 { font-family: "ZCOOL XiaoWei", "Long Cang", serif; }
  </style></head><body><main><h1>巷口烘焙 · 今日出炉</h1></main></body></html>`;

  const duolingoCss = await fs.readFile(
    path.join(process.cwd(), 'assets/design-systems/duolingo/tokens.css'),
    'utf8'
  );
  const duolingoSpecimen = await fs.readFile(
    path.join(process.cwd(), 'assets/design-systems/duolingo/components.html'),
    'utf8'
  );

  // 1. Live Workspace / Share preview bridge
  const liveDoc = injectHiDesignPreviewBridges(protoHtml, {
    designTokensCss: duolingoCss,
    filePath: 'index.html',
  });
  assert.ok(liveDoc.includes('id="hidesign-auto-webfonts"'));
  assert.ok(liveDoc.includes('ZCOOL+XiaoWei'));
  assert.ok(liveDoc.includes('Nunito'));
  assert.ok(liveDoc.includes('Mona+Sans'));
  assert.equal(liveDoc.includes('Long+Cang&family='), false, 'Long Cang is already in @import');
  assert.ok(
    liveDoc.indexOf('@import url("https://fonts.googleapis.com/css2?family=Long+Cang') <
      liveDoc.indexOf(':root { --bg: #fff;')
  );

  // 2. Streaming preview shell (multi-style join hoists @import & loads Google Fonts)
  const streamDoc = buildStreamingPreviewShellHtml(
    `<head><style>:root{--x:1}</style><style>@import url("https://fonts.googleapis.com/css2?family=Ma+Shan+Zheng&display=swap"); h1{font-family:"ZCOOL KuaiLe",cursive;}</style></head><body><h1>出炉</h1>`,
    { designTokensCss: duolingoCss }
  );
  assert.ok(streamDoc.includes('ZCOOL+KuaiLe'));
  assert.ok(
    streamDoc.indexOf('@import url("https://fonts.googleapis.com/css2?family=Ma+Shan+Zheng') <
      streamDoc.indexOf(':root{--x:1}')
  );

  // 3. Version Studio preview & Built-in Design System Specimen wrapper
  const vdiffDoc = buildVersionPreviewSrcDoc(
    protoHtml,
    duolingoCss,
    { densityScale: 1, fontMood: 'artistic', darkMode: false },
    'preview'
  );
  assert.ok(vdiffDoc.includes('id="hidesign-auto-webfonts"'));
  assert.ok(vdiffDoc.includes('Fraunces'));

  const wrappedDuolingoSpec = wrapDesignSystemSpecimenSrcDoc(duolingoSpecimen);
  assert.ok(wrappedDuolingoSpec.includes('id="hidesign-auto-webfonts"'));
  assert.ok(wrappedDuolingoSpec.includes('Nunito'));
  assert.ok(wrappedDuolingoSpec.includes('Mona+Sans'));
  assert.ok(wrappedDuolingoSpec.includes('JetBrains+Mono'));

  // 4. Thumbnail / Flow Canvas & Standalone HTML Export
  const thumbDoc = buildPrototypeThumbnailSrcDoc({
    html: protoHtml,
    tokensCss: duolingoCss,
  });
  assert.ok(thumbDoc.includes('id="hidesign-auto-webfonts"'));
  assert.ok(thumbDoc.includes('ZCOOL+XiaoWei'));

  const standaloneDoc = buildStandaloneInlinedHtml(protoHtml, duolingoCss, {
    densityScale: 1,
    fontMood: 'design-system',
    darkMode: false,
  });
  assert.ok(standaloneDoc.includes('id="hidesign-auto-webfonts"'));
  assert.equal(standaloneDoc.includes('data-od-sandbox-shim'), false);

  // 5. React TSX, Next.js ZIP, and Vue 3 ZIP exports preserve hoisted @import & Google Fonts
  const reactTsx = buildReactTailwindComponent({
    componentName: 'BakeryHome',
    html: protoHtml,
    tokensCss: duolingoCss,
    tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
  });
  assert.ok(
    reactTsx.indexOf('@import url("https://fonts.googleapis.com/css2?family=Long+Cang') <
      reactTsx.indexOf(':root {'),
    'React TSX combinedCss must hoist @import before :root'
  );
  assert.ok(reactTsx.includes('ZCOOL+XiaoWei'));

  const sampleProj: ProjectRecord = {
    id: 'proj-font-exp',
    workspaceId: 'ws-test',
    name: '巷口烘焙',
    slug: 'bakery',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    sketchSceneJson: '',
    productGraph: {
      brief: '社区烘焙预订',
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'duolingo',
      wireframeTemplateSlug: 'wireframe-greybox',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'artistic', darkMode: false },
      screens: [
        {
          id: 's1',
          code: '01',
          title: '今日出炉',
          route: '/index',
          filePath: 'index.html',
          purpose: '首页',
        },
      ],
    },
    files: { 'index.html': protoHtml },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: new Date().toISOString(),
  };

  const nextBundle = buildInteractiveNextJsBundle({
    project: sampleProj,
    tokensCss: duolingoCss,
  });
  const nextGlobals = nextBundle.find((e) => e.name === 'nextjs/app/globals.css')?.content || '';
  const nextLayout = nextBundle.find((e) => e.name === 'nextjs/app/layout.tsx')?.content || '';
  assert.ok(
    nextGlobals.indexOf('@import url("https://fonts.googleapis.com/css2?family=Long+Cang') <
      nextGlobals.indexOf(':root {')
  );
  assert.ok(nextLayout.includes('fonts.googleapis.com/css2?'));

  const vueBundle = buildInteractiveVue3Bundle({
    project: sampleProj,
    tokensCss: duolingoCss,
  });
  const vueIndex = vueBundle.find((e) => e.name === 'vue/index.html')?.content || '';
  assert.ok(vueIndex.includes('fonts.googleapis.com/css2?'));

  // 6. Archive export/import round-trip preserves `artistic` and `rounded` fontMood
  const archiveJson = buildHiDesignProjectArchiveJson(sampleProj);
  const reimported = parseHiDesignProjectArchive(archiveJson);
  assert.equal(reimported.project.productGraph.tweaks.fontMood, 'artistic');
});

test('Latin-before-CJK font stack ordering & managed token parity across Tweaks moods and Design System presets', () => {
  assert.deepEqual([...INJECT_MANAGED_TOKEN_KEYS], [...MANAGED_PREVIEW_TOKEN_KEYS]);
  for (const key of [
    '--font-body',
    '--font-display',
    '--font-sans',
    '--font-heading',
    '--font-sign',
    '--font-mono',
  ]) {
    assert.ok(MANAGED_PREVIEW_TOKEN_KEYS.includes(key), `missing managed font token ${key}`);
  }

  const assertLatinPrecedesCjk = (stack: string, label: string) => {
    const cjkMatch = stack.match(/PingFang|Hiragino|Microsoft YaHei|Noto Sans SC|Noto Serif SC|Songti|STSong|SimSun|Kaiti|STKaiti|ZCOOL|Ma Shan Zheng|LXGW/i);
    const latinMatch = stack.match(/Inter|Source Serif|Newsreader|Georgia|JetBrains Mono|ui-monospace|Nunito|Fredoka|Fraunces|Playfair|Space Grotesk|-apple-system|BlinkMacSystemFont/i);
    assert.ok(cjkMatch && latinMatch, `${label} must include both Latin and CJK faces: ${stack}`);
    assert.ok(
      (latinMatch!.index ?? 0) < (cjkMatch!.index ?? 0),
      `${label} must place Latin typeface before CJK typeface so ASCII glyphs are not hijacked: ${stack}`
    );
  };

  for (const mood of ['sans', 'editorial', 'mono', 'rounded', 'artistic'] as const) {
    const patched = applyDesignTweaksPatch(undefined, { fontMood: mood });
    assert.equal(patched.fontMood, mood);
    const vars = buildExplicitTweaksVars(patched);
    assertLatinPrecedesCjk(vars['--font-display'], `tweaks.${mood}.display`);
    assertLatinPrecedesCjk(vars['--font-body'], `tweaks.${mood}.body`);
    assert.ok(vars['--font-sign'], `tweaks.${mood} must also bind --font-sign`);
    assert.ok(vars['--font-sans'], `tweaks.${mood} must also bind --font-sans`);
    assert.ok(buildExplicitTweaksCss(patched).includes('--font-display:'));
  }

  for (const dsMood of ['minimal', 'editorial', 'bold', 'dark', 'soft'] as const) {
    const defaults = getDefaultFontsForMood(dsMood);
    assertLatinPrecedesCjk(defaults.fontDisplay, `dsMood.${dsMood}.display`);
    assertLatinPrecedesCjk(defaults.fontBody, `dsMood.${dsMood}.body`);
  }
  for (const p of [...DESIGN_SYSTEM_DISPLAY_FONT_PRESETS, ...DESIGN_SYSTEM_BODY_FONT_PRESETS]) {
    assertLatinPrecedesCjk(p.stack, `preset.${p.id}`);
  }
});

test('Sandbox CSP compile-time asset audit & first-frame broken-asset self-heal telemetry', () => {
  const htmlWithViolations = `<!doctype html><html><head>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter&display=swap">
    <link rel="stylesheet" href="https://evil-fonts.example/iconfont.css">
    <style>
      :root { --bg: #fff; }
      @import url("https://fonts.googleapis.com/css2?family=ZCOOL+XiaoWei&display=swap");
      .banner { background-image: url("https://images.unsplash.com/photo-123"); }
    </style>
  </head><body>
    <img src="brand-asset://ba-nonexistent" alt="Logo">
    <img src="https://images.unsplash.com/photo-456" alt="Photo">
    <script src="https://evil-scripts.example/chart.js"></script>
  </body></html>`;

  const strictAudit = auditPrototypeHtml(htmlWithViolations, {}, { allowExternalAssets: false });
  assert.ok(
    strictAudit.sanitizedHtml.indexOf('@import url("https://fonts.googleapis.com/css2?family=ZCOOL+XiaoWei') <
      strictAudit.sanitizedHtml.indexOf(':root { --bg: #fff; }'),
    'auditPrototypeHtml must hoist misplaced @import in sanitizedHtml'
  );
  assert.ok(
    strictAudit.warnings.some((w) => w.includes('[Unresolved Brand Asset]')),
    'must warn on unresolved brand-asset:// URI'
  );
  assert.ok(
    strictAudit.warnings.some((w) => w.includes('[Sandbox CSP Blocked Stylesheet/Font]')),
    'must warn on non-whitelisted external stylesheet'
  );
  assert.ok(
    strictAudit.warnings.some((w) => w.includes('[Sandbox CSP Blocked Script]')),
    'must warn on external <script src>'
  );
  assert.ok(
    strictAudit.warnings.some((w) => w.includes('[Sandbox CSP Blocked Media]')),
    'must warn on external image / CSS url()'
  );

  // Relaxed allowExternalAssets=true suppresses external CDN warnings while keeping unresolved brand-asset warning
  const relaxedAudit = auditPrototypeHtml(htmlWithViolations, {}, { allowExternalAssets: true });
  assert.ok(relaxedAudit.warnings.some((w) => w.includes('[Unresolved Brand Asset]')));
  assert.equal(
    relaxedAudit.warnings.some((w) => w.includes('[Sandbox CSP Blocked')),
    false
  );

  // First-frame telemetry recognizes blockedOrBrokenAssets
  const telemetry = {
    runtimeErrors: [],
    contrastFailures: [],
    unlabeledButtons: [],
    mobileOverflow: null,
    blockedOrBrokenAssets: ['CSP blocked style-src: https://evil-fonts.example/iconfont.css'],
  };
  assert.equal(hasActionableFirstFrameTelemetry(telemetry), true);
  assert.equal(countFirstFrameTelemetryIssues(telemetry), 1);
  assert.ok(formatSelfHealPromptFromTelemetry('index.html', telemetry, 'zh').prompt.includes('https://fonts.googleapis.com'));
  assert.ok(formatSelfHealPromptFromTelemetry('index.html', telemetry, 'en').prompt.includes('https://fonts.googleapis.com'));
});

test('Workspace Brand Font Assets support .woff2, .woff, .ttf, and .otf magic-byte verification and CSS format() hints', async () => {
  const prevDir = process.env.HIDESIGN_DATA_DIR;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-brand-fonts-'));
  process.env.HIDESIGN_DATA_DIR = tempDir;
  try {
    const pad = Buffer.alloc(24, 0);
    const woff2 = Buffer.concat([Buffer.from('wOF2', 'ascii'), pad]);
    const woff = Buffer.concat([Buffer.from('wOFF', 'ascii'), pad]);
    const ttf = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00]), pad]);
    const otf = Buffer.concat([Buffer.from('OTTO', 'ascii'), pad]);

    const aWoff2 = await createWorkspaceBrandAsset({
      workspaceId: 'ws-fonts',
      kind: 'font',
      name: 'BrandWoff2.woff2',
      dataUrl: `data:font/woff2;base64,${woff2.toString('base64')}`,
    });
    const aWoff = await createWorkspaceBrandAsset({
      workspaceId: 'ws-fonts',
      kind: 'font',
      name: 'BrandWoff.woff',
      dataUrl: `data:font/woff;base64,${woff.toString('base64')}`,
    });
    const aTtf = await createWorkspaceBrandAsset({
      workspaceId: 'ws-fonts',
      kind: 'font',
      name: 'BrandTtf.ttf',
      dataUrl: `data:application/octet-stream;base64,${ttf.toString('base64')}`,
    });
    const aOtf = await createWorkspaceBrandAsset({
      workspaceId: 'ws-fonts',
      kind: 'font',
      name: 'BrandOtf.otf',
      dataUrl: `data:font/otf;base64,${otf.toString('base64')}`,
    });

    assert.equal(aWoff2.mimeType, 'font/woff2');
    assert.equal(aWoff.mimeType, 'font/woff');
    assert.equal(aTtf.mimeType, 'font/ttf');
    assert.equal(aOtf.mimeType, 'font/otf');
    assert.equal(aTtf.fontFamily, 'BrandTtf');

    const css = buildBrandAssetsFontFaceCss([aWoff2, aWoff, aTtf, aOtf]);
    assert.ok(css.includes('font-family: "BrandWoff2"') && css.includes('format("woff2")'));
    assert.ok(css.includes('font-family: "BrandWoff"') && css.includes('format("woff")'));
    assert.ok(css.includes('font-family: "BrandTtf"') && css.includes('format("truetype")'));
    assert.ok(css.includes('font-family: "BrandOtf"') && css.includes('format("opentype")'));

    await assert.rejects(
      () =>
        createWorkspaceBrandAsset({
          workspaceId: 'ws-fonts',
          kind: 'font',
          name: 'FakeFont.ttf',
          dataUrl: `data:font/ttf;base64,${Buffer.from('NOT_A_VALID_FONT_BINARY_12345').toString('base64')}`,
        }),
      /wOF2/
    );
  } finally {
    if (prevDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDir;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('Review hardening: malformed % URLs, commented @imports, cascade priority, custom font vars, CSSOM aliases & dynamic runtime loader', async () => {
  // 1. Malformed percent-sequences in <link> or @import must never throw URIError, and commented-out @import must not suppress loading
  const malformedHtml = `<!doctype html><html><head>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=100%Pure">
    <style>
      /* @import url("https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap"); */
      body { font-family: Inter, sans-serif; }
    </style>
  </head><body>Hi</body></html>`;
  const safeInjected = injectHiDesignPreviewBridges(malformedHtml);
  assert.ok(
    safeInjected.includes('family=Inter:'),
    'must survive malformed % in <link> and ignore commented-out @import'
  );

  // 2. Cascade priority + primary-before-secondary selection: 4+ author fonts must never starve active artistic Tweaks CJK/body faces
  const fourAuthorFontsHtml = `<!doctype html><html lang="zh-CN"><head><style>
    :root {
      --font-a: "Plus Jakarta Sans", sans-serif;
      --font-b: "Space Grotesk", sans-serif;
      --font-c: "JetBrains Mono", monospace;
      --font-d: "Outfit", sans-serif;
    }
    h1 { font-family: var(--font-display); }
  </style></head><body><h1>巷口烘焙</h1></body></html>`;
  const artisticTweaksCss = buildExplicitTweaksCss({
    densityScale: 1,
    fontMood: 'artistic',
    darkMode: false,
  });
  const priorityHref = resolveAutoGoogleFontsHref(fourAuthorFontsHtml, [artisticTweaksCss, '']);
  assert.ok(
    priorityHref.includes('ZCOOL+XiaoWei') && priorityHref.includes('family=Inter:'),
    `active artistic Tweaks CJK & body fonts must never be dropped: ${priorityHref}`
  );

  // 3. Non-web-exposed / single-OS font names ("SF Pro Display", "SF Mono", "Segoe UI") must not block cross-platform web fonts
  const sfStackHtml = `<!doctype html><html><head><style>
    body { font-family: "SF Pro Display", "Segoe UI", "Inter", sans-serif; }
    code { font-family: "SF Mono", "JetBrains Mono", monospace; }
  </style></head><body>Hi</body></html>`;
  const sfHref = resolveAutoGoogleFontsHref(sfStackHtml);
  assert.ok(sfHref.includes('family=Inter:'), 'SF Pro Display / Segoe UI must not suppress Inter');
  assert.ok(sfHref.includes('JetBrains+Mono'), 'SF Mono must not suppress JetBrains Mono');

  // 4. Common custom font CSS variables (--font, --mono, --display-font, --ff-sans) are detected & managed
  const customVarsHtml = `<!doctype html><html><head><style>
    :root {
      --font: "Plus Jakarta Sans", sans-serif;
      --mono: "JetBrains Mono", monospace;
      --display-font: "LXGW WenKai", serif;
      --ff-accent: "Syne", sans-serif;
    }
  </style></head><body>Hi</body></html>`;
  const customRes = resolveAutoGoogleFontResolution(customVarsHtml);
  assert.ok(customRes.href.includes('Plus+Jakarta+Sans'));
  assert.ok(customRes.href.includes('JetBrains+Mono'));
  assert.ok(customRes.href.includes('LXGW+WenKai+TC'));
  assert.ok(customRes.href.includes('family=Syne:'));
  assert.ok(
    customRes.aliases.some(([alias, canon]) => alias === 'LXGW WenKai' && canon === 'LXGW WenKai TC'),
    'LXGW WenKai must bridge to LXGW WenKai TC via CSSOM alias'
  );
  assert.ok(MANAGED_PREVIEW_TOKEN_KEYS.includes('--font') && MANAGED_PREVIEW_TOKEN_KEYS.includes('--mono'));
  const monoTweakVars = buildExplicitTweaksVars({ densityScale: 1, fontMood: 'mono', darkMode: false });
  assert.ok(monoTweakVars['--font'] && monoTweakVars['--mono']);

  // 5. Spelling aliases (GeistMono, Feather Bold) emit data-hd-font-aliases unless provided via workspace @font-face
  const featherLink = resolveAutoGoogleFontLinkTag(
    `<style>:root { --font-display: "Feather Bold", "PingFang SC", sans-serif; --font-mono: "GeistMono", ui-monospace, monospace; }</style>`
  );
  assert.ok(featherLink.includes('family=Nunito:'));
  assert.ok(featherLink.includes('family=Geist+Mono:'));
  assert.ok(featherLink.includes('Feather Bold=Nunito'));
  assert.ok(featherLink.includes('GeistMono=Geist Mono'));

  const customFeatherFace = `@font-face { font-family: "Feather Bold"; src: url("data:font/woff2;base64,AAAA") format("woff2"); }`;
  assert.equal(
    resolveAutoGoogleFontsHref(
      `<style>:root { --font-display: "Feather Bold", "PingFang SC", sans-serif; }</style>`,
      [customFeatherFace]
    ),
    '',
    'uploaded Brand Font @font-face must never be overridden by Google Font substitute'
  );

  // 6. Standalone HTML export includes <noscript> stylesheet fallback and zero data-od-sandbox-shim attributes
  const standaloneOut = buildStandaloneInlinedHtml(
    `<!doctype html><html><head><style>h1{font-family:"Feather Bold",sans-serif}</style></head><body><h1>08:00</h1></body></html>`,
    '',
    { densityScale: 1, fontMood: 'design-system', darkMode: false }
  );
  assert.ok(standaloneOut.includes('<noscript><link rel="stylesheet"'));
  assert.equal(standaloneOut.includes('data-od-sandbox-shim'), false);

  // 7. Dynamic runtime loader handles Geist alongside Geist+Mono (zero prefix collision) and CSS `font:` shorthand
  const links: Array<{ href: string; getAttribute: (k: string) => string }> = [
    {
      href: 'https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500;600&display=swap',
      getAttribute(k: string) {
        return k === 'href' ? this.href : '';
      },
    },
  ];
  const ctx: Record<string, unknown> = {
    window: { addEventListener() {} },
    document: {
      head: {
        querySelectorAll() {
          return links;
        },
        appendChild(el: { href?: string }) {
          if (el.href) {
            const href = el.href;
            links.push({
              href,
              getAttribute(k: string) {
                return k === 'href' ? this.href : '';
              },
            });
          }
        },
      },
      querySelectorAll() {
        return [];
      },
      getElementById() {
        return null;
      },
      createElement() {
        return { setAttribute() {} };
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(buildRuntimeDynamicWebFontLoaderJs(), ctx);
  const ensureFn = ctx.ensureDynamicGoogleFonts as (css: string) => void;
  ensureFn('--font-sans: "Geist", sans-serif; font: 700 28px/1.2 "Ma Shan Zheng", cursive;');
  assert.equal(links.length, 2, 'must mount dynamic <link> for Geist and shorthand Ma Shan Zheng');
  assert.ok(links[1].href.includes('family=Geist:'));
  assert.ok(links[1].href.includes('family=Ma+Shan+Zheng'));

  // 8. Built-in brand-inspired Design Systems resolve open-source pairings while system-native ones remain zero-webfont
  for (const pairedSlug of ['claude', 'airbnb', 'spotify', 'supabase', 'cursor', 'discord', 'slack', 'figma', 'framer', 'elevenlabs', 'raycast']) {
    const css = await fs.readFile(
      path.join(process.cwd(), 'assets/design-systems', pairedSlug, 'tokens.css'),
      'utf8'
    );
    assert.ok(
      resolveAutoGoogleFontsHref('', [css]).startsWith('https://fonts.googleapis.com/css2?'),
      `${pairedSlug}/tokens.css must resolve open-source Google Fonts`
    );
  }
  for (const systemOnlySlug of ['apple', 'github', 'atelier-zero', 'brutalism']) {
    const css = await fs.readFile(
      path.join(process.cwd(), 'assets/design-systems', systemOnlySlug, 'tokens.css'),
      'utf8'
    );
    assert.equal(
      resolveAutoGoogleFontsHref('', [css]),
      '',
      `${systemOnlySlug}/tokens.css is intentionally system-native and must not fetch web fonts`
    );
  }
});
