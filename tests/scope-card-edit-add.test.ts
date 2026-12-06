import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  addScopeOptionToProject,
  applyScopeOptionUpdate,
  buildWireframePromptDirective,
  computeIdeaContentRev,
  diffIdeaChanges,
  evaluateStageWorkflow,
  getEffectiveIdeaScope,
  normalizeLegacyIdeaTraceLabel,
  removeScopeOptionFromProject,
  sanitizeIdeaSurfaceForDisplay,
  STAGE_META,
  WIREFRAME_LAYOUT_OPTIONS,
} from '../packages/shared/src/index';
import {
  buildConversationHistory,
  buildIdeaFeaturePromptContext,
  buildPrototypeStageSystemRules,
  buildSketchStageSystemRules,
  formatIdeaFeatureActionLabel,
  sanitizeIdeaFeatureTag,
  sanitizeIdeaFeatureTitle,
  streamCloudDesignAgent,
} from '../packages/agent-core/src/orchestrator';
import { ProjectChatPane } from '../apps/web/src/components/od/ProjectChatPane';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace';
import type {
  AgentStreamEvent,
  AssetCatalog,
  GenUIDecisionSurface,
  ProjectRecord,
} from '../packages/shared/src/index';

function makeProject(surface?: GenUIDecisionSurface | null): ProjectRecord {
  const now = new Date().toISOString();
  const defaultSurface: GenUIDecisionSurface = {
    id: 'scope-v1',
    stage: 'idea',
    kind: 'multi-choice',
    title: '首版功能范围',
    options: [
      { id: 'opt-list', label: '选曲列表', description: '浏览示例歌曲，点击开始播放。' },
      { id: 'opt-player', label: '播放控制', description: '播放、暂停、切歌与进度拖动。' },
      { id: 'opt-search', label: '歌曲搜索', description: '按歌名或艺人筛选当前曲库。' },
    ],
    defaultSelected: ['opt-list', 'opt-player'],
  };

  return {
    id: 'proj-test-scope',
    workspaceId: 'ws-test',
    name: '独立音乐播放器',
    createdAt: now,
    updatedAt: now,
    activeStage: 'idea',
    activeScreenFilePath: 'index.html',
    productGraph: {
      brief: '做一个干净专注的音乐播放器',
      tensionCards: [
        {
          id: 't-focus',
          title: '专心听一首',
          tagline: '打开就是正在播放。',
          persona: '备考学生',
          differentiator: '以正在播放页为首页。',
          accentHint: '#141413',
          recommendedDesignSystem: 'apple',
        },
      ],
      activeTensionId: 't-focus',
      designSystemSlug: 'apple',
      wireframeTemplateSlug: 'wireframe-sketch',
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
      },
      screens: [],
      genuiSurfaces: surface === null ? [] : [surface ?? defaultSurface],
    },
    sketchSceneJson: JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [{ id: 'el-1', type: 'rectangle', x: 10, y: 10, width: 100, height: 60 }],
      appState: {},
    }),
    files: { 'index.html': '<!doctype html><html><body>demo</body></html>' },
    messages: [],
    critiques: [],
    comments: [],
    versions: [],
    stageSync: {},
  };
}

test('applyScopeOptionUpdate mutates only target block, trims fields, and triggers stageSync only for selected blocks', () => {
  const project = makeProject();
  const revBefore = computeIdeaContentRev(project.productGraph);

  // 1. Editing an UNSELECTED block preserves siblings and does NOT dirty stageSync
  const afterUnselected = applyScopeOptionUpdate(project, 'scope-v1', 'opt-search', {
    label: '全库检索',
    description: '按歌名、专辑或艺人即时过滤。',
    tag: '可选',
  });
  const s1 = afterUnselected.productGraph.genuiSurfaces[0];
  assert.deepEqual(
    s1.options.map((o) => o.id),
    ['opt-list', 'opt-player', 'opt-search']
  );
  assert.equal(s1.options[0].label, '选曲列表');
  assert.equal(s1.options[2].label, '全库检索');
  assert.equal(s1.options[2].description, '按歌名、专辑或艺人即时过滤。');
  assert.equal(s1.options[2].tag, '可选');
  assert.equal(afterUnselected.stageSync?.sketchSyncedIdeaRev, undefined);
  assert.equal(evaluateStageWorkflow(afterUnselected).sketchStaleFromIdea, false);
  assert.equal(computeIdeaContentRev(afterUnselected.productGraph), revBefore);

  // 2. Editing a SELECTED block updates content and triggers downstream drift baseline
  const afterSelected = applyScopeOptionUpdate(project, 'scope-v1', 'opt-list', {
    label: '精选曲单列表',
    description: '  ',
    tag: '',
  });
  const s2 = afterSelected.productGraph.genuiSurfaces[0];
  assert.equal(s2.options[0].label, '精选曲单列表');
  assert.equal(s2.options[0].description, undefined, 'blank description should be cleared cleanly');
  assert.equal(s2.options[0].tag, undefined);
  assert.equal(afterSelected.stageSync?.sketchSyncedIdeaRev, revBefore);
  assert.equal(evaluateStageWorkflow(afterSelected).sketchStaleFromIdea, true);
  assert.notEqual(computeIdeaContentRev(afterSelected.productGraph), revBefore);

  // 3. Blank label or no-op keeps original state unchanged
  assert.equal(applyScopeOptionUpdate(project, 'scope-v1', 'opt-list', { label: '   ' }), project);
  assert.equal(applyScopeOptionUpdate(project, 'scope-v1', 'missing-id', { label: 'X' }), project);
});

test('addScopeOptionToProject preserves defaultSelected items, auto-checks new block, and bootstraps empty checklists', () => {
  // 1. Existing surface using defaultSelected (resolvedValue initially undefined)
  const project = makeProject();
  const revBefore = computeIdeaContentRev(project.productGraph);
  const added = addScopeOptionToProject(project, 'scope-v1', {
    label: '  歌词同步  ',
    description: '跟随播放进度高亮当前歌词。',
    tag: '体验',
  });
  assert.ok(added);
  const surface = added.project.productGraph.genuiSurfaces[0];
  assert.equal(surface.options.length, 4);
  assert.equal(surface.options[3].label, '歌词同步');
  assert.equal(surface.options[3].tag, '体验');
  assert.deepEqual(
    surface.resolvedValue,
    ['opt-list', 'opt-player', added.option.id],
    'must preserve prior defaultSelected items alongside the newly added block'
  );
  assert.equal(added.project.stageSync?.sketchSyncedIdeaRev, revBefore);
  assert.equal(evaluateStageWorkflow(added.project).sketchStaleFromIdea, true);

  // 2. Empty project with zero genuiSurfaces bootstraps a fresh idea multi-choice checklist
  const emptyProject = makeProject(null);
  const created = addScopeOptionToProject(emptyProject, null, {
    label: '离线缓存',
    description: '缓存常听专辑，无网也可播放。',
  });
  assert.ok(created);
  assert.equal(created.project.productGraph.genuiSurfaces.length, 1);
  const createdSurface = created.project.productGraph.genuiSurfaces[0];
  assert.equal(createdSurface.stage, 'idea');
  assert.equal(createdSurface.kind, 'multi-choice');
  assert.equal(createdSurface.title, '产品功能');
  assert.equal(createdSurface.options.length, 1);
  assert.deepEqual(createdSurface.resolvedValue, [created.option.id]);

  // 3. Blank label returns null
  assert.equal(addScopeOptionToProject(project, 'scope-v1', { label: '   ' }), null);
});

test('removeScopeOptionFromProject keeps at least one block and repairs resolvedValue safely', () => {
  const project = makeProject({
    id: 'scope-v1',
    stage: 'idea',
    kind: 'multi-choice',
    title: '首版功能范围',
    options: [
      { id: 'opt-a', label: '模块 A' },
      { id: 'opt-b', label: '模块 B' },
    ],
    resolvedValue: ['opt-a'],
  });

  // Removing the only selected block falls back resolvedValue to the remaining option
  const afterRemove = removeScopeOptionFromProject(project, 'scope-v1', 'opt-a');
  const s = afterRemove.productGraph.genuiSurfaces[0];
  assert.deepEqual(
    s.options.map((o) => o.id),
    ['opt-b']
  );
  assert.deepEqual(s.resolvedValue, ['opt-b']);
  assert.equal(evaluateStageWorkflow(afterRemove).sketchStaleFromIdea, true);

  // Refuses to remove the last remaining block
  const refuseLast = removeScopeOptionFromProject(afterRemove, 'scope-v1', 'opt-b');
  assert.equal(refuseLast, afterRemove);
});

test('GenUISurfaceCard and Workspace satisfy inline edit/add DOM & accessibility contracts', () => {
  const cardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'packages/open-design-kit/src/genui/GenUISurfaceCard.tsx'),
    'utf8'
  );
  const workspaceSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );

  assert.match(cardSrc, /role="button"/);
  assert.match(cardSrc, /data-scope-option=\{opt\.id\}/);
  assert.match(cardSrc, /data-scope-edit=\{opt\.id\}/);
  assert.match(cardSrc, /data-scope-delete=\{opt\.id\}/);
  assert.match(cardSrc, /data-scope-add-trigger="true"/);
  assert.match(cardSrc, /data-scope-add-form="true"/);
  assert.match(cardSrc, /items-start/);
  assert.match(workspaceSrc, /onUpdateOption=\{onUpdateIdeaScopeOption\}/);
  assert.match(workspaceSrc, /onAddOption=\{onAddIdeaScopeOption\}/);
  assert.match(workspaceSrc, /onDeleteOption=\{onDeleteIdeaScopeOption\}/);
});

test('Step 03 product feature copy & prompts eliminate 首版/首版范围/方向取舍/v1 scope across all 4 layers', () => {
  // 1. Legacy persisted surface.title sanitization (zero leakage into prompts or chat tool steps)
  assert.equal(sanitizeIdeaFeatureTitle('首版功能范围'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('首版功能范围（v1）'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('产品功能(v1.0)'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('首版范围'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('首版功能模块'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('首版范围确认'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('首版功能范围确认'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('首版范围决策卡'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('功能范围决策卡'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('首版功能决策卡'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('V1 Scope Checklist'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('Feature Scope'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('Scope Checklist'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('v1 功能范围'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('范围决策'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('范围功能'), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle(''), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle(null), '产品功能');
  assert.equal(sanitizeIdeaFeatureTitle('独立播客首版功能范围'), '独立播客功能');
  assert.equal(sanitizeIdeaFeatureTitle('播客v1功能范围'), '播客功能');
  assert.equal(sanitizeIdeaFeatureTitle('核心功能模块'), '核心功能模块');
  assert.equal(sanitizeIdeaFeatureTitle('核心功能模块范围'), '核心功能模块');
  assert.equal(sanitizeIdeaFeatureTitle('v1.0 核心模块范围'), '核心模块');
  assert.equal(sanitizeIdeaFeatureTitle('首版先做好选歌和播放'), '先做好选歌和播放');
  assert.equal(
    sanitizeIdeaFeatureTitle('首版做哪几块（按自由拖拽画布重切）'),
    '做哪几块（按自由拖拽画布重切）'
  );
  assert.equal(sanitizeIdeaFeatureTitle('API v1 文档管理'), 'API v1 文档管理');
  assert.equal(sanitizeIdeaFeatureTitle('API v1 功能'), 'API v1 功能');

  // Option tag sanitization strips legacy 首版/v1 prefixes & punctuation while preserving 核心/可选
  assert.equal(sanitizeIdeaFeatureTag('核心'), '核心');
  assert.equal(sanitizeIdeaFeatureTag('可选'), '可选');
  assert.equal(sanitizeIdeaFeatureTag('可后置'), '可后置');
  assert.equal(sanitizeIdeaFeatureTag('首版必做'), '核心');
  assert.equal(sanitizeIdeaFeatureTag('首版核心'), '核心');
  assert.equal(sanitizeIdeaFeatureTag('首版必选'), '核心');
  assert.equal(sanitizeIdeaFeatureTag('首版·核心'), '核心');
  assert.equal(sanitizeIdeaFeatureTag('首版 - 核心'), '核心');
  assert.equal(sanitizeIdeaFeatureTag('首版（核心）'), '核心');
  assert.equal(sanitizeIdeaFeatureTag('首版可选'), '可选');
  assert.equal(sanitizeIdeaFeatureTag('非首版'), '可选');
  assert.equal(sanitizeIdeaFeatureTag('首版后'), '可选');
  assert.equal(sanitizeIdeaFeatureTag('（首版）'), undefined);
  assert.equal(sanitizeIdeaFeatureTag('首版'), undefined);
  assert.equal(sanitizeIdeaFeatureTag('v1'), undefined);
  assert.equal(sanitizeIdeaFeatureTag('v1 核心'), '核心');
  assert.equal(sanitizeIdeaFeatureTag('v1 · 可选'), '可选');
  assert.equal(sanitizeIdeaFeatureTag('v1/核心'), '核心');

  // Legacy system trace normalization (zero disk mutation, clean UI & multi-turn [Executed: ...])
  assert.equal(normalizeLegacyIdeaTraceLabel('更新首版范围决策卡：首版功能范围'), '更新产品功能');
  assert.equal(
    normalizeLegacyIdeaTraceLabel('更新首版范围选项：首版功能范围（v1）'),
    '更新产品功能'
  );
  assert.equal(
    normalizeLegacyIdeaTraceLabel('更新首版范围决策卡：首版先做好选歌和播放'),
    '更新产品功能：先做好选歌和播放'
  );
  assert.equal(
    normalizeLegacyIdeaTraceLabel('更新项目名称「音乐播放器」、产品简报、产品方向取舍'),
    '更新项目名称「音乐播放器」、产品简报、产品方向'
  );
  assert.equal(
    normalizeLegacyIdeaTraceLabel('更新产品简报、设计规范「Apple」、首版范围（5 项）'),
    '更新产品简报、设计规范「Apple」、产品功能（5 项）'
  );
  assert.equal(
    normalizeLegacyIdeaTraceLabel('推送决策确认卡：原型导航交互确认'),
    '推送决策确认卡：原型导航交互确认'
  );

  // buildConversationHistory must sanitize persisted legacy actionsTaken so old traces never re-poison LLM turns
  const history = buildConversationHistory(
    [
      {
        id: 'm1',
        role: 'user',
        stage: 'idea',
        content: '帮我梳理产品方案',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'm2',
        role: 'assistant',
        stage: 'idea',
        content: '已更新右侧方案。',
        actionsTaken: [
          '更新项目名称「街角出炉」、产品简报、产品方向取舍',
          '更新首版范围选项：首版功能范围（v1）',
          '更新产品简报、首版范围（4 项）',
        ],
        createdAt: '2026-12-01T00:00:01.000Z',
      },
    ],
    'idea'
  );
  const assistantHist = String(history[1]?.content || '');
  assert.match(assistantHist, /\[Executed: 更新项目名称「街角出炉」、产品简报、产品方向; 更新产品功能; 更新产品简报、产品功能（4 项）\]/);
  assert.equal(assistantHist.includes('首版'), false);
  assert.equal(assistantHist.includes('方向取舍'), false);
  assert.equal(assistantHist.includes('v1'), false);

  // sanitizeIdeaSurfaceForDisplay returns exact identity when clean and cleans legacy tags without mutating input
  const cleanSurface: GenUIDecisionSurface = {
    id: 'clean-1',
    stage: 'idea',
    kind: 'multi-choice',
    title: '产品功能',
    options: [{ id: 'a', label: 'A', tag: '核心' }],
  };
  assert.equal(sanitizeIdeaSurfaceForDisplay(cleanSurface), cleanSurface);
  const legacyTagSurface: GenUIDecisionSurface = {
    id: 'legacy-1',
    stage: 'idea',
    kind: 'multi-choice',
    title: '首版功能范围',
    options: [
      { id: 'a', label: 'A', tag: '首版必做' },
      { id: 'b', label: 'B', tag: '可后置' },
    ],
  };
  const displaySurface = sanitizeIdeaSurfaceForDisplay(legacyTagSurface);
  assert.notEqual(displaySurface, legacyTagSurface);
  assert.equal(displaySurface?.options[0].tag, '核心');
  assert.equal(displaySurface?.options[1].tag, '可后置');
  assert.equal(legacyTagSurface.options[0].tag, '首版必做', 'must never mutate persisted object in place');

  // Action labels never repeat "产品功能：产品功能" or show "首版范围决策卡"
  assert.equal(formatIdeaFeatureActionLabel('首版功能范围', 5), '更新产品功能（5 项）');
  assert.equal(formatIdeaFeatureActionLabel('首版功能范围（v1）', 5), '更新产品功能（5 项）');
  assert.equal(formatIdeaFeatureActionLabel('产品功能', 4), '更新产品功能（4 项）');
  assert.equal(formatIdeaFeatureActionLabel('听友互动核心模块', 4), '更新产品功能：听友互动核心模块');
  assert.equal(formatIdeaFeatureActionLabel('', 0), '更新产品功能');

  // Persisted legacy surface.title ("首版功能范围") must NOT leak into prompt context
  const legacyProject = makeProject();
  assert.equal(legacyProject.productGraph.genuiSurfaces[0].title, '首版功能范围');
  const promptCtx = buildIdeaFeaturePromptContext(getEffectiveIdeaScope(legacyProject.productGraph));
  assert.equal(promptCtx.title, '产品功能');
  assert.equal(promptCtx.resolvedDecisions, '- 产品功能: 选曲列表、播放控制');
  assert.match(promptCtx.step03Checklist, /Current Step 03 Product Feature Checklist「产品功能」/);
  assert.equal(promptCtx.resolvedDecisions.includes('首版'), false);
  assert.equal(promptCtx.resolvedDecisions.includes('范围'), false);
  assert.equal(promptCtx.step03Checklist.includes('首版'), false);
  assert.equal(promptCtx.step03Checklist.includes('v1'), false);

  const emptyPromptCtx = buildIdeaFeaturePromptContext(
    getEffectiveIdeaScope(makeProject(null).productGraph)
  );
  assert.equal(emptyPromptCtx.resolvedDecisions, '');
  assert.equal(
    emptyPromptCtx.step03Checklist,
    'Current Step 03 Product Feature Checklist: (empty — not generated yet)'
  );

  // 2. Shared metadata, diffIdeaChanges, wireframe config & stage system prompts
  assert.equal(STAGE_META.idea.scopeSummary, '定义简报、产品方向、产品功能与视觉规范');
  assert.equal(
    STAGE_META.idea.aiBoundaryHint,
    '仅更新简报、产品方向、产品功能与视觉规范，不会自动跳转或改动草图与原型'
  );
  assert.deepEqual(
    diffIdeaChanges(
      {
        briefHash: 'a',
        activeTensionId: 't1',
        activeTensionTitle: '方向 A',
        scopeKey: 'k1',
        scopeLabels: ['A'],
        designSystemSlug: 'apple',
      },
      {
        briefHash: 'a',
        activeTensionId: 't1',
        activeTensionTitle: '方向 A',
        scopeKey: 'k2',
        scopeLabels: ['A', 'B'],
        designSystemSlug: 'apple',
      }
    ),
    ['产品功能']
  );

  const autoWireframeOpt = WIREFRAME_LAYOUT_OPTIONS.find((o) => o.id === 'auto');
  assert.ok(autoWireframeOpt);
  assert.equal(autoWireframeOpt.description.includes('首版'), false);
  assert.equal(autoWireframeOpt.description.includes('范围'), false);
  assert.match(autoWireframeOpt.description, /产品功能/);

  const wfDirective = buildWireframePromptDirective('wireframe-sketch', {
    device: 'auto',
    layout: 'auto',
  });
  assert.equal(wfDirective.includes('首版'), false);
  assert.equal(wfDirective.includes('范围'), false);
  assert.match(wfDirective, /产品功能/);

  const sketchRules = buildSketchStageSystemRules({
    wireframeTemplateSlug: 'wireframe-sketch',
    wireframeConfig: { device: 'auto', layout: 'auto' },
    existingPrototypeScreenCount: 0,
  });
  assert.equal(/v1\s*scope/i.test(sketchRules), false);
  assert.match(sketchRules, /Confirmed Product Features/);

  const protoRules = buildPrototypeStageSystemRules({
    wireframeTemplateSlug: 'wireframe-sketch',
    hasExistingPrototype: true,
    syncSource: 'idea',
  });
  assert.equal(/v1\s*scope/i.test(protoRules), false);
  assert.match(protoRules, /Confirmed Product Features/);

  // 3. UI components & template SKILL.md guides stay completely free of legacy 首版/范围/v1 scope copy
  const root = process.cwd();
  const readRel = (rel: string) => fs.readFileSync(path.resolve(root, rel), 'utf8');

  for (const rel of [
    'apps/web/src/components/od/OpenDesignApp.tsx',
    'apps/web/src/components/od/ProjectRightWorkspace.tsx',
    'apps/web/src/components/od/ProjectChatPane.tsx',
    'apps/web/src/components/od/EntryHomeView.tsx',
    'packages/open-design-kit/src/genui/GenUISurfaceCard.tsx',
    'packages/shared/src/stageWorkflow.ts',
    'packages/shared/src/wireframeConfig.ts',
  ]) {
    const src = readRel(rel);
    assert.equal(src.includes('首版'), false, `${rel} must not contain "首版"`);
    assert.equal(src.includes('方向取舍'), false, `${rel} must not contain "方向取舍"`);
    assert.equal(src.includes('范围'), false, `${rel} must not contain legacy Idea-stage "范围"`);
  }

  for (const rel of [
    'assets/templates/wireframe-sketch/SKILL.md',
    'assets/templates/wireframe-greybox/SKILL.md',
    'assets/templates/wireframe-annotated/SKILL.md',
    'assets/templates/web-prototype/SKILL.md',
  ]) {
    const md = readRel(rel);
    assert.equal(/v1\s*scope/i.test(md), false, `${rel} must not contain "v1 scope"`);
    assert.match(md, /Confirmed Product Features/);
  }
});

test('End-to-end streamCloudDesignAgent sanitizes legacy surface titles in prompts, tool steps, actionsTaken, and option tags', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hidesign-scope-cleanup-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    // Turn 1: Project starts with persisted legacy title "首版功能范围（v1）" & legacy historical actionsTaken,
    // and LLM emits legacy title/tags ("首版功能范围（v1）", "首版必做", "首版可选", "首版")
    let capturedSystemPrompt = '';
    let capturedHistoryText = '';
    let turn1Step = 0;
    const turn1Model = new MockLanguageModelV1({
      doStream: async (opts) => {
        turn1Step += 1;
        if (turn1Step === 1) {
          const sysMsg = opts.prompt.find((m) => m.role === 'system');
          capturedSystemPrompt = typeof sysMsg?.content === 'string' ? sysMsg.content : '';
          capturedHistoryText = opts.prompt
            .filter((m) => m.role !== 'system')
            .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
            .join('\n');
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-genui-1',
                  toolName: 'emit_genui_decision',
                  args: JSON.stringify({
                    title: '首版功能范围（v1）',
                    kind: 'multi-choice',
                    defaultSelected: ['m1', 'm2'],
                    options: [
                      { id: 'm1', label: '播客收听', description: '单集播放与倍速控制', tag: '首版必做' },
                      { id: 'm2', label: '章节笔记', description: '按时间戳记录想法', tag: '首版可选' },
                      { id: 'm3', label: '离线缓存', description: '弱网环境继续收听', tag: '首版' },
                    ],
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
              { type: 'text-delta', textDelta: '已为你更新右侧「想法」画布中的产品功能清单。' },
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

    const legacyProj = makeProject({
      id: 'scope-v1',
      stage: 'idea',
      kind: 'multi-choice',
      title: '首版功能范围（v1）',
      options: [
        { id: 'opt-list', label: '选曲列表', description: '浏览示例歌曲，点击开始播放。', tag: '首版必做' },
        { id: 'opt-player', label: '播放控制', description: '播放、暂停、切歌与进度拖动。', tag: '首版必做' },
        { id: 'opt-search', label: '歌曲搜索', description: '按歌名或艺人筛选当前曲库。', tag: '可后置' },
      ],
      defaultSelected: ['opt-list', 'opt-player'],
    });
    legacyProj.messages = [
      {
        id: 'hist-u1',
        role: 'user',
        stage: 'idea',
        content: '帮我梳理产品方案',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'hist-a1',
        role: 'assistant',
        stage: 'idea',
        content: '已更新右侧方案。',
        toolSteps: [
          {
            id: 'step-legacy-1',
            name: 'emit_genui_decision',
            label: '更新首版范围决策卡：首版功能范围（v1）',
            status: 'done',
          },
        ],
        actionsTaken: [
          '更新产品简报、产品方向取舍',
          '更新首版范围选项：首版功能范围（v1）',
        ],
        createdAt: '2026-12-01T00:00:01.000Z',
      },
    ];

    const turn1Events: AgentStreamEvent[] = [];
    const turn1Res = await streamCloudDesignAgent(
      legacyProj,
      {
        projectId: legacyProj.id,
        stage: 'idea',
        prompt: '帮我重新梳理产品功能',
      },
      (ev) => turn1Events.push(ev),
      undefined,
      { model: turn1Model, provider: 'openai', modelId: 'mock-gpt', visionSupported: false }
    );

    // Persisted legacy "首版功能范围（v1）" and historical actionsTaken must NEVER leak into prompts
    assert.match(capturedSystemPrompt, /Confirmed Product Features:\n- 产品功能: 选曲列表、播放控制/);
    assert.match(capturedSystemPrompt, /Current Step 03 Product Feature Checklist「产品功能」/);
    assert.equal(capturedSystemPrompt.includes('首版功能范围'), false);
    assert.equal(capturedSystemPrompt.includes('（v1）'), false);
    assert.equal(capturedSystemPrompt.includes('Current Step 03 v1 Scope Checklist'), false);
    assert.match(capturedHistoryText, /\[Executed: 更新产品简报、产品方向; 更新产品功能\]/);
    assert.equal(capturedHistoryText.includes('首版'), false);
    assert.equal(capturedHistoryText.includes('方向取舍'), false);

    // Chat tool_start/tool_done steps & actionsTaken must use clean "更新产品功能（3 项）"
    const genuiSteps = turn1Events.filter(
      (e) =>
        (e.type === 'tool_start' || e.type === 'tool_done') &&
        e.step.name === 'emit_genui_decision'
    );
    assert.equal(genuiSteps.length, 2);
    for (const ev of genuiSteps) {
      if (ev.type === 'tool_start' || ev.type === 'tool_done') {
        assert.equal(ev.step.label, '更新产品功能（3 项）');
      }
    }
    assert.deepEqual(turn1Res.actionsTaken, ['更新产品功能（3 项）']);

    // Stored surface title & option tags are sanitized
    const savedSurface = turn1Res.project.productGraph.genuiSurfaces[0];
    assert.equal(savedSurface.title, '产品功能');
    assert.deepEqual(
      savedSurface.options.map((o) => o.tag),
      ['核心', '可选', undefined]
    );

    // Turn 2: update_product_graph({ selectedScopeIds }) emits "更新产品功能（2 项）"
    let turn2Step = 0;
    const turn2Model = new MockLanguageModelV1({
      doStream: async () => {
        turn2Step += 1;
        if (turn2Step === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-graph-1',
                  toolName: 'update_product_graph',
                  args: JSON.stringify({
                    selectedScopeIds: ['m1', 'm3'],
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
              { type: 'text-delta', textDelta: '已帮你勾选播客收听与离线缓存。' },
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

    const turn2Res = await streamCloudDesignAgent(
      turn1Res.project,
      {
        projectId: turn1Res.project.id,
        stage: 'idea',
        prompt: '只保留播客收听和离线缓存',
      },
      () => {},
      undefined,
      { model: turn2Model, provider: 'openai', modelId: 'mock-gpt', visionSupported: false }
    );
    assert.deepEqual(turn2Res.actionsTaken, ['更新产品功能（2 项）']);
    assert.deepEqual(turn2Res.project.productGraph.genuiSurfaces[0].resolvedValue, ['m1', 'm3']);

    // Turn 3: Non-Idea stage (sketch) emit_genui_decision preserves "推送决策确认卡：<title>" and never overwrites Idea Step 03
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
                  toolCallId: 'call-sketch-genui-1',
                  toolName: 'emit_genui_decision',
                  args: JSON.stringify({
                    title: '草图导航结构确认',
                    kind: 'choice',
                    options: [
                      { id: 'bottom-tabs', label: '底部 3 Tab', tag: '移动优先' },
                      { id: 'drawer', label: '左上角抽屉菜单', tag: '沉浸式' },
                    ],
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 90, completionTokens: 45 },
                },
              ],
            }),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '请先确认草图导航结构。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 100, completionTokens: 20 },
              },
            ],
          }),
        };
      },
    });

    const turn3Events: AgentStreamEvent[] = [];
    const turn3Res = await streamCloudDesignAgent(
      turn2Res.project,
      {
        projectId: turn2Res.project.id,
        stage: 'sketch',
        prompt: '先帮我确认草图导航怎么排',
      },
      (ev) => turn3Events.push(ev),
      undefined,
      { model: turn3Model, provider: 'openai', modelId: 'mock-gpt', visionSupported: false }
    );
    assert.deepEqual(turn3Res.actionsTaken, ['推送决策确认卡：草图导航结构确认']);
    const sketchStep = turn3Events.find(
      (e) => e.type === 'tool_done' && e.step.name === 'emit_genui_decision'
    );
    assert.ok(sketchStep && sketchStep.type === 'tool_done');
    assert.equal(sketchStep.step.label, '推送决策确认卡：草图导航结构确认');
    assert.equal(turn3Res.project.productGraph.genuiSurfaces.length, 2);
    assert.equal(turn3Res.project.productGraph.genuiSurfaces[0].stage, 'sketch');
    assert.equal(turn3Res.project.productGraph.genuiSurfaces[0].title, '草图导航结构确认');
    assert.equal(turn3Res.project.productGraph.genuiSurfaces[1].stage, 'idea');
    assert.equal(turn3Res.project.productGraph.genuiSurfaces[1].title, '产品功能');
  } finally {
    if (prevDataDir === undefined) {
      delete process.env.HIDESIGN_DATA_DIR;
    } else {
      process.env.HIDESIGN_DATA_DIR = prevDataDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SSR rendering cleans persisted legacy toolSteps, actionsTaken, and Step 03 option tags without mutating project records', () => {
  const legacyProject = makeProject({
    id: 'genui-legacy-live',
    stage: 'idea',
    kind: 'multi-choice',
    title: '首版功能范围',
    options: [
      { id: 'm1', label: '今日出炉单', description: '按出炉时间展示面包', tag: '首版必做' },
      { id: 'm2', label: '到店自提预约', description: '选择取货时段', tag: '可后置' },
    ],
    defaultSelected: ['m1'],
  });
  legacyProject.messages = [
    {
      id: 'msg-legacy-steps',
      role: 'assistant',
      stage: 'idea',
      content: '已更新产品方案。',
      toolSteps: [
        {
          id: 'st-1',
          name: 'emit_genui_decision',
          label: '更新首版范围决策卡：首版功能范围',
          status: 'done',
          durationMs: 12,
        },
      ],
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'msg-legacy-actions',
      role: 'assistant',
      stage: 'idea',
      content: '已细化产品方向与功能。',
      actionsTaken: [
        '更新项目名称「街角出炉」、产品简报、产品方向取舍',
        '更新首版范围选项：首版功能范围（v1）',
      ],
      createdAt: '2026-12-01T00:00:05.000Z',
    },
  ];

  const mockCatalog: AssetCatalog = {
    designSystems: [
      {
        slug: 'apple',
        name: 'Apple',
        category: '极简',
        description: '克制清晰',
        previewBg: '#ffffff',
        previewAccent: '#141413',
        swatch: { bg: '#ffffff', surface: '#f5f5f7', fg: '#1d1d1f', muted: '#6e6e73', accent: '#0071e3' },
      },
    ],
    templates: [],
    skills: [],
  };

  const chatHtml = renderToStaticMarkup(
    React.createElement(ProjectChatPane, {
      project: legacyProject,
      stage: 'idea',
      workflow: evaluateStageWorkflow(legacyProject),
      activeFilePath: 'index.html',
      catalog: mockCatalog,
      byok: { provider: 'openai', model: 'gpt-4o', apiKey: 'vault-configured' },
      streaming: { active: false, thinking: '', toolSteps: [], text: '' },
      queuedItems: [],
      quotedContext: null,
      canWriteProject: true,
      canWriteDesignSystem: true,
      canManageVault: true,
      onClearQuote: () => {},
      onSetQuote: () => {},
      onCollapse: () => {},
      onSwitchStage: () => {},
      onExecuteStageProposal: () => {},
      onSelectDesignSystem: () => {},
      onOpenDesignSystemPreview: () => {},
      onOpenCreateDesignSystem: () => {},
      onRespondGenUI: () => {},
      onSendMessage: async () => {},
      onEnqueueMessage: () => {},
      onRemoveQueuedItem: () => {},
      onStopStreaming: () => {},
      onRetryPrompt: () => {},
      onSelectSavedModel: () => {},
      onOpenModelSettings: () => {},
    })
  );
  assert.ok(chatHtml.includes('更新产品功能'));
  assert.ok(chatHtml.includes('更新项目名称「街角出炉」、产品简报、产品方向'));
  assert.equal(chatHtml.includes('首版范围决策卡'), false);
  assert.equal(chatHtml.includes('首版功能范围'), false);
  assert.equal(chatHtml.includes('方向取舍'), false);

  const workspaceHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      project: legacyProject,
      stage: 'idea',
      workflow: evaluateStageWorkflow(legacyProject),
      chatCollapsed: false,
      catalog: mockCatalog,
      designMd: '# Apple',
      tokensCss: ':root {}',
      saving: false,
      agentBusy: false,
      isLiveModel: true,
      activeFilePath: 'index.html',
      sketchRevision: 0,
      openCritiqueCount: 0,
      canWriteProject: true,
      canWriteDesignSystem: true,
      canManageComments: true,
      canManageVault: true,
      onOpenModelSettings: () => {},
      onExpandChat: () => {},
      onChangeStage: () => {},
      onSelectTension: () => {},
      onUpdateTension: () => {},
      onShuffleTension: async () => {},
      onSelectDesignSystem: () => {},
      onPreviewDesignSystem: () => {},
      onEditDesignSystem: () => {},
      onDuplicateDesignSystem: () => {},
      onOpenCreateDesignSystem: () => {},
      onSelectWireframeTemplate: () => {},
      onChangeWireframeConfig: () => {},
      onUpdateBrief: () => {},
      onGenerateIdeaSpec: async () => {},
      onUpdateIdeaScope: () => {},
      onUpdateIdeaScopeOption: () => {},
      onAddIdeaScopeOption: () => {},
      onDeleteIdeaScopeOption: () => {},
      onRefineIdeaScope: () => {},
      onSyncSketchFromIdea: async () => {},
      onSyncPrototypeFromIdea: async () => {},
      onSyncPrototypeFromSketch: async () => {},
      onDismissSketchDrift: () => {},
      onDismissPrototypeDrift: () => {},
      onGenerateWireframeSketch: async () => {},
      onFixRuntimeError: async () => {},
      onSketchSceneChange: () => {},
      onSaveSketch: async () => {},
      onSelectScreenFile: () => {},
      onAddScreenFile: () => {},
      onRenameScreenFile: () => {},
      onDeleteScreenFile: () => {},
      onReorderScreens: () => {},
      onDuplicateScreenFile: () => {},
      onSetEntryScreen: () => {},
      onUpdatePrototypeConfig: () => {},
      onSplitToMultiPage: () => {},
      onMergeToSinglePage: () => {},
      onCollapseToSinglePage: () => {},
      onFillMissingStatesWithAi: () => {},
      onCreateBrokenLinkScreen: () => {},
      onConvertBrokenLinksToInPage: () => {},
      onUpdateTweaks: () => {},
      onCommitManualEdit: () => {},
      onSubmitDrawAnnotation: async () => {},
      onCreateCanvasComment: async () => {},
      onResolveComment: async () => {},
      onDeleteComment: async () => {},
      onQuoteToChat: () => {},
      onDigestAllComments: () => {},
      onToggleCritique: () => {},
      onToggleVersions: () => {},
      onOpenShare: () => {},
      onStopAgent: () => {},
    })
  );
  assert.ok(workspaceHtml.includes('>核心<'));
  assert.ok(workspaceHtml.includes('>可后置<'));
  assert.equal(workspaceHtml.includes('首版'), false);
  // Persisted input object stays untouched (zero mutation to .hidesign-data/)
  assert.equal(legacyProject.productGraph.genuiSurfaces[0].options[0].tag, '首版必做');
  assert.equal(legacyProject.messages[0].toolSteps?.[0].label, '更新首版范围决策卡：首版功能范围');
});
