import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  buildDesignSystemPromptContext,
  createCustomDesignSystem,
  distillDesignMdForPrompt,
  formatAvailableDesignSystemsForPrompt,
  formatDesignSystemCandidateEntry,
  inferDesignSystemToneTag,
  loadAssetCatalog,
  loadDesignSystemBundle,
} from '../packages/agent-core/src/assetsLoader.ts';
import {
  isIdeaDesignSystemExploreOrCreatePrompt,
  resolveIdeaDesignSystemAnchorPolicy,
  streamCloudDesignAgent,
} from '../packages/agent-core/src/orchestrator.ts';
import {
  buildShuffleTensionPrompt,
  parseShuffledTensionCardJson,
} from '../packages/agent-core/src/tensionShuffle.ts';
import {
  createNewProject,
  flushPendingProjectStoreWrites,
} from '../packages/db/src/repository.ts';
import {
  isDarkHexColor,
  mergeAgentResultIntoLatestProject,
  type DesignSystemCatalogItem,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import { buildVisibleIdeaDesignSystems } from '../apps/web/src/lib/designSystemDisplay.ts';

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: 'proj-ds-diversity-test',
    workspaceId: 'ws-ds-diversity-test',
    name: '独立音乐播放器',
    slug: 'indie-player',
    activeStage: 'idea',
    activeScreenFilePath: 'index.html',
    shareSlug: 'indie-player-share',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '做一个面向夜间通勤与专注聆听的独立音乐播放器。',
      activeTensionId: '',
      tensionCards: [],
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

test('Item 1B: distillDesignMdForPrompt preserves primary brand accent across tight budgets (1600/700/4600), token tables, and Chinese specs', async () => {
  const catalog = await loadAssetCatalog('ws-distill-accent-audit');
  const builtIns = catalog.designSystems.filter((d) => !d.isCustom);
  assert.equal(builtIns.length, 35);

  // 1. Claude specifically must keep Terracotta #c96442, Parchment #f5f4ed, and Near Black #141413 at both 1600 and 700
  const claudeBundle = await loadDesignSystemBundle('claude');
  for (const budget of [4600, 1600, 700]) {
    const out = distillDesignMdForPrompt(claudeBundle.designMd, budget);
    assert.ok(out.length > 0 && out.length <= budget, `claude (${budget}) exceeded budget: ${out.length}`);
    assert.ok(
      out.toLowerCase().includes('#c96442'),
      `claude (${budget}) must preserve primary Terracotta accent #c96442`
    );
    assert.ok(
      out.toLowerCase().includes('#f5f4ed'),
      `claude (${budget}) must preserve primary Parchment bg #f5f4ed`
    );
    assert.ok(
      out.toLowerCase().includes('#141413'),
      `claude (${budget}) must preserve primary Near Black ink #141413`
    );
  }

  // 2. Across ALL 35 built-ins, any system whose swatch.accent appears in DESIGN.md must preserve it at 4600 AND 1600
  for (const ds of builtIns) {
    const bundle = await loadDesignSystemBundle(ds.slug);
    const accent = ds.swatch.accent.toLowerCase();
    for (const budget of [4600, 1600]) {
      const out = distillDesignMdForPrompt(bundle.designMd, budget);
      assert.ok(out.length <= budget, `${ds.slug} (${budget}) exceeded maxChars (${out.length})`);
      if (bundle.designMd.toLowerCase().includes(accent)) {
        assert.ok(
          out.toLowerCase().includes(accent),
          `${ds.slug} (${budget}) truncated primary accent ${accent}`
        );
      }
    }
  }

  // 3. Table-based token specs followed by a secondary bullet section (cloudflare-kumo) keep the token table's --accent, --bg, --fg
  const kumoBundle = await loadDesignSystemBundle('cloudflare-kumo');
  for (const budget of [1600, 700]) {
    const out = distillDesignMdForPrompt(kumoBundle.designMd, budget);
    assert.ok(out.length <= budget);
    assert.match(out, /\| `--accent` \|/);
    assert.match(out, /\| `--bg` \|/);
    assert.match(out, /\| `--fg` \|/);
  }

  // 4. Multi-line wrapped bullets (atelier-zero) preserve Coral accent #ed6f5c at 1600 and 700
  const atelierBundle = await loadDesignSystemBundle('atelier-zero');
  for (const budget of [1600, 700]) {
    const out = distillDesignMdForPrompt(atelierBundle.designMd, budget);
    assert.ok(out.length <= budget);
    assert.ok(out.toLowerCase().includes('#ed6f5c'), `atelier-zero (${budget}) must preserve #ed6f5c`);
  }

  // 5. Custom Chinese DESIGN.md with verbose neutrals before the brand accent keeps accent under tight budget
  const zhSpec = [
    '# 海盐青蓝设计规范',
    '',
    '## 视觉气质',
    '清爽冷静的工具型界面，强调数据可读性与留白层次，避免冗余装饰。'.repeat(4),
    '',
    '## 色彩系统',
    '- **主背景** (`#F8FAFC`): 全局画布底色，保持明亮清爽，不带发黄暖调，适合长时间办公查看报表。',
    '- **次级卡片** (`#FFFFFF`): 悬浮卡片与表单面板表面色，通过 1px 细边框与底色拉开层次。',
    '- **主文字** (`#0F172A`): 标题与核心数据主墨色，保持高对比度与沉稳观感。',
    '- **次要文字** (`#475569`): 辅助说明、时间戳与次级标签文字颜色。',
    '- **品牌强调色** (`#0284C7`): 核心主按钮、激活态与关键高亮操作唯一主色。',
    '',
    '## 字体排版',
    '- 中文正文行高 1.65，标题行高 1.35，字距为 0。',
  ].join('\n');
  const zhCompact = distillDesignMdForPrompt(zhSpec, 420);
  assert.ok(zhCompact.length > 0 && zhCompact.length <= 420);
  assert.ok(zhCompact.includes('#0284C7'), 'tight Chinese DESIGN.md distillation must keep 品牌强调色 #0284C7');

  // 6. Edge/tiny budgets never exceed maxChars, never produce unbalanced backticks/fences
  assert.equal(distillDesignMdForPrompt(claudeBundle.designMd, 0), '');
  assert.equal(distillDesignMdForPrompt(claudeBundle.designMd, -50), '');
  for (const tiny of [180, 260, 350]) {
    const out = distillDesignMdForPrompt(claudeBundle.designMd, tiny);
    assert.ok(out.length > 0 && out.length <= tiny, `tiny budget ${tiny} overflowed: ${out.length}`);
    assert.equal((out.match(/^```/gm) || []).length % 2, 0);
  }
});

test('Item 1A: Stage 1 anchor policy defers default/exploring claude prose while keeping explicit locks & custom edits intact', async () => {
  // 1. Pure policy unit checks
  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: undefined,
      isCustom: false,
      prompt: '做一个面向夜间通勤的独立音乐播放器',
    }),
    { deferAnchor: true, deferReason: 'unlocked-default' }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: false,
      isCustom: false,
      prompt: '用 claude 规范做个文学杂志阅读站',
    }),
    { deferAnchor: false }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: false,
      isCustom: false,
      prompt: '不要用 claude，帮我推荐几套深色设计规范',
    }),
    { deferAnchor: true, deferReason: 'unlocked-default' }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: true,
      isCustom: false,
      prompt: '帮我精简一下第一步的产品简报',
    }),
    { deferAnchor: false }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: true,
      isCustom: false,
      prompt: '你可以帮我增加新的视觉设计规范么？',
    }),
    { deferAnchor: true, deferReason: 'exploring-or-creating' }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: true,
      isCustom: false,
      prompt: '帮我推荐几套适合开发者工具的视觉风格',
    }),
    { deferAnchor: true, deferReason: 'exploring-or-creating' }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: true,
      isCustom: false,
      prompt: '在当前项目中帮我推荐几套设计规范',
    }),
    { deferAnchor: true, deferReason: 'exploring-or-creating' }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: true,
      isCustom: false,
      prompt: '按当前需求帮我新建一套视觉设计规范',
    }),
    { deferAnchor: true, deferReason: 'exploring-or-creating' }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: true,
      isCustom: false,
      prompt: '换个深色主题看看',
    }),
    { deferAnchor: true, deferReason: 'exploring-or-creating' }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: true,
      isCustom: false,
      prompt: '基于当前 claude 规范新建一套更明亮的视觉规范',
    }),
    { deferAnchor: false }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'custom-warm-1234',
      designSystemLocked: true,
      isCustom: true,
      prompt: '把刚才的暖白与墨绿强调色收深一点到 #1F4E3D',
    }),
    { deferAnchor: false }
  );

  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'custom-warm-1234',
      designSystemLocked: true,
      isCustom: true,
      prompt: '帮我新建一套深色霓虹风格的视觉设计规范',
    }),
    { deferAnchor: true, deferReason: 'exploring-or-creating' }
  );

  assert.equal(isIdeaDesignSystemExploreOrCreatePrompt('Create a brand-new design system for a fintech app'), true);
  assert.equal(isIdeaDesignSystemExploreOrCreatePrompt('Recommend a visual style for a podcast player'), true);
  assert.equal(isIdeaDesignSystemExploreOrCreatePrompt('把产品名称改成声浪'), false);

  // 2. buildDesignSystemPromptContext omits claude prose when deferred in Idea stage, but keeps it in Prototype/Sketch
  const claudeBundle = await loadDesignSystemBundle('claude');
  const deferredIdeaCtx = buildDesignSystemPromptContext({
    slug: 'claude',
    displayName: 'Claude (Anthropic)',
    isCustom: false,
    designMd: claudeBundle.designMd,
    tokensCss: claudeBundle.tokensCss,
    stage: 'idea',
    deferAnchor: true,
    deferReason: 'unlocked-default',
  });
  assert.equal(deferredIdeaCtx.includes('#f5f4ed'), false);
  assert.equal(deferredIdeaCtx.includes('Parchment'), false);
  assert.equal(deferredIdeaCtx.includes('Anthropic Near Black'), false);
  assert.match(deferredIdeaCtx, /NOT explicitly locked/i);

  const lockedIdeaCtx = buildDesignSystemPromptContext({
    slug: 'claude',
    displayName: 'Claude (Anthropic)',
    isCustom: false,
    designMd: claudeBundle.designMd,
    tokensCss: claudeBundle.tokensCss,
    stage: 'idea',
    deferAnchor: false,
  });
  assert.ok(lockedIdeaCtx.includes('#c96442'), 'locked Idea context must keep #c96442');

  const protoCtxEvenIfFlagPassed = buildDesignSystemPromptContext({
    slug: 'claude',
    displayName: 'Claude (Anthropic)',
    isCustom: false,
    designMd: claudeBundle.designMd,
    tokensCss: claudeBundle.tokensCss,
    stage: 'prototype',
    deferAnchor: true,
  });
  assert.ok(
    protoCtxEvenIfFlagPassed.includes('#f5f4ed') && protoCtxEvenIfFlagPassed.includes('#c96442'),
    'Stage 3 Prototype must never defer active design system prose'
  );
});

test('Item 1A + Item 2: End-to-end Stage 1 streamCloudDesignAgent omits unlocked claude prose, enriches candidates, isolates custom specs, removes Zod defaults, and locks on switch', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-diversity-e2e-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    const wsId = 'ws-diversity-e2e';
    // Seed a historical custom warm-white DS in the workspace to test echo-chamber isolation
    const customWarm = await createCustomDesignSystem(
      {
        name: '暖白与墨绿',
        description: '历史项目的暖白纸感与墨绿规范',
        bgColor: '#F7F6F2',
        inkColor: '#242622',
        accentColor: '#315B47',
        category: '音频极简',
        skipLlmEnrichment: true,
      },
      wsId
    );

    // Verify new project creation keeps 'claude' default unlocked, while explicit lock / non-claude locks
    const defaultProj = await createNewProject('默认新项目', '做一个极简音乐播放器', {
      workspaceId: wsId,
    });
    assert.equal(defaultProj.productGraph.designSystemSlug, 'claude');
    assert.equal(defaultProj.productGraph.designSystemLocked, undefined);

    const lockedClaudeProj = await createNewProject('显式锁Claude', '做一个文学博客', {
      workspaceId: wsId,
      designSystemSlug: 'claude',
      designSystemLocked: true,
    });
    assert.equal(lockedClaudeProj.productGraph.designSystemSlug, 'claude');
    assert.equal(lockedClaudeProj.productGraph.designSystemLocked, true);

    const nonClaudeProj = await createNewProject('深色播放器', '做一个暗夜音乐播放器', {
      workspaceId: wsId,
      designSystemSlug: 'spotify',
    });
    assert.equal(nonClaudeProj.productGraph.designSystemSlug, 'spotify');
    assert.equal(nonClaudeProj.productGraph.designSystemLocked, true);

    // Run Stage 1 on default unlocked 'claude' project and capture systemPrompt + update_product_graph JSON Schema
    let capturedSystem = '';
    let capturedUpdateToolSchema: Record<string, unknown> | null = null;
    let step = 0;
    const mockModel = new MockLanguageModelV1({
      doStream: async (opts) => {
        step += 1;
        if (step === 1) {
          const sysMsg = opts.prompt.find((m) => m.role === 'system');
          capturedSystem = typeof sysMsg?.content === 'string' ? sysMsg.content : '';
          if (opts.mode.type === 'regular' && opts.mode.tools) {
            const upg = opts.mode.tools.find(
              (t): t is Extract<typeof t, { type: 'function' }> =>
                t.type === 'function' && t.name === 'update_product_graph'
            );
            capturedUpdateToolSchema = (upg?.parameters as Record<string, unknown>) || null;
          }
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-upg-1',
                  toolName: 'update_product_graph',
                  args: JSON.stringify({
                    designSystemSlug: 'spotify',
                    tensionCards: [
                      {
                        id: 'dir-dark',
                        title: '暗夜沉浸聆听',
                        tagline: '深色唱片界面，夜间零刺眼',
                        persona: '夜间通勤与晚间工作听众',
                        differentiator: '默认深色唱片沉浸视图，舍弃信息流。',
                        recommendedDesignSystem: 'spotify',
                        // Intentionally omit accentHint -> must derive from spotify swatch (#1ed760), NOT #141413
                      },
                      {
                        id: 'dir-minimal',
                        title: '轻量队列工具',
                        tagline: '桌面端极速搜索与队列管理',
                        persona: '习惯键盘操作的效率用户',
                        differentiator: '单栏搜索队列，无推荐页。',
                        // Intentionally omit BOTH recommendedDesignSystem and accentHint -> must NOT default to claude/#141413
                      },
                    ],
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 100, completionTokens: 80 },
                },
              ],
            }),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已结合夜间聆听场景推荐深色与轻量队列方向。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 120, completionTokens: 30 },
              },
            ],
          }),
        };
      },
    });

    const res = await streamCloudDesignAgent(
      defaultProj,
      {
        projectId: defaultProj.id,
        stage: 'idea',
        prompt: '做一个面向夜间通勤的独立音乐播放器，帮我规划方向并推荐合适的视觉风格',
      },
      () => {},
      undefined,
      { model: mockModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
    );

    // 1. Unlocked default claude must NOT inject claude/DESIGN.md warm parchment prose into Stage 1
    assert.equal(capturedSystem.includes('#f5f4ed'), false, 'must not inject claude Parchment #f5f4ed');
    assert.equal(capturedSystem.includes('Anthropic Near Black'), false, 'must not inject claude prose');
    assert.equal(capturedSystem.includes('Olive Gray'), false, 'must not inject claude Olive Gray prose');
    assert.match(capturedSystem, /NOT explicitly locked/i);

    // 2. Enriched Built-in Catalog metadata with polarity/tone/domain tags BEFORE isolated Workspace Custom group
    assert.match(capturedSystem, /Available Design System Slugs — Built-in Catalog/);
    assert.match(capturedSystem, /spotify \(Spotify · dark · media\)/);
    assert.match(capturedSystem, /vercel \(Vercel · light-crisp · dev\)/);
    assert.match(capturedSystem, /editorial \(Editorial · warm-paper · reading\)/);
    assert.match(capturedSystem, /Workspace Custom Design Systems \(historical custom specs/);
    assert.match(capturedSystem, new RegExp(`${customWarm.slug} \\(暖白与墨绿 · warm-paper · 音频极简\\)`));
    const builtinPos = capturedSystem.indexOf('Available Design System Slugs — Built-in Catalog');
    const customPos = capturedSystem.indexOf('Workspace Custom Design Systems');
    assert.ok(builtinPos >= 0 && customPos > builtinPos, 'Built-in Catalog must precede Workspace Custom section');

    // 3. Multi-polarity guidance & anti-warm-bias instructions present (no single editorial-only example)
    assert.match(capturedSystem, /VISUAL POLARITY & COLOR TEMPERATURE DIVERSITY/);
    assert.match(capturedSystem, /换成 spotify 深色风格/);
    assert.match(capturedSystem, /换成 vercel 极简亮色风格/);
    assert.match(capturedSystem, /Do NOT default unprompted to warm-white background/);

    // 4. Zod schema for tensionCards must NOT carry implicit '#141413' or 'claude' defaults
    assert.ok(capturedUpdateToolSchema, 'expected update_product_graph tool schema');
    const schemaJson = JSON.stringify(capturedUpdateToolSchema);
    assert.equal(schemaJson.includes('"default":"#141413"'), false, 'must remove #141413 Zod default');
    assert.equal(schemaJson.includes('"default":"claude"'), false, 'must remove claude Zod default');

    // 5. Execution results: spotify card gets spotify swatch accent (#1ed760), omitted card stays empty (no #141413 / claude), and project locks spotify
    assert.equal(res.project.productGraph.designSystemSlug, 'spotify');
    assert.equal(res.project.productGraph.designSystemLocked, true);
    assert.equal(res.project.productGraph.tensionCards[0]?.recommendedDesignSystem, 'spotify');
    assert.equal(res.project.productGraph.tensionCards[0]?.accentHint, '#1ed760');
    assert.equal(res.project.productGraph.tensionCards[1]?.recommendedDesignSystem, '');
    assert.equal(res.project.productGraph.tensionCards[1]?.accentHint, '');

    // Concurrent merge preserves designSystemLocked
    const merged = mergeAgentResultIntoLatestProject(defaultProj, res.project, 'idea', defaultProj);
    assert.equal(merged.productGraph.designSystemSlug, 'spotify');
    assert.equal(merged.productGraph.designSystemLocked, true);

    // 6. Locked claude project doing normal brief refinement DOES inject distilled claude DESIGN.md WITH #c96442
    let capturedLockedSystem = '';
    const lockedMock = new MockLanguageModelV1({
      doStream: async (opts) => {
        const sysMsg = opts.prompt.find((m) => m.role === 'system');
        capturedLockedSystem = typeof sysMsg?.content === 'string' ? sysMsg.content : '';
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '好的，保持当前规范并收紧简报。' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 50, completionTokens: 20 } },
            ],
          }),
        };
      },
    });
    await streamCloudDesignAgent(
      lockedClaudeProj,
      {
        projectId: lockedClaudeProj.id,
        stage: 'idea',
        prompt: '帮我把产品简报改得更聚焦一点',
      },
      () => {},
      undefined,
      { model: lockedMock, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
    );
    assert.match(capturedLockedSystem, /Active Design System \(claude, built-in/);
    assert.ok(capturedLockedSystem.includes('#c96442'), 'locked claude Stage 1 context must preserve #c96442');

    // 7. Locked claude project asking to create a brand-new design system STILL defers claude prose
    let capturedCreateSystem = '';
    const createMock = new MockLanguageModelV1({
      doStream: async (opts) => {
        const sysMsg = opts.prompt.find((m) => m.role === 'system');
        capturedCreateSystem = typeof sysMsg?.content === 'string' ? sysMsg.content : '';
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '好的，准备新建规范。' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 50, completionTokens: 20 } },
            ],
          }),
        };
      },
    });
    await streamCloudDesignAgent(
      lockedClaudeProj,
      {
        projectId: lockedClaudeProj.id,
        stage: 'idea',
        prompt: '你可以帮我新增一套全新的视觉设计规范么？',
      },
      () => {},
      undefined,
      { model: createMock, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
    );
    assert.equal(capturedCreateSystem.includes('#f5f4ed'), false);
    assert.equal(capturedCreateSystem.includes('Anthropic Near Black'), false);
    assert.match(capturedCreateSystem, /creating a brand-new design system/i);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => undefined);
  }
});

test('Item 2: Candidate metadata formatters and tensionShuffle prompt enrich polarity/tone/category and separate custom specs', () => {
  assert.equal(inferDesignSystemToneTag({ bg: '#121212' }), 'dark');
  assert.equal(inferDesignSystemToneTag({ bg: '#ffffff' }), 'light-crisp');
  assert.equal(inferDesignSystemToneTag({ bg: '#f5f8ff' }), 'light-cool');
  assert.equal(inferDesignSystemToneTag({ bg: '#fbf7f0' }), 'warm-paper');
  assert.equal(inferDesignSystemToneTag({ bg: '#f2f1ed' }), 'warm-paper');
  assert.equal(inferDesignSystemToneTag(undefined), '');

  assert.equal(
    formatDesignSystemCandidateEntry({
      slug: 'spotify',
      name: 'Spotify',
      category: 'Media & Consumer',
      swatch: { bg: '#121212', accent: '#1ed760', ink: '#ffffff' },
    }),
    'spotify (Spotify · dark · media)'
  );
  assert.equal(
    formatDesignSystemCandidateEntry({
      slug: 'vercel',
      name: 'Vercel',
      category: 'Developer Tools',
      swatch: { bg: '#ffffff', accent: '#0070f3', ink: '#171717' },
    }),
    'vercel (Vercel · light-crisp · dev)'
  );
  assert.equal(
    formatDesignSystemCandidateEntry({
      slug: 'editorial',
      name: 'Editorial',
      category: 'Creative & Artistic',
      swatch: { bg: '#fbf7f0', accent: '#9a5a2f', ink: '#1f1a16' },
    }),
    'editorial (Editorial · warm-paper · reading)'
  );

  // Even when 20 custom items precede 35 built-ins, ALL built-ins stay in Built-in Catalog before custom specs
  const manyCustoms = Array.from({ length: 20 }, (_, i) => ({
    slug: `custom-old-${i}`,
    name: `旧自建${i}`,
    category: '自定义品牌',
    swatch: { bg: '#f7f6f2', accent: '#315b47', ink: '#242622' },
    isCustom: true,
  }));
  const builtins = [
    { slug: 'spotify', name: 'Spotify', category: 'Media & Consumer', swatch: { bg: '#121212' } },
    { slug: 'vercel', name: 'Vercel', category: 'Developer Tools', swatch: { bg: '#ffffff' } },
  ];
  const formatted = formatAvailableDesignSystemsForPrompt([...manyCustoms, ...builtins]);
  assert.ok(formatted.indexOf('spotify (Spotify · dark · media)') < formatted.indexOf('custom-old-0'));
  assert.match(formatted, /do NOT treat them as default recommendations/i);

  // buildShuffleTensionPrompt includes enriched polarity metadata & isolates custom specs
  const shufflePrompt = buildShuffleTensionPrompt({
    projectName: '测试项目',
    brief: '做一个夜间播客与音频工具',
    targetCard: {
      id: 't1',
      title: '方向A',
      tagline: '原简介',
      persona: '听众',
      differentiator: '原差异',
      accentHint: '#1ed760',
      recommendedDesignSystem: 'spotify',
    },
    siblingCards: [],
    availableDesignSystems: [
      {
        slug: 'custom-warm-1',
        name: '暖白与墨绿',
        category: '音频极简',
        swatch: { bg: '#F7F6F2', accent: '#315B47', ink: '#242622' },
        isCustom: true,
      },
      {
        slug: 'spotify',
        name: 'Spotify',
        category: 'Media & Consumer',
        swatch: { bg: '#121212', accent: '#1ed760', ink: '#ffffff' },
      },
      {
        slug: 'vercel',
        name: 'Vercel',
        category: 'Developer Tools',
        swatch: { bg: '#ffffff', accent: '#0070f3', ink: '#171717' },
      },
    ],
  });
  assert.match(shufflePrompt, /spotify\(Spotify · dark · media\)/);
  assert.match(shufflePrompt, /vercel\(Vercel · light-crisp · dev\)/);
  assert.match(shufflePrompt, /工作区历史自建规范（仅在风格真正契合当前产品时复用，不要作为默认推荐）/);
  assert.ok(
    shufflePrompt.indexOf('spotify(Spotify · dark · media)') <
      shufflePrompt.indexOf('custom-warm-1(暖白与墨绿 · warm-paper · 音频极简)')
  );
});

test('Item 3: Built-in top-20 catalog rebalances dark/light-crisp/warm polarity while keeping claude #1, and Step 04 promotes activeRecommendedSlug alongside activeDsItem', async () => {
  const repoRoot = process.cwd();
  const [catalogRaw, extractScriptSrc, workspaceSrc] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'assets/catalog.json'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'scripts/extract-open-design-assets.mjs'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
  ]);

  const catalog = JSON.parse(catalogRaw) as { designSystems: DesignSystemCatalogItem[] };
  const match = extractScriptSrc.match(/const SELECTED_DESIGN_SYSTEMS = \[([\s\S]*?)\];/);
  assert.ok(match, 'extract script must declare SELECTED_DESIGN_SYSTEMS');
  const scriptSlugs = Array.from(
    match[1].replace(/\/\/.*$/gm, '').matchAll(/'([a-z0-9-]+)'/g),
    (m) => m[1]
  );

  // 1. Exact 1-to-1 ordering parity between extract script and catalog.json across all 35 built-ins
  assert.equal(catalog.designSystems.length, 35);
  assert.deepEqual(
    catalog.designSystems.map((d) => d.slug),
    scriptSlugs
  );
  assert.equal(catalog.designSystems[0].slug, 'claude', 'claude must remain #1 default slug');

  // 2. Top 20 is genuinely mixed across dark, crisp light/cool, and warm editorial specs
  const top20 = catalog.designSystems.slice(0, 20);
  const top20Slugs = new Set(top20.map((d) => d.slug));
  const darkCount = top20.filter((d) => isDarkHexColor(d.swatch.bg)).length;
  const crispLightOrCoolCount = top20.filter((d) => {
    const tone = inferDesignSystemToneTag(d.swatch);
    return tone === 'light-crisp' || tone === 'light-cool';
  }).length;
  const warmCount = top20.filter((d) => inferDesignSystemToneTag(d.swatch) === 'warm-paper').length;

  assert.ok(darkCount >= 5, `Top 20 must include >= 5 dark design systems (got ${darkCount})`);
  assert.ok(crispLightOrCoolCount >= 8, `Top 20 must include >= 8 crisp light/cool systems (got ${crispLightOrCoolCount})`);
  assert.ok(warmCount >= 2 && warmCount <= 5, `Top 20 warm specs should stay balanced (got ${warmCount})`);
  for (const required of ['claude', 'spotify', 'raycast', 'framer', 'supabase', 'vercel', 'stripe', 'apple', 'github', 'editorial']) {
    assert.ok(top20Slugs.has(required), `Top 20 must include "${required}"`);
  }

  // 3. Step 04 buildVisibleIdeaDesignSystems promotes BOTH activeDsItem and activeRecommendedSlug cleanly
  const items = catalog.designSystems;
  // 3a. Active is #0 (claude), recommended is #25 (glassmorphism, outside top 20)
  const visRecOutside = buildVisibleIdeaDesignSystems({
    designSystems: items,
    showAll: false,
    activeItem: items[0],
    recommendedSlug: items[25].slug,
    limit: 20,
  });
  assert.equal(visRecOutside.length, 20);
  assert.equal(new Set(visRecOutside.map((d) => d.slug)).size, 20);
  assert.ok(visRecOutside.some((d) => d.slug === items[0].slug));
  assert.ok(visRecOutside.some((d) => d.slug === items[25].slug), 'lower-ranked recommended DS must be promoted into top 20');

  // 3b. Active sits at index 19 (tail of top 20) AND recommended sits at index 28 -> BOTH must stay visible!
  const visTailCollision = buildVisibleIdeaDesignSystems({
    designSystems: items,
    showAll: false,
    activeItem: items[19],
    recommendedSlug: items[28].slug,
    limit: 20,
  });
  assert.equal(visTailCollision.length, 20);
  assert.equal(new Set(visTailCollision.map((d) => d.slug)).size, 20);
  assert.ok(visTailCollision.some((d) => d.slug === items[19].slug), 'active item at index 19 must not be evicted');
  assert.ok(visTailCollision.some((d) => d.slug === items[28].slug), 'recommended item at index 28 must be promoted');

  // 3c. Recommended sits at index 19 AND active sits at index 28 -> BOTH must stay visible!
  const visReverseCollision = buildVisibleIdeaDesignSystems({
    designSystems: items,
    showAll: false,
    activeItem: items[28],
    recommendedSlug: items[19].slug,
    limit: 20,
  });
  assert.equal(visReverseCollision.length, 20);
  assert.equal(new Set(visReverseCollision.map((d) => d.slug)).size, 20);
  assert.ok(visReverseCollision.some((d) => d.slug === items[28].slug));
  assert.ok(visReverseCollision.some((d) => d.slug === items[19].slug));

  // 3d. BOTH active (#24) and recommended (#30) outside top 20 -> BOTH promoted with exact length 20
  const visBothOutside = buildVisibleIdeaDesignSystems({
    designSystems: items,
    showAll: false,
    activeItem: items[24],
    recommendedSlug: items[30].slug,
    limit: 20,
  });
  assert.equal(visBothOutside.length, 20);
  assert.equal(new Set(visBothOutside.map((d) => d.slug)).size, 20);
  assert.equal(visBothOutside[0].slug, items[24].slug);
  assert.equal(visBothOutside[1].slug, items[30].slug);

  // 3e. Active and recommended point to the SAME item outside top 20 (case-insensitive) -> promoted once, no duplicate
  const visSameOutside = buildVisibleIdeaDesignSystems({
    designSystems: items,
    showAll: false,
    activeItem: items[24],
    recommendedSlug: items[24].slug.toUpperCase(),
    limit: 20,
  });
  assert.equal(visSameOutside.length, 20);
  assert.equal(new Set(visSameOutside.map((d) => d.slug)).size, 20);
  assert.equal(visSameOutside[0].slug, items[24].slug);

  // 3f. showAll: true returns full 35-item catalog
  const visAll = buildVisibleIdeaDesignSystems({
    designSystems: items,
    showAll: true,
    activeItem: items[24],
    recommendedSlug: items[30].slug,
    limit: 20,
  });
  assert.equal(visAll.length, 35);

  // 3g. Workspace custom design systems shifting built-ins past index 20 still promote recommended dark spec
  const customPrefix: DesignSystemCatalogItem[] = Array.from({ length: 4 }, (_, i) => ({
    id: `custom-ws-${i}`,
    slug: `custom-ws-${i}`,
    name: `自建规范 ${i}`,
    category: '自定义品牌',
    description: '测试自建规范',
    swatch: { accent: '#315B47', bg: '#F7F6F2', ink: '#242622' },
    files: ['DESIGN.md', 'tokens.css'],
    hasComponentsHtml: true,
    isCustom: true,
  }));
  const withCustoms = [...customPrefix, ...items];
  const clickhouseIdx = withCustoms.findIndex((d) => d.slug === 'clickhouse');
  assert.ok(clickhouseIdx >= 20, 'custom prefix should shift clickhouse past top 20');
  const visShifted = buildVisibleIdeaDesignSystems({
    designSystems: withCustoms,
    showAll: false,
    activeItem: withCustoms.find((d) => d.slug === 'claude') || null,
    recommendedSlug: 'clickhouse',
    limit: 20,
  });
  assert.equal(visShifted.length, 20);
  assert.ok(
    visShifted.some((d) => d.slug === 'clickhouse'),
    'shifted recommended dark spec clickhouse must be promoted into visible top-20 grid'
  );

  // 4. ProjectRightWorkspace wires buildVisibleIdeaDesignSystems with activeDsItem & activeRecommendedSlug
  assert.match(workspaceSrc, /buildVisibleIdeaDesignSystems\(/);
  assert.match(workspaceSrc, /recommendedSlug:\s*activeRecommendedSlug/);

  // 5. POST /api/projects honors explicit designSystemLocked while keeping default claude unlocked
  const prevDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-api-lock-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  try {
    const projectsRoute = await import('../apps/web/app/api/projects/route.ts');
    const unlockedRes = await projectsRoute.POST(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '未锁默认',
          brief: '音乐播放器',
          designSystemSlug: 'claude',
          designSystemLocked: false,
        }),
      })
    );
    assert.equal(unlockedRes.status, 201);
    const unlockedJson = (await unlockedRes.json()) as { project: ProjectRecord };
    assert.equal(unlockedJson.project.productGraph.designSystemSlug, 'claude');
    assert.equal(unlockedJson.project.productGraph.designSystemLocked, undefined);

    const lockedRes = await projectsRoute.POST(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '已锁默认',
          brief: '文学专栏',
          designSystemSlug: 'claude',
          designSystemLocked: true,
        }),
      })
    );
    assert.equal(lockedRes.status, 201);
    const lockedJson = (await lockedRes.json()) as { project: ProjectRecord };
    assert.equal(lockedJson.project.productGraph.designSystemSlug, 'claude');
    assert.equal(lockedJson.project.productGraph.designSystemLocked, true);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    if (prevDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDir;
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => undefined);
  }
});

test('Review Regressions: multi-table & tight-700 distillation, custom edit vs create/reject policy, tensionShuffle swatch accent, and Hero preview lock', async () => {
  // 1. Multi-table Slack DESIGN.md keeps primary accent (#4A154B), canvas bg (#FFFFFF), and primary text (#1D1C1D) at 1600 AND 700
  const slackBundle = await loadDesignSystemBundle('slack');
  for (const budget of [1600, 700]) {
    const out = distillDesignMdForPrompt(slackBundle.designMd, budget);
    assert.ok(out.length > 0 && out.length <= budget, `slack @${budget} overflowed: ${out.length}`);
    assert.ok(out.toLowerCase().includes('#4a154b'), `slack @${budget} must keep #4A154B`);
    assert.ok(out.toLowerCase().includes('#ffffff'), `slack @${budget} must keep #FFFFFF primary bg`);
    assert.ok(out.toLowerCase().includes('#1d1c1d'), `slack @${budget} must keep #1D1C1D primary text`);
  }

  // 2. Airbnb, Arc, Coinbase, Cohere, and style-foundation specs (bento/brutalism/editorial) preserve primary accent + bg + ink at 700
  const checks700: Array<{ slug: string; mustInclude: string[] }> = [
    { slug: 'airbnb', mustInclude: ['#ff385c', '#ffffff', '#222222'] },
    { slug: 'arc', mustInclude: ['#ff5f5f', '#1a1a1f', 'rgba(255, 255, 255, 0.7)'] },
    { slug: 'coinbase', mustInclude: ['#0052ff', '#ffffff', '#0a0b0d'] },
    { slug: 'cohere', mustInclude: ['#1863dc', '#ffffff', '#000000'] },
    { slug: 'bento', mustInclude: ['#fad4c0', '#fff5e6', '#111827'] },
    { slug: 'brutalism', mustInclude: ['#dd614c', '#ffffff', '#111827'] },
    { slug: 'editorial', mustInclude: ['#111111', '#ffffff', '#111827'] },
  ];
  for (const { slug, mustInclude } of checks700) {
    const bundle = await loadDesignSystemBundle(slug);
    const out = distillDesignMdForPrompt(bundle.designMd, 700);
    assert.ok(out.length > 0 && out.length <= 700, `${slug} @700 overflowed: ${out.length}`);
    for (const token of mustInclude) {
      assert.ok(
        out.toLowerCase().includes(token.toLowerCase()),
        `${slug} @700 must preserve ${token}\n---\n${out}`
      );
    }
  }

  // 3. Claude @1600 prioritizes core surfaces (#f5f4ed, #faf9f5, #e8e6dc) over Error Crimson (#b53333)
  const claudeBundle = await loadDesignSystemBundle('claude');
  const claude1600 = distillDesignMdForPrompt(claudeBundle.designMd, 1600);
  assert.ok(claude1600.toLowerCase().includes('#c96442'));
  assert.ok(claude1600.toLowerCase().includes('#f5f4ed'));
  assert.ok(claude1600.toLowerCase().includes('#e8e6dc'));
  assert.equal(claude1600.toLowerCase().includes('#b53333'), false, 'Error Crimson should yield to core Claude surfaces under 1600 budget');

  // 4. Stage 1 anchor policy: editing/inspecting existing custom spec MUST NOT hide it, while subtle create/explore/reject prompts MUST defer
  const mustKeepActivePrompts = [
    '把刚才新建的视觉规范主色改成天蓝',
    '把这套新建的设计规范圆角改小',
    '帮我修改刚生成的视觉规范的字体',
    '把刚才选中的设计规范微调一下圆角',
    '把刚才定制的品牌视觉规范的按钮改圆润点',
    '看看当前设计规范有哪些颜色',
    '帮我看看这套视觉规范的配色',
    'Edit the newly created design system accent color',
    'Show me the current design system palette',
  ];
  for (const prompt of mustKeepActivePrompts) {
    assert.deepEqual(
      resolveIdeaDesignSystemAnchorPolicy({
        designSystemSlug: 'custom-brand-1234',
        designSystemLocked: true,
        isCustom: true,
        prompt,
      }),
      { deferAnchor: false },
      `editing/inspecting prompt must keep active custom DS: "${prompt}"`
    );
  }

  const mustDeferLockedClaudePrompts = [
    '根据我上传的参考图新建一套规范',
    '你可以帮我新增一套规范么',
    '新建一套深色主题',
    '帮我做一套新的配色方案',
    '给我几个视觉方向',
    '换个更有科技感的风格',
    '不要用 claude 了',
    '别再用暖白风格了',
    '在 claude 之外再推荐几套设计规范',
    'Create a design system for this fintech app',
    'Design a dark theme for this app',
    'Build a custom palette for this tool',
    'Switch to a dark theme',
  ];
  for (const prompt of mustDeferLockedClaudePrompts) {
    assert.deepEqual(
      resolveIdeaDesignSystemAnchorPolicy({
        designSystemSlug: 'claude',
        designSystemLocked: true,
        isCustom: false,
        prompt,
      }),
      { deferAnchor: true, deferReason: 'exploring-or-creating' },
      `explore/create/reject prompt must defer locked claude: "${prompt}"`
    );
  }

  // Explicit @design-system contextRef preserves active spec on unlocked claude unless rejecting it
  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: false,
      isCustom: false,
      hasExplicitDesignSystemRef: true,
      prompt: '按这个规范帮我规划一个文学阅读站',
    }),
    { deferAnchor: false }
  );
  assert.deepEqual(
    resolveIdeaDesignSystemAnchorPolicy({
      designSystemSlug: 'claude',
      designSystemLocked: false,
      isCustom: false,
      hasExplicitDesignSystemRef: true,
      prompt: '不要用 claude，重新推荐深色风格',
    }),
    { deferAnchor: true, deferReason: 'unlocked-default' }
  );

  // 5. Tone inference & custom-* slug isolation edge cases
  assert.equal(inferDesignSystemToneTag({ bg: '#f5f4edff' }), 'warm-paper');
  assert.equal(inferDesignSystemToneTag({ bg: 'rgb(245, 244, 237)' }), 'warm-paper');
  assert.equal(inferDesignSystemToneTag({ bg: '#fff0f5' }), 'light-crisp', 'light pink (b > g) must not be tagged warm-paper');
  const implicitCustomFmt = formatAvailableDesignSystemsForPrompt([
    { slug: 'custom-unflagged-1', name: '未标自定义', swatch: { bg: '#f7f6f2' } },
    { slug: 'spotify', name: 'Spotify', category: 'Media & Consumer', swatch: { bg: '#121212' } },
  ]);
  assert.ok(
    implicitCustomFmt.indexOf('spotify (Spotify · dark · media)') <
      implicitCustomFmt.indexOf('custom-unflagged-1'),
    'custom-* slugs must always be isolated into Workspace Custom section even when isCustom is omitted'
  );

  // 6. parseShuffledTensionCardJson derives swatch accent when switching DS without accentHint and removes '#141413' fallback
  const oldWarmCard = {
    id: 'dir-1',
    title: '旧方向',
    tagline: '旧简介',
    persona: '听众',
    differentiator: '旧差异',
    accentHint: '#141413',
    recommendedDesignSystem: 'claude',
  };
  const validSlugs = new Set(['claude', 'spotify', 'vercel']);
  const swatchMap = new Map([
    ['claude', '#c96442'],
    ['spotify', '#1ed760'],
    ['vercel', '#0070f3'],
  ]);
  const shuffledToSpotify = parseShuffledTensionCardJson(
    JSON.stringify({
      title: '暗夜沉浸聆听',
      tagline: '深色唱片视图',
      persona: '夜间听众',
      differentiator: '纯暗色播放器',
      recommendedDesignSystem: 'spotify',
    }),
    oldWarmCard,
    validSlugs,
    swatchMap
  );
  assert.equal(shuffledToSpotify.recommendedDesignSystem, 'spotify');
  assert.equal(shuffledToSpotify.accentHint, '#1ed760', 'must derive spotify swatch accent instead of keeping #141413');

  const shuffledEmptyFallback = parseShuffledTensionCardJson(
    JSON.stringify({
      title: '极简队列',
      tagline: '轻量化播放列表',
      persona: '桌面办公用户',
      differentiator: '纯键盘操作',
      recommendedDesignSystem: 'vercel',
    }),
    { ...oldWarmCard, accentHint: '' },
    validSlugs
  );
  assert.equal(shuffledEmptyFallback.recommendedDesignSystem, 'vercel');
  assert.equal(shuffledEmptyFallback.accentHint, '', 'must never default omitted accentHint to #141413');

  // 7. OpenDesignApp DesignSystemPreviewModal.onApply locks hero selection via handleSelectHeroDs
  const appSrc = await fs.readFile(
    path.join(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );
  const previewModalStart = appSrc.indexOf('<DesignSystemPreviewModal');
  const previewModalEnd = appSrc.indexOf('onUpdated=', previewModalStart);
  assert.ok(previewModalStart >= 0 && previewModalEnd > previewModalStart);
  const previewOnApplyBlock = appSrc.slice(previewModalStart, previewModalEnd);
  assert.match(previewOnApplyBlock, /handleSelectHeroDs\(item\.slug\)/);
  assert.equal(previewOnApplyBlock.includes('setHeroSelectedDs(item.slug)'), false);
});
