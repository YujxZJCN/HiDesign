import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  computeContrastOnColor,
  createCustomDesignSystem,
  isDarkHexColor,
  loadAssetCatalog,
  loadDesignSystemBundle,
  resolveValidDesignSystemSlug,
  sanitizeCssColor,
  sanitizeCssFontStack,
  updateCustomDesignSystem,
} from '../packages/agent-core/src/assetsLoader.ts';
import {
  executeCreateDesignSystemTool,
  executeUpdateDesignSystemTool,
  getAllowedToolsForStage,
  normalizeDesignSystemStyleMood,
  streamCloudDesignAgent,
} from '../packages/agent-core/src/orchestrator.ts';
import {
  resetAgentRunManagerForTests,
  startAgentRun,
  subscribeToAgentRun,
} from '../packages/agent-core/src/runManager.ts';
import { createAgentRunSseResponse } from '../apps/web/src/lib/agentSseResponse.ts';
import { buildReactTailwindComponent } from '../apps/web/src/lib/exporters.ts';
import { buildPublicShareResponseData } from '../apps/web/src/lib/publicShare.ts';
import {
  CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL,
  findDesignSystemBySlug,
  formatDesignSystemCommandHint,
  formatDesignSystemCompactLabel,
  formatDesignSystemDocLabel,
  formatDesignSystemFullName,
  formatDesignSystemSelectOptionLabel,
  getDesignSystemCommandSearchText,
  isCustomDesignSystemItem,
  isCustomDesignSystemSlug,
  matchesDesignSystemCatalogSearch,
  matchesProjectDesignSystemSearch,
} from '../apps/web/src/lib/designSystemDisplay.ts';
import {
  mergeAgentResultIntoLatestProject,
  STAGE_META,
  type AgentStreamEvent,
  type AssetCatalog,
  type DesignSystemCatalogItem,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';

function makeIdeaProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: 'proj-idea-ds-test',
    workspaceId: 'ws-idea-ds-alpha',
    name: '极简音乐播放器',
    slug: 'minimal-player',
    activeStage: 'idea',
    activeScreenFilePath: 'index.html',
    shareSlug: 'minimal-player-share',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '做一个面向备考人群的极简音频播放器，打开即播。',
      activeTensionId: 'dir-1',
      tensionCards: [
        {
          id: 'dir-1',
          title: '极简 · 专心听一首',
          tagline: '封面、歌名、播放键三段首屏',
          persona: '备考学生',
          differentiator: '去除社交与推荐干扰',
          accentHint: '#315B47',
          recommendedDesignSystem: 'claude',
        },
      ],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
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
    ...overrides,
  };
}

test('CSS color/font sanitizers and WCAG contrast helpers guard against injection and compute readable pairs', () => {
  assert.equal(sanitizeCssColor('#315B47', '#000000'), '#315B47');
  assert.equal(sanitizeCssColor('#fff', '#000000'), '#fff');
  assert.equal(sanitizeCssColor('rgba(36, 38, 34, 0.1)', '#000000'), 'rgba(36, 38, 34, 0.1)');
  assert.equal(sanitizeCssColor('暖白 #F7F6F2', '#ffffff'), '#F7F6F2');
  assert.equal(sanitizeCssColor('暖白#F7F6F2', '#ffffff'), '#F7F6F2');
  assert.equal(sanitizeCssColor('#315B47（墨绿）', '#141413'), '#315B47');
  assert.equal(sanitizeCssColor('`#315B47`', '#141413'), '#315B47');
  assert.equal(sanitizeCssColor('#F7F6F2、#FFFFFF', '#000000'), '#F7F6F2');
  assert.equal(sanitizeCssColor('墨绿 #315B47 用于主按钮', '#141413'), '#315B47');
  assert.equal(sanitizeCssColor('foo#abc', '#141413'), '#141413');
  assert.equal(sanitizeCssColor('#1234567', '#141413'), '#141413');

  // CSS / HTML breakout payloads must fall back safely
  assert.equal(
    sanitizeCssColor('#fff; } body { background: url(https://evil.test); }', '#ffffff'),
    '#ffffff'
  );
  assert.equal(
    sanitizeCssColor('</style><script>alert(1)</script>', '#141413'),
    '#141413'
  );
  assert.equal(sanitizeCssColor('   ', '#123456'), '#123456');

  assert.equal(
    sanitizeCssFontStack('"PingFang SC", "Noto Sans SC", sans-serif', 'system-ui'),
    '"PingFang SC", "Noto Sans SC", sans-serif'
  );
  assert.equal(
    sanitizeCssFontStack('`"PingFang SC", sans-serif`', 'system-ui'),
    '"PingFang SC", sans-serif'
  );
  assert.equal(
    sanitizeCssFontStack('sans-serif; }</style><script>alert(1)</script>', 'system-ui'),
    'system-ui'
  );
  assert.equal(sanitizeCssFontStack('url(javascript:alert(1))', 'system-ui'), 'system-ui');

  assert.equal(computeContrastOnColor('#315B47'), '#ffffff');
  assert.equal(computeContrastOnColor('#141413'), '#ffffff');
  assert.equal(computeContrastOnColor('#F5D565'), '#111111');
  assert.equal(computeContrastOnColor('#F7F6F2'), '#111111');
  assert.equal(computeContrastOnColor('#F97316'), '#111111');
  assert.equal(computeContrastOnColor('rgb(247, 246, 242)'), '#111111');

  assert.equal(isDarkHexColor('#121417'), true);
  assert.equal(isDarkHexColor('#F7F6F2'), false);
  assert.equal(isDarkHexColor('rgb(18, 20, 23)'), true);
  assert.equal(normalizeDesignSystemStyleMood('warm'), 'soft');
  assert.equal(normalizeDesignSystemStyleMood('noir-night'), 'dark');
  assert.equal(normalizeDesignSystemStyleMood('editorial'), 'editorial');
});

test('Idea stage create_design_system & update_design_system persist custom specs, emit live catalog updates, and enforce tenant & built-in guards', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-idea-ds-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    const baseProject = makeIdeaProject();
    const project: ProjectRecord = JSON.parse(JSON.stringify(baseProject));
    const events: AgentStreamEvent[] = [];
    const actionsTaken: string[] = [];
    let latestCatalog: AssetCatalog | null = null;
    const createdItems: DesignSystemCatalogItem[] = [];

    // 1. Create "暖白与墨绿" directly from Stage 1 chat tool and auto-apply to project
    const createRes = await executeCreateDesignSystemTool(
      project,
      {
        name: '暖白与墨绿',
        slugHint: 'warm-ivory-forest',
        category: '音频极简',
        description: '暖白纸感底色与墨绿主操作色，首屏克制聚焦封面、歌名与播放键。',
        styleMood: 'minimal',
        bgColor: '暖白 #F7F6F2',
        inkColor: '#242622',
        accentColor: '#315B47',
        radiusPx: 12,
        designMd: `# 暖白与墨绿\n\n- 画布 \`--bg\`: \`#F7F6F2\`\n- 主文字 \`--fg\`: \`#242622\`\n- 强调色 \`--accent\`: \`#315B47\`\n- 封面圆角 \`12px\`，时间数字使用 \`tabular-nums\`。`,
        applyToProject: true,
      },
      {
        emit: (ev) => events.push(ev),
        actionsTaken,
        onCatalogUpdated: (cat, item) => {
          latestCatalog = cat;
          createdItems.push(item);
        },
      }
    );

    assert.equal(createRes.ok, true);
    if (!createRes.ok) throw new Error('expected ok');
    assert.ok(createRes.slug.startsWith('custom-warm-ivory-forest-'));
    assert.equal(createRes.appliedToProject, true);
    assert.equal(project.productGraph.designSystemSlug, createRes.slug);
    assert.equal(project.productGraph.tweaks.fontMood, 'design-system');
    assert.equal(project.productGraph.tweaks.darkMode, false);

    // Must emit catalog_update BEFORE project_update so UI already has the item when slug switches
    const catEvIdx = events.findIndex((e) => e.type === 'catalog_update');
    const projEvIdx = events.findIndex((e) => e.type === 'project_update');
    assert.ok(catEvIdx >= 0, 'must emit catalog_update');
    assert.ok(projEvIdx > catEvIdx, 'must emit project_update after catalog_update');
    assert.ok(latestCatalog && latestCatalog.designSystems[0]?.slug === createRes.slug);
    assert.equal(latestCatalog.designSystems[0]?.isCustom, true);

    // Persisted bundle must have exact tokens, DESIGN.md, and clean HTML specimen
    const bundle = await loadDesignSystemBundle(createRes.slug);
    assert.equal(bundle.isCustom, true);
    assert.match(bundle.designMd, /暖白与墨绿/);
    assert.match(bundle.tokensCss, /--bg:\s*#F7F6F2;/);
    assert.match(bundle.tokensCss, /--surface:\s*#ffffff;/);
    assert.match(bundle.tokensCss, /--fg:\s*#242622;/);
    assert.match(bundle.tokensCss, /--accent:\s*#315B47;/);
    assert.match(bundle.tokensCss, /--accent-on:\s*#ffffff;/);
    assert.match(bundle.tokensCss, /--radius-md:\s*12px;/);
    assert.match(bundle.componentsHtml, /暖白与墨绿/);
    assert.match(bundle.componentsHtml, /#315B47/);

    // Both slug and Chinese display name must resolve immediately for follow-up update_product_graph calls
    const resolvedBySlug = await resolveValidDesignSystemSlug(createRes.slug, project.workspaceId);
    const resolvedByName = await resolveValidDesignSystemSlug('暖白与墨绿', project.workspaceId);
    assert.equal(resolvedBySlug?.slug, createRes.slug);
    assert.equal(resolvedByName?.slug, createRes.slug);

    // Concurrent merge must carry the newly applied custom designSystemSlug onto latest server state
    const latestOnDisk: ProjectRecord = { ...JSON.parse(JSON.stringify(baseProject)), activeStage: 'sketch' };
    const merged = mergeAgentResultIntoLatestProject(latestOnDisk, project, 'idea', baseProject);
    assert.equal(merged.productGraph.designSystemSlug, createRes.slug);
    assert.equal(merged.activeStage, 'sketch', 'concurrent user stage switch must stay intact');

    // 2. Create a second pure-Chinese dark option WITHOUT switching active project (applyToProject: false)
    await new Promise((r) => setTimeout(r, 15));
    const eventsBeforeSecond = events.length;
    const secondRes = await executeCreateDesignSystemTool(
      project,
      {
        name: '胶片暗夜',
        description: '深炭黑底色与琥珀金高光，适合夜间专注收听。',
        bgColor: '#121417',
        accentColor: '#F5D565',
        radiusPx: 6,
        applyToProject: false,
      },
      {
        emit: (ev) => events.push(ev),
        actionsTaken,
      }
    );

    assert.equal(secondRes.ok, true);
    if (!secondRes.ok) throw new Error('expected ok');
    assert.match(secondRes.slug, /^custom-brand-[a-z0-9]+$/);
    assert.equal(secondRes.appliedToProject, false);
    assert.equal(
      project.productGraph.designSystemSlug,
      createRes.slug,
      'applyToProject=false must not switch active project design system'
    );
    const secondEvents = events.slice(eventsBeforeSecond);
    assert.equal(secondEvents.some((e) => e.type === 'catalog_update'), true);
    assert.equal(secondEvents.some((e) => e.type === 'project_update'), false);

    // Dark bg + bright gold accent must auto-compute dark text on accent (--accent-on: #111111)
    const darkBundle = await loadDesignSystemBundle(secondRes.slug);
    assert.match(darkBundle.tokensCss, /--bg:\s*#121417;/);
    assert.match(darkBundle.tokensCss, /--fg:\s*#f4f4f5;/);
    assert.match(darkBundle.tokensCss, /--accent-on:\s*#111111;/);

    // Newest-first ordering in workspace catalog (local filesystem store matches Postgres DESC order)
    const freshCatalog = await loadAssetCatalog(project.workspaceId);
    assert.equal(freshCatalog.designSystems[0]?.slug, secondRes.slug);
    assert.equal(freshCatalog.designSystems[1]?.slug, createRes.slug);

    // Multi-tenant isolation: another workspace must NOT see ws-idea-ds-alpha's custom design systems
    const otherWsCatalog = await loadAssetCatalog('ws-other-tenant');
    assert.equal(
      otherWsCatalog.designSystems.some((d) => d.slug === createRes.slug || d.slug === secondRes.slug),
      false
    );

    // 3. In-place refinement via update_design_system preserves untouched tokens and refreshes swatch/specimen
    const updateRes = await executeUpdateDesignSystemTool(
      project,
      {
        slug: createRes.slug,
        accentColor: '#1F4E3D',
        radiusPx: 8,
        designMd: '# 暖白与墨绿（深墨修订版）\n\n- 强调色收深至 `#1F4E3D`，圆角调整为 `8px`。',
      },
      {
        emit: (ev) => events.push(ev),
        actionsTaken,
      }
    );
    assert.equal(updateRes.ok, true);
    if (!updateRes.ok) throw new Error('expected ok');
    assert.equal(updateRes.swatch.accent, '#1F4E3D');
    assert.equal(updateRes.swatch.bg, '#F7F6F2');
    assert.equal(updateRes.swatch.ink, '#242622');

    const updatedBundle = await loadDesignSystemBundle(createRes.slug);
    assert.match(updatedBundle.tokensCss, /--bg:\s*#F7F6F2;/, 'untouched bg must be preserved');
    assert.match(updatedBundle.tokensCss, /--accent:\s*#1F4E3D;/, 'patched accent must persist');
    assert.match(updatedBundle.tokensCss, /--radius-md:\s*8px;/, 'patched radius must persist');
    assert.match(updatedBundle.designMd, /深墨修订版/);
    assert.match(updatedBundle.componentsHtml, /#1F4E3D/);

    // 3b. Updating by Chinese display name (when an LLM passes display name instead of custom-* slug) also resolves cleanly
    const updateByNameRes = await executeUpdateDesignSystemTool(
      project,
      {
        slug: '胶片暗夜',
        radiusPx: 4,
        applyToProject: true,
      },
      {
        emit: (ev) => events.push(ev),
        actionsTaken,
      }
    );
    assert.equal(updateByNameRes.ok, true);
    if (!updateByNameRes.ok) throw new Error('expected ok');
    assert.equal(updateByNameRes.slug, secondRes.slug);
    assert.equal(project.productGraph.designSystemSlug, secondRes.slug);
    const darkUpdatedBundle = await loadDesignSystemBundle(secondRes.slug);
    assert.match(darkUpdatedBundle.tokensCss, /--radius-md:\s*4px;/);
    assert.match(darkUpdatedBundle.designMd, /胶片暗夜 — 自定义视觉设计规范/, 'fallback Chinese DESIGN.md must be generated when omitted');
    assert.match(darkUpdatedBundle.designMd, /`4px`/, 'fallback DESIGN.md must sync updated radiusPx');

    // 4. Built-in design system cannot be mutated by update_design_system (by slug or display name)
    const builtinErr = await executeUpdateDesignSystemTool(
      project,
      { slug: 'claude', accentColor: '#000000' },
      { emit: () => {}, actionsTaken }
    );
    assert.equal(builtinErr.ok, false);
    if (!builtinErr.ok) {
      assert.match(builtinErr.error, /create_design_system/);
    }
    const builtinNameErr = await executeUpdateDesignSystemTool(
      project,
      { slug: 'Claude', accentColor: '#000000' },
      { emit: () => {}, actionsTaken }
    );
    assert.equal(builtinNameErr.ok, false);
    if (!builtinNameErr.ok) {
      assert.match(builtinNameErr.error, /built-in/i);
    }

    // 5. Cross-workspace edit must be rejected with Forbidden
    const otherTenantProject = makeIdeaProject({ workspaceId: 'ws-other-tenant' });
    const crossTenantErr = await executeUpdateDesignSystemTool(
      otherTenantProject,
      { slug: createRes.slug, name: 'Hijacked' },
      { emit: () => {}, actionsTaken }
    );
    assert.equal(crossTenantErr.ok, false);
    if (!crossTenantErr.ok) {
      assert.match(crossTenantErr.error, /Forbidden/);
    }

    // 6. Empty name and XSS/CSS injection payloads are cleanly handled
    const emptyNameErr = await executeCreateDesignSystemTool(
      project,
      { name: '   ', description: 'empty', accentColor: '#315B47' },
      { emit: () => {}, actionsTaken }
    );
    assert.equal(emptyNameErr.ok, false);

    const xssRes = await executeCreateDesignSystemTool(
      project,
      {
        name: '<img src=x onerror=alert(1)>',
        description: '<b>bold</b> & "quoted"',
        accentColor: '#315B47; } </style><script>alert(1)</script>',
        bgColor: 'not-a-color',
        applyToProject: false,
      },
      { emit: () => {}, actionsTaken }
    );
    assert.equal(xssRes.ok, true);
    if (xssRes.ok) {
      const safeBundle = await loadDesignSystemBundle(xssRes.slug);
      assert.equal(safeBundle.componentsHtml.includes('<script>alert(1)</script>'), false);
      assert.equal(safeBundle.componentsHtml.includes('<img src=x'), false);
      assert.ok(safeBundle.componentsHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
      assert.equal(safeBundle.tokensCss.includes('</style>'), false);
    }
  } finally {
    if (prevDataDir === undefined) {
      delete process.env.HIDESIGN_DATA_DIR;
    } else {
      process.env.HIDESIGN_DATA_DIR = prevDataDir;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('runManager preserves latestCatalog on catalog_update for live subscribers and reload recovery snapshots', async () => {
  resetAgentRunManagerForTests('boot-catalog-sync');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-run-cat-'));
  try {
    const project = makeIdeaProject();
    let releaseRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    const mockCatalog: AssetCatalog = {
      extractedAt: new Date().toISOString(),
      upstream: 'hidesign',
      license: 'Apache-2.0',
      designSystems: [
        {
          id: 'custom-warm-ivory-1234',
          slug: 'custom-warm-ivory-1234',
          name: '暖白与墨绿',
          category: '自定义品牌',
          description: '暖白底与墨绿主色',
          swatch: { accent: '#315B47', bg: '#F7F6F2', ink: '#242622' },
          files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
          hasComponentsHtml: true,
          isCustom: true,
        },
      ],
      templates: [],
      skills: [],
    };

    const { run } = startAgentRun({
      project,
      workspaceId: project.workspaceId,
      journalDataRoot: tmpDir,
      request: {
        projectId: project.id,
        stage: 'idea',
        prompt: '帮我新增一套暖白与墨绿视觉设计规范',
      },
      persistProject: async (_before, result) => result.project,
      executeRun: async (proj, _req, emit) => {
        emit({
          type: 'catalog_update',
          catalog: mockCatalog,
          designSystem: mockCatalog.designSystems[0],
          action: 'created',
        });
        const updated: ProjectRecord = {
          ...JSON.parse(JSON.stringify(proj)),
          productGraph: {
            ...proj.productGraph,
            designSystemSlug: 'custom-warm-ivory-1234',
          },
        };
        emit({ type: 'project_update', project: updated });
        await gate;
        return {
          project: updated,
          reply: '已创建并应用「暖白与墨绿」视觉设计规范。',
          agentBadge: 'HiDesign (test)',
          actionsTaken: ['新建并应用视觉设计规范「暖白与墨绿」'],
          catalog: mockCatalog,
          createdDesignSystems: [mockCatalog.designSystems[0]],
          modelUsed: 'test-model',
          mode: 'live-llm',
        };
      },
    });

    // Wait a tick for catalog_update & project_update to fire before subscribing (simulating page reload!)
    await new Promise((r) => setTimeout(r, 20));

    const received: AgentStreamEvent[] = [];
    const sub = subscribeToAgentRun(run.runId, project.workspaceId, (ev) => received.push(ev));
    assert.ok(sub, 'must subscribe cleanly to in-flight run');
    assert.equal(
      sub.snapshot.latestCatalog?.designSystems[0]?.slug,
      'custom-warm-ivory-1234',
      'reconnected snapshot must carry latestCatalog'
    );
    assert.equal(
      sub.snapshot.latestProject?.productGraph.designSystemSlug,
      'custom-warm-ivory-1234'
    );

    releaseRun();
    await new Promise((r) => setTimeout(r, 30));
    sub.unsubscribe();

    const doneEv = received.find((e) => e.type === 'done');
    assert.ok(doneEv && doneEv.type === 'done');
    assert.equal(doneEv.response.catalog?.designSystems[0]?.name, '暖白与墨绿');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Custom design system polarity flips, CSS rule preservation, DESIGN.md token sync, monotonic ordering, and tenant read isolation', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevRequireAuth = process.env.HIDESIGN_REQUIRE_AUTH;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-ds-edge-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    // 1. Contradictory light bgColor + dark mood must keep readable dark ink on light canvas
    const lightWithDarkMood = await createCustomDesignSystem(
      {
        name: '纸白特例',
        description: '测试浅底配深色气质参数',
        bgColor: '#F7F6F2',
        styleMood: 'dark',
        accentColor: '#315B47',
        skipLlmEnrichment: true,
      },
      'ws-edge-a'
    );
    const b1 = await loadDesignSystemBundle(lightWithDarkMood.slug, 'ws-edge-a');
    assert.match(b1.tokensCss, /--bg:\s*#F7F6F2;/);
    assert.match(b1.tokensCss, /--fg:\s*#171717;/, 'light bg must get dark readable ink');

    // 2. Rapid consecutive creations without sleep sort deterministically newest-first
    const secondRapid = await createCustomDesignSystem(
      {
        name: '暖白与墨绿',
        description: '暖白底色与墨绿主按钮',
        bgColor: '#F7F6F2',
        inkColor: '#242622',
        accentColor: '#315B47',
        radiusPx: 12,
        skipLlmEnrichment: true,
      },
      'ws-edge-a'
    );
    const catRapid = await loadAssetCatalog('ws-edge-a');
    assert.equal(catRapid.designSystems[0]?.slug, secondRapid.slug);
    assert.equal(catRapid.designSystems[1]?.slug, lightWithDarkMood.slug);

    // 3. Hand-edited custom CSS vars, comments inside :root, and extra selectors must survive structured updates
    const b2 = await loadDesignSystemBundle(secondRapid.slug, 'ws-edge-a');
    const handEditedCss = b2.tokensCss.replace(
      ':root {',
      ':root {\n  /* --bg: #000000; commented out legacy var */'
    ).replace(
      '}\n',
      '  --cover-radius: 16px;\n}\n.player-cover { border-radius: var(--cover-radius); }\n'
    );
    await updateCustomDesignSystem({ slug: secondRapid.slug, tokensCss: handEditedCss }, 'ws-edge-a');

    // 4. Light -> Dark polarity flip via updateCustomDesignSystem adapts surface/fg/muted/border AND syncs DESIGN.md
    await updateCustomDesignSystem(
      {
        slug: secondRapid.slug,
        bgColor: '#121417',
        styleMood: 'dark',
        accentColor: '#4ADE80',
        radiusPx: 8,
      },
      'ws-edge-a'
    );
    const bDark = await loadDesignSystemBundle(secondRapid.slug, 'ws-edge-a');
    assert.match(bDark.tokensCss, /--bg:\s*#121417;/);
    assert.match(bDark.tokensCss, /--surface:\s*#1c1c20;/, 'light->dark flip must adapt surface');
    assert.match(bDark.tokensCss, /--fg:\s*#f4f4f5;/, 'light->dark flip must adapt ink for readability');
    assert.match(bDark.tokensCss, /--border:\s*rgba\(255,\s*255,\s*255,\s*0\.12\);/);
    assert.match(bDark.tokensCss, /--accent-on:\s*#111111;/, 'bright green accent must use dark label text');
    assert.match(bDark.tokensCss, /--cover-radius:\s*16px;/, 'hand-edited custom var must survive');
    assert.match(bDark.tokensCss, /\.player-cover\s*\{/, 'extra CSS selectors outside :root must survive');
    assert.match(bDark.tokensCss, /\/\* --bg: #000000;/, 'commented var must remain untouched');
    assert.match(bDark.designMd, /#121417/, 'fallback DESIGN.md must reflect new dark bg');
    assert.match(bDark.designMd, /#4ADE80/, 'fallback DESIGN.md must reflect new accent');
    assert.match(bDark.designMd, /`8px`/, 'fallback DESIGN.md must reflect new radius');
    assert.equal(bDark.designMd.includes('#F7F6F2'), false, 'stale light bg must be replaced in DESIGN.md');

    // 5. Dark -> Light flip via styleMood alone (no bgColor) switches bg to light and restores dark ink
    await updateCustomDesignSystem({ slug: secondRapid.slug, styleMood: 'minimal' }, 'ws-edge-a');
    const bLightAgain = await loadDesignSystemBundle(secondRapid.slug, 'ws-edge-a');
    assert.match(bLightAgain.tokensCss, /--bg:\s*#ffffff;/);
    assert.match(bLightAgain.tokensCss, /--fg:\s*#171717;/);

    // 6. Custom-authored DESIGN.md also syncs unambiguous changed hex tokens when designMd is omitted
    const customAuthored = await createCustomDesignSystem(
      {
        name: '手写文档规范',
        description: '自定义正文',
        bgColor: '#F7F6F2',
        inkColor: '#242622',
        accentColor: '#315B47',
        radiusPx: 12,
        designMd: '# 手写文档规范\n\n- 强调色 `#315B47`\n- 卡片圆角 `--radius-md`: 12px',
        skipLlmEnrichment: true,
      },
      'ws-edge-a'
    );
    await updateCustomDesignSystem(
      { slug: customAuthored.slug, accentColor: '#1F4E3D', radiusPx: 6 },
      'ws-edge-a'
    );
    const bCustomSynced = await loadDesignSystemBundle(customAuthored.slug, 'ws-edge-a');
    assert.match(bCustomSynced.designMd, /#1F4E3D/);
    assert.match(bCustomSynced.designMd, /6px/);
    assert.equal(bCustomSynced.designMd.includes('#315B47'), false);

    // 7. Tenant read isolation on loadDesignSystemBundle & loadAssetCatalog (including unauthenticated '__public__' scope)
    await assert.rejects(
      () => loadDesignSystemBundle(secondRapid.slug, 'ws-edge-b'),
      /Forbidden/
    );
    await assert.rejects(
      () => loadDesignSystemBundle(secondRapid.slug, '__public__'),
      /Forbidden/
    );
    const builtinPublicBundle = await loadDesignSystemBundle('claude', '__public__');
    assert.equal(builtinPublicBundle.isCustom, false);
    const publicCatalog = await loadAssetCatalog('__public__');
    assert.equal(
      publicCatalog.designSystems.some((d) => d.slug === secondRapid.slug),
      false,
      'unauthenticated catalog scope must not leak tenant custom design systems'
    );
    const assetsRouteSrc = await fs.readFile(
      path.resolve(process.cwd(), 'apps/web/app/api/assets/route.ts'),
      'utf8'
    );
    assert.match(assetsRouteSrc, /effectiveWorkspaceId\s*=\s*user\?\.workspaceId\s*\|\|\s*'__public__'/);
    assert.match(assetsRouteSrc, /loadDesignSystemBundle\(dsSlug,\s*effectiveWorkspaceId\)/);
    assert.match(assetsRouteSrc, /msg\.startsWith\('Forbidden'\)\s*\?\s*403/);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevRequireAuth === undefined) delete process.env.HIDESIGN_REQUIRE_AUTH;
    else process.env.HIDESIGN_REQUIRE_AUTH = prevRequireAuth;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('End-to-end streamCloudDesignAgent with MockLanguageModelV1 executes tolerant Stage 1 create/update design system tools & SSE reload recovery preserves concurrent edits', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-agent-e2e-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    // Turn 1: LLM calls create_design_system with messy real-world args ("12px", styleMood:"warm", 280-char desc, null optionals)
    let turn1Step = 0;
    const turn1Model = new MockLanguageModelV1({
      doStream: async () => {
        turn1Step += 1;
        if (turn1Step === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-create-1',
                  toolName: 'create_design_system',
                  args: JSON.stringify({
                    name: '暖白与墨绿',
                    slugHint: 'warm-ivory-forest',
                    description: '暖白纸感底色配合墨绿主操作色，专为备考听歌设计。'.repeat(12),
                    styleMood: 'warm',
                    bgColor: '暖白#F7F6F2',
                    inkColor: '#242622（炭黑）',
                    accentColor: '`#315B47`',
                    surfaceColor: null,
                    radiusPx: '12px',
                    applyToProject: true,
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 100, completionTokens: 60 },
                },
              ],
            }),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已为你新建并应用「暖白与墨绿」视觉设计规范，现已出现在右侧第 04 步可选列表中。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 120, completionTokens: 40 },
              },
            ],
          }),
        };
      },
    });

    const project = makeIdeaProject({ workspaceId: 'ws-e2e-stream' });
    const turn1Events: AgentStreamEvent[] = [];
    const turn1Res = await streamCloudDesignAgent(
      project,
      {
        projectId: project.id,
        stage: 'idea',
        prompt: '你可以帮我增加新的视觉设计规范么？',
      },
      (ev) => turn1Events.push(ev),
      undefined,
      { model: turn1Model, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
    );

    assert.equal(turn1Res.createdDesignSystems?.length, 1);
    const createdSlug = turn1Res.createdDesignSystems![0].slug;
    assert.ok(createdSlug.startsWith('custom-warm-ivory-forest-'));
    assert.equal(turn1Res.project.productGraph.designSystemSlug, createdSlug);
    assert.ok(turn1Res.catalog?.designSystems.some((d) => d.slug === createdSlug));
    assert.ok(turn1Events.some((e) => e.type === 'catalog_update' && e.designSystem?.slug === createdSlug));
    assert.ok(turn1Events.some((e) => e.type === 'done' && Boolean(e.response.catalog)));

    const createdBundle = await loadDesignSystemBundle(createdSlug, project.workspaceId);
    assert.match(createdBundle.tokensCss, /--bg:\s*#F7F6F2;/);
    assert.match(createdBundle.tokensCss, /--fg:\s*#242622;/);
    assert.match(createdBundle.tokensCss, /--accent:\s*#315B47;/);
    assert.match(createdBundle.tokensCss, /--radius-md:\s*12px;/);

    // Turn 2: Active project now uses custom DS + manual tweaks override. LLM calls update_design_system with radiusPx: null (must NOT turn into 0!)
    const projectWithManualTweaks: ProjectRecord = {
      ...turn1Res.project,
      productGraph: {
        ...turn1Res.project.productGraph,
        tweaks: { densityScale: 1, accentColor: '#ff0000', radiusPx: 20, fontMood: 'mono', darkMode: true },
      },
    };
    let capturedSystemPrompt = '';
    let turn2Step = 0;
    const turn2Model = new MockLanguageModelV1({
      doStream: async (opts) => {
        turn2Step += 1;
        if (turn2Step === 1) {
          const sysMsg = opts.prompt.find((m) => m.role === 'system');
          capturedSystemPrompt = typeof sysMsg?.content === 'string' ? sysMsg.content : '';
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-update-1',
                  toolName: 'update_design_system',
                  args: JSON.stringify({
                    slug: createdSlug,
                    accentColor: '#1F4E3D',
                    radiusPx: null,
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 100, completionTokens: 40 },
                },
              ],
            }),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已把「暖白与墨绿」的强调色微调为更沉稳的 #1F4E3D。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 110, completionTokens: 30 },
              },
            ],
          }),
        };
      },
    });

    const turn2Events: AgentStreamEvent[] = [];
    const turn2Res = await streamCloudDesignAgent(
      projectWithManualTweaks,
      {
        projectId: project.id,
        stage: 'idea',
        prompt: '把刚才的暖白与墨绿强调色收深一点到 #1F4E3D',
      },
      (ev) => turn2Events.push(ev),
      undefined,
      { model: turn2Model, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
    );

    // Stage 1 system prompt must include active custom tokens.css AND load_context/update_design_system labels must use display name
    assert.match(capturedSystemPrompt, /Active Custom Design Tokens CSS/);
    assert.match(capturedSystemPrompt, /--accent:\s*#315B47;/);
    const loadDoneStep = turn2Res.toolSteps?.find((s) => s.name === 'load_context');
    assert.equal(loadDoneStep?.label, '读取项目方案与设计规范「暖白与墨绿」');
    const loadStartEvents = turn2Events.filter(
      (e) => e.type === 'tool_start' && e.step.name === 'load_context'
    );
    assert.ok(loadStartEvents.length > 0);
    for (const ev of turn2Events) {
      if (ev.type === 'tool_start' || ev.type === 'tool_done') {
        assert.equal(
          ev.step.label.includes('custom-'),
          false,
          `${ev.type} ${ev.step.name} label must not leak raw custom slug: ${ev.step.label}`
        );
        assert.equal(
          (ev.step.detail || '').includes('custom-'),
          false,
          `${ev.type} ${ev.step.name} detail must not leak raw custom slug: ${ev.step.detail}`
        );
      }
    }
    const updateDoneStep = turn2Res.toolSteps?.find((s) => s.name === 'update_design_system');
    assert.equal(updateDoneStep?.label, '更新自定义视觉规范「暖白与墨绿」');

    // Turn 3: update_product_graph normalizes custom DS display name in tensionCards[].recommendedDesignSystem -> real slug
    let turn3Step = 0;
    const turn3Model = new MockLanguageModelV1({
      doStream: async () => {
        turn3Step += 1;
        if (turn3Step === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-upg-rec',
                  toolName: 'update_product_graph',
                  args: JSON.stringify({
                    tensionCards: [
                      {
                        id: 'dir-1',
                        title: '极简 · 专心听一首',
                        tagline: '封面、歌名、播放键三段首屏',
                        persona: '备考学生',
                        differentiator: '去除社交与推荐干扰',
                        accentHint: '#1F4E3D',
                        recommendedDesignSystem: '暖白与墨绿',
                      },
                    ],
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 80, completionTokens: 40 },
                },
              ],
            }),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已把主方向的推荐规范关联到「暖白与墨绿」。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 90, completionTokens: 20 },
              },
            ],
          }),
        };
      },
    });
    const turn3Res = await streamCloudDesignAgent(
      turn2Res.project,
      {
        projectId: project.id,
        stage: 'idea',
        prompt: '把方向卡片的推荐规范也改成暖白与墨绿',
      },
      () => {},
      undefined,
      { model: turn3Model, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
    );
    assert.equal(
      turn3Res.project.productGraph.tensionCards[0]?.recommendedDesignSystem,
      createdSlug,
      'update_product_graph must resolve custom display name in tensionCards[].recommendedDesignSystem to exact slug'
    );

    // Turn 4: Deleted custom DS with empty model reply must fall back to 自定义规范 (never raw custom-*)
    const deletedDsProject = makeIdeaProject({
      workspaceId: 'ws-e2e-stream',
      productGraph: {
        ...project.productGraph,
        designSystemSlug: 'custom-deleted-fallback-9999',
      },
    });
    const emptyReplyModel = new MockLanguageModelV1({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { promptTokens: 50, completionTokens: 5 },
            },
          ],
        }),
      }),
    });
    const turn4Res = await streamCloudDesignAgent(
      deletedDsProject,
      {
        projectId: deletedDsProject.id,
        stage: 'idea',
        prompt: '确认一下当前方案',
      },
      () => {},
      undefined,
      { model: emptyReplyModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
    );
    assert.equal(
      turn4Res.reply.includes('custom-deleted-fallback-9999'),
      false,
      `fallback reply must never leak raw deleted custom slug: ${turn4Res.reply}`
    );
    assert.match(turn4Res.reply, /自定义规范/);

    // radiusPx: null must preserve existing 12px (NOT coerce null -> 0!)
    const refinedBundle = await loadDesignSystemBundle(createdSlug, project.workspaceId);
    assert.match(refinedBundle.tokensCss, /--accent:\s*#1F4E3D;/);
    assert.match(refinedBundle.tokensCss, /--radius-md:\s*12px;/);
    // Updating active custom DS tokens must clear stale conflicting manual tweaks overrides
    assert.equal(turn2Res.project.productGraph.tweaks.accentColor, undefined);
    assert.equal(turn2Res.project.productGraph.tweaks.darkMode, false);
    assert.equal(turn2Res.project.productGraph.tweaks.fontMood, 'design-system');
    assert.ok(turn2Events.some((e) => e.type === 'project_update'));

    // Reload SSE recovery test: run_snapshot must carry authoritative baseProject so concurrent user DS switch survives!
    resetAgentRunManagerForTests('boot-sse-baseproject');
    let releaseReloadRun!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReloadRun = resolve;
    });
    const baseAtStart = makeIdeaProject({ workspaceId: 'ws-e2e-stream' });
    const { run } = startAgentRun({
      project: baseAtStart,
      workspaceId: baseAtStart.workspaceId,
      journalDataRoot: tmpDir,
      request: { projectId: baseAtStart.id, stage: 'idea', prompt: '优化一下简报' },
      persistProject: async (_before, result) => result.project,
      executeRun: async (proj, _req, emit) => {
        const briefOnlyUpdate: ProjectRecord = {
          ...JSON.parse(JSON.stringify(proj)),
          productGraph: { ...proj.productGraph, brief: '精简后的新产品简报' },
        };
        emit({ type: 'project_update', project: briefOnlyUpdate });
        await reloadGate;
        return {
          project: briefOnlyUpdate,
          reply: '已更新产品简报。',
          agentBadge: 'HiDesign (test)',
          actionsTaken: ['更新产品简报'],
          modelUsed: 'mock-gpt',
          mode: 'live-llm',
        };
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    const ac = new AbortController();
    const sseRes = createAgentRunSseResponse({
      runId: run.runId,
      workspaceId: baseAtStart.workspaceId,
      requestSignal: ac.signal,
      mode: 'attach',
    });
    assert.ok(sseRes && sseRes.body);
    releaseReloadRun();
    const sseText = await sseRes.text();
    const frames = sseText
      .split('\n\n')
      .map((f) => f.split('\n').find((l) => l.startsWith('data: '))?.slice(6))
      .filter((x): x is string => Boolean(x))
      .map((raw) => JSON.parse(raw) as AgentStreamEvent);
    const snapEv = frames.find((f) => f.type === 'run_snapshot');
    assert.ok(snapEv && snapEv.type === 'run_snapshot');
    assert.equal(snapEv.snapshot.baseProject?.productGraph.designSystemSlug, 'claude');

    // Simulate user having switched designSystemSlug to 'vercel' on disk before reload
    const userStateOnReload: ProjectRecord = {
      ...JSON.parse(JSON.stringify(baseAtStart)),
      productGraph: { ...baseAtStart.productGraph, designSystemSlug: 'vercel' },
    };
    const mergedAfterReload = mergeAgentResultIntoLatestProject(
      userStateOnReload,
      snapEv.snapshot.latestProject!,
      'idea',
      snapEv.snapshot.baseProject
    );
    assert.equal(mergedAfterReload.productGraph.brief, '精简后的新产品简报');
    assert.equal(
      mergedAfterReload.productGraph.designSystemSlug,
      'vercel',
      'using authoritative snap.baseProject must preserve user mid-run design system switch'
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 1 prompt, SSE client, and Step 04 UI wire custom visual design system creation cleanly', async () => {
  assert.ok(getAllowedToolsForStage('idea').includes('create_design_system'));
  assert.ok(getAllowedToolsForStage('idea').includes('update_design_system'));
  assert.match(STAGE_META.idea.aiBoundaryHint, /视觉规范/);

  const [orchestratorSrc, appSrc, workspaceSrc, chatSrc, modalSrc] = await Promise.all([
    fs.readFile(path.resolve(process.cwd(), 'packages/agent-core/src/orchestrator.ts'), 'utf8'),
    fs.readFile(path.resolve(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(
      path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
      'utf8'
    ),
    fs.readFile(path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectChatPane.tsx'), 'utf8'),
    fs.readFile(path.resolve(process.cwd(), 'apps/web/src/components/od/DesignSystemModals.tsx'), 'utf8'),
  ]);

  assert.match(orchestratorSrc, /create_design_system/);
  assert.match(orchestratorSrc, /NEVER say Step 04 only supports built-in design systems/);
  assert.match(appSrc, /ev\.type === 'catalog_update'/);
  assert.match(appSrc, /snap\.latestCatalog/);
  assert.match(appSrc, /snap\.baseProject/);
  assert.match(appSrc, /ev\.response\.catalog/);
  assert.match(workspaceSrc, /ds\.isCustom/);
  assert.match(chatSrc, /新建视觉规范/);
  assert.match(modalSrc, /bundleRev/);
});

test('Custom design system UI display & search helpers never expose raw custom-* slugs and wire into EntryHomeView, CommandPaletteModal, ProjectRightWorkspace, StudioModals & Share page', async () => {
  const catalogItems: DesignSystemCatalogItem[] = [
    {
      id: 'custom-warm-ivory-1a2b',
      slug: 'custom-warm-ivory-1a2b',
      name: '暖白与墨绿',
      category: '音频极简',
      description: '暖白纸感底色与墨绿主按钮',
      swatch: { accent: '#315B47', bg: '#F7F6F2', ink: '#242622' },
      files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
      hasComponentsHtml: true,
      isCustom: true,
    },
    {
      id: 'custom-brand-9z8y',
      slug: 'custom-brand-9z8y',
      name: '胶片暗夜',
      category: '自定义品牌',
      description: '深炭黑底色配琥珀金高光',
      swatch: { accent: '#F5D565', bg: '#121417', ink: '#F4F4F5' },
      files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
      hasComponentsHtml: true,
      isCustom: true,
    },
    {
      id: 'custom-blank-name-0001',
      slug: 'custom-blank-name-0001',
      name: '   ',
      category: '',
      description: '',
      swatch: { accent: '#111111', bg: '#ffffff', ink: '#111111' },
      files: [],
      hasComponentsHtml: false,
      isCustom: true,
    },
    {
      id: 'apple',
      slug: 'apple',
      name: 'Apple HIG',
      category: 'Minimal',
      description: 'Apple Human Interface Guidelines',
      swatch: { accent: '#0071e3', bg: '#ffffff', ink: '#1d1d1f' },
      files: ['DESIGN.md', 'tokens.css'],
      hasComponentsHtml: true,
      isCustom: false,
    },
    {
      id: 'claude',
      slug: 'claude',
      name: 'Claude',
      category: 'Editorial',
      description: 'Warm editorial interface',
      swatch: { accent: '#b84a27', bg: '#fcfbf9', ink: '#181715' },
      files: ['DESIGN.md', 'tokens.css'],
      hasComponentsHtml: true,
    },
  ];

  // 1. Custom detection & case-insensitive lookup
  assert.equal(isCustomDesignSystemSlug('custom-warm-ivory-1a2b'), true);
  assert.equal(isCustomDesignSystemSlug('  CUSTOM-BRAND-123  '), true);
  assert.equal(isCustomDesignSystemSlug('claude'), false);
  assert.equal(isCustomDesignSystemSlug(''), false);
  assert.equal(isCustomDesignSystemSlug(null), false);
  assert.equal(isCustomDesignSystemItem(catalogItems[0]), true);
  assert.equal(isCustomDesignSystemItem({ slug: 'custom-unflagged-1', isCustom: false }), true);
  assert.equal(isCustomDesignSystemItem(catalogItems[3]), false);
  assert.equal(
    findDesignSystemBySlug('CUSTOM-WARM-IVORY-1A2B', catalogItems)?.name,
    '暖白与墨绿'
  );
  assert.equal(findDesignSystemBySlug('APPLE', catalogItems)?.slug, 'apple');

  // 2. Compact labels (cards, palette hints, header pills, deck overlay, share header)
  assert.equal(formatDesignSystemCompactLabel('custom-warm-ivory-1a2b', catalogItems), '暖白与墨绿');
  assert.equal(formatDesignSystemCompactLabel('apple', catalogItems), 'apple');
  assert.equal(formatDesignSystemCompactLabel('claude', catalogItems), 'claude');
  assert.equal(
    formatDesignSystemCompactLabel('custom-blank-name-0001', catalogItems),
    CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL
  );
  // Missing / deleted / pre-catalog-load custom slug never leaks raw custom-*
  assert.equal(
    formatDesignSystemCompactLabel('custom-deleted-9999', catalogItems),
    CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL
  );
  assert.equal(
    formatDesignSystemCompactLabel('custom-warm-ivory-1a2b', []),
    CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL
  );
  assert.equal(formatDesignSystemCompactLabel('vercel', []), 'vercel');
  assert.equal(formatDesignSystemCompactLabel('', catalogItems), '');

  // 3. Full display names (hero selector, bottom dock, CTA, tooltips)
  assert.equal(formatDesignSystemFullName('custom-warm-ivory-1a2b', catalogItems), '暖白与墨绿');
  assert.equal(formatDesignSystemFullName('apple', catalogItems), 'Apple HIG');
  assert.equal(
    formatDesignSystemFullName('custom-loading-1234', []),
    CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL
  );
  assert.equal(formatDesignSystemFullName('vercel', []), 'vercel');

  // 4. Step 02 <StudioSelect> option labels
  assert.equal(formatDesignSystemSelectOptionLabel(catalogItems[0]), '暖白与墨绿 · 自建');
  assert.equal(formatDesignSystemSelectOptionLabel(catalogItems[1]), '胶片暗夜 · 自建');
  assert.equal(
    formatDesignSystemSelectOptionLabel(catalogItems[2]),
    `${CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL} · 自建`
  );
  assert.equal(formatDesignSystemSelectOptionLabel(catalogItems[3]), 'apple · Apple HIG');
  assert.equal(formatDesignSystemSelectOptionLabel(catalogItems[4]), 'claude · Claude');
  assert.equal(
    formatDesignSystemSelectOptionLabel({ slug: 'vercel', name: '   ', isCustom: false }),
    'vercel'
  );

  // 5. Command Palette design system row hints
  assert.equal(formatDesignSystemCommandHint(catalogItems[0]), '自建 · 音频极简');
  assert.equal(formatDesignSystemCommandHint(catalogItems[1]), '自建规范');
  assert.equal(formatDesignSystemCommandHint(catalogItems[2]), '自建规范');
  assert.equal(formatDesignSystemCommandHint(catalogItems[3]), 'apple');

  // 6. Document & CodeBox labels (DESIGN.md / tokens.css)
  assert.equal(
    formatDesignSystemDocLabel('custom-warm-ivory-1a2b', catalogItems, 'DESIGN.md'),
    '暖白与墨绿 · DESIGN.md'
  );
  assert.equal(
    formatDesignSystemDocLabel('custom-warm-ivory-1a2b', catalogItems, 'DESIGN.md', '/'),
    '暖白与墨绿/DESIGN.md'
  );
  assert.equal(
    formatDesignSystemDocLabel('custom-warm-ivory-1a2b', catalogItems, 'tokens.css'),
    '暖白与墨绿 · tokens.css'
  );
  assert.equal(
    formatDesignSystemDocLabel('custom-unloaded-123', [], 'tokens.css'),
    `${CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL} · tokens.css`
  );
  assert.equal(
    formatDesignSystemDocLabel('apple', catalogItems, 'tokens.css'),
    'apple/tokens.css'
  );

  // 7. Project search filtering matches custom display names AND built-in names/slugs without leaking internal custom-* IDs
  assert.equal(
    matchesProjectDesignSystemSearch('custom-warm-ivory-1a2b', '暖白', catalogItems),
    true
  );
  assert.equal(
    matchesProjectDesignSystemSearch('custom-warm-ivory-1a2b', '墨绿', catalogItems),
    true
  );
  assert.equal(
    matchesProjectDesignSystemSearch('custom-warm-ivory-1a2b', 'custom-warm', catalogItems),
    false,
    'must not spuriously match hidden internal custom-* slug'
  );
  assert.equal(
    matchesProjectDesignSystemSearch('custom-brand-9z8y', 'brand', catalogItems),
    false,
    'must not spuriously match internal custom-brand-* fallback prefix'
  );
  assert.equal(
    matchesProjectDesignSystemSearch('custom-blank-name-0001', '自定义', catalogItems),
    true,
    'blank-named custom DS displays 自定义规范 and must match 自定义 search'
  );
  assert.equal(
    matchesProjectDesignSystemSearch('custom-deleted-9999', '自定义', catalogItems),
    true
  );
  assert.equal(
    matchesProjectDesignSystemSearch('custom-deleted-9999', 'deleted', catalogItems),
    false
  );
  assert.equal(matchesProjectDesignSystemSearch('apple', 'apple', catalogItems), true);
  assert.equal(matchesProjectDesignSystemSearch('apple', 'Apple HIG', catalogItems), true);
  assert.equal(matchesProjectDesignSystemSearch('apple', 'hig', catalogItems), true);
  assert.equal(matchesProjectDesignSystemSearch('apple', 'vercel', catalogItems), false);
  assert.equal(matchesProjectDesignSystemSearch('apple', '   ', catalogItems), true);

  // 7b. Design system catalog search & Command Palette searchText match custom tags/category/description without leaking custom-* slugs
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[0], '暖白'), true);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[0], '音频极简'), true);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[0], '纸感'), true);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[0], '自定义'), true);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[0], '自建'), true);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[0], 'custom-warm'), false);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[1], 'brand'), false);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[2], '自定义规范'), true);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[3], 'apple'), true);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[3], 'minimal'), true);
  assert.equal(matchesDesignSystemCatalogSearch(catalogItems[3], '自建'), false);

  const customCmdSearch = getDesignSystemCommandSearchText(catalogItems[0]);
  assert.ok(customCmdSearch.includes('音频极简'));
  assert.ok(customCmdSearch.includes('自定义'));
  assert.equal(customCmdSearch.includes('custom-warm'), false);
  const builtinCmdSearch = getDesignSystemCommandSearchText(catalogItems[3]);
  assert.ok(builtinCmdSearch.includes('apple'));

  // 7c. Exported React+Tailwind component comments use human-readable designSystemLabel instead of raw custom-*
  const customTsx = buildReactTailwindComponent({
    componentName: 'minimal-player-index',
    html: '<main><h1>Player</h1></main>',
    tokensCss: ':root { --accent: #315B47; }',
    tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
    designSystemSlug: 'custom-warm-ivory-1a2b',
    designSystemLabel: '暖白与墨绿',
  });
  assert.ok(customTsx.includes('/* Design System: 暖白与墨绿 */'));
  assert.ok(customTsx.includes('* Design System: 暖白与墨绿'));
  assert.equal(customTsx.includes('custom-warm-ivory-1a2b'), false);

  // 8. UI source wiring guards ensuring raw custom-* slugs are not rendered in EntryHomeView, CommandPaletteModal, ProjectRightWorkspace, ProjectChatPane, StudioModals, OpenDesignApp & Share page
  const [homeSrc, cmdSrc, workspaceSrc, chatSrc, studioModalsSrc, appSrc, sharePageSrc, shareApiSrc] =
    await Promise.all([
      fs.readFile(path.resolve(process.cwd(), 'apps/web/src/components/od/EntryHomeView.tsx'), 'utf8'),
      fs.readFile(
        path.resolve(process.cwd(), 'apps/web/src/components/od/CommandPaletteModal.tsx'),
        'utf8'
      ),
      fs.readFile(
        path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
        'utf8'
      ),
      fs.readFile(
        path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectChatPane.tsx'),
        'utf8'
      ),
      fs.readFile(path.resolve(process.cwd(), 'apps/web/src/components/StudioModals.tsx'), 'utf8'),
      fs.readFile(path.resolve(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
      fs.readFile(path.resolve(process.cwd(), 'apps/web/app/share/[slug]/page.tsx'), 'utf8'),
      fs.readFile(path.resolve(process.cwd(), 'apps/web/app/api/share/[slug]/route.ts'), 'utf8'),
    ]);

  // EntryHomeView: project cards + search + gallery search + hero selector use display helpers
  assert.match(homeSrc, /formatDesignSystemCompactLabel\(/);
  assert.match(homeSrc, /matchesProjectDesignSystemSearch\(/);
  assert.match(homeSrc, /matchesDesignSystemCatalogSearch\(/);
  assert.equal(homeSrc.includes('{proj.productGraph.designSystemSlug}'), false);

  // CommandPaletteModal: project hint + suffix + DS switch hint & searchText use display helpers
  assert.match(cmdSrc, /formatDesignSystemCompactLabel\(/);
  assert.match(cmdSrc, /formatDesignSystemCommandHint\(/);
  assert.match(cmdSrc, /getDesignSystemCommandSearchText\(/);
  assert.match(cmdSrc, /hintSuffix/);
  assert.equal(cmdSrc.includes('${p.productGraph.designSystemSlug}'), false);
  assert.equal(/hint:\s*ds\.slug\b/.test(cmdSrc), false);

  // ProjectRightWorkspace: Step 02 <StudioSelect> + badges + DESIGN.md + deck header use display helpers
  assert.match(workspaceSrc, /formatDesignSystemSelectOptionLabel\(ds\)/);
  assert.match(workspaceSrc, /formatDesignSystemCompactLabel\(/);
  assert.match(workspaceSrc, /formatDesignSystemDocLabel\(/);
  assert.match(workspaceSrc, /findDesignSystemBySlug\(/);
  assert.equal(workspaceSrc.includes('{ds.slug} · {ds.name}'), false);
  assert.equal(/>\s*\{tensionDraft\.recommendedDesignSystem\}\s*</.test(workspaceSrc), false);

  // ProjectChatPane, StudioModals, OpenDesignApp & Public Share page
  assert.match(chatSrc, /formatDesignSystemCompactLabel\(/);
  assert.match(chatSrc, /ref\.kind === 'design-system'/);
  assert.match(studioModalsSrc, /formatDesignSystemDocLabel\(/);
  assert.match(studioModalsSrc, /designSystemLabel:\s*dsCompactLabel/);
  assert.equal(studioModalsSrc.includes('${project.productGraph.designSystemSlug}/tokens.css'), false);
  assert.equal(studioModalsSrc.includes('${project.productGraph.designSystemSlug}/DESIGN.md'), false);
  assert.equal(appSrc.includes('与「${nextProject.productGraph.designSystemSlug}」设计规范'), false);
  assert.equal(appSrc.includes('与「${latest.productGraph.designSystemSlug}」设计规范'), false);
  assert.match(appSrc, /if \(heroSelectedDs === slug\)/);
  assert.match(shareApiSrc, /buildPublicShareResponseData/);
  assert.match(sharePageSrc, /formatDesignSystemCompactLabel\(/);
  assert.match(sharePageSrc, /whitespace-nowrap">公开评审/);
  assert.equal(sharePageSrc.includes('{project.productGraph.designSystemSlug}'), false);
});

test('Public share payload builder resolves custom designSystemLabel, falls back cleanly when deleted, sanitizes private data, and enforces tenant isolation', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-public-share-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    const customDs = await createCustomDesignSystem(
      {
        name: '暖白与墨绿',
        description: '公开评审测试自定义规范',
        bgColor: '#F7F6F2',
        inkColor: '#242622',
        accentColor: '#315B47',
        radiusPx: 12,
        skipLlmEnrichment: true,
      },
      'ws-share-owner'
    );

    const ownerProject = makeIdeaProject({
      workspaceId: 'ws-share-owner',
      messages: [
        {
          id: 'm1',
          role: 'user',
          stage: 'idea',
          content: 'private prompt',
          createdAt: new Date().toISOString(),
        },
      ],
      productGraph: {
        ...makeIdeaProject().productGraph,
        designSystemSlug: customDs.slug,
      },
    });

    // 1. Active custom DS resolves human-readable label + tokensCss and strips private messages
    const activePayload = await buildPublicShareResponseData(ownerProject);
    assert.equal(activePayload.designSystemLabel, '暖白与墨绿');
    assert.match(activePayload.tokensCss, /--accent:\s*#315B47;/);
    assert.deepEqual(activePayload.project.messages, []);
    assert.equal(activePayload.project.sketchSceneJson, '{}');

    // 2. Cross-tenant project pointing at ws-share-owner's custom DS fails closed (no label or CSS leaked)
    const otherTenantProject = makeIdeaProject({
      workspaceId: 'ws-other-tenant',
      productGraph: {
        ...makeIdeaProject().productGraph,
        designSystemSlug: customDs.slug,
      },
    });
    const crossTenantPayload = await buildPublicShareResponseData(otherTenantProject);
    assert.equal(crossTenantPayload.designSystemLabel, undefined);
    assert.equal(crossTenantPayload.tokensCss, '');

    // 3. Deleted custom DS returns undefined label (share page falls back to 自定义规范, never raw custom-*)
    const deletedProject = makeIdeaProject({
      workspaceId: 'ws-share-owner',
      productGraph: {
        ...makeIdeaProject().productGraph,
        designSystemSlug: 'custom-deleted-share-0001',
      },
    });
    const deletedPayload = await buildPublicShareResponseData(deletedProject);
    assert.equal(deletedPayload.designSystemLabel, undefined);
    assert.equal(
      formatDesignSystemCompactLabel(deletedPayload.project.productGraph.designSystemSlug),
      CUSTOM_DESIGN_SYSTEM_FALLBACK_LABEL
    );

    // 4. Built-in DS returns tokensCss and leaves designSystemLabel undefined so compact slug is shown
    const builtinProject = makeIdeaProject({
      workspaceId: 'ws-share-owner',
      productGraph: {
        ...makeIdeaProject().productGraph,
        designSystemSlug: 'claude',
      },
    });
    const builtinPayload = await buildPublicShareResponseData(builtinProject);
    assert.equal(builtinPayload.designSystemLabel, undefined);
    assert.ok(builtinPayload.tokensCss.length > 0);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
