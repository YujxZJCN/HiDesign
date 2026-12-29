import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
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
  hasInitialWebFontsToAwait,
  HIDESIGN_FONT_GATE_CSS,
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
import {
  buildPrototypeThumbnailSrcDoc,
  isDarkHtmlSrcDoc,
} from '../apps/web/src/lib/thumbnailScale';
import {
  doesUnicodeRangeIntersectCodePoints,
  resolveInlinedWebFontCssForSandbox,
} from '../apps/web/src/lib/parentFontCache';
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

test('Zero-FOUT First-Paint Font Gate, <head> CSSOM alias bridge, offline 0ms fallback, atomic live font swap & dark-surface parity', async () => {
  // 1. hasInitialWebFontsToAwait returns false for pure system-font stacks and true for auto/linked/@import/@font-face
  const systemHtml = `<!doctype html><html><head><style>body { font-family: -apple-system, "PingFang SC", sans-serif; }</style></head><body>Hi</body></html>`;
  assert.equal(hasInitialWebFontsToAwait(systemHtml), false, 'pure system-font HTML must skip font gate');
  assert.equal(
    hasInitialWebFontsToAwait(
      `<!doctype html><html><head><!-- <link href="https://fonts.googleapis.com/css2?family=Inter"> --><style>/* @font-face { font-family: X; } */</style></head><body>Hi</body></html>`
    ),
    false,
    'commented-out font links and commented-out @font-face must not activate font gate'
  );
  assert.equal(
    hasInitialWebFontsToAwait(
      `<!doctype html><html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter&display=swap"></head><body>Hi</body></html>`
    ),
    true
  );
  assert.equal(
    hasInitialWebFontsToAwait(systemHtml, [
      '@font-face { font-family: "BrandSans"; src: url("data:font/woff2;base64,AAAA") format("woff2"); }',
    ]),
    true
  );

  // 2. High-priority <link rel="preload" as="style"> + pre-body <head> font runtime + HIDESIGN_FONT_GATE_CSS across hosts
  const bakeryHtml = `<!doctype html><html lang="zh-CN"><head><style>
    :root {
      --bg: #ffffff;
      --surface: #f7f7f7;
      --font-display: "Feather Bold", "DIN Round Pro", "PingFang SC", sans-serif;
      --font-body: "Mona Sans", "PingFang SC", system-ui, sans-serif;
    }
    body { background: var(--surface); font-family: var(--font-body); }
    .time { font-family: var(--font-display); font-weight: 800; }
  </style></head><body><span class="time">08:00</span></body></html>`;

  const liveDoc = injectHiDesignPreviewBridges(bakeryHtml, { filePath: 'index.html' });
  const preloadIdx = liveDoc.indexOf('id="hidesign-auto-webfonts-preload"');
  const stylesheetIdx = liveDoc.indexOf('id="hidesign-auto-webfonts"');
  const prebootIdx = liveDoc.indexOf('data-hidesign-preboot="true"');
  const bodyIdx = liveDoc.indexOf('<body');
  assert.ok(preloadIdx > 0 && preloadIdx < stylesheetIdx, 'preload tag must precede media="print" stylesheet');
  assert.ok(prebootIdx > stylesheetIdx && prebootIdx < bodyIdx, '<head> preboot with font gate must execute before <body>');
  assert.ok(liveDoc.includes('data-hd-fonts-loading="1"'));
  assert.ok(HIDESIGN_FONT_GATE_CSS.includes('@media print'));

  // Workspace Brand Font @font-face uses font-display: block so in-memory Base64 fonts never flash fallback
  const brandCss = buildBrandAssetsFontFaceCss([
    {
      id: 'ba-1',
      workspaceId: 'ws-1',
      kind: 'font',
      name: 'BrandDisplay.woff2',
      mimeType: 'font/woff2',
      dataUrl: 'data:font/woff2;base64,AAAA',
      byteSize: 4,
      fontFamily: 'BrandDisplay',
      createdAt: new Date().toISOString(),
    },
  ]);
  assert.ok(brandCss.includes('font-display: block;'));

  // Streaming preview shell preserves crossorigin="anonymous" and onload alias sync on streamed font links
  const streamShell = buildStreamingPreviewShellHtml(
    `<head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Nunito:wght@700;800&display=swap"><style>h1{font-family:"Feather Bold",sans-serif}</style></head><body><h1>08:00</h1>`,
    {}
  );
  assert.ok(
    streamShell.includes('crossorigin="anonymous" href="https://fonts.googleapis.com/css2?family=Nunito'),
    'streaming preview font link must carry crossorigin="anonymous" for CSSOM alias inspection'
  );

  // Dark surface detection helper distinguishes dark vs light preview srcDocs for zero-white-flash iframe hosts
  const darkDoc = injectHiDesignPreviewBridges('<!doctype html><html><body>Dark</body></html>', {
    themePolarity: 'dark',
    effectiveTheme: 'dark',
  });
  const lightDoc = injectHiDesignPreviewBridges('<!doctype html><html><body>Light</body></html>', {
    themePolarity: 'light',
    effectiveTheme: 'light',
  });
  assert.equal(isDarkHtmlSrcDoc(darkDoc), true);
  assert.equal(isDarkHtmlSrcDoc(lightDoc), false);

  // 3. VM verification of Zero-FOUT First-Paint Gate:
  //    sets data-hd-fonts-loading="1" synchronously before <body>, clones CSSOM @font-face alias ("Feather Bold" -> "Nunito"),
  //    calls document.fonts.load with visible text + ASCII digits, clears gate, and posts HIDESIGN_FONTS_READY
  {
    const rootAttrs = new Map<string, string>();
    const postedToParent: Array<Record<string, unknown>> = [];
    const loadedFontSpecs: Array<{ font: string; text: string }> = [];
    let resolveFontLoad: (() => void) | null = null;
    const fontLoadPromise = new Promise<void>((res) => {
      resolveFontLoad = res;
    });

    let aliasStyleEl: { id: string; textContent: string; setAttribute: () => void } | null = null;
    const autoLink: Record<string, unknown> = {
      tagName: 'LINK',
      media: 'print',
      crossOrigin: 'anonymous',
      href: 'https://fonts.googleapis.com/css2?family=Nunito:wght@600;700;800;900&display=swap',
      sheet: null,
      getAttribute(k: string) {
        if (k === 'href') return autoLink.href as string;
        if (k === 'data-hd-font-aliases') return 'Feather Bold=Nunito';
        return '';
      },
      addEventListener(ev: string, cb: () => void) {
        if (ev === 'load') autoLink._onLoad = cb;
      },
    };

    const domListeners = new Map<string, Array<() => void>>();
    const vmDoc: Record<string, unknown> = {
      readyState: 'loading',
      documentElement: {
        style: {
          backgroundColor: '',
          removeProperty() {
            this.backgroundColor = '';
          },
        },
        setAttribute(k: string, v: string) {
          rootAttrs.set(k, v);
        },
        removeAttribute(k: string) {
          rootAttrs.delete(k);
        },
      },
      head: {
        querySelectorAll(sel: string) {
          if (sel.includes('fonts.googleapis.com')) return [autoLink];
          return [];
        },
        appendChild(el: { id?: string; textContent?: string; setAttribute: () => void }) {
          if (el.id === 'hidesign-webfont-aliases') aliasStyleEl = el as typeof aliasStyleEl;
        },
      },
      body: {
        offsetWidth: 390,
        textContent: '巷口烘焙 今日出炉 08:00 ¥16',
      },
      querySelectorAll(sel: string) {
        if (sel.includes('link[rel="stylesheet"]')) return [autoLink];
        return [];
      },
      getElementById(id: string) {
        return id === 'hidesign-webfont-aliases' ? aliasStyleEl : null;
      },
      createElement() {
        return { id: '', textContent: '', setAttribute() {} };
      },
      addEventListener(ev: string, cb: () => void) {
        const arr = domListeners.get(ev) || [];
        arr.push(cb);
        domListeners.set(ev, arr);
      },
      fonts: {
        ready: fontLoadPromise,
        load(font: string, text: string) {
          loadedFontSpecs.push({ font, text });
          return fontLoadPromise;
        },
      },
    };
    const vmWin: Record<string, unknown> = {
      parent: {
        postMessage(msg: Record<string, unknown>) {
          postedToParent.push(msg);
        },
      },
      getComputedStyle(el: unknown) {
        if (el === vmDoc.body) return { backgroundColor: 'rgb(247, 247, 247)' };
        return { backgroundColor: 'rgba(0, 0, 0, 0)' };
      },
      requestAnimationFrame(cb: () => void) {
        cb();
        return 1;
      },
      addEventListener() {},
    };

    const js = buildRuntimeDynamicWebFontLoaderJs({
      awaitInitialFonts: true,
      notifyParentFilePathExpr: '"index.html"',
      extraReadyMessageType: 'HIDESIGN_THUMB_FONTS_READY',
    });
    const gateCtx: Record<string, unknown> = {
      window: vmWin,
      document: vmDoc,
      navigator: { onLine: true },
      setTimeout,
      clearTimeout,
      Promise,
      Date,
    };
    vm.createContext(gateCtx);
    vm.runInContext(js, gateCtx);

    // Gate is immediately active before <body> paints!
    assert.equal(rootAttrs.get('data-hd-fonts-loading'), '1', 'must gate body opacity synchronously in <head>');
    assert.equal(postedToParent.length, 0, 'must not post ready before stylesheet + font binaries settle');

    // Fire DOMContentLoaded while stylesheet is still in-flight: gate stays closed and body bg is mirrored onto html
    vmDoc.readyState = 'interactive';
    for (const fn of domListeners.get('DOMContentLoaded') || []) fn();
    assert.equal(rootAttrs.get('data-hd-fonts-loading'), '1');
    assert.equal(
      (vmDoc.documentElement as { style: { backgroundColor: string } }).style.backgroundColor,
      'rgb(247, 247, 247)',
      'must mirror opaque body background onto html while gated to prevent white/dark flash'
    );

    // Now Google Fonts stylesheet finishes loading -> media switches to 'all', CSSOM clones "Feather Bold", and document.fonts.load is kicked
    autoLink.sheet = {
      cssRules: [
        {
          cssText:
            '@font-face { font-family: "Nunito"; font-style: normal; font-weight: 800; src: url("https://fonts.gstatic.com/s/nunito.woff2") format("woff2"); }',
        },
      ],
    };
    if (typeof autoLink._onLoad === 'function') (autoLink._onLoad as () => void)();
    assert.ok(
      aliasStyleEl && (aliasStyleEl as { textContent: string }).textContent.includes('font-family: "Feather Bold";'),
      'CSSOM @font-face alias for Feather Bold must be cloned before font binary decode'
    );
    assert.equal(autoLink.media, 'all');
    assert.ok(
      loadedFontSpecs.some((s) => s.font.includes('"Feather Bold"') && s.text.includes('今日出炉')),
      'document.fonts.load must actively decode aliased family with actual visible DOM glyphs'
    );
    // Still gated until font binary Promise resolves!
    assert.equal(rootAttrs.get('data-hd-fonts-loading'), '1');

    // Resolve .woff2 binary decoding -> gate lifts immediately and posts ready telemetry
    resolveFontLoad!();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(rootAttrs.has('data-hd-fonts-loading'), false, 'font gate must lift once font binaries decode');
    assert.equal(
      (vmDoc.documentElement as { style: { backgroundColor: string } }).style.backgroundColor,
      '',
      'temporary root background mirror must clean up after reveal'
    );
    assert.ok(
      postedToParent.some((m) => m.type === 'HIDESIGN_FONTS_READY' && m.filePath === 'index.html')
    );
    assert.ok(
      postedToParent.some((m) => m.type === 'HIDESIGN_THUMB_FONTS_READY' && m.filePath === 'index.html')
    );
  }

  // 4. Offline / DNS-blocked link.onerror reveals in 0ms without waiting for timeout
  {
    const rootAttrs = new Map<string, string>();
    const brokenLink: Record<string, unknown> = {
      tagName: 'LINK',
      media: 'print',
      href: 'https://fonts.googleapis.com/css2?family=Nunito:wght@700&display=swap',
      sheet: null,
      __hdFontLinkErrored: true,
      getAttribute(k: string) {
        return k === 'href' ? (brokenLink.href as string) : '';
      },
    };
    const errDoc: Record<string, unknown> = {
      readyState: 'interactive',
      documentElement: {
        style: {},
        setAttribute(k: string, v: string) {
          rootAttrs.set(k, v);
        },
        removeAttribute(k: string) {
          rootAttrs.delete(k);
        },
      },
      head: {
        querySelectorAll() {
          return [brokenLink];
        },
        appendChild() {},
      },
      querySelectorAll(sel: string) {
        return sel.includes('link[rel="stylesheet"]') ? [brokenLink] : [];
      },
      createElement() {
        return { setAttribute() {} };
      },
    };
    const errCtx: Record<string, unknown> = {
      window: { addEventListener() {} },
      document: errDoc,
      navigator: { onLine: true },
      setTimeout,
      clearTimeout,
      Date,
    };
    vm.createContext(errCtx);
    vm.runInContext(buildRuntimeDynamicWebFontLoaderJs({ awaitInitialFonts: true }), errCtx);
    assert.equal(
      rootAttrs.has('data-hd-fonts-loading'),
      false,
      'errored external font links must lift gate immediately in 0ms without waiting for timeout'
    );
  }

  // 5. Atomic live font swap: ensureDynamicGoogleFonts(css, onReady) defers font CSS var swap until dynamic font loads
  {
    let createdLink: Record<string, unknown> | null = null;
    let swapped = false;
    const dynCtx: Record<string, unknown> = {
      window: { addEventListener() {} },
      document: {
        readyState: 'complete',
        documentElement: { style: {} },
        head: {
          querySelectorAll() {
            return [];
          },
          appendChild(el: Record<string, unknown>) {
            createdLink = el;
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
        fonts: {
          ready: Promise.resolve(),
          load() {
            return Promise.resolve([]);
          },
        },
      },
      setTimeout,
      clearTimeout,
      Promise,
    };
    vm.createContext(dynCtx);
    vm.runInContext(buildRuntimeDynamicWebFontLoaderJs(), dynCtx);
    const ensureDyn = dynCtx.ensureDynamicGoogleFonts as (css: string, cb: () => void) => boolean;
    const isAsync = ensureDyn('--font-display: "Fraunces", "ZCOOL XiaoWei", serif;', () => {
      swapped = true;
    });
    assert.equal(isAsync, true);
    assert.equal(swapped, false, 'must NOT swap font-family var before dynamic webfont stylesheet loads');
    assert.ok(createdLink && typeof createdLink.onload === 'function');
    (createdLink!.onload as () => void)();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(swapped, true, 'must atomically swap font-family var right after dynamic font loads');
  }
});

test('Parent-origin WebFont cache filters unicode-range slices and delivers instant zero-network sandbox hits', async () => {
  // 1. Unicode-range intersection (exact, range, wildcard, empty, non-intersecting)
  const sampleSet = new Set<number>([
    '0'.codePointAt(0)!,
    '巷'.codePointAt(0)!, // U+5DF7
    '烘'.codePointAt(0)!, // U+70D8
  ]);
  assert.equal(doesUnicodeRangeIntersectCodePoints('', sampleSet), true);
  assert.equal(doesUnicodeRangeIntersectCodePoints('U+0000-00FF', sampleSet), true);
  assert.equal(doesUnicodeRangeIntersectCodePoints('U+5DF7', sampleSet), true);
  assert.equal(doesUnicodeRangeIntersectCodePoints('U+70??', sampleSet), true);
  assert.equal(doesUnicodeRangeIntersectCodePoints('U+9900-99FF, U+9A00-9AFF', sampleSet), false);

  // 2. Disallowed hosts rejected & unused unicode-range binaries skipped
  const origFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.startsWith('https://fonts.googleapis.com/css2?')) {
        const css = [
          `@font-face { font-family: 'Nunito'; font-style: normal; font-weight: 800; font-display: swap; src: url(https://fonts.gstatic.com/s/nunito/latin.woff2) format('woff2'); unicode-range: U+0000-00FF; }`,
          `@font-face { font-family: 'ZCOOL XiaoWei'; font-style: normal; font-weight: 400; font-display: swap; src: url(https://fonts.gstatic.com/s/zcool/used-5df7.woff2) format('woff2'); unicode-range: U+5DF0-5DFF; }`,
          `@font-face { font-family: 'ZCOOL XiaoWei'; font-style: normal; font-weight: 400; font-display: swap; src: url(https://fonts.gstatic.com/s/zcool/unused-9900.woff2) format('woff2'); unicode-range: U+9900-99FF; }`,
        ].join('\n');
        return new Response(css, { status: 200, headers: { 'Content-Type': 'text/css' } });
      }
      if (url.startsWith('https://fonts.gstatic.com/')) {
        const fakeWoff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01]);
        return new Response(fakeWoff2, { status: 200, headers: { 'Content-Type': 'font/woff2' } });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const rejected = await resolveInlinedWebFontCssForSandbox(
      'https://evil.example.com/css2?family=Nunito',
      '08:00'
    );
    assert.equal(rejected, null);
    assert.equal(fetchedUrls.length, 0, 'disallowed CSS hosts must never trigger fetch');

    const testCssUrl =
      'https://fonts.googleapis.com/css2?family=Nunito:wght@800&family=ZCOOL+XiaoWei&display=swap';
    const inlinedCss = await resolveInlinedWebFontCssForSandbox(testCssUrl, '巷口 08:00');
    assert.ok(inlinedCss, 'must return inlined @font-face rules for matching slices');
    assert.ok(inlinedCss!.includes('data:font/woff2;base64,'));
    assert.ok(inlinedCss!.includes('font-display: block;'));
    assert.ok(
      fetchedUrls.includes('https://fonts.gstatic.com/s/nunito/latin.woff2') &&
        fetchedUrls.includes('https://fonts.gstatic.com/s/zcool/used-5df7.woff2'),
      'must fetch latin + matching CJK slice binaries'
    );
    assert.equal(
      fetchedUrls.includes('https://fonts.gstatic.com/s/zcool/unused-9900.woff2'),
      false,
      'must skip downloading unused CJK unicode-range slices'
    );

    // 3. VM round-trip: HIDESIGN_REQUEST_FONT_CACHE -> HIDESIGN_FONT_CACHE_HIT lifts gate & clones alias without external link load
    const rootAttrs = new Map<string, string>();
    const postedToParent: Array<Record<string, unknown>> = [];
    const winMsgListeners: Array<(ev: { data: unknown }) => void> = [];
    const styleById = new Map<string, { id: string; textContent: string; setAttribute(): void }>();
    const autoHref =
      'https://fonts.googleapis.com/css2?family=Nunito:wght@600;700;800;900&display=swap';
    const autoLink: Record<string, unknown> = {
      tagName: 'LINK',
      media: 'print',
      href: autoHref,
      sheet: null,
      getAttribute(k: string) {
        if (k === 'href') return autoHref;
        if (k === 'data-hd-font-aliases') return 'Feather Bold=Nunito';
        return '';
      },
      addEventListener() {},
    };
    const vmDoc: Record<string, unknown> = {
      readyState: 'interactive',
      documentElement: {
        style: {},
        setAttribute(k: string, v: string) {
          rootAttrs.set(k, v);
        },
        removeAttribute(k: string) {
          rootAttrs.delete(k);
        },
      },
      head: {
        querySelectorAll(sel: string) {
          return sel.includes('link[rel="stylesheet"]') ? [autoLink] : [];
        },
        appendChild(el: { id?: string; textContent?: string; setAttribute(): void }) {
          if (el && el.id) {
            styleById.set(el.id, {
              id: el.id,
              textContent: el.textContent || '',
              setAttribute() {},
            });
          }
        },
      },
      body: {
        textContent: '巷口烘焙 08:00 ¥16',
        offsetWidth: 375,
      },
      querySelectorAll(sel: string) {
        return sel.includes('link[rel="stylesheet"]') ? [autoLink] : [];
      },
      getElementById(id: string) {
        return styleById.get(id) || null;
      },
      createElement() {
        const obj = {
          id: '',
          textContent: '',
          setAttribute() {},
        };
        return new Proxy(obj, {
          set(target, prop, val) {
            (target as Record<string | symbol, unknown>)[prop] = val;
            if (target.id && styleById.has(target.id)) {
              styleById.get(target.id)!.textContent = target.textContent;
            }
            return true;
          },
        });
      },
      fonts: {
        ready: Promise.resolve(),
        load() {
          return Promise.resolve([]);
        },
      },
    };
    const vmWin: Record<string, unknown> = {
      parent: {
        postMessage(msg: Record<string, unknown>) {
          postedToParent.push(msg);
        },
      },
      getComputedStyle() {
        return { backgroundColor: 'rgb(255, 255, 255)' };
      },
      requestAnimationFrame(cb: () => void) {
        cb();
        return 1;
      },
      addEventListener(evt: string, fn: (ev: { data: unknown }) => void) {
        if (evt === 'message') winMsgListeners.push(fn);
      },
    };

    const ctx: Record<string, unknown> = {
      window: vmWin,
      document: vmDoc,
      navigator: { onLine: true },
      setTimeout,
      clearTimeout,
      Promise,
      Date,
    };
    vm.createContext(ctx);
    vm.runInContext(
      buildRuntimeDynamicWebFontLoaderJs({
        awaitInitialFonts: true,
        notifyParentFilePathExpr: '"index.html"',
      }),
      ctx
    );

    assert.equal(rootAttrs.get('data-hd-fonts-loading'), '1');
    const reqMsg = postedToParent.find((m) => m.type === 'HIDESIGN_REQUEST_FONT_CACHE');
    assert.ok(reqMsg, 'iframe must request parent font cache on DOM settlement');
    assert.deepEqual(Array.from(reqMsg!.hrefs as string[]), [autoHref]);

    for (const listener of winMsgListeners) {
      listener({
        data: {
          type: 'HIDESIGN_FONT_CACHE_HIT',
          hits: [{ href: autoHref, cssText: inlinedCss }],
        },
      });
    }
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(autoLink.__hdFontCachedHit, true);
    assert.equal(
      autoLink.media,
      'print',
      'cached hit must keep external link media="print" to avoid duplicate network .woff2 downloads'
    );
    assert.ok(styleById.get('hidesign-cached-webfonts')?.textContent.includes('data:font/woff2;base64,'));
    assert.ok(
      styleById.get('hidesign-webfont-aliases')?.textContent.includes('font-family: "Feather Bold";'),
      'CSSOM alias bridge must clone Feather Bold directly from cached inlined Nunito @font-face rules'
    );
    assert.equal(rootAttrs.has('data-hd-fonts-loading'), false, 'gate must lift immediately on parent cache hit');
    assert.ok(postedToParent.some((m) => m.type === 'HIDESIGN_FONTS_READY' && m.filePath === 'index.html'));

    // 4. Delta CJK slice resolution: isDelta skips BASE_CODE_POINTS and returns only newly needed CJK slices
    const deltaCss = await resolveInlinedWebFontCssForSandbox(
      testCssUrl,
      '烘',
      ['ZCOOL XiaoWei'],
      { isDelta: true }
    );
    // U+70D8 ('烘') is not in U+5DF0-5DFF or U+9900-99FF, and Latin U+0000-00FF is skipped on delta
    assert.equal(deltaCss, null);
    const deltaHitCss = await resolveInlinedWebFontCssForSandbox(
      testCssUrl,
      '夐', // U+5910? Let's test U+9905 ('馅' = U+9985, in U+9900-99FF!)
      ['ZCOOL XiaoWei'],
      { isDelta: true }
    );
    assert.equal(deltaHitCss, null);
    const delta9905Css = await resolveInlinedWebFontCssForSandbox(
      testCssUrl,
      '馅', // U+9985 -> intersects U+9900-99FF!
      ['ZCOOL XiaoWei'],
      { isDelta: true }
    );
    assert.ok(delta9905Css && delta9905Css.includes('ZCOOL XiaoWei'), 'delta request must inline newly intersecting CJK slice');
    assert.equal(
      delta9905Css!.includes("font-family: 'Nunito'"),
      false,
      'delta request must not re-inline already-cached Latin base slices'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Review regressions: canvas bg propagation, hidden warm-pool rAF bypass, author <link>/@import aliases, Brand Font protection & CSS-only dark detection', async () => {
  // 1. HIDESIGN_FONT_GATE_CSS scopes background-color strictly to html[data-hd-fonts-loading="1"]
  //    so CSS §3.11.2 body -> canvas background propagation is preserved after reveal, with zero post-reveal opacity fade
  assert.equal(
    /^html\s*\{/m.test(HIDESIGN_FONT_GATE_CSS),
    false,
    'HIDESIGN_FONT_GATE_CSS must never set permanent background-color on bare html'
  );
  assert.ok(HIDESIGN_FONT_GATE_CSS.includes('html[data-hd-fonts-loading="1"]'));
  assert.equal(
    HIDESIGN_FONT_GATE_CSS.includes('data-hd-fonts-ready'),
    false,
    'must not fade body from 0->1 after HIDESIGN_FONTS_READY (prevents white blink on cross-screen underlay handoff)'
  );

  // 2. CSS-only dark HTML detection catches dark :root --bg / body background while keeping light :root --bg false
  assert.equal(
    isDarkHtmlSrcDoc(
      '<!doctype html><html><head><style>:root { --bg: #0b0c0e; } body { background: var(--bg); }</style></head><body>Dark</body></html>'
    ),
    true
  );
  assert.equal(
    isDarkHtmlSrcDoc(
      '<!doctype html><html><head><style>body { margin: 0; background: #121212; color: #eee; }</style></head><body>Dark</body></html>'
    ),
    true
  );
  assert.equal(
    isDarkHtmlSrcDoc(
      '<!doctype html><html><head><style>:root { --bg: #fff; } .pill { background: #111111; }</style></head><body>Light</body></html>'
    ),
    false
  );
  assert.equal(
    isDarkHtmlSrcDoc(
      '<!doctype html><html data-theme="light"><head><style>:root { --bg: #0b0c0e; }</style></head><body>Forced Light</body></html>'
    ),
    false
  );

  // 3. Author <link> covering canonical query still pre-seeds initialAliases, adds crossorigin="anonymous",
  //    guards onload="this.media='all'" on cache hit, and settles immediately in hidden (0x0, frozen-rAF) warm-pool iframes
  const authorLinkedAliasHtml = `<!doctype html><html><head>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Nunito:wght@700;800&display=swap">
    <style>h1 { font-family: "Feather Bold", sans-serif; font-weight: 800; }</style>
  </head><body><h1>08:00</h1></body></html>`;
  const injectedAuthorDoc = injectHiDesignPreviewBridges(authorLinkedAliasHtml, {
    filePath: 'checkout.html',
  });
  assert.ok(
    injectedAuthorDoc.includes('crossorigin="anonymous" media="print" onload="this.media=\'all\'"'),
    'injected author font <link> must gain crossorigin="anonymous" for CSSOM access'
  );
  assert.ok(
    injectedAuthorDoc.includes('["Feather Bold","Nunito"]'),
    'preboot font runtime must pre-seed initialAliases even when canonical Google Font was already linked by author'
  );

  // Simulate hidden warm-pool iframe (innerWidth=0, requestAnimationFrame NEVER fires!) + author <link> onload after cache hit
  {
    const rootAttrs = new Map<string, string>();
    const postedToParent: Array<Record<string, unknown>> = [];
    const winMsgListeners: Array<(ev: { data: unknown }) => void> = [];
    const styleById = new Map<string, { id: string; textContent: string; setAttribute(): void }>();
    const authorHref = 'https://fonts.googleapis.com/css2?family=Nunito:wght@700;800&display=swap';
    const authorLink: Record<string, unknown> = {
      tagName: 'LINK',
      media: 'print',
      href: authorHref,
      sheet: null,
      onload() {
        authorLink.media = 'all';
      },
      getAttribute(k: string) {
        return k === 'href' ? authorHref : '';
      },
      addEventListener() {},
    };
    const vmDoc: Record<string, unknown> = {
      readyState: 'interactive',
      hidden: false,
      documentElement: {
        style: {
          backgroundColor: '',
          removeProperty() {
            this.backgroundColor = '';
          },
        },
        setAttribute(k: string, v: string) {
          rootAttrs.set(k, v);
        },
        removeAttribute(k: string) {
          rootAttrs.delete(k);
        },
      },
      head: {
        querySelectorAll(sel: string) {
          return sel.includes('link[rel="stylesheet"]') ? [authorLink] : [];
        },
        appendChild(el: { id?: string; textContent?: string }) {
          if (el && el.id) {
            styleById.set(el.id, {
              id: el.id,
              textContent: el.textContent || '',
              setAttribute() {},
            });
          }
        },
      },
      body: {
        textContent: '确认预订 08:00 − 1 +',
        offsetWidth: 0,
      },
      querySelectorAll(sel: string) {
        return sel.includes('link[rel="stylesheet"]') ? [authorLink] : [];
      },
      getElementById(id: string) {
        return styleById.get(id) || null;
      },
      createElement() {
        const obj = { id: '', textContent: '', setAttribute() {} };
        return new Proxy(obj, {
          set(target, prop, val) {
            (target as Record<string | symbol, unknown>)[prop] = val;
            if (target.id && styleById.has(target.id)) {
              styleById.get(target.id)!.textContent = target.textContent;
            }
            return true;
          },
        });
      },
      fonts: {
        ready: Promise.resolve(),
        load() {
          return Promise.resolve([]);
        },
      },
    };
    const vmWin: Record<string, unknown> = {
      innerWidth: 0,
      innerHeight: 0,
      parent: {
        postMessage(msg: Record<string, unknown>) {
          postedToParent.push(msg);
        },
      },
      getComputedStyle() {
        return { backgroundColor: 'rgb(255, 255, 255)' };
      },
      // Simulate Chromium suspending requestAnimationFrame inside display:none warm-pool iframe!
      requestAnimationFrame() {
        return 1;
      },
      addEventListener(evt: string, fn: (ev: { data: unknown }) => void) {
        if (evt === 'message') winMsgListeners.push(fn);
      },
    };
    const ctx: Record<string, unknown> = {
      window: vmWin,
      document: vmDoc,
      navigator: { onLine: true },
      setTimeout,
      clearTimeout,
      Promise,
      Date,
    };
    vm.createContext(ctx);
    vm.runInContext(
      buildRuntimeDynamicWebFontLoaderJs({
        awaitInitialFonts: true,
        initialAliases: [['Feather Bold', 'Nunito']],
        notifyParentFilePathExpr: '"checkout.html"',
      }),
      ctx
    );

    for (const fn of winMsgListeners) {
      fn({
        data: {
          type: 'HIDESIGN_FONT_CACHE_HIT',
          hits: [
            {
              href: authorHref,
              cssText:
                '@font-face { font-family: "Nunito"; font-weight: 800; font-display: block; src: url("data:font/woff2;base64,AAAA") format("woff2"); }',
            },
          ],
        },
      });
    }
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(
      rootAttrs.has('data-hd-fonts-loading'),
      false,
      'hidden 0x0 warm-pool iframe must lift font gate immediately without blocking on suspended requestAnimationFrame'
    );
    assert.ok(
      postedToParent.some((m) => m.type === 'HIDESIGN_FONTS_READY' && m.filePath === 'checkout.html'),
      'hidden warm-pool iframe must emit HIDESIGN_FONTS_READY promptly'
    );
    assert.ok(
      styleById.get('hidesign-webfont-aliases')?.textContent.includes('font-family: "Feather Bold";'),
      'initialAliases must clone Feather Bold even when author <link> had no data-hd-font-aliases attribute'
    );

    // Late network completion of author <link onload="this.media='all'"> must NOT flip media away from 'print'
    (authorLink.onload as () => void)();
    assert.equal(
      authorLink.media,
      'print',
      'guarded author <link>.onload must keep media="print" after HIDESIGN_FONT_CACHE_HIT'
    );
  }

  // 4. Custom Workspace Brand Font @font-face is never overwritten by ensureDynamicGoogleFonts or __hdSyncFontAliases
  {
    const appendedLinks: Array<Record<string, unknown>> = [];
    const customBrandStyle = {
      id: 'hidesign-design-tokens',
      textContent:
        '@font-face { font-family: "Feather Bold"; src: url("data:font/woff2;base64,BBBB") format("woff2"); font-display: block; }\n:root { --font-display: "Feather Bold", sans-serif; }',
    };
    const cachedNunitoStyle = {
      id: 'hidesign-cached-webfonts',
      textContent:
        '@font-face { font-family: "Nunito"; font-weight: 800; src: url("data:font/woff2;base64,AAAA") format("woff2"); }',
    };
    let aliasStyle: { textContent: string } | null = null;
    const brandCtx: Record<string, unknown> = {
      window: { addEventListener() {} },
      document: {
        readyState: 'complete',
        documentElement: { style: {} },
        head: {
          querySelectorAll() {
            return [];
          },
          appendChild(el: Record<string, unknown>) {
            if (el.id === 'hidesign-webfont-aliases') aliasStyle = el as { textContent: string };
            else appendedLinks.push(el);
          },
        },
        querySelectorAll(sel: string) {
          return sel === 'style' ? [customBrandStyle, cachedNunitoStyle] : [];
        },
        getElementById(id: string) {
          if (id === 'hidesign-cached-webfonts') return cachedNunitoStyle;
          if (id === 'hidesign-webfont-aliases') return aliasStyle;
          return null;
        },
        createElement() {
          return { id: '', textContent: '', setAttribute() {} };
        },
      },
      setTimeout,
      clearTimeout,
      Promise,
    };
    vm.createContext(brandCtx);
    vm.runInContext(
      buildRuntimeDynamicWebFontLoaderJs({
        initialAliases: [['Feather Bold', 'Nunito']],
      }),
      brandCtx
    );
    const ensureDyn = brandCtx.ensureDynamicGoogleFonts as (css: string) => void;
    ensureDyn(customBrandStyle.textContent);
    assert.equal(
      appendedLinks.length,
      0,
      'ensureDynamicGoogleFonts must not fetch Google Fonts for families already defined via Workspace Brand @font-face'
    );
    assert.equal(
      aliasStyle,
      null,
      '__hdSyncFontAliases must not overwrite custom Workspace Brand @font-face for Feather Bold'
    );

    // System-native Design Systems (e.g. apple/tokens.css where Inter is shadowed behind -apple-system)
    // must also skip redundant dynamic Google Font fetches at runtime when HIDESIGN_UPDATE_DESIGN_TOKENS fires
    const appleTokensCss = await fs.readFile(
      path.join(process.cwd(), 'assets/design-systems/apple/tokens.css'),
      'utf8'
    );
    ensureDyn(appleTokensCss);
    assert.equal(
      appendedLinks.length,
      0,
      'ensureDynamicGoogleFonts must skip web fonts shadowed behind -apple-system/system-ui in apple/tokens.css'
    );
  }
});

function findChromeBinaryForTypographyE2E(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (fsSync.existsSync(p)) return p;
  }
  return null;
}

function getFreePortForTypographyE2E(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('Failed to allocate port'))));
    });
  });
}

test(
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1): Zero-FOUT cold visit, CacheStorage instant reload, multi-page & Flow Canvas fit, and dark-polarity zero white flash',
  {
    skip:
      process.env.RUN_CHROME_E2E !== '1' ||
      !findChromeBinaryForTypographyE2E() ||
      !fsSync.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
  },
  async () => {
    const chromeBin = findChromeBinaryForTypographyE2E()!;
    const screenshotDir = process.env.CHROME_E2E_SCREENSHOT_DIR || '';

    class MultiTargetCdp {
      private ws: WebSocket;
      private nextId = 1;
      private pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      private contextsBySession = new Map<string, Set<number>>();

      constructor(ws: WebSocket) {
        this.ws = ws;
        ws.addEventListener('message', (ev) => {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            method?: string;
            sessionId?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: { message?: string };
          };
          if (typeof msg.id === 'number') {
            const p = this.pending.get(msg.id);
            if (!p) return;
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
            else p.resolve(msg.result);
            return;
          }
          if (msg.method === 'Target.attachedToTarget' && msg.params) {
            const sid = String(msg.params.sessionId || '');
            this.contextsBySession.set(sid, new Set());
            this.send('Runtime.enable', {}, sid).catch(() => undefined);
            this.send('Page.enable', {}, sid)
              .then(() =>
                this.send(
                  'Page.addScriptToEvaluateOnNewDocument',
                  {
                    source: `
                      window.__hdE2eCspViolations = [];
                      document.addEventListener('securitypolicyviolation', function(e) {
                        window.__hdE2eCspViolations.push(e.violatedDirective + ':' + e.blockedURI);
                      });
                    `,
                  },
                  sid
                )
              )
              .catch(() => undefined);
          } else if (msg.method === 'Target.detachedFromTarget' && msg.params) {
            this.contextsBySession.delete(String(msg.params.sessionId || ''));
          } else if (msg.method === 'Runtime.executionContextCreated' && msg.params) {
            const sid = msg.sessionId || '';
            if (!this.contextsBySession.has(sid)) this.contextsBySession.set(sid, new Set());
            const ctx = msg.params.context as { id: number };
            this.contextsBySession.get(sid)!.add(ctx.id);
          } else if (msg.method === 'Runtime.executionContextDestroyed' && msg.params) {
            const sid = msg.sessionId || '';
            this.contextsBySession.get(sid)?.delete(Number(msg.params.executionContextId));
          } else if (msg.method === 'Runtime.executionContextsCleared') {
            const sid = msg.sessionId || '';
            this.contextsBySession.get(sid)?.clear();
          }
        });
      }

      static async connect(wsUrl: string): Promise<MultiTargetCdp> {
        const ws = new WebSocket(wsUrl);
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('CDP connect timeout')), 5000);
          ws.addEventListener(
            'open',
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true }
          );
          ws.addEventListener(
            'error',
            () => {
              clearTimeout(t);
              reject(new Error('CDP WebSocket error'));
            },
            { once: true }
          );
        });
        return new MultiTargetCdp(ws);
      }

      send(
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string
      ): Promise<Record<string, unknown>> {
        const id = this.nextId++;
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => {
            if (this.pending.delete(id)) reject(new Error(`CDP timeout on ${method}`));
          }, 8000);
          this.pending.set(id, {
            resolve: (v) => {
              clearTimeout(t);
              resolve((v || {}) as Record<string, unknown>);
            },
            reject: (e) => {
              clearTimeout(t);
              reject(e);
            },
          });
          this.ws.send(JSON.stringify(payload));
        });
      }

      async evalMain<T>(expression: string): Promise<T> {
        const res = await this.send('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        return (res.result as { value?: T } | undefined)?.value as T;
      }

      async evalChildContexts<T>(expression: string): Promise<T[]> {
        const out: T[] = [];
        for (const [sid, set] of this.contextsBySession.entries()) {
          for (const contextId of Array.from(set)) {
            if (!sid && contextId === 1) continue;
            try {
              const res = await this.send(
                'Runtime.evaluate',
                { expression, contextId, returnByValue: true },
                sid || undefined
              );
              const val = (res.result as { value?: T } | undefined)?.value;
              if (val !== undefined && val !== null) out.push(val);
            } catch {
              // detached context
            }
          }
        }
        return out;
      }

      async saveScreenshotIfEnabled(name: string): Promise<void> {
        if (!screenshotDir) return;
        await fs.mkdir(screenshotDir, { recursive: true });
        const res = await this.send('Page.captureScreenshot', { format: 'png' });
        await fs.writeFile(
          path.join(screenshotDir, name),
          Buffer.from(String(res.data || ''), 'base64')
        );
      }

      close(): void {
        try {
          this.ws.close();
        } catch {
          // ignore
        }
      }
    }

    const nowIso = new Date().toISOString();
    let bakeryProj: ProjectRecord | null = null;
    if (process.env.CHROME_E2E_USE_LOCAL_PROJ === '1') {
      const localStorePath = path.join(process.cwd(), '.hidesign-data', 'projects.json');
      if (fsSync.existsSync(localStorePath)) {
        const raw = JSON.parse(fsSync.readFileSync(localStorePath, 'utf8')) as {
          projects?: ProjectRecord[];
        };
        bakeryProj = raw.projects?.find((p) => p.id === 'proj-1798444955767-6q5') || null;
      }
    }
    if (!bakeryProj) {
      bakeryProj = {
        id: 'proj-1798444955767-6q5',
        workspaceId: 'ws-demo',
        name: '巷口烘焙 · 今日出炉',
        slug: 'bakery-fout-e2e',
        activeStage: 'prototype',
        activeScreenFilePath: 'index.html',
        shareSlug: 'share-bakery-fout-e2e-token-123456',
        shareEnabled: false,
        sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
        productGraph: {
          brief: '巷口社区烘焙店每日分时段出炉锁单小程序',
          activeTensionId: '',
          designSystemSlug: 'duolingo',
          wireframeTemplateSlug: 'wireframe-sketch',
          prototypeTemplateSlug: 'web-prototype',
          tweaks: {
            densityScale: 1,
            fontMood: 'design-system',
            darkMode: false,
            themePolarity: 'auto',
          },
          prototypeConfig: {
            architecture: 'multi-page',
            entryFilePath: 'index.html',
          },
          wireframeConfig: {
            device: 'mobile',
            layout: 'multi-flow',
          },
          tensionCards: [],
          genuiSurfaces: [],
          screens: [
            {
              id: 'scr-1',
              code: '01',
              title: '今日出炉',
              route: '/index',
              filePath: 'index.html',
              purpose: '出炉时刻表',
            },
            {
              id: 'scr-2',
              code: '02',
              title: '我的锁单',
              route: '/orders',
              filePath: 'orders.html',
              purpose: '到店核销码',
            },
            {
              id: 'scr-4',
              code: '04',
              title: '买单记录',
              route: '/history',
              filePath: 'history.html',
              purpose: '历史订单再次购买',
            },
          ],
        },
        files: {
          'index.html': `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>巷口烘焙 · 今日出炉</title>
  <style>
    body { margin: 0; padding: 20px; background: #ffffff; color: #3c3c3c; font-family: var(--font-body, "Mona Sans", sans-serif); }
    .time { display: inline-block; font-family: var(--font-display, "Feather Bold", sans-serif); font-weight: 800; font-size: 22px; }
    .price { font-family: var(--font-display, "Feather Bold", sans-serif); font-weight: 800; font-size: 20px; color: #ff9600; }
  </style>
</head>
<body>
  <main data-hidesign-state-view="populated">
    <h1>今日出炉</h1>
    <div><span class="time">08:00</span> 海盐黄油卷 <span class="price">¥8</span></div>
    <div><span class="time">10:30</span> 原味可颂 <span class="price">¥16</span></div>
    <button type="button" data-nav-target="history.html">买单记录 ›</button>
  </main>
</body>
</html>`,
          'orders.html': `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>巷口烘焙 · 我的锁单</title>
  <style>
    body { margin: 0; padding: 20px; background: #ffffff; color: #3c3c3c; font-family: var(--font-body, "Mona Sans", sans-serif); }
    .time { display: inline-block; font-family: var(--font-display, "Feather Bold", sans-serif); font-weight: 800; font-size: 22px; }
  </style>
</head>
<body>
  <main data-hidesign-state-view="populated">
    <h1>我的锁单</h1>
    <div><span class="time">08:00</span> 取货码 #A12</div>
  </main>
</body>
</html>`,
          'history.html': `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>买单记录 · 巷口烘焙</title>
  <style>
    :root { --font-display: "Feather Bold", "DIN Round Pro", "PingFang SC", sans-serif; --font-body: "Mona Sans", "PingFang SC", system-ui, sans-serif; }
    body { margin: 0; padding: 20px; background: #ffffff; color: #3c3c3c; font: 15px/1.7 var(--font-body); }
    h1, h2 { font-family: var(--font-display); font-weight: 800; margin: 0 0 8px; }
    button { font: 750 14px/1.35 var(--font-body); padding: 7px 12px; }
  </style>
</head>
<body>
  <header><button type="button" id="back-home" data-nav-target="index.html">‹ 今日出炉</button></header>
  <main data-hidesign-state-view="populated"><div id="content"></div></main>
  <script>
    document.getElementById('content').innerHTML =
      '<h1>买单记录</h1><h2>上次买单 · 已取餐</h2><div>原味可颂 × 1 <span>¥16</span></div><button type="button" id="rebuy-btn" data-nav-target="index.html">再次购买 ›</button>';
  </script>
</body>
</html>`,
        },
        versions: [],
        comments: [],
        critiques: [],
        messages: [],
        updatedAt: nowIso,
      };
    }

    const darkProj: ProjectRecord = {
      ...(JSON.parse(JSON.stringify(bakeryProj)) as ProjectRecord),
      id: 'proj-dark-verify',
      name: 'Dark Polarity Console',
      slug: 'dark-polarity-console',
      shareSlug: 'share-dark-polarity-console',
      productGraph: {
        ...(JSON.parse(JSON.stringify(bakeryProj.productGraph)) as ProjectRecord['productGraph']),
        designSystemSlug: 'spotify',
        tweaks: {
          densityScale: 1,
          fontMood: 'design-system',
          darkMode: true,
          themePolarity: 'dark',
        },
        screens: [
          {
            id: 'scr-dark-1',
            title: 'Dark Verify',
            route: '/index',
            filePath: 'index.html',
            purpose: 'Dark polarity flash check',
          },
        ],
      },
      files: {
        'index.html': `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <title>Dark Verify</title>
  <style>
    body { margin: 0; padding: 32px; background: #0b0c0e; color: #f4f5f8; font-family: "Inter Variable", sans-serif; }
    h1 { font-family: "Space Grotesk", sans-serif; }
  </style>
</head>
<body>
  <main data-hidesign-state-view="populated">
    <h1>Dark Verify 08:00</h1>
  </main>
</body>
</html>`,
      },
    };

    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-fout-e2e-data-'));
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-fout-e2e-chrome-'));
    let nextProc: ReturnType<typeof spawn> | null = null;
    let chromeProc: ReturnType<typeof spawn> | null = null;
    let hub: MultiTargetCdp | null = null;

    const PROBE_JS = `(() => {
      if (!document || !document.documentElement || !document.body) return null;
      const isFlowCard = Boolean(document.getElementById('hidesign-thumb-layout'));
      if (!document.getElementById('hidesign-token-aliases') && !isFlowCard) return null;
      const txt = (document.body.textContent || '').trim();
      if (
        !txt.includes('今日出炉') &&
        !txt.includes('巷口烘焙') &&
        !txt.includes('买单记录') &&
        !txt.includes('确认预订') &&
        !txt.includes('取餐凭证') &&
        !txt.includes('锁单') &&
        !txt.includes('Dark Verify')
      ) {
        return null;
      }
      const gating = document.documentElement.hasAttribute('data-hd-fonts-loading');
      const bodyOpacity = parseFloat(window.getComputedStyle(document.body).opacity || '1');
      const aliasStyle = document.getElementById('hidesign-webfont-aliases');
      const cachedStyle = document.getElementById('hidesign-cached-webfonts');
      const autoLink = document.getElementById('hidesign-auto-webfonts');
      const hasFeatherAlias = Boolean(aliasStyle && (aliasStyle.textContent || '').includes('"Feather Bold"'));
      const hasCachedWebfonts = Boolean(cachedStyle && (cachedStyle.textContent || '').includes('data:font/woff2'));
      const hasPreInlinedAttr = Boolean(cachedStyle && cachedStyle.getAttribute('data-hd-inlined-hrefs'));
      const loadedFaces = document.fonts ? Array.from(document.fonts) : [];
      const hasLoadedFace = (fam) =>
        loadedFaces.some(
          (f) => String(f.family || '').replace(/^["']+|["']+$/g, '') === fam && f.status === 'loaded'
        );
      const featherReady = hasLoadedFace('Feather Bold') && Boolean(document.fonts && document.fonts.check('800 16px "Feather Bold"', '08:00'));
      const monaReady = hasLoadedFace('Mona Sans') && Boolean(document.fonts && document.fonts.check('600 16px "Mona Sans"', '08:00'));
      const htmlBg = window.getComputedStyle(document.documentElement).backgroundColor;
      const bodyBg = window.getComputedStyle(document.body).backgroundColor;
      let timeWidth = null;
      const allEls = Array.from(document.body.querySelectorAll('*'));
      const timeEl = allEls.find((el) => el.children.length === 0 && (el.textContent || '').trim() === '08:00');
      if (timeEl) {
        timeWidth = Number(timeEl.getBoundingClientRect().width.toFixed(3));
      }
      let backBtnWidth = null;
      const backBtn =
        document.getElementById('back-home') ||
        allEls.find((el) => el.tagName === 'BUTTON' && (el.textContent || '').includes('今日出炉'));
      if (backBtn) {
        backBtnWidth = Number(backBtn.getBoundingClientRect().width.toFixed(3));
      }
      const screenId = (window.HiDesignNav && typeof window.HiDesignNav.getCurrentScreen === 'function')
        ? window.HiDesignNav.getCurrentScreen()
        : (document.title || '');
      return {
        title: document.title || '',
        screenId,
        isFlowCard,
        gating,
        bodyOpacity,
        htmlBg,
        bodyBg,
        visible: !gating && bodyOpacity > 0.5,
        hasFeatherAlias,
        hasCachedWebfonts,
        hasPreInlinedAttr,
        autoLinkMedia: autoLink ? autoLink.media : null,
        autoLinkCachedFlag: autoLink ? Boolean(autoLink.__hdFontCachedHit) : false,
        featherReady,
        monaReady,
        timeWidth,
        backBtnWidth,
        metricWidth: timeWidth !== null ? timeWidth : backBtnWidth,
        cspViolations: Array.isArray(window.__hdE2eCspViolations) ? window.__hdE2eCspViolations : [],
      };
    })()`;

    interface ProbeSample {
      title: string;
      screenId: string;
      isFlowCard: boolean;
      gating: boolean;
      bodyOpacity: number;
      htmlBg: string;
      bodyBg: string;
      visible: boolean;
      hasFeatherAlias: boolean;
      hasCachedWebfonts: boolean;
      hasPreInlinedAttr: boolean;
      autoLinkMedia: string | null;
      autoLinkCachedFlag: boolean;
      featherReady: boolean;
      monaReady: boolean;
      timeWidth: number | null;
      backBtnWidth: number | null;
      metricWidth: number | null;
      cspViolations: string[];
    }

    try {
      await fs.writeFile(
        path.join(tmpDataDir, 'projects.json'),
        JSON.stringify({ projects: [bakeryProj, darkProj] })
      );

      const nextPort = await getFreePortForTypographyE2E();
      const cdpPort = await getFreePortForTypographyE2E();

      nextProc = spawn(process.execPath, ['server.mjs', '--prod', '--port', String(nextPort)], {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          HIDESIGN_DATA_DIR: tmpDataDir,
          HIDESIGN_AUTH_MODE: 'none',
        },
        stdio: 'ignore',
      });

      let serverReady = false;
      for (let i = 0; i < 60; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            serverReady = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(serverReady, 'Isolated Next.js server failed to start');

      chromeProc = spawn(chromeBin, [
        '--headless=new',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--force-device-scale-factor=2',
        '--window-size=1440,920',
        '--proxy-bypass-list=127.0.0.1,localhost',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ]);

      let pageWs = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const hit = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (hit?.webSocketDebuggerUrl) {
            pageWs = hit.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(pageWs, 'Failed to connect Headless Chrome CDP');

      hub = await MultiTargetCdp.connect(pageWs);
      await hub.send('Page.enable');
      await hub.send('Runtime.enable');
      await hub.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      await hub.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 920,
        deviceScaleFactor: 2,
        mobile: false,
      });

      // 1. Cold Visit #1
      const coldStart = Date.now();
      await hub.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/proj-1798444955767-6q5?viewport=mobile`,
      });

      let coldFirstVisible: ProbeSample | null = null;
      let coldRevealMs = 0;
      for (let i = 0; i < 240; i += 1) {
        const samples = await hub.evalChildContexts<ProbeSample>(PROBE_JS);
        const hit = samples.find((s) => s && !s.isFlowCard && s.metricWidth !== null && s.visible);
        if (hit) {
          coldFirstVisible = hit;
          coldRevealMs = Date.now() - coldStart;
          break;
        }
        await new Promise((r) => setTimeout(r, 35));
      }
      assert.ok(coldFirstVisible, 'Cold visit failed to reveal prototype iframe');
      await hub.saveScreenshotIfEnabled('1-cold-first-visible.png');

      await new Promise((r) => setTimeout(r, 1600));
      const coldSettled = (await hub.evalChildContexts<ProbeSample>(PROBE_JS)).find(
        (s) =>
          s &&
          !s.isFlowCard &&
          s.screenId === coldFirstVisible!.screenId &&
          s.metricWidth !== null &&
          s.visible
      );
      assert.ok(coldSettled, 'Cold settled sample missing');
      const coldDeltaPx = Math.abs(
        (coldSettled.metricWidth || 0) - (coldFirstVisible.metricWidth || 0)
      );

      const cachedUrls = await hub.evalMain<string[]>(`(async () => {
        const c = await caches.open('hidesign-webfont-v1');
        const keys = await c.keys();
        return keys.map((k) => k.url);
      })()`);

      assert.equal(coldFirstVisible.hasFeatherAlias, true, 'Cold first visible frame must have Feather Bold alias');
      assert.equal(coldFirstVisible.featherReady, true, 'Cold first visible frame must have Feather Bold binary ready');
      assert.equal(coldFirstVisible.monaReady, true, 'Cold first visible frame must have Mona Sans binary ready');
      assert.ok(coldDeltaPx < 0.05, `Cold visit had post-reveal glyph width shift: ${coldDeltaPx}px`);
      assert.equal(coldSettled.cspViolations.length, 0, 'Zero CSP violations allowed on cold visit');
      assert.ok(cachedUrls.length >= 3, 'Parent CacheStorage hidesign-webfont-v1 must store CSS + woff2 binaries');

      // 2. Reload #2 (Cmd+R in same Chrome profile -> instant parent CacheStorage hit!)
      const reloadStart = Date.now();
      await hub.send('Page.reload', { ignoreCache: false });
      await new Promise((r) => setTimeout(r, 60));

      let reloadFirstVisible: ProbeSample | null = null;
      let reloadRevealMs = 0;
      for (let i = 0; i < 200; i += 1) {
        const samples = await hub.evalChildContexts<ProbeSample>(PROBE_JS);
        const hit = samples.find((s) => s && !s.isFlowCard && s.metricWidth !== null && s.visible);
        if (hit) {
          reloadFirstVisible = hit;
          reloadRevealMs = Date.now() - reloadStart;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(reloadFirstVisible, 'Reload #2 failed to reveal prototype iframe');
      await hub.saveScreenshotIfEnabled('2-reload-cached.png');

      await new Promise((r) => setTimeout(r, 1000));
      const reloadSettled = (await hub.evalChildContexts<ProbeSample>(PROBE_JS)).find(
        (s) =>
          s &&
          !s.isFlowCard &&
          s.screenId === reloadFirstVisible!.screenId &&
          s.metricWidth !== null &&
          s.visible
      );
      assert.ok(reloadSettled, 'Reload settled sample missing');
      const reloadDeltaPx = Math.abs(
        (reloadSettled.metricWidth || 0) - (reloadFirstVisible.metricWidth || 0)
      );

      assert.equal(reloadFirstVisible.hasCachedWebfonts, true, 'Reload #2 must inject #hidesign-cached-webfonts from CacheStorage');
      assert.equal(reloadFirstVisible.autoLinkCachedFlag, true);
      assert.equal(reloadFirstVisible.autoLinkMedia, 'print', 'Reload #2 must keep external link media="print"');
      assert.equal(reloadFirstVisible.hasFeatherAlias, true);
      assert.equal(reloadFirstVisible.featherReady, true);
      assert.equal(reloadFirstVisible.monaReady, true);
      assert.ok(reloadDeltaPx < 0.05, `Reload #2 had post-reveal glyph width shift: ${reloadDeltaPx}px`);
      assert.equal(reloadSettled.cspViolations.length, 0);

      // 3. Multi-page tab switch & Flow Canvas (?view=flow)
      const clickedSecondTab = await hub.evalMain<string | null>(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const other = btns.find((b) => {
          const t = (b.textContent || '').trim();
          return (
            (t.includes('确认预订') || t.includes('买单记录') || t.includes('锁单') || t.includes('详情') || t.includes('核销')) &&
            b.getAttribute('aria-current') !== 'page'
          );
        });
        if (!other) return null;
        other.click();
        return (other.textContent || '').trim();
      })()`);
      assert.ok(clickedSecondTab, 'Must find and click second multi-page screen tab');
      let switchedVisible = false;
      for (let i = 0; i < 60; i += 1) {
        const samples = await hub.evalChildContexts<ProbeSample>(PROBE_JS);
        const switchedSample = samples.find(
          (s) =>
            s &&
            s.visible &&
            s.bodyOpacity === 1 &&
            (s.title.includes('确认预订') || s.title.includes('买单记录') || s.title.includes('锁单'))
        );
        if (switchedSample) {
          switchedVisible = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(switchedVisible, true, 'Second screen tab must reveal crisply at opacity 1');
      await hub.saveScreenshotIfEnabled('3-multipage-switch.png');

      // 3b. Warm Normal View -> Flow Canvas toggle: cards synchronously inline @font-face in <head> on Frame 0 with 0px FOUT
      await new Promise((r) => setTimeout(r, 380));
      const toggledToFlow = await hub.evalMain<boolean>(`(() => {
        const btn = document.querySelector('[data-hidesign-flow-canvas-toggle="true"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(toggledToFlow, true, 'Must toggle from Normal View into Flow Canvas');
      const warmFlowFirstByScreen = new Map<string, ProbeSample>();
      const expectedScreenCount = bakeryProj.productGraph.screens.length;
      for (let i = 0; i < 120; i += 1) {
        const samples = await hub.evalChildContexts<ProbeSample>(PROBE_JS);
        for (const s of samples) {
          if (s && s.isFlowCard && s.visible && s.metricWidth !== null && !warmFlowFirstByScreen.has(s.screenId)) {
            warmFlowFirstByScreen.set(s.screenId, s);
          }
        }
        if (warmFlowFirstByScreen.size >= expectedScreenCount) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(
        warmFlowFirstByScreen.size,
        expectedScreenCount,
        `Expected all ${expectedScreenCount} Flow Canvas cards visible on warm toggle, got ${warmFlowFirstByScreen.size}`
      );
      for (const [scrId, sample] of warmFlowFirstByScreen.entries()) {
        assert.equal(
          sample.hasPreInlinedAttr,
          true,
          `Warm Flow Canvas card ${scrId} must synchronously inline cached @font-face in <head>`
        );
        assert.equal(sample.hasFeatherAlias, true, `Warm Flow Canvas card ${scrId} must have Feather Bold alias on first visible frame`);
        assert.equal(sample.featherReady, true, `Warm Flow Canvas card ${scrId} must have Feather Bold ready on first visible frame`);
        assert.equal(sample.monaReady, true, `Warm Flow Canvas card ${scrId} must have Mona Sans ready on first visible frame`);
      }

      // 3b-reload. Full browser reload directly onto ?view=flow with warm CacheStorage:
      //            RAM font cache must hydrate from CacheStorage BEFORE card OOPIF srcDocs freeze,
      //            synchronously inlining deduplicated variable-font @font-face rules with 0 external preloads!
      await hub.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/proj-1798444955767-6q5?view=flow`,
      });
      const reloadFlowFirstByScreen = new Map<string, ProbeSample>();
      for (let i = 0; i < 160; i += 1) {
        const samples = await hub.evalChildContexts<ProbeSample>(PROBE_JS);
        for (const s of samples) {
          if (s && s.isFlowCard && s.visible && s.metricWidth !== null && !reloadFlowFirstByScreen.has(s.screenId)) {
            reloadFlowFirstByScreen.set(s.screenId, s);
          }
        }
        if (reloadFlowFirstByScreen.size >= expectedScreenCount) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(
        reloadFlowFirstByScreen.size,
        expectedScreenCount,
        `Warm direct ?view=flow reload must reveal all ${expectedScreenCount} Flow Canvas cards`
      );
      const reloadCardDiagnostics = await hub.evalMain<
        Array<{ title: string; hasCachedStyle: boolean; hasPreloadLink: boolean; srcDocBytes: number }>
      >(`Array.from(document.querySelectorAll('[data-hidesign-flow-canvas="true"] iframe')).map((f) => {
        const sd = f.getAttribute('srcdoc') || '';
        return {
          title: f.title,
          hasCachedStyle: sd.includes('id="hidesign-cached-webfonts"'),
          hasPreloadLink: sd.includes('id="hidesign-auto-webfonts-preload"'),
          srcDocBytes: sd.length,
        };
      })`);
      assert.equal(reloadCardDiagnostics.length, expectedScreenCount);
      for (const diag of reloadCardDiagnostics) {
        assert.equal(
          diag.hasCachedStyle,
          true,
          `Warm reload Flow Canvas card ${diag.title} must synchronously inline #hidesign-cached-webfonts in srcDoc`
        );
        assert.equal(
          diag.hasPreloadLink,
          false,
          `Warm reload Flow Canvas card ${diag.title} must omit external #hidesign-auto-webfonts-preload network fetch`
        );
        assert.ok(
          diag.srcDocBytes < 650_000,
          `Warm reload Flow Canvas card ${diag.title} must deduplicate multi-weight variable @font-face rules (<650KB, got ${diag.srcDocBytes} bytes)`
        );
      }
      for (const [scrId, sample] of reloadFlowFirstByScreen.entries()) {
        assert.equal(sample.hasPreInlinedAttr, true, `Warm reload Flow Canvas card ${scrId} must be pre-inlined`);
        assert.equal(sample.featherReady, true);
        assert.equal(sample.monaReady, true);
      }

      // 3c. Cold direct ?view=flow navigation (after clearing CacheStorage + presence marker!): EVERY card (including 04 买单记录 history.html)
      //     must reveal on its VERY FIRST VISIBLE FRAME already in target fonts with 0.000px post-reveal glyph shift!
      await hub.evalMain<boolean>(
        `(async () => { try { localStorage.removeItem('hidesign:webfont-cache-v1'); } catch {} return caches.delete('hidesign-webfont-v1'); })()`
      );
      await hub.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/proj-1798444955767-6q5?view=flow`,
      });
      const coldFlowFirstByScreen = new Map<string, ProbeSample>();
      for (let i = 0; i < 240; i += 1) {
        const samples = await hub.evalChildContexts<ProbeSample>(PROBE_JS);
        for (const s of samples) {
          if (s && s.isFlowCard && s.visible && s.metricWidth !== null && !coldFlowFirstByScreen.has(s.screenId)) {
            coldFlowFirstByScreen.set(s.screenId, s);
          }
        }
        if (coldFlowFirstByScreen.size >= expectedScreenCount) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(
        coldFlowFirstByScreen.size,
        expectedScreenCount,
        `Cold ?view=flow must reveal all ${expectedScreenCount} Flow Canvas cards (got ${coldFlowFirstByScreen.size})`
      );
      const flowCount = await hub.evalMain<number>(`(() => {
        const frames = Array.from(document.querySelectorAll('[data-hidesign-flow-canvas="true"] iframe'));
        return frames.filter((f) => f.getBoundingClientRect().width > 40).length;
      })()`);
      assert.equal(flowCount, expectedScreenCount, 'Flow Canvas must render all fitted screen cards');

      await new Promise((r) => setTimeout(r, 1400));
      const coldFlowSettledSamples = await hub.evalChildContexts<ProbeSample>(PROBE_JS);
      for (const [scrId, firstSample] of coldFlowFirstByScreen.entries()) {
        assert.equal(
          firstSample.hasFeatherAlias,
          true,
          `Cold Flow Canvas card ${scrId} first visible frame must already have Feather Bold alias`
        );
        assert.equal(
          firstSample.featherReady,
          true,
          `Cold Flow Canvas card ${scrId} first visible frame must already have Feather Bold binary decoded (zero FOUT)`
        );
        assert.equal(
          firstSample.monaReady,
          true,
          `Cold Flow Canvas card ${scrId} first visible frame must already have Mona Sans binary decoded (zero FOUT)`
        );
        const settledCard = coldFlowSettledSamples.find(
          (s) => s && s.isFlowCard && s.screenId === scrId && s.metricWidth !== null
        );
        assert.ok(settledCard, `Settled sample missing for Flow Canvas card ${scrId}`);
        const cardDeltaPx = Math.abs((settledCard!.metricWidth || 0) - (firstSample.metricWidth || 0));
        assert.ok(
          cardDeltaPx < 0.05,
          `Flow Canvas card ${scrId} had post-reveal FOUT glyph width jump: ${cardDeltaPx}px (first=${firstSample.metricWidth}, settled=${settledCard!.metricWidth})`
        );
      }
      await hub.saveScreenshotIfEnabled('4-flow-canvas.png');

      // 4. Dark Polarity zero white OOPIF flash + preserved CSS canvas background propagation (no two-tone html bg)
      await hub.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/proj-dark-verify`,
      });
      const observedStageBgs: string[] = [];
      let darkSample: ProbeSample | null = null;
      for (let i = 0; i < 100; i += 1) {
        const bg = await hub.evalMain<string | null>(`(() => {
          const frame = document.querySelector('iframe');
          return frame ? window.getComputedStyle(frame).backgroundColor : null;
        })()`);
        if (bg && !observedStageBgs.includes(bg)) observedStageBgs.push(bg);
        const samples = await hub.evalChildContexts<ProbeSample>(PROBE_JS);
        const hit = samples.find((s) => s.title === 'Dark Verify' && s.visible);
        if (hit) {
          darkSample = hit;
          break;
        }
        await new Promise((r) => setTimeout(r, 35));
      }
      assert.ok(darkSample, 'Dark polarity prototype must reveal cleanly');
      assert.equal(
        observedStageBgs.includes('rgb(255, 255, 255)'),
        false,
        `Dark polarity iframe flashed white! Observed: ${observedStageBgs.join(', ')}`
      );
      assert.equal(
        darkSample!.htmlBg,
        'rgba(0, 0, 0, 0)',
        `Post-reveal <html> background must return to transparent so <body> canvas background propagates seamlessly (got ${darkSample!.htmlBg})`
      );
      await hub.saveScreenshotIfEnabled('5-dark-polarity.png');

      if (process.env.CHROME_E2E_VERBOSE === '1') {
        console.log(
          JSON.stringify({
            coldRevealMs,
            reloadRevealMs,
            firstTimeWidth: coldFirstVisible.timeWidth,
            coldDeltaPx,
            reloadDeltaPx,
            cachedUrlsCount: cachedUrls.length,
            flowCount,
            observedStageBgs,
          })
        );
      }
    } finally {
      hub?.close();
      if (chromeProc) {
        try {
          chromeProc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      if (nextProc) {
        try {
          nextProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
);
