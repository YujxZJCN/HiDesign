import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyProjectPatch,
  captureIdeaSnapshot,
  computeIdeaContentRev,
  computeProjectPatch,
  computeSketchContentRev,
  diffIdeaChanges,
  dismissPrototypeDrift,
  dismissSketchDrift,
  ensureSnapshotBeforeOverwrite,
  evaluateStageWorkflow,
  isRawSketchSkeleton,
  markPrototypeSynced,
  markSketchSyncedWithIdea,
  mergeAgentResultIntoLatestProject,
  prepareStageSyncBeforeDesignSystemMutation,
  prepareStageSyncBeforeIdeaMutation,
  prepareStageSyncBeforeSketchMutation,
  reconcileSketchHydrationSync,
  STAGE_META,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  buildConversationHistory,
  normalizeAgentSketchElements,
  summarizeSketchForPrompt,
} from '../packages/agent-core/src/orchestrator.ts';
import { createNewProject, getProjectById, updateProjectAtomic } from '../packages/db/src/index.ts';

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: 'proj-workflow-test',
    workspaceId: 'ws-test',
    name: '独立播客客户端',
    slug: 'podcast-studio',
    activeStage: 'idea',
    activeScreenFilePath: 'index.html',
    shareSlug: 'podcast-studio-live',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '做一个带章节播放条的独立播客网页',
      activeTensionId: 'dir-a',
      designSystemSlug: 'editorial',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      tensionCards: [
        {
          id: 'dir-a',
          title: '编辑策展型播客',
          tagline: '杂志式阅读 + 深度收听',
          persona: '重度长内容听众',
          differentiator: '章节时间戳与笔记联动',
          accentHint: '#141413',
          recommendedDesignSystem: 'editorial',
        },
        {
          id: 'dir-b',
          title: '极简通勤播放器',
          tagline: '一屏快速点播与离线队列',
          persona: '每日通勤白领',
          differentiator: '大按钮防误触 + 一键续播',
          accentHint: '#1d4ed8',
          recommendedDesignSystem: 'apple',
        },
      ],
      genuiSurfaces: [
        {
          id: 'genui-scope-1',
          stage: 'idea',
          kind: 'multi-choice',
          title: '首版功能模块',
          defaultSelected: ['feed', 'player'],
          resolvedValue: ['feed', 'player'],
          options: [
            { id: 'feed', label: '精选单集列表' },
            { id: 'player', label: '常驻章节播放器' },
            { id: 'notes', label: '时间轴听友笔记' },
          ],
        },
      ],
      screens: [],
    },
    files: {},
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: '2026-11-25T00:00:00.000Z',
    ...overrides,
  };
}

const SKELETON_SKETCH = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  elements: [
    { type: 'rectangle', x: 40, y: 40, width: 420, height: 640, label: { text: '01 发现页' } },
    { type: 'rectangle', x: 60, y: 100, width: 380, height: 120, label: { text: '精选单集列表' } },
    { type: 'rectangle', x: 60, y: 560, width: 380, height: 80, label: { text: '常驻播放器' } },
    { type: 'arrow', x: 460, y: 300, width: 100, height: 0, label: { text: '点击播放' } },
  ],
  appState: { viewBackgroundColor: '#ffffff', scrollX: 0, scrollY: 0, zoom: { value: 1 } },
  files: {},
});

// Exact Excalidraw hydrated representation of SKELETON_SKETCH (different zoom/pan, split container+text, versionNonce!)
const HYDRATED_SKETCH = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  elements: [
    { id: 'f1', type: 'rectangle', x: 40.3, y: 39.8, width: 420, height: 640, versionNonce: 111, boundElements: [{ id: 't1', type: 'text' }] },
    { id: 't1', type: 'text', containerId: 'f1', x: 180, y: 50, text: '01 发现页', versionNonce: 112 },
    { id: 'b1', type: 'rectangle', x: 60, y: 100, width: 380, height: 120, versionNonce: 113, boundElements: [{ id: 't2', type: 'text' }] },
    { id: 't2', type: 'text', containerId: 'b1', x: 120, y: 140, text: '精选单集列表', versionNonce: 114 },
    { id: 'b2', type: 'rectangle', x: 60, y: 560, width: 380, height: 80, versionNonce: 115, boundElements: [{ id: 't3', type: 'text' }] },
    { id: 't3', type: 'text', containerId: 'b2', x: 120, y: 580, text: '常驻播放器', versionNonce: 116 },
    { id: 'a1', type: 'arrow', x: 460, y: 300, points: [[0, 0], [100, 0]], width: 100, height: 0, versionNonce: 117, boundElements: [{ id: 't4', type: 'text' }] },
    { id: 't4', type: 'text', containerId: 'a1', x: 490, y: 290, text: '点击播放', versionNonce: 118 },
    // Soft-deleted element must be ignored
    { id: 'del1', type: 'rectangle', x: 999, y: 999, width: 50, height: 50, isDeleted: true },
  ],
  appState: { viewBackgroundColor: '#ffffff', scrollX: -320, scrollY: 180, zoom: { value: 1.45 } },
  files: {},
});

test('computeSketchContentRev canonicalizes raw skeletons and hydrated Excalidraw scenes identically while ignoring pan/zoom', () => {
  const revSkeleton = computeSketchContentRev(SKELETON_SKETCH);
  const revHydrated = computeSketchContentRev(HYDRATED_SKETCH);

  assert.ok(revSkeleton.length > 0);
  assert.equal(revSkeleton, revHydrated, 'skeleton and hydrated scene with different scroll/zoom must produce identical semantic rev');

  // Empty or invalid scenes return empty string
  assert.equal(computeSketchContentRev(''), '');
  assert.equal(computeSketchContentRev('{}'), '');
  assert.equal(computeSketchContentRev('not-json'), '');

  // Moving a box or changing label MUST change the semantic rev
  const moved = JSON.parse(HYDRATED_SKETCH) as { elements: Array<Record<string, unknown>> };
  moved.elements[2].x = 180;
  assert.notEqual(computeSketchContentRev(JSON.stringify(moved)), revHydrated);

  const relabeled = JSON.parse(HYDRATED_SKETCH) as { elements: Array<Record<string, unknown>> };
  relabeled.elements[3].text = '改名后的单集卡片';
  assert.notEqual(computeSketchContentRev(JSON.stringify(relabeled)), revHydrated);
});

test('computeIdeaContentRev tracks brief/direction/scope changes, ignores design system token swaps, and restores clean state on revert', () => {
  const base = makeProject();
  const rev0 = computeIdeaContentRev(base.productGraph);

  // Changing design system alone must NOT invalidate Idea content rev (live CSS tokens hot-swap)
  const dsChanged = makeProject();
  dsChanged.productGraph.designSystemSlug = 'vercel';
  assert.equal(computeIdeaContentRev(dsChanged.productGraph), rev0);

  // Changing scope option order ['player', 'feed'] vs ['feed', 'player'] yields same rev
  const reorderedScope = makeProject();
  reorderedScope.productGraph.genuiSurfaces[0].resolvedValue = ['player', 'feed'];
  assert.equal(computeIdeaContentRev(reorderedScope.productGraph), rev0);

  // Changing brief, active direction, or scope selection changes rev
  const edited = makeProject();
  edited.productGraph.activeTensionId = 'dir-b';
  edited.productGraph.genuiSurfaces[0].resolvedValue = ['feed', 'player', 'notes'];
  const rev1 = computeIdeaContentRev(edited.productGraph);
  assert.notEqual(rev1, rev0);

  const changes = diffIdeaChanges(
    captureIdeaSnapshot(base.productGraph),
    captureIdeaSnapshot(edited.productGraph)
  );
  assert.deepEqual(changes, ['主方向', '产品功能']);

  // Reverting back to original choices restores exact rev0
  edited.productGraph.activeTensionId = 'dir-a';
  edited.productGraph.genuiSurfaces[0].resolvedValue = ['feed', 'player'];
  assert.equal(computeIdeaContentRev(edited.productGraph), rev0);
});

test('End-to-end linear flow -> return to Idea -> edit -> step-by-step sync -> fast-track skip-sketch sync', () => {
  // 1. Fresh Idea stage
  const p = makeProject();
  let wf = evaluateStageWorkflow(p);
  assert.deepEqual(wf.stageStatus, { idea: 'synced', sketch: 'empty', prototype: 'empty' });
  assert.equal(wf.ideaHasUnsyncedDownstream, false);

  // 2. Advance to Sketch & sync
  p.activeStage = 'sketch';
  p.sketchSceneJson = SKELETON_SKETCH;
  p.stageSync = markSketchSyncedWithIdea(p);
  wf = evaluateStageWorkflow(p);
  assert.deepEqual(wf.stageStatus, { idea: 'synced', sketch: 'synced', prototype: 'empty' });
  assert.equal(wf.showSketchSyncBanner, false);

  // 3. Advance to Prototype & sync
  p.activeStage = 'prototype';
  p.files['index.html'] = '<!doctype html><html><body>v1</body></html>';
  p.stageSync = markPrototypeSynced(p);
  wf = evaluateStageWorkflow(p);
  assert.deepEqual(wf.stageStatus, { idea: 'synced', sketch: 'synced', prototype: 'synced' });
  assert.equal(wf.showPrototypeSyncBanner, false);

  // 4. Return to Idea and edit Direction + Scope
  p.activeStage = 'idea';
  p.stageSync = prepareStageSyncBeforeIdeaMutation(p);
  p.productGraph.activeTensionId = 'dir-b';
  p.productGraph.genuiSurfaces[0].resolvedValue = ['feed', 'player', 'notes'];

  wf = evaluateStageWorkflow(p);
  assert.deepEqual(wf.stageStatus, { idea: 'synced', sketch: 'stale', prototype: 'stale' });
  assert.equal(wf.showSketchSyncBanner, true);
  assert.equal(wf.showPrototypeSyncBanner, true);
  assert.equal(wf.ideaHasUnsyncedDownstream, true);
  assert.deepEqual(wf.ideaUnsyncedTargets, ['sketch', 'prototype']);
  assert.deepEqual(wf.sketchIdeaChanges, ['主方向', '产品功能']);

  // 5. Fast-track sync directly from Idea -> Prototype (bypassing old Sketch)
  // Prototype must turn cleanly synced without falsely nagging to sync the OLD sketch back over it!
  p.files['index.html'] = '<!doctype html><html><body>v2-from-idea</body></html>';
  p.stageSync = markPrototypeSynced(p);
  wf = evaluateStageWorkflow(p);
  assert.equal(wf.stageStatus.prototype, 'synced');
  assert.equal(wf.showPrototypeSyncBanner, false);
  assert.equal(wf.prototypeStaleFromSketch, false, 'fast-track Idea->Prototype sync must not loop back to stale old sketch');
  // Meanwhile old Sketch is STILL faithfully marked behind the new Idea!
  assert.equal(wf.stageStatus.sketch, 'stale');
  assert.equal(wf.showSketchSyncBanner, true);

  // 6. Now user visits Sketch and updates it to match new Idea -> Sketch turns green AND Prototype now detects new Sketch!
  p.stageSync = prepareStageSyncBeforeSketchMutation(p);
  p.sketchSceneJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { type: 'rectangle', x: 40, y: 40, width: 390, height: 700, label: { text: '通勤极简播放页' } },
      { type: 'rectangle', x: 60, y: 120, width: 350, height: 200, label: { text: '一键续播大按钮' } },
    ],
  });
  p.stageSync = markSketchSyncedWithIdea(p);
  wf = evaluateStageWorkflow(p);
  assert.equal(wf.stageStatus.sketch, 'synced');
  assert.equal(wf.showSketchSyncBanner, false);
  assert.equal(wf.prototypeStaleFromSketch, true);
  assert.equal(wf.stageStatus.prototype, 'stale');
  assert.equal(wf.showPrototypeSyncBanner, true);
});

test('Skip-Sketch workflow (Idea -> Prototype) stays clean until user later adds a Sketch', () => {
  const p = makeProject({ activeStage: 'prototype' });
  p.files['index.html'] = '<!doctype html><html><body>direct proto</body></html>';
  p.stageSync = markPrototypeSynced(p);

  let wf = evaluateStageWorkflow(p);
  assert.deepEqual(wf.stageStatus, { idea: 'synced', sketch: 'empty', prototype: 'synced' });
  assert.equal(wf.showPrototypeSyncBanner, false);

  // User later goes to Sketch and draws something -> Prototype detects new Sketch!
  p.stageSync = prepareStageSyncBeforeSketchMutation(p, SKELETON_SKETCH);
  p.sketchSceneJson = SKELETON_SKETCH;
  wf = evaluateStageWorkflow(p);
  assert.equal(wf.hasSketch, true);
  assert.equal(wf.stageStatus.sketch, 'synced');
  assert.equal(wf.prototypeStaleFromSketch, true);
  assert.equal(wf.showPrototypeSyncBanner, true);

  // If user clears the sketch back to empty, Prototype must NOT nag to sync an empty canvas!
  p.sketchSceneJson = JSON.stringify({ elements: [], appState: null, files: {} });
  wf = evaluateStageWorkflow(p);
  assert.equal(wf.hasSketch, false);
  assert.equal(wf.prototypeStaleFromSketch, false);
  assert.equal(wf.showPrototypeSyncBanner, false);
});

test('Legacy project without stageSync shows zero false alarms on load, then accurately detects first edit via lazy backfill', () => {
  const legacy = makeProject({
    activeStage: 'prototype',
    sketchSceneJson: SKELETON_SKETCH,
    files: { 'index.html': '<!doctype html><html><body>legacy</body></html>' },
    stageSync: undefined,
  });

  // On initial load: zero false alarms
  let wf = evaluateStageWorkflow(legacy);
  assert.deepEqual(wf.stageStatus, { idea: 'synced', sketch: 'synced', prototype: 'synced' });
  assert.equal(wf.showSketchSyncBanner, false);
  assert.equal(wf.showPrototypeSyncBanner, false);

  // User returns to Idea and edits Brief -> lazy backfill captures old baseline BEFORE mutation!
  legacy.stageSync = prepareStageSyncBeforeIdeaMutation(legacy);
  legacy.productGraph.brief = '全新定位：企业内部语音知识库与播客转写平台';
  wf = evaluateStageWorkflow(legacy);
  assert.equal(wf.sketchStaleFromIdea, true);
  assert.deepEqual(wf.sketchIdeaChanges, ['产品简报']);
  assert.equal(wf.prototypeStaleFromIdea, true);
  assert.deepEqual(wf.prototypeIdeaChanges, ['产品简报']);
});

test('Dismissing drift sticks for current upstream revision and automatically re-surfaces on next upstream edit', () => {
  const p = makeProject({
    sketchSceneJson: SKELETON_SKETCH,
    files: { 'index.html': '<!doctype html><html><body>v1</body></html>' },
  });
  p.stageSync = markSketchSyncedWithIdea(p);
  p.stageSync = markPrototypeSynced(p);

  // Edit Idea #1
  p.stageSync = prepareStageSyncBeforeIdeaMutation(p);
  p.productGraph.brief = '修改版简报 #1';
  assert.equal(evaluateStageWorkflow(p).showSketchSyncBanner, true);
  assert.equal(evaluateStageWorkflow(p).showPrototypeSyncBanner, true);

  // User dismisses both banners
  p.stageSync = dismissSketchDrift(p);
  p.stageSync = dismissPrototypeDrift(p);
  let wf = evaluateStageWorkflow(p);
  assert.equal(wf.showSketchSyncBanner, false);
  assert.equal(wf.showPrototypeSyncBanner, false);
  assert.equal(wf.stageStatus.sketch, 'synced');
  assert.equal(wf.stageStatus.prototype, 'synced');
  assert.equal(wf.ideaHasUnsyncedDownstream, false);

  // Edit Idea #2 -> new rev invalidates old dismissal automatically!
  p.productGraph.brief = '修改版简报 #2';
  wf = evaluateStageWorkflow(p);
  assert.equal(wf.showSketchSyncBanner, true);
  assert.equal(wf.showPrototypeSyncBanner, true);
  assert.equal(wf.stageStatus.sketch, 'stale');
  assert.equal(wf.stageStatus.prototype, 'stale');
});

test('ensureSnapshotBeforeOverwrite backs up unsaved Sketch and Prototype HTML once and avoids duplicate backups', () => {
  const p = makeProject({
    sketchSceneJson: SKELETON_SKETCH,
    files: { 'index.html': '<!doctype html><html><body>hand edited</body></html>' },
    versions: [],
  });

  // First backup of unsaved sketch creates snapshot
  p.versions = ensureSnapshotBeforeOverwrite(p, { kind: 'excalidraw_scene' });
  assert.equal(p.versions.length, 1);
  assert.equal(p.versions[0].branchName, 'backup');
  assert.equal(p.versions[0].kind, 'excalidraw_scene');

  // Calling again with identical sketch (or hydrated equivalent) must NOT duplicate
  p.sketchSceneJson = HYDRATED_SKETCH;
  p.versions = ensureSnapshotBeforeOverwrite(p, { kind: 'excalidraw_scene' });
  assert.equal(p.versions.length, 1);

  // First backup of unsaved HTML creates snapshot; repeating does not duplicate
  p.versions = ensureSnapshotBeforeOverwrite(p, { kind: 'prototype_html', filePath: 'index.html' });
  assert.equal(p.versions.length, 2);
  assert.equal(p.versions[1].filePath, 'index.html');
  p.versions = ensureSnapshotBeforeOverwrite(p, { kind: 'prototype_html', filePath: 'index.html' });
  assert.equal(p.versions.length, 2);
});

test('mergeAgentResultIntoLatestProject prevents mid-stream stage switches and cross-stage user edits from being clobbered', () => {
  const latestOnServer = makeProject({
    name: '用户中途重命名的新标题',
    activeStage: 'sketch', // user switched to sketch while Idea AI was streaming
    sketchSceneJson: SKELETON_SKETCH, // user hand-drew sketch while Idea AI was streaming
    files: { 'index.html': '<!doctype html><html><body>keep me</body></html>' },
    comments: [
      {
        id: 'cmt-1',
        projectId: 'proj-workflow-test',
        filePath: 'index.html',
        author: '访客',
        role: 'Reviewer',
        elementId: 'el-1',
        elementLabel: '按钮',
        body: '字号再大一点',
        status: 'open',
        createdAt: '2026-11-25T00:01:00.000Z',
      },
    ],
  });
  latestOnServer.productGraph.designSystemSlug = 'stripe'; // user changed DS mid-stream

  // Stale agent result from an Idea run that started BEFORE those concurrent user actions
  const ideaAgentResult = makeProject({
    name: '旧标题',
    activeStage: 'idea',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    files: {},
    comments: [],
    messages: [
      {
        id: 'msg-idea-1',
        role: 'assistant',
        stage: 'idea',
        content: '已重新梳理产品简报',
        createdAt: '2026-11-25T00:02:00.000Z',
      },
    ],
  });
  ideaAgentResult.productGraph.brief = 'AI 细化后的最新简报';
  ideaAgentResult.productGraph.designSystemSlug = 'editorial';

  const merged = mergeAgentResultIntoLatestProject(latestOnServer, ideaAgentResult, 'idea');
  assert.equal(merged.activeStage, 'sketch', 'must preserve user mid-stream stage switch');
  assert.equal(merged.name, '用户中途重命名的新标题', 'must preserve user mid-stream rename');
  assert.equal(merged.sketchSceneJson, SKELETON_SKETCH, 'must preserve user mid-stream sketch');
  assert.equal(merged.files['index.html'], '<!doctype html><html><body>keep me</body></html>', 'must preserve existing prototype files');
  assert.equal(merged.comments.length, 1, 'must preserve concurrent comments');
  assert.equal(merged.productGraph.designSystemSlug, 'stripe', 'must preserve user design system change');
  assert.equal(merged.productGraph.brief, 'AI 细化后的最新简报', 'must apply Idea agent brief output');
  assert.equal(merged.messages.length, 1);
});

test('summarizeSketchForPrompt extracts structured screen hierarchy and flows for text-only LLMs', () => {
  const skeletonSummary = summarizeSketchForPrompt(SKELETON_SKETCH);
  const hydratedSummary = summarizeSketchForPrompt(HYDRATED_SKETCH);

  assert.match(skeletonSummary, /01 发现页/);
  assert.match(skeletonSummary, /精选单集列表/);
  assert.match(skeletonSummary, /常驻播放器/);
  assert.match(skeletonSummary, /点击播放/);

  assert.match(hydratedSummary, /01 发现页/);
  assert.match(hydratedSummary, /精选单集列表/);
  assert.match(hydratedSummary, /常驻播放器/);
  assert.match(hydratedSummary, /点击播放/);
  assert.equal(hydratedSummary.includes('del1'), false);
});

test('buildConversationHistory tags each turn with its stage across multi-stage round-trips', () => {
  const history = buildConversationHistory([
    { id: '1', role: 'user', stage: 'idea', content: '我想做播客应用', createdAt: '2026-11-25T00:00:00Z' },
    { id: '2', role: 'assistant', stage: 'idea', content: '已梳理 3 个方向', createdAt: '2026-11-25T00:00:01Z' },
    { id: '3', role: 'user', stage: 'sketch', content: '把播放器放到右下角', createdAt: '2026-11-25T00:00:02Z' },
    { id: '4', role: 'user', stage: 'prototype', content: '加上倍速切换', createdAt: '2026-11-25T00:00:03Z' },
  ]);
  assert.equal(history.length, 4);
  assert.match(String(history[0].content), /\[Stage: idea\]/);
  assert.match(String(history[2].content), /\[Stage: sketch\]/);
  assert.match(String(history[3].content), /\[Stage: prototype\]/);
  assert.equal(STAGE_META.idea.step, '1');
  assert.equal(STAGE_META.sketch.step, '2');
  assert.equal(STAGE_META.prototype.step, '3');
});

test('Real Excalidraw wrapped bound text & auto-grown heights reconcile cleanly without false Prototype drift', () => {
  // Raw AI skeleton with narrow box height (28px) and vertical arrow (width: 0)
  const rawSkeleton = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: normalizeAgentSketchElements([
      { type: 'rectangle', x: 100, y: 100, width: 120, height: 28, label: '02:40:31 我们不是在读，我们是在假装读过。' },
      { type: 'arrow', x: 220, y: 120, width: 0, height: 180, label: '向下流转' },
    ]),
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });

  // Verify normalizeAgentSketchElements emitted explicit points so vertical arrows don't warp to dx=100
  const parsedSkeleton = JSON.parse(rawSkeleton) as { elements: Array<Record<string, unknown>> };
  assert.deepEqual(parsedSkeleton.elements[1].points, [
    [0, 0],
    [0, 180],
  ]);

  // Real Excalidraw 0.18.1 hydration wraps bound text with \n AND auto-grows height 28 -> 60
  const excalidrawHydratedWrappedOnly = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'r1', type: 'rectangle', x: 100, y: 100, width: 120, height: 28, versionNonce: 101 },
      {
        id: 't1',
        type: 'text',
        containerId: 'r1',
        text: '02:40:31 我们不是\n在读，我们是在假\n装读过。',
        originalText: '02:40:31 我们不是在读，我们是在假装读过。',
        versionNonce: 102,
      },
      { id: 'a1', type: 'arrow', x: 220, y: 120, width: 0, height: 180, points: [[0, 0], [0, 180]], versionNonce: 103 },
      { id: 't2', type: 'text', containerId: 'a1', text: '向下\n流转', originalText: '向下流转', versionNonce: 104 },
    ],
    appState: { scrollX: -120, scrollY: 80 },
    files: {},
  });
  assert.equal(
    computeSketchContentRev(rawSkeleton),
    computeSketchContentRev(excalidrawHydratedWrappedOnly),
    'wrapped text with originalText must hash identically to raw skeleton label'
  );

  // Even when Excalidraw auto-grows container height (28 -> 60) during initial hydration:
  const excalidrawHydratedAutoGrown = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'r1', type: 'rectangle', x: 100, y: 100, width: 120, height: 60, versionNonce: 101 },
      {
        id: 't1',
        type: 'text',
        containerId: 'r1',
        text: '02:40:31 我们不是\n在读，我们是在假\n装读过。',
        originalText: '02:40:31 我们不是在读，我们是在假装读过。',
        versionNonce: 102,
      },
      { id: 'a1', type: 'arrow', x: 220, y: 120, width: 0, height: 180, points: [[0, 0], [0, 180]], versionNonce: 103 },
      { id: 't2', type: 'text', containerId: 'a1', text: '向下\n流转', originalText: '向下流转', versionNonce: 104 },
    ],
    appState: { scrollX: -120, scrollY: 80 },
    files: {},
  });

  const p = makeProject({
    sketchSceneJson: rawSkeleton,
    files: { 'index.html': '<!doctype html><html><body>v1</body></html>' },
  });
  p.stageSync = markSketchSyncedWithIdea(p);
  p.stageSync = markPrototypeSynced(p);
  assert.equal(isRawSketchSkeleton(p.sketchSceneJson), true);

  // Initial Excalidraw mount reconciles sync baseline cleanly -> ZERO false drift!
  p.stageSync = reconcileSketchHydrationSync(p, excalidrawHydratedAutoGrown);
  p.sketchSceneJson = excalidrawHydratedAutoGrown;
  assert.equal(isRawSketchSkeleton(p.sketchSceneJson), false);
  let wf = evaluateStageWorkflow(p);
  assert.equal(wf.prototypeStaleFromSketch, false, 'opening Sketch to view must not trigger false drift');
  assert.equal(wf.showPrototypeSyncBanner, false);

  // Now a REAL user edit (moving the box) MUST trigger Prototype drift!
  const userMoved = JSON.parse(excalidrawHydratedAutoGrown) as { elements: Array<Record<string, unknown>> };
  userMoved.elements[0].x = 240;
  const userMovedJson = JSON.stringify(userMoved);
  p.stageSync = prepareStageSyncBeforeSketchMutation(p, userMovedJson);
  p.sketchSceneJson = userMovedJson;
  wf = evaluateStageWorkflow(p);
  assert.equal(wf.prototypeStaleFromSketch, true, 'real user edit after hydration MUST trigger drift');
  assert.equal(wf.showPrototypeSyncBanner, true);
});

test('mergeAgentResultIntoLatestProject with baseBeforeRun preserves same-stage concurrent edits and screen deletions', () => {
  const baseBeforeRun = makeProject({
    activeStage: 'prototype',
    sketchSceneJson: SKELETON_SKETCH,
    files: {
      'index.html': '<html>v1-index</html>',
      'detail.html': '<html>v1-detail</html>',
      'settings.html': '<html>v1-settings</html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '详情', route: '/detail', filePath: 'detail.html', purpose: '' },
        { id: 's3', code: '03', title: '设置', route: '/settings', filePath: 'settings.html', purpose: '' },
      ],
    },
  });

  // While Prototype AI only edits detail.html, user manually edits index.html AND deletes settings.html!
  const latestOnServer: ProjectRecord = JSON.parse(JSON.stringify(baseBeforeRun));
  latestOnServer.files['index.html'] = '<html>user-manual-edit-index</html>';
  delete latestOnServer.files['settings.html'];
  latestOnServer.productGraph.screens = latestOnServer.productGraph.screens.filter(
    (s) => s.filePath !== 'settings.html'
  );

  // Agent result started from baseBeforeRun, modified ONLY detail.html and added pricing.html
  const agentResult: ProjectRecord = JSON.parse(JSON.stringify(baseBeforeRun));
  agentResult.files['detail.html'] = '<html>ai-updated-detail</html>';
  agentResult.files['pricing.html'] = '<html>ai-new-pricing</html>';
  agentResult.activeScreenFilePath = 'pricing.html';
  agentResult.productGraph.screens.push({
    id: 's4',
    code: '04',
    title: '定价',
    route: '/pricing',
    filePath: 'pricing.html',
    purpose: '新增',
  });

  const mergedProto = mergeAgentResultIntoLatestProject(
    latestOnServer,
    agentResult,
    'prototype',
    baseBeforeRun
  );
  assert.equal(mergedProto.files['index.html'], '<html>user-manual-edit-index</html>', 'must keep manual edit to untouched index.html');
  assert.equal(mergedProto.files['detail.html'], '<html>ai-updated-detail</html>', 'must apply AI update to detail.html');
  assert.equal(mergedProto.files['pricing.html'], '<html>ai-new-pricing</html>', 'must add AI-created pricing.html');
  assert.equal('settings.html' in mergedProto.files, false, 'must NOT resurrect user-deleted settings.html');
  assert.equal(mergedProto.productGraph.screens.some((s) => s.filePath === 'settings.html'), false);
  assert.equal(mergedProto.productGraph.screens.some((s) => s.filePath === 'pricing.html'), true);

  // Text-only Q&A in Sketch stage must NOT wipe concurrent user hand-drawing!
  const sketchBase = makeProject({ activeStage: 'sketch' });
  const sketchLatest = makeProject({ activeStage: 'sketch', sketchSceneJson: SKELETON_SKETCH });
  const sketchQaResult = makeProject({
    activeStage: 'sketch',
    messages: [{ id: 'qa-1', role: 'assistant', stage: 'sketch', content: '建议放左下角', createdAt: '2026-11-25T00:00:00Z' }],
  });
  const mergedSketch = mergeAgentResultIntoLatestProject(sketchLatest, sketchQaResult, 'sketch', sketchBase);
  assert.equal(mergedSketch.sketchSceneJson, SKELETON_SKETCH, 'text-only Sketch Q&A must not wipe concurrent user strokes');
  assert.equal(mergedSketch.messages.length, 1);

  // Text-only Q&A in Idea stage must NOT overwrite concurrent Direction/Scope UI clicks!
  const ideaBase = makeProject({ activeStage: 'idea' });
  const ideaLatest = makeProject({ activeStage: 'idea' });
  ideaLatest.productGraph.activeTensionId = 'dir-b';
  ideaLatest.productGraph.genuiSurfaces[0].resolvedValue = ['feed', 'player', 'notes'];
  const ideaQaResult = makeProject({
    activeStage: 'idea',
    messages: [{ id: 'qa-2', role: 'assistant', stage: 'idea', content: '方向 B 更轻量化', createdAt: '2026-11-25T00:00:00Z' }],
  });
  const mergedIdea = mergeAgentResultIntoLatestProject(ideaLatest, ideaQaResult, 'idea', ideaBase);
  assert.equal(mergedIdea.productGraph.activeTensionId, 'dir-b', 'text-only Idea Q&A must not revert user direction pick');
  assert.deepEqual(mergedIdea.productGraph.genuiSurfaces[0].resolvedValue, ['feed', 'player', 'notes']);
});

test('computeProjectPatch and applyProjectPatch keep stage switches minimal and preserve concurrent server versions', () => {
  const prev = makeProject({
    activeStage: 'prototype',
    files: { 'index.html': '<html>old</html>' },
  });
  const next: ProjectRecord = { ...prev, activeStage: 'idea' };

  const patch = computeProjectPatch(prev, next);
  assert.deepEqual(patch, { activeStage: 'idea' }, 'stage switch patch must ONLY transmit activeStage');

  // Even if server already saved new prototype files & backup versions mid-flight, applying the patch preserves them!
  const serverLatest: ProjectRecord = {
    ...prev,
    files: { 'index.html': '<html>fresh-from-agent</html>' },
    versions: [
      {
        id: 'ver-agent-1',
        projectId: prev.id,
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: 'AI 生成',
        content: '<html>fresh-from-agent</html>',
        createdAt: '2026-11-25T00:01:00Z',
      },
    ],
  };
  const applied = applyProjectPatch(serverLatest, patch);
  assert.equal(applied.activeStage, 'idea');
  assert.equal(applied.files['index.html'], '<html>fresh-from-agent</html>');
  assert.equal(applied.versions.length, 1);
});

test('prepareStageSyncBeforeDesignSystemMutation tracks design token change on legacy projects without false stale alarms', () => {
  const legacy = makeProject({
    activeStage: 'idea',
    sketchSceneJson: SKELETON_SKETCH,
    files: { 'index.html': '<html>legacy</html>' },
    stageSync: undefined,
  });

  legacy.stageSync = prepareStageSyncBeforeDesignSystemMutation(legacy);
  legacy.productGraph.designSystemSlug = 'stripe';

  const wf = evaluateStageWorkflow(legacy);
  assert.equal(wf.prototypeDesignSystemChanged, true, 'must surface soft re-render option on legacy project DS swap');
  assert.equal(wf.showSketchSyncBanner, false, 'DS swap must not mark Sketch stale');
  assert.equal(wf.showPrototypeSyncBanner, false, 'DS swap alone must not mark Prototype stale');
  assert.deepEqual(wf.stageStatus, { idea: 'synced', sketch: 'synced', prototype: 'synced' });
});

test('summarizeSketchForPrompt preserves negative arrow vectors and filters nested large containers before frame cap', () => {
  const scene = JSON.stringify({
    elements: [
      // Outer container frame + nested 280x280 card inside it + leftward/upward arrow
      { id: 'outer', type: 'rectangle', x: 20, y: 20, width: 900, height: 640, label: { text: '主工作台屏幕' } },
      { id: 'inner1', type: 'rectangle', x: 40, y: 60, width: 300, height: 300, label: { text: '左侧大卡片' } },
      { id: 'inner2', type: 'rectangle', x: 360, y: 60, width: 300, height: 300, label: { text: '右侧大卡片' } },
      {
        id: 'back-arrow',
        type: 'arrow',
        x: 500,
        y: 400,
        width: 200,
        height: 80,
        points: [
          [0, 0],
          [-200, -80],
        ],
        label: { text: '返回上一页' },
      },
    ],
  });
  const summary = summarizeSketchForPrompt(scene);
  assert.match(summary, /主工作台屏幕/);
  assert.match(summary, /左侧大卡片/);
  assert.match(summary, /arrow\(500,400 -> 300,320\): "返回上一页"/, 'must follow signed arrow vector from points');
});

test('updateProjectAtomic serializes concurrent PUT patch and Agent merge safely in isolated temp store', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-atomic-wf-'));
  const prevEnv = process.env.HIDESIGN_DATA_DIR;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  try {
    const created = await createNewProject('并发测试项目', '测试并发保存', {
      workspaceId: 'ws-atomic',
      stage: 'prototype',
    });
    const baseBeforeRun: ProjectRecord = JSON.parse(JSON.stringify(created));
    const agentOutput: ProjectRecord = JSON.parse(JSON.stringify(created));
    agentOutput.files['index.html'] = '<html>agent-output</html>';
    agentOutput.stageSync = markPrototypeSynced(agentOutput);

    // Run a stage-switch PUT patch and an Agent completion merge concurrently!
    await Promise.all([
      updateProjectAtomic(created.id, 'ws-atomic', (existing) =>
        applyProjectPatch(existing, { activeStage: 'idea' })
      ),
      updateProjectAtomic(created.id, 'ws-atomic', (existing) =>
        mergeAgentResultIntoLatestProject(existing, agentOutput, 'prototype', baseBeforeRun)
      ),
    ]);

    const finalProject = await getProjectById(created.id, 'ws-atomic');
    assert.ok(finalProject);
    assert.equal(finalProject.activeStage, 'idea', 'concurrent stage switch must survive');
    assert.equal(finalProject.files['index.html'], '<html>agent-output</html>', 'concurrent Agent file output must survive');
  } finally {
    if (prevEnv === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevEnv;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
