import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildPrototypeThumbnailSrcDoc,
  buildSketchThumbnailPreview,
  computeThumbnailViewportScale,
  MAX_THUMBNAIL_TOKEN_BATCH,
  mergeSettledDesignTokens,
  resolveThumbnailCoverMode,
  selectMissingTokenSlugs,
  THUMBNAIL_VIRTUAL_WIDTH,
} from '../apps/web/src/lib/thumbnailScale.ts';
import {
  clampFloatingToolbarPosition,
  resizeNormalizedBoxFromCorner,
} from '../packages/open-design-kit/src/draw-overlay/geometry.ts';

test('computeThumbnailViewportScale fills 100% of card width & height with zero gaps or clipping across all grid widths', () => {
  const cases: Array<[number, number]> = [
    [248, 155], // narrow 3-col desktop
    [310, 194], // standard 3-col desktop
    [420, 263], // 2-col tablet / wide card (previously had ~112px right white gap!)
    [343, 214], // 1-col 375px mobile
    [680, 425], // wide single card
    [480, 144], // squat aspect ratio
    [280, 240], // tall aspect ratio
  ];

  for (const [w, h] of cases) {
    const m = computeThumbnailViewportScale(w, h);
    assert.equal(m.virtualWidth, THUMBNAIL_VIRTUAL_WIDTH);
    assert.ok(
      Math.abs(m.renderedWidth - w) < 0.01,
      `renderedWidth (${m.renderedWidth}) must match container width (${w}) with zero gap/clip`
    );
    assert.ok(
      m.renderedHeight >= h - 0.01,
      `renderedHeight (${m.renderedHeight}) must cover container height (${h}) with zero bottom gap`
    );
  }
});

test('buildSketchThumbnailPreview fits Excalidraw wireframe scenes into a padded SVG viewBox', () => {
  assert.equal(buildSketchThumbnailPreview(''), null);
  assert.equal(buildSketchThumbnailPreview(JSON.stringify({ elements: [] })), null);

  const scene = JSON.stringify({
    elements: [
      { id: 'r1', type: 'rectangle', x: 100, y: 50, width: 320, height: 500, strokeColor: '#1e1e1e', backgroundColor: '#ffffff' },
      { id: 'bt1', type: 'text', containerId: 'r1', x: 120, y: 280, width: 80, height: 24, text: '容器文案', originalText: '容器文案' },
      { id: 'e1', type: 'ellipse', x: 140, y: 90, width: 60, height: 60 },
      { id: 'a1', type: 'arrow', x: 420, y: 200, points: [[0, 0], [120, 0]] },
      { id: 't1', type: 'text', x: 140, y: 180, width: 140, height: 24, text: '标题' },
      { id: 't-blank', type: 'text', x: 140, y: 220, width: 40, height: 20, text: '   ' },
      { id: 'del', type: 'rectangle', x: 0, y: 0, width: 999, height: 999, isDeleted: true },
    ],
  });

  const thumb = buildSketchThumbnailPreview(scene);
  assert.ok(thumb);
  assert.equal(thumb!.elementCount, 4, 'deleted, blank text, and bound-text child elements must be excluded');
  assert.equal(thumb!.shapes.length, 4);
  const [vx, vy, vw, vh] = thumb!.viewBox.split(' ').map(Number);
  assert.ok(vx < 100 && vy < 50, 'viewBox must include leading padding');
  assert.ok(vx + vw > 540 && vy + vh > 550, 'viewBox must enclose all live shapes & arrows');
});

test('resizeNormalizedBoxFromCorner resizes, flips across anchor, and clamps cleanly within [0,1]', () => {
  const box = { x: 0.2, y: 0.2, width: 0.4, height: 0.3 };

  const grownSe = resizeNormalizedBoxFromCorner(box, 'se', { x: 0.85, y: 0.75 });
  assert.ok(Math.abs(grownSe.x - 0.2) < 1e-6);
  assert.ok(Math.abs(grownSe.y - 0.2) < 1e-6);
  assert.ok(Math.abs(grownSe.width - 0.65) < 1e-6);
  assert.ok(Math.abs(grownSe.height - 0.55) < 1e-6);

  // Flipping NW corner past SE anchor remains valid with positive width/height
  const flipped = resizeNormalizedBoxFromCorner(box, 'nw', { x: 0.9, y: 0.8 });
  assert.ok(Math.abs(flipped.x - 0.6) < 1e-6);
  assert.ok(Math.abs(flipped.y - 0.5) < 1e-6);
  assert.ok(Math.abs(flipped.width - 0.3) < 1e-6);
  assert.ok(Math.abs(flipped.height - 0.3) < 1e-6);

  // Out-of-bounds drags clamp inside [0, 1]
  const clamped = resizeNormalizedBoxFromCorner(box, 'ne', { x: 1.4, y: -0.3 });
  assert.equal(clamped.y, 0);
  assert.ok(clamped.x + clamped.width <= 1 + 1e-6);
});

test('clampFloatingToolbarPosition keeps dragged draw toolbar inside canvas bounds across desktop and narrow viewports', () => {
  assert.deepEqual(
    clampFloatingToolbarPosition({ x: 180, y: 420 }, { width: 1000, height: 700 }, { width: 640, height: 48 }, 12),
    { x: 180, y: 420 }
  );

  assert.deepEqual(
    clampFloatingToolbarPosition({ x: -80, y: -40 }, { width: 1000, height: 700 }, { width: 640, height: 48 }, 12),
    { x: 12, y: 12 }
  );
  assert.deepEqual(
    clampFloatingToolbarPosition({ x: 900, y: 900 }, { width: 1000, height: 700 }, { width: 640, height: 48 }, 12),
    { x: 348, y: 640 }
  );

  // Narrow mobile viewport (390px) clamps cleanly without negative coordinates
  assert.deepEqual(
    clampFloatingToolbarPosition({ x: 200, y: 300 }, { width: 390, height: 680 }, { width: 366, height: 84 }, 12),
    { x: 12, y: 300 }
  );
});


test('buildPrototypeThumbnailSrcDoc preserves scripts with head safety shim, non-blocking fonts, and 100vh-safe layout CSS', () => {
  assert.equal(buildPrototypeThumbnailSrcDoc({ html: '' }), '');
  assert.equal(buildPrototypeThumbnailSrcDoc({ html: '   ' }), '');

  const rawHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <base href="https://evil.example.com/" />
  <meta http-equiv="refresh" content="0;url=https://evil.example.com/" />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;600&display=swap" />
  <style>body { min-height: 100vh; display: flex; }</style>
</head>
<body>
  <audio autoplay src="demo.mp3"></audio>
  <video autoplay="autoplay" loop src="clip.mp4"></video>
  <div id="root"></div>
  <script>document.getElementById('root').textContent = 'rendered';</script>
</body>
</html>`;

  const doc = buildPrototypeThumbnailSrcDoc({
    html: rawHtml,
    tokensCss: ':root { --bg: #faf9f6; --accent: #315b47; /* $& literal */ }',
    tweaks: { accentColor: '#b84a27', radiusPx: 10, densityScale: 1, fontMood: 'design-system', darkMode: false },
  });

  // Preserves prototype scripts & injects read-only safety shim BEFORE any author script
  assert.match(doc, /document\.getElementById\('root'\)\.textContent = 'rendered';/);
  const shimIdx = doc.indexOf('data-hidesign-thumb-shim="true"');
  const authorScriptIdx = doc.indexOf("document.getElementById('root')");
  assert.ok(shimIdx > 0 && authorScriptIdx > shimIdx, 'safety shim must execute before author scripts');

  // Strips <base> and <meta http-equiv="refresh">
  assert.equal(/<base\b/i.test(doc), false, '<base> must be stripped');
  assert.equal(/http-equiv\s*=\s*["']?refresh["']?/i.test(doc), false, '<meta refresh> must be stripped');

  // Makes external font stylesheet non-blocking
  assert.match(doc, /fonts\.googleapis\.com[\s\S]*media="print"\s+onload="this\.media='all'"/);

  // Neutralizes static audio/video autoplay and enforces muted
  assert.equal(/<audio[^>]*autoplay/i.test(doc), false, 'audio autoplay must be stripped');
  assert.equal(/<video[^>]*autoplay/i.test(doc), false, 'video autoplay must be stripped');
  assert.match(doc, /<audio[^>]*\bmuted\b/i);
  assert.match(doc, /<video[^>]*\bmuted\b/i);

  // Tokens come BEFORE author <style> and explicit tweaks come AFTER
  const tokenIdx = doc.indexOf('id="hidesign-design-tokens"');
  const authorStyleIdx = doc.indexOf('min-height: 100vh');
  const tweaksIdx = doc.indexOf('id="hidesign-user-tweaks"');
  assert.ok(tokenIdx > 0 && authorStyleIdx > tokenIdx && tweaksIdx > authorStyleIdx);
  assert.ok(doc.includes('/* $& literal */'), '$& in CSS must not be corrupted by String.replace');

  // Definite html height:100%!important without forcing min-height:100%!important on body (avoids 100vh collapse)
  assert.match(doc, /html\{[^}]*height:100%!important/);
  assert.equal(/html,body\{[^}]*min-height:100%!important/.test(doc), false);

  // Shim covers dialogs, AudioContext, media play, navigation, focus-stealing, localStorage, and idle timer freeze
  assert.match(doc, /window\.alert\s*=/);
  assert.match(doc, /SilentAudioContext/);
  assert.match(doc, /HTMLMediaElement\.prototype\.play/);
  assert.match(doc, /HTMLFormElement\.prototype\.submit/);
  assert.match(doc, /HTMLElement\.prototype\.focus/);
  assert.match(doc, /freezeIdleTimers/);

  // Document without <head> preserves <!DOCTYPE html> at index 0 (no Quirks Mode regression)
  const noHeadDoc = buildPrototypeThumbnailSrcDoc({
    html: '<!DOCTYPE html><html><body><div id="a"></div><script>window.ok=1;</script></body></html>',
  });
  assert.ok(noHeadDoc.trimStart().startsWith('<!DOCTYPE html>'), '<!DOCTYPE html> must remain first token');
  assert.ok(noHeadDoc.indexOf('data-hidesign-thumb-shim="true"') < noHeadDoc.indexOf('window.ok=1'));

  // Raw-text & comment safety: never corrupt JS comparisons (<audio.duration, <base.length), <head> inside script strings,
  // HTML comments containing <head>, or quoted attribute values containing "autoplay" / "autofocus"
  const trickyHtml = `<!DOCTYPE html>
<html>
<!-- <head> commented out </head> -->
<head>
  <meta content="0;url=https://evil.example" http-equiv=" refresh " />
  <meta name="description" content="http-equiv=refresh safe" />
  <style>:root { --accent: #00ff00; }</style>
</head>
<body>
  <input id="q" title="keep autofocus text" autofocus />
  <video id="v" title="click autoplay demo" autoplay src="clip.mp4"></video>
  <script>
    var audio = { duration: 10 }, base = { length: 5 }, t = 3, x = 2, y = 1;
    var tpl = "<head><title>x</title></head>";
    if (t <audio.duration && x > 0 && x <base.length && y > 0) { window.ok = tpl; }
  </script>
</body>
</html>`;
  const trickyDoc = buildPrototypeThumbnailSrcDoc({
    html: trickyHtml,
    tokensCss: ':root { --bg: #fff; /* </style> */ }',
    tweaks: { accentColor: '#ff0000', densityScale: 1, fontMood: 'design-system', darkMode: false },
  });
  assert.equal(/<!--[\s\S]*data-hidesign-thumb-shim[\s\S]*-->/.test(trickyDoc), false, 'shim must never be injected inside HTML comments');
  assert.ok(trickyDoc.includes('if (t <audio.duration && x > 0 && x <base.length && y > 0)'), 'JS <audio / <base comparisons must stay untouched');
  assert.ok(trickyDoc.includes('var tpl = "<head><title>x</title></head>";'), '<head> literal inside <script> must stay untouched');
  assert.ok(
    trickyDoc.includes('<video id="v" title="click autoplay demo" src="clip.mp4" muted>'),
    'quoted title containing autoplay must stay intact while boolean autoplay attribute is stripped and muted added'
  );
  assert.ok(
    trickyDoc.includes('<input id="q" title="keep autofocus text" />'),
    'quoted title containing autofocus must stay intact while static autofocus attribute is stripped'
  );
  assert.equal(/http-equiv\s*=\s*"\s*refresh\s*"/i.test(trickyDoc), false, 'spaced meta refresh must be stripped');
  assert.ok(trickyDoc.includes('name="description" content="http-equiv=refresh safe"'), 'non-refresh meta tags must stay intact');
  assert.equal(trickyDoc.includes('/* </style> */'), false, 'raw </style> inside tokensCss must be escaped');
  assert.match(trickyDoc, /Object\.defineProperty\(document,\s*'cookie'/, 'shim must polyfill opaque-origin document.cookie');
  assert.match(trickyDoc, /SilentHtmlAudio/, 'shim must silence detached new Audio() instances');

  // Document without <head> whose <style> lives in <body> must still place user tweaks AFTER author <style> and BEFORE <script>
  const bodyStyleDoc = buildPrototypeThumbnailSrcDoc({
    html: '<!DOCTYPE html><html><body><style>:root{--accent:#000}</style><div id="b"></div><script>var tpl="<head></head>";</script></body></html>',
    tweaks: { accentColor: '#ff0000', densityScale: 1, fontMood: 'design-system', darkMode: false },
  });
  const bodyAuthorStyleIdx = bodyStyleDoc.indexOf(':root{--accent:#000}');
  const bodyTweaksIdx = bodyStyleDoc.indexOf('id="hidesign-user-tweaks"');
  const bodyScriptIdx = bodyStyleDoc.indexOf('var tpl="<head></head>"');
  assert.ok(
    bodyAuthorStyleIdx > 0 && bodyTweaksIdx > bodyAuthorStyleIdx && bodyScriptIdx > bodyTweaksIdx,
    'user tweaks must follow body <style> and precede later scripts without corrupting script <head> literals'
  );
});

test('resolveThumbnailCoverMode strictly follows activeStage and falls back to blank when active stage is empty', () => {
  const allPresent = { hasHtml: true, hasSketch: true, hasIdea: true };
  assert.equal(resolveThumbnailCoverMode('prototype', allPresent), 'prototype');
  assert.equal(resolveThumbnailCoverMode('sketch', allPresent), 'sketch');
  assert.equal(resolveThumbnailCoverMode('idea', allPresent), 'idea');

  // Active stage empty -> graceful blank (never leaks another stage's stale preview)
  assert.equal(resolveThumbnailCoverMode('prototype', { hasHtml: false, hasSketch: true, hasIdea: true }), 'blank');
  assert.equal(resolveThumbnailCoverMode('sketch', { hasHtml: true, hasSketch: false, hasIdea: true }), 'blank');
  assert.equal(resolveThumbnailCoverMode('idea', { hasHtml: true, hasSketch: true, hasIdea: false }), 'blank');

  // Unspecified activeStage preserves legacy cascade
  assert.equal(resolveThumbnailCoverMode(undefined, allPresent), 'prototype');
  assert.equal(resolveThumbnailCoverMode(undefined, { hasHtml: false, hasSketch: true, hasIdea: true }), 'sketch');
  assert.equal(resolveThumbnailCoverMode(undefined, { hasHtml: false, hasSketch: false, hasIdea: true }), 'idea');
  assert.equal(resolveThumbnailCoverMode(undefined, { hasHtml: false, hasSketch: false, hasIdea: false }), 'blank');
});

test('selectMissingTokenSlugs and mergeSettledDesignTokens prevent infinite fetch loops on missing/deleted slugs and batch >20 slugs cleanly', () => {
  const inFlight = new Set<string>();

  // 1. Deleted custom slug returning `{}` settles to '' and never re-triggers a fetch
  const initial: Record<string, string> = {};
  const batch1 = selectMissingTokenSlugs(['vercel', 'custom-deleted-xyz'], initial, inFlight);
  assert.deepEqual(batch1, ['vercel', 'custom-deleted-xyz']);

  const after1 = mergeSettledDesignTokens(initial, batch1, { vercel: ':root{--bg:#fff;}' });
  assert.equal(after1.vercel, ':root{--bg:#fff;}');
  assert.equal(after1['custom-deleted-xyz'], '', 'missing slug must settle to empty string');
  assert.equal(Object.prototype.hasOwnProperty.call(after1, 'custom-deleted-xyz'), true);

  // Next pass sees zero missing slugs -> breaks infinite loop completely
  assert.deepEqual(selectMissingTokenSlugs(['vercel', 'custom-deleted-xyz'], after1, inFlight), []);

  // Identical merge returns exact previous reference -> zero spurious React re-render
  const afterSame = mergeSettledDesignTokens(after1, batch1, { vercel: ':root{--bg:#fff;}' });
  assert.equal(afterSame, after1);

  // 2. Network error (null response) settles requested slugs cleanly instead of spinning
  const afterErr = mergeSettledDesignTokens({}, ['broken-slug'], null);
  assert.equal(afterErr['broken-slug'], '');
  assert.deepEqual(selectMissingTokenSlugs(['broken-slug'], afterErr, inFlight), []);

  // 3. In-flight slugs are excluded until resolved
  inFlight.add('apple');
  assert.deepEqual(selectMissingTokenSlugs(['apple', 'arc'], {}, inFlight), ['arc']);
  inFlight.clear();

  // 4. >20 slugs are capped per batch so slugs 21+ are not prematurely settled as empty
  const manySlugs = Array.from({ length: 25 }, (_, i) => `ds-${i}`);
  const firstBatch = selectMissingTokenSlugs(manySlugs, {}, inFlight);
  assert.equal(firstBatch.length, MAX_THUMBNAIL_TOKEN_BATCH);
  const settledFirst = mergeSettledDesignTokens(
    {},
    firstBatch,
    Object.fromEntries(firstBatch.map((s) => [s, `:root{--id:${s};}`]))
  );
  const secondBatch = selectMissingTokenSlugs(manySlugs, settledFirst, inFlight);
  assert.deepEqual(secondBatch, ['ds-20', 'ds-21', 'ds-22', 'ds-23', 'ds-24']);

  // 5. Trims/deduplicates whitespace slugs and never lets a stale batch overwrite a more-recent settled entry
  assert.deepEqual(
    selectMissingTokenSlugs(['  ', ' vercel ', 'vercel', 'apple'], {}, inFlight),
    ['vercel', 'apple']
  );
  const alreadyUpdated: Record<string, string> = {
    'custom-a': ':root{--v:2;}',
    'custom-deleted': '',
  };
  const mergedStale = mergeSettledDesignTokens(
    alreadyUpdated,
    ['custom-a', 'custom-deleted', ' new-ds '],
    {
      'custom-a': ':root{--v:1-stale;}',
      'custom-deleted': ':root{--resurrected:1;}',
      'new-ds': ':root{--fresh:1;}',
    }
  );
  assert.equal(mergedStale['custom-a'], ':root{--v:2;}', 'stale batch must not overwrite newer edited tokens');
  assert.equal(mergedStale['custom-deleted'], '', 'stale batch must not resurrect deleted custom DS tokens');
  assert.equal(mergedStale['new-ds'], ':root{--fresh:1;}', 'trimmed slug must match server token key');
});

test('ProjectThumbnailCover SSR upholds strict stage switching, high-fidelity shared Sketch SVG parity, and single-mount token pending guard', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ProjectThumbnailCover } = await import(
    '../apps/web/src/components/od/ProjectThumbnailCover.tsx'
  );

  const sampleHtml = '<!DOCTYPE html><html><head></head><body><div id="app"></div><script>document.getElementById("app").textContent="ok"</script></body></html>';
  const richSketchScene = JSON.stringify({
    elements: [
      // Borderless light pill with transparent stroke and no explicit label color (must render stroke="none" and WCAG dark ink)
      {
        id: 'borderless-pill',
        type: 'rectangle',
        x: 20,
        y: 20,
        width: 140,
        height: 36,
        strokeColor: 'transparent',
        backgroundColor: '#e5e5ea',
        fillStyle: 'solid',
        roundness: { type: 3 },
        label: { text: '无边框徽章' },
      },
      // Borderless light pill with strokeColor: "NONE" (case-insensitive) must also render stroke="none" and WCAG dark ink (never fill="none" invisible text)
      {
        id: 'borderless-none-pill',
        type: 'rectangle',
        x: 180,
        y: 20,
        width: 180,
        height: 36,
        strokeColor: 'NONE',
        backgroundColor: '#e5e5ea',
        fillStyle: 'solid',
        label: { text: 'NONE徽章' },
      },
      // Transparent-fill rounded container with bound text (must keep fill="none", never fake white)
      {
        id: 'transparent-card',
        type: 'rectangle',
        x: 20,
        y: 80,
        width: 220,
        height: 120,
        strokeColor: '#3d3d3a',
        backgroundColor: 'transparent',
        strokeStyle: 'dotted',
        roundness: { type: 3 },
      },
      {
        id: 'bt-card',
        type: 'text',
        containerId: 'transparent-card',
        x: 30,
        y: 120,
        width: 200,
        height: 24,
        text: '透明卡片文案',
        originalText: '透明卡片文案',
        strokeColor: '#3d3d3a',
      },
      // Dark CTA button with hydrated dark bound text (WCAG contrast guard must flip text to #ffffff)
      {
        id: 'dark-cta',
        type: 'rectangle',
        x: 20,
        y: 220,
        width: 160,
        height: 44,
        strokeColor: '#1c1b1a',
        backgroundColor: '#1c1b1a',
        fillStyle: 'solid',
        versionNonce: 1,
      },
      {
        id: 'dark-cta-txt',
        type: 'text',
        containerId: 'dark-cta',
        x: 30,
        y: 230,
        width: 140,
        height: 24,
        text: '深色主按钮',
        originalText: '深色主按钮',
        strokeColor: '#1c1b1a',
        versionNonce: 2,
      },
      // Dashed elbow arrow with arrowhead and label
      {
        id: 'flow-arr',
        type: 'arrow',
        x: 240,
        y: 140,
        width: 120,
        height: 40,
        points: [[0, 0], [60, 0], [60, 40], [120, 40]],
        strokeColor: '#b84a27',
        strokeStyle: 'dashed',
        endArrowhead: 'arrow',
        label: { text: '跳转详情' },
      },
      // Hachure rotated shape + freedraw stroke
      {
        id: 'hatch-box',
        type: 'rectangle',
        x: 380,
        y: 80,
        width: 110,
        height: 70,
        strokeColor: '#1f2937',
        backgroundColor: '#fde68a',
        fillStyle: 'hachure',
        angle: 0.4,
      },
      {
        id: 'free-1',
        type: 'freedraw',
        x: 380,
        y: 180,
        width: 80,
        height: 30,
        points: [[0, 0], [20, 14], [50, 6], [80, 28]],
        strokeColor: '#181715',
      },
    ],
  });

  const sampleGraph = {
    brief: '面向产研团队的需求迭代看板简报',
    designSystemSlug: 'vercel',
    wireframeTemplateSlug: 'wireframe-greybox',
    prototypeTemplateSlug: '',
    activeTensionId: 't1',
    tensionCards: [
      {
        id: 't1',
        title: '极简高效流',
        tagline: '少即是多',
        persona: '研发负责人',
        differentiator: '一屏闭环',
        accentHint: '#111',
        recommendedDesignSystem: 'vercel',
      },
    ],
    genuiSurfaces: [],
    screens: [],
    tweaks: { densityScale: 1, fontMood: 'design-system' as const, darkMode: false },
  };

  // 1. activeStage="sketch" strictly renders Sketch SVG even when prototype HTML exists
  const sketchMarkup = renderToStaticMarkup(
    React.createElement(ProjectThumbnailCover, {
      activeStage: 'sketch',
      html: sampleHtml,
      title: '测试项目',
      sketchSceneJson: richSketchScene,
      productGraph: sampleGraph,
    })
  );
  assert.match(sketchMarkup, /data-hidesign-thumb-kind="sketch"/);
  assert.equal(sketchMarkup.includes('<iframe'), false, 'sketch stage must never render prototype iframe');
  assert.ok(sketchMarkup.includes('透明卡片文案'), 'container-bound label must render in SVG');
  assert.ok(sketchMarkup.includes('无边框徽章'), 'borderless shape label must render in SVG');
  assert.ok(sketchMarkup.includes('深色主按钮'), 'dark CTA label must render in SVG');
  assert.ok(sketchMarkup.includes('跳转详情'), 'arrow label must render in SVG');
  assert.match(sketchMarkup, /stroke="none"/, 'borderless shape must keep stroke="none" instead of fake dark border');
  assert.match(sketchMarkup, /fill="none"/, 'transparent container must keep fill="none" instead of fake white');
  assert.match(sketchMarkup, /stroke-dasharray="2 3\.5"/, 'dotted stroke must render dotted dasharray');
  assert.match(sketchMarkup, /stroke-dasharray="6 4"/, 'dashed stroke must render dashed dasharray');
  assert.match(sketchMarkup, /<polygon\b/, 'arrowheads must render');
  assert.match(sketchMarkup, /<pattern\b[^>]*-hachure/, 'hachure pattern defs must render');
  assert.match(sketchMarkup, /transform="rotate\(/, 'rotated shapes must preserve rotation transform');
  assert.match(sketchMarkup, /<polyline\b/, 'arrows and freedraw paths must render polylines');
  assert.match(sketchMarkup, /fill="#ffffff"[^>]*><tspan[^>]*>深色主按钮/, 'dark CTA label must contrast-guard to #ffffff');
  assert.match(sketchMarkup, /fill="#242320"[^>]*><tspan[^>]*>无边框徽章/, 'borderless light pill must contrast-guard to #242320');
  assert.match(sketchMarkup, /fill="#242320"[^>]*><tspan[^>]*>NONE徽章/, 'strokeColor:NONE light pill must contrast-guard to #242320 instead of invisible fill="none"');
  assert.equal(/<text[^>]*fill="(?:none|transparent)"/i.test(sketchMarkup), false, 'sketch SVG must never emit invisible transparent/none text');
  assert.match(sketchMarkup, /data-hidesign-sketch-badge-bar="true"/, 'badge must sit in non-occluding footer bar');
  assert.ok(sketchMarkup.includes('草图 · 7 元素'));

  // Unique useId prefixes across sibling cards prevent SVG pattern/clipPath ID collisions
  const twoCardsMarkup = renderToStaticMarkup(
    React.createElement(
      'div',
      null,
      React.createElement(ProjectThumbnailCover, {
        activeStage: 'sketch',
        html: '',
        title: '卡 1',
        sketchSceneJson: richSketchScene,
      }),
      React.createElement(ProjectThumbnailCover, {
        activeStage: 'sketch',
        html: '',
        title: '卡 2',
        sketchSceneJson: richSketchScene,
      })
    )
  );
  const hachureIds = Array.from(twoCardsMarkup.matchAll(/id="([^"]+-hachure)"/g)).map((m) => m[1]);
  assert.equal(hachureIds.length, 2);
  assert.notEqual(hachureIds[0], hachureIds[1], 'sibling sketch cards must use unique SVG def IDs');

  // 2. activeStage="idea" strictly renders Idea Spec Sheet even when HTML & Sketch exist
  const ideaMarkup = renderToStaticMarkup(
    React.createElement(ProjectThumbnailCover, {
      activeStage: 'idea',
      html: sampleHtml,
      title: '想法项目',
      sketchSceneJson: richSketchScene,
      productGraph: sampleGraph,
    })
  );
  assert.match(ideaMarkup, /data-hidesign-thumb-kind="idea"/);
  assert.ok(ideaMarkup.includes('想法稿'));
  assert.ok(ideaMarkup.includes('极简高效流'));
  assert.equal(ideaMarkup.includes('<iframe'), false);

  // 3. activeStage="prototype" with tokensPending=true omits iframe to avoid double-reload; renders sandbox="allow-scripts" once ready
  const pendingProtoMarkup = renderToStaticMarkup(
    React.createElement(ProjectThumbnailCover, {
      activeStage: 'prototype',
      html: sampleHtml,
      title: '原型等待中',
      tokensPending: true,
    })
  );
  assert.match(pendingProtoMarkup, /data-hidesign-thumb-kind="prototype"/);
  assert.equal(pendingProtoMarkup.includes('<iframe'), false, 'must defer iframe mount while tokens are pending');

  const readyProtoMarkup = renderToStaticMarkup(
    React.createElement(ProjectThumbnailCover, {
      activeStage: 'prototype',
      html: sampleHtml,
      title: '原型就绪',
      tokensCss: ':root{--accent:#111;}',
      tokensPending: false,
    })
  );
  assert.match(readyProtoMarkup, /data-hidesign-thumb-kind="prototype"/);
  assert.match(readyProtoMarkup, /sandbox="allow-scripts"/);
  assert.ok(readyProtoMarkup.includes('data-hidesign-thumb-shim'));

  // 4. Empty active stage gracefully falls back to stage-aware blank (never leaks other stage's preview)
  const emptyProtoMarkup = renderToStaticMarkup(
    React.createElement(ProjectThumbnailCover, {
      activeStage: 'prototype',
      html: '',
      title: '未出原型',
      sketchSceneJson: richSketchScene,
      productGraph: sampleGraph,
    })
  );
  assert.match(emptyProtoMarkup, /data-hidesign-thumb-kind="blank"/);
  assert.match(emptyProtoMarkup, /data-hidesign-thumb-stage="prototype"/);

  // 5. Wiring contracts in EntryHomeView.tsx and OpenDesignApp.tsx
  const repoRoot = path.resolve(process.cwd());
  const [homeSrc, appSrc] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/EntryHomeView.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);
  assert.match(homeSrc, /activeStage=\{proj\.activeStage\}/);
  assert.match(homeSrc, /tokensPending=\{tokensPending\}/);
  assert.match(appSrc, /selectMissingTokenSlugs\(/);
  assert.match(appSrc, /mergeSettledDesignTokens\(/);
  assert.match(appSrc, /inFlightTokenSlugsRef/);
  assert.match(appSrc, /tokenFetchEpochRef/);
  assert.match(appSrc, /resetTokenFetchState/);
  assert.equal(appSrc.includes("projectSlugsKey.split(',')"), false, 'must not split slug keys on comma');

  // 6. Direct sketchSvgColor guard for stroke="none"/"transparent" with and without backdropShapes
  const { resolveSketchLabelColor } = await import('../apps/web/src/lib/sketchSvgColor.ts');
  const bareBorderlessItem = {
    key: 'n1',
    id: 'n1',
    kind: 'rect' as const,
    x: 0,
    y: 0,
    w: 120,
    h: 40,
    label: '标签',
    stroke: 'transparent',
    fill: 'none',
  };
  assert.equal(
    resolveSketchLabelColor(bareBorderlessItem, { stroke: 'none', fill: '#1c1b1a', fillOpacity: 1 }),
    '#ffffff',
    'stroke=none on dark fill must guard label to #ffffff'
  );
  assert.equal(
    resolveSketchLabelColor(bareBorderlessItem, { stroke: 'none', fill: '#e5e5ea', fillOpacity: 1 }),
    '#242320',
    'stroke=none on light fill must guard label to #242320'
  );
  assert.equal(
    resolveSketchLabelColor(bareBorderlessItem, { stroke: 'transparent', fill: 'none' }),
    '#242320',
    'transparent label without backdropShapes must fall back to readable dark ink instead of invisible transparent'
  );
});
