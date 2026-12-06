import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildDesignSystemPromptContext,
  distillDesignMdForPrompt,
  distillTokensCssForPrompt,
  loadAssetCatalog,
  loadCraftGuide,
  loadDesignSystemBundle,
  loadStageSkillPrompt,
  loadTemplateGuide,
} from '../packages/agent-core/src/assetsLoader.ts';
import {
  buildPrototypeStageSystemRules,
  countSketchScreenFrames,
} from '../packages/agent-core/src/orchestrator.ts';
import { resolveInitialPrototypeViewport } from '../packages/shared/src/index.ts';
import * as projectRepo from '../packages/db/src/repository.ts';
import {
  createNewProject,
  deleteProject,
  listProjects,
} from '../packages/db/src/repository.ts';

const RETIRED_PROTOTYPE_TEMPLATES = [
  'saas-landing',
  'dashboard',
  'pricing-page',
  'mobile-app',
  'web-prototype-taste-editorial',
  'web-prototype-taste-soft',
  'web-prototype-taste-brutalist',
] as const;

test('P0.1 & P2.6: web-prototype template guide is domain-neutral, complete under 3500 chars, and 7 unused upstream templates are decommissioned', async () => {
  const repoRoot = process.cwd();
  const rawSkill = await fs.readFile(path.join(repoRoot, 'assets/templates/web-prototype/SKILL.md'), 'utf8');
  const guide = await loadTemplateGuide('web-prototype');

  assert.ok(rawSkill.length < 3500, `raw web-prototype SKILL.md (${rawSkill.length} chars) must stay under 3500 chars`);
  assert.ok(guide.startsWith('# Web Prototype Engineering Contract'));
  assert.ok(guide.length > 800, 'web-prototype guide must carry substantive engineering guidance');
  assert.ok(
    guide.length < 3500,
    `web-prototype guide (${guide.length} chars) must stay under 3500 chars so loadTemplateGuide never truncates mid-word`
  );
  assert.equal(await loadTemplateGuide('  WEB-PROTOTYPE  '), guide, 'trimmed/uppercase web-prototype slug should resolve cleanly');

  // Must not retain upstream marketing-rhythm bias, forced serif, .ph-img, or missing local file paths
  for (const banned of [
    /1 hero\s*(?:→|->)\s*3 features/i,
    /Marketing\s*\/\s*editorial/i,
    /Docs index/i,
    /Display font is serif/i,
    /Iowan Old Style/i,
    /\.ph-img\b/i,
    /assets\/template\.html/i,
    /references\/layouts\.md/i,
    /references\/checklist\.md/i,
  ]) {
    assert.equal(banned.test(guide), false, `web-prototype SKILL.md must not match ${banned}`);
  }

  // Only SKILL.md should remain in assets/templates/web-prototype/
  const webProtoEntries = await fs.readdir(path.join(repoRoot, 'assets/templates/web-prototype'));
  assert.deepEqual(webProtoEntries, ['SKILL.md']);

  // Catalog must only contain the 3 pure wireframe styles + web-prototype (fileCount: 1)
  const catalog = await loadAssetCatalog('ws-template-audit');
  const protoTemplates = catalog.templates.filter((t) => t.stage === 'prototype');
  assert.deepEqual(
    protoTemplates.map((t) => ({ id: t.id, fileCount: t.fileCount })),
    [{ id: 'web-prototype', fileCount: 1 }]
  );

  // Decommissioned template directories must not exist on disk or in extract-open-design-assets.mjs
  const templatesDirEntries = await fs.readdir(path.join(repoRoot, 'assets/templates'));
  const extractScript = await fs.readFile(
    path.join(repoRoot, 'scripts/extract-open-design-assets.mjs'),
    'utf8'
  );
  for (const retired of RETIRED_PROTOTYPE_TEMPLATES) {
    assert.equal(
      templatesDirEntries.includes(retired),
      false,
      `retired template directory "${retired}" must be removed from assets/templates/`
    );
    assert.equal(
      catalog.templates.some((t) => t.id === retired),
      false,
      `retired template "${retired}" must be removed from assets/catalog.json`
    );
    assert.equal(
      extractScript.includes(`'${retired}'`),
      false,
      `retired template "${retired}" must be removed from scripts/extract-open-design-assets.mjs`
    );

    // Historical project backward-compat: retired prototype slugs fall back cleanly to web-prototype
    const fallbackGuide = await loadTemplateGuide(retired);
    assert.equal(fallbackGuide, guide, `retired slug "${retired}" must compat-fallback to web-prototype`);
  }
});

test('P0.2: buildPrototypeStageSystemRules is domain-neutral, device/layout-aware, and wired with UI viewport & skip-sketch prompt', async () => {
  const autoRules = buildPrototypeStageSystemRules({
    wireframeTemplateSlug: 'wireframe-sketch',
    wireframeConfig: { device: 'auto', layout: 'auto' },
    hasExistingPrototype: false,
  });

  // Explicit domain neutrality & capability-driven rules present
  assert.match(autoRules, /100% DOMAIN-DRIVEN CONTENT \(NO TEMPLATE BIAS\)/);
  assert.match(autoRules, /CAPABILITY-DRIVEN DATA & INTERACTIVITY/);

  // Hardcoded podcast checklist, SaaS/commerce/booking recipe, and fixed 8-12 quota must be gone
  for (const banned of [
    /±15s/,
    /Web Audio API/i,
    /show-notes/i,
    /0\.8x\/1x\/1\.25x/i,
    /For dashboards\/SaaS\/commerce\/booking apps/i,
    /Populate 8–12 authentic domain items/i,
  ]) {
    assert.equal(banned.test(autoRules), false, `Stage 3 rules must not contain hardcoded recipe: ${banned}`);
  }

  // Mobile target device: enforces mobile-first, >=44px touch targets, and forbids fake phone bezel inside HTML
  const mobileRules = buildPrototypeStageSystemRules({
    wireframeTemplateSlug: 'wireframe-sketch',
    wireframeConfig: { device: 'mobile', layout: 'multi-flow' },
    hasExistingPrototype: false,
  });
  assert.match(mobileRules, /TARGET DEVICE = MOBILE \(strict\)/);
  assert.match(mobileRules, /≥44px/);
  assert.match(mobileRules, /NEVER draw a fake phone bezel/i);
  assert.match(mobileRules, /PAGE ARCHITECTURE = MULTI-SCREEN FLOW/);
  assert.match(mobileRules, /data-nav-target="<file>\.html"/);

  // Legacy wireframe-mobile-flow compat maps cleanly into mobile + multi-flow for Stage 3 too
  const legacyMobileRules = buildPrototypeStageSystemRules({
    wireframeTemplateSlug: 'wireframe-mobile-flow',
    hasExistingPrototype: false,
  });
  assert.match(legacyMobileRules, /TARGET DEVICE = MOBILE \(strict\)/);
  assert.match(legacyMobileRules, /PAGE ARCHITECTURE = MULTI-SCREEN FLOW/);

  // Multi-screen sketch detection carries forward unless sketch is stale
  const multiScreenScene = JSON.stringify({
    elements: [
      { id: 'f1', type: 'rectangle', x: 40, y: 40, width: 320, height: 640 },
      { id: 'c1', type: 'rectangle', x: 60, y: 100, width: 280, height: 280 }, // nested inside f1
      { id: 'f2', type: 'rectangle', x: 480, y: 40, width: 320, height: 640 },
      { id: 'f3', type: 'rectangle', x: 920, y: 40, width: 320, height: 640 },
    ],
  });
  assert.equal(countSketchScreenFrames(multiScreenScene), 3);
  assert.equal(countSketchScreenFrames(''), 0);
  assert.equal(countSketchScreenFrames('not-json'), 0);

  // Single-screen wireframe-annotated (1 UI screen + 1 paired SPEC panel + 1 sticky note) must count as 1 screen, not 2+
  const annotatedSingleScreenScene = JSON.stringify({
    elements: [
      { id: 'screen-1', type: 'rectangle', x: 40, y: 40, width: 760, height: 680, backgroundColor: '#ffffff' },
      { id: 'spec-box', type: 'rectangle', x: 836, y: 40, width: 340, height: 680, backgroundColor: '#ffffff' },
      { id: 'spec-title', type: 'text', x: 856, y: 56, text: '标注说明 SPEC' },
      { id: 'sticky-1', type: 'rectangle', x: 1220, y: 80, width: 240, height: 280, backgroundColor: '#fff19a', label: { text: '交互备注' } },
    ],
  });
  assert.equal(
    countSketchScreenFrames(annotatedSingleScreenScene),
    1,
    'SPEC panel and sticky notes must not be counted as extra product screens'
  );
  const annotatedSingleRules = buildPrototypeStageSystemRules({
    wireframeTemplateSlug: 'wireframe-annotated',
    wireframeConfig: { device: 'desktop', layout: 'single' },
    sketchScreenCount: countSketchScreenFrames(annotatedSingleScreenScene),
    hasSketch: true,
    sketchIsStale: false,
    hasExistingPrototype: false,
  });
  assert.match(annotatedSingleRules, /PAGE ARCHITECTURE = SINGLE SCREEN FOCUS/);

  // Native Excalidraw frame elements & negative drag widths/heights are counted accurately
  const nativeFramesScene = JSON.stringify({
    elements: [
      { id: 'nf1', type: 'frame', x: 40, y: 40, width: 390, height: 700, name: '01 首页' },
      { id: 'nf2', type: 'rectangle', x: 900, y: 740, width: -390, height: -700, backgroundColor: '#ffffff' },
    ],
  });
  assert.equal(countSketchScreenFrames(nativeFramesScene), 2);

  const fromMultiSketch = buildPrototypeStageSystemRules({
    wireframeTemplateSlug: 'wireframe-greybox',
    wireframeConfig: { device: 'desktop', layout: 'auto' },
    sketchScreenCount: 3,
    hasSketch: true,
    sketchIsStale: false,
    hasExistingPrototype: false,
  });
  assert.match(fromMultiSketch, /Sketch has 3 screens/);

  const staleMultiSketch = buildPrototypeStageSystemRules({
    wireframeTemplateSlug: 'wireframe-greybox',
    wireframeConfig: { device: 'desktop', layout: 'auto' },
    sketchScreenCount: 3,
    hasSketch: true,
    sketchIsStale: true,
    hasExistingPrototype: false,
  });
  assert.equal(staleMultiSketch.includes('Sketch has 3 screens'), false, 'stale sketch screen count must be ignored');
  assert.match(staleMultiSketch, /PAGE ARCHITECTURE = ADAPTIVE/);

  // Viewport resolution helper maps mobile & legacy mobile-flow -> mobile, desktop/auto -> desktop
  assert.equal(resolveInitialPrototypeViewport('wireframe-sketch', { device: 'mobile' }), 'mobile');
  assert.equal(resolveInitialPrototypeViewport('wireframe-mobile-flow', undefined), 'mobile');
  assert.equal(resolveInitialPrototypeViewport('wireframe-sketch', { device: 'desktop' }), 'desktop');
  assert.equal(resolveInitialPrototypeViewport('wireframe-sketch', { device: 'auto' }), 'desktop');
  assert.equal(resolveInitialPrototypeViewport(undefined, undefined), 'desktop');

  // Source wiring checks: write_html neutral path, ProjectRightWorkspace viewport sync, OpenDesignApp multi-page freedom
  const repoRoot = process.cwd();
  const [orchSrc, rightWsSrc, appSrc] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'packages/agent-core/src/orchestrator.ts'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);
  assert.equal(orchSrc.includes('booking.html'), false, 'write_html tool description must not hardcode booking.html');
  assert.match(orchSrc, /Target screen path e\.g\. index\.html or detail\.html/);
  assert.match(orchSrc, /loadStageSkillPrompt\(stage,\s*\{\s*hasExistingPrototype:\s*!isBlankProject\s*\}\)/);
  assert.match(rightWsSrc, /resolveInitialPrototypeViewport\(/);
  assert.match(rightWsSrc, /prevWireframeDeviceRef/);
  assert.equal(
    appSrc.includes('HTML5 原型（index.html）'),
    false,
    'skip-sketch prototype prompt must not hardcode single-file (index.html) constraint'
  );
});

test('P1.3: section-aware DESIGN.md & tokens.css distillation + Visual Grammar Only firewall preserve core tokens across all 35 built-in design systems', async () => {
  const catalog = await loadAssetCatalog('ws-ds-distill-verify');
  const builtIns = catalog.designSystems.filter((d) => !d.isCustom);
  assert.equal(builtIns.length, 35, 'expected all 35 built-in design systems');

  for (const ds of builtIns) {
    const bundle = await loadDesignSystemBundle(ds.slug);
    const dMd = distillDesignMdForPrompt(bundle.designMd, 4600);
    const dCss = distillTokensCssForPrompt(bundle.tokensCss, 2800);
    const ctx = buildDesignSystemPromptContext({
      slug: ds.slug,
      designMd: bundle.designMd,
      tokensCss: bundle.tokensCss,
      stage: 'prototype',
    });

    assert.ok(dMd.length > 400 && dMd.length <= 4600, `${ds.slug} distilled DESIGN.md out of bounds (${dMd.length})`);
    assert.match(dMd, /color|palette|色彩|配色/i, `${ds.slug} must preserve Color Palette section`);
    assert.match(dMd, /typography|font|字体|排版/i, `${ds.slug} must preserve Typography section`);
    assert.match(dMd, /component|button|card|组件/i, `${ds.slug} must preserve Component section`);
    assert.match(
      dMd,
      /depth|elevation|spacing|radius|layout|shadow|ring/i,
      `${ds.slug} must preserve Layout/Radius/Elevation section`
    );
    // Never end with a dangling heading or broken table separator, and never leave unclosed ``` fences
    const lastLine = dMd.trim().split('\n').pop()?.trim() || '';
    assert.equal(/^#{1,6}\s+/.test(lastLine), false, `${ds.slug} must not end on an orphan heading`);
    assert.equal(/^\|[\s:|-]+\|$/.test(lastLine), false, `${ds.slug} must not end on a table divider`);
    const protoFences = (dMd.match(/^```/gm) || []).length;
    assert.equal(protoFences % 2, 0, `${ds.slug} prototype DESIGN.md must have balanced code fences (got ${protoFences})`);

    // Tighter stage budgets (Idea 1600 / Sketch 700) must also keep core sections & balanced fences
    for (const budget of [1600, 700]) {
      const compact = distillDesignMdForPrompt(bundle.designMd, budget);
      assert.ok(compact.length > 0 && compact.length <= budget, `${ds.slug} (${budget}) out of bounds (${compact.length})`);
      const compactFences = (compact.match(/^```/gm) || []).length;
      assert.equal(compactFences % 2, 0, `${ds.slug} (${budget}) must have balanced code fences`);
      const h2s = compact.split('\n').filter((l) => l.startsWith('## '));
      assert.ok(
        h2s.some((h) => /visual|atmosphere|overview/i.test(h)),
        `${ds.slug} (${budget}) must preserve Visual Theme / Atmosphere section`
      );
      assert.ok(
        h2s.some((h) => /color|palette/i.test(h)),
        `${ds.slug} (${budget}) must preserve Color Palette section`
      );
      if (budget >= 1600) {
        assert.ok(
          h2s.some((h) => /typography|font/i.test(h)),
          `${ds.slug} (${budget}) must preserve Typography section`
        );
        assert.ok(
          h2s.some((h) => /component/i.test(h)),
          `${ds.slug} (${budget}) must preserve Components section`
        );
      }
    }

    assert.ok(dCss.length > 200 && dCss.length <= 2800, `${ds.slug} distilled tokens.css out of bounds (${dCss.length})`);
    assert.match(dCss, /:root\s*\{/, `${ds.slug} must preserve :root block (fixes comment-heavy systems like airtable/framer)`);
    assert.match(dCss, /--bg:\s+/, `${ds.slug} must preserve --bg with clean spacing`);
    assert.match(dCss, /--accent:\s+/, `${ds.slug} must preserve --accent with clean spacing`);
    assert.match(dCss, /--font-display:\s+/, `${ds.slug} must preserve --font-display`);
    // Balanced CSS braces
    const opens = (dCss.match(/\{/g) || []).length;
    const closes = (dCss.match(/\}/g) || []).length;
    assert.equal(opens, closes, `${ds.slug} distilled tokens.css must have balanced braces`);

    // Prototype context includes the Visual Grammar Only firewall & CJK override
    assert.match(ctx, /DESIGN SYSTEM FIREWALL — VISUAL GRAMMAR ONLY/);
    assert.match(ctx, /NEVER copy or import the reference brand's product domain/i);
    assert.match(ctx, /CJK TYPOGRAPHY PRECEDENCE/);
  }

  // Edge cases: empty inputs, custom Chinese DESIGN.md, and oversized/boundary CSS truncation with balanced braces & zero empty blocks
  assert.equal(distillDesignMdForPrompt(''), '');
  assert.equal(distillTokensCssForPrompt(''), '');
  const customZhMd = '# 墨竹规范\n\n## 色彩系统\n- 主背景 `#f7f5ef`\n\n## 字体排版\n- 标题 1.35 行高';
  assert.equal(distillDesignMdForPrompt(customZhMd, 4600), customZhMd);

  const boundaryCss = 'a-selector-name-12 {\n  --a: 1;\n}';
  const boundaryTrimmed = distillTokensCssForPrompt(boundaryCss, 20);
  assert.ok(boundaryTrimmed.length <= 20, `distillTokensCssForPrompt must never exceed maxChars (got ${boundaryTrimmed.length})`);
  assert.equal(boundaryTrimmed.includes('{\n}'), false, 'must not emit empty CSS block');

  const secondBlockCss = ':root {\n  --bg:    #fff;\n}\n[data-theme="dark"] {\n  --bg: #000;\n  --fg: #fff;\n}';
  const secondTrimmed = distillTokensCssForPrompt(secondBlockCss, 47);
  assert.equal(secondTrimmed, ':root {\n  --bg: #fff;\n}');

  const hugeCss = `:root {\n${Array.from({ length: 120 }, (_, i) => `  --tok-${i}: #${String(i).padStart(6, '0')};`).join('\n')}\n}`;
  const trimmedCss = distillTokensCssForPrompt(hugeCss, 600);
  assert.ok(trimmedCss.length <= 600);
  assert.equal((trimmedCss.match(/\{/g) || []).length, (trimmedCss.match(/\}/g) || []).length);
});

test('P1.4: Stage 3 skill loading avoids mid-word truncation, gates polish skill on existing screens, and craft guides remove stale assumptions', async () => {
  // Blank first-turn prototype generation omits impeccable-design-polish
  const blankProtoSkills = await loadStageSkillPrompt('prototype', { hasExistingPrototype: false });
  assert.match(blankProtoSkills, /### Skill: frontend-design/);
  assert.equal(
    blankProtoSkills.includes('Skill: impeccable-design-polish'),
    false,
    'blank first-turn prototype generation must NOT inject post-generation polish skill'
  );
  // frontend-design must deliver complete steps 1-6 + integration with zero mid-word truncation
  assert.match(blankProtoSkills, /5\.\s+\*\*Refine visual craft\.\*\*/);
  assert.match(blankProtoSkills, /6\.\s+\*\*Self-review before final delivery|6\.\s+\*\*Self-review before finishing\.\*\*/);
  assert.match(blankProtoSkills, /## HiDesign Integration/);
  assert.equal(blankProtoSkills.includes('create a ba\n'), false);
  assert.equal(/## Source\b|## License\b/i.test(blankProtoSkills), false, 'metadata Source/License sections should be stripped');

  // Existing prototype refinement injects BOTH frontend-design and cleaned impeccable-design-polish
  const existingProtoSkills = await loadStageSkillPrompt('prototype', { hasExistingPrototype: true });
  assert.match(existingProtoSkills, /### Skill: frontend-design/);
  assert.match(existingProtoSkills, /### Skill: impeccable-design-polish/);
  for (const nonexistent of [
    /design-taste-frontend/i,
    /gpt-taste/i,
    /emilkowalski-motion/i,
    /\bGSAP\b/,
    /## Best Pairings/i,
  ]) {
    assert.equal(
      nonexistent.test(existingProtoSkills),
      false,
      `impeccable-design-polish must not reference nonexistent external skill: ${nonexistent}`
    );
  }

  // Craft guides cleanup verification
  const craft = await loadCraftGuide('prototype');
  assert.equal(/when the seed binds a serif/i.test(craft), false, 'anti-ai-slop must not assume a serif seed');
  assert.match(craft, /marketing\/landing\s+pages only/i, 'Hero->Features->Pricing->FAQ->CTA must be scoped to marketing/landing pages');
  assert.equal(/deck's first slide|cover headline/i.test(craft), false, 'typography.md must remove slide-deck cover phrasing');
  assert.match(craft, /Latin only;\s*`0` for CJK/, 'Letter-spacing table must clarify Latin only; 0 for CJK');
});

test('P2.6: default blank workspace starts empty, keeps claude default, never resurrects deleted projects, and removes built-in sample projects', async () => {
  const prevDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-blank-ws-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    // 1. Fresh default & tenant workspaces start 100% empty (zero auto-seeding)
    assert.deepEqual(await listProjects('ws-demo'), []);
    assert.deepEqual(await listProjects('ws-brand-new'), []);

    // 2. New blank projects still default to 'claude' (Preference #1), including whitespace designSystemSlug
    const blank = await createNewProject('烘焙预约工具', '社区手工烘焙店当日出炉预约', {
      workspaceId: 'ws-brand-new',
      designSystemSlug: '   ',
    });
    assert.equal(blank.productGraph.designSystemSlug, 'claude');
    assert.equal(blank.activeStage, 'idea');
    assert.equal(Object.keys(blank.files).length, 0);

    // 3. Deleting the last project leaves workspace permanently empty (zero resurrection)
    assert.equal(await deleteProject(blank.id, 'ws-brand-new'), true);
    assert.deepEqual(await listProjects('ws-brand-new'), []);
    assert.deepEqual(await listProjects('ws-brand-new'), []);

    // 4. Built-in sample project exports & blueprints are completely removed
    assert.equal('listSampleProjects' in projectRepo, false);
    assert.equal('createSampleProject' in projectRepo, false);
    assert.equal('SAMPLE_PROJECT_CATALOG' in projectRepo, false);

    // 4b. Direct runtime execution of /api/projects (GET/POST) and /api/projects/[id] (DELETE)
    const projectsRoute = await import('../apps/web/app/api/projects/route.ts');
    const projectByIdRoute = await import('../apps/web/app/api/projects/[id]/route.ts');

    const emptyGetRes = await projectsRoute.GET(new Request('http://localhost:3000/api/projects'));
    assert.equal(emptyGetRes.status, 200);
    const emptyGetJson = (await emptyGetRes.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(emptyGetJson), ['projects'], 'GET /api/projects must return { projects } without samples');
    assert.deepEqual(emptyGetJson.projects, []);

    // Malformed JSON and non-object bodies return 400 (never 500)
    const malformedRes = await projectsRoute.POST(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-valid-json',
      })
    );
    assert.equal(malformedRes.status, 400);

    const nullBodyRes = await projectsRoute.POST(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'null',
      })
    );
    assert.equal(nullBodyRes.status, 400);

    const arrayBodyRes = await projectsRoute.POST(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '[]',
      })
    );
    assert.equal(arrayBodyRes.status, 400);

    // Valid POST with whitespace designSystemSlug & invalid stage falls back safely to claude + idea
    const createRes = await projectsRoute.POST(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '旅行行程规划',
          brief: '个人旅行清单与行程时间线工具',
          designSystemSlug: '   ',
          stage: 'invalid-stage',
        }),
      })
    );
    assert.equal(createRes.status, 201);
    const createJson = (await createRes.json()) as { project: typeof blank };
    assert.equal(createJson.project.name, '旅行行程规划');
    assert.equal(createJson.project.productGraph.designSystemSlug, 'claude');
    assert.equal(createJson.project.activeStage, 'idea');
    assert.equal(Object.keys(createJson.project.files).length, 0);

    // Non-string fields never throw 500
    const nonStringRes = await projectsRoute.POST(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 12345, brief: { bad: true }, designSystemSlug: 42 }),
      })
    );
    assert.equal(nonStringRes.status, 201);
    const nonStringJson = (await nonStringRes.json()) as { project: typeof blank };
    assert.equal(nonStringJson.project.productGraph.designSystemSlug, 'claude');

    // Deleting both created projects leaves GET /api/projects permanently empty (zero resurrection)
    for (const id of [createJson.project.id, nonStringJson.project.id]) {
      const delRes = await projectByIdRoute.DELETE(
        new Request(`http://localhost:3000/api/projects/${id}`, { method: 'DELETE' }),
        { params: Promise.resolve({ id }) }
      );
      assert.equal(delRes.status, 200);
    }
    const postDeleteGetRes = await projectsRoute.GET(new Request('http://localhost:3000/api/projects'));
    assert.equal(postDeleteGetRes.status, 200);
    assert.deepEqual(await postDeleteGetRes.json(), { projects: [] });

    // 5. Frontend, API, DB & shared wiring invariants (blank workspace, claude default, zero sample-project remnants)
    const repoRoot = process.cwd();
    const [homeSrc, routeSrc, appSrc, repoSrc, sharedSrc] = await Promise.all([
      fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/EntryHomeView.tsx'), 'utf8'),
      fs.readFile(path.join(repoRoot, 'apps/web/app/api/projects/route.ts'), 'utf8'),
      fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
      fs.readFile(path.join(repoRoot, 'packages/db/src/repository.ts'), 'utf8'),
      fs.readFile(path.join(repoRoot, 'packages/shared/src/index.ts'), 'utf8'),
    ]);
    assert.match(homeSrc, /selectedDesignSystemSlug \|\| 'claude'/);
    assert.match(appSrc, /useState<string>\('claude'\)/);

    for (const banned of [
      /data-hidesign-sample-projects/,
      /onOpenSampleProject/,
      /openingSampleId/,
      /sampleProjects/,
      /SampleProjectCatalogItem/,
      /按需打开示例项目/,
      /按需点开/,
      /示例项目/,
      /打开示例/,
    ]) {
      assert.equal(banned.test(homeSrc), false, `EntryHomeView.tsx must not match ${banned}`);
    }

    for (const banned of [
      /handleOpenSampleProject/,
      /onOpenSampleProject/,
      /openingSampleId/,
      /sampleProjects/,
      /SampleProjectCatalogItem/,
      /示例项目/,
    ]) {
      assert.equal(banned.test(appSrc), false, `OpenDesignApp.tsx must not match ${banned}`);
    }

    for (const banned of [/listSampleProjects/, /createSampleProject/, /sampleId/, /\bsamples\b/]) {
      assert.equal(banned.test(routeSrc), false, `/api/projects/route.ts must not match ${banned}`);
    }

    for (const banned of [
      /SAMPLE_PROJECT_BLUEPRINTS/,
      /SAMPLE_PROJECT_CATALOG/,
      /listSampleProjects/,
      /createSampleProject/,
      /sample-issue-workspace/,
      /sample-editorial-journal/,
      /sample-mobile-habit/,
      /buildIssueWorkspaceHtml/,
      /buildEditorialJournalHtml/,
      /buildMobileHabitHtml/,
      /林间迭代/,
      /声波周刊/,
      /微光日迹/,
    ]) {
      assert.equal(banned.test(repoSrc), false, `repository.ts must not match ${banned}`);
    }

    assert.equal(/SampleProjectCatalogItem/.test(sharedSrc), false);

    // 6. Rendered EntryHomeView DOM check across empty & non-empty workspaces in both 'home' and 'projects' sections
    const React = (await import('react')).default;
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { EntryHomeView } = await import('../apps/web/src/components/od/EntryHomeView.tsx');
    const baseHomeProps = {
      railOpen: false,
      catalog: {
        extractedAt: '2026-01-01T00:00:00.000Z',
        upstream: 'test',
        license: 'Apache-2.0',
        designSystems: [],
        templates: [],
        skills: [],
      },
      tokensBySlug: {},
      isLiveModel: false,
      modelLabel: '',
      creating: false,
      onChangeSection: () => {},
      onOpenProject: () => {},
      onRenameProject: async () => {},
      onDuplicateProject: async () => {},
      onDeleteProject: async () => {},
      onCreateFromHero: async () => {},
      onPreviewDesignSystem: () => {},
      onOpenCreateDesignSystem: () => {},
      onOpenModelSettings: () => {},
    };

    const renderedCases = [
      {
        label: 'home-empty',
        html: renderToStaticMarkup(
          React.createElement(EntryHomeView, { ...baseHomeProps, railOpen: true, section: 'home', projects: [] })
        ),
        mustContain: ['当前工作区为空', '暂无项目'],
      },
      {
        label: 'home-with-project',
        html: renderToStaticMarkup(
          React.createElement(EntryHomeView, { ...baseHomeProps, section: 'home', projects: [blank] })
        ),
        mustContain: [blank.name],
      },
      {
        label: 'projects-empty',
        html: renderToStaticMarkup(
          React.createElement(EntryHomeView, { ...baseHomeProps, section: 'projects', projects: [] })
        ),
        mustContain: ['暂无项目', '去新建项目'],
      },
      {
        label: 'projects-with-project',
        html: renderToStaticMarkup(
          React.createElement(EntryHomeView, { ...baseHomeProps, section: 'projects', projects: [blank] })
        ),
        mustContain: [blank.name],
      },
    ];

    for (const { label, html, mustContain } of renderedCases) {
      for (const expected of mustContain) {
        assert.equal(html.includes(expected), true, `${label} must render "${expected}"`);
      }
      for (const forbidden of [
        'data-hidesign-sample-projects',
        '按需打开示例项目',
        '按需点开',
        '示例项目',
        '打开示例',
        '林间迭代',
        '声波周刊',
        '微光日迹',
      ]) {
        assert.equal(html.includes(forbidden), false, `${label} must not render "${forbidden}"`);
      }
    }
  } finally {
    if (prevDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
